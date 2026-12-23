import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { capability } from "./review-feedback.fixture.js";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ConsentRejectedError,
  decideConsent,
  parseConsent,
  presentConsent,
  presentConsentRequest,
  consentStillPending,
  consentSummary,
  consentSurfaceNames,
  proposeConsent,
  reconcileInterfaceConsent,
  type InterfaceConsent,
} from "../../src/review-interface-consent.js";
import * as metadata from "../../src/metadata.js";
import * as github from "../../src/github-app.js";
import * as state from "../../src/review-state.js";
import { digest } from "../../src/review-interface.js";
import type { SessionRecord } from "../../src/types.js";

const tempRoots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const manifest = {
  version: 1 as const,
  repository: "owner/repo",
  baseBranch: "main",
  surfaces: [
    {
      kind: "CLI" as const,
      id: "run",
      before: ["run accepts no flags"],
      after: ["run accepts --dry-run"],
      constraints: ["dry run creates no process"],
    },
  ],
};
const proposal = () =>
  proposeConsent(
    {
      session: "task",
      repository: "owner/repo",
      branch: "feature/change",
      baseBranch: "main",
      projectId: "project",
      manifest,
    },
    null,
    1000,
  );
const click = (challenge: string) => ({
  session: "task",
  projectId: "project",
  challenge,
  decision: "approved" as const,
});
it("desk requesters share one consent generation; old requester cannot recover revoked authority", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "spur-consent-authority-"));
  try {
    for (const id of ["task", "sibling"]) {
      metadata.writeSession(dataDir, {
        id,
        workspaceId: "task",
        project: "project",
        agent: "codex",
        prompt: "fixture",
        branch: "feature/change",
        worktree: true,
        worktreePath: "/fixture",
        tmuxSession: id,
        launchCommand: "fixture",
        status: "running",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } satisfies SessionRecord);
    }
    const first = {
      ...proposal(),
      decision: "approved" as const,
      decidedAt: new Date().toISOString(),
    };
    metadata.writeInterfaceConsent(dataDir, first);
    expect(
      metadata
        .listSessions(dataDir)
        .map(({ id }) => id)
        .sort(),
    ).toEqual(["sibling", "task"]);
    const second = proposeConsent(
      { ...first, session: "sibling" },
      metadata.readInterfaceConsent(dataDir, "sibling"),
    );
    const revoked = decideConsent(second, {
      ...click(second.challenge),
      session: "sibling",
      decision: "revoked",
    });
    metadata.writeInterfaceConsent(dataDir, revoked);
    expect(metadata.listSessions(dataDir)).toHaveLength(2);
    expect(metadata.readInterfaceConsent(dataDir, "task")).toEqual(revoked);
    await reconcileInterfaceConsent(dataDir, "task");
    expect(metadata.readInterfaceConsent(dataDir, "sibling")).toEqual(revoked);
    const fresh = proposeConsent({ ...second, session: "sibling" }, revoked);
    const approved = decideConsent(fresh, {
      ...click(fresh.challenge),
      session: "sibling",
    });
    expect(approved.generation).toBe(3);
    expect(approved.decision).toBe("approved");
    metadata.writeInterfaceConsent(dataDir, approved);
    expect(metadata.listSessions(dataDir)).toHaveLength(2);
    expect(metadata.readInterfaceConsent(dataDir, "task")).toEqual(approved);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});
it("preserves first PR/task binding when renewal uses fresh source payload", () => {
  const previous = { ...proposal(), boundPr: { number: 5, headRepository: "owner/repo" } };
  const input = {
    session: "task",
    repository: "owner/repo",
    branch: "feature/change",
    baseBranch: "main",
    projectId: "project",
    manifest,
  };
  const renewed = proposeConsent(input, previous);
  expect(renewed.boundPr).toEqual(previous.boundPr);
  expect(renewed.generation).toBe(previous.generation + 1);
  expect(() => proposeConsent({ ...input, session: "other-task" }, previous)).toThrow(
    "task binding changed",
  );
  const sibling = proposeConsent({ ...input, session: "other-task", authority: "task" }, previous);
  expect(sibling.boundPr).toEqual(previous.boundPr);
  expect(sibling.generation).toBe(2);
  const newBranch = proposeConsent({ ...sibling, branch: "feature/next" }, sibling);
  expect(newBranch.boundPr).toBeUndefined();
  expect(newBranch.generation).toBe(3);
  expect(newBranch.authority).toBe("task");
});

