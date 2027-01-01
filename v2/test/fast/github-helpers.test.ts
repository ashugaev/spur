import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as ghModule from "../../src/gh.js";
import {
  clearGitHubMergeConflictRestoreReplay,
  readGitHubMergeConflictRestoreReplay,
  readGitHubReviewPagination,
  readGitHubSourceSnapshot,
  requestGitHubMergeConflictRestoreReplay,
  recordCommentSeen,
  recordIgnoredGitHubFeedback,
  readIgnoredGitHubFeedback,
  writeGitHubSourceSnapshot,
  writeGitHubReviewPagination,
  writeSession,
} from "../../src/metadata.js";
import type { SessionRecord, ReviewSignal } from "../../src/types.js";
import type { GitHubCheck, GitHubPrSummary } from "../../src/event-sources/github.js";
import type { GitHubRunCheck } from "../../src/review-providers/github.js";

const { ghMock, readCurrentBranchMock, readBranchPushUrlMock, isGitWorktreeMock } = vi.hoisted(
  () => ({
    ghMock: vi.fn(),
    readCurrentBranchMock: vi.fn(),
    readBranchPushUrlMock: vi.fn().mockResolvedValue("git@github.com:acme/api.git"),
    isGitWorktreeMock: vi.fn().mockResolvedValue(true),
  }),
);
vi.mock("../../src/gh.js", async (importOriginal) => ({
  ...(await importOriginal<typeof ghModule>()),
  gh: ghMock,
}));
vi.mock("../../src/workspace.js", () => ({
  readCurrentBranch: readCurrentBranchMock,
  readBranchPushUrl: readBranchPushUrlMock,
  readRemoteUrls: vi.fn().mockResolvedValue(new Map([["origin", "git@github.com:acme/api.git"]])),
  isGitWorktree: isGitWorktreeMock,
}));

// No live-branch proof unless a test supplies one.
beforeEach(() => {
  readCurrentBranchMock.mockResolvedValue("HEAD");
});

const {
  shortText,
  parseRepoFromUrl,
  normalizeReviewDecision,
  summarizeFailingCi,
  hasMergeConflict,
  resolvePrSummary,
  resolveTrackedBranch,
  githubSourceModule,
} = await import("../../src/event-sources/github.js");

const {
  _resetGitHubReviewBatchForTests,
  collectGitHubSignalsBatch,
  stageGitHubSignalsBatch,
  resolveBoundPrSummary,
  hasActiveChecks,
  checksFromPrNode,
  githubReviewProvider,
  GitHubReviewBatchError,
} = await import("../../src/review-providers/github.js");
const { _resetPrLookupsForTests, claimPollPrLookup, enqueuePrLookup, flushPrLookups } =
  await import("../../src/pr-lookup.js");
const { _resetPrLookupCacheForTests, readPrLookupEntry } =
  await import("../../src/pr-lookup-cache.js");
const { _resetGhUsageForTests, extractGithubErrorText } = await import("../../src/gh.js");

describe("live GitHub feedback", () => {
  const signals: [ReviewSignal, ReviewSignal, ReviewSignal] = [
    { key: "comment:1", kind: "comment", text: "cached" },
    {
      key: "review-comment:2",
      kind: "comment",
      text: "cached",
      providerThreadTarget: { kind: "github-review-thread", threadId: "thread2" },
    },
    { key: "review:3", kind: "comment", text: "cached" },
  ];
  const refresh = (input: ReviewSignal[] = signals) => {
    if (!githubReviewProvider.refreshSignals) throw new Error("Missing refresh");
    return githubReviewProvider.refreshSignals({
      hostname: "git.example.com",
      repo: "acme/api",
      prNumber: 42,
      cwd: "/tmp/daemon-data",
      signals: input,
    });
  };
  beforeEach(() => {
    ghMock.mockReset();
  });

  it("requests four Enterprise comments concurrently and preserves inline thread metadata", async () => {
    const releases: Array<(body: string) => void> = [];
    ghMock.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          releases.push(resolve);
        }),
    );
    const pending = refresh([...signals, { ...signals[0], key: "comment:4" }]);
    expect(ghMock).toHaveBeenCalledTimes(4);
    const replies = [
      { body: "edited issue", user: { login: "alice" } },
      { body: "edited inline", user: { login: "bob" }, path: "main.ts", line: 7 },
      { body: " edited review ", state: "COMMENTED", user: null },
      { body: "fourth comment", user: null },
    ];
    releases.forEach((release, index) => release(JSON.stringify(replies[index])));
    const outcomes = await pending;
    expect(outcomes.map((outcome) => outcome.status)).toEqual(["live", "live", "live", "live"]);
    expect(outcomes[1]).toMatchObject({
      signal: { ...signals[1], text: 'New review comment from bob on main.ts:7: "edited inline"' },
    });
    expect(ghMock.mock.calls).toEqual([
      [
        "/tmp/daemon-data",
        "api",
        "repos/acme/api/issues/comments/1",
        "--hostname",
        "git.example.com",
        "--cache",
        "0s",
      ],
      [
        "/tmp/daemon-data",
        "api",
        "repos/acme/api/pulls/comments/2",
        "--hostname",
        "git.example.com",
        "--cache",
        "0s",
      ],
      [
        "/tmp/daemon-data",
        "api",
        "repos/acme/api/pulls/42/reviews/3",
        "--hostname",
        "git.example.com",
        "--cache",
        "0s",
      ],
      [
        "/tmp/daemon-data",
        "api",
        "repos/acme/api/issues/comments/4",
        "--hostname",
        "git.example.com",
        "--cache",
        "0s",
      ],
    ]);
  });

  it("isolates deletion, malformed response, and live siblings", async () => {
    ghMock
      .mockRejectedValueOnce(new Error("gh: Not Found (HTTP 404)"))
      .mockResolvedValueOnce("bad json")
      .mockResolvedValueOnce(JSON.stringify({ body: "new review", state: "CHANGES_REQUESTED" }));
    expect((await refresh()).map((outcome) => outcome.status)).toEqual([
      "deleted",
      "failed",
      "live",
    ]);
  });

  it.each(["gh not found", "HTTP 401", "HTTP 403 rate limit", "network timeout"])(
    "retains %s as failure",
    async (message) => {
      ghMock.mockRejectedValue(new Error(message));
      expect(await refresh([signals[0]])).toEqual([
        { status: "failed", key: "comment:1", error: message },
      ]);
    },
  );

  it.each([
    { body: " ", state: "COMMENTED" },
    { body: "old", state: "DISMISSED" },
  ])("removes nonactionable review %j", async (response) => {
    ghMock.mockResolvedValue(JSON.stringify(response));
    expect(await refresh([signals[2]])).toEqual([{ status: "deleted", key: "review:3" }]);
  });

  it("fails an unknown comment key without issuing a request", async () => {
    expect(await refresh([{ key: "unknown:1", kind: "comment", text: "old" }])).toMatchObject([
      { status: "failed" },
    ]);
    expect(ghMock).not.toHaveBeenCalled();
  });
});

function prSummary(overrides: Partial<GitHubPrSummary> = {}): GitHubPrSummary {
  return {
    number: 1,
    title: "test",
    url: "https://github.com/owner/repo/pull/1",
    reviewDecision: "none",
    repo: "owner/repo",
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    ...overrides,
  };
}

function sourceSession(worktreePath: string): SessionRecord {
  return {
    id: "api-1",
    project: "api",
    workspaceId: "api-1",
    agent: "claude",
    prompt: "hello",
    branch: "feature/test",
    pr: {
      number: 42,
      repo: "acme/api",
      url: "https://github.com/acme/api/pull/42",
    },
    worktree: true,
    worktreePath,
    tmuxSession: "api-1",
    launchCommand: "claude",
    status: "running",
    createdAt: "2026-03-18T10:00:00.000Z",
    updatedAt: "2026-03-18T10:00:00.000Z",
  };
}

// A PR whose reviews connection has an older page (a cursor to persist) and one comment
// the session wrote itself (an ignored-feedback key to persist).
function reviewPaginationPrNode(
  id: string,
  number: number,
  hasPreviousPage: boolean,
  ownerSessionId: string | null = "api-1",
): Record<string, unknown> {
  return {
    id,
    number,
    title: "Paged",
    url: `https://github.com/acme/api/pull/${number}`,
    headRefName: "feature/test",
    reviewDecision: null,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    isDraft: false,
    state: "OPEN",
    commits: { nodes: [] },
    reviewThreads: { nodes: [] },
    reviews: { nodes: [], pageInfo: { hasPreviousPage, startCursor: "cursor-0" } },
    comments: {
      nodes:
        ownerSessionId === null
          ? []
          : [
              {
                databaseId: number,
                body: `x\nWritten by Spur · ${ownerSessionId}`,
                author: { login: "me" },
              },
            ],
    },
  };
}

function reviewPaginationPage(index: number): string {
  return JSON.stringify({
    data: {
      s0: {
        reviews: {
          nodes: [],
          pageInfo: { hasPreviousPage: true, startCursor: `cursor-${index}` },
        },
      },
    },
  });
}

function reviewBatchEnvelope(
  pr: Record<string, unknown>,
  issueComments: Array<Record<string, unknown>> = [],
): string {
  return JSON.stringify({
    data: {
      rateLimit: { cost: 1, remaining: 4_800, resetAt: "2026-03-18T11:00:00.000Z" },
      r: {
        a0: {
          ...pr,
          commits: { nodes: [] },
          reviewThreads: { nodes: [] },
          reviews: { nodes: [] },
          comments: {
            nodes: issueComments.map((comment) => ({
              ...comment,
              databaseId: comment.id,
              author: comment.user,
            })),
          },
        },
      },
    },
  });
}

describe("shortText", () => {
  it("returns unchanged text within limit", () => {
    expect(shortText("hello world")).toBe("hello world");
  });

  it("truncates text over the limit with ellipsis", () => {
    const long = "a".repeat(200);
    const result = shortText(long);
    expect(result.length).toBeLessThanOrEqual(140);
    expect(result.endsWith("…")).toBe(true);
  });

  it("collapses whitespace", () => {
    expect(shortText("hello   \n\t  world")).toBe("hello world");
  });

  it("respects a custom limit", () => {
    const result = shortText("hello world", 6);
    expect(result).toBe("hello…");
  });

  it("returns empty string for empty input", () => {
    expect(shortText("")).toBe("");
  });
});

describe("parseRepoFromUrl", () => {
  it("extracts owner/repo from a GitHub PR URL", () => {
    expect(parseRepoFromUrl("https://github.com/acme/api/pull/42")).toBe("acme/api");
  });

  it("returns empty string for an issues URL", () => {
    expect(parseRepoFromUrl("https://github.com/acme/api/issues/5")).toBe("");
  });

  it("returns empty string for an invalid URL", () => {
    expect(parseRepoFromUrl("not-a-url")).toBe("");
  });

  it("returns empty string for empty input", () => {
    expect(parseRepoFromUrl("")).toBe("");
  });
});

describe("normalizeReviewDecision", () => {
  it("maps APPROVED to approved", () => {
    expect(normalizeReviewDecision("APPROVED")).toBe("approved");
  });

  it("maps CHANGES_REQUESTED to changes_requested", () => {
    expect(normalizeReviewDecision("CHANGES_REQUESTED")).toBe("changes_requested");
  });

  it("maps REVIEW_REQUIRED to pending", () => {
    expect(normalizeReviewDecision("REVIEW_REQUIRED")).toBe("pending");
  });

  it("maps null to none", () => {
    expect(normalizeReviewDecision(null)).toBe("none");
  });

  it("maps undefined to none", () => {
    expect(normalizeReviewDecision(undefined)).toBe("none");
  });

  it("maps empty string to none", () => {
    expect(normalizeReviewDecision("")).toBe("none");
  });

  it("maps unknown values to none", () => {
    expect(normalizeReviewDecision("DISMISSED")).toBe("none");
  });

  it("handles mixed case with whitespace", () => {
    expect(normalizeReviewDecision("  approved  ")).toBe("approved");
  });
});

