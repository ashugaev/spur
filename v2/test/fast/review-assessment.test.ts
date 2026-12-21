import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GitHubApp, type AppAccess } from "../../src/github-app.js";
import { appendLaneAssessment, readLaneAssessment } from "../../src/review-assessment.js";
import { digest } from "../../src/review-interface.js";
import { publishLaneState, readStateBody, stateBody } from "../../src/review-state.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
const scope = {
  repo: "owner/repo",
  pr: 7,
  lane: "code",
  H: "a".repeat(40),
  B: "b".repeat(40),
} as const;
const session = "reviewer";
const attempt = "immutable-approval";
const contractDigest = "c".repeat(64);
const evidence = [{ status: "passed", evidence: "fixture passed" }];
const identity: AppAccess = {
  appId: 1,
  actor: "code[bot]",
  repositoryId: 2,
  installationId: 3,
  permissions: { pull_requests: "write", metadata: "read" },
};

function assessment(effect: string) {
  return {
    status: "required" as const,
    manifest: {
      version: 1 as const,
      repository: scope.repo,
      baseBranch: "main",
      surfaces: [
        { kind: "API" as const, id: "send", before: ["Before."], after: [effect], constraints: [] },
      ],
    },
    dispositions: [
      { path: "send.ts", callers: ["composer"], surfaceIds: ["send"], evidence: ["fixture"] },
    ],
  };
}

function note(id: number, body: string) {
  return {
    id,
    user: { login: identity.actor },
    performed_via_github_app: { id: identity.appId },
    created_at: "2026-12-21T12:30:00Z",
    updated_at: "2026-12-21T12:30:00Z",
    body,
  };
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "spur-assessment-"));
  roots.push(root);
  const directory = join(root, "owner", "repo", "7");
  await mkdir(directory, { recursive: true });
  const receipt = join(directory, "code.json");
  const raw = JSON.stringify({
    repository: scope.repo,
    PR: scope.pr,
    ...scope,
    session,
    attempt,
    contractDigest,
    reviewId: 42,
    inputDigest: "original-input",
    status: "APPROVED",
    localVerdict: "APPROVED",
    evidence,
    coverage: null,
    appId: identity.appId,
    mutationStarted: true,
    feedbackPublication: { status: "confirmed" },
  });
  await writeFile(receipt, raw);
  const original = stateBody({
    version: 1,
    ...scope,
    session,
    attempt,
    status: "APPROVED",
    reviewId: 42,
    evidenceDigest: digest({ rows: evidence, coverage: null }),
    assessment: assessment("Original scope."),
  });
  const comments = [note(11, original)];
  const native = [
    {
      id: 42,
      commit_id: scope.H,
      state: "APPROVED",
      submitted_at: "2026-12-21T12:00:00Z",
      body: `Approved.\n\n<!--\n\nSpur review attempt: ${attempt}\nLane: code\nH: ${scope.H}\nB: ${scope.B}\nContractDigest: ${contractDigest}\nStatus: APPROVED\n-->\n\nWritten by Spur · ${session}`,
      user: { login: identity.actor },
    },
  ];
  const files = [{ filename: "send.ts" }];
  const controls = { post: "ok", moved: false, failReadback: false, duplicateHistory: false };
  const noNetwork = vi.fn<typeof fetch>().mockRejectedValue(new Error("unexpected transport"));
  const app = new GitHubApp({ appId: 1, keyPath: "unused" }, scope.repo, noNetwork);
  vi.spyOn(app, "authenticate").mockResolvedValue(identity);
  vi.spyOn(app, "history").mockImplementation(async (path) => {
    if (path.endsWith("/reviews")) return native.map((row) => ({ ...row }));
    if (path.endsWith("/files")) return [...files];
    if (path.endsWith("/comments"))
      return controls.duplicateHistory ? [...comments, comments[0]] : [...comments];
    throw new Error("unexpected history");
  });
  const send = vi.spyOn(app, "request").mockImplementation(async (path, method, value) => {
    if (path.endsWith("/pulls/7"))
      return {
        state: "open",
        head: { sha: controls.moved ? "f".repeat(40) : scope.H, ref: "feature/test" },
        base: { sha: scope.B, ref: "main", repo: { full_name: scope.repo } },
        comments: comments.length,
        changed_files: 1,
      };
    if (path.endsWith("/issues/7/comments") && method === "POST") {
      if (controls.post === "not-visible") throw new Error("delivery unknown");
      const body = (value as { body: string }).body;
      comments.push(note(12, body));
      if (controls.post === "lost-response") throw new Error("response lost");
      return comments.at(-1);
    }
    if (path.endsWith("/issues/comments/12") && !controls.failReadback) return comments[1];
    throw new Error("unreadable");
  });
  const input = {
    ...scope,
    session,
    attempt,
    contractDigest,
    receipt,
    assessment: assessment("Corrected scope."),
    original: {
      nativeBody: native[0]!.body,
      assessmentDigest: digest(assessment("Original scope.")),
      inputDigest: () => "original-input",
    },
  };
  return {
    root,
    input,
    controls,
    original,
    native,
    files,
    comments,
    receipt,
    raw,
    send,
    app,
    read: () => readLaneAssessment(app, identity, root, scope),
    append: () => appendLaneAssessment(app, identity, root, input),
    posts: () => send.mock.calls.filter(([, method]) => method === "POST"),
    journal: join(directory, `code-assessment-${attempt}.json`),
  };
}

