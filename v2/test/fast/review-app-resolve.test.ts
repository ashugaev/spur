import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { createReviewAppProgram, run } from "../../src/review-app-cli.js";
import {
  nativeReviewBody,
  parseConfig,
  parseRequest,
  resolveAcceptedThread,
} from "../../src/review-app.js";
import { digest } from "../../src/review-interface.js";
import { stateBody, type LaneState } from "../../src/review-state.js";

const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "review-resolve-"));
  directories.push(directory);
  const keyPath = join(directory, "fixture-key.pem");
  const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  await writeFile(keyPath, key.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  const repo = "fixture/repo";
  const pr = 7;
  const H = "a".repeat(40);
  const B = "b".repeat(40);
  const revision = { repo, pr, H, B };
  const repositoryId = 30;
  const pullPath = `/repos/${repo}/pulls/${pr}`;
  const config = parseConfig({
    repositories: [repo],
    receiptRoot: directory,
    code: { appId: 1, keyPath },
    browser: { appId: 2, keyPath },
  });
  const prDir = join(directory, repo, String(pr));
  await mkdir(prDir, { recursive: true });
  const receipt = join(prDir, "code.json");
  const historicalCall = join(prDir, "historical-reply.json");
  const approval = parseRequest({
    ...revision,
    receipt,
    lane: "code",
    session: "approved-session",
    attempt: "approved-attempt",
    contractDigest: "c".repeat(64),
    verdict: "APPROVED",
    body: "No blockers. Verdict: APPROVE.",
    rows: [{ status: "passed", evidence: "fixture" }],
    assessment: {
      status: "N/A",
      manifest: { version: 1, repository: repo, baseBranch: "main", surfaces: [] },
      dispositions: [],
    },
  });
  const actor = { id: 71, login: "fixture-review[bot]", type: "Bot" };
  const pull_request_url = `https://api.github.com${pullPath}`;
  const root = {
    id: 3_000_000_013,
    node_id: "PRRC_fixture_root",
    user: { ...actor },
    pull_request_url,
    performed_via_github_app: { id: 1 },
  };
  const body = `Verified in ${H}.\n\nWritten by Spur · original-session`;
  const reply = {
    ...root,
    user: { ...actor },
    id: 3_000_000_021,
    node_id: "PRRC_fixture_reply",
    in_reply_to_id: root.id,
    body,
  };
  const native = {
    id: 45,
    user: { ...actor },
    state: "APPROVED",
    body: nativeReviewBody(approval, approval.session),
    commit_id: H,
    submitted_at: "2026-12-18T00:50:00Z",
  };
  const approved = {
    repository: repo,
    PR: pr,
    H,
    B,
    lane: approval.lane,
    session: approval.session,
    attempt: approval.attempt,
    contractDigest: approval.contractDigest,
    appId: config.code.appId,
    status: approval.verdict,
    reviewId: native.id,
    evidence: approval.rows,
    coverage: approval.coverage,
    feedbackPublication: { status: "confirmed" },
  };
  const receiptBytes = JSON.stringify(approved);
  const historicalBytes = JSON.stringify({
    status: "UNKNOWN",
    replyId: reply.id,
    correlation: "original",
  });
  await writeFile(receipt, receiptBytes);
  await writeFile(historicalCall, historicalBytes);
  const state: LaneState = {
    version: 1,
    ...revision,
    lane: approval.lane,
    session: approval.session,
    attempt: approval.attempt,
    status: approval.verdict,
    reviewId: native.id,
    assessment: approval.assessment,
    evidenceDigest: digest({ rows: approval.rows, coverage: approval.coverage }),
  };
  const request = {
    ...revision,
    repositoryId,
    lane: "code",
    session: "recovery-session",
    correlation: "recovery-call-1",
    contractDigest: approval.contractDigest,
    appId: 1,
    installationId: 2,
    comment: root.id,
    threadId: "THREAD_fixture",
    replyId: reply.id,
    replySession: "original-session",
    replyBodySha256: createHash("sha256").update(body).digest("hex"),
    reviewId: native.id,
  };
  const intent = join(directory, `resolve-${repositoryId}-${pr}-${root.id}.intent.json`);
  const outcome = join(directory, `resolve-${repositoryId}-${pr}-${root.id}.outcome.json`);
  const pull = {
    number: pr,
    state: "open",
    head: { sha: H },
    base: { sha: B, repo: { id: repositoryId, full_name: repo } },
    user: { login: "fixture-author" },
  };
  const thread = {
    id: request.threadId,
    isResolved: false,
    comments: { nodes: [{ id: root.node_id }] },
  };
  const calls: string[] = [];
  const mutate = vi.fn(async () => {
    thread.isResolved = true;
    return Response.json({ data: { resolveReviewThread: { thread } } });
  });
  const readPull = vi.fn(() => Response.json(pull));
  const verifiedAncestor = "f".repeat(40);
  const comparison = { status: "ahead", merge_base_commit: { sha: verifiedAncestor } };
  const reviews = [native];
  const transport: typeof fetch = async (input, options) => {
    const path = new URL(String(input)).pathname;
    const method = options?.method ?? "GET";
    calls.push(`${method} ${path}`);
    if (path === "/app" && method === "GET")
      return Response.json({ id: 1, slug: "fixture-review" });
    if (path === `/repos/${repo}/installation` && method === "GET")
      return Response.json({ id: 2, app_id: 1 });
    if (path === "/app/installations/2/access_tokens" && method === "POST")
      return Response.json({
        token: "fixture-token",
        expires_at: "2099-01-01T00:00:00Z",
        permissions: { pull_requests: "write", metadata: "read" },
      });
    if (path === `/repos/${repo}` && method === "GET")
      return Response.json({ id: repositoryId, full_name: repo });
    if (path === pullPath && method === "GET") return readPull();
    if (path === `/repos/${repo}/pulls/comments/${root.id}` && method === "GET")
      return Response.json(root);
    if (path === `/repos/${repo}/pulls/comments/${reply.id}` && method === "GET")
      return Response.json(reply);
    if (path === `/repos/${repo}/issues/${pr}/comments` && method === "GET")
      return Response.json([{ id: 300, user: actor, body: stateBody(state) }]);
    if (path === `${pullPath}/reviews` && method === "GET") return Response.json(reviews);
    if (path === `${pullPath}/reviews/${native.id}` && method === "GET")
      return Response.json(native);
    if (path === `/repos/${repo}/commits/${verifiedAncestor.slice(0, 7)}` && method === "GET")
      return Response.json({ sha: verifiedAncestor });
    if (path === `/repos/${repo}/compare/${verifiedAncestor}...${H}` && method === "GET")
      return Response.json(comparison);
    if (path === "/graphql" && method === "POST") {
      const payload = JSON.parse(String(options?.body)) as { query: string; variables: unknown };
      if (payload.query.startsWith("query")) {
        expect(payload.variables).toEqual({ owner: "fixture", name: "repo", pr, cursor: null });
        expect(payload.query).toContain("comments(first:1){nodes{id}}");
        expect(payload.query.match(/\{/g)).toHaveLength(payload.query.match(/\}/g)?.length ?? 0);
        const reviewThreads = { nodes: [thread], pageInfo: { hasNextPage: false } };
        return Response.json({ data: { repository: { pullRequest: { reviewThreads } } } });
      }
      expect(payload.query).toMatch(/^mutation\(\$id:ID!\)\{resolveReviewThread/);
      expect(payload.variables).toEqual({ id: thread.id });
      return mutate();
    }
    throw new Error(`unexpected fixture request ${method} ${path}`);
  };
  return {
    config,
    directory,
    request,
    transport,
    root,
    reply,
    pull,
    state,
    native,
    reviews,
    thread,
    readPull,
    verifiedAncestor,
    comparison,
    intent,
    outcome,
    mutate,
    calls,
    receipt,
    receiptBytes,
    historicalCall,
    historicalBytes,
    resolve: (input: unknown = request) =>
      resolveAcceptedThread(config, input, request.session, transport),
  };
}

test("dedicated CLI verifies and resolves once without a reply POST", async () => {
  const f = await fixture();
  const requestPath = join(f.directory, "request.json");
  const configPath = join(f.directory, "config.json");
  await writeFile(requestPath, JSON.stringify(f.request));
  await writeFile(configPath, JSON.stringify(f.config));
  vi.stubGlobal("fetch", f.transport);
  vi.stubEnv("SPUR_SESSION", f.request.session);
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const originalExit = process.exitCode;
  try {
    expect(
      createReviewAppProgram().commands[0]?.commands.map((command) => command.name()),
    ).toContain("resolve");
    await run([
      "node",
      "review-app-cli.js",
      "review-app",
      "resolve",
      "--app-config",
      configPath,
      "--request",
      requestPath,
      "--json",
    ]);
    expect(process.exitCode).toBe(originalExit);
    expect(stdout).toHaveBeenCalledWith(expect.stringContaining('"status":"RESOLVED"'));
  } finally {
    process.exitCode = originalExit;
  }
  expect(f.mutate).toHaveBeenCalledTimes(1);
  expect(f.calls.filter((call) => call.startsWith("POST"))).toEqual([
    "POST /app/installations/2/access_tokens",
    "POST /graphql",
    "POST /graphql",
    "POST /graphql",
    "POST /graphql",
  ]);
  expect(f.readPull).toHaveBeenCalledTimes(6);
  expect(JSON.parse(await readFile(f.outcome, "utf8"))).toMatchObject({
    status: "RESOLVED",
    observedResolved: true,
  });
});

test.for([
  ["repository", { repositoryId: 31 }],
  ["PR", { pr: 8 }],
  ["lane", { lane: "browser" }],
  ["App", { appId: 2 }],
  ["installation", { installationId: 3 }],
  ["head", { H: "d".repeat(40) }],
  ["base", { B: "d".repeat(40) }],
  ["thread", { threadId: "other" }],
  ["root", { comment: 14 }],
  ["reply", { replyId: 22 }],
  ["footer", { replySession: "other" }],
  ["body hash", { replyBodySha256: "d".repeat(64) }],
  ["contract", { contractDigest: "d".repeat(64) }],
  ["approval", { reviewId: 44 }],
  ["body write", { body: "unwanted" }],
] as const)("rejects mismatched %s without submission", async ([, mismatch]) => {
  const f = await fixture();
  await expect(f.resolve({ ...f.request, ...mismatch })).rejects.toThrow("review-app:");
  expect(f.mutate).not.toHaveBeenCalled();
  expect(await readdir(f.directory)).not.toContain(f.intent.split("/").at(-1));
});

test.for([
  "root actor",
  "reply App",
  "reply parent",
  "wrong thread root",
  "detached PR",
  "superseded vote",
  "lane state",
] as const)("rejects changed GitHub evidence for %s", async (mismatch) => {
  const f = await fixture();
  if (mismatch === "root actor") f.root.user.login = "someone-else";
  if (mismatch === "reply App") f.reply.performed_via_github_app = { id: 2 };
  if (mismatch === "reply parent") f.reply.in_reply_to_id = 9;
  if (mismatch === "wrong thread root") f.root.node_id = "PRRC_other";
  if (mismatch === "detached PR") f.pull.base.repo.id = 99;
  if (mismatch === "superseded vote")
    f.reviews.push({
      ...f.native,
      id: 46,
      state: "DISMISSED",
      submitted_at: "2026-12-18T00:51:00Z",
    });
  if (mismatch === "lane state") f.state.B = "d".repeat(40);
  await expect(f.resolve()).rejects.toThrow("review-app: resolve-");
  expect(f.mutate).not.toHaveBeenCalled();
});

test.for(["ordinary reply", "unreachable fix", "verified ancestor"] as const)(
  "checks the verification claim in an exact App reply: %s",
  async (replyKind) => {
    const f = await fixture();
    const message =
      replyKind === "ordinary reply"
        ? "Please provide more evidence."
        : `Verified in ${f.verifiedAncestor.slice(0, 7)}.`;
    f.reply.body = `${message}\n\nWritten by Spur · ${f.request.replySession}`;
    const replyBodySha256 = createHash("sha256").update(f.reply.body).digest("hex");
    if (replyKind === "unreachable fix") f.comparison.merge_base_commit.sha = f.request.B;
    const result = f.resolve({ ...f.request, replyBodySha256 });
    if (replyKind === "verified ancestor") {
      await expect(result).resolves.toMatchObject({ status: "RESOLVED" });
      expect(f.mutate).toHaveBeenCalledTimes(1);
    } else {
      await expect(result).rejects.toThrow("review-app: resolve-verification-");
      expect(f.mutate).not.toHaveBeenCalled();
      await expect(readFile(f.intent)).rejects.toMatchObject({ code: "ENOENT" });
    }
  },
);

test("proven non-submission admits one new claim without rewriting history", async () => {
  const f = await fixture();
  f.readPull.mockImplementation(() => {
    if (f.readPull.mock.calls.length === 4) f.pull.base.sha = "d".repeat(40);
    return Response.json(f.pull);
  });
  await expect(f.resolve()).resolves.toMatchObject({
    status: "NOT_SUBMITTED",
    reason: "revision-changed",
  });
  expect(f.mutate).not.toHaveBeenCalled();
  const intentBytes = await readFile(f.intent, "utf8");
  const outcomeBytes = await readFile(f.outcome, "utf8");
  expect(JSON.parse(intentBytes)).toMatchObject({ status: "UNKNOWN", generation: 1 });
  expect(JSON.parse(outcomeBytes)).toMatchObject({ status: "NOT_SUBMITTED", generation: 1 });

  f.pull.base.sha = f.request.B;
  await expect(f.resolve()).resolves.toMatchObject({ status: "UNKNOWN", generation: 1 });
  const results = await Promise.all([
    f.resolve({ ...f.request, correlation: "retry-first" }),
    f.resolve({ ...f.request, correlation: "retry-second" }),
  ]);
  expect(results.filter((result) => result.status === "RESOLVED")).toEqual([
    expect.objectContaining({ generation: 2 }),
  ]);
  expect(f.mutate).toHaveBeenCalledTimes(1);
  await expect(f.resolve({ ...f.request, correlation: "after-retry" })).resolves.toMatchObject({
    status: "ALREADY_RESOLVED",
    generation: 2,
  });
  expect(await readFile(f.intent, "utf8")).toBe(intentBytes);
  expect(await readFile(f.outcome, "utf8")).toBe(outcomeBytes);
});

test("post-effect drift records observed revisions without resolution credit", async () => {
  const f = await fixture();
  f.mutate.mockImplementation(async () => {
    f.thread.isResolved = true;
    f.pull.head.sha = "d".repeat(40);
    return Response.json({ data: { resolveReviewThread: { thread: f.thread } } });
  });
  await expect(f.resolve()).resolves.toMatchObject({
    status: "DRIFT",
    H: f.request.H,
    B: f.request.B,
    acknowledged: true,
    observed: { H: "d".repeat(40), B: f.request.B },
  });
  expect(f.mutate).toHaveBeenCalledTimes(1);
});

test("already resolved returns verified readback and does not reserve a submission", async () => {
  const f = await fixture();
  f.thread.isResolved = true;
  await expect(f.resolve()).resolves.toMatchObject({
    status: "ALREADY_RESOLVED",
    generation: null,
    observedResolved: true,
  });
  expect(f.mutate).not.toHaveBeenCalled();
  await expect(readFile(f.intent)).rejects.toMatchObject({ code: "ENOENT" });
});

test.for(["different revision", "invalid intent"] as const)(
  "resolved readback returns no generation for %s",
  async (intent) => {
    const f = await fixture();
    f.thread.isResolved = true;
    const previous =
      intent === "invalid intent"
        ? "{"
        : JSON.stringify({
            ...f.request,
            H: "d".repeat(40),
            version: 1,
            generation: 1,
            status: "UNKNOWN",
          });
    await writeFile(f.intent, previous);
    await expect(f.resolve()).resolves.toMatchObject({
      status: "ALREADY_RESOLVED",
      generation: null,
      observedResolved: true,
    });
    expect(f.mutate).not.toHaveBeenCalled();
    expect(await readFile(f.intent, "utf8")).toBe(previous);
    f.thread.isResolved = false;
    await expect(f.resolve()).resolves.toMatchObject({ status: "UNKNOWN" });
    expect(f.mutate).not.toHaveBeenCalled();
  },
);

test("concurrent and later correlations cannot replay a lost response or rewrite history", async () => {
  const f = await fixture();
  let finish!: () => void;
  const response = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const started = new Promise<void>((resolve) => {
    f.mutate.mockImplementation(async () => {
      resolve();
      await response;
      throw new Error("fixture response lost");
    });
  });
  const first = f.resolve();
  try {
    await Promise.race([started, first]);
    expect(JSON.parse(await readFile(f.intent, "utf8"))).toMatchObject({
      correlation: f.request.correlation,
    });
    await expect(f.resolve({ ...f.request, correlation: "concurrent" })).resolves.toMatchObject({
      status: "UNKNOWN",
      reason: "prior-submission-intent",
    });
  } finally {
    finish();
  }
  await expect(first).resolves.toMatchObject({ status: "UNKNOWN", observedResolved: false });
  const outcomeBytes = await readFile(f.outcome, "utf8");
  await expect(f.resolve({ ...f.request, correlation: "later" })).resolves.toMatchObject({
    status: "UNKNOWN",
  });
  f.thread.isResolved = true;
  await expect(f.resolve({ ...f.request, correlation: "readback" })).resolves.toMatchObject({
    status: "ALREADY_RESOLVED",
    generation: 1,
  });
  expect(f.mutate).toHaveBeenCalledTimes(1);
  expect(await readFile(f.outcome, "utf8")).toBe(outcomeBytes);
  expect(await readFile(f.receipt, "utf8")).toBe(f.receiptBytes);
  expect(await readFile(f.historicalCall, "utf8")).toBe(f.historicalBytes);
});

test("shared authentication does not retry a rejected mutation", async () => {
  const f = await fixture();
  f.mutate.mockResolvedValue(new Response(null, { status: 401 }));
  await expect(f.resolve()).resolves.toMatchObject({
    status: "UNKNOWN",
    mutation: { reason: "http-error", httpStatus: 401 },
  });
  expect(f.mutate).toHaveBeenCalledTimes(1);
});

test("a lost response remains unknown when postflight observes resolution", async () => {
  const f = await fixture();
  f.mutate.mockImplementation(async () => {
    f.thread.isResolved = true;
    throw new Error("fixture response lost after effect");
  });
  await expect(f.resolve()).resolves.toMatchObject({
    status: "UNKNOWN",
    acknowledged: false,
    observedResolved: true,
  });
  await expect(f.resolve()).resolves.toMatchObject({ status: "ALREADY_RESOLVED", generation: 1 });
  expect(f.mutate).toHaveBeenCalledTimes(1);
  expect(JSON.parse(await readFile(f.outcome, "utf8"))).toMatchObject({ status: "UNKNOWN" });
});

test("a process restart honors a durable intent with no outcome", async () => {
  const f = await fixture();
  const prior = JSON.stringify({ ...f.request, correlation: "interrupted", status: "UNKNOWN" });
  await writeFile(f.intent, prior);
  await expect(f.resolve()).resolves.toMatchObject({
    status: "UNKNOWN",
    reason: "prior-submission-intent",
  });
  expect(f.mutate).not.toHaveBeenCalled();
  expect(await readFile(f.intent, "utf8")).toBe(prior);
  await expect(readFile(f.outcome)).rejects.toMatchObject({ code: "ENOENT" });
});