describe("summarizeFailingCi", () => {
  it("returns null for empty checks", () => {
    expect(summarizeFailingCi([])).toBeNull();
  });

  it("returns null when all checks pass", () => {
    const checks: GitHubCheck[] = [
      { name: "build", state: "SUCCESS" },
      { name: "lint", state: "SUCCESS" },
    ];
    expect(summarizeFailingCi(checks)).toBeNull();
  });

  it("lists failing check names", () => {
    const checks: GitHubCheck[] = [
      { name: "build", state: "FAILURE" },
      { name: "lint", state: "SUCCESS" },
      { name: "deploy", state: "TIMED_OUT" },
    ];
    const result = summarizeFailingCi(checks);
    expect(result).toContain("build");
    expect(result).toContain("deploy");
    expect(result).not.toContain("lint");
  });

  it("recognizes all failing state values", () => {
    const states = [
      "FAILURE",
      "FAILED",
      "TIMED_OUT",
      "CANCELLED",
      "CANCELED",
      "ACTION_REQUIRED",
      "ERROR",
      "STARTUP_FAILURE",
    ];
    for (const state of states) {
      const result = summarizeFailingCi([{ name: "check", state }]);
      expect(result).toContain("check");
    }
  });

  it("returns null when only ignoreChecks names fail", () => {
    const checks: GitHubCheck[] = [
      { name: "approvals", state: "FAILURE" },
      { name: "Spur Approval Gate", state: "FAILURE" },
      { name: "build", state: "SUCCESS" },
    ];
    expect(summarizeFailingCi(checks, ["approvals", "Spur Approval Gate"])).toBeNull();
  });

  it("lists only non-ignoreChecks failing names when mixed", () => {
    const checks: GitHubCheck[] = [
      { name: "approvals", state: "FAILURE" },
      { name: "Labeler", state: "FAILURE" },
    ];
    expect(summarizeFailingCi(checks, ["approvals"])).toBe("CI is failing: Labeler.");
  });

  it("matches ignoreChecks case-sensitively", () => {
    const checks: GitHubCheck[] = [{ name: "Approvals", state: "FAILURE" }];
    expect(summarizeFailingCi(checks, ["approvals"])).toBe("CI is failing: Approvals.");
  });

  const T0 = "2026-01-01T00:00:00Z";
  const T1 = "2026-01-01T00:05:00Z";
  const cr = (
    state: string,
    suiteId: number | undefined,
    createdAt: string,
    ids: { appId?: number; workflowId?: number; event?: string; name?: string } = {},
  ): GitHubRunCheck => ({
    name: ids.name ?? "build",
    state,
    ...(suiteId !== undefined
      ? {
          producer: {
            kind: "check_run" as const,
            appId: ids.appId ?? 1,
            workflow:
              ids.workflowId === undefined
                ? null
                : { id: ids.workflowId, event: ids.event ?? "pull_request" },
            suiteId,
          },
        }
      : {}),
    createdAt,
  });
  const FAILING = "CI is failing: build.";

  it("ignores a cancelled run in an earlier suite of the same app and workflow", () => {
    const ids = { appId: 1, workflowId: 7 };
    expect(
      summarizeFailingCi([cr("CANCELLED", 10, T0, ids), cr("SUCCESS", 11, T1, ids)]),
    ).toBeNull();
  });

  it("keeps an earlier failure when the later success is in another workflow", () => {
    const checks = [
      cr("FAILURE", 10, T0, { appId: 1, workflowId: 1 }),
      cr("SUCCESS", 11, T1, { appId: 1, workflowId: 2 }),
    ];
    expect(summarizeFailingCi(checks)).toBe(FAILING);
  });

  it("keeps a failure from one app when another app publishes the same name later (null workflow)", () => {
    const failure = cr("FAILURE", 10, T0, { appId: 1 });
    const success = cr("SUCCESS", 11, T1, { appId: 2 });
    expect(summarizeFailingCi([failure, success])).toBe(FAILING);
    expect(summarizeFailingCi([success, failure])).toBe(FAILING);
  });

  it("never drops sibling runs of one suite against each other", () => {
    const ids = { appId: 1, workflowId: 7 };
    const checks = [cr("FAILURE", 10, T0, ids), cr("SUCCESS", 10, T0, ids)];
    expect(summarizeFailingCi(checks)).toBe(FAILING);
    expect(summarizeFailingCi([...checks].reverse())).toBe(FAILING);
  });

  it("keeps a push failure when a later pull_request suite of the same workflow succeeds", () => {
    const base = { appId: 1, workflowId: 7 };
    expect(
      summarizeFailingCi([
        cr("FAILURE", 10, T0, { ...base, event: "push" }),
        cr("SUCCESS", 11, T1, { ...base, event: "pull_request" }),
      ]),
    ).toBe(FAILING);
  });

  it("flags a cancelled run in a later suite than a success of the same key", () => {
    const ids = { appId: 1, workflowId: 7 };
    expect(summarizeFailingCi([cr("SUCCESS", 10, T0, ids), cr("CANCELLED", 11, T1, ids)])).toBe(
      FAILING,
    );
  });

  it("keeps checks without a suite id or timestamp", () => {
    const ids = { appId: 1, workflowId: 7 };
    expect(
      summarizeFailingCi([cr("FAILURE", undefined, T0, ids), cr("SUCCESS", 11, T1, ids)]),
    ).toBe(FAILING);
    expect(
      summarizeFailingCi([
        {
          name: "build",
          state: "FAILURE",
          producer: { kind: "check_run", appId: 1, workflow: null, suiteId: 10 },
        },
        cr("SUCCESS", 11, T1),
      ]),
    ).toBe(FAILING);
  });

  it("is not superseded by a later suite that did not re-execute the check", () => {
    for (const state of ["SKIPPED", "NEUTRAL", "STALE"]) {
      expect(summarizeFailingCi([cr("FAILURE", 10, T0), cr(state, 11, T1)])).toBe(FAILING);
    }
  });

  it("is superseded by a later suite that is still running", () => {
    expect(summarizeFailingCi([cr("FAILURE", 10, T0), cr("IN_PROGRESS", 11, T1)])).toBeNull();
    expect(summarizeFailingCi([cr("FAILURE", 10, T0), cr("QUEUED", 11, T1)])).toBeNull();
  });

  it("flags a later failing conclusion over an earlier success", () => {
    expect(summarizeFailingCi([cr("SUCCESS", 10, T0), cr("TIMED_OUT", 11, T1)])).toBe(FAILING);
  });

  it("keeps both runs when different suites share a createdAt", () => {
    expect(summarizeFailingCi([cr("FAILURE", 10, T0), cr("SUCCESS", 11, T0)])).toBe(FAILING);
    expect(summarizeFailingCi([cr("SUCCESS", 11, T0), cr("FAILURE", 10, T0)])).toBe(FAILING);
  });

  it("requires a different suite id to supersede", () => {
    expect(summarizeFailingCi([cr("FAILURE", 10, T0), cr("SUCCESS", 10, T1)])).toBe(FAILING);
  });

  it("keeps distinct names independent", () => {
    const checks = [cr("FAILURE", 10, T0, { name: "a" }), cr("SUCCESS", 11, T1, { name: "b" })];
    expect(summarizeFailingCi(checks)).toBe("CI is failing: a.");
  });

  describe("through the GraphQL node", () => {
    const prNode = (contexts: unknown[]): Record<string, unknown> => ({
      commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: contexts } } } }] },
    });
    const run = (
      conclusion: string,
      suite: {
        id: number;
        createdAt: string;
        app: number;
        workflow: number | null;
        event?: string;
      },
    ): unknown => ({
      name: "Labeler",
      conclusion,
      status: "COMPLETED",
      checkSuite: {
        databaseId: suite.id,
        createdAt: suite.createdAt,
        app: { databaseId: suite.app },
        workflowRun:
          suite.workflow === null
            ? null
            : { event: suite.event ?? "pull_request", workflow: { databaseId: suite.workflow } },
      },
    });
    const rawRun = (conclusion: string, checkSuite: unknown): unknown => ({
      name: "Labeler",
      conclusion,
      status: "COMPLETED",
      checkSuite,
    });
    const FAIL = "CI is failing: Labeler.";

    it("supersedes a cancelled non-Actions CheckRun of the same known app", () => {
      const node = prNode([
        run("CANCELLED", { id: 1, createdAt: T0, app: 5, workflow: null }),
        run("SUCCESS", { id: 2, createdAt: T1, app: 5, workflow: null }),
      ]);
      expect(summarizeFailingCi(checksFromPrNode(node))).toBeNull();
    });

    describe("fails closed on unproven producer identity", () => {
      const suites: Record<string, (id: number, createdAt: string) => unknown> = {
        "app null": (id, createdAt) => ({
          databaseId: id,
          createdAt,
          app: null,
          workflowRun: null,
        }),
        "app.databaseId null": (id, createdAt) => ({
          databaseId: id,
          createdAt,
          app: { databaseId: null },
          workflowRun: null,
        }),
        "workflow.databaseId null": (id, createdAt) => ({
          databaseId: id,
          createdAt,
          app: { databaseId: 5 },
          workflowRun: { event: "push", workflow: { databaseId: null } },
        }),
        "event null": (id, createdAt) => ({
          databaseId: id,
          createdAt,
          app: { databaseId: 5 },
          workflowRun: { event: null, workflow: { databaseId: 7 } },
        }),
        "workflowRun absent": (id, createdAt) => ({
          databaseId: id,
          createdAt,
          app: { databaseId: 5 },
        }),
      };
      for (const [label, suite] of Object.entries(suites)) {
        it(`keeps a failure with a later success: ${label}`, () => {
          const failure = rawRun("FAILURE", suite(1, T0));
          const success = rawRun("SUCCESS", suite(2, T1));
          expect(summarizeFailingCi(checksFromPrNode(prNode([failure, success])))).toBe(FAIL);
          expect(summarizeFailingCi(checksFromPrNode(prNode([success, failure])))).toBe(FAIL);
        });
      }
    });

    it("ignores a cancelled CheckRun in an earlier suite of the same app and workflow", () => {
      const node = prNode([
        run("CANCELLED", { id: 1, createdAt: T0, app: 5, workflow: 7 }),
        run("SUCCESS", { id: 2, createdAt: T1, app: 5, workflow: 7 }),
      ]);
      expect(summarizeFailingCi(checksFromPrNode(node))).toBeNull();
    });

    it("keeps a failure when the later success belongs to another workflow", () => {
      const node = prNode([
        run("FAILURE", { id: 1, createdAt: T0, app: 5, workflow: 7 }),
        run("SUCCESS", { id: 2, createdAt: T1, app: 5, workflow: 8 }),
      ]);
      expect(summarizeFailingCi(checksFromPrNode(node))).toBe(FAIL);
    });

    it("keeps a failure when another app publishes the same name later with no workflow", () => {
      const failure = run("FAILURE", { id: 1, createdAt: T0, app: 5, workflow: null });
      const success = run("SUCCESS", { id: 2, createdAt: T1, app: 6, workflow: null });
      expect(summarizeFailingCi(checksFromPrNode(prNode([failure, success])))).toBe(FAIL);
      expect(summarizeFailingCi(checksFromPrNode(prNode([success, failure])))).toBe(FAIL);
    });

    it("keeps a push failure when a later pull_request suite of the same workflow succeeds", () => {
      const node = prNode([
        run("FAILURE", { id: 1, createdAt: T0, app: 5, workflow: 7, event: "push" }),
        run("SUCCESS", { id: 2, createdAt: T1, app: 5, workflow: 7, event: "pull_request" }),
      ]);
      expect(summarizeFailingCi(checksFromPrNode(node))).toBe(FAIL);
    });

    it("keeps a failure next to a sibling success in the same suite", () => {
      const suite = { id: 1, createdAt: T0, app: 5, workflow: 7 };
      const node = prNode([run("FAILURE", suite), run("SUCCESS", suite)]);
      expect(summarizeFailingCi(checksFromPrNode(node))).toBe(FAIL);
    });

    describe("StatusContext", () => {
      const status = (state: string, createdAt: string, creator: string | null): unknown => ({
        context: "Labeler",
        state,
        createdAt,
        ...(creator === null ? {} : { creator: { login: creator } }),
      });
      const failing = (...nodes: unknown[]): string | null =>
        summarizeFailingCi(checksFromPrNode(prNode(nodes)));

      it("is superseded by a later status of the same creator", () => {
        expect(failing(status("ERROR", T0, "ci-a"), status("SUCCESS", T1, "ci-a"))).toBeNull();
      });

      it("keeps a failure when a later success comes from another creator", () => {
        expect(failing(status("ERROR", T0, "ci-a"), status("SUCCESS", T1, "ci-b"))).toBe(FAIL);
      });

      it("keeps statuses without a creator", () => {
        expect(failing(status("ERROR", T0, null), status("SUCCESS", T1, null))).toBe(FAIL);
        expect(failing(status("ERROR", T0, "ci-a"), status("SUCCESS", T1, null))).toBe(FAIL);
      });

      it("is not superseded by a later proven CheckRun of the same name", () => {
        const checkRun = run("SUCCESS", { id: 2, createdAt: T1, app: 5, workflow: null });
        expect(failing(status("ERROR", T0, "ci-a"), checkRun)).toBe(FAIL);
      });
    });

    it("keeps a proven failure when the later success has an unproven producer", () => {
      const failure = run("FAILURE", { id: 1, createdAt: T0, app: 5, workflow: null });
      const success = rawRun("SUCCESS", {
        databaseId: 2,
        createdAt: T1,
        app: null,
        workflowRun: null,
      });
      expect(summarizeFailingCi(checksFromPrNode(prNode([failure, success])))).toBe(FAIL);
      expect(summarizeFailingCi(checksFromPrNode(prNode([success, failure])))).toBe(FAIL);
    });

    it("treats workflowRun with a null workflow as unproven", () => {
      const suite = (id: number, createdAt: string): unknown => ({
        databaseId: id,
        createdAt,
        app: { databaseId: 5 },
        workflowRun: { event: "push", workflow: null },
      });
      const node = prNode([rawRun("FAILURE", suite(1, T0)), rawRun("SUCCESS", suite(2, T1))]);
      expect(summarizeFailingCi(checksFromPrNode(node))).toBe(FAIL);
    });
  });

  it("ignores skipped, neutral, and stale GitHub checks", () => {
    const checks: GitHubCheck[] = [
      { name: "skipped", state: "SKIPPED" },
      { name: "neutral", state: "NEUTRAL" },
      { name: "stale", state: "STALE" },
    ];

    expect(summarizeFailingCi(checks)).toBeNull();
  });

  it("uses conclusion values when GitHub provides them", () => {
    const checks: GitHubCheck[] = [
      { name: "build", state: "COMPLETED", conclusion: "failure" },
      { name: "docs", state: "COMPLETED", conclusion: "skipped" },
    ];

    const result = summarizeFailingCi(checks);

    expect(result).toContain("build");
    expect(result).not.toContain("docs");
  });
});

describe("hasActiveChecks", () => {
  it("returns false for an empty checks array", () => {
    expect(hasActiveChecks([])).toBe(false);
  });

  it("returns false when every check is in a known-terminal state", () => {
    const checks: GitHubCheck[] = [
      { name: "build", state: "SUCCESS" },
      { name: "lint", state: "FAILURE" },
      { name: "docs", state: "SKIPPED" },
    ];
    expect(hasActiveChecks(checks)).toBe(false);
  });

  it("returns true for a check in an unrecognized, non-terminal-shaped state", () => {
    const checks: GitHubCheck[] = [{ name: "e2e", state: "IN_PROGRESS" }];
    expect(hasActiveChecks(checks)).toBe(true);
  });

  it("returns true when active and terminal checks are mixed", () => {
    const checks: GitHubCheck[] = [
      { name: "build", state: "SUCCESS" },
      { name: "e2e", state: "QUEUED" },
    ];
    expect(hasActiveChecks(checks)).toBe(true);
  });

  it("treats ERROR and STARTUP_FAILURE as terminal, not active, so a permanently failed check never pins CI-active hysteresis", () => {
    const checks: GitHubCheck[] = [
      { name: "legacy-status", state: "ERROR" },
      { name: "action-run", state: "STARTUP_FAILURE" },
    ];
    expect(hasActiveChecks(checks)).toBe(false);
  });
});

describe("hasMergeConflict", () => {
  it("returns true for CONFLICTING mergeable", () => {
    expect(hasMergeConflict(prSummary({ mergeable: "CONFLICTING" }))).toBe(true);
  });

  it("returns true for DIRTY mergeStateStatus", () => {
    expect(hasMergeConflict(prSummary({ mergeStateStatus: "DIRTY" }))).toBe(true);
  });

  it("returns false for clean PR", () => {
    expect(hasMergeConflict(prSummary())).toBe(false);
  });

  it("returns false for null-ish fields", () => {
    expect(hasMergeConflict(prSummary({ mergeable: "", mergeStateStatus: "" }))).toBe(false);
  });
});

describe("resolveBoundPrSummary", () => {
  beforeEach(() => {
    ghMock.mockReset();
  });
  afterEach(() => {
    ghMock.mockReset();
    readCurrentBranchMock.mockReset();
  });

  it("loads the tracked PR directly from the persisted binding", async () => {
    ghMock.mockResolvedValueOnce(
      JSON.stringify({
        number: 212,
        title: "native binding",
        url: "https://github.com/o/r/pull/212",
        reviewDecision: "CHANGES_REQUESTED",
        mergeable: "CONFLICTING",
        mergeStateStatus: "DIRTY",
        statusCheckRollup: { state: "FAILURE" },
        state: "OPEN",
        isDraft: true,
        headRefOid: "head-sha",
        baseRefOid: "base-sha",
      }),
    );

    const pr = await resolveBoundPrSummary("/wt", {
      number: 212,
      repo: "o/r",
      url: "https://github.com/o/r/pull/212",
    });

    expect(pr).toMatchObject({
      number: 212,
      title: "native binding",
      url: "https://github.com/o/r/pull/212",
      reviewDecision: "changes_requested",
      mergeable: "CONFLICTING",
      mergeStateStatus: "DIRTY",
      statusCheckRollupState: "FAILURE",
      draft: true,
      state: "OPEN",
      headRefOid: "head-sha",
      baseRefOid: "base-sha",
    });
    expect(ghMock).toHaveBeenCalledWith(
      "/wt",
      "pr",
      "view",
      "212",
      "--json",
      "number,title,url,reviewDecision,mergeable,mergeStateStatus,statusCheckRollup,state,isDraft,headRefOid,baseRefOid",
    );
  });

  it("falls back to the stored URL when gh omits url", async () => {
    ghMock.mockResolvedValueOnce(
      JSON.stringify({
        number: 212,
        title: "native binding",
        reviewDecision: "APPROVED",
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
      }),
    );

    const pr = await resolveBoundPrSummary("/wt", {
      number: 212,
      repo: "o/r",
      url: "https://github.com/o/r/pull/212",
    });

    expect(pr?.url).toBe("https://github.com/o/r/pull/212");
    expect(pr?.repo).toBe("o/r");
  });

  it("propagates the gh error when gh pr view fails", async () => {
    ghMock.mockRejectedValueOnce(new Error("gh offline"));

    await expect(
      resolveBoundPrSummary("/wt", {
        number: 212,
        repo: "o/r",
        url: "https://github.com/o/r/pull/212",
      }),
    ).rejects.toThrow("gh offline");
  });

  it("throws when gh returns an invalid PR summary", async () => {
    ghMock.mockResolvedValueOnce(JSON.stringify({ url: "https://github.com/o/r/pull/212" }));

    await expect(
      resolveBoundPrSummary("/wt", {
        number: 212,
        repo: "o/r",
        url: "https://github.com/o/r/pull/212",
      }),
    ).rejects.toThrow("invalid GitHub PR summary");
  });
});

describe("collectSignals GraphQL batch", () => {
  beforeEach(() => {
    ghMock.mockReset();
  });

  function graphqlResult(checks: unknown[]): string {
    return JSON.stringify({
      data: {
        rateLimit: { cost: 1, remaining: 4_900, resetAt: "2026-08-04T18:00:00.000Z" },
        r: {
          a0: {
            number: 42,
            title: "Fix CI alert",
            url: "https://github.com/acme/api/pull/42",
            reviewDecision: null,
            mergeable: "MERGEABLE",
            mergeStateStatus: "CLEAN",
            isDraft: false,
            state: "OPEN",
            commits: {
              nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: checks } } } }],
            },
            reviewThreads: { nodes: [] },
            reviews: { nodes: [] },
            comments: { nodes: [] },
          },
        },
      },
    });
  }

  it("reports no active CI for an empty check rollup", async () => {
    ghMock.mockResolvedValueOnce(graphqlResult([]));

    const result = await githubReviewProvider.collectSignals(
      sourceSession("/wt"),
      "/tmp/spur-data",
      "api",
      "pr-watch",
    );

    expect(result?.ciActive).toBe(false);
    expect(result?.data).toMatchObject({
      repo: "acme/api",
      prUrl: "https://github.com/acme/api/pull/42",
    });
    expect(result?.ciCheckFetchFailed).toBe(false);
  });

  it("reports active CI from the batched rollup", async () => {
    ghMock.mockResolvedValueOnce(
      graphqlResult([{ name: "workflow", status: "IN_PROGRESS", conclusion: null }]),
    );

    const result = await githubReviewProvider.collectSignals(
      sourceSession("/wt"),
      "/tmp/spur-data",
      "api",
      "pr-watch",
    );

    expect(result?.ciActive).toBe(true);
    expect(result?.ciCheckFetchFailed).toBe(false);
  });
});

describe("resolvePrSummary", () => {
  beforeEach(() => {
    ghMock.mockReset();
  });
  afterEach(() => {
    ghMock.mockReset();
  });

  it("resolves the highest-numbered OPEN PR when the branch also has a closed one", async () => {
    // `gh pr list --head <branch> --state all` can return several PRs for one
    // branch (retried work); `prs[0]`'s ordering was never a documented gh
    // contract. The live PR must win over stale history regardless of order.
    ghMock.mockResolvedValueOnce(
      JSON.stringify([
        {
          number: 10,
          title: "old attempt",
          url: "https://github.com/o/r/pull/10",
          reviewDecision: null,
          mergeable: "UNKNOWN",
          mergeStateStatus: "UNKNOWN",
          state: "CLOSED",
          isDraft: false,
        },
        {
          number: 21,
          title: "current attempt",
          url: "https://github.com/o/r/pull/21",
          reviewDecision: null,
          mergeable: "MERGEABLE",
          mergeStateStatus: "CLEAN",
          state: "OPEN",
          isDraft: false,
        },
      ]),
    );

    const pr = await resolvePrSummary("/wt", "feature/retry");

    expect(pr?.number).toBe(21);
    expect(pr?.state).toBe("OPEN");
  });

  it("falls back to the highest-numbered PR overall when none is open", async () => {
    ghMock.mockResolvedValueOnce(
      JSON.stringify([
        {
          number: 10,
          title: "first attempt",
          url: "https://github.com/o/r/pull/10",
          reviewDecision: null,
          mergeable: "MERGEABLE",
          mergeStateStatus: "CLEAN",
          state: "CLOSED",
          isDraft: false,
        },
        {
          number: 21,
          title: "second attempt",
          url: "https://github.com/o/r/pull/21",
          reviewDecision: null,
          mergeable: "MERGEABLE",
          mergeStateStatus: "CLEAN",
          state: "MERGED",
          isDraft: false,
        },
      ]),
    );

    const pr = await resolvePrSummary("/wt", "feature/retry");

    expect(pr?.number).toBe(21);
    expect(pr?.state).toBe("MERGED");
  });

  it("returns head and base oids and keeps them through the UNKNOWN mergeability recheck", async () => {
    ghMock
      .mockResolvedValueOnce(
        JSON.stringify([
          {
            number: 21,
            title: "t",
            url: "https://github.com/o/r/pull/21",
            reviewDecision: null,
            mergeable: "UNKNOWN",
            mergeStateStatus: "UNKNOWN",
            state: "OPEN",
            isDraft: false,
            headRefOid: "head-1",
            baseRefOid: "base-1",
          },
        ]),
      )
      .mockResolvedValueOnce(
        JSON.stringify({ mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }),
      );

    const pr = await resolvePrSummary("/wt", "feature/retry");

    expect(pr).toMatchObject({
      mergeable: "CONFLICTING",
      mergeStateStatus: "DIRTY",
      headRefOid: "head-1",
      baseRefOid: "base-1",
    });
    expect(ghMock).toHaveBeenCalledTimes(2);
    expect(ghMock.mock.calls[1]).toEqual([
      "/wt",
      "pr",
      "view",
      "21",
      "--json",
      "mergeable,mergeStateStatus,statusCheckRollup",
    ]);
  });
});