describe("authenticated assessment-only transport", () => {
  it.each(["ok", "lost-response"])("appends once and confirms exact readback: %s", async (post) => {
    const test = await fixture();
    test.controls.post = post;
    expect(await test.read()).toEqual(assessment("Original scope."));
    const result = await test.append();
    expect(result).toMatchObject({ status: "CONFIRMED", commentId: 12 });
    expect(await test.append()).toEqual(result);
    expect(await test.read()).toEqual(test.input.assessment);
    await publishLaneState(test.app, readStateBody(test.original));
    expect(test.posts()).toHaveLength(1);
    expect(await readFile(test.receipt, "utf8")).toEqual(test.raw);
    expect(test.comments[0]?.body).toEqual(test.original);
    expect(await readFile(`${test.journal}.confirmed`, "utf8")).toBe("12");
    test.input.assessment = assessment("Incompatible second attempt.");
    await expect(test.append()).rejects.toThrow("assessment-attempt-conflict");
    expect(test.posts()).toHaveLength(1);
  });

  it("keeps an invisible attempt UNKNOWN without another POST or legacy fallback", async () => {
    const test = await fixture();
    test.controls.post = "not-visible";
    const result = await test.append();
    expect(result).toMatchObject({ status: "UNKNOWN" });
    expect(await test.append()).toEqual(result);
    await expect(test.read()).rejects.toThrow("history-unverified");
    test.controls.moved = true;
    expect(await test.append()).toEqual(result);
    expect(test.posts()).toHaveLength(1);
  });

  it("recovers a visible correction after direct readback becomes available", async () => {
    const test = await fixture();
    test.controls.failReadback = true;
    expect(await test.append()).toMatchObject({ status: "UNKNOWN" });
    await expect(test.read()).rejects.toThrow("unreadable");
    test.controls.failReadback = false;
    expect(await test.append()).toMatchObject({ status: "CONFIRMED", commentId: 12 });
    expect(test.posts()).toHaveLength(1);
  });

  it.each(["deleted", "changed", "reposted"])(
    "holds a confirmed but %s correction",
    async (change) => {
      const test = await fixture();
      expect(await test.append()).toMatchObject({ status: "CONFIRMED" });
      const correction = test.comments.pop();
      if (!correction) throw new Error("missing correction");
      if (change === "changed")
        test.comments.push({ ...correction, body: `${correction.body}\nchanged` });
      if (change === "reposted") test.comments.push({ ...correction, id: 13 });
      await expect(test.read()).rejects.toThrow("history-unverified");
      expect(await test.append()).toMatchObject({ status: "UNKNOWN" });
      expect(test.posts()).toHaveLength(1);
    },
  );

  it.each(["base", "review", "files", "duplicate"])(
    "refuses unqualified approval or history: %s",
    async (bad) => {
      const test = await fixture();
      const native = test.native[0]!;
      if (bad === "base") native.body = native.body.replace(scope.B, "a".repeat(40));
      if (bad === "review") native.state = "DISMISSED";
      if (bad === "files") test.files.pop();
      if (bad === "duplicate") test.controls.duplicateHistory = true;
      await expect(test.append()).rejects.toThrow();
      if (bad !== "files") await expect(test.read()).rejects.toThrow();
      expect(test.posts()).toHaveLength(0);
    },
  );
});
