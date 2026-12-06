import { expect, test, vi } from "vitest";
import { pathToFileURL } from "node:url";
import { readFile } from "node:fs/promises";
import { parse } from "yaml";
import type * as GateModule from "../../src/review-gate.js";
import { plan, capability } from "./review-feedback.fixture.js";
import {
  evaluateSnapshot,
  changedEvidenceCategories,
  readGateSnapshot,
  GateGitHub,
  type GateSnapshot,
  type GatePolicy,
} from "../../src/review-gate.js";
import { produceGates, verifyWake } from "../../src/review-gate-producer.js";
import {
  stateBody,
  readStateBody,
  stateMarker,
  consentMarker,
  consentBody,
  type LaneState,
} from "../../src/review-state.js";
import { manifestDigest, baselineDigest } from "../../src/review-interface.js";
import { object } from "../../src/github-app.js";
const H = "a".repeat(40),
  B = "b".repeat(40),
  M = "d".repeat(40);
const policy: GatePolicy = {
  repository: "owner/repo",
  baseBranch: "main",
  codeActor: 11,
  browserActor: 12,
  ciWorkflowId: 100,
  ciJobs: ["Quality", "E2E"],
};
function requestBody(options: RequestInit | undefined): Record<string, unknown> {
  try {
    return object(JSON.parse(String(options?.body)));
  } catch {
    throw new Error("invalid fixture request body");
  }
}
function fixture(): GateSnapshot {
  return {
    pr: {
      state: "open",
      draft: false,
      user: { id: 9 },
      head: { sha: H, ref: "feature/example", repo: { full_name: "contributor/fork" } },
      base: { sha: B, ref: "main", repo: { full_name: "owner/repo" } },
    },
    reviews: [11, 12].map((id) => ({
      id,
      user: { id, type: "Bot" },
      state: "APPROVED",
      commit_id: H,
      body: "Review conclusion",
      submitted_at: "2026-10-05T12:00:00Z",
    })),
    comments: [11, 12].map((id) => ({
      id,
      user: { id, type: "Bot" },
      body: stateBody({
        version: 1,
        repo: "owner/repo",
        pr: 5,
        lane: id === 11 ? "code" : "browser",
        session: `review-${id}`,
        attempt: "a",
        H,
        B,
        evidenceDigest: "c".repeat(64),
        status: "APPROVED",
        reviewId: id,
        assessment: {
          status: "N/A",
          manifest: { version: 1, repository: "owner/repo", baseBranch: "main", surfaces: [] },
          dispositions: [
            {
              path: "internal.ts",
              callers: ["main"],
              surfaceIds: [],
              evidence: ["internal call contract unchanged"],
            },
          ],
        },
      } satisfies LaneState),
    })),
    files: [{ filename: "internal.ts" }],
    unresolved: 0,
    runs: [
      {
        id: 1,
        workflow_id: 100,
        path: ".github/workflows/ci.yml@refs/pull/5/merge",
        repository: { full_name: "owner/repo" },
        event: "pull_request",
        pull_requests: [{ number: 5, head: { sha: H }, base: { sha: B } }],
        head_sha: H,
        head_branch: "feature/example",
        display_title: `Spur CI v1 REF=refs/pull/5/merge M=${M}`,
        run_started_at: "2026-10-05T12:00:00Z",
        status: "completed",
        conclusion: "success",
        run_attempt: 1,
      },
    ],
    jobs: policy.ciJobs.map((name) => ({
      name,
      run_id: 1,
      run_attempt: 1,
      status: "completed",
      conclusion: "success",
    })),
    ciAnchors: [{ runId: 1, merge: M, parents: [B, H] }],
  };
}
const strictPolicy = {
  ...policy,
  ciJobs: ["Quality", "Playwright E2E", "Runtime Integration", "Real-Agent Smoke"],
};
type GateReader = Pick<typeof GateModule, "GateGitHub" | "readGateSnapshot" | "evaluateSnapshot">;
function sameRepositoryFixture(): GateSnapshot {
  const snapshot = fixture();
  for (const branch of ["head", "base"])
    (snapshot.pr[branch] as Record<string, unknown>).repo = {
      id: 1175941090,
      full_name: policy.repository,
      pushed_at: "2026-10-05T12:00:00Z",
    };
  return snapshot;
}
test.each(["head", "base", "both"])(
  "coupled %s repository timestamps preserve approved and blocked evidence without mutation",
  (branch) => {
    for (const blocked of [false, true]) {
      const before = sameRepositoryFixture();
      if (blocked) before.unresolved = 1;
      const after = structuredClone(before);
      for (const name of ["head", "base"]) {
        const data = after.pr[name] as { repo: Record<string, unknown> };
        if (branch === name || branch === "both") data.repo.pushed_at = null;
        Object.freeze(data.repo);
        Object.freeze(data);
      }
      Object.freeze(after.pr);
      Object.freeze(after);
      const raw = JSON.stringify(after);
      expect(evaluateSnapshot(policy, 5, before).status).toBe(blocked ? "BLOCKED" : "APPROVED");
      expect(evaluateSnapshot(policy, 5, after)).toEqual(evaluateSnapshot(policy, 5, before));
      expect(changedEvidenceCategories(before, after)).toBe("other evidence");
      expect(JSON.stringify(after)).toBe(raw);
    }
  },
);
test.each([
  ["id", undefined],
  ["id", null],
  ["id", "1175941090"],
  ["id", 0],
  ["id", -1],
  ["id", 1.5],
  ["id", NaN],
  ["id", Infinity],
  ["id", Number.MAX_SAFE_INTEGER + 1],
  ["id", 2],
  ["full_name", undefined],
  ["full_name", null],
  ["full_name", ""],
  ["full_name", "owner/repo/extra"],
  ["full_name", " owner/repo"],
  ["full_name", "other/repo"],
] as const)("blocked ambiguous repository %s=%s retains coupled head timestamp", (key, value) => {
  for (const branch of ["head", "base"]) {
    const before = sameRepositoryFixture();
    before.unresolved = 1;
    (before.pr[branch] as { repo: Record<string, unknown> }).repo[key] = value;
    const after = structuredClone(before);
    for (const name of ["head", "base"])
      (after.pr[name] as { repo: Record<string, unknown> }).repo.pushed_at = "changed";
    expect(evaluateSnapshot(policy, 5, after).fingerprint).toBe(
      evaluateSnapshot(policy, 5, before).fingerprint,
    );
    expect(changedEvidenceCategories(before, after)).toBe("pr");
  }
});
test.each(["__proto__", "constructor", "prototype", "toJSON", "id", "full_name"])(
  "blocked repository clone retains own %s evidence and raw bytes",
  (key) => {
    const before = sameRepositoryFixture();
    before.unresolved = 1;
    const after = structuredClone(before);
    const repo = (after.pr.head as { repo: Record<string, unknown> }).repo;
    Object.defineProperty(repo, key, { value: "changed", enumerable: true });
    Object.freeze(repo);
    const raw = JSON.stringify(after);
    expect(evaluateSnapshot(policy, 5, after).fingerprint).toBe(
      evaluateSnapshot(policy, 5, before).fingerprint,
    );
    expect(changedEvidenceCategories(before, after)).toBe("pr");
    expect(JSON.stringify(after)).toBe(raw);
  },
);
test.each([
  ["created_at", "pr"],
  ["updated_at", "pr"],
  ["identity", "pr"],
  ["reviews", "reviews"],
  ["comments", "comments"],
  ["files", "files"],
  ["runs", "ci"],
  ["jobs", "jobs"],
  ["ciAnchors", "anchors"],
])("coupled repository timestamps retain blocked %s security evidence", (field, category) => {
  const before = sameRepositoryFixture();
  before.unresolved = 1;
  const after = structuredClone(before);
  for (const name of ["head", "base"])
    (after.pr[name] as { repo: Record<string, unknown> }).repo.pushed_at = "changed";
  if (field === "identity")
    for (const name of ["head", "base"])
      (after.pr[name] as { repo: Record<string, unknown> }).repo.id = 2;
  else if (field === "created_at" || field === "updated_at") after.pr[field] = "changed";
  else if (field === "ciAnchors") {
    const anchor = after.ciAnchors[0];
    if (!anchor) throw new Error("missing fixture anchor");
    anchor.merge = "e".repeat(40);
  } else {
    const key = field as "reviews" | "comments" | "files" | "runs" | "jobs";
    after[key][0] = { ...after[key][0], secret: "private-value" };
  }
  expect(evaluateSnapshot(policy, 5, after).fingerprint).toBe(
    evaluateSnapshot(policy, 5, before).fingerprint,
  );
  expect(changedEvidenceCategories(before, after)).toBe(category);
  expect(changedEvidenceCategories(before, after)).not.toContain("private-value");
});
test("changed evidence diagnostics contain only fixed categories", () => {
  const before = sameRepositoryFixture(),
    after = structuredClone(before);
  after.pr.secret = "private-value";
  after.reviews.push({ secret: "private-value" });
  after.comments.push({ secret: "private-value" });
  after.files.push({ secret: "private-value" });
  after.unresolved = 1;
  after.runs.push({ secret: "private-value" });
  after.ciAnchors.push({ runId: 2, merge: "secret", parents: [] });
  after.jobs.push({ secret: "private-value" });
  expect(changedEvidenceCategories(before, after)).toBe(
    "pr, reviews, comments, files, threads, ci, anchors, jobs",
  );
});
function unlistedJob() {
  return {
    id: 113418892331,
    name: "Spur Approval Gate",
    run_id: 1,
    run_attempt: 1,
    status: "completed",
    conclusion: "failure",
  };
}
test.each(["insert", "remove", "id", "status", "conclusion"])(
  "approved evidence ignores valid unlisted job %s",
  (mode) => {
    const before = fixture();
    if (mode !== "insert") before.jobs.push(unlistedJob());
    const after = structuredClone(before);
    if (mode === "insert") after.jobs.push(unlistedJob());
    else if (mode === "remove") after.jobs.pop();
    else {
      const extra = after.jobs.at(-1);
      if (!extra) throw new Error("missing fixture job");
      if (mode === "id") extra.id = 99;
      if (mode === "status") extra.status = "in_progress";
      if (mode === "conclusion") extra.conclusion = "success";
    }
    const original = structuredClone(after);
    const initial = evaluateSnapshot(policy, 5, before);
    expect(initial.status).toBe("APPROVED");
    expect(evaluateSnapshot(policy, 5, after)).toEqual(initial);
    expect(after).toEqual(original);
  },
);
test.each(["required", "unlisted"])("%s jobs require every row identity field", (mode) => {
  const faults: [string, unknown][] = [
    ["name", undefined],
    ["name", ""],
    ["name", 7],
    ...["run_id", "run_attempt"].flatMap((field) =>
      [undefined, null, 1.5, true, 0, -1, 2].map((value): [string, unknown] => [field, value]),
    ),
  ];
  for (const [field, value] of faults) {
    const snapshot = fixture();
    if (mode === "unlisted") snapshot.jobs.push(unlistedJob());
    const job = mode === "required" ? snapshot.jobs[0] : snapshot.jobs.at(-1);
    if (!job) throw new Error("missing fixture job");
    if (value === undefined) {
      if (field === "name") delete job.name;
      if (field === "run_id") delete job.run_id;
      if (field === "run_attempt") delete job.run_attempt;
    } else job[field] = value;
    expect(evaluateSnapshot(policy, 5, snapshot).status, `${field}:${String(value)}`).toBe(
      "BLOCKED",
    );
  }
});
test.each(["success", "failure", "in_progress"])("duplicate required %s row blocks", (status) => {
  const snapshot = fixture();
  snapshot.jobs.push({
    ...snapshot.jobs[0],
    status: status === "in_progress" ? status : "completed",
    conclusion: status,
  });
  snapshot.jobs.push(unlistedJob());
  expect(evaluateSnapshot(policy, 5, snapshot).status).toBe("BLOCKED");
});
test("a configured Gate name remains required and selected run failure blocks", () => {
  const snapshot = fixture();
  snapshot.jobs.push(unlistedJob());
  expect(
    evaluateSnapshot({ ...policy, ciJobs: [...policy.ciJobs, unlistedJob().name] }, 5, snapshot)
      .status,
  ).toBe("BLOCKED");
  snapshot.runs[0] = { ...snapshot.runs[0], conclusion: "failure" };
  expect(evaluateSnapshot(policy, 5, snapshot).reason).toBe("ci-not-success");
});
const equivalentChanges = [
  "pr-order",
  "mergeable-state",
  "updated-at",
  "jobs-order",
  "association-order",
  "noncandidate-updated-at",
  "noncandidate-insert",
  "noncandidate-delete",
  "noncandidate-metadata",
] as const;
function addOtherPr(snapshot: GateSnapshot) {
  snapshot.runs.push({
    ...snapshot.runs[0],
    id: 2,
    head_sha: "e".repeat(40),
    path: ".github/workflows/ci.yml@refs/pull/6/merge",
    display_title: `Spur CI v1 REF=refs/pull/6/merge M=${"e".repeat(40)}`,
    pull_requests: [{ number: 6, head: { sha: "f".repeat(40) }, base: { sha: B } }],
  });
  snapshot.ciAnchors.push({ runId: 2, merge: "e".repeat(40), parents: [B, "f".repeat(40)] });
}
function changeEquivalent(snapshot: GateSnapshot, mode: string) {
  if (mode === "pr-order") snapshot.pr = Object.fromEntries(Object.entries(snapshot.pr).reverse());
  if (mode === "mergeable-state") snapshot.pr.mergeable_state = "blocked";
  if (mode === "updated-at") snapshot.pr.updated_at = "2026-10-06T12:00:00Z";
  if (mode === "jobs-order") snapshot.jobs.reverse();
  if (mode === "association-order") {
    const run = snapshot.runs[0];
    if (!run) throw new Error("missing fixture run");
    run.pull_requests = [{ base: { sha: B }, head: { sha: H }, number: 5 }];
  }
  if (mode === "noncandidate-updated-at") {
    snapshot.runs[1] = { ...snapshot.runs[1], updated_at: "2026-10-07T12:00:00Z" };
  }
  if (mode === "noncandidate-insert") addOtherPr(snapshot);
  if (mode === "noncandidate-delete") {
    snapshot.runs.pop();
    snapshot.ciAnchors.pop();
  }
  if (mode === "noncandidate-metadata") {
    const run = snapshot.runs[1];
    if (!run) throw new Error("missing other PR fixture");
    Object.assign(run, {
      id: 3,
      status: "queued",
      conclusion: null,
      run_attempt: 2,
      run_started_at: "2026-10-07T12:00:00Z",
      updated_at: "2026-10-07T12:00:00Z",
      path: ".github/workflows/ci.yml@refs/pull/7/merge",
      display_title: `Spur CI v1 REF=refs/pull/7/merge M=${"e".repeat(40)}`,
      pull_requests: [{ number: 7, head: { sha: "f".repeat(40) }, base: { sha: B } }],
    });
    snapshot.ciAnchors[1] = { runId: 3, merge: "e".repeat(40), parents: ["f".repeat(40), B] };
  }
}
test.each(equivalentChanges)(
  "approved evidence ignores %s without changing source arrays",
  (mode) => {
    const before = fixture();
    if (
      mode === "noncandidate-delete" ||
      mode === "noncandidate-metadata" ||
      mode === "noncandidate-updated-at"
    )
      addOtherPr(before);
    const after = structuredClone(before);
    changeEquivalent(after, mode);
    const original = structuredClone(after);
    const initial = evaluateSnapshot(policy, 5, before);
    const current = evaluateSnapshot(policy, 5, after);
    expect(initial.status).toBe("APPROVED");
    expect(current).toEqual(initial);
    expect(after).toEqual(original);
  },
);
test.each([
  "attempt",
  "run",
  "job-id",
  "merged",
  "head-repository",
  "review-body",
  "review-time",
  "review-order",
  "lane-attempt",
  "lane-evidence",
  "lane-callers",
  "candidate-transition",
  "association-own-key",
])("approved evidence retains %s identity even when both evaluations approve", (mode) => {
  const before = fixture(),
    after = fixture();
  const run = after.runs[0];
  if (!run) throw new Error("missing fixture run");
  if (mode === "attempt") {
    run.run_attempt = 2;
    after.jobs.forEach((job) => {
      job.run_attempt = 2;
    });
  }
  if (mode === "run") {
    run.id = 2;
    after.jobs.forEach((job) => {
      job.run_id = 2;
    });
    after.ciAnchors[0] = { runId: 2, merge: M, parents: [B, H] };
  }
  if (mode === "job-id") after.jobs[0] = { ...after.jobs[0], id: 50 };
  if (mode === "merged") after.pr.merged = true;
  if (mode === "head-repository")
    after.pr.head = { ...(after.pr.head as object), repo: { full_name: "other/fork" } };
  if (mode === "review-body") after.reviews[0] = { ...after.reviews[0], body: "Different proof" };
  if (mode === "review-time")
    after.reviews[0] = { ...after.reviews[0], submitted_at: "2026-10-05T13:00:00Z" };
  if (mode === "review-order") after.reviews.reverse();
  if (mode === "lane-attempt")
    after.comments[0] = {
      ...after.comments[0],
      body: stateBody({ ...readStateBody(String(after.comments[0]?.body)), attempt: "b" }),
    };
  if (mode === "lane-evidence")
    after.comments[0] = {
      ...after.comments[0],
      body: stateBody({
        ...readStateBody(String(after.comments[0]?.body)),
        evidenceDigest: "d".repeat(64),
      }),
    };
  if (mode === "lane-callers") {
    const state = readStateBody(String(after.comments[0]?.body));
    if (!state.assessment) throw new Error("missing assessment");
    state.assessment.dispositions[0] = {
      ...state.assessment.dispositions[0],
      path: "internal.ts",
      callers: ["other"],
      surfaceIds: [],
      evidence: ["different proof"],
    };
    after.comments[0] = { ...after.comments[0], body: stateBody(state) };
  }
  if (mode === "candidate-transition") {
    addOtherPr(before);
    addOtherPr(after);
    after.runs[1] = { ...after.runs[0], id: 2, run_started_at: "2026-10-04T12:00:00Z" };
    after.ciAnchors[1] = { runId: 2, merge: M, parents: [B, H] };
  }
  if (mode === "association-own-key")
    run.pull_requests = [
      {
        number: 5,
        head: { sha: H },
        base: { sha: B },
        ...Object.fromEntries([
          ["__proto__", "proof"],
          ["constructor", "proof"],
        ]),
      },
    ];
  const initial = evaluateSnapshot(policy, 5, before),
    current = evaluateSnapshot(policy, 5, after);
  expect(initial.status).toBe("APPROVED");
  expect(current.status).toBe("APPROVED");
  expect(current.fingerprint).not.toBe(initial.fingerprint);
});
test("ignored partial native history stays approved and remains evidence", () => {
  const before = fixture(),
    after = fixture();
  after.reviews.push({
    id: 50,
    user: { id: 50 },
    state: "COMMENTED",
    submitted_at: null,
    body: { partial: true },
  });
  const initial = evaluateSnapshot(policy, 5, before),
    current = evaluateSnapshot(policy, 5, after);
  expect(current.status).toBe("APPROVED");
  expect(current.fingerprint).not.toBe(initial.fingerprint);
});
test("association serialization preserves own reserved keys and ignores their insertion order", () => {
  const before = fixture(),
    after = fixture();
  const association = {
    number: 5,
    head: { sha: H },
    base: { sha: B },
    ...Object.fromEntries([
      ["__proto__", "proof"],
      ["constructor", "proof"],
    ]),
  };
  before.runs[0] = { ...before.runs[0], pull_requests: [association] };
  after.runs[0] = {
    ...after.runs[0],
    pull_requests: [Object.fromEntries(Object.entries(association).reverse())],
  };
  expect(evaluateSnapshot(policy, 5, before)).toEqual(evaluateSnapshot(policy, 5, after));
});
test.each([
  "H",
  "B",
  "repository",
  "base-ref",
  "head-ref",
  "closed",
  "draft",
  "author",
  "actor",
  "native-sha",
  "native-type",
  "native-id",
  "lane-status",
  "lane-scope",
  "lane-assessment",
  "workflow",
  "source",
  "active-order",
  "tied-ci-time",
])("security boundary %s remains blocked and cannot match approved evidence", (mode) => {
  const before = fixture(),
    after = fixture();
  if (mode === "H") after.pr.head = { ...(after.pr.head as object), sha: "f".repeat(40) };
  if (mode === "B") after.pr.base = { ...(after.pr.base as object), sha: "f".repeat(40) };
  if (mode === "repository")
    after.pr.base = { ...(after.pr.base as object), repo: { full_name: "other/repo" } };
  if (mode === "base-ref") after.pr.base = { ...(after.pr.base as object), ref: "other" };
  if (mode === "head-ref") after.pr.head = { ...(after.pr.head as object), ref: "other" };
  if (mode === "closed") after.pr.state = "closed";
  if (mode === "draft") after.pr.draft = true;
  if (mode === "author") after.pr.user = { id: 11 };
  if (mode === "actor") after.reviews[0] = { ...after.reviews[0], user: { id: 50, type: "Bot" } };
  if (mode === "native-sha") after.reviews[0] = { ...after.reviews[0], commit_id: "f".repeat(40) };
  if (mode === "native-type")
    after.reviews[0] = { ...after.reviews[0], user: { id: 11, type: "User" } };
  if (mode === "native-id") after.reviews[0] = { ...after.reviews[0], id: 50 };
  if (mode.startsWith("lane-")) {
    const state = readStateBody(String(after.comments[0]?.body));
    if (mode === "lane-status") state.status = "BLOCKED";
    if (mode === "lane-scope") state.repo = "other/repo";
    if (mode === "lane-assessment" && state.assessment) state.assessment.status = "unknown";
    // Raw envelope bypasses outbound validation to exercise the existing gate parser.
    after.comments[0] = { ...after.comments[0], body: `${stateMarker}${JSON.stringify(state)}` };
  }
  if (mode === "workflow") after.runs[0] = { ...after.runs[0], workflow_id: 101 };
  if (mode === "source") after.runs[0] = { ...after.runs[0], event: "push" };
  if (mode === "active-order" || mode === "tied-ci-time") {
    after.runs.push({
      ...after.runs[0],
      id: 2,
      ...(mode === "active-order" ? { status: "queued" } : {}),
    });
    after.ciAnchors.push({ runId: 2, merge: M, parents: [B, H] });
  }
  const initial = evaluateSnapshot(policy, 5, before),
    current = evaluateSnapshot(policy, 5, after);
  expect(current.status).toBe("BLOCKED");
  expect(current.fingerprint).not.toBe(initial.fingerprint);
});
test.each([
  "duplicate",
  "mixed-duplicate",
  "missing-run",
  "missing-attempt",
  "duplicate-anchor",
  "reverse-parents",
  "threads",
  "malformed-history",
  "malformed-lane",
  "newer-native",
  "coverage",
])("blocked %s cannot share the approved fingerprint under row permutations", (mode) => {
  const before = fixture(),
    after = fixture();
  if (mode === "duplicate") after.jobs.push({ ...after.jobs[0] });
  if (mode === "mixed-duplicate") after.jobs[1] = { ...after.jobs[0], conclusion: "failure" };
  if (mode === "missing-run") delete after.jobs[0]?.run_id;
  if (mode === "missing-attempt") delete after.jobs[0]?.run_attempt;
  if (mode === "duplicate-anchor") {
    before.ciAnchors.push({ runId: 1, merge: M, parents: [H, B] });
    after.ciAnchors = [...before.ciAnchors].reverse();
  }
  if (mode === "reverse-parents") after.ciAnchors[0]?.parents.reverse();
  if (mode === "threads") after.unresolved = 1;
  if (mode === "malformed-history")
    after.reviews.push({ ...after.reviews[0], id: 3, submitted_at: "invalid" });
  if (mode === "malformed-lane")
    after.comments[0] = {
      ...after.comments[0],
      body: String(after.comments[0]?.body) + "\ngarbage",
    };
  if (mode === "newer-native")
    after.reviews.push({
      ...after.reviews[0],
      id: 30,
      state: "DISMISSED",
      submitted_at: "2026-10-05T13:00:00Z",
    });
  if (mode === "coverage") after.files.push({ filename: "uncovered.ts" });
  const initial = evaluateSnapshot(policy, 5, before);
  expect(initial.status).toBe("APPROVED");
  for (const jobs of [after.jobs, [...after.jobs].reverse()]) {
    const result = evaluateSnapshot(policy, 5, { ...after, jobs });
    expect(result.status).toBe("BLOCKED");
    expect(result.fingerprint).not.toBe(initial.fingerprint);
  }
});
async function readCiFixture(
  snapshot: GateSnapshot,
  options: {
    commit?: Record<string, unknown> | null;
    attemptMismatch?: boolean;
    runMismatch?: boolean;
    jobFault?: string;
    extraJob?: Record<string, unknown>;
    historicalCommit?: Record<string, unknown>;
    associationMismatch?: boolean;
    ignoreRunFilter?: boolean;
    threadFault?: "graphql" | "node" | "cursor";
  } = {},
  gate: GateReader = { GateGitHub, readGateSnapshot, evaluateSnapshot },
) {
  const paths: string[] = [];
  const runListUrls: string[] = [];
  const api = new gate.GateGitHub("fixture", async (url) => {
    const parsed = new URL(String(url));
    const path = parsed.pathname;
    paths.push(path);
    if (path === "/graphql")
      return Response.json({
        ...(options.threadFault === "graphql" ? { errors: [{ message: "unavailable" }] } : {}),
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                nodes: options.threadFault === "node" ? [{ isResolved: null }] : [],
                pageInfo:
                  options.threadFault === "cursor"
                    ? { hasNextPage: true, endCursor: null }
                    : { hasNextPage: false },
              },
            },
          },
        },
      });
    if (path.endsWith("/pulls/5")) return Response.json(snapshot.pr);
    if (path.endsWith("/reviews")) return Response.json(snapshot.reviews);
    if (path.endsWith("/comments")) return Response.json(snapshot.comments);
    if (path.endsWith("/files")) return Response.json(snapshot.files);
    if (path.endsWith("/runs")) {
      runListUrls.push(parsed.search);
      const headSha = parsed.searchParams.get("head_sha");
      return Response.json({
        workflow_runs:
          options.ignoreRunFilter || !headSha
            ? snapshot.runs
            : snapshot.runs.filter((run) => run.head_sha === headSha),
      });
    }
    if (path.endsWith(`/commits/${M}`)) {
      if (options.commit === null) return new Response("missing", { status: 404 });
      return Response.json(options.commit ?? { sha: M, parents: [{ sha: B }, { sha: H }] });
    }
    if (path.includes("/commits/"))
      return options.historicalCommit
        ? Response.json(options.historicalCommit)
        : new Response("unavailable", { status: 404 });
    const match = /\/actions\/runs\/(\d+)(?:\/attempts\/(\d+))?(\/jobs)?$/.exec(path);
    if (match) {
      const run = snapshot.runs.find((value) => value.id === Number(match[1]));
      if (!run) throw new Error("unknown run");
      if (match[3]) {
        const jobs: GateSnapshot["jobs"] = strictPolicy.ciJobs.map((name) => ({
          name,
          run_id: run.id,
          run_attempt: Number(match[2]),
          status: options.jobFault === "pending" ? "in_progress" : "completed",
          conclusion: options.jobFault ?? "success",
        }));
        if (options.jobFault === "missing") jobs.pop();
        if (options.extraJob) jobs.push(options.extraJob);
        return Response.json({ jobs });
      }
      return Response.json(
        match[2] && options.associationMismatch
          ? { ...run, pull_requests: [] }
          : match[2] && options.attemptMismatch
            ? { ...run, run_attempt: Number(match[2]) + 1 }
            : options.runMismatch
              ? { ...run, head_sha: "f".repeat(40) }
              : run,
      );
    }
    throw new Error("unexpected CI fixture API");
  });
  const fresh = await gate.readGateSnapshot(api, strictPolicy, 5);
  return {
    result: gate.evaluateSnapshot(strictPolicy, 5, fresh),
    paths,
    runListUrls,
    snapshot: fresh,
  };
}
test("workflow runs list is scoped to the PR head and read once", async () => {
  const { runListUrls } = await readCiFixture(fixture());
  expect(runListUrls).toEqual([`?head_sha=${H}&per_page=100&page=1`]);
});
test("a listed run with another head is never fetched and cannot change the verdict", async () => {
  const snapshot = fixture();
  snapshot.runs.push({
    ...snapshot.runs[0],
    id: 7,
    head_sha: "f".repeat(40),
    run_started_at: "2026-10-05T13:00:00Z",
    status: "in_progress",
    conclusion: null,
  });
  const { result, paths } = await readCiFixture(snapshot, { ignoreRunFilter: true });
  expect(result.status).toBe("APPROVED");
  expect(paths.some((path) => path.includes("/actions/runs/7"))).toBe(false);
});
test.each([5, 6])(
  "a newer same-head run titled for PR 6 with association %i blocks and never approves",
  async (associated) => {
    const snapshot = fixture();
    const otherM = "e".repeat(40);
    snapshot.runs.push({
      ...snapshot.runs[0],
      id: 8,
      display_title: `Spur CI v1 REF=refs/pull/6/merge M=${otherM}`,
      pull_requests: [{ number: associated, head: { sha: H }, base: { sha: B } }],
      run_started_at: "2026-10-05T13:00:00Z",
    });
    const { result } = await readCiFixture(snapshot, {
      historicalCommit: { sha: otherM, parents: [{ sha: B }, { sha: H }] },
    });
    expect(result.status).toBe("BLOCKED");
    expect(result.reason).toBe("ci-not-success");
  },
);
test("malformed head sha rejects before any actions request", async () => {
  const snapshot = fixture();
  snapshot.pr.head = { ...(snapshot.pr.head as object), sha: "not-a-sha" };
  const paths: string[] = [];
  const api = new GateGitHub("fixture", async (url) => {
    const path = new URL(String(url)).pathname;
    paths.push(path);
    if (path.endsWith("/pulls/5")) return Response.json(snapshot.pr);
    return Response.json([]);
  });
  await expect(readGateSnapshot(api, strictPolicy, 5)).rejects.toThrow("gate-response");
  expect(paths.some((path) => path.includes("/actions/"))).toBe(false);
});
test("evaluator ignores non-head runs and never approves a merge-head run", () => {
  const snapshot = fixture();
  snapshot.runs.push({
    ...snapshot.runs[0],
    id: 7,
    head_sha: "f".repeat(40),
    run_started_at: "2026-10-05T13:00:00Z",
    status: "in_progress",
    conclusion: null,
  });
  expect(evaluateSnapshot(policy, 5, snapshot).status).toBe("APPROVED");
  const merged = fixture();
  const run = merged.runs[0];
  if (!run) throw new Error("missing fixture run");
  run.head_sha = M;
  const result = evaluateSnapshot(policy, 5, merged);
  expect(result.status).toBe("BLOCKED");
  expect(result.reason).toBe("ci-not-success");
});
test("blocked fingerprint covers only reason, head and base", () => {
  const blockedFixture = () => {
    const snapshot = fixture();
    snapshot.reviews = [];
    return snapshot;
  };
  const first = evaluateSnapshot(policy, 5, blockedFixture());
  expect(first.status).toBe("BLOCKED");
  const churned = blockedFixture();
  const base = churned.pr.base as { repo: Record<string, unknown> };
  Object.assign(churned.pr, { updated_at: "x", mergeable_state: "clean" });
  Object.assign(base.repo, { pushed_at: "y", open_issues_count: 99 });
  churned.comments = churned.comments.map((row) => ({ ...row, updated_at: "z" }));
  churned.runs = churned.runs.map((row) => ({ ...row, updated_at: "w" }));
  const second = evaluateSnapshot(policy, 5, churned);
  expect(second.fingerprint).toBe(first.fingerprint);
  const otherReason = fixture();
  otherReason.unresolved = 1;
  const reasonResult = evaluateSnapshot(policy, 5, otherReason);
  expect(reasonResult.status).toBe("BLOCKED");
  expect(reasonResult.reason).not.toBe(first.reason);
  expect(reasonResult.fingerprint).not.toBe(first.fingerprint);
  const otherHead = blockedFixture();
  otherHead.pr.head = { ...(otherHead.pr.head as object), sha: "c".repeat(40) };
  expect(evaluateSnapshot(policy, 5, otherHead).fingerprint).not.toBe(first.fingerprint);
  const otherBase = blockedFixture();
  otherBase.pr.base = { ...(otherBase.pr.base as object), sha: "c".repeat(40) };
  expect(evaluateSnapshot(policy, 5, otherBase).fingerprint).not.toBe(first.fingerprint);
  expect(evaluateSnapshot(policy, 5, fixture()).fingerprint).not.toBe(first.fingerprint);
});
test.each(["source", "built"])(
  "%s HTTP reader retains five raw rows and approves four required jobs",
  async (mode) => {
    const gate: GateReader =
      mode === "built"
        ? await import(
            /* @vite-ignore */ pathToFileURL(`${process.cwd()}/dist/review-gate.js`).href
          )
        : { GateGitHub, readGateSnapshot, evaluateSnapshot };
    const baseline = await readCiFixture(fixture(), {}, gate);
    const extra = await readCiFixture(fixture(), { extraJob: unlistedJob() }, gate);
    expect(extra.snapshot.jobs).toHaveLength(5);
    expect(extra.result.status).toBe("APPROVED");
    expect(extra.result).toEqual(baseline.result);
    expect(extra.paths).toContain("/repos/owner/repo/actions/runs/1/attempts/1/jobs");
    const corrupt = await readCiFixture(
      fixture(),
      { extraJob: { ...unlistedJob(), run_attempt: null } },
      gate,
    );
    expect(corrupt.result.status).toBe("BLOCKED");
  },
);
test.each(["association", "graphql", "node", "cursor"] as const)(
  "reader %s errors cannot be hidden by evidence projection",
  async (mode) => {
    await expect(
      readCiFixture(
        fixture(),
        mode === "association" ? { associationMismatch: true } : { threadFault: mode },
      ),
    ).rejects.toThrow();
  },
);
test.each([
  "fork",
  "dependabot",
  "merge-head",
  "old-B",
  "no-marker",
  "wrong-pr",
  "wrong-head",
  "wrong-branch",
  "wrong-event",
  "wrong-workflow",
  "wrong-repository",
  "old-association",
  "reversed-parents",
  "third-parent",
  "wrong-commit",
  "deleted-commit",
  "missing-time",
  "invalid-time",
  "wrong-attempt",
  "list-run-mismatch",
  "pending",
  "failure",
  "cancelled",
  "skipped",
  "neutral",
  "missing",
])(
  "historical API provenance %s never substitutes current merge/base or old success",
  async (fault) => {
    const snapshot = fixture();
    snapshot.pr.merge_commit_sha = "e".repeat(40); // A fresh current merge cannot stand in for tested M.
    const run = snapshot.runs[0];
    if (!run) throw new Error("missing fixture run");
    run.pull_requests = [];
    const options: Parameters<typeof readCiFixture>[1] = {};
    if (fault === "dependabot") snapshot.pr.user = { id: 9, login: "dependabot[bot]" };
    if (fault === "merge-head") run.head_sha = M;
    if (fault === "old-B")
      options.commit = { sha: M, parents: [{ sha: "f".repeat(40) }, { sha: H }] };
    if (fault === "no-marker") delete run.display_title;
    if (fault === "wrong-pr") run.display_title = `Spur CI v1 REF=refs/pull/6/merge M=${M}`;
    if (fault === "wrong-head") run.head_sha = "f".repeat(40);
    if (fault === "wrong-branch") run.head_branch = "feature/other";
    if (fault === "wrong-event") run.event = "push";
    if (fault === "wrong-workflow") run.workflow_id = 101;
    if (fault === "wrong-repository") run.repository = { full_name: "other/repo" };
    if (fault === "old-association")
      run.pull_requests = [{ number: 5, head: { sha: H }, base: { sha: "f".repeat(40) } }];
    if (fault === "reversed-parents")
      options.commit = { sha: M, parents: [{ sha: H }, { sha: B }] };
    if (fault === "third-parent")
      options.commit = { sha: M, parents: [{ sha: B }, { sha: H }, { sha: B }] };
    if (fault === "wrong-commit")
      options.commit = { sha: "f".repeat(40), parents: [{ sha: B }, { sha: H }] };
    if (fault === "deleted-commit") options.commit = null;
    if (fault === "missing-time") delete run.run_started_at;
    if (fault === "invalid-time") run.run_started_at = "yesterday";
    if (fault === "wrong-attempt") options.attemptMismatch = true;
    if (fault === "list-run-mismatch") options.runMismatch = true;
    if (["pending", "failure", "cancelled", "skipped", "neutral", "missing"].includes(fault))
      options.jobFault = fault;
    if (["missing-time", "invalid-time", "wrong-attempt", "list-run-mismatch"].includes(fault)) {
      await expect(readCiFixture(snapshot, options)).rejects.toThrow();
      return;
    }
    const { result, paths } = await readCiFixture(snapshot, options);
    expect(result.status).toBe(["fork", "dependabot"].includes(fault) ? "APPROVED" : "BLOCKED");
    expect(paths).not.toContain(`/repos/owner/repo/commits/${snapshot.pr.merge_commit_sha}`);
    if (["fork", "dependabot"].includes(fault)) {
      expect(paths).toContain("/repos/owner/repo/actions/runs/1");
      expect(paths).toContain("/repos/owner/repo/actions/runs/1/attempts/1");
      expect(paths).toContain("/repos/owner/repo/actions/runs/1/attempts/1/jobs");
    }
    if (fault === "merge-head") {
      expect(result.reason).toBe("ci-not-success");
      expect(paths).not.toContain("/repos/owner/repo/actions/runs/1");
    }
  },
);
test.each([
  "queued-rerun",
  "running-rerun",
  "old-late-completion",
  "completed-rerun",
  "failed-rerun",
  "skipped-rerun",
  "missing-marker-rerun",
  "markerless-merge-rerun",
  "markerless-missing-merge-rerun",
  "markerless-denied-merge-rerun",
  "tied-start",
])(
  "current-attempt API ordering %s blocks active/ambiguous/newer failed CI without ID or completion fallback",
  async (scenario) => {
    const snapshot = fixture();
    const earlier: Record<string, unknown> = {
      ...snapshot.runs[0],
      pull_requests: [],
      updated_at: "2026-10-05T16:00:00Z",
    };
    const later: Record<string, unknown> = {
      ...earlier,
      id: 2,
      run_started_at: "2026-10-05T13:00:00Z",
      updated_at: "2026-10-05T13:30:00Z",
    };
    snapshot.runs = [earlier, later];
    if (scenario === "old-late-completion") later.status = "in_progress";
    else {
      earlier.run_attempt = 2;
      earlier.run_started_at =
        scenario === "tied-start" ? later.run_started_at : "2026-10-05T14:00:00Z";
      if (scenario === "queued-rerun") earlier.status = "queued";
      if (scenario === "running-rerun") earlier.status = "in_progress";
      if (scenario === "failed-rerun") earlier.conclusion = "failure";
      if (scenario === "skipped-rerun") earlier.conclusion = "skipped";
      if (scenario === "missing-marker-rerun") delete earlier.display_title;
      if (scenario.startsWith("markerless-")) {
        delete earlier.display_title;
        earlier.head_sha = scenario === "markerless-merge-rerun" ? M : "e".repeat(40);
      }
    }
    if (scenario === "tied-start") {
      await expect(readCiFixture(snapshot)).rejects.toThrow("ci-attempt-time-ambiguous");
      return;
    }
    const { result, paths } = await readCiFixture(snapshot);
    const markerless = scenario.startsWith("markerless-");
    if (markerless)
      expect((await readCiFixture({ ...snapshot, runs: [later] })).result.status).toBe("APPROVED");
    expect(result.status).toBe(
      scenario === "completed-rerun" || markerless ? "APPROVED" : "BLOCKED",
    );
    expect(paths).toContain("/repos/owner/repo/actions/runs/2/attempts/1");
    if (markerless) expect(paths).not.toContain("/repos/owner/repo/actions/runs/1");
    else
      expect(paths).toContain(
        `/repos/owner/repo/actions/runs/1/attempts/${scenario === "old-late-completion" ? 1 : 2}`,
      );
    if (scenario === "completed-rerun")
      expect(paths).toContain("/repos/owner/repo/actions/runs/1/attempts/2/jobs");
  },
);
test("two actual App approvals and complete N/A coverage permit fork without consent", () => {
  expect(evaluateSnapshot(policy, 5, fixture()).status).toBe("APPROVED");
});
test.each([
  { designated: [], expected: "BLOCKED" },
  { designated: [policy.codeActor], expected: "BLOCKED" },
  { designated: [policy.browserActor], expected: "BLOCKED" },
  { designated: [policy.codeActor, policy.browserActor], expected: "APPROVED" },
])(
  "designated approvals $designated cannot be replaced by two outsiders",
  ({ designated, expected }) => {
    const snapshot = fixture();
    const outsiderReviews = [21, 22].map((id) => ({
      ...snapshot.reviews[0],
      id,
      user: { id, type: "Bot" },
    }));
    snapshot.reviews = [
      ...snapshot.reviews.filter((review) => designated.includes(Number(review.id))),
      ...outsiderReviews,
    ];
    const result = evaluateSnapshot(policy, 5, snapshot);
    expect(result.status).toBe(expected);
    if (expected === "BLOCKED") expect(result.reason).toBe("native-approval-missing");
  },
);
test.each([
  "queued",
  "in_progress",
  "success",
  "failure",
  "native-merge",
  "association-contradiction",
  "native-current-contradiction",
])(
  "obsolete historical head %s is out of scope; only a same-head contradiction blocks",
  async (scenario) => {
    const snapshot = fixture(),
      oldH = "f".repeat(40),
      oldM = "e".repeat(40);
    const oldRun = {
      ...snapshot.runs[0],
      id: 2,
      head_sha: scenario === "native-merge" ? oldM : oldH,
      display_title: `Spur CI v1 REF=refs/pull/5/merge M=${oldM}`,
      run_started_at: "2026-10-05T13:00:00Z",
      pull_requests: [],
      status: ["queued", "in_progress"].includes(scenario) ? scenario : "completed",
      conclusion: scenario === "success" ? "success" : "failure",
    };
    snapshot.runs.push(oldRun);
    const options: Parameters<typeof readCiFixture>[1] = {
      historicalCommit: { sha: oldM, parents: [{ sha: B }, { sha: oldH }] },
      ignoreRunFilter: true,
    };
    if (scenario === "native-current-contradiction") oldRun.head_sha = H;
    if (scenario === "association-contradiction")
      Object.assign(oldRun, { pull_requests: [{ number: 5, head: { sha: H }, base: { sha: B } }] });
    const { result, paths } = await readCiFixture(snapshot, options);
    expect(result.status).toBe(
      scenario === "native-current-contradiction" ? "BLOCKED" : "APPROVED",
    );
    if (result.status === "APPROVED") {
      expect(paths).toContain("/repos/owner/repo/actions/runs/1/attempts/1/jobs");
      expect(paths).not.toContain("/repos/owner/repo/actions/runs/2");
    }
  },
);
test.each(["newer-blocker", "missing-time", "tied-time"])(
  "aggregate native chronology %s fails closed despite older review ID",
  (scenario) => {
    const snapshot = fixture();
    snapshot.reviews.push({
      id: 3,
      user: { id: 11, type: "Bot" },
      state: "CHANGES_REQUESTED",
      commit_id: H,
      body: "New blocker",
      submitted_at:
        scenario === "missing-time"
          ? undefined
          : scenario === "tied-time"
            ? "2026-10-05T12:00:00Z"
            : "2026-10-05T12:01:00Z",
    });
    const result = evaluateSnapshot(policy, 5, snapshot);
    expect(result.status).toBe("BLOCKED");
    expect(result.reason).toBe(
      scenario === "newer-blocker" ? "changes-requested" : "malformed-evidence",
    );
  },
);
test("same-head CI from an older base cannot pass fresh lane attestations", () => {
  const snapshot = fixture();
  snapshot.runs[0] = {
    ...snapshot.runs[0],
    pull_requests: [{ number: 5, head: { sha: H }, base: { sha: "f".repeat(40) } }],
  };
  expect(evaluateSnapshot(policy, 5, snapshot).reason).toBe("ci-not-success");
});
const nativeNegativeModes = [
  "missing-code",
  "missing-browser",
  "missing-both",
  "stale-native",
  "negative-outsider",
  "negative-threads",
  "all-native-negative",
] as const;
test.each([
  "clean",
  "ready_for_review",
  "converted_to_draft",
  "causal-approved-churn",
  "causal-blocked-churn",
  "causal-foreign-head",
  "causal-foreign-head-unfiltered",
  "built-causal-approved-churn",
  "built-causal-blocked-churn",
  "built-causal-foreign-head",
  ...nativeNegativeModes,
  "native-page-two",
  "native-page-fault",
  "native-revoked",
  "native-malformed",
  "native-type",
  "lane-blocked",
  "lane-blocked-churn",
  "positive-outsider",
  "positive-threads",
  "merge-head",
  "abort-after-precheck",
  "abort-negative-completion",
  "coupled-blocked",
  "coupled-retained",
  ...equivalentChanges,
  "new-successful-attempt",
  "new-successful-run",
  "unlisted-churn",
  "corrupt-unlisted",
  "moved",
  "base-moved",
  "reason-changed",
  "runs-502",
  "runs-502-two-prs",
  "read-denied",
  "abort-read",
  "abort-before-write",
  "abort-during-success",
  "completion-401",
  "completion-403",
  "positive-completion-404",
  "uncertain-completion-404",
  "unknown-completion-404",
])(
  "producer API fixture %s writes in_progress before evidence and never stale success",
  async (scenario) => {
    const built = scenario.startsWith("built-");
    const mode = built ? scenario.slice("built-".length) : scenario;
    const gate: Pick<GateReader, "GateGitHub"> = built
      ? await import(/* @vite-ignore */ pathToFileURL(`${process.cwd()}/dist/review-gate.js`).href)
      : { GateGitHub };
    const producer: typeof produceGates = built
      ? (
          await import(
            /* @vite-ignore */ pathToFileURL(`${process.cwd()}/dist/review-gate-producer.js`).href
          )
        ).produceGates
      : produceGates;
    const snapshot =
      mode.startsWith("coupled-") || mode.startsWith("causal-")
        ? sameRepositoryFixture()
        : fixture();
    if (mode === "ready_for_review") snapshot.pr.draft = true;
    if (mode.startsWith("coupled-") || mode === "causal-blocked-churn") snapshot.unresolved = 1;
    if (mode.startsWith("causal-foreign-head"))
      snapshot.runs.push({
        ...snapshot.runs[0],
        id: 2,
        head_sha: "f".repeat(40),
        display_title: `Spur CI v1 REF=refs/pull/5/merge M=${"e".repeat(40)}`,
        pull_requests: [{ number: 5, head: { sha: "f".repeat(40) }, base: { sha: B } }],
      });
    const negative = nativeNegativeModes.some((value) => value === mode);
    if (["missing-code", "negative-outsider", "negative-threads"].includes(mode))
      snapshot.reviews = snapshot.reviews.filter((row) => row.id !== policy.codeActor);
    if (mode === "missing-browser")
      snapshot.reviews = snapshot.reviews.filter((row) => row.id !== policy.browserActor);
    if (["missing-both", "all-native-negative", "abort-negative-completion"].includes(mode))
      snapshot.reviews = [];
    if (mode === "completion-401" || mode === "completion-403") snapshot.reviews = [];
    if (mode === "uncertain-completion-404") snapshot.unresolved = 1;
    if (mode === "unknown-completion-404") {
      const state = readStateBody(String(snapshot.comments[0]?.body));
      if (!state.assessment) throw new Error("missing fixture assessment");
      snapshot.comments[0] = {
        ...snapshot.comments[0],
        body: stateBody({ ...state, assessment: { ...state.assessment, status: "unknown" } }),
      };
    }
    if (mode === "stale-native")
      snapshot.reviews[0] = { ...snapshot.reviews[0], commit_id: "f".repeat(40) };
    if (mode === "native-revoked")
      snapshot.reviews.push({
        ...snapshot.reviews[0],
        id: 30,
        state: "DISMISSED",
        submitted_at: "2026-10-05T13:00:00Z",
      });
    if (mode === "native-malformed")
      snapshot.reviews[0] = { ...snapshot.reviews[0], body: { invalid: true } };
    if (mode === "native-type")
      snapshot.reviews[0] = {
        ...snapshot.reviews[0],
        user: { id: policy.codeActor, type: "User" },
      };
    if (mode === "lane-blocked" || mode === "lane-blocked-churn")
      snapshot.comments[0] = {
        ...snapshot.comments[0],
        body: stateBody({
          ...readStateBody(String(snapshot.comments[0]?.body)),
          status: "BLOCKED",
          feedback: capability,
        }),
      };
    if (mode === "reason-changed") snapshot.unresolved = 1;
    if (mode === "negative-outsider" || mode === "positive-outsider")
      snapshot.reviews.push({
        id: 50,
        user: { id: 50, type: "User" },
        state: "CHANGES_REQUESTED",
        commit_id: H,
        body: "Outside blocker",
        submitted_at: "2026-10-05T13:00:00Z",
      });
    if (mode === "negative-threads" || mode === "positive-threads") snapshot.unresolved = 1;
    if (mode === "merge-head") snapshot.runs[0] = { ...snapshot.runs[0], head_sha: M };
    if (mode === "native-page-two" || mode === "native-page-fault")
      snapshot.reviews = [
        ...Array.from({ length: 100 }, (_, index) => ({
          id: 100 + index,
          user: { id: 100 + index, type: "User" },
          state: "COMMENTED",
        })),
        ...snapshot.reviews,
      ];
    if (mode === "unlisted-churn" || mode === "corrupt-unlisted") snapshot.jobs.push(unlistedJob());
    if (
      mode === "noncandidate-delete" ||
      mode === "noncandidate-metadata" ||
      mode === "noncandidate-updated-at"
    )
      addOtherPr(snapshot);
    const writes: { status: string; conclusion?: string; output?: { summary: string } }[] = [];
    const controller = new AbortController();
    const trace = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    let reads = 0;
    let jobReads = 0;
    let requestsAfterAbort = 0;
    const requestPaths: string[] = [];
    const runQueries: (string | null)[] = [];
    const prNumbers: number[] = [];
    let reviewRequests = 0;
    let checkCreates = 0;
    let checkReadbacks = 0;
    const checks = new Map<number, Record<string, unknown>>();
    const transport: typeof fetch = async (url, options) => {
      if (controller.signal.aborted) requestsAfterAbort++;
      const path = new URL(String(url)).pathname;
      requestPaths.push(path);
      if (path === "/graphql")
        return Response.json({
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  nodes: snapshot.unresolved ? [{ isResolved: false }] : [],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          },
        });
      if (path.endsWith("/check-runs") && options?.method === "POST") {
        const body = requestBody(options);
        writes.push({ status: String(body.status) });
        const check = {
          ...body,
          id: 90 + ++checkCreates,
          app: { id: 15368, slug: "github-actions" },
        };
        checks.set(check.id, check);
        return Response.json(check);
      }
      if (/\/check-runs\/\d+$/.test(path)) {
        const check = checks.get(Number(path.split("/").at(-1)));
        if (!check) throw new Error("missing fixture check");
        if (options?.method === "GET") {
          checkReadbacks++;
          return Response.json(check);
        }
        expect(options?.method).toBe("PATCH");
        writes.push(
          JSON.parse(String(options?.body)) as {
            status: string;
            conclusion: string;
            output: { summary: string };
          },
        );
        if (mode.includes("completion-") && writes.length === 2)
          return Response.json({ message: "Not Found" }, { status: Number(mode.slice(-3)) });
        Object.assign(check, requestBody(options));
        if (mode === "abort-during-success" || mode === "abort-negative-completion") {
          // Losing the response does not undo the server's completed check.
          expect(writes.at(-1)?.conclusion).toBe(
            mode === "abort-during-success" ? "success" : "failure",
          );
          return new Promise<Response>((_resolve, reject) => {
            options?.signal?.addEventListener(
              "abort",
              () => reject(new Error("lost acknowledgement")),
              { once: true },
            );
            queueMicrotask(() => controller.abort());
          });
        }
        return Response.json({ id: 91 });
      }
      if (path.endsWith("/pulls"))
        return Response.json(
          mode === "all-native-negative" || mode === "runs-502-two-prs"
            ? [{ number: 6 }, { number: 5 }]
            : [{ number: 5 }],
        );
      if (/\/pulls\/(5|6)$/.test(path)) {
        prNumbers.push(Number(path.split("/").at(-1)));
        reads++;
        if (reads === 3) {
          changeEquivalent(snapshot, mode === "lane-blocked-churn" ? "updated-at" : mode);
          if (mode === "causal-approved-churn" || mode === "causal-blocked-churn") {
            for (const name of ["head", "base"])
              Object.assign((snapshot.pr[name] as { repo: Record<string, unknown> }).repo, {
                pushed_at: "changed",
                updated_at: "changed",
                open_issues_count: 99,
                forks_count: 99,
              });
            if (mode === "causal-approved-churn") {
              Object.assign(snapshot.pr, { updated_at: "changed", comments: 99 });
              addOtherPr(snapshot);
            }
          }
          if (mode.startsWith("coupled-")) {
            for (const name of ["head", "base"])
              (snapshot.pr[name] as { repo: Record<string, unknown> }).repo.pushed_at = "changed";
            if (mode === "coupled-retained")
              snapshot.comments[0] = { ...snapshot.comments[0], updated_at: "private-value" };
          }
          if (mode === "unlisted-churn") snapshot.jobs.pop();
          if (mode === "reason-changed") {
            snapshot.unresolved = 0;
            snapshot.comments[0] = {
              ...snapshot.comments[0],
              body: stateBody({
                ...readStateBody(String(snapshot.comments[0]?.body)),
                status: "BLOCKED",
                feedback: capability,
              }),
            };
          }
          if (mode === "corrupt-unlisted") {
            const extra = snapshot.jobs.at(-1);
            if (!extra) throw new Error("missing fixture job");
            extra.run_attempt = null;
          }
          if (mode === "new-successful-attempt") {
            snapshot.runs[0] = { ...snapshot.runs[0], run_attempt: 2 };
            snapshot.jobs.forEach((job) => {
              job.run_attempt = 2;
            });
          }
          if (mode === "new-successful-run") {
            snapshot.runs[0] = { ...snapshot.runs[0], id: 2 };
            snapshot.jobs.forEach((job) => {
              job.run_id = 2;
            });
          }
        }
        return Response.json(
          mode === "moved" && reads > 2
            ? { ...snapshot.pr, head: { ...(snapshot.pr.head as object), sha: "d".repeat(40) } }
            : mode === "base-moved" && reads > 2
              ? { ...snapshot.pr, base: { ...(snapshot.pr.base as object), sha: "c".repeat(40) } }
              : snapshot.pr,
        );
      }
      if (path.endsWith("/reviews")) {
        reviewRequests++;
        if (mode === "abort-read") controller.abort();
        if (mode === "read-denied") return new Response("denied", { status: 403 });
        const page = Number(new URL(String(url)).searchParams.get("page"));
        if (mode === "native-page-fault" && page === 2) return Response.json({ malformed: true });
        return Response.json(snapshot.reviews.slice((page - 1) * 100, page * 100));
      }
      if (path.endsWith("/comments")) return Response.json(snapshot.comments);
      if (path.endsWith("/files")) return Response.json(snapshot.files);
      if (path.endsWith("/runs")) {
        if ((mode === "runs-502" || mode === "runs-502-two-prs") && reads === 3)
          return new Response("bad gateway", { status: 502 });
        const headSha = new URL(String(url)).searchParams.get("head_sha");
        runQueries.push(headSha);
        return Response.json({
          workflow_runs: snapshot.runs.filter(
            (run) =>
              !headSha || mode === "causal-foreign-head-unfiltered" || run.head_sha === headSha,
          ),
        });
      }
      const runPath = /\/runs\/(\d+)(?:\/attempts\/\d+)?$/.exec(path);
      if (runPath?.[1] === "2" && mode.startsWith("causal-foreign-head"))
        return new Response("historical run unavailable", { status: 403 });
      if (runPath) return Response.json(snapshot.runs.find((run) => run.id === Number(runPath[1])));
      if (path.endsWith(`/commits/${M}`))
        return Response.json({ sha: M, parents: [{ sha: B }, { sha: H }] });
      if (path.endsWith(`/commits/${"e".repeat(40)}`))
        return Response.json({
          sha: "e".repeat(40),
          parents: [{ sha: B }, { sha: "f".repeat(40) }],
        });
      if (path.endsWith("/jobs")) {
        if (++jobReads === 2 && mode === "abort-before-write") controller.abort();
        return Response.json({ jobs: snapshot.jobs });
      }
      throw new Error("unexpected API path");
    };
    const api = new gate.GateGitHub("fixture", transport, controller.signal);
    if (mode === "abort-after-precheck") {
      const pages = api.pages.bind(api);
      vi.spyOn(api, "pages").mockImplementation(async (path, key) => {
        const rows = await pages(path, key);
        if (path.endsWith("/reviews")) controller.abort();
        return rows;
      });
    }
    try {
      if (mode === "ready_for_review" || mode === "converted_to_draft") {
        const wasDraft = snapshot.pr.draft;
        await producer(api, policy);
        const writer = object(
          parse(
            await readFile(
              new URL("../../../.github/workflows/review-approval.yml", import.meta.url),
              "utf8",
            ),
          ),
        );
        expect(object(object(writer.on).pull_request_target).types).toContain(mode);
        snapshot.pr.draft = !wasDraft;
        const target = await verifyWake(api, policy.repository, "pull_request_target", {
          action: mode,
          pull_request: { number: 5, draft: wasDraft },
        });
        expect(target).toEqual({ number: 5 });
        await producer(api, policy, target);
        expect(writes.map((write) => write.status)).toEqual([
          "in_progress",
          "completed",
          "in_progress",
          "completed",
        ]);
        expect(
          writes
            .filter((write) => write.status === "completed")
            .map((write) => ({
              conclusion: write.conclusion,
              summary: write.output?.summary,
            })),
        ).toEqual(
          (wasDraft ? [true, false] : [false, true]).map((draft) => ({
            conclusion: draft ? "failure" : "success",
            summary: draft ? "pr-not-ready" : "all-gates-pass",
          })),
        );
        expect([...checks.values()].map((check) => [check.head_sha, check.external_id])).toEqual([
          [H, `5:${H}:${B}`],
          [H, `5:${H}:${B}`],
        ]);
        return;
      }
      if (mode.startsWith("abort-")) {
        await expect(produceGates(api, policy)).rejects.toThrow("gate-reconciliation-timeout");
        expect(requestsAfterAbort).toBe(0);
        expect(writes).toHaveLength(
          mode === "abort-during-success" || mode === "abort-negative-completion" ? 2 : 1,
        );
        expect(trace.mock.calls.map(([line]) => String(line)).join("")).not.toContain(
          "completion-confirmed",
        );
        if (mode === "abort-during-success" || mode === "abort-negative-completion") {
          expect(writes.at(-1)?.conclusion).toBe(
            mode === "abort-during-success" ? "success" : "failure",
          );
          expect(trace.mock.calls.map(([line]) => String(line)).join("")).toContain('"checkId":91');
          expect(trace.mock.calls.map(([line]) => String(line)).join("")).toContain(
            '"outcome":"UNKNOWN"',
          );
        }
      } else {
        if (
          mode === "read-denied" ||
          mode === "native-page-fault" ||
          mode === "runs-502" ||
          mode === "runs-502-two-prs" ||
          mode.includes("completion-")
        )
          await expect(
            producer(api, policy, mode === "runs-502-two-prs" ? { number: 5 } : {}),
          ).rejects.toThrow("gate-reconciliation-incomplete");
        else await producer(api, policy, mode === "all-native-negative" ? { number: 5 } : {});
        if (mode.endsWith("completion-404")) {
          expect(checkReadbacks).toBe(0);
          expect(writes).toHaveLength(3);
          expect(writes[1]?.conclusion).toBe(
            mode === "positive-completion-404" ? "success" : "failure",
          );
          expect(writes[1]?.output?.summary).toBe(
            mode === "positive-completion-404"
              ? "all-gates-pass"
              : mode === "unknown-completion-404"
                ? "interface-unknown"
                : "unresolved-threads",
          );
          expect(object(checks.get(91)?.output)).toEqual({
            title: "Approval blocked",
            summary: "Candidate evidence unavailable",
          });
        }
        expect(writes[0]?.status).toBe("in_progress");
        expect(writes.at(-1)?.conclusion).toBe(
          mode === "clean" ||
            mode === "causal-approved-churn" ||
            mode.startsWith("causal-foreign-head") ||
            mode === "native-page-two" ||
            mode === "unlisted-churn" ||
            equivalentChanges.some((change) => change === mode)
            ? "success"
            : "failure",
        );
        if (negative) {
          expect(requestPaths.some((path) => /\/actions\/|\/commits\//.test(path))).toBe(false);
          expect(requestPaths).not.toContain("/graphql");
          expect(writes.at(-1)?.output?.summary).toBe("native-approval-missing");
          expect(prNumbers).toEqual(mode === "all-native-negative" ? [5, 6] : [5]);
          expect(writes).toHaveLength(mode === "all-native-negative" ? 4 : 2);
          expect(requestPaths).toHaveLength(mode === "all-native-negative" ? 9 : 5);
        }
        if (mode === "native-page-two") expect(reviewRequests).toBe(6);
        if (mode.startsWith("causal-foreign-head")) {
          expect(runQueries).toEqual([H, H]);
          expect(requestPaths).not.toContain(`/repos/owner/repo/commits/${"e".repeat(40)}`);
        }
        const expectedSummaries = {
          "causal-blocked-churn": "unresolved-threads",
          "coupled-blocked": "unresolved-threads",
          "coupled-retained": "unresolved-threads",
          moved: "Evidence changed during evaluation: pr, ci, anchors, jobs",
          "base-moved": "Evidence changed during evaluation: pr",
          "reason-changed": "Evidence changed during evaluation: comments, threads",
        };
        const expectedSummary = Object.entries(expectedSummaries).find(
          ([scenario]) => scenario === mode,
        )?.[1];
        if (expectedSummary) expect(writes.at(-1)?.output?.summary).toBe(expectedSummary);
        if (
          [
            "native-revoked",
            "native-malformed",
            "native-type",
            "lane-blocked",
            "lane-blocked-churn",
            "positive-outsider",
            "positive-threads",
            "merge-head",
          ].includes(mode)
        ) {
          expect(jobReads).toBe(mode === "merge-head" ? 0 : 2);
          expect(reviewRequests).toBe(3);
        }
        if (mode === "runs-502" || mode === "runs-502-two-prs") {
          expect(writes.some((write) => write.conclusion === "success")).toBe(false);
          expect(writes.map((write) => write.output?.summary).filter(Boolean)[0]).toBe(
            "Candidate evidence unavailable",
          );
        }
        if (mode === "runs-502")
          expect(writes.at(-1)?.output?.summary).toBe("Candidate evidence unavailable");
        if (mode === "runs-502-two-prs") {
          expect(prNumbers.slice(0, 3)).toEqual([5, 5, 5]);
          expect(writes).toHaveLength(4);
          expect(writes.at(-1)?.status).toBe("completed");
          expect(writes.at(-1)?.output?.summary).not.toBe("Candidate evidence unavailable");
        }
        if (mode === "native-malformed")
          expect(writes.at(-1)?.output?.summary).toBe("malformed-evidence");
        if (mode === "positive-outsider")
          expect(writes.at(-1)?.output?.summary).toBe("changes-requested");
        if (mode === "positive-threads")
          expect(writes.at(-1)?.output?.summary).toBe("unresolved-threads");
        if (mode === "lane-blocked" || mode === "lane-blocked-churn")
          expect(writes.at(-1)?.output?.summary).toBe("lane-state-not-approved");
      }
    } finally {
      trace.mockRestore();
      if (mode.startsWith("causal-foreign-head"))
        expect(requestPaths.filter((path) => /\/runs\/2(?:\/|$)/.test(path))).toEqual([]);
    }
  },
);
test.each([
  "confirmed-first",
  "confirmed-last",
  "built-confirmed-first",
  "confirmed-after-stale",
  "confirmed-after-404",
  "prior-unresolved",
  "later-unresolved",
  "id",
  "name",
  "head",
  "external-id",
  "external-pr",
  "external-base",
  "app-id",
  "app-slug",
  "missing-app",
  "missing-output",
  "queued",
  "in-progress",
  "null-conclusion",
  "success",
  "title",
  "summary",
  "stale-output",
  "get-404",
  "get-401",
  "get-403",
  "get-429",
  "get-network",
  "get-json",
  "get-malformed",
  "fallback-401",
  "fallback-403",
  "fallback-404",
  "fallback-network",
  "fallback-json",
  "missing-created-app",
  "missing-created-external",
  "abort-before-get",
  "abort-during-get",
  "abort-during-sleep",
])(
  "negative publication %s requires independent candidate-bound terminal failure",
  async (mode) => {
    const built = mode.startsWith("built-");
    const gate: Pick<typeof GateModule, "GateGitHub"> = built
      ? await import(/* @vite-ignore */ pathToFileURL(`${process.cwd()}/dist/review-gate.js`).href)
      : { GateGitHub };
    const producer: typeof produceGates = built
      ? (
          await import(
            /* @vite-ignore */ pathToFileURL(`${process.cwd()}/dist/review-gate-producer.js`).href
          )
        ).produceGates
      : produceGates;
    const controller = new AbortController();
    const trace = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const calls: { path: string; method: string }[] = [];
    const writes: { id: number; body: Record<string, unknown> }[] = [];
    const checks = new Map<number, Record<string, unknown>>();
    const patches = new Map<number, number>();
    let afterAbort = 0;
    let readbackAttempts = 0;
    const order = mode === "confirmed-last" || mode === "prior-unresolved" ? [6, 5] : [5, 6];
    const transport: typeof fetch = async (url, options) => {
      if (controller.signal.aborted) afterAbort++;
      const path = new URL(String(url)).pathname;
      const method = options?.method ?? "GET";
      calls.push({ path, method });
      if (path.endsWith("/pulls"))
        return Response.json(
          order.map((number, index) => ({
            number,
            updated_at: String(10 - index).padStart(2, "0"),
          })),
        );
      const prMatch = /\/pulls\/(5|6)$/.exec(path);
      if (prMatch) {
        const number = Number(prMatch[1]);
        return Response.json({
          head: { sha: number === 5 ? H : "c".repeat(40) },
          base: { sha: B },
        });
      }
      if (path.endsWith("/reviews")) return Response.json([]);
      if (path.endsWith("/check-runs") && method === "POST") {
        const body = requestBody(options);
        const id = body.head_sha === H ? 95 : 96;
        const created = { ...body, id, app: { id: 15368, slug: "github-actions" } };
        checks.set(id, created);
        return Response.json({
          ...created,
          ...(id === 95 && mode === "missing-created-app"
            ? { app: { slug: "github-actions" } }
            : {}),
          ...(id === 95 && mode === "missing-created-external" ? { external_id: null } : {}),
        });
      }
      const id = Number(path.split("/").at(-1));
      const check = checks.get(id);
      if (!check) throw new Error("unexpected fixture path");
      if (method === "PATCH") {
        const body = requestBody(options);
        writes.push({ id, body });
        const attempt = (patches.get(id) ?? 0) + 1;
        patches.set(id, attempt);
        if (id === 95 && attempt === 1)
          return Response.json({ message: "Not Found" }, { status: 404 });
        if (id === 96 && attempt === 1 && mode.endsWith("unresolved"))
          return Response.json({}, { status: 403 });
        Object.assign(check, body);
        if (id === 95 && attempt === 2 && mode.startsWith("fallback-")) {
          if (mode === "fallback-network") throw new Error("lost fallback acknowledgment");
          if (mode === "fallback-json") return new Response("invalid JSON");
          return Response.json({}, { status: Number(mode.slice(-3)) });
        }
        if (id === 95 && mode === "abort-before-get") controller.abort();
        return Response.json({ id });
      }
      expect(method).toBe("GET");
      expect(id).toBe(95);
      readbackAttempts++;
      if (mode === "confirmed-after-stale" && readbackAttempts === 1)
        return Response.json({ ...check, status: "in_progress", conclusion: null });
      if (mode === "confirmed-after-404" && readbackAttempts < 3)
        return Response.json({}, { status: 404 });
      if (mode === "abort-during-sleep") {
        setTimeout(() => controller.abort(), 10);
        return Response.json({ ...check, status: "in_progress", conclusion: null });
      }
      if (mode === "abort-during-get") {
        controller.abort();
        throw new Error("scope aborted");
      }
      if (mode.startsWith("get-")) {
        if (mode === "get-network") throw new Error("readback unavailable");
        if (mode === "get-json") return new Response("invalid JSON");
        if (mode === "get-malformed") return Response.json([]);
        return Response.json({}, { status: Number(mode.slice(-3)) });
      }
      const changed: Record<string, unknown> = { ...check };
      const output = object(check.output);
      if (mode === "id") changed.id = 96;
      if (mode === "name") changed.name = "Another check";
      if (mode === "head") changed.head_sha = "c".repeat(40);
      if (mode === "external-id") changed.external_id = `6:${H}:${"e".repeat(40)}`;
      if (mode === "external-pr") changed.external_id = `6:${H}:${B}`;
      if (mode === "external-base") changed.external_id = `5:${H}:${"e".repeat(40)}`;
      if (mode === "app-id") changed.app = { id: 99, slug: "github-actions" };
      if (mode === "app-slug") changed.app = { id: 15368, slug: "another-writer" };
      if (mode === "missing-app") delete changed.app;
      if (mode === "missing-output") delete changed.output;
      if (mode === "queued") changed.status = "queued";
      if (mode === "in-progress") changed.status = "in_progress";
      if (mode === "null-conclusion") changed.conclusion = null;
      if (mode === "success") changed.conclusion = "success";
      if (mode === "title") changed.output = { ...output, title: "Another failure" };
      if (mode === "summary") changed.output = { ...output, summary: "Another failure" };
      if (mode === "stale-output")
        changed.output = { ...output, summary: "native-approval-missing" };
      return Response.json(changed);
    };
    try {
      const result = producer(
        new gate.GateGitHub("fixture", transport, controller.signal),
        policy,
        {},
        mode === "abort-during-sleep" ? [60_000, 60_000] : [0, 0],
      );
      if (mode.includes("confirmed-")) await result;
      else
        await expect(result).rejects.toThrow(
          mode.startsWith("abort-")
            ? "gate-reconciliation-timeout"
            : "gate-reconciliation-incomplete",
        );
      expect(writes.every(({ body }) => body.conclusion === "failure")).toBe(true);
      expect(object(checks.get(95)?.output).summary).toBe("Candidate evidence unavailable");
      expect(writes.filter(({ id }) => id === 95)).toHaveLength(2);
      const readbacks = calls.filter(
        ({ path, method }) => method === "GET" && path.includes("/check-runs/"),
      );
      expect(readbacks).toHaveLength(
        mode.startsWith("fallback-") ||
          mode.startsWith("missing-created-") ||
          mode === "abort-before-get"
          ? 0
          : mode === "confirmed-after-stale"
            ? 2
            : mode === "confirmed-after-404" ||
                !(
                  mode.includes("confirmed-") ||
                  mode.endsWith("unresolved") ||
                  [
                    "get-401",
                    "get-403",
                    "get-429",
                    "abort-during-get",
                    "abort-during-sleep",
                  ].includes(mode)
                )
              ? 3
              : 1,
      );
      expect(afterAbort).toBe(0);
      if (!mode.startsWith("abort-"))
        expect([...checks.keys()]).toEqual(order.map((number) => 90 + number));
      if (mode.endsWith("unresolved")) {
        expect(patches.get(96)).toBe(2);
        expect(checks.get(96)?.conclusion).toBe("failure");
        expect(trace.mock.calls.map(([line]) => String(line)).join("")).toContain(
          '"phase":"failure-confirmed"',
        );
      }
      if (mode.includes("confirmed-")) {
        expect(object(checks.get(96)?.output).summary).toBe("native-approval-missing");
        expect(checks.get(96)?.head_sha).toBe("c".repeat(40));
      }
    } finally {
      trace.mockRestore();
    }
  },
);

test.each([
  "safe",
  "built-safe",
  "message-secret",
  "body-secret",
  "malformed",
  "locked",
  "errored",
  "oversized",
  "stream-overflow",
  "invalid-header",
  "token-header",
  "long-header",
  "get",
  "other-status",
  "query",
])("check404 diagnostics %s only expose bounded allowlisted metadata", async (mode) => {
  const gate: Pick<typeof GateModule, "GateGitHub"> =
    mode === "built-safe"
      ? await import(/* @vite-ignore */ pathToFileURL(`${process.cwd()}/dist/review-gate.js`).href)
      : { GateGitHub };
  const token = "deadbeef";
  const secret = "PRIVATE_BODY_SENTINEL";
  let pulls = 0;
  let cancelled = false;
  const encoder = new TextEncoder();
  const chunks =
    mode === "oversized"
      ? [new Uint8Array(5000)]
      : mode === "stream-overflow"
        ? [new Uint8Array(3000), new Uint8Array(2000), encoder.encode(secret)]
        : [
            encoder.encode(
              mode === "malformed"
                ? secret
                : JSON.stringify({
                    message: mode === "message-secret" ? `${token}:${secret}` : "Not Found",
                    ...(mode === "body-secret" ? { secret: `${token}:${secret}` } : {}),
                  }),
            ),
          ];
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        pulls++;
        if (mode === "errored") {
          controller.error(new Error(secret));
          return;
        }
        const chunk = chunks.shift();
        if (chunk) controller.enqueue(chunk);
        else controller.close();
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  const requestId =
    mode === "invalid-header"
      ? secret
      : mode === "token-header"
        ? `${token}:12`
        : mode === "long-header"
          ? "a".repeat(129)
          : "AB12:CD-34";
  const transport: typeof fetch = async () => {
    const response = new Response(stream, {
      status: mode === "other-status" ? 403 : 404,
      headers: { "x-github-request-id": requestId, "x-private": secret },
    });
    if (mode === "locked") response.body?.getReader();
    return response;
  };
  const trace = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const parse = vi.spyOn(JSON, "parse");
  try {
    await expect(
      new gate.GateGitHub(token, transport).request(
        `/repos/owner/repo/check-runs/95${mode === "query" ? `?private=${secret}` : ""}`,
        mode === "get" ? "GET" : "PATCH",
        { secret: `${token}:${secret}` },
      ),
    ).rejects.toThrow(mode === "other-status" ? "gate-http-403" : "gate-http-404");
    const output = trace.mock.calls.map(([line]) => String(line)).join("");
    expect(output).not.toContain(token);
    expect(output).not.toContain(secret);
    if (["get", "other-status", "query"].includes(mode)) expect(output).toBe("");
    else {
      expect(output).toContain('"endpoint":"check-run"');
      expect(output).toContain('"category":"gate-http-404"');
      expect(output).toContain(
        '"message":' +
          JSON.stringify(
            ["malformed", "locked", "errored", "oversized", "stream-overflow"].includes(mode)
              ? "unavailable"
              : mode === "message-secret"
                ? "redacted"
                : "Not Found",
          ),
      );
      expect(output.includes('"requestId"')).toBe(
        !["invalid-header", "token-header", "long-header"].includes(mode),
      );
    }
    if (mode === "oversized" || mode === "stream-overflow") {
      expect(parse).not.toHaveBeenCalled();
      expect(cancelled).toBe(true);
      expect(pulls).toBe(mode === "oversized" ? 1 : 2);
    }
  } finally {
    trace.mockRestore();
    parse.mockRestore();
  }
});

test.each(["deadline", "scope-abort", "unbounded-cancel"])(
  "check404 diagnostics %s preserve error category and bound stalled-body cleanup",
  async (mode) => {
    vi.useFakeTimers();
    const controller = new AbortController();
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
        if (mode === "unbounded-cancel") return new Promise<void>(() => {});
      },
    });
    const trace = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const api = new GateGitHub(
        "fixture",
        async () => new Response(stream, { status: 404 }),
        controller.signal,
      );
      const assertion = expect(
        api.request("/repos/owner/repo/check-runs/95", "PATCH"),
      ).rejects.toThrow(mode === "scope-abort" ? "gate-reconciliation-timeout" : "gate-http-404");
      await vi.advanceTimersByTimeAsync(0);
      if (mode === "scope-abort") controller.abort();
      else {
        await vi.advanceTimersByTimeAsync(999);
        expect(cancelled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
      }
      await assertion;
      expect(cancelled).toBe(true);
      if (mode !== "scope-abort")
        expect(trace.mock.calls.map(([line]) => String(line)).join("")).toContain(
          '"message":"unavailable"',
        );
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      trace.mockRestore();
      vi.useRealTimers();
    }
  },
);