describe("resolveTrackedBranch", () => {
  beforeEach(() => {
    readCurrentBranchMock.mockReset();
  });

  it("prefers the current worktree branch over stale session metadata", async () => {
    readCurrentBranchMock.mockResolvedValueOnce("feature/live");

    await expect(resolveTrackedBranch("/wt", "stale-session-branch")).resolves.toBe("feature/live");
    expect(readCurrentBranchMock).toHaveBeenCalledWith("/wt");
  });

  it("falls back to the persisted session branch when git reports detached HEAD", async () => {
    readCurrentBranchMock.mockResolvedValueOnce("HEAD");

    await expect(resolveTrackedBranch("/wt", "feature/session")).resolves.toBe("feature/session");
  });

  it("falls back to the persisted session branch when the worktree lookup fails", async () => {
    readCurrentBranchMock.mockRejectedValueOnce(new Error("missing worktree"));

    await expect(resolveTrackedBranch("/wt", "feature/session")).resolves.toBe("feature/session");
  });
});

describe("GitHub review batching", () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    ghMock.mockReset();
    readBranchPushUrlMock.mockReset().mockResolvedValue("git@github.com:acme/api.git");
    _resetGitHubReviewBatchForTests();
    _resetPrLookupsForTests();
    _resetPrLookupCacheForTests();
    _resetGhUsageForTests();
  });

  afterEach(async () => {
    _resetGitHubReviewBatchForTests();
    _resetPrLookupsForTests();
    _resetPrLookupCacheForTests();
    _resetGhUsageForTests();
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function makeDataDir(): Promise<string> {
    const dataDir = await mkdtemp(join(tmpdir(), "spur-review-batch-"));
    tempDirs.push(dataDir);
    return dataDir;
  }

  function unboundSession(id: string): SessionRecord {
    const { pr: _pr, ...session } = sourceSession(`/tmp/${id}`);
    return { ...session, id, branch: "feature/no-pr" };
  }

  function boundSession(id: string, number: number, repo = "acme/api"): SessionRecord {
    return {
      ...sourceSession(`/tmp/${id}`),
      id,
      pr: { number, repo, url: `https://github.com/${repo}/pull/${number}` },
    };
  }

  function fullPrNode(
    number: number,
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      id: `PR_${number}`,
      number,
      title: `PR ${number}`,
      url: `https://github.com/acme/api/pull/${number}`,
      reviewDecision: null,
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      isDraft: false,
      state: "OPEN",
      commits: { nodes: [] },
      reviewThreads: { nodes: [], pageInfo: { hasPreviousPage: false, startCursor: null } },
      reviews: { nodes: [] },
      comments: { nodes: [] },
      ...overrides,
    };
  }

  it.each([
    { body: "feedback\n[AI-generated, session: a]\r\n\r\n", own: true },
    { body: "feedback\nWritten by Spur · a\n", own: true },
    { body: "feedback\n[AI-generated, session: a]", own: true, login: "other" },
    { body: "feedback\n[AI-generated, session: b]", own: false },
    { body: "feedback\n> [AI-generated, session: a]", own: false },
    { body: "[AI-generated, session: a]\nmore feedback", own: false },
    { body: "feedback\n[AI-generated, session: a-extra]", own: false },
    { body: "unsigned human feedback", own: false },
    { body: "feedback\n[AI-generated, session: a]", marker: "custom:{session}", own: false },
    { body: "custom:a\nmore feedback", marker: "custom:{session}", own: true },
  ])("attributes all feedback classes by receiving session ($body, $marker)", async (case_) => {
    const dataDir = await makeDataDir();
    const login = case_.login ?? "AndreIntelas";
    const item = { databaseId: 101, body: case_.body, author: { login } };
    ghMock.mockResolvedValueOnce(
      JSON.stringify({
        data: {
          viewer: { login: "AndreIntelas" },
          r: {
            a0: fullPrNode(42, {
              comments: { nodes: [item] },
              reviewThreads: { nodes: [{ comments: { nodes: [item] } }] },
              reviews: {
                nodes: [
                  { ...item, state: "COMMENTED" },
                  { ...item, databaseId: 102, state: "APPROVED" },
                ],
              },
            }),
          },
        },
      }),
    );
    const result = await collectGitHubSignalsBatch(
      [boundSession("a", 42)],
      dataDir,
      "api",
      "watch",
      undefined,
      case_.marker,
    );
    const entry = result.get("a");
    if (entry?.status !== "ok" || !entry.collected) throw new Error("missing feedback result");
    for (const key of ["comment:101", "review-comment:101", "review:101", `approved:${login}`]) {
      expect(entry.collected.snapshot.has(key), key).toBe(!case_.own);
    }
  });

  it.each([undefined, "custom:{session}"])(
    "persists current-only own review attribution (%s)",
    async (marker) => {
      const dataDir = await makeDataDir();
      const session = boundSession("a", 42);
      const envelope = (body: string) =>
        JSON.stringify({
          data: {
            viewer: { login: "AndreIntelas" },
            r: {
              a0: fullPrNode(42, {
                headRefName: session.branch,
                headRepository: { nameWithOwner: "acme/api" },
                reviewDecision: "CHANGES_REQUESTED",
                latestOpinionatedReviews: {
                  nodes: [
                    {
                      databaseId: 900,
                      state: "CHANGES_REQUESTED",
                      body,
                      author: { login: "other" },
                    },
                  ],
                  pageInfo: { hasPreviousPage: false },
                },
              }),
            },
          },
        });
      ghMock.mockResolvedValueOnce(envelope(marker ? "custom:a" : "Written by Spur · a"));
      const first = await collectGitHubSignalsBatch(
        [session],
        dataDir,
        "api",
        "watch",
        undefined,
        marker,
      );
      const firstEntry = first.get("a");
      if (firstEntry?.status !== "ok" || !firstEntry.collected)
        throw new Error("missing current result");
      expect(firstEntry.collected.snapshot.has("changes_requested")).toBe(false);
      expect([...readIgnoredGitHubFeedback(dataDir, "api", "watch", "a", 42)]).toEqual([
        "review:900",
      ]);
      const query = ghMock.mock.calls[0]?.join(" ");
      expect(query).toMatch(/latestOpinionatedReviews[^{}]*\{nodes\{[^}]*\bdatabaseId\b/);
      expect(query).toMatch(/latestOpinionatedReviews[^{}]*\{nodes\{[^}]*\bbody\b/);
      expect(query).toMatch(/timelineItems\([^)]*LABELED_EVENT[^)]*UNLABELED_EVENT/);
      expect(query).not.toContain("labels(first:100)");
      ghMock.mockResolvedValueOnce(envelope("operator edited body"));
      const second = await collectGitHubSignalsBatch(
        [session],
        dataDir,
        "api",
        "watch",
        undefined,
        "changed:{session}",
      );
      const secondEntry = second.get("a");
      if (secondEntry?.status !== "ok" || !secondEntry.collected)
        throw new Error("missing changed result");
      expect(secondEntry.collected.snapshot.has("changes_requested")).toBe(false);
    },
  );

  it("does not persist a missing review ID or suppress another missing-ID review", async () => {
    const dataDir = await makeDataDir();
    const session = boundSession("a", 42);
    ghMock.mockResolvedValueOnce(
      JSON.stringify({
        data: {
          viewer: { login: "AndreIntelas" },
          r: {
            a0: fullPrNode(42, {
              headRefName: session.branch,
              headRepository: { nameWithOwner: "acme/api" },
              reviewDecision: "CHANGES_REQUESTED",
              latestOpinionatedReviews: {
                nodes: [
                  {
                    state: "CHANGES_REQUESTED",
                    body: "Written by Spur · a",
                    author: { login: "other" },
                  },
                  {
                    state: "CHANGES_REQUESTED",
                    body: "external",
                    author: { login: "AndreIntelas" },
                  },
                ],
                pageInfo: { hasPreviousPage: false },
              },
            }),
          },
        },
      }),
    );
    const result = await collectGitHubSignalsBatch([session], dataDir, "api", "watch");
    const entry = result.get("a");
    if (entry?.status !== "ok" || !entry.collected) throw new Error("missing review result");
    expect(entry.collected.snapshot.has("changes_requested")).toBe(true);
    expect([...readIgnoredGitHubFeedback(dataDir, "api", "watch", "a", 42)]).toEqual([]);
  });

  it.each([
    { kind: "inline", key: "review-comment:101" },
    { kind: "issue", key: "comment:101" },
    { kind: "review", key: "review:101" },
    { kind: "approval", key: "approved:AndreIntelas" },
  ])("delivers a quote-only marker in a $kind body", async ({ kind, key }) => {
    const dataDir = await makeDataDir();
    const quoted = `${kind === "issue" ? "  " : ""}> [AI-generated, session: a]\n\nPlease fix this`;
    const item = { databaseId: 101, body: quoted, author: { login: "AndreIntelas" } };
    const node = fullPrNode(
      42,
      kind === "inline"
        ? { reviewThreads: { nodes: [{ id: "THREAD_Q", comments: { nodes: [item] } }] } }
        : kind === "issue"
          ? { comments: { nodes: [item] } }
          : {
              reviews: {
                nodes: [{ ...item, state: kind === "approval" ? "APPROVED" : "COMMENTED" }],
              },
            },
    );
    const envelope = JSON.stringify({
      data: {
        viewer: { login: "AndreIntelas" },
        rateLimit: { cost: 1, remaining: 4900, resetAt: "2099-01-01T00:00:00Z" },
        r: { a0: node },
      },
    });
    ghMock.mockResolvedValueOnce(envelope);
    const results = await collectGitHubSignalsBatch(
      [boundSession("a", 42)],
      dataDir,
      "api",
      "watch",
      undefined,
      "[AI-generated, session: {session}]",
    );
    const entry = results.get("a");
    expect(entry?.status).toBe("ok");
    if (entry?.status !== "ok" || !entry.collected) throw new Error("missing quoted feedback");
    expect(entry.collected.snapshot.has(key)).toBe(true);
    expect([...readIgnoredGitHubFeedback(dataDir, "api", "watch", "a", 42)]).toEqual([]);
  });

  it("delivers quoted A feedback to A while suppressing an unquoted B signature", async () => {
    const dataDir = await makeDataDir();
    ghMock.mockResolvedValueOnce(
      JSON.stringify({
        data: {
          viewer: { login: "AndreIntelas" },
          rateLimit: { cost: 1, remaining: 4900, resetAt: "2099-01-01T00:00:00Z" },
          r: {
            a0: fullPrNode(42, {
              comments: {
                nodes: [
                  {
                    databaseId: 105,
                    body: "> [AI-generated, session: a]\nB reply [AI-generated, session: b]",
                    author: { login: "AndreIntelas" },
                  },
                ],
              },
            }),
          },
        },
      }),
    );
    const results = await collectGitHubSignalsBatch(
      [boundSession("a", 42), boundSession("b", 42)],
      dataDir,
      "api",
      "watch",
      undefined,
      "[AI-generated, session: {session}]",
    );
    const a = results.get("a");
    const b = results.get("b");
    expect(a?.status).toBe("ok");
    expect(b?.status).toBe("ok");
    if (a?.status !== "ok" || b?.status !== "ok" || !a.collected || !b.collected)
      throw new Error("missing sibling feedback");
    expect(a.collected.snapshot.has("comment:105")).toBe(true);
    expect(b.collected.snapshot.has("comment:105")).toBe(false);
    expect([...readIgnoredGitHubFeedback(dataDir, "api", "watch", "a", 42)]).toEqual([]);
    expect([...readIgnoredGitHubFeedback(dataDir, "api", "watch", "b", 42)]).toEqual([
      "comment:105",
    ]);
  });

  it.each(["\n", "\r\n"])(
    "preserves multiline markers and quote boundaries with %j endings",
    async (newline) => {
      const dataDir = await makeDataDir();
      const marker = `start${newline}{session}${newline}end`;
      ghMock.mockResolvedValueOnce(
        JSON.stringify({
          data: {
            viewer: { login: "AndreIntelas" },
            rateLimit: { cost: 1, remaining: 4900, resetAt: "2099-01-01T00:00:00Z" },
            r: {
              a0: fullPrNode(42, {
                comments: {
                  nodes: [
                    {
                      databaseId: 106,
                      body: `prefix start${newline}a${newline}end suffix`,
                      author: { login: "AndreIntelas" },
                    },
                    {
                      databaseId: 107,
                      body: `start${newline}> copied${newline}a${newline}end`,
                      author: { login: "AndreIntelas" },
                    },
                  ],
                },
              }),
            },
          },
        }),
      );
      const results = await collectGitHubSignalsBatch(
        [boundSession("a", 42)],
        dataDir,
        "api",
        "watch",
        undefined,
        marker,
      );
      const entry = results.get("a");
      expect(entry?.status).toBe("ok");
      if (entry?.status !== "ok" || !entry.collected) throw new Error("missing multiline result");
      expect(entry.collected.snapshot.has("comment:106")).toBe(false);
      expect(entry.collected.snapshot.has("comment:107")).toBe(true);
      expect([...readIgnoredGitHubFeedback(dataDir, "api", "watch", "a", 42)]).toEqual([
        "comment:106",
      ]);
    },
  );

  it("routes shared-login feedback by session marker across all three comment paths", async () => {
    const dataDir = await makeDataDir();
    const marker = "[AI-generated, session: {session}]";
    const node = fullPrNode(42, {
      reviewThreads: {
        nodes: [
          {
            id: "THREAD_1",
            isResolved: false,
            comments: {
              nodes: [
                {
                  databaseId: 1,
                  body: "A reply [AI-generated, session: a]",
                  author: { login: "AndreIntelas" },
                },
                {
                  databaseId: 2,
                  body: "B reply [AI-generated, session: b]",
                  author: { login: "AndreIntelas" },
                },
                { databaseId: 3, body: "operator inline", author: { login: "AndreIntelas" } },
              ],
            },
          },
        ],
      },
      comments: {
        nodes: [
          { databaseId: 4, body: "operator issue", author: { login: "AndreIntelas" } },
          {
            databaseId: 5,
            body: "A issue [AI-generated, session: a]",
            author: { login: "AndreIntelas" },
          },
        ],
      },
      reviews: {
        nodes: [
          {
            databaseId: 6,
            state: "COMMENTED",
            body: "B review [AI-generated, session: b]",
            author: { login: "AndreIntelas" },
          },
          {
            databaseId: 7,
            state: "CHANGES_REQUESTED",
            body: "A review [AI-generated, session: a]",
            author: { login: "AndreIntelas" },
          },
          {
            databaseId: 8,
            state: "APPROVED",
            body: "operator approval",
            author: { login: "AndreIntelas" },
          },
        ],
      },
    });
    const envelope = JSON.stringify({
      data: {
        viewer: { login: "AndreIntelas" },
        rateLimit: { cost: 1, remaining: 4900, resetAt: "2099-01-01T00:00:00Z" },
        r: { a0: node },
      },
    });
    ghMock.mockResolvedValueOnce(envelope);
    const sessions = [boundSession("a", 42), boundSession("b", 42)];
    const result = await collectGitHubSignalsBatch(
      sessions,
      dataDir,
      "api",
      "watch",
      undefined,
      marker,
    );
    const keys = (id: string) => {
      const entry = result.get(id);
      expect(entry?.status).toBe("ok");
      if (entry?.status !== "ok" || !entry.collected) throw new Error("missing feedback");
      return [...entry.collected.snapshot.keys()].filter(
        (key) =>
          key.startsWith("review-comment:") ||
          key.startsWith("comment:") ||
          key.startsWith("review:") ||
          key.startsWith("approved:"),
      );
    };
    expect(keys("a")).toEqual([
      "review-comment:2",
      "review-comment:3",
      "comment:4",
      "review:6",
      "approved:AndreIntelas",
    ]);
    expect(keys("b")).toEqual([
      "review-comment:1",
      "review-comment:3",
      "comment:4",
      "comment:5",
      "review:7",
      "approved:AndreIntelas",
    ]);
    expect([...readIgnoredGitHubFeedback(dataDir, "api", "watch", "a", 42)].sort()).toEqual([
      "comment:5",
      "review-comment:1",
      "review:7",
    ]);
    expect([...readIgnoredGitHubFeedback(dataDir, "api", "watch", "b", 42)].sort()).toEqual([
      "review-comment:2",
      "review:6",
    ]);
    expect(ghMock).toHaveBeenCalledTimes(1);

    const legacyDir = await makeDataDir();
    ghMock.mockResolvedValueOnce(envelope);
    const legacy = await collectGitHubSignalsBatch(
      [boundSession("a", 42)],
      legacyDir,
      "api",
      "watch",
    );
    const legacyEntry = legacy.get("a");
    expect(legacyEntry?.status).toBe("ok");
    if (legacyEntry?.status !== "ok" || !legacyEntry.collected)
      throw new Error("missing legacy result");
    expect(
      [...legacyEntry.collected.snapshot.keys()].filter(
        (key) =>
          key.startsWith("comment:") ||
          key.startsWith("review:") ||
          key.startsWith("review-comment:"),
      ),
    ).toEqual(
      expect.arrayContaining([
        "review-comment:1",
        "review-comment:2",
        "review-comment:3",
        "comment:4",
        "comment:5",
        "review:6",
        "review:7",
      ]),
    );
  });

  it("keeps filtered keys ignored after a body edit and config toggle", async () => {
    const dataDir = await makeDataDir();
    const session = boundSession("a", 42);
    const envelope = (body: string) =>
      JSON.stringify({
        data: {
          viewer: { login: "AndreIntelas" },
          rateLimit: { cost: 1, remaining: 4900, resetAt: "2099-01-01T00:00:00Z" },
          r: {
            a0: fullPrNode(42, {
              comments: {
                nodes: [
                  { databaseId: 1, body, author: { login: "AndreIntelas" } },
                  { databaseId: 2, body: "new work", author: { login: "other" } },
                ],
              },
            }),
          },
        },
      });
    ghMock.mockResolvedValueOnce(envelope("reply [AI-generated, session: a]"));
    const first = await collectGitHubSignalsBatch(
      [session],
      dataDir,
      "api",
      "watch",
      undefined,
      "[AI-generated, session: {session}]",
    );
    const firstEntry = first.get("a");
    expect(firstEntry?.status).toBe("ok");
    if (firstEntry?.status !== "ok" || !firstEntry.collected)
      throw new Error("missing first result");
    const firstKeys = [...firstEntry.collected.snapshot.keys()];
    expect(firstKeys).toContain("comment:2");
    expect(firstKeys).not.toContain("comment:1");
    ghMock.mockResolvedValueOnce(envelope("reply marker removed"));
    const second = await collectGitHubSignalsBatch(
      [session],
      dataDir,
      "api",
      "watch",
      undefined,
      "[AI-generated, session: {session}]",
    );
    const secondEntry = second.get("a");
    expect(secondEntry?.status).toBe("ok");
    if (secondEntry?.status !== "ok" || !secondEntry.collected)
      throw new Error("missing second result");
    expect(secondEntry.collected.snapshot.has("comment:1")).toBe(false);
    expect(secondEntry.collected.snapshot.has("comment:2")).toBe(true);
    ghMock.mockResolvedValueOnce(envelope("reply marker removed"));
    const toggled = await collectGitHubSignalsBatch([session], dataDir, "api", "watch");
    const toggledEntry = toggled.get("a");
    expect(toggledEntry?.status).toBe("ok");
    if (toggledEntry?.status !== "ok" || !toggledEntry.collected)
      throw new Error("missing toggle result");
    expect(toggledEntry.collected.snapshot.has("comment:1")).toBe(false);
  });

  it("keeps legacy-filtered feedback ignored after enabling the marker", async () => {
    const dataDir = await makeDataDir();
    const session = boundSession("a", 42);
    recordIgnoredGitHubFeedback(dataDir, "api", "watch", "a", 42, ["comment:81"]);
    const envelope = (body: string) =>
      JSON.stringify({
        data: {
          viewer: { login: "AndreIntelas" },
          rateLimit: { cost: 1, remaining: 4900, resetAt: "2099-01-01T00:00:00Z" },
          r: {
            a0: fullPrNode(42, {
              comments: { nodes: [{ databaseId: 81, body, author: { login: "AndreIntelas" } }] },
            }),
          },
        },
      });
    ghMock.mockResolvedValueOnce(envelope("old same-login note"));
    const legacy = await collectGitHubSignalsBatch([session], dataDir, "api", "watch");
    const legacyEntry = legacy.get("a");
    expect(legacyEntry?.status).toBe("ok");
    if (legacyEntry?.status !== "ok" || !legacyEntry.collected)
      throw new Error("missing legacy result");
    expect(legacyEntry.collected.snapshot.has("comment:81")).toBe(false);
    ghMock.mockResolvedValueOnce(envelope("edited operator note"));
    const configured = await collectGitHubSignalsBatch(
      [session],
      dataDir,
      "api",
      "watch",
      undefined,
      "[AI-generated, session: {session}]",
    );
    const configuredEntry = configured.get("a");
    expect(configuredEntry?.status).toBe("ok");
    if (configuredEntry?.status !== "ok" || !configuredEntry.collected)
      throw new Error("missing configured result");
    expect(configuredEntry.collected.snapshot.has("comment:81")).toBe(false);
    expect([...readIgnoredGitHubFeedback(dataDir, "api", "watch", "a", 42)]).toEqual([
      "comment:81",
    ]);
  });

  it("delivers an operator approval while ignoring this session's signed approval", async () => {
    const dataDir = await makeDataDir();
    ghMock.mockResolvedValueOnce(
      JSON.stringify({
        data: {
          viewer: { login: "AndreIntelas" },
          rateLimit: { cost: 1, remaining: 4900, resetAt: "2099-01-01T00:00:00Z" },
          r: {
            a0: fullPrNode(42, {
              reviews: {
                nodes: [
                  {
                    databaseId: 90,
                    state: "APPROVED",
                    body: "approved [AI-generated, session: a]",
                    author: { login: "AndreIntelas" },
                  },
                  {
                    databaseId: 91,
                    state: "APPROVED",
                    body: "operator approved",
                    author: { login: "AndreIntelas" },
                  },
                ],
              },
            }),
          },
        },
      }),
    );
    const result = await collectGitHubSignalsBatch(
      [boundSession("a", 42)],
      dataDir,
      "api",
      "watch",
      undefined,
      "[AI-generated, session: {session}]",
    );
    const entry = result.get("a");
    expect(entry?.status).toBe("ok");
    if (entry?.status !== "ok" || !entry.collected) throw new Error("missing review result");
    expect(entry.collected.snapshot.has("approved:AndreIntelas")).toBe(true);
    expect([...readIgnoredGitHubFeedback(dataDir, "api", "watch", "a", 42)]).toEqual(["review:90"]);
  });

  it.each([
    {
      name: "same repository",
      head: "acme/api",
      pushUrl: "git@github.com:acme/api.git",
      owns: true,
    },
    {
      name: "owned fork",
      head: "contributor/api",
      pushUrl: "git@github.com:contributor/api.git",
      owns: true,
    },
    {
      name: "foreign same-name fork",
      head: "other/api",
      pushUrl: "git@github.com:acme/api.git",
      owns: false,
    },
    {
      name: "missing head repository",
      head: null,
      pushUrl: "git@github.com:acme/api.git",
      owns: false,
    },
    { name: "descendant-only local ref", head: "acme/api", pushUrl: null, owns: false },
    { name: "missing push destination", head: "acme/api", pushUrl: null, owns: false },
    { name: "push targets another branch", head: "acme/api", pushUrl: null, owns: false },
    { name: "custom fetch map", head: "acme/api", pushUrl: null, owns: false },
    { name: "no push evidence without upstream", head: "acme/api", pushUrl: null, owns: false },
    {
      name: "case-insensitive repository",
      head: "ACME/API",
      pushUrl: "git@github.com:acme/api.git",
      owns: true,
    },
    {
      name: "malformed head repository",
      head: "acme/api/other",
      pushUrl: "git@github.com:acme/api.git",
      owns: false,
    },
    {
      name: "wrong host",
      head: "acme/api",
      pushUrl: "git@elsewhere.example:acme/api.git",
      owns: false,
    },
    {
      name: "different branch",
      head: "acme/api",
      pushUrl: "git@github.com:acme/api.git",
      owns: false,
      branch: "feature/other",
      live: "feature/test",
    },
    {
      name: "live branch on PR head",
      head: "acme/api",
      pushUrl: "git@github.com:acme/api.git",
      owns: true,
      sessionBranch: "feature/other-spawn",
      live: "feature/test",
    },
    {
      name: "live branch on PR head without matching push url",
      head: "acme/api",
      pushUrl: null,
      owns: false,
      sessionBranch: "feature/other-spawn",
      live: "feature/test",
    },
    {
      name: "live branch on PR head, session not the designated owner",
      head: "acme/api",
      pushUrl: "git@github.com:acme/api.git",
      owns: false,
      sessionBranch: "feature/other-spawn",
      live: "feature/test",
      liveOwner: false,
    },
    {
      name: "live branch differs from PR head",
      head: "acme/api",
      pushUrl: "git@github.com:acme/api.git",
      owns: false,
      sessionBranch: "feature/other-spawn",
      live: "feature/elsewhere",
    },
    {
      name: "restricted worktree on PR head",
      head: "acme/api",
      pushUrl: "git@github.com:acme/api.git",
      owns: false,
      sessionBranch: "feature/other-spawn",
      live: "feature/test",
      restrictWrites: true,
    },
    {
      name: "restricted shared checkout on PR head",
      head: "acme/api",
      pushUrl: "git@github.com:acme/api.git",
      owns: false,
      sessionBranch: "feature/other-spawn",
      live: "feature/test",
      restrictWrites: true,
      worktree: false,
    },
    {
      name: "writable shared checkout on PR head",
      head: "acme/api",
      pushUrl: "git@github.com:acme/api.git",
      owns: false,
      sessionBranch: "feature/other-spawn",
      live: "feature/test",
      worktree: false,
    },
    { name: "viewer author", head: null, pushUrl: null, owns: false, author: "review-bot" },
  ])("scopes bound fix signals by independent PR head identity: $name", async (case_) => {
    const dataDir = await makeDataDir();
    readBranchPushUrlMock.mockResolvedValue(case_.pushUrl);
    readCurrentBranchMock.mockReset().mockResolvedValue(case_.live ?? "HEAD");
    ghMock.mockResolvedValueOnce(
      JSON.stringify({
        data: {
          viewer: { login: "review-bot" },
          rateLimit: { cost: 1, remaining: 4_900, resetAt: "2099-08-04T18:00:00.000Z" },
          r: {
            a0: fullPrNode(42, {
              headRefName: case_.branch ?? "feature/test",
              headRepository: case_.head ? { nameWithOwner: case_.head } : null,
              author: { login: case_.author ?? "someone-else" },
              reviewDecision: "CHANGES_REQUESTED",
              mergeable: "CONFLICTING",
              mergeStateStatus: "DIRTY",
              commits: {
                nodes: [
                  {
                    commit: {
                      statusCheckRollup: {
                        contexts: {
                          nodes: [{ name: "test", conclusion: "FAILURE", status: "COMPLETED" }],
                        },
                      },
                    },
                  },
                ],
              },
              comments: {
                nodes: [{ databaseId: 1, body: "Please inspect", author: { login: "reviewer" } }],
              },
            }),
          },
        },
      }),
    );

    const session: SessionRecord = {
      ...sourceSession("/tmp/api-1"),
      branch: case_.sessionBranch ?? "feature/test",
      ...(case_.restrictWrites !== undefined ? { restrictWrites: case_.restrictWrites } : {}),
      ...(case_.worktree !== undefined ? { worktree: case_.worktree } : {}),
    };
    const mayProve = (candidate: SessionRecord): "owner" | "ineligible" =>
      (case_.liveOwner ?? (candidate.worktree === true && candidate.restrictWrites !== true))
        ? "owner"
        : "ineligible";
    const result = await collectGitHubSignalsBatch(
      [session],
      dataDir,
      "api",
      "pr-watch",
      undefined,
      undefined,
      undefined,
      mayProve,
    );
    const collected = result.get("api-1");
    expect(collected?.status).toBe("ok");
    if (collected?.status !== "ok" || !collected.collected) throw new Error("missing result");
    for (const key of ["changes_requested", "ci_failed", "merge_conflict"]) {
      expect(collected.collected.snapshot.has(key), key).toBe(case_.owns);
    }
    expect(collected.collected.snapshot.has("comment:1")).toBe(true);
    if (mayProve(session) === "ineligible") {
      expect(readCurrentBranchMock).not.toHaveBeenCalled();
    }
    expect(ghMock.mock.calls[0]?.join(" ")).toContain("headRepository{nameWithOwner}");
  });

  it.each([
    ["equals", "feature/test", 0],
    ["differs from", "feature/other", 1],
  ])(
    "asks the live-branch owner predicate only when the spawn branch %s the PR head",
    async (_name, headRefName, calls) => {
      const dataDir = await makeDataDir();
      readBranchPushUrlMock.mockResolvedValue("git@github.com:acme/api.git");
      ghMock.mockResolvedValueOnce(
        JSON.stringify({
          data: {
            rateLimit: { cost: 1, remaining: 4_900, resetAt: "2099-08-04T18:00:00.000Z" },
            r: {
              a0: fullPrNode(42, {
                headRefName,
                headRepository: { nameWithOwner: "acme/api" },
              }),
            },
          },
        }),
      );
      const liveBranchOwner = vi.fn((): "owner" => "owner");
      await collectGitHubSignalsBatch(
        [sourceSession("/tmp/api-1")],
        dataDir,
        "api",
        "pr-watch",
        undefined,
        undefined,
        undefined,
        liveBranchOwner,
      );
      expect(liveBranchOwner).toHaveBeenCalledTimes(calls);
    },
  );

  it("checks two sessions bound to one PR against their own push destinations", async () => {
    const dataDir = await makeDataDir();
    readBranchPushUrlMock.mockImplementation((path: string) =>
      Promise.resolve(
        path === "/tmp/owned"
          ? "git@github.com:contributor/api.git"
          : "git@github.com:acme/api.git",
      ),
    );
    ghMock.mockResolvedValueOnce(
      JSON.stringify({
        data: {
          rateLimit: { cost: 1, remaining: 4_900, resetAt: "2099-08-04T18:00:00.000Z" },
          r: {
            a0: fullPrNode(42, {
              headRefName: "feature/test",
              headRepository: { nameWithOwner: "contributor/api" },
              reviewDecision: "CHANGES_REQUESTED",
              mergeable: "CONFLICTING",
              mergeStateStatus: "DIRTY",
              commits: {
                nodes: [
                  {
                    commit: {
                      statusCheckRollup: {
                        contexts: {
                          nodes: [{ name: "test", conclusion: "FAILURE", status: "COMPLETED" }],
                        },
                      },
                    },
                  },
                ],
              },
            }),
          },
        },
      }),
    );

    const sessions = [
      { ...boundSession("owned", 42), worktreePath: "/tmp/owned" },
      { ...boundSession("owned-copy", 42), worktreePath: "/tmp/owned" },
      { ...boundSession("foreign", 42), worktreePath: "/tmp/foreign" },
    ];
    const result = await collectGitHubSignalsBatch(sessions, dataDir, "api", "pr-watch");
    for (const [id, owns] of [
      ["owned", true],
      ["owned-copy", true],
      ["foreign", false],
    ] as const) {
      const entry = result.get(id);
      expect(entry?.status).toBe("ok");
      if (entry?.status !== "ok" || !entry.collected) throw new Error("missing result");
      for (const key of ["changes_requested", "ci_failed", "merge_conflict"]) {
        expect(entry.collected.snapshot.has(key), `${id}: ${key}`).toBe(owns);
      }
    }
    expect(readBranchPushUrlMock).toHaveBeenCalledTimes(2);
    expect(ghMock).toHaveBeenCalledTimes(1);
  });

  it("shares the persisted absent cache with branch attention lookups", async () => {
    const dataDir = await makeDataDir();
    ghMock.mockResolvedValueOnce(
      JSON.stringify({
        data: {
          rateLimit: { cost: 1, remaining: 4_900, resetAt: "2026-08-04T18:00:00.000Z" },
          r: { a0: { nodes: [] } },
        },
      }),
    );
    const sessions = [unboundSession("api-1"), unboundSession("api-2")];

    await collectGitHubSignalsBatch(sessions, dataDir, "api", "pr-watch");
    const second = await collectGitHubSignalsBatch(sessions, dataDir, "api", "pr-watch");

    expect(ghMock).toHaveBeenCalledTimes(1);
    expect([...second.values()]).toEqual([
      { status: "skipped", reason: "cached" },
      { status: "skipped", reason: "cached" },
    ]);
    expect(
      readPrLookupEntry(
        dataDir,
        { host: "github.com", owner: "acme", name: "api" },
        "feature/no-pr",
      )?.misses,
    ).toBe(1);
  });

  it("shares one in-flight branch lookup across attention and review polling", async () => {
    const dataDir = await makeDataDir();
    const slug = { host: "github.com", owner: "acme", name: "api" };
    ghMock.mockResolvedValueOnce(
      JSON.stringify({
        data: {
          rateLimit: { cost: 1, remaining: 4_900, resetAt: "2099-08-04T18:00:00.000Z" },
          r: { nameWithOwner: "acme/api", isFork: false, parent: null, a0: { nodes: [] } },
        },
      }),
    );
    const claim = claimPollPrLookup({
      dataDir,
      slug,
      branch: "feature/no-pr",
      capMs: 5 * 60_000,
    });
    if (claim.status !== "owner") throw new Error("attention did not own lookup");
    const attention = enqueuePrLookup({
      slug,
      branch: "feature/no-pr",
      worktreePath: "/tmp/api-attention",
    }).then((outcome) => {
      claim.settle(outcome);
      return outcome;
    });
    const review = collectGitHubSignalsBatch(
      [unboundSession("api-review")],
      dataDir,
      "api",
      "pr-watch",
    );

    await flushPrLookups();

    await expect(attention).resolves.toEqual({ status: "absent" });
    await expect(review).resolves.toEqual(
      new Map([["api-review", { status: "skipped", reason: "cached" }]]),
    );
    expect(ghMock).toHaveBeenCalledTimes(1);
    expect(readPrLookupEntry(dataDir, slug, "feature/no-pr")?.misses).toBe(1);
  });

  it.each([
    ["missing connection", null],
    [
      "partial nodes",
      {
        nodes: [
          {
            id: "PR_42",
            number: 42,
            title: "Partial",
            url: "https://github.com/acme/api/pull/42",
            reviewDecision: null,
            mergeable: "MERGEABLE",
            mergeStateStatus: "CLEAN",
            isDraft: false,
            state: "OPEN",
            commits: { nodes: [] },
            reviewThreads: { nodes: [] },
            reviews: { nodes: [] },
            comments: { nodes: [] },
          },
          null,
        ],
      },
    ],
  ])("rejects an unbound %s without writing a cache miss", async (_name, connection) => {
    const dataDir = await makeDataDir();
    ghMock.mockResolvedValueOnce(
      JSON.stringify({
        data: {
          rateLimit: { cost: 1, remaining: 4_900, resetAt: "2026-08-04T18:00:00.000Z" },
          r: { a0: connection },
        },
      }),
    );

    const result = await collectGitHubSignalsBatch(
      [unboundSession("api-1")],
      dataDir,
      "api",
      "pr-watch",
    );

    expect(result.get("api-1")?.status).toBe("error");
    expect(
      readPrLookupEntry(
        dataDir,
        { host: "github.com", owner: "acme", name: "api" },
        "feature/no-pr",
      ),
    ).toBeNull();
  });

  it("records a failed initial query envelope before rejecting its payload", async () => {
    const dataDir = await makeDataDir();
    const error = Object.assign(new Error("GraphQL query failed"), {
      stdout: JSON.stringify({
        data: {
          rateLimit: { cost: 4, remaining: 900, resetAt: "2099-08-04T18:00:00.000Z" },
          r: { a0: null },
        },
        errors: [{ message: "partial failure" }],
      }),
    });
    ghMock.mockRejectedValueOnce(error);
    const session = unboundSession("api-1");

    const first = await collectGitHubSignalsBatch([session], dataDir, "api", "pr-watch");
    const second = await collectGitHubSignalsBatch([session], dataDir, "api", "pr-watch");

    expect(first.get("api-1")?.status).toBe("error");
    expect(second.get("api-1")).toEqual({ status: "skipped", reason: "budget" });
    expect(ghMock).toHaveBeenCalledTimes(1);
  });

  it("rejects valid partial repo data with a global error before cursor traversal", async () => {
    const dataDir = await makeDataDir();
    const existing = new Map([["pull-request:PR_42", "stored-cursor"]]);
    writeGitHubReviewPagination(dataDir, "api", "pr-watch", existing);
    ghMock.mockResolvedValueOnce(
      JSON.stringify({
        data: {
          rateLimit: { cost: 1, remaining: 4_900, resetAt: "2099-08-04T18:00:00.000Z" },
          r: {
            a0: {
              id: "PR_42",
              number: 42,
              title: "Valid partial result",
              url: "https://github.com/acme/api/pull/42",
              reviewDecision: null,
              mergeable: "MERGEABLE",
              mergeStateStatus: "CLEAN",
              isDraft: false,
              state: "OPEN",
              commits: { nodes: [] },
              reviewThreads: {
                nodes: [],
                pageInfo: { hasPreviousPage: true, startCursor: "new-cursor" },
              },
              reviews: { nodes: [] },
              comments: { nodes: [] },
            },
          },
        },
        errors: [{ message: "rate limit metadata unavailable" }],
      }),
    );

    const result = await collectGitHubSignalsBatch(
      [sourceSession("/tmp/api-1")],
      dataDir,
      "api",
      "pr-watch",
    );

    expect(result.get("api-1")?.status).toBe("error");
    expect(ghMock).toHaveBeenCalledTimes(1);
    expect(readGitHubReviewPagination(dataDir, "api", "pr-watch")).toEqual(existing);
  });

  it("parks an unbound terminal PR in the shared cache", async () => {
    const dataDir = await makeDataDir();
    const terminal = {
      number: 41,
      title: "Merged work",
      url: "https://github.com/acme/api/pull/41",
      reviewDecision: null,
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      isDraft: false,
      state: "MERGED",
      commits: { nodes: [] },
      reviewThreads: { nodes: [] },
      reviews: { nodes: [] },
      comments: { nodes: [] },
    };
    ghMock.mockResolvedValueOnce(
      JSON.stringify({
        data: {
          rateLimit: { cost: 1, remaining: 4_900, resetAt: "2026-08-04T18:00:00.000Z" },
          r: { a0: { nodes: [terminal] } },
        },
      }),
    );
    const session = unboundSession("api-1");

    await collectGitHubSignalsBatch([session], dataDir, "api", "pr-watch");
    const second = await collectGitHubSignalsBatch([session], dataDir, "api", "pr-watch");

    expect(ghMock).toHaveBeenCalledTimes(1);
    expect(second.get("api-1")).toEqual({ status: "skipped", reason: "cached" });
    expect(
      readPrLookupEntry(
        dataDir,
        { host: "github.com", owner: "acme", name: "api" },
        "feature/no-pr",
      )?.terminal,
    ).toEqual({ number: 41, state: "MERGED" });
  });

  it("limits each repo cycle to 50 targets and rotates the remainder", async () => {
    const dataDir = await makeDataDir();
    const sessions = Array.from({ length: 51 }, (_unused, index) => ({
      ...sourceSession(`/tmp/api-${index}`),
      id: `api-${index}`,
      pr: {
        number: index + 1,
        repo: "acme/api",
        url: `https://github.com/acme/api/pull/${index + 1}`,
      },
    }));
    ghMock.mockImplementation((_cwd: string, ...args: string[]) => {
      const numbers = args
        .filter((arg) => /^n\d+=/.test(arg))
        .map((arg) => Number(arg.slice(arg.indexOf("=") + 1)));
      const aliases = Object.fromEntries(
        numbers.map((number, index) => [
          `a${index}`,
          {
            number,
            title: `PR ${number}`,
            url: `https://github.com/acme/api/pull/${number}`,
            reviewDecision: null,
            mergeable: "MERGEABLE",
            mergeStateStatus: "CLEAN",
            isDraft: false,
            state: "OPEN",
            commits: { nodes: [] },
            reviewThreads: { nodes: [] },
            reviews: { nodes: [] },
            comments: { nodes: [] },
          },
        ]),
      );
      return Promise.resolve(
        JSON.stringify({
          data: {
            rateLimit: { cost: 1, remaining: 4_900, resetAt: "2026-08-04T18:00:00.000Z" },
            r: aliases,
          },
        }),
      );
    });

    const first = await collectGitHubSignalsBatch(sessions, dataDir, "api", "pr-watch");
    const second = await collectGitHubSignalsBatch(sessions, dataDir, "api", "pr-watch");

    expect(ghMock).toHaveBeenCalledTimes(2);
    // 47 = floor(500,000 / the bound-PR node budget), the derived cap under
    // GITHUB_REVIEW_BATCH_MAX_TARGETS.
    expect(ghMock.mock.calls[0]?.join(" ").match(/n\d+=/g)).toHaveLength(47);
    expect(first.get("api-50")).toEqual({ status: "skipped", reason: "capacity" });
    expect(second.get("api-50")?.status).toBe("ok");
  });

  it("caps unbound aliases below GitHub's 500,000-node query limit", async () => {
    const dataDir = await makeDataDir();
    const sessions = Array.from({ length: 10 }, (_unused, index) => ({
      ...unboundSession(`api-${index}`),
      branch: `feature/${index}`,
      worktreePath: `/tmp/api-${index}`,
    }));
    ghMock.mockImplementation((_cwd: string, ...args: string[]) => {
      const branchVariables = args.filter((arg) => /^b\d+=/.test(arg));
      const aliases = Object.fromEntries(
        branchVariables.map((_branch, index) => [`a${index}`, { nodes: [] }]),
      );
      return Promise.resolve(
        JSON.stringify({
          data: {
            rateLimit: { cost: 1, remaining: 4_900, resetAt: "2026-08-04T18:00:00.000Z" },
            r: aliases,
          },
        }),
      );
    });

    const result = await collectGitHubSignalsBatch(sessions, dataDir, "api", "pr-watch");

    expect(ghMock).toHaveBeenCalledTimes(1);
    expect(ghMock.mock.calls[0]?.join(" ").match(/b\d+=/g)).toHaveLength(9);
    expect([...result.values()].filter((entry) => entry.status === "skipped")).toEqual([
      { status: "skipped", reason: "capacity" },
    ]);
  });

  it("requests the newest 100 signals and surfaces the newest item", async () => {
    const dataDir = await makeDataDir();
    const comments = Array.from({ length: 100 }, (_unused, index) => ({
      id: index + 2,
      body: `comment ${index + 2}`,
      author: { login: "reviewer" },
    }));
    ghMock.mockResolvedValueOnce(
      reviewBatchEnvelope(
        {
          number: 42,
          title: "Newest feedback",
          url: "https://github.com/acme/api/pull/42",
          reviewDecision: null,
          mergeable: "MERGEABLE",
          mergeStateStatus: "CLEAN",
          isDraft: false,
          state: "OPEN",
        },
        comments,
      ),
    );

    const result = await collectGitHubSignalsBatch(
      [sourceSession("/tmp/api-1")],
      dataDir,
      "api",
      "pr-watch",
    );

    const call = ghMock.mock.calls[0]?.join(" ") ?? "";
    expect(call).toContain("comments(last:100)");
    expect(call).toContain("reviewThreads(last:100)");
    const collected = result.get("api-1");
    expect(collected?.status).toBe("ok");
    if (collected?.status !== "ok" || !collected.collected) throw new Error("missing result");
    expect(collected.collected.snapshot.has("comment:101")).toBe(true);
    expect(collected.collected.snapshot.has("comment:1")).toBe(false);
  });

  it("paginates older checks, reviews, and PR comments in one bounded request", async () => {
    const dataDir = await makeDataDir();
    const checks = Array.from({ length: 100 }, (_unused, index) => ({
      name: `check-${index + 2}`,
      conclusion: "SUCCESS",
      status: "COMPLETED",
    }));
    const reviews = Array.from({ length: 100 }, (_unused, index) => ({
      databaseId: index + 2,
      state: "COMMENTED",
      body: `review ${index + 2}`,
      author: { login: "reviewer" },
    }));
    const comments = Array.from({ length: 100 }, (_unused, index) => ({
      databaseId: index + 2,
      body: `comment ${index + 2}`,
      author: { login: "reviewer" },
    }));
    ghMock
      .mockResolvedValueOnce(
        JSON.stringify({
          data: {
            rateLimit: { cost: 1, remaining: 4_800, resetAt: "2099-08-04T18:00:00.000Z" },
            r: {
              a0: {
                id: "PR_42",
                number: 42,
                title: "Older signals",
                url: "https://github.com/acme/api/pull/42",
                headRefName: "feature/test",
                headRepository: { nameWithOwner: "acme/api" },
                reviewDecision: null,
                mergeable: "MERGEABLE",
                mergeStateStatus: "CLEAN",
                isDraft: false,
                state: "OPEN",
                commits: {
                  nodes: [
                    {
                      commit: {
                        statusCheckRollup: {
                          contexts: {
                            nodes: checks,
                            pageInfo: { hasPreviousPage: true, startCursor: "check-2" },
                          },
                        },
                      },
                    },
                  ],
                },
                reviewThreads: { nodes: [] },
                reviews: {
                  nodes: reviews,
                  pageInfo: { hasPreviousPage: true, startCursor: "review-2" },
                },
                comments: {
                  nodes: comments,
                  pageInfo: { hasPreviousPage: true, startCursor: "comment-2" },
                },
              },
            },
          },
        }),
      )
      .mockResolvedValueOnce(
        JSON.stringify({
          data: {
            rateLimit: { cost: 1, remaining: 4_799, resetAt: "2099-08-04T18:00:00.000Z" },
            s0: {
              commits: {
                nodes: [
                  {
                    commit: {
                      statusCheckRollup: {
                        contexts: {
                          nodes: [
                            { name: "old-check", conclusion: "FAILURE", status: "COMPLETED" },
                          ],
                          pageInfo: { hasPreviousPage: false, startCursor: "check-1" },
                        },
                      },
                    },
                  },
                ],
              },
            },
            s1: {
              reviews: {
                nodes: [
                  {
                    databaseId: 1,
                    state: "COMMENTED",
                    body: "old review",
                    author: { login: "reviewer" },
                  },
                ],
                pageInfo: { hasPreviousPage: false, startCursor: "review-1" },
              },
            },
            s2: {
              comments: {
                nodes: [{ databaseId: 1, body: "old comment", author: { login: "reviewer" } }],
                pageInfo: { hasPreviousPage: false, startCursor: "comment-1" },
              },
            },
          },
        }),
      );

    const result = await collectGitHubSignalsBatch(
      [sourceSession("/tmp/api-1")],
      dataDir,
      "api",
      "pr-watch",
    );

    expect(ghMock).toHaveBeenCalledTimes(2);
    expect(ghMock.mock.calls[1]?.join(" ")).toContain("before0=check-2");
    expect(ghMock.mock.calls[1]?.join(" ")).toContain("before1=review-2");
    expect(ghMock.mock.calls[1]?.join(" ")).toContain("before2=comment-2");
    const collected = result.get("api-1");
    expect(collected?.status).toBe("ok");
    if (collected?.status !== "ok" || !collected.collected) throw new Error("missing result");
    expect(collected.collected.snapshot.get("ci_failed")?.text).toContain("old-check");
    expect(collected.collected.snapshot.has("review:1")).toBe(true);
    expect(collected.collected.snapshot.has("comment:1")).toBe(true);
    expect(readGitHubReviewPagination(dataDir, "api", "pr-watch")).toEqual(new Map());
  });

  it("bounds and resumes older review pagination across cycles", async () => {
    const dataDir = await makeDataDir();
    const initial = () =>
      JSON.stringify({
        data: {
          rateLimit: { cost: 1, remaining: 4_800, resetAt: "2099-08-04T18:00:00.000Z" },
          r: {
            a0: {
              id: "PR_42",
              number: 42,
              title: "Long reviews",
              url: "https://github.com/acme/api/pull/42",
              reviewDecision: null,
              mergeable: "MERGEABLE",
              mergeStateStatus: "CLEAN",
              isDraft: false,
              state: "OPEN",
              commits: { nodes: [] },
              reviewThreads: { nodes: [] },
              reviews: {
                nodes: [],
                pageInfo: { hasPreviousPage: true, startCursor: "cursor-0" },
              },
              comments: { nodes: [] },
            },
          },
        },
      });
    const page = (index: number, hasPreviousPage: boolean) =>
      JSON.stringify({
        data: {
          rateLimit: { cost: 1, remaining: 4_700 - index, resetAt: "2099-08-04T18:00:00.000Z" },
          s0: {
            reviews: {
              nodes: [
                {
                  databaseId: 1_000 + index,
                  state: "COMMENTED",
                  body: `review ${index}`,
                  author: { login: "reviewer" },
                },
              ],
              pageInfo: { hasPreviousPage, startCursor: `cursor-${index}` },
            },
          },
        },
      });
    ghMock.mockResolvedValueOnce(initial());
    for (let index = 1; index <= 10; index += 1) {
      ghMock.mockResolvedValueOnce(page(index, true));
    }

    await collectGitHubSignalsBatch([sourceSession("/tmp/api-1")], dataDir, "api", "pr-watch");

    expect(ghMock).toHaveBeenCalledTimes(11);
    expect([...readGitHubReviewPagination(dataDir, "api", "pr-watch").values()]).toContain(
      "cursor-10",
    );

    ghMock.mockResolvedValueOnce(initial()).mockResolvedValueOnce(page(11, false));
    const recovered = await collectGitHubSignalsBatch(
      [sourceSession("/tmp/api-1")],
      dataDir,
      "api",
      "pr-watch",
    );

    expect(ghMock.mock.calls[12]?.join(" ")).toContain("before0=cursor-10");
    const collected = recovered.get("api-1");
    if (collected?.status !== "ok" || !collected.collected) throw new Error("missing result");
    expect(collected.collected.snapshot.has("review:1011")).toBe(true);
    expect(readGitHubReviewPagination(dataDir, "api", "pr-watch")).toEqual(new Map());
  });

  it("commits review cursors and ignored feedback on the provider path", async () => {
    const dataDir = await makeDataDir();
    ghMock.mockResolvedValueOnce(
      JSON.stringify({ data: { r: { a0: reviewPaginationPrNode("PR_42", 42, true) } } }),
    );
    for (let index = 1; index <= 10; index += 1) {
      ghMock.mockResolvedValueOnce(reviewPaginationPage(index));
    }

    const collected = await githubReviewProvider.collectSignals(
      sourceSession("/tmp/api-1"),
      dataDir,
      "api",
      "pr-watch",
    );

    expect(collected).not.toBeNull();
    expect(readGitHubReviewPagination(dataDir, "api", "pr-watch").size).toBe(1);
    expect(readIgnoredGitHubFeedback(dataDir, "api", "pr-watch", "api-1", 42).size).toBe(1);
  });

  // Main wrote the cursors before any ignored key and caught an ignored write per session
  // (that session's result became an error); a failed cursor write failed the whole poll.
  // A file where the project directory belongs: the commit-time cursor write throws.
  const blockCursorDir = async (dataDir: string): Promise<void> => {
    const root = join(dataDir, "source-state", "github-review-pagination");
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "api"), "");
  };
  // A directory where one session's ignored file belongs, made after staging: only that
  // session's commit-time write throws.
  const blockIgnoredFile = async (dataDir: string, sessionId: string): Promise<void> => {
    await mkdir(
      join(
        dataDir,
        "source-state",
        "github-ignored-feedback",
        "api",
        "pr-watch",
        `${sessionId}.json`,
      ),
      { recursive: true },
    );
  };

  it.each([
    {
      name: "the ignored write of api-1, api-2 still lands",
      blockCursor: false,
      blockIgnored: "api-1",
      throws: false,
      statuses: { "api-1": "error", "api-2": "ok" },
      cursors: 1,
      ignored: { "api-1": 0, "api-2": 1 },
    },
    {
      name: "the ignored write of api-2, api-1 already landed",
      blockCursor: false,
      blockIgnored: "api-2",
      throws: false,
      statuses: { "api-1": "ok", "api-2": "error" },
      cursors: 1,
      ignored: { "api-1": 1, "api-2": 0 },
    },
    {
      name: "the cursor write",
      blockCursor: true,
      blockIgnored: null,
      throws: true,
      statuses: { "api-1": "ok", "api-2": "ok" },
      cursors: 0,
      ignored: { "api-1": 0, "api-2": 0 },
    },
  ])(
    "commit isolates a failed write alone: $name",
    async ({ blockCursor, blockIgnored, throws, statuses, cursors, ignored }) => {
      const dataDir = await makeDataDir();
      if (blockCursor) await blockCursorDir(dataDir);
      ghMock.mockResolvedValueOnce(
        JSON.stringify({
          data: {
            r: {
              a0: reviewPaginationPrNode("PR_42", 42, true, "api-1"),
              a1: reviewPaginationPrNode("PR_43", 43, false, "api-2"),
            },
          },
        }),
      );
      for (let index = 1; index <= 10; index += 1) {
        ghMock.mockResolvedValueOnce(reviewPaginationPage(index));
      }
      const second: SessionRecord = {
        ...sourceSession("/tmp/api-2"),
        id: "api-2",
        workspaceId: "api-2",
        tmuxSession: "api-2",
        pr: { number: 43, repo: "acme/api", url: "https://github.com/acme/api/pull/43" },
      };

      const { results, commit } = await stageGitHubSignalsBatch(
        [sourceSession("/tmp/api-1"), second],
        dataDir,
        "api",
        "pr-watch",
      );
      if (blockIgnored) await blockIgnoredFile(dataDir, blockIgnored);
      if (throws) expect(commit).toThrow();
      else expect(commit).not.toThrow();

      expect(Object.fromEntries([...results].map(([id, result]) => [id, result.status]))).toEqual(
        statuses,
      );
      expect(readGitHubReviewPagination(dataDir, "api", "pr-watch").size).toBe(cursors);
      // The blocked session's file is a directory: it cannot be read, nothing was written.
      expect({
        "api-1":
          blockIgnored === "api-1"
            ? 0
            : readIgnoredGitHubFeedback(dataDir, "api", "pr-watch", "api-1", 42).size,
        "api-2":
          blockIgnored === "api-2"
            ? 0
            : readIgnoredGitHubFeedback(dataDir, "api", "pr-watch", "api-2", 43).size,
      }).toEqual(ignored);
    },
  );

  it("surfaces every new same-thread comment returned between polls", async () => {
    const dataDir = await makeDataDir();
    ghMock.mockResolvedValueOnce(
      JSON.stringify({
        data: {
          rateLimit: { cost: 1, remaining: 4_800, resetAt: "2026-03-18T11:00:00.000Z" },
          r: {
            a0: {
              number: 42,
              title: "Thread feedback",
              url: "https://github.com/acme/api/pull/42",
              reviewDecision: null,
              mergeable: "MERGEABLE",
              mergeStateStatus: "CLEAN",
              isDraft: false,
              state: "OPEN",
              commits: { nodes: [] },
              reviewThreads: {
                nodes: [
                  {
                    id: "PRRT_1",
                    isResolved: false,
                    comments: {
                      nodes: [101, 102, 103].map((databaseId) => ({
                        databaseId,
                        body: `feedback ${databaseId}`,
                        path: "src/api.ts",
                        line: databaseId,
                        author: { login: "reviewer" },
                      })),
                    },
                  },
                ],
              },
              reviews: { nodes: [] },
              comments: { nodes: [] },
            },
          },
        },
      }),
    );

    const result = await collectGitHubSignalsBatch(
      [sourceSession("/tmp/api-1")],
      dataDir,
      "api",
      "pr-watch",
    );

    expect(ghMock.mock.calls[0]?.join(" ")).toContain("comments(last:100)");
    const collected = result.get("api-1");
    expect(collected?.status).toBe("ok");
    if (collected?.status !== "ok" || !collected.collected) throw new Error("missing result");
    expect([...collected.collected.snapshot.keys()]).toEqual(
      expect.arrayContaining(["review-comment:101", "review-comment:102", "review-comment:103"]),
    );
    for (const key of ["review-comment:101", "review-comment:102", "review-comment:103"]) {
      expect(collected.collected.snapshot.get(key)).toEqual(
        expect.objectContaining({
          providerThreadTarget: { kind: "github-review-thread", threadId: "PRRT_1" },
        }),
      );
    }
  });

  it("paginates past 100 same-thread comments to the prior high-water mark", async () => {
    const dataDir = await makeDataDir();
    recordCommentSeen(dataDir, "api", "pr-watch", ["review-comment:1"]);
    const comment = (databaseId: number) => ({
      databaseId,
      body: `feedback ${databaseId}`,
      path: "src/api.ts",
      line: databaseId,
      author: { login: "reviewer" },
    });
    ghMock
      .mockResolvedValueOnce(
        JSON.stringify({
          data: {
            rateLimit: { cost: 3, remaining: 4_800, resetAt: "2026-08-04T18:00:00.000Z" },
            r: {
              a0: {
                id: "PR_42",
                number: 42,
                title: "Burst feedback",
                url: "https://github.com/acme/api/pull/42",
                reviewDecision: null,
                mergeable: "MERGEABLE",
                mergeStateStatus: "CLEAN",
                isDraft: false,
                state: "OPEN",
                commits: { nodes: [] },
                reviewThreads: {
                  nodes: [
                    {
                      id: "THREAD_1",
                      comments: {
                        nodes: Array.from({ length: 100 }, (_unused, index) => comment(index + 3)),
                        pageInfo: { hasPreviousPage: true, startCursor: "cursor-3" },
                      },
                    },
                  ],
                },
                reviews: { nodes: [] },
                comments: { nodes: [] },
              },
            },
          },
        }),
      )
      .mockResolvedValueOnce(
        JSON.stringify({
          data: {
            rateLimit: { cost: 1, remaining: 4_799, resetAt: "2026-08-04T18:00:00.000Z" },
            t0: {
              comments: {
                nodes: [comment(1), comment(2)],
                pageInfo: { hasPreviousPage: false, startCursor: "cursor-1" },
              },
            },
          },
        }),
      );

    const result = await collectGitHubSignalsBatch(
      [sourceSession("/tmp/api-1")],
      dataDir,
      "api",
      "pr-watch",
    );

    expect(ghMock).toHaveBeenCalledTimes(2);
    expect(ghMock.mock.calls[1]?.join(" ")).toContain("before0=cursor-3");
    const collected = result.get("api-1");
    expect(collected?.status).toBe("ok");
    if (collected?.status !== "ok" || !collected.collected) throw new Error("missing result");
    expect(collected.collected.snapshot.has("review-comment:2")).toBe(true);
    expect(collected.collected.snapshot.has("review-comment:102")).toBe(true);
    expect(collected.collected.snapshot.has("review-comment:1")).toBe(false);
  });

  it("records a failed pagination envelope before rejecting its payload", async () => {
    const dataDir = await makeDataDir();
    ghMock
      .mockResolvedValueOnce(
        JSON.stringify({
          data: {
            rateLimit: { cost: 1, remaining: 4_800, resetAt: "2099-08-04T18:00:00.000Z" },
            r: {
              a0: {
                id: "PR_42",
                number: 42,
                title: "Failed pagination",
                url: "https://github.com/acme/api/pull/42",
                reviewDecision: null,
                mergeable: "MERGEABLE",
                mergeStateStatus: "CLEAN",
                isDraft: false,
                state: "OPEN",
                commits: { nodes: [] },
                reviewThreads: {
                  nodes: [
                    {
                      id: "THREAD_1",
                      comments: {
                        nodes: [],
                        pageInfo: { hasPreviousPage: true, startCursor: "cursor-100" },
                      },
                    },
                  ],
                },
                reviews: { nodes: [] },
                comments: { nodes: [] },
              },
            },
          },
        }),
      )
      .mockRejectedValueOnce(
        Object.assign(new Error("GraphQL page failed"), {
          stdout: JSON.stringify({
            data: {
              rateLimit: { cost: 6, remaining: 900, resetAt: "2099-08-04T18:00:00.000Z" },
              t0: null,
            },
            errors: [{ message: "page failure" }],
          }),
        }),
      );
    const session = sourceSession("/tmp/api-1");

    const first = await collectGitHubSignalsBatch([session], dataDir, "api", "pr-watch");
    const second = await collectGitHubSignalsBatch([session], dataDir, "api", "pr-watch");

    expect(first.get("api-1")?.status).toBe("error");
    expect(second.get("api-1")).toEqual({ status: "skipped", reason: "budget" });
    expect(ghMock).toHaveBeenCalledTimes(2);
  });

  it("keeps pagination cursors unchanged when GitHub returns partial data with errors", async () => {
    const dataDir = await makeDataDir();
    const existing = new Map([["pull-request:PR_42", "stored-cursor"]]);
    writeGitHubReviewPagination(dataDir, "api", "pr-watch", existing);
    ghMock
      .mockResolvedValueOnce(
        JSON.stringify({
          data: {
            rateLimit: { cost: 1, remaining: 4_800, resetAt: "2099-08-04T18:00:00.000Z" },
            r: {
              a0: {
                id: "PR_42",
                number: 42,
                title: "Partial pagination",
                url: "https://github.com/acme/api/pull/42",
                reviewDecision: null,
                mergeable: "MERGEABLE",
                mergeStateStatus: "CLEAN",
                isDraft: false,
                state: "OPEN",
                commits: { nodes: [] },
                reviewThreads: {
                  nodes: [],
                  pageInfo: { hasPreviousPage: true, startCursor: "newest-cursor" },
                },
                reviews: { nodes: [] },
                comments: { nodes: [] },
              },
            },
          },
        }),
      )
      .mockResolvedValueOnce(
        JSON.stringify({
          data: {
            rateLimit: { cost: 1, remaining: 4_799, resetAt: "2099-08-04T18:00:00.000Z" },
            p0: {
              reviewThreads: {
                nodes: [],
                pageInfo: { hasPreviousPage: false, startCursor: "oldest-cursor" },
              },
            },
          },
          errors: [{ path: ["p0", "reviewThreads"], message: "partial thread page" }],
        }),
      );

    const result = await collectGitHubSignalsBatch(
      [sourceSession("/tmp/api-1")],
      dataDir,
      "api",
      "pr-watch",
    );

    expect(result.get("api-1")?.status).toBe("error");
    expect(readGitHubReviewPagination(dataDir, "api", "pr-watch")).toEqual(existing);
  });

  it("commits parent and child cursors atomically after a nested failure", async () => {
    const dataDir = await makeDataDir();
    const newestThreads = Array.from({ length: 100 }, (_unused, index) => ({
      id: `THREAD_${index + 2}`,
      comments: { nodes: [], pageInfo: { hasPreviousPage: false, startCursor: null } },
    }));
    const initial = () =>
      JSON.stringify({
        data: {
          rateLimit: { cost: 1, remaining: 4_800, resetAt: "2099-08-04T18:00:00.000Z" },
          r: {
            a0: {
              id: "PR_42",
              number: 42,
              title: "Atomic pagination",
              url: "https://github.com/acme/api/pull/42",
              reviewDecision: null,
              mergeable: "MERGEABLE",
              mergeStateStatus: "CLEAN",
              isDraft: false,
              state: "OPEN",
              commits: { nodes: [] },
              reviewThreads: {
                nodes: newestThreads,
                pageInfo: { hasPreviousPage: true, startCursor: "thread-2" },
              },
              reviews: { nodes: [] },
              comments: { nodes: [] },
            },
          },
        },
      });
    const parent = () =>
      JSON.stringify({
        data: {
          rateLimit: { cost: 1, remaining: 4_799, resetAt: "2099-08-04T18:00:00.000Z" },
          p0: {
            reviewThreads: {
              nodes: [
                {
                  id: "THREAD_1",
                  comments: {
                    nodes: [],
                    pageInfo: { hasPreviousPage: true, startCursor: "comment-2" },
                  },
                },
              ],
              pageInfo: { hasPreviousPage: false, startCursor: "thread-1" },
            },
          },
        },
      });
    const child = JSON.stringify({
      data: {
        rateLimit: { cost: 1, remaining: 4_798, resetAt: "2099-08-04T18:00:00.000Z" },
        t0: {
          comments: {
            nodes: [{ databaseId: 1, body: "old feedback", author: { login: "reviewer" } }],
            pageInfo: { hasPreviousPage: false, startCursor: "comment-1" },
          },
        },
      },
    });
    ghMock
      .mockResolvedValueOnce(initial())
      .mockResolvedValueOnce(parent())
      .mockRejectedValueOnce(new Error("nested pagination failed"));

    const first = await collectGitHubSignalsBatch(
      [sourceSession("/tmp/api-1")],
      dataDir,
      "api",
      "pr-watch",
    );
    expect(first.get("api-1")?.status).toBe("error");
    expect(readGitHubReviewPagination(dataDir, "api", "pr-watch")).toEqual(new Map());

    ghMock
      .mockResolvedValueOnce(initial())
      .mockResolvedValueOnce(parent())
      .mockResolvedValueOnce(child);
    const recovered = await collectGitHubSignalsBatch(
      [sourceSession("/tmp/api-1")],
      dataDir,
      "api",
      "pr-watch",
    );

    expect(recovered.get("api-1")?.status).toBe("ok");
    const collected = recovered.get("api-1");
    if (collected?.status !== "ok" || !collected.collected) throw new Error("missing result");
    expect(collected.collected.snapshot.has("review-comment:1")).toBe(true);
  });

  it("persists and resumes a comment cursor after the cycle budget", async () => {
    const dataDir = await makeDataDir();
    const initial = () =>
      JSON.stringify({
        data: {
          rateLimit: { cost: 1, remaining: 4_800, resetAt: "2026-08-04T18:00:00.000Z" },
          r: {
            a0: {
              id: "PR_42",
              number: 42,
              title: "Long thread",
              url: "https://github.com/acme/api/pull/42",
              reviewDecision: null,
              mergeable: "MERGEABLE",
              mergeStateStatus: "CLEAN",
              isDraft: false,
              state: "OPEN",
              commits: { nodes: [] },
              reviewThreads: {
                nodes: [
                  {
                    id: "THREAD_LONG",
                    comments: {
                      nodes: [],
                      pageInfo: { hasPreviousPage: true, startCursor: "cursor-0" },
                    },
                  },
                ],
              },
              reviews: { nodes: [] },
              comments: { nodes: [] },
            },
          },
        },
      });
    const page = (index: number, hasPreviousPage: boolean) =>
      JSON.stringify({
        data: {
          rateLimit: { cost: 1, remaining: 4_799, resetAt: "2026-08-04T18:00:00.000Z" },
          t0: {
            comments: {
              nodes: [
                {
                  databaseId: 1_000 + index,
                  body: `page ${index}`,
                  author: { login: "reviewer" },
                },
              ],
              pageInfo: { hasPreviousPage, startCursor: `cursor-${index}` },
            },
          },
        },
      });
    ghMock.mockResolvedValueOnce(initial());
    for (let index = 1; index <= 10; index += 1) {
      ghMock.mockResolvedValueOnce(page(index, true));
    }

    await collectGitHubSignalsBatch([sourceSession("/tmp/api-1")], dataDir, "api", "pr-watch");

    ghMock.mockResolvedValueOnce(initial()).mockResolvedValueOnce(page(11, false));
    const resumed = await collectGitHubSignalsBatch(
      [sourceSession("/tmp/api-1")],
      dataDir,
      "api",
      "pr-watch",
    );

    expect(ghMock.mock.calls[12]?.join(" ")).toContain("before0=cursor-10");
    const collected = resumed.get("api-1");
    expect(collected?.status).toBe("ok");
    if (collected?.status !== "ok" || !collected.collected) throw new Error("missing result");
    expect(collected.collected.snapshot.has("review-comment:1011")).toBe(true);
  });

  it("migrates and resumes a legacy thread-only comment cursor", async () => {
    const dataDir = await makeDataDir();
    writeGitHubReviewPagination(
      dataDir,
      "api",
      "pr-watch",
      new Map([["THREAD_LEGACY", "cursor-10"]]),
    );
    ghMock
      .mockResolvedValueOnce(
        JSON.stringify({
          data: {
            rateLimit: { cost: 1, remaining: 4_800, resetAt: "2026-08-04T18:00:00.000Z" },
            r: {
              a0: {
                id: "PR_42",
                number: 42,
                title: "Legacy cursor",
                url: "https://github.com/acme/api/pull/42",
                reviewDecision: null,
                mergeable: "MERGEABLE",
                mergeStateStatus: "CLEAN",
                isDraft: false,
                state: "OPEN",
                commits: { nodes: [] },
                reviewThreads: {
                  nodes: [
                    {
                      id: "THREAD_LEGACY",
                      comments: {
                        nodes: [],
                        pageInfo: { hasPreviousPage: true, startCursor: "cursor-0" },
                      },
                    },
                  ],
                },
                reviews: { nodes: [] },
                comments: { nodes: [] },
              },
            },
          },
        }),
      )
      .mockResolvedValueOnce(
        JSON.stringify({
          data: {
            rateLimit: { cost: 1, remaining: 4_799, resetAt: "2026-08-04T18:00:00.000Z" },
            t0: {
              comments: {
                nodes: [{ databaseId: 1, body: "old feedback", author: { login: "reviewer" } }],
                pageInfo: { hasPreviousPage: false, startCursor: "cursor-1" },
              },
            },
          },
        }),
      );

    const result = await collectGitHubSignalsBatch(
      [sourceSession("/tmp/api-1")],
      dataDir,
      "api",
      "pr-watch",
    );

    expect(ghMock.mock.calls[1]?.join(" ")).toContain("before0=cursor-10");
    expect(result.get("api-1")?.status).toBe("ok");
    expect(readGitHubReviewPagination(dataDir, "api", "pr-watch")).toEqual(new Map());
  });

  it("resumes comments on a thread outside the newest 100 after the cycle budget", async () => {
    const dataDir = await makeDataDir();
    const newestThreads = Array.from({ length: 100 }, (_unused, index) => ({
      id: `THREAD_${index + 2}`,
      comments: {
        nodes: [],
        pageInfo: { hasPreviousPage: false, startCursor: `comment-${index + 2}` },
      },
    }));
    const comments = (start: number) =>
      Array.from({ length: 100 }, (_unused, index) => ({
        databaseId: start + index,
        body: `feedback ${start + index}`,
        author: { login: "reviewer" },
      }));
    let commentPage = 0;
    ghMock.mockImplementation((_cwd: string, ...args: string[]) => {
      const call = args.join(" ");
      if (call.includes("r:repository")) {
        return Promise.resolve(
          JSON.stringify({
            data: {
              rateLimit: { cost: 1, remaining: 4_800, resetAt: "2026-08-04T18:00:00.000Z" },
              r: {
                a0: {
                  id: "PR_42",
                  number: 42,
                  title: "Many threads and comments",
                  url: "https://github.com/acme/api/pull/42",
                  reviewDecision: null,
                  mergeable: "MERGEABLE",
                  mergeStateStatus: "CLEAN",
                  isDraft: false,
                  state: "OPEN",
                  commits: { nodes: [] },
                  reviewThreads: {
                    nodes: newestThreads,
                    pageInfo: { hasPreviousPage: true, startCursor: "thread-2" },
                  },
                  reviews: { nodes: [] },
                  comments: { nodes: [] },
                },
              },
            },
          }),
        );
      }
      if (call.includes("... on PullRequest{reviewThreads")) {
        return Promise.resolve(
          JSON.stringify({
            data: {
              rateLimit: { cost: 1, remaining: 4_799, resetAt: "2026-08-04T18:00:00.000Z" },
              p0: {
                reviewThreads: {
                  nodes: [
                    {
                      id: "THREAD_1",
                      comments: {
                        nodes: comments(1_101),
                        pageInfo: { hasPreviousPage: true, startCursor: "comment-1101" },
                      },
                    },
                  ],
                  pageInfo: { hasPreviousPage: false, startCursor: "thread-1" },
                },
              },
            },
          }),
        );
      }
      commentPage += 1;
      const start = 1_101 - commentPage * 100;
      return Promise.resolve(
        JSON.stringify({
          data: {
            rateLimit: { cost: 1, remaining: 4_798, resetAt: "2026-08-04T18:00:00.000Z" },
            t0: {
              isResolved: true,
              comments: {
                nodes: comments(start),
                pageInfo: {
                  hasPreviousPage: commentPage < 11,
                  startCursor: `comment-${start}`,
                },
              },
            },
          },
        }),
      );
    });

    await collectGitHubSignalsBatch([sourceSession("/tmp/api-1")], dataDir, "api", "pr-watch");
    const secondCycleCall = ghMock.mock.calls.length;
    const resumed = await collectGitHubSignalsBatch(
      [sourceSession("/tmp/api-1")],
      dataDir,
      "api",
      "pr-watch",
    );
    const secondCycleCalls = ghMock.mock.calls.slice(secondCycleCall).map((call) => call.join(" "));

    expect(secondCycleCalls.some((call) => call.includes("id0=THREAD_1"))).toBe(true);
    expect(secondCycleCalls.some((call) => call.includes("... on PullRequest{reviewThreads"))).toBe(
      false,
    );
    expect(secondCycleCalls.some((call) => call.includes("before0=comment-101"))).toBe(true);
    const collected = resumed.get("api-1");
    expect(collected?.status).toBe("ok");
    if (collected?.status !== "ok" || !collected.collected) throw new Error("missing result");
    // The resumed thread is rebuilt from a cursor; its resolution comes from the comment page.
    expect(collected.collected.snapshot.get("review-comment:1")?.resolvedThread).toBe("root");
    expect(collected.collected.snapshot.get("review-comment:2")?.resolvedThread).toBe("reply");
  });

  it("paginates to an active review thread outside the newest 100 threads", async () => {
    const dataDir = await makeDataDir();
    const threads = Array.from({ length: 100 }, (_unused, index) => ({
      id: `THREAD_${index + 2}`,
      comments: {
        nodes: [],
        pageInfo: { hasPreviousPage: false, startCursor: `comment-${index + 2}` },
      },
    }));
    ghMock
      .mockResolvedValueOnce(
        JSON.stringify({
          data: {
            rateLimit: { cost: 3, remaining: 4_800, resetAt: "2026-08-04T18:00:00.000Z" },
            r: {
              a0: {
                id: "PR_42",
                number: 42,
                title: "Many threads",
                url: "https://github.com/acme/api/pull/42",
                reviewDecision: null,
                mergeable: "MERGEABLE",
                mergeStateStatus: "CLEAN",
                isDraft: false,
                state: "OPEN",
                commits: { nodes: [] },
                reviewThreads: {
                  nodes: threads,
                  pageInfo: { hasPreviousPage: true, startCursor: "thread-2" },
                },
                reviews: { nodes: [] },
                comments: { nodes: [] },
              },
            },
          },
        }),
      )
      .mockResolvedValueOnce(
        JSON.stringify({
          data: {
            rateLimit: { cost: 2, remaining: 4_798, resetAt: "2026-08-04T18:00:00.000Z" },
            p0: {
              reviewThreads: {
                nodes: [
                  {
                    id: "THREAD_1",
                    comments: {
                      nodes: [
                        {
                          databaseId: 999,
                          body: "active oldest thread",
                          author: { login: "reviewer" },
                        },
                      ],
                      pageInfo: { hasPreviousPage: false, startCursor: "comment-999" },
                    },
                  },
                ],
                pageInfo: { hasPreviousPage: false, startCursor: "thread-1" },
              },
            },
          },
        }),
      );

    const result = await collectGitHubSignalsBatch(
      [sourceSession("/tmp/api-1")],
      dataDir,
      "api",
      "pr-watch",
    );

    expect(ghMock.mock.calls[0]?.join(" ")).toContain("reviewThreads(last:100)");
    expect(ghMock.mock.calls[1]?.join(" ")).toContain("before0=thread-2");
    const collected = result.get("api-1");
    expect(collected?.status).toBe("ok");
    if (collected?.status !== "ok" || !collected.collected) throw new Error("missing result");
    expect(collected.collected.snapshot.has("review-comment:999")).toBe(true);
  });

  it("resolves co-batched members when one alias returns NOT_FOUND", async () => {
    const dataDir = await makeDataDir();
    ghMock.mockResolvedValueOnce(
      JSON.stringify({
        data: {
          rateLimit: { cost: 1, remaining: 4_900, resetAt: "2026-08-04T18:00:00.000Z" },
          r: { a0: fullPrNode(10), a1: null, a2: fullPrNode(12) },
        },
        errors: [
          {
            type: "NOT_FOUND",
            path: ["r", "a1"],
            message: "Could not resolve to a PullRequest with the number of 999999.",
          },
        ],
      }),
    );
    const sessions = [boundSession("s0", 10), boundSession("s1", 999999), boundSession("s2", 12)];

    const result = await collectGitHubSignalsBatch(sessions, dataDir, "api", "pr-watch");

    expect(ghMock).toHaveBeenCalledTimes(1);
    const s0 = result.get("s0");
    const s1 = result.get("s1");
    const s2 = result.get("s2");
    expect(s0?.status).toBe("ok");
    if (s0?.status !== "ok") throw new Error("s0 not ok");
    expect(s0.collected).not.toBeNull();
    expect(s2?.status).toBe("ok");
    expect(s1?.status).toBe("error");
    if (s1?.status !== "error") throw new Error("s1 not error");
    expect((s1.error as Error).message).toContain("999999");
  });

  it("never batches two repositories into one graphql call", async () => {
    const dataDir = await makeDataDir();
    ghMock.mockImplementation((_cwd: string, ...args: string[]) => {
      const owner = args.find((a) => a.startsWith("owner="))?.slice("owner=".length) ?? "";
      const name = args.find((a) => a.startsWith("name="))?.slice("name=".length) ?? "";
      const numberArg = args.find((a) => /^n\d+=/.test(a));
      const number = numberArg ? Number(numberArg.slice(numberArg.indexOf("=") + 1)) : 1;
      return Promise.resolve(
        JSON.stringify({
          data: {
            rateLimit: { cost: 1, remaining: 4_900, resetAt: "2026-08-04T18:00:00.000Z" },
            r: {
              a0: fullPrNode(number, { url: `https://github.com/${owner}/${name}/pull/${number}` }),
            },
          },
        }),
      );
    });
    const sessions = [boundSession("s0", 1, "acme/api"), boundSession("s1", 2, "other/repo")];

    const result = await collectGitHubSignalsBatch(sessions, dataDir, "api", "pr-watch");

    expect(ghMock).toHaveBeenCalledTimes(2);
    const argvs = ghMock.mock.calls.map((call) => call.slice(1) as string[]);
    expect(argvs.some((argv) => argv.includes("owner=acme") && argv.includes("name=api"))).toBe(
      true,
    );
    expect(argvs.some((argv) => argv.includes("owner=other") && argv.includes("name=repo"))).toBe(
      true,
    );
    for (const argv of argvs) {
      expect(argv.includes("name=api") && argv.includes("name=repo")).toBe(false);
    }
    expect(result.get("s0")?.status).toBe("ok");
    expect(result.get("s1")?.status).toBe("ok");
  });

  it("sends a batch at exactly the configured cap", async () => {
    const dataDir = await makeDataDir();
    const sessions = Array.from({ length: 4 }, (_unused, index) =>
      boundSession(`s${index}`, index + 1),
    );
    ghMock.mockImplementation((_cwd: string, ...args: string[]) => {
      const numbers = args
        .filter((arg) => /^n\d+=/.test(arg))
        .map((arg) => Number(arg.slice(arg.indexOf("=") + 1)));
      const aliases = Object.fromEntries(
        numbers.map((number, index) => [`a${index}`, fullPrNode(number)]),
      );
      return Promise.resolve(
        JSON.stringify({
          data: {
            rateLimit: { cost: 1, remaining: 4_900, resetAt: "2026-08-04T18:00:00.000Z" },
            r: aliases,
          },
        }),
      );
    });

    const result = await collectGitHubSignalsBatch(sessions, dataDir, "api", "pr-watch", 4);

    expect(ghMock).toHaveBeenCalledTimes(1);
    const argv = ghMock.mock.calls[0]?.slice(1) as string[];
    expect(argv.filter((a) => /^n\d+=/.test(a))).toHaveLength(4);
    expect(argv.some((a) => a.startsWith("n4="))).toBe(false);
    for (const session of sessions) {
      expect(result.get(session.id)?.status).toBe("ok");
    }
  });

  it("never exceeds the configured cap in one call", async () => {
    const dataDir = await makeDataDir();
    const sessions = Array.from({ length: 6 }, (_unused, index) =>
      boundSession(`s${index}`, index + 1),
    );
    ghMock.mockImplementation((_cwd: string, ...args: string[]) => {
      const numbers = args
        .filter((arg) => /^n\d+=/.test(arg))
        .map((arg) => Number(arg.slice(arg.indexOf("=") + 1)));
      const aliases = Object.fromEntries(
        numbers.map((number, index) => [`a${index}`, fullPrNode(number)]),
      );
      return Promise.resolve(
        JSON.stringify({
          data: {
            rateLimit: { cost: 1, remaining: 4_900, resetAt: "2026-08-04T18:00:00.000Z" },
            r: aliases,
          },
        }),
      );
    });

    const result = await collectGitHubSignalsBatch(sessions, dataDir, "api", "pr-watch", 2);

    expect(ghMock).toHaveBeenCalledTimes(1);
    const argv = ghMock.mock.calls[0]?.slice(1) as string[];
    expect(argv.filter((a) => /^n\d+=/.test(a))).toHaveLength(2);
    const skipped = sessions.filter((session) => result.get(session.id)?.status === "skipped");
    expect(skipped).toHaveLength(4);
    for (const session of skipped) {
      expect(result.get(session.id)).toEqual({ status: "skipped", reason: "capacity" });
    }
  });

  it("keeps the gh argv out of a transport failure", async () => {
    const dataDir = await makeDataDir();
    const rawError = Object.assign(
      new Error(
        "Command failed: gh api --hostname github.com graphql -f query=query($owner:String!...) -F n0=1",
      ),
      {
        stderr:
          "gh: HTTP 503\nupstream connect error or disconnect/reset before headers. reset reason: connection termination",
        stdout: "",
      },
    );
    ghMock.mockRejectedValueOnce(rawError);
    const sessions = [boundSession("s0", 1), boundSession("s1", 2), boundSession("s2", 3)];

    const result = await collectGitHubSignalsBatch(sessions, dataDir, "api", "pr-watch");

    for (const session of sessions) {
      const entry = result.get(session.id);
      expect(entry?.status).toBe("error");
      if (entry?.status !== "error") throw new Error("missing error");
      expect(entry.error).toBeInstanceOf(GitHubReviewBatchError);
      const text = extractGithubErrorText(entry.error);
      expect(text).toContain("github.com/acme/api");
      expect(text).toContain("3 sessions");
      expect(text).toContain("HTTP 503");
      expect(text).not.toContain("query=");
      expect(text).not.toContain("-F n0=");
      expect(text).not.toContain("query(");
    }
  });

  it("classifies a timeout distinctly", async () => {
    const dataDir = await makeDataDir();
    const rawError = Object.assign(
      new Error(
        "Command failed: gh api --hostname github.com graphql -f query=query($owner:String!...) -F n0=1",
      ),
      { killed: true, signal: "SIGTERM" },
    );
    ghMock.mockRejectedValueOnce(rawError);
    const sessions = [boundSession("s0", 1), boundSession("s1", 2), boundSession("s2", 3)];

    const result = await collectGitHubSignalsBatch(sessions, dataDir, "api", "pr-watch");

    for (const session of sessions) {
      const entry = result.get(session.id);
      if (entry?.status !== "error") throw new Error("missing error");
      const text = extractGithubErrorText(entry.error);
      expect(text).toContain("timeout");
      expect(text).toContain("SIGTERM");
      expect(text).not.toContain("query=");
      expect(text).not.toContain("Command failed");
    }
  });

  it("settles every member as an error on a pathless envelope error", async () => {
    const dataDir = await makeDataDir();
    ghMock.mockResolvedValueOnce(
      JSON.stringify({
        data: {
          rateLimit: { cost: 1, remaining: 4_900, resetAt: "2026-08-04T18:00:00.000Z" },
          r: { a0: fullPrNode(42) },
        },
        errors: [{ message: "Something went wrong while executing your query." }],
      }),
    );
    const session = boundSession("s0", 42);

    const result = await collectGitHubSignalsBatch([session], dataDir, "api", "pr-watch");

    expect(result.size).toBeGreaterThan(0);
    for (const entry of result.values()) {
      expect(entry.status).toBe("error");
      expect(entry).not.toEqual({ status: "ok", collected: null });
    }
  });

  it("clamps a configured cap above the node budget", async () => {
    const dataDir = await makeDataDir();
    ghMock.mockImplementation((_cwd: string, ...args: string[]) => {
      const numbers = args
        .filter((arg) => /^n\d+=/.test(arg))
        .map((arg) => Number(arg.slice(arg.indexOf("=") + 1)));
      const aliases = Object.fromEntries(
        numbers.map((number, index) => [`a${index}`, fullPrNode(number)]),
      );
      return Promise.resolve(
        JSON.stringify({
          data: {
            rateLimit: { cost: 1, remaining: 4_900, resetAt: "2026-08-04T18:00:00.000Z" },
            r: aliases,
          },
        }),
      );
    });
    const smallSessions = Array.from({ length: 3 }, (_unused, index) =>
      boundSession(`s${index}`, index + 1),
    );

    const smallResult = await collectGitHubSignalsBatch(
      smallSessions,
      dataDir,
      "api",
      "pr-watch",
      500,
    );

    expect(ghMock).toHaveBeenCalledTimes(1);
    const smallArgv = ghMock.mock.calls[0]?.slice(1) as string[];
    expect(smallArgv.filter((a) => /^n\d+=/.test(a))).toHaveLength(3);
    for (const session of smallSessions) {
      expect(smallResult.get(session.id)?.status).toBe("ok");
    }

    ghMock.mockClear();
    _resetGitHubReviewBatchForTests();
    const largeSessions = Array.from({ length: 60 }, (_unused, index) =>
      boundSession(`t${index}`, index + 1),
    );

    await collectGitHubSignalsBatch(largeSessions, dataDir, "api", "pr-watch", 500);

    expect(ghMock).toHaveBeenCalledTimes(1);
    const largeArgv = ghMock.mock.calls[0]?.slice(1) as string[];
    expect(largeArgv.filter((a) => /^n\d+=/.test(a))).toHaveLength(47);
  });

  it("errors only the paginating member when its thread page fails", async () => {
    const dataDir = await makeDataDir();
    const node0 = fullPrNode(1, {
      reviewThreads: { nodes: [], pageInfo: { hasPreviousPage: true, startCursor: "c1" } },
    });
    const node1 = fullPrNode(2);
    ghMock
      .mockResolvedValueOnce(
        JSON.stringify({
          data: {
            rateLimit: { cost: 1, remaining: 4_900, resetAt: "2026-08-04T18:00:00.000Z" },
            r: { a0: node0, a1: node1 },
          },
        }),
      )
      .mockRejectedValueOnce(new Error("thread pagination failed"));
    const sessions = [boundSession("s0", 1), boundSession("s1", 2)];

    const result = await collectGitHubSignalsBatch(sessions, dataDir, "api", "pr-watch");

    expect(ghMock).toHaveBeenCalledTimes(2);
    const s1 = result.get("s1");
    expect(s1?.status).toBe("ok");
    if (s1?.status !== "ok") throw new Error("s1 not ok");
    expect(s1.collected).not.toBeNull();
    expect(result.get("s0")?.status).toBe("error");
  });

  it("picks a live worktree for the batch cwd", async () => {
    const dataDir = await makeDataDir();
    const deadDir = await mkdtemp(join(tmpdir(), "spur-dead-wt-"));
    await rm(deadDir, { recursive: true, force: true });
    const liveDir = await mkdtemp(join(tmpdir(), "spur-live-wt-"));
    tempDirs.push(liveDir);
    ghMock.mockResolvedValueOnce(
      JSON.stringify({
        data: {
          rateLimit: { cost: 1, remaining: 4_900, resetAt: "2026-08-04T18:00:00.000Z" },
          r: { a0: fullPrNode(1), a1: fullPrNode(2) },
        },
      }),
    );
    const sessions = [
      { ...boundSession("s0", 1), worktreePath: deadDir },
      { ...boundSession("s1", 2), worktreePath: liveDir },
    ];

    const result = await collectGitHubSignalsBatch(sessions, dataDir, "api", "pr-watch");

    expect(ghMock).toHaveBeenCalledTimes(1);
    expect(ghMock.mock.calls[0]?.[0]).toBe(liveDir);
    expect(result.get("s0")?.status).toBe("ok");
    expect(result.get("s1")?.status).toBe("ok");
  });

  it("resolves a paginating member's cwd from a live sibling when targets[0]'s worktree is dead", async () => {
    const dataDir = await makeDataDir();
    const deadDir = await mkdtemp(join(tmpdir(), "spur-dead-wt-"));
    await rm(deadDir, { recursive: true, force: true });
    const liveDir = await mkdtemp(join(tmpdir(), "spur-live-wt-"));
    tempDirs.push(liveDir);
    // s0 (targets[0], dead worktree) needs a pagination call; s1 (live worktree) does
    // not. Both the main batch call and the pagination call must use the live cwd.
    ghMock.mockResolvedValueOnce(
      JSON.stringify({
        data: {
          rateLimit: { cost: 1, remaining: 4_900, resetAt: "2026-08-04T18:00:00.000Z" },
          r: {
            a0: fullPrNode(1, {
              reviewThreads: { nodes: [], pageInfo: { hasPreviousPage: true, startCursor: "c1" } },
            }),
            a1: fullPrNode(2),
          },
        },
      }),
    );
    ghMock.mockResolvedValueOnce(
      JSON.stringify({
        data: {
          rateLimit: { cost: 1, remaining: 4_900, resetAt: "2026-08-04T18:00:00.000Z" },
          p0: {
            reviewThreads: {
              nodes: [],
              pageInfo: { hasPreviousPage: false, startCursor: null },
            },
          },
        },
      }),
    );
    const sessions = [
      { ...boundSession("s0", 1), worktreePath: deadDir },
      { ...boundSession("s1", 2), worktreePath: liveDir },
    ];

    const result = await collectGitHubSignalsBatch(sessions, dataDir, "api", "pr-watch");

    expect(ghMock).toHaveBeenCalledTimes(2);
    expect(ghMock.mock.calls[0]?.[0]).toBe(liveDir);
    expect(ghMock.mock.calls[1]?.[0]).toBe(liveDir);
    expect(result.get("s0")?.status).toBe("ok");
    expect(result.get("s1")?.status).toBe("ok");
  });
});

