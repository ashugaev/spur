import { afterEach, describe, expect, it, vi } from "vitest";
import { capability, plan } from "./review-feedback.fixture.js";
import { mkdtemp, rm } from "node:fs/promises";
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
import type { SessionRecord } from "../../src/types.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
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
    "split",
    "union",
    "partial-union",
    "unknown-scope",
    "both-exempt",
    "concurrent",
    "concurrent-retry",
    "requester-handoff",
    "lost-reply",
    "revoke",
    "newer-rejection",
    "newer-blocked",
    "newer-pending",
    "moved-head",
    "moved-base",
  ])(
    "reconciles protected interface consent using current App reviews and serializes the outbox: %s",
    async (scenario) => {
      const extraSurface = {
        kind: "config" as const,
        id: "retry",
        before: [],
        after: ["retry enabled"],
        constraints: [],
      };
      const complete = {
        ...manifest,
        surfaces: [...manifest.surfaces, extraSurface],
      };
      const request = proposeConsent(
        { ...proposal(), manifest: scenario === "union" ? complete : manifest },
        null,
        1000,
      );
      let record = decideConsent(request, click(request.challenge), 2000);
      vi.stubEnv("SPUR_REVIEW_APP_CONFIG", "fixture");
      vi.spyOn(metadata, "readInterfaceConsent").mockImplementation(() => record);
      vi.spyOn(metadata, "writeInterfaceConsent").mockImplementation((_dir, value) => {
        record = value;
      });
      vi.spyOn(metadata, "readSession").mockImplementation(
        (_dir, id) =>
          ({
            id,
            workspaceId: "task",
            project: "project",
            branch: "feature/change",
            pr: { repo: "owner/repo", number: 1, url: "https://github.com/owner/repo/pull/1" },
          }) as SessionRecord,
      );
      vi.spyOn(github, "readJson").mockResolvedValue({
        repositories: ["owner/repo"],
        receiptRoot: "/fixture",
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
      const laneComments = (["code", "browser"] as const).map((lane, index) => {
        const exempt = scenario === "both-exempt" || (scenario === "split" && lane === "browser");
        const addsScope =
          lane === "browser" && (scenario === "union" || scenario === "partial-union");
        const laneManifest = exempt
          ? { ...manifest, surfaces: [] }
          : addsScope
            ? { ...manifest, surfaces: [extraSurface] }
            : manifest;
        return {
          id: index + 1,
          user: { login: `${lane}[bot]` },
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
              status: exempt ? "N/A" : scenario === "unknown-scope" ? "unknown" : "required",
              manifest: laneManifest,
              dispositions: [
                {
                  path: "cli.ts",
                  callers: [],
                  surfaceIds: laneManifest.surfaces.map(({ id }) => id),
                  evidence: ["fixture"],
                },
              ],
            },
          }),
        };
      });
      if (scenario === "newer-blocked" || scenario === "newer-pending") {
        const first = laneComments[0];
        if (!first) throw new Error("missing fixture lane");
        laneComments.push({
          ...first,
          id: 3,
          body: state.stateBody({
            ...state.readStateBody(first.body),
            status: scenario === "newer-blocked" ? "BLOCKED" : "PENDING",
            feedback: scenario === "newer-blocked" ? capability : plan,
          }),
        });
      }
      const reviews = [
        {
          id: 11,
          user: { login: "code[bot]" },
          state: "APPROVED",
          commit_id: H,
          body: "Code conclusion",
          submitted_at: "2026-10-05T12:00:00Z",
        },
        {
          id: 12,
          user: { login: "browser[bot]" },
          state: "APPROVED",
          commit_id: H,
          body: "Browser conclusion",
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
          : [...laneComments, ...(publicRecord ? [publicRecord] : [])],
      );
      let reads = 0,
        posts = 0;
      let releasePost!: () => void;
      const postRelease = new Promise<void>((resolve) => {
        releasePost = resolve;
      });
      const handoff = scenario === "requester-handoff";
      const concurrent = handoff || scenario === "concurrent" || scenario === "concurrent-retry";
      vi.spyOn(github.GitHubApp.prototype, "request").mockImplementation(
        async (path, method, body) => {
          if (path.endsWith("/pulls/1")) {
            reads++;
            return {
              state: "open",
              head: {
                ref: "feature/change",
                sha: scenario === "moved-head" && reads > 1 ? "d".repeat(40) : H,
                repo: { full_name: "owner/repo" },
              },
              base: {
                ref: "main",
                sha: scenario === "moved-base" && reads > 1 ? "d".repeat(40) : B,
                repo: { full_name: "owner/repo" },
              },
            };
          }
          if (method === "POST") {
            posts++;
            if (concurrent && posts === 1) {
              await postRelease;
              if (scenario === "concurrent-retry") throw new Error("publication failed");
            }
            publicRecord = {
              id: 10,
              user: { login: "code[bot]" },
              body: String(github.object(body).body),
            };
            if (scenario === "lost-reply") throw new Error("reply lost after commit");
            return publicRecord;
          }
          if (publicRecord && path.endsWith("/comments/10")) return publicRecord;
          throw new Error("unexpected fixture request");
        },
      );
      if (
        [
          "partial-union",
          "unknown-scope",
          "both-exempt",
          "newer-rejection",
          "newer-blocked",
          "newer-pending",
          "moved-head",
          "moved-base",
        ].includes(scenario)
      ) {
        await expect(reconcileInterfaceConsent("unused", "task")).rejects.toThrow();
        expect(posts).toBe(0);
        expect(record.outbox).toBe("pending");
        return;
      }
      if (scenario === "lost-reply") {
        await expect(reconcileInterfaceConsent("unused", "task")).rejects.toThrow("reply lost");
        expect(record.outbox).toBe("pending");
        record = parseConsent(JSON.parse(JSON.stringify(record))); // daemon restart
      }
      if (concurrent) {
        const first = reconcileInterfaceConsent("unused", "task");
        const firstOutcome = handoff
          ? expect(first).rejects.toThrow("superseded during publication")
          : scenario === "concurrent-retry"
            ? expect(first).rejects.toThrow("publication failed")
            : first;
        await vi.waitFor(() => expect(posts).toBe(1));
        if (handoff) {
          const next = proposeConsent({ ...record, session: "sibling" }, record);
          record = decideConsent(next, { ...click(next.challenge), session: "sibling" });
        }
        const replay = reconcileInterfaceConsent("unused", handoff ? "sibling" : "task");
        try {
          await new Promise((resolve) => setImmediate(resolve));
          expect(posts).toBe(1);
          expect(record.outbox).toBe("pending");
        } finally {
          releasePost();
          await Promise.all([firstOutcome, replay]);
        }
      } else {
        await reconcileInterfaceConsent("unused", "task");
      }
      expect(posts).toBe(handoff || scenario === "concurrent-retry" ? 2 : 1);
      expect(record.outbox).toBe("published");
      expect(state.readConsentBody(publicRecord?.body ?? "")).toMatchObject({
        challenge: record.challenge,
        manifestDigest: record.manifestDigest,
        baselineDigest: record.baselineDigest,
        generation: record.generation,
        decision: "approved",
      });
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
    },
  );
});