describe("semantic interface consent", () => {
  it("presents before/after/constraints compactly before PR exists", () => {
    const record = proposeConsent(
      {
        ...proposal(),
        manifest: {
          ...manifest,
          surfaces: [
            ...manifest.surfaces,
            {
              kind: "config" as const,
              id: "retry",
              before: [],
              after: ["retry must be positive", "retry: 3"],
              constraints: [],
            },
          ],
        },
      },
      null,
      1000,
    );
    expect(presentConsent(record)).toBe(
      [
        "**Interface approval** · owner/repo · feature/change → main",
        "",
        "**CLI: run**",
        "Before: run accepts no flags",
        "After: run accepts --dry-run",
        "Constraints: dry run creates no process",
        "",
        "**config: retry**",
        "After: retry must be positive; retry: 3",
      ].join("\n"),
    );
    expect(presentConsent(record)).not.toContain("none");
    expect(record.decision).toBe("pending");
  });
  it.each([
    ["projectId", "binding-mismatch"],
    ["session", "binding-mismatch"],
    ["challenge", "superseded"],
  ] as const)("rejects wrong %s as %s", (field, reason) => {
    const record = proposal();
    const reject = () =>
      decideConsent(record, { ...click(record.challenge), [field]: "other" }, 2000);
    expect(reject).toThrow(ConsentRejectedError);
    expect(reject).toThrow(expect.objectContaining({ reason }));
  });
  it("rejects expiry and replay", () => {
    const record = proposal();
    const sent = record;
    expect(() =>
      decideConsent(sent, click(record.challenge), Date.parse(record.expiresAt)),
    ).toThrow(expect.objectContaining({ reason: "expired" }));
    const approved = decideConsent(sent, click(record.challenge), 2000);
    expect(approved.decision).toBe("approved");
    expect(approved.outbox).toBe("pending");
    expect(() => decideConsent(approved, click(record.challenge), 2001)).toThrow(
      expect.objectContaining({ reason: "decided" }),
    );
    expect(parseConsent(JSON.parse(JSON.stringify(approved)))).toEqual(approved);
  });
  it("renews nonce/generation and rejects tampered semantic records", () => {
    const old = proposal();
    const next = proposeConsent(old, old, 2000);
    expect(next.generation).toBe(2);
    expect(next.challenge).not.toBe(old.challenge);
    expect(next.manifestDigest).toBe(old.manifestDigest);
    expect(() => parseConsent({ ...old, manifest: { ...manifest, surfaces: [] } })).toThrow();
  });
  it("keeps a pending request for the same manifest and branch only", () => {
    const record = proposal();
    expect(consentStillPending(record, record, 2000)).toBe(true);
    expect(consentStillPending(record, { ...record, branch: "feature/other" }, 2000)).toBe(false);
    expect(
      consentStillPending(
        record,
        { ...record, manifest: { ...manifest, surfaces: manifest.surfaces.slice(1) } },
        2000,
      ),
    ).toBe(false);
    expect(consentStillPending(record, record, Date.parse(record.expiresAt))).toBe(false);
    expect(
      consentStillPending(decideConsent(record, click(record.challenge), 2000), record, 2000),
    ).toBe(false);
    expect(consentStillPending(null, record, 2000)).toBe(false);
  });
  it("renders a short request and caps the summary", () => {
    const record = proposal();
    const text = presentConsentRequest(
      "Adds retry",
      consentSurfaceNames(record),
      "interface-manifest-g1.md",
    );
    expect(text).toBe(
      [
        "Adds retry",
        "",
        `Surfaces: ${consentSurfaceNames(record).join(", ")}`,
        "Full manifest: session artifact interface-manifest-g1.md",
      ].join("\n"),
    );
    expect(text).not.toContain("Before:");
    expect(consentSummary("x".repeat(301))).toBe(`${"x".repeat(299)}…`);
    expect(consentSummary(` ${"y".repeat(300)} `)).toBe("y".repeat(300));
  });
  it("names surfaces and parses local request fields", () => {
    const record = {
      ...proposal(),
      summary: "Adds retry",
      manifestArtifact: "interface-manifest-g1.md",
      images: ["shot.png"],
    };
    expect(consentSurfaceNames(record)).toEqual(
      record.manifest.surfaces.map((surface) => `${surface.kind} ${surface.id}`),
    );
    expect(parseConsent(JSON.parse(JSON.stringify(record)))).toEqual(record);
    expect(() => parseConsent({ ...record, summary: "x".repeat(301) })).toThrow();
    expect(() => parseConsent({ ...record, images: [1] })).toThrow();
  });
  it("stores rejection or revocation without approving", () => {
    for (const decision of ["rejected", "revoked"] as const) {
      const record = proposal();
      expect(decideConsent(record, { ...click(record.challenge), decision }, 2000).decision).toBe(
        decision,
      );
    }
  });
  it("leaves pre-PR consent pending for later binding", async () => {
    vi.spyOn(metadata, "readInterfaceConsent").mockReturnValue({
      ...proposal(),
      decision: "approved",
      decidedAt: new Date().toISOString(),
    });
    vi.spyOn(metadata, "readSession").mockReturnValue(null);
    const publish = vi.spyOn(state, "publishConsentState");
    await reconcileInterfaceConsent("unused", "task");
    expect(publish).not.toHaveBeenCalled();
  });
  it.each([
    {
      headRepository: "owner/repo",
      baseRepository: "owner/repo",
      headRef: "feature/change",
      previousPr: undefined,
      passes: true,
    },
    {
      headRepository: "contributor/repo",
      baseRepository: "owner/repo",
      headRef: "feature/change",
      previousPr: undefined,
      passes: true,
    },
    {
      headRepository: "contributor/repo",
      baseRepository: "wrong/repo",
      headRef: "feature/change",
      previousPr: undefined,
      passes: false,
    },
    {
      headRepository: "contributor/repo",
      baseRepository: "owner/repo",
      headRef: "feature/other",
      previousPr: undefined,
      passes: false,
    },
    {
      headRepository: "contributor/repo",
      baseRepository: "owner/repo",
      headRef: "feature/change",
      previousPr: { number: 2, headRepository: "contributor/repo" },
      passes: false,
    },
  ])(
    "binds consent to actual PR: $headRepository $baseRepository $headRef $passes",
    async ({ headRepository, baseRepository, headRef, previousPr, passes }) => {
      let record: InterfaceConsent = {
        ...proposal(),
        decision: "revoked",
        decidedAt: new Date().toISOString(),
      };
      if (previousPr) record.boundPr = previousPr;
      vi.stubEnv("SPUR_REVIEW_APP_CONFIG", "fixture");
      vi.spyOn(metadata, "readInterfaceConsent").mockImplementation(() => record);
      vi.spyOn(metadata, "readSession").mockReturnValue({
        id: "task",
        project: "project",
        branch: "feature/change",
        pr: { repo: "owner/repo", number: 1, url: "https://github.com/owner/repo/pull/1" },
      } as SessionRecord);
      vi.spyOn(github, "readJson").mockResolvedValue({
        repositories: ["owner/repo"],
        receiptRoot: "/fixture",
        code: { appId: 1, keyPath: "unused" },
        browser: { appId: 2, keyPath: "unused" },
        consent: { approverUserId: 10 },
      });
      vi.spyOn(github.GitHubApp.prototype, "authenticate")
        .mockResolvedValueOnce({
          appId: 1,
          actor: "code[bot]",
          installationId: 1,
          repositoryId: 1,
          permissions: { pull_requests: "write", metadata: "read" },
        })
        .mockResolvedValueOnce({
          appId: 2,
          actor: "browser[bot]",
          installationId: 1,
          repositoryId: 1,
          permissions: { pull_requests: "write", metadata: "read" },
        });
      vi.spyOn(github.GitHubApp.prototype, "request").mockResolvedValue({
        state: "open",
        head: { ref: headRef, sha: "a".repeat(40), repo: { full_name: headRepository } },
        base: { ref: "main", sha: "b".repeat(40), repo: { full_name: baseRepository } },
      });
      const history = vi.spyOn(github.GitHubApp.prototype, "history");
      const publish = vi.spyOn(state, "publishConsentState").mockResolvedValue(undefined);
      const write = vi
        .spyOn(metadata, "writeInterfaceConsent")
        .mockImplementation((_dir, value) => {
          record = value as typeof record;
        });
      if (!passes) {
        await expect(reconcileInterfaceConsent("unused", "task")).rejects.toThrow();
        expect(publish).not.toHaveBeenCalled();
        return;
      }
      await reconcileInterfaceConsent("unused", "task");
      expect(history).not.toHaveBeenCalled();
      expect(publish).toHaveBeenCalledWith(
        expect.any(github.GitHubApp),
        expect.objectContaining({ decision: "revoked", task: "task", generation: 1 }),
        "task",
      );
      expect(write).toHaveBeenCalledWith(
        "unused",
        expect.objectContaining({ outbox: "published" }),
      );
      expect(record.boundPr).toEqual({ number: 1, headRepository });
    },
  );
  it.each([
    "clean",
    "lost-reply",
    "revoke",
    "newer-rejection",
    "newer-blocked",
    "moved-head",
    "corrected",
    "missing-correction",
    "edited-correction",
    "loss-after-consent",
  ])("reconciles actual approved evidence and outbox: %s", async (scenario) => {
    const receiptRoot = await mkdtemp(join(tmpdir(), "spur-assessment-consent-"));
    tempRoots.push(receiptRoot);
    await mkdir(join(receiptRoot, "owner", "repo", "1"), { recursive: true });
    let record: InterfaceConsent = {
      ...proposal(),
      decision: "approved",
      decidedAt: new Date().toISOString(),
    };
    vi.stubEnv("SPUR_REVIEW_APP_CONFIG", "fixture");
    vi.spyOn(metadata, "readInterfaceConsent").mockImplementation(() => record);
    vi.spyOn(metadata, "writeInterfaceConsent").mockImplementation((_dir, value) => {
      record = value;
    });
    vi.spyOn(metadata, "readSession").mockReturnValue({
      id: "task",
      project: "project",
      branch: "feature/change",
      pr: { repo: "owner/repo", number: 1, url: "https://github.com/owner/repo/pull/1" },
    } as SessionRecord);
    vi.spyOn(github, "readJson").mockResolvedValue({
      repositories: ["owner/repo"],
      receiptRoot,
      code: { appId: 1, keyPath: "unused" },
      browser: { appId: 2, keyPath: "unused" },
      consent: { approverUserId: 10 },
    });
    vi.spyOn(github.GitHubApp.prototype, "authenticate").mockImplementation(async function (
      this: github.GitHubApp,
    ) {
      const id = (this as unknown as { credentials: { appId: number } }).credentials.appId;
      return {
        appId: id,
        actor: id === 1 ? "code[bot]" : "browser[bot]",
        installationId: id,
        repositoryId: 1,
        permissions: { pull_requests: "write", metadata: "read" },
      };
    });
    const H = "a".repeat(40),
      B = "b".repeat(40);
    const corrected = [
      "corrected",
      "missing-correction",
      "edited-correction",
      "loss-after-consent",
    ].includes(scenario);
    const time = "2026-10-05T12:00:00Z";
    const laneComments = (["code", "browser"] as const).map((lane, index) => ({
      id: index + 1,
      user: { login: `${lane}[bot]` },
      created_at: time,
      updated_at: time,
      body: state.stateBody({
        version: 1,
        lane,
        repo: "owner/repo",
        pr: 1,
        session: `${lane}-session`,
        attempt: "attempt",
        H,
        B,
        status: "APPROVED",
        evidenceDigest: "c".repeat(64),
        reviewId: index + 11,
        assessment: {
          status: "required",
          manifest:
            corrected && lane === "code"
              ? {
                  ...manifest,
                  surfaces: manifest.surfaces.map((surface) => ({
                    ...surface,
                    after: ["Prior assessment."],
                  })),
                }
              : manifest,
          dispositions: [
            { path: "cli.ts", callers: [], surfaceIds: ["run"], evidence: ["fixture"] },
          ],
        },
      }),
    }));
    if (corrected) {
      const first = laneComments[0]!;
      const original = state.readStateBody(first.body);
      const originalAssessment = original.assessment!;
      const body = state.assessmentCorrectionBody({
        repo: "owner/repo",
        pr: 1,
        lane: "code",
        H,
        B,
        actor: "code[bot]",
        appId: 1,
        session: "code-session",
        attempt: "attempt",
        reviewId: 11,
        verdict: "APPROVED",
        contractDigest: "e".repeat(64),
        evidenceDigest: original.evidenceDigest,
        originalCommentId: first.id,
        originalBodyDigest: createHash("sha256").update(first.body).digest("hex"),
        oldAssessmentDigest: digest(originalAssessment),
        assessment: { ...originalAssessment, manifest },
      });
      await writeFile(
        join(receiptRoot, "owner", "repo", "1", "code-assessment-attempt.json"),
        body,
      );
      if (scenario !== "missing-correction")
        laneComments.push({
          ...first,
          id: 3,
          body,
          updated_at: scenario === "edited-correction" ? "2026-10-05T12:00:01Z" : time,
        });
    }
    if (scenario === "newer-blocked") {
      const first = laneComments[0];
      if (!first) throw new Error("missing fixture lane");
      laneComments.push({
        ...first,
        id: 3,
        body: state.stateBody({
          ...state.readStateBody(first.body),
          status: "BLOCKED",
          feedback: capability,
        }),
      });
    }
    const reviews = [
      {
        id: 11,
        user: { login: "code[bot]" },
        state: "APPROVED",
        commit_id: H,
        body: `Code conclusion\n\n<!--\n\nSpur review attempt: attempt\nLane: code\nH: ${H}\nB: ${B}\nContractDigest: ${"e".repeat(64)}\nStatus: APPROVED\n-->\n\nWritten by Spur · code-session`,
        submitted_at: "2026-10-05T12:00:00Z",
      },
      {
        id: 12,
        user: { login: "browser[bot]" },
        state: "APPROVED",
        commit_id: H,
        body: `Browser conclusion\n\n<!--\n\nSpur review attempt: attempt\nLane: browser\nH: ${H}\nB: ${B}\nContractDigest: ${"e".repeat(64)}\nStatus: APPROVED\n-->\n\nWritten by Spur · browser-session`,
        submitted_at: "2026-10-05T12:00:00Z",
      },
    ];
    if (scenario === "newer-rejection")
      reviews.push({
        id: 3,
        user: { login: "code[bot]" },
        state: "CHANGES_REQUESTED",
        commit_id: H,
        body: "New blocker with older numeric ID",
        submitted_at: "2026-10-05T12:01:00Z",
      });
    let publicRecord: { id: number; user: { login: string }; body: string } | undefined;
    vi.spyOn(github.GitHubApp.prototype, "history").mockImplementation(async (path) =>
      path.endsWith("/reviews")
        ? reviews
        : path.endsWith("/files")
          ? [{ filename: "cli.ts" }]
          : [...laneComments, ...(publicRecord ? [publicRecord] : [])],
    );
    let reads = 0,
      posts = 0;
    vi.spyOn(github.GitHubApp.prototype, "request").mockImplementation(
      async (path, method, body) => {
        if (path.endsWith("/pulls/1"))
          return {
            state: "open",
            head: {
              ref: "feature/change",
              sha: scenario === "moved-head" && ++reads > 1 ? "d".repeat(40) : H,
              repo: { full_name: "owner/repo" },
            },
            base: { ref: "main", sha: B, repo: { full_name: "owner/repo" } },
            comments: laneComments.length + (publicRecord ? 1 : 0),
            changed_files: 1,
          };
        if (method === "POST") {
          posts++;
          publicRecord = {
            id: 10,
            user: { login: "code[bot]" },
            body: String(github.object(body).body),
          };
          if (scenario === "lost-reply") throw new Error("reply lost after commit");
          if (scenario === "loss-after-consent") laneComments.pop();
          return publicRecord;
        }
        if (path.endsWith("/comments/3")) return laneComments.find(({ id }) => id === 3);
        if (publicRecord && path.endsWith("/comments/10")) return publicRecord;
        throw new Error("unexpected fixture request");
      },
    );
    if (
      [
        "newer-rejection",
        "newer-blocked",
        "moved-head",
        "missing-correction",
        "edited-correction",
        "loss-after-consent",
      ].includes(scenario)
    ) {
      await expect(reconcileInterfaceConsent("unused", "task")).rejects.toThrow();
      expect(posts).toBe(scenario === "loss-after-consent" ? 1 : 0);
      expect(record.outbox).toBe("pending");
      return;
    }
    if (scenario === "lost-reply") {
      await expect(reconcileInterfaceConsent("unused", "task")).rejects.toThrow("reply lost");
      expect(record.outbox).toBe("pending");
      record = parseConsent(JSON.parse(JSON.stringify(record))); // daemon restart
    }
    await reconcileInterfaceConsent("unused", "task");
    expect(posts).toBe(1);
    expect(record.outbox).toBe("published");
    expect(publicRecord?.body).not.toContain("approverUserId");
    expect(publicRecord?.body).not.toContain("chatId");
    if (scenario === "revoke") {
      const renewed = proposeConsent(record, record);
      record = decideConsent(renewed, { ...click(renewed.challenge), decision: "revoked" });
      await reconcileInterfaceConsent("unused", "task");
      expect(posts).toBe(2);
      expect(publicRecord?.body).toContain('"generation":2');
      expect(publicRecord?.body).toContain('"decision":"revoked"');
    }
  });
});