describe("github source rearm", () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    ghMock.mockReset();
    readCurrentBranchMock.mockReset().mockResolvedValue("feature/test");
  });

  afterEach(async () => {
    vi.useRealTimers();
    ghMock.mockReset();
    readCurrentBranchMock.mockReset();
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function createRuntimeState(): Promise<{ dataDir: string; worktreePath: string }> {
    const dataDir = await mkdtemp(join(tmpdir(), "spur-gh-source-"));
    const worktreePath = join(dataDir, "worktree");
    await mkdir(worktreePath, { recursive: true });
    tempDirs.push(dataDir);
    return { dataDir, worktreePath };
  }

  it("re-delivers active signals on rearm and clears the marker", async () => {
    const { dataDir, worktreePath } = await createRuntimeState();
    writeSession(dataDir, sourceSession(worktreePath));
    requestGitHubMergeConflictRestoreReplay(dataDir, "api", "pr-watch", "api-1");
    ghMock.mockResolvedValueOnce(
      reviewBatchEnvelope({
        number: 42,
        title: "Keep branch mergeable",
        url: "https://github.com/acme/api/pull/42",
        headRefName: "feature/test",
        headRepository: { nameWithOwner: "acme/api" },
        reviewDecision: null,
        mergeable: "CONFLICTING",
        mergeStateStatus: "DIRTY",
        state: "OPEN",
        isDraft: false,
      }),
    );

    const events: Array<{ name: string; data?: unknown }> = [];
    const controller = new AbortController();
    const handle = await githubSourceModule.start({
      sourceId: "pr-watch",
      projectId: "api",
      dataDir,
      config: {
        type: "github",
        intervalMs: 60_000,
        runOnStart: false,
        emitExisting: false,
      },
      emit(name, data) {
        events.push({ name, data });
      },
      signal: controller.signal,
      logger: {},
      resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
    });

    try {
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        name: "github:merge_conflict",
        data: {
          sessionId: "api-1",
          prNumber: 42,
        },
      });
      expect(
        readGitHubMergeConflictRestoreReplay(dataDir, "api", "pr-watch", "api-1"),
      ).toBeUndefined();
    } finally {
      controller.abort();
      handle.stop();
    }
  });

  function queuePaginatedGroup(envelope: string, pages: number, onLastPage?: () => void): void {
    ghMock.mockResolvedValueOnce(envelope);
    for (let index = 1; index < pages; index += 1) {
      ghMock.mockResolvedValueOnce(reviewPaginationPage(index));
    }
    ghMock.mockImplementationOnce(async () => {
      onLastPage?.();
      return reviewPaginationPage(pages);
    });
  }

  const pushUrl = "git@github.com:acme/api.git";

  type AbortRow = {
    name: string;
    persisted: { cursors: number; ignored: number };
    sessions?: (worktreePath: string) => SessionRecord[];
    arrange: (controller: AbortController) => void;
  };

  it.each<AbortRow>([
    {
      name: "does not abort",
      persisted: { cursors: 1, ignored: 1 },
      arrange: () => {
        queuePaginatedGroup(
          JSON.stringify({ data: { r: { a0: reviewPaginationPrNode("PR_42", 42, true) } } }),
          10,
        );
      },
    },
    {
      name: "aborts before the cursor write",
      persisted: { cursors: 0, ignored: 0 },
      arrange: (controller: AbortController) => {
        queuePaginatedGroup(
          JSON.stringify({ data: { r: { a0: reviewPaginationPrNode("PR_42", 42, true) } } }),
          10,
          () => controller.abort(),
        );
      },
    },
    {
      name: "aborts after the cursor write, reading the push url",
      persisted: { cursors: 0, ignored: 0 },
      arrange: (controller: AbortController) => {
        queuePaginatedGroup(
          JSON.stringify({ data: { r: { a0: reviewPaginationPrNode("PR_42", 42, true) } } }),
          10,
        );
        readBranchPushUrlMock.mockImplementationOnce(async () => {
          controller.abort();
          return pushUrl;
        });
      },
    },
    {
      name: "aborts during a second repo group",
      persisted: { cursors: 0, ignored: 0 },
      sessions: (worktreePath: string): SessionRecord[] => [
        sourceSession(worktreePath),
        {
          ...sourceSession(worktreePath),
          id: "web-1",
          workspaceId: "web-1",
          tmuxSession: "web-1",
          pr: { number: 7, repo: "acme/web", url: "https://github.com/acme/web/pull/7" },
        },
      ],
      arrange: (controller: AbortController) => {
        queuePaginatedGroup(
          JSON.stringify({ data: { r: { a0: reviewPaginationPrNode("PR_42", 42, true) } } }),
          10,
        );
        ghMock.mockImplementationOnce(async () => {
          controller.abort();
          return JSON.stringify({
            data: { r: { a0: reviewPaginationPrNode("PR_7", 7, false, null) } },
          });
        });
      },
    },
    {
      name: "aborts after an ignored-feedback write, reading a later session's push url",
      persisted: { cursors: 0, ignored: 0 },
      sessions: (worktreePath: string): SessionRecord[] => [
        sourceSession(worktreePath),
        {
          ...sourceSession(worktreePath),
          id: "api-2",
          workspaceId: "api-2",
          tmuxSession: "api-2",
          worktreePath: `${worktreePath}-2`,
          pr: { number: 43, repo: "acme/api", url: "https://github.com/acme/api/pull/43" },
        },
      ],
      arrange: (controller: AbortController) => {
        ghMock.mockResolvedValueOnce(
          JSON.stringify({
            data: {
              r: {
                a0: reviewPaginationPrNode("PR_42", 42, false),
                a1: reviewPaginationPrNode("PR_43", 43, false, null),
              },
            },
          }),
        );
        readBranchPushUrlMock.mockImplementation(async (path: string) => {
          if (path.endsWith("-2")) controller.abort();
          return pushUrl;
        });
      },
    },
  ])(
    "persists and emits nothing when the poll $name",
    async ({ persisted, arrange, sessions: sessionsFor }) => {
      const { dataDir, worktreePath } = await createRuntimeState();
      const sessions = sessionsFor?.(worktreePath) ?? [sourceSession(worktreePath)];
      for (const session of sessions) {
        await mkdir(session.worktreePath, { recursive: true });
        writeSession(dataDir, session);
      }
      const controller = new AbortController();
      arrange(controller);

      const events: Array<{ name: string; data?: unknown }> = [];
      const handle = await githubSourceModule.start({
        sourceId: "pr-watch",
        projectId: "api",
        dataDir,
        config: { type: "github", intervalMs: 60_000, runOnStart: false, emitExisting: false },
        emit(name, data) {
          events.push({ name, data });
        },
        signal: controller.signal,
        logger: {},
        resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
      });

      try {
        expect({
          cursors: readGitHubReviewPagination(dataDir, "api", "pr-watch").size,
          ignored: readIgnoredGitHubFeedback(dataDir, "api", "pr-watch", "api-1", 42).size,
        }).toEqual(persisted);
        if (controller.signal.aborted) expect(events).toEqual([]);
      } finally {
        controller.abort();
        handle.stop();
        readBranchPushUrlMock.mockReset().mockResolvedValue(pushUrl);
      }
    },
  );

  it("keeps polling when one session's ignored-feedback write fails", async () => {
    const { dataDir, worktreePath } = await createRuntimeState();
    const second: SessionRecord = {
      ...sourceSession(`${worktreePath}-2`),
      id: "api-2",
      workspaceId: "api-2",
      tmuxSession: "api-2",
      pr: { number: 43, repo: "acme/api", url: "https://github.com/acme/api/pull/43" },
    };
    await mkdir(second.worktreePath, { recursive: true });
    writeSession(dataDir, sourceSession(worktreePath));
    writeSession(dataDir, second);
    requestGitHubMergeConflictRestoreReplay(dataDir, "api", "pr-watch", "api-2");
    // api-1's ignored key cannot be written: a file sits where the project directory belongs.
    const ignoredRoot = join(dataDir, "source-state", "github-ignored-feedback");
    await mkdir(ignoredRoot, { recursive: true });
    await writeFile(join(ignoredRoot, "api"), "");
    // Session listing order is unspecified: answer each alias by the PR number it asks for.
    ghMock.mockImplementation(async (_cwd: string, ...args: string[]) => {
      if (args[0] === "search") return "[]";
      const r: Record<string, unknown> = {};
      for (const arg of args) {
        const asked = /^n(\d+)=(\d+)$/.exec(arg);
        if (!asked) continue;
        r[`a${asked[1]}`] =
          asked[2] === "42"
            ? reviewPaginationPrNode("PR_42", 42, false)
            : {
                ...reviewPaginationPrNode("PR_43", 43, false, null),
                headRefName: "feature/test",
                headRepository: { nameWithOwner: "acme/api" },
                mergeable: "CONFLICTING",
                mergeStateStatus: "DIRTY",
              };
      }
      return JSON.stringify({ data: { r } });
    });

    const events: Array<{ name: string; data?: unknown }> = [];
    const warnings: string[] = [];
    const controller = new AbortController();
    const handle = await githubSourceModule.start({
      sourceId: "pr-watch",
      projectId: "api",
      dataDir,
      config: {
        type: "github",
        intervalMs: 60_000,
        runOnStart: false,
        emitExisting: false,
        query: "repo:acme/api",
      },
      emit(name, data) {
        events.push({ name, data });
      },
      signal: controller.signal,
      logger: { warn: (message: string) => warnings.push(message) },
      resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
    });

    try {
      expect(events).toEqual([
        expect.objectContaining({
          name: "github:merge_conflict",
          data: expect.objectContaining({ sessionId: "api-2", prNumber: 43 }),
        }),
      ]);
      expect(ghMock.mock.calls.some((call) => call[1] === "search")).toBe(true);
      expect(warnings.some((message) => message.includes("api-1"))).toBe(true);
    } finally {
      controller.abort();
      handle.stop();
    }
  });

  it("keeps quiet and clears the marker when rearm finds no active signals", async () => {
    const { dataDir, worktreePath } = await createRuntimeState();
    writeSession(dataDir, sourceSession(worktreePath));
    requestGitHubMergeConflictRestoreReplay(dataDir, "api", "pr-watch", "api-1");
    ghMock.mockResolvedValueOnce(
      reviewBatchEnvelope({
        number: 42,
        title: "Keep branch mergeable",
        url: "https://github.com/acme/api/pull/42",
        headRefName: "feature/test",
        headRepository: { nameWithOwner: "acme/api" },
        reviewDecision: null,
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        state: "OPEN",
        isDraft: false,
      }),
    );

    const events: Array<{ name: string; data?: unknown }> = [];
    const controller = new AbortController();
    const handle = await githubSourceModule.start({
      sourceId: "pr-watch",
      projectId: "api",
      dataDir,
      config: {
        type: "github",
        intervalMs: 60_000,
        runOnStart: false,
        emitExisting: false,
      },
      emit(name, data) {
        events.push({ name, data });
      },
      signal: controller.signal,
      logger: {},
      resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
    });

    try {
      expect(events).toEqual([]);
      expect(
        readGitHubMergeConflictRestoreReplay(dataDir, "api", "pr-watch", "api-1"),
      ).toBeUndefined();
    } finally {
      controller.abort();
      handle.stop();
    }
  });

  it("does not replay non-conflict GitHub signals during restore replay", async () => {
    const { dataDir, worktreePath } = await createRuntimeState();
    writeSession(dataDir, sourceSession(worktreePath));
    requestGitHubMergeConflictRestoreReplay(dataDir, "api", "pr-watch", "api-1");
    ghMock.mockResolvedValueOnce(
      reviewBatchEnvelope(
        {
          number: 42,
          title: "Keep branch mergeable",
          url: "https://github.com/acme/api/pull/42",
          headRefName: "feature/test",
          reviewDecision: null,
          mergeable: "MERGEABLE",
          mergeStateStatus: "CLEAN",
          state: "OPEN",
          isDraft: false,
        },
        [
          {
            id: 1001,
            body: "Please rerun the focused runtime test.",
            user: {
              login: "reviewer",
            },
          },
        ],
      ),
    );

    const events: Array<{ name: string; data?: unknown }> = [];
    const controller = new AbortController();
    const handle = await githubSourceModule.start({
      sourceId: "pr-watch",
      projectId: "api",
      dataDir,
      config: {
        type: "github",
        intervalMs: 60_000,
        runOnStart: false,
        emitExisting: false,
      },
      emit(name, data) {
        events.push({ name, data });
      },
      signal: controller.signal,
      logger: {},
      resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
    });

    try {
      expect(events).toEqual([]);
      expect(
        readGitHubMergeConflictRestoreReplay(dataDir, "api", "pr-watch", "api-1"),
      ).toBeUndefined();
    } finally {
      controller.abort();
      handle.stop();
    }
  });

  it("clears stale rearm markers when the session disappears", async () => {
    const { dataDir } = await createRuntimeState();
    requestGitHubMergeConflictRestoreReplay(dataDir, "api", "pr-watch", "api-1");
    writeGitHubSourceSnapshot(dataDir, "api", "pr-watch", "api-1", {
      prNumber: 42,
      signals: new Map(),
    });

    const controller = new AbortController();
    const handle = await githubSourceModule.start({
      sourceId: "pr-watch",
      projectId: "api",
      dataDir,
      config: {
        type: "github",
        intervalMs: 60_000,
        runOnStart: false,
        emitExisting: false,
      },
      emit() {},
      signal: controller.signal,
      logger: {},
      resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
    });

    try {
      expect(
        readGitHubMergeConflictRestoreReplay(dataDir, "api", "pr-watch", "api-1"),
      ).toBeUndefined();
    } finally {
      controller.abort();
      handle.stop();
      clearGitHubMergeConflictRestoreReplay(dataDir, "api", "pr-watch", "api-1");
    }
  });

  it("stores a fresh restore id per request and rejects malformed markers", async () => {
    const { dataDir } = await createRuntimeState();
    requestGitHubMergeConflictRestoreReplay(dataDir, "api", "pr-watch", "api-1");
    const first = readGitHubMergeConflictRestoreReplay(dataDir, "api", "pr-watch", "api-1");
    expect(first).toEqual(expect.any(String));
    expect(readGitHubMergeConflictRestoreReplay(dataDir, "api", "pr-watch", "api-1")).toBe(first);
    requestGitHubMergeConflictRestoreReplay(dataDir, "api", "pr-watch", "api-1");
    const second = readGitHubMergeConflictRestoreReplay(dataDir, "api", "pr-watch", "api-1");
    expect(second).toEqual(expect.any(String));
    expect(second).not.toBe(first);
    const markerPath = join(
      dataDir,
      "source-state",
      "github",
      "api",
      "pr-watch",
      "api-1.merge-conflict",
    );
    for (const content of ["true", "{not json", JSON.stringify({ restoreId: "" })]) {
      await writeFile(markerPath, content);
      expect(
        readGitHubMergeConflictRestoreReplay(dataDir, "api", "pr-watch", "api-1"),
      ).toBeUndefined();
    }
  });
});