test.each(["pending", "failure", "cancelled", "skipped", "neutral", "missing", "stale"])(
  "CI %s never passes",
  (status) => {
    const snapshot = fixture();
    if (status === "missing") snapshot.jobs.pop();
    else if (status === "stale") snapshot.jobs[0] = { ...snapshot.jobs[0], run_attempt: 2 };
    else
      snapshot.jobs[0] = {
        ...snapshot.jobs[0],
        status: status === "pending" ? "in_progress" : "completed",
        conclusion: status,
      };
    expect(evaluateSnapshot(policy, 5, snapshot).status).toBe("BLOCKED");
  },
);
test.each(["PENDING", "BLOCKED"] as const)(
  "newer same-head %s defeats older approvals",
  (status) => {
    const snapshot = fixture();
    snapshot.comments.push({
      id: 99,
      user: { id: 11, type: "Bot" },
      body: stateBody({
        version: 1,
        repo: "owner/repo",
        pr: 5,
        lane: "code",
        session: "code",
        attempt: "new",
        H,
        B,
        status,
        feedback: status === "PENDING" ? plan : capability,
        evidenceDigest: "c".repeat(64),
        reviewId: null,
        assessment: null,
      }),
    });
    expect(evaluateSnapshot(policy, 5, snapshot).reason).toBe("lane-state-not-approved");
  },
);
test("malformed newer authenticated state blocks, another actor cannot supersede", () => {
  const snapshot = fixture();
  snapshot.comments.push({ id: 99, user: { id: 11 }, body: "Spur review state v1\nbroken" });
  expect(evaluateSnapshot(policy, 5, snapshot).status).toBe("BLOCKED");
  snapshot.comments[2] = { id: 99, user: { id: 999 }, body: "Spur review state v1\nbroken" };
  expect(evaluateSnapshot(policy, 5, snapshot).status).toBe("APPROVED");
});
test.each(["version", "missing-close", "duplicate"])(
  "newest hidden malformed %s cannot disappear behind legacy approval",
  (fault) => {
    const snapshot = fixture();
    const prior = snapshot.comments[0];
    if (!prior) throw new Error("missing fixture state");
    const value = readStateBody(String(prior.body));
    prior.body = `Spur review state v1\n${JSON.stringify(value)}`;
    const hidden = stateBody({ ...value, status: "PENDING", feedback: plan });
    const body =
      fault === "version"
        ? hidden.replace("state v1", "state v2")
        : fault === "missing-close"
          ? hidden.replace("\n-->", "")
          : `${hidden}\n${hidden}`;
    snapshot.comments.push({ id: 100, user: { id: 11, type: "Bot" }, body });
    expect(evaluateSnapshot(policy, 5, snapshot).status).toBe("BLOCKED");
  },
);
test("missing classification, uncovered paths, unresolved threads and native dismissal block", () => {
  for (const mutate of [
    (snapshot: GateSnapshot) => {
      snapshot.comments.pop();
    },
    (snapshot: GateSnapshot) => {
      snapshot.files.push({ filename: "unknown.ts" });
    },
    (snapshot: GateSnapshot) => {
      snapshot.unresolved = 1;
    },
    (snapshot: GateSnapshot) => {
      snapshot.reviews.push({
        id: 99,
        user: { id: 11 },
        state: "DISMISSED",
        commit_id: H,
        body: "Dismissed",
        submitted_at: "2026-10-05T12:01:00Z",
      });
    },
    (snapshot: GateSnapshot) => {
      snapshot.reviews.push({
        id: 99,
        user: { id: 50 },
        state: "CHANGES_REQUESTED",
        commit_id: H,
        body: "Blocker",
        submitted_at: "2026-10-05T12:01:00Z",
      });
    },
  ]) {
    const snapshot = fixture();
    mutate(snapshot);
    expect(evaluateSnapshot(policy, 5, snapshot).status).toBe("BLOCKED");
  }
});
test.each([
  "history",
  "rejected",
  "task-conflict",
  "malformed-wrong-scope",
  "new-generation",
  "new-challenge",
])("required semantics retain consent %s evidence and validation", (mode) => {
  const snapshot = fixture();
  const manifest = {
    version: 1 as const,
    repository: "owner/repo",
    baseBranch: "main",
    surfaces: [
      { kind: "CLI" as const, id: "example", before: ["old"], after: ["new"], constraints: [] },
    ],
  };
  snapshot.comments = snapshot.comments.map((row) => ({
    ...row,
    body: stateBody({
      ...readStateBody(String(row.body)),
      assessment: {
        status: "required",
        manifest,
        dispositions: [
          {
            path: "internal.ts",
            callers: ["main"],
            surfaceIds: ["example"],
            evidence: ["public semantics observed"],
          },
        ],
      },
    }),
  }));
  expect(evaluateSnapshot(policy, 5, snapshot).reason).toBe("consent-missing");
  const consent = {
    version: 1,
    repo: "owner/repo",
    pr: 5,
    task: "owner",
    branch: "feature/example",
    baseBranch: "main",
    manifestDigest: manifestDigest(manifest),
    baselineDigest: baselineDigest(manifest),
    challenge: "one",
    decision: "approved",
    generation: 1,
  };
  snapshot.comments.push({
    id: 30,
    user: { id: 11, type: "Bot" },
    body: `${consentMarker}${JSON.stringify(consent)}`,
  });
  expect(evaluateSnapshot(policy, 5, snapshot).status).toBe("APPROVED");
  const approved = evaluateSnapshot(policy, 5, snapshot);
  if (mode !== "history") {
    snapshot.comments.push({
      id: 31,
      user: { id: 11, type: "Bot" },
      body: `${consentMarker}${JSON.stringify({
        ...consent,
        generation: 2,
        ...(mode === "rejected" ? { decision: "rejected" } : {}),
        ...(mode === "task-conflict" ? { task: "other" } : {}),
        ...(mode === "malformed-wrong-scope" ? { repo: "other/repo", generation: "invalid" } : {}),
        ...(mode === "new-challenge" ? { challenge: "different" } : {}),
      })}`,
    });
    const current = evaluateSnapshot(policy, 5, snapshot);
    expect(current.status).toBe(
      mode === "new-generation" || mode === "new-challenge" ? "APPROVED" : "BLOCKED",
    );
    expect(current.fingerprint).not.toBe(approved.fingerprint);
    return;
  }
  snapshot.comments.push({
    id: 31,
    user: { id: 11, type: "Bot" },
    body: consentBody({
      ...consent,
      version: 1,
      decision: "revoked",
      generation: 2,
      challenge: "two",
    }),
  });
  snapshot.comments.push({
    id: 32,
    user: { id: 11, type: "Bot" },
    body: `${consentMarker}${JSON.stringify(consent)}`,
  });
  expect(evaluateSnapshot(policy, 5, snapshot).reason).toBe("consent-not-approved");
  expect(evaluateSnapshot(policy, 5, snapshot).fingerprint).not.toBe(approved.fingerprint);
  snapshot.comments.push({
    id: 33,
    user: { id: 11, type: "Bot" },
    body: `${consentMarker}${JSON.stringify({ ...consent, generation: 3, challenge: "three" })}`,
  });
  snapshot.comments.push({
    id: 34,
    user: { id: 11, type: "Bot" },
    body: `${consentMarker}${JSON.stringify({ ...consent, generation: 3, challenge: "three", decision: "revoked" })}`,
  });
  expect(evaluateSnapshot(policy, 5, snapshot).status).toBe("BLOCKED");
  snapshot.comments.push({
    id: 35,
    user: { id: 11, type: "Bot" },
    body: `${consentMarker}${JSON.stringify({ ...consent, generation: 4, challenge: "four" })}`,
  });
  snapshot.comments.push({
    id: 36,
    user: { id: 11, type: "Bot" },
    body: `${consentMarker}${JSON.stringify({ ...consent, generation: 4, challenge: "different" })}`,
  });
  expect(evaluateSnapshot(policy, 5, snapshot).status).toBe("BLOCKED");
  snapshot.comments.push({
    id: 37,
    user: { id: 11, type: "Bot" },
    body: `${consentMarker}${JSON.stringify({ ...consent, generation: 5, challenge: "five" })}`,
  });
  expect(evaluateSnapshot(policy, 5, snapshot).status).toBe("APPROVED");
  expect(evaluateSnapshot(policy, 5, snapshot).fingerprint).not.toBe(approved.fingerprint);
});