describe("review snapshot envelope", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function createDataDir(): Promise<string> {
    const dataDir = await mkdtemp(join(tmpdir(), "spur-gh-snapshot-"));
    tempDirs.push(dataDir);
    return dataDir;
  }

  it("round-trips prNumber and signal keys through the real writer and reader", async () => {
    const dataDir = await createDataDir();
    const signal = { key: "ci_failed", kind: "ci_failed" as const, text: "CI is failing: build." };
    writeGitHubSourceSnapshot(dataDir, "api", "pr-watch", "api-1", {
      prNumber: 42,
      signals: new Map([[signal.key, signal]]),
    });

    const stored = readGitHubSourceSnapshot(dataDir, "api", "pr-watch", "api-1");

    expect(stored?.prNumber).toBe(42);
    expect(stored?.signals.get("ci_failed")).toEqual(signal);
  });

  it("parses a hand-written legacy bare-array snapshot to prNumber: null", async () => {
    // Legacy on-disk shape predates the envelope: a bare `ReviewSignal[]`, no
    // `prNumber` field. `Array.isArray` is the sole discriminator (no `version`
    // field — nothing would ever read one), and the legacy default is `null`.
    const dataDir = await createDataDir();
    const dir = join(dataDir, "source-state", "github", "api", "pr-watch");
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "api-1.json"),
      JSON.stringify([
        { key: "closed", kind: "closed", text: "PR #42 was closed without merging." },
      ]),
      "utf-8",
    );

    const stored = readGitHubSourceSnapshot(dataDir, "api", "pr-watch", "api-1");

    expect(stored?.prNumber).toBeNull();
    expect(stored?.signals.get("closed")).toEqual({
      key: "closed",
      kind: "closed",
      text: "PR #42 was closed without merging.",
    });
  });
});
