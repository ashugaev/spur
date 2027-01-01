import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as ghModule from "../../src/gh.js";
import { stateBody } from "../../src/review-state.js";
import type { StoredReviewSnapshot } from "../../src/metadata.js";
import type { ReviewSignal, ReviewSnapshot, SessionRecord } from "../../src/types.js";

const ghMock = vi.fn();
const ghTransportMock = vi.fn();
const listSessionsMock = vi.fn();
const readReviewSourceSnapshotsMock = vi.fn();
const writeReviewSourceSnapshotMock = vi.fn();
const deleteReviewSourceSnapshotMock = vi.fn();
const readGitHubMergeConflictRestoreReplayMock = vi.fn();
const clearGitHubMergeConflictRestoreReplayMock = vi.fn();
const readWorkItemRegistryMock = vi.fn();
const readPendingSendBatchesMock = vi.fn();
const recordWorkItemMock = vi.fn();
const readCommentSeenRegistryMock = vi.fn();
const readIgnoredGitHubFeedbackMock = vi.fn();
const recordIgnoredGitHubFeedbackMock = vi.fn();
const listIgnoredGitHubFeedbackSessionsMock = vi.fn();
const deleteIgnoredGitHubFeedbackMock = vi.fn();
const readGitHubReviewPaginationMock = vi.fn();
const writeGitHubReviewPaginationMock = vi.fn();
const recordCommentSeenMock = vi.fn();
const readLifecycleBaselinedSessionsMock = vi.fn();
const recordLifecycleBaselinedSessionMock = vi.fn();
const removeLifecycleBaselinedSessionMock = vi.fn();
const readGitHubPollDisabledMock = vi.fn();
const writeGitHubPollDisabledMock = vi.fn();
const recordGitHubPollDisabledSessionMock = vi.fn();
const clearGitHubPollDisabledSessionMock = vi.fn();
const markGitHubPollDisabledCheckedMock = vi.fn();
const logSpurEventMock = vi.fn();
const isGitWorktreeMock = vi.fn();
const readBranchPushUrlMock = vi.fn().mockResolvedValue("git@github.com:acme/api.git");
const hasRecentSessionUserActionMock = vi.fn();
const resolveWorkspaceStateMock = vi.fn();
const readPrAlertOwnershipMock = vi.fn();
const reviewLaneActorMock = vi.fn();
const readSessionMock = vi.fn();
const readCurrentBranchMock = vi.fn();

vi.mock("../../src/workspace-store.js", () => ({
  resolveWorkspaceState: resolveWorkspaceStateMock,
  readPrAlertOwnership: readPrAlertOwnershipMock,
}));
vi.mock("../../src/gh.js", async (importOriginal) => ({
  ...(await importOriginal<typeof ghModule>()),
  gh: ghTransportMock,
}));
vi.mock("../../src/event-log.js", () => ({
  logSpurEvent: logSpurEventMock,
}));
vi.mock("../../src/review-app.js", () => ({
  REVIEW_APP_HOST: "github.com",
  reviewLaneActor: reviewLaneActorMock,
}));
vi.mock("../../src/metadata.js", () => ({
  clearGitHubMergeConflictRestoreReplay: clearGitHubMergeConflictRestoreReplayMock,
  clearGitHubPollDisabledSession: clearGitHubPollDisabledSessionMock,
  deleteReviewSourceSnapshot: deleteReviewSourceSnapshotMock,
  listSessions: listSessionsMock,
  markGitHubPollDisabledChecked: markGitHubPollDisabledCheckedMock,
  readCommentSeenRegistry: readCommentSeenRegistryMock,
  readIgnoredGitHubFeedback: readIgnoredGitHubFeedbackMock,
  recordIgnoredGitHubFeedback: recordIgnoredGitHubFeedbackMock,
  listIgnoredGitHubFeedbackSessions: listIgnoredGitHubFeedbackSessionsMock,
  deleteIgnoredGitHubFeedback: deleteIgnoredGitHubFeedbackMock,
  readGitHubMergeConflictRestoreReplay: readGitHubMergeConflictRestoreReplayMock,
  readGitHubPollDisabled: readGitHubPollDisabledMock,
  readGitHubReviewPagination: readGitHubReviewPaginationMock,
  readLifecycleBaselinedSessions: readLifecycleBaselinedSessionsMock,
  readPendingSendBatches: readPendingSendBatchesMock,
  readReviewSourceSnapshots: readReviewSourceSnapshotsMock,
  readSession: readSessionMock,
  readWorkItemRegistry: readWorkItemRegistryMock,
  recordCommentSeen: recordCommentSeenMock,
  recordGitHubPollDisabledSession: recordGitHubPollDisabledSessionMock,
  recordLifecycleBaselinedSession: recordLifecycleBaselinedSessionMock,
  recordWorkItem: recordWorkItemMock,
  removeLifecycleBaselinedSession: removeLifecycleBaselinedSessionMock,
  writeGitHubPollDisabled: writeGitHubPollDisabledMock,
  writeReviewSourceSnapshot: writeReviewSourceSnapshotMock,
  writeGitHubReviewPagination: writeGitHubReviewPaginationMock,
}));
vi.mock("../../src/workspace.js", () => ({
  readCurrentBranch: readCurrentBranchMock,
  readBranchPushUrl: readBranchPushUrlMock,
  readRemoteUrls: vi.fn().mockResolvedValue(new Map([["origin", "git@github.com:acme/api.git"]])),
  isGitWorktree: isGitWorktreeMock,
}));
vi.mock("../../src/user-action-log.js", () => ({
  hasRecentSessionUserAction: hasRecentSessionUserActionMock,
}));
vi.mock("node:fs", () => ({
  existsSync: vi.fn(() => true),
}));

const { githubSourceModule, tokenizeSearchQuery } =
  await import("../../src/event-sources/github.js");
const {
  GH_POLL_MIN_GRAPHQL_REMAINING,
  _resetGhUsageForTests,
  recordGraphqlBudget,
  setGhEventSink,
  flushGhPollCycles,
} = await import("../../src/gh.js");

function makeSession(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: "api-a1b2",
    project: "api",
    workspaceId: overrides.workspaceId ?? "api-a1b2",
    agent: "claude",
    prompt: "fix the bug",
    branch: "feature/native-pr-binding",
    pr: {
      number: 42,
      repo: "acme/api",
      url: "https://github.com/acme/api/pull/42",
    },
    worktree: true,
    worktreePath: "/tmp/spur-worktrees/api-a1b2",
    tmuxSession: "api-a1b2",
    launchCommand: "claude",
    status: "running",
    createdAt: "2026-04-26T09:00:00.000Z",
    updatedAt: "2026-04-26T09:00:00.000Z",
    ...overrides,
  };
}

// `SessionRecord.pr` is optional but not nullable (exactOptionalPropertyTypes),
// so an unbound session can't be built via `makeSession({ pr: undefined })` —
// the property must be absent, not present-and-undefined.
function makeUnboundSession(overrides: Partial<SessionRecord> = {}): SessionRecord {
  const { pr: _pr, ...session } = makeSession(overrides);
  return session;
}

// The source polls on a node:timers interval, which vitest fake timers do not
// patch here, so interval ticks never fire under advanceTimersByTimeAsync. Drive
// extra polls deterministically via handle.runOnStart() (exposed when runOnStart
// is true) and flush the fire-and-forget pollCycle promise chain between calls.
const flushPollCycle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

// Builds the on-disk/in-memory envelope shape `readReviewSourceSnapshotsMock`
// now returns per session. `prNumber` defaults to 42 to match `makeSession`'s
// default `pr.number` so the stored snapshot is treated as the baseline for
// the bound PR unless a test deliberately wants a mismatch (rebind/legacy).
function storedSnapshot(signals: ReviewSignal[], prNumber: number | null = 42): ReviewSnapshot {
  return { prNumber, signals: new Map(signals.map((signal) => [signal.key, signal])) };
}

// Builds a GraphQL envelope carrying a "PR not found" style error for the
// review batch alias shape (review-providers/github.ts buildGitHubReviewBatchQuery:
// aliases are a0, a1, ... in target order). `withPath` attaches a `path` naming the
// alias, which routes the message through gqlErrorsByAlias (pr-lookup.ts:260-287) so
// only that alias's session sees it; omitting it forces the joined-message fallback
// (graphqlEnvelopeErrorMessage, review-providers/github.ts:733-739) onto every alias
// in the batch — the batch-poisoning shape.
function notFoundEnvelope(
  prNumber: number,
  opts: { withPath?: boolean; alias?: string } = {},
): string {
  const alias = opts.alias ?? "a0";
  return JSON.stringify({
    data: {
      rateLimit: { cost: 1, remaining: 4_800, resetAt: "2026-06-19T11:00:00.000Z" },
      r: { [alias]: null },
    },
    errors: [
      {
        type: "NOT_FOUND",
        ...(opts.withPath ? { path: ["r", alias] } : {}),
        message: `Could not resolve to a PullRequest with the number of ${prNumber}.`,
      },
    ],
  });
}

function parseMockJson(raw: unknown, fallback: unknown): unknown {
  if (typeof raw !== "string") return fallback;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return fallback;
  }
}

// REST `user.type` maps onto the GraphQL actor `__typename`.
function graphqlAuthor(user: unknown): { login: unknown; __typename?: unknown } | null {
  if (typeof user !== "object" || user === null || !("login" in user)) return null;
  return "type" in user ? { login: user.login, __typename: user.type } : { login: user.login };
}

// The account the daemon authenticates as, answered by the batch query's root
// `viewer` field. Tests that care about review requests set it explicitly.
let viewerLogin: string | null = "review-bot";

async function legacyGhAdapter(cwd: string, ...args: string[]): Promise<string> {
  if (args[0] !== "api" || !args.includes("graphql")) {
    return ghMock(cwd, ...args) as Promise<string>;
  }
  const prRaw = await ghMock(cwd, "pr", "view");
  const parsedPr = parseMockJson(prRaw, null);
  const pr = Array.isArray(parsedPr) ? parsedPr[0] : parsedPr;
  if (typeof pr !== "object" || pr === null) return JSON.stringify({ data: { r: { a0: null } } });
  const record = pr as Record<string, unknown>;
  const checks = parseMockJson(await ghMock(cwd, "pr", "checks"), []);
  const reviewComments = parseMockJson(await ghMock(cwd, "api", "pulls/comments"), []);
  const issueComments = parseMockJson(await ghMock(cwd, "api", "issues/comments"), []);
  const terminal = record.state === "MERGED" || record.state === "CLOSED";
  const reviews = terminal ? [] : parseMockJson(await ghMock(cwd, "api", "pulls/reviews"), []);
  const rollup = Array.isArray(record.statusCheckRollup) ? record.statusCheckRollup : checks;
  const mapAuthor = (value: unknown): Record<string, unknown> => {
    const item = value as Record<string, unknown>;
    return { ...item, databaseId: item.id, author: graphqlAuthor(item.user) };
  };
  const latestByAuthor = new Map<string, Record<string, unknown>>();
  for (const [index, review] of (Array.isArray(reviews) ? reviews : []).entries()) {
    const mapped = mapAuthor(review);
    const login = graphqlAuthor((review as Record<string, unknown>).user)?.login;
    latestByAuthor.set(
      typeof login === "string" ? login.toLowerCase() : `unknown-${index}`,
      mapped,
    );
  }
  const node = {
    ...record,
    commits: {
      nodes: [
        {
          commit: {
            statusCheckRollup: {
              contexts: { nodes: Array.isArray(rollup) ? rollup : [] },
            },
          },
        },
      ],
    },
    reviewThreads: record.reviewThreads ?? {
      nodes: [
        {
          isResolved: false,
          comments: {
            nodes: Array.isArray(reviewComments) ? reviewComments.map(mapAuthor) : [],
          },
        },
      ],
    },
    comments: { nodes: Array.isArray(issueComments) ? issueComments.map(mapAuthor) : [] },
    reviews: { nodes: Array.isArray(reviews) ? reviews.map(mapAuthor) : [] },
    latestOpinionatedReviews: record.latestOpinionatedReviews ?? {
      nodes: [...latestByAuthor.values()],
      pageInfo: { hasPreviousPage: false },
    },
  };
  const branchQuery = args.some((arg) => arg.includes("pullRequests(headRefName"));
  return JSON.stringify({
    data: {
      ...(viewerLogin === null ? {} : { viewer: { login: viewerLogin } }),
      rateLimit: { cost: 1, remaining: 4_800, resetAt: "2026-06-19T11:00:00.000Z" },
      r: { a0: branchQuery ? { nodes: [node] } : node },
    },
  });
}

// PR-node shape for pending review requests, as `prView` overrides take it.
function reviewRequests(...logins: string[]): Record<string, unknown> {
  return {
    reviewRequests: { nodes: logins.map((login) => ({ requestedReviewer: { login } })) },
  };
}
function trackSeenComments(initial: readonly string[] = []): Set<string> {
  const seen = new Set<string>(initial);
  readCommentSeenRegistryMock.mockImplementation(() => new Set(seen));
  recordCommentSeenMock.mockImplementation(
    (_dataDir: string, _projectId: string, _sourceId: string, ids: readonly string[]) => {
      for (const id of ids) seen.add(id);
    },
  );
  return seen;
}

describe("github source", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetGhUsageForTests();
    reviewLaneActorMock.mockImplementation((lane: string) =>
      Promise.resolve(lane === "code" ? "spur-code-review[bot]" : "spur-ui-tester[bot]"),
    );
    readSessionMock.mockReturnValue(null);
    // No live-branch proof unless a test supplies one.
    readCurrentBranchMock.mockReset().mockResolvedValue("HEAD");
    ghTransportMock.mockImplementation(legacyGhAdapter);
    readGitHubMergeConflictRestoreReplayMock.mockReturnValue(undefined);
    readWorkItemRegistryMock.mockReturnValue(new Set());
    readPendingSendBatchesMock.mockReturnValue(new Map());
    readCommentSeenRegistryMock.mockReturnValue(new Set());
    readIgnoredGitHubFeedbackMock.mockReturnValue(new Set());
    listIgnoredGitHubFeedbackSessionsMock.mockReturnValue([]);
    readGitHubReviewPaginationMock.mockReturnValue(new Map());
    readGitHubPollDisabledMock.mockReturnValue(new Map());
    writeGitHubPollDisabledMock.mockReturnValue(undefined);
    recordGitHubPollDisabledSessionMock.mockReturnValue(undefined);
    clearGitHubPollDisabledSessionMock.mockReturnValue(null);
    // Default: the session has already established its lifecycle baseline, so
    // lifecycle signals emit on transitions. The first-poll-suppression test
    // overrides this to an empty set.
    readLifecycleBaselinedSessionsMock.mockReturnValue(new Set(["api-a1b2"]));
    // Default: sessions have a valid git worktree so polling proceeds. The
    // dead-worktree tests override this per case.
    isGitWorktreeMock.mockResolvedValue(true);
    hasRecentSessionUserActionMock.mockReturnValue(false);
    readPrAlertOwnershipMock.mockReturnValue({ state: "unclaimed" });
    // Default: the workspace binding is the record's own pr (no stale copy).
    resolveWorkspaceStateMock.mockImplementation((_dataDir: string, record: SessionRecord) =>
      record.pr ? { pr: record.pr } : {},
    );
    viewerLogin = "review-bot";
  });

  afterEach(() => {
    _resetGhUsageForTests();
    vi.useRealTimers();
  });
  it.each(["deferred-error", "deferred-success", "runOnStart-error", "runOnStart-success"])(
    "drains %s query accounting and error log before stop, drops an aborted poll's registry effects",
    async (mode) => {
      setGhEventSink("/tmp/spur-data");
      readReviewSourceSnapshotsMock.mockReturnValue(new Map());
      listSessionsMock.mockReturnValue([]);
      let enter!: () => void,
        resolveQuery!: (value: string) => void,
        rejectQuery!: (error: Error) => void;
      const entered = new Promise<void>((resolve) => {
        enter = resolve;
      });
      const query = new Promise<string>((resolve, reject) => {
        resolveQuery = resolve;
        rejectQuery = reject;
      });
      ghTransportMock.mockImplementation(async () => {
        enter();
        return query;
      });
      const abort = new AbortController();
      const manual = mode.startsWith("runOnStart");
      const handle = await githubSourceModule.start({
        sourceId: "pr-watch",
        projectId: "api",
        dataDir: "/tmp/spur-data",
        config: {
          type: "github",
          intervalMs: 60_000,
          runOnStart: manual,
          emitExisting: false,
          query: "repo:acme/api",
        },
        deferInitialSync: true,
        signal: abort.signal,
        emit: vi.fn(),
        logger: { warn: vi.fn() },
        resolveWebBaseUrl: async () => null,
      });
      if (manual) handle.runOnStart?.();
      await entered;
      if (manual) handle.runOnStart?.();
      let stopped = false;
      let effectsAtStop: { accounting: number; errors: number; registry: number } | null = null;
      abort.abort();
      const stop = Promise.resolve(handle.stop()).then(() => {
        effectsAtStop = {
          accounting: logSpurEventMock.mock.calls.filter(
            ([, entry]) => entry.event === "gh.poll_cycle",
          ).length,
          errors: logSpurEventMock.mock.calls.filter(
            ([, entry]) => entry.event === "source.work_item_poll.error",
          ).length,
          registry: recordWorkItemMock.mock.calls.length,
        };
        stopped = true;
      });
      try {
        await Promise.resolve();
        expect(stopped).toBe(false);
        expect(
          logSpurEventMock.mock.calls.some(([, entry]) => entry.event === "gh.poll_cycle"),
        ).toBe(false);
      } finally {
        if (mode.endsWith("error")) rejectQuery(new Error("controlled query failure"));
        else
          resolveQuery(
            JSON.stringify([
              {
                number: 7,
                title: "fixture",
                url: "https://github.com/acme/api/pull/7",
                repository: { nameWithOwner: "acme/api" },
              },
            ]),
          );
        await stop;
        await flushPollCycle();
      }
      expect(stopped).toBe(true);
      expect(effectsAtStop).toMatchObject({
        accounting: 1,
        errors: mode.endsWith("error") ? 1 : 0,
        registry: 0,
      });
      expect(
        logSpurEventMock.mock.calls.filter(([, entry]) => entry.event === "gh.poll_cycle"),
      ).toHaveLength(1);
      if (mode.endsWith("error"))
        expect(
          logSpurEventMock.mock.calls.some(
            ([, entry]) => entry.event === "source.work_item_poll.error",
          ),
        ).toBe(true);
      else expect(recordWorkItemMock).not.toHaveBeenCalled();
      const calls = ghTransportMock.mock.calls.length,
        events = logSpurEventMock.mock.calls.length;
      flushGhPollCycles();
      const flushedEvents = logSpurEventMock.mock.calls.length;
      handle.runOnStart?.();
      await handle.stop();
      await flushPollCycle();
      expect(ghTransportMock).toHaveBeenCalledTimes(calls);
      expect(flushedEvents).toBeGreaterThanOrEqual(events);
      expect(logSpurEventMock).toHaveBeenCalledTimes(flushedEvents);
    },
  );
  it("idle source stop creates no zero-call accounting when runOnStart is requested later", async () => {
    setGhEventSink("/tmp/spur-data");
    readReviewSourceSnapshotsMock.mockReturnValue(new Map());
    listSessionsMock.mockReturnValue([]);
    const handle = await githubSourceModule.start({
      sourceId: "pr-watch",
      projectId: "api",
      dataDir: "/tmp/spur-data",
      config: {
        type: "github",
        intervalMs: 60_000,
        runOnStart: true,
        emitExisting: false,
        query: "repo:acme/api",
      },
      signal: new AbortController().signal,
      emit: vi.fn(),
      logger: { warn: vi.fn() },
      resolveWebBaseUrl: async () => null,
    });
    await handle.stop();
    handle.runOnStart?.();
    await handle.stop();
    await flushPollCycle();
    expect(ghTransportMock).not.toHaveBeenCalled();
    expect(logSpurEventMock.mock.calls.some(([, entry]) => entry.event === "gh.poll_cycle")).toBe(
      false,
    );
  });
  it("publishes poll ownership before a synchronous rebind warning reenters stop", async () => {
    setGhEventSink("/tmp/spur-data");
    readReviewSourceSnapshotsMock.mockReturnValue(new Map());
    listSessionsMock.mockReturnValue([makeSession()]);
    readGitHubPollDisabledMock.mockReturnValue(
      new Map([["api-a1b2", { prNumber: 41, disabledAtMs: 0, lastCheckedAtMs: 0 }]]),
    );
    clearGitHubPollDisabledSessionMock.mockImplementationOnce(() => {
      throw new Error("controlled clear failure");
    });
    mockLifecyclePoll(prView());
    let enterQuery!: () => void, releaseQuery!: () => void, enterStop!: () => void;
    const enteredQuery = new Promise<void>((resolve) => {
      enterQuery = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseQuery = resolve;
    });
    const enteredStop = new Promise<void>((resolve) => {
      enterStop = resolve;
    });
    ghTransportMock.mockImplementation(async (cwd: string, ...args: string[]) => {
      enterQuery();
      await gate;
      return legacyGhAdapter(cwd, ...args);
    });
    let stop: Promise<void> | undefined,
      resolved = false,
      accountingAtStop = -1;
    const warn = vi.fn((message: string) => {
      if (!message.includes("failed to clear poll-disabled") || stop) return;
      stop = Promise.resolve(handle.stop()).then(() => {
        resolved = true;
        accountingAtStop = logSpurEventMock.mock.calls.filter(
          ([, entry]) => entry.event === "gh.poll_cycle",
        ).length;
      });
      enterStop();
    });
    const handle = await githubSourceModule.start({
      sourceId: "pr-watch",
      projectId: "api",
      dataDir: "/tmp/spur-data",
      config: { type: "github", intervalMs: 60_000, runOnStart: true, emitExisting: false },
      signal: new AbortController().signal,
      emit: vi.fn(),
      logger: { warn },
      resolveWebBaseUrl: async () => null,
    });
    handle.runOnStart?.();
    await enteredStop;
    if (!stop) throw new Error("missing reentrant stop");
    const first = await Promise.race([stop.then(() => "stop"), enteredQuery.then(() => "query")]);
    try {
      if (first === "stop") expect(accountingAtStop).toBe(1);
      else expect(resolved).toBe(false);
    } finally {
      releaseQuery();
      await handle.stop();
      await stop;
      await flushPollCycle();
    }
    expect(accountingAtStop).toBe(1);
  });
  it("stop before queued poll body dispatch starts no transport or accounting", async () => {
    setGhEventSink("/tmp/spur-data");
    readReviewSourceSnapshotsMock.mockReturnValue(new Map());
    listSessionsMock.mockReturnValue([]);
    const handle = await githubSourceModule.start({
      sourceId: "pr-watch",
      projectId: "api",
      dataDir: "/tmp/spur-data",
      config: {
        type: "github",
        intervalMs: 60_000,
        runOnStart: true,
        emitExisting: false,
        query: "repo:acme/api",
      },
      signal: new AbortController().signal,
      emit: vi.fn(),
      logger: { warn: vi.fn() },
      resolveWebBaseUrl: async () => null,
    });
    handle.runOnStart?.();
    await handle.stop();
    await flushPollCycle();
    expect(ghTransportMock).not.toHaveBeenCalled();
    expect(logSpurEventMock.mock.calls.some(([, entry]) => entry.event === "gh.poll_cycle")).toBe(
      false,
    );
  });

  it("keeps the existing snapshot when gh pr view fails transiently", async () => {
    const existingSnapshot = storedSnapshot([
      {
        key: "ci_failed",
        kind: "ci_failed" as const,
        text: "CI is failing: runtime suite.",
      },
    ]);
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", existingSnapshot]]));
    listSessionsMock.mockReturnValue([makeSession()]);
    ghMock.mockRejectedValueOnce(new Error("gh offline"));
    const logger = { info: vi.fn(), warn: vi.fn() };

    const handle = await githubSourceModule.start({
      sourceId: "pr-watch",
      projectId: "api",
      dataDir: "/tmp/spur-data",
      config: { type: "github", intervalMs: 60_000, runOnStart: false, emitExisting: false },
      emit: vi.fn(),
      signal: new AbortController().signal,
      logger,
      resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
    });

    expect(deleteReviewSourceSnapshotMock).not.toHaveBeenCalled();
    expect(writeReviewSourceSnapshotMock).not.toHaveBeenCalled();
    // Message shape now wraps the classified cause in a GitHubReviewBatchError
    // (batch key + member count), so the raw "gh offline" is a substring, not the
    // whole tail. Pin both substrings to the SAME call rather than asserting each
    // independently, which any warn call could satisfy.
    expect(logger.warn).toHaveBeenCalledTimes(1);
    const warnMessage = logger.warn.mock.calls[0]?.[0] as string;
    expect(warnMessage).toContain("failed to poll api-a1b2: GitHub review batch");
    expect(warnMessage).toContain("gh offline");

    handle.stop();
  });

  it("backs off GitHub polling on rate limit without mutating snapshots or work items", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-19T10:00:00.000Z"));
    const existingSnapshot = storedSnapshot([
      {
        key: "ci_failed",
        kind: "ci_failed" as const,
        text: "CI is failing: runtime suite.",
      },
    ]);
    readReviewSourceSnapshotsMock.mockReturnValue(
      new Map([
        ["api-a1b2", existingSnapshot],
        ["stale-session", storedSnapshot([])],
      ]),
    );
    listSessionsMock.mockReturnValue([makeSession()]);
    const rateLimitError = Object.assign(new Error("GraphQL: API rate limit already exceeded"), {
      stderr: JSON.stringify({
        errors: [{ message: "API rate limit already exceeded" }],
        data: { rateLimit: { resetAt: "2026-06-19T10:05:00.000Z" } },
      }),
    });
    ghMock.mockRejectedValueOnce(rateLimitError);
    const logger = { info: vi.fn(), warn: vi.fn() };

    const handle = await githubSourceModule.start({
      sourceId: "pr-watch",
      projectId: "api",
      dataDir: "/tmp/spur-data",
      config: {
        type: "github",
        intervalMs: 60_000,
        runOnStart: false,
        emitExisting: false,
        query: "repo:acme/api",
      },
      emit: vi.fn(),
      signal: new AbortController().signal,
      logger,
      resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
    });

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        "GitHub rate limit hit; polling paused until 2026-06-19T10:05:00.000Z",
      ),
    );
    expect(ghMock).toHaveBeenCalledTimes(1);
    expect(writeReviewSourceSnapshotMock).not.toHaveBeenCalled();
    expect(deleteReviewSourceSnapshotMock).not.toHaveBeenCalled();
    expect(recordWorkItemMock).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(4 * 60_000);

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(ghMock).toHaveBeenCalledTimes(1);
    expect(writeReviewSourceSnapshotMock).not.toHaveBeenCalled();
    expect(deleteReviewSourceSnapshotMock).not.toHaveBeenCalled();
    expect(recordWorkItemMock).not.toHaveBeenCalled();

    handle.stop();
  });

  it("disables GitHub polling after bad credentials without repeated warnings", async () => {
    vi.useFakeTimers();
    readReviewSourceSnapshotsMock.mockReturnValue(
      new Map([
        ["api-a1b2", storedSnapshot([])],
        ["stale-session", storedSnapshot([])],
      ]),
    );
    listSessionsMock.mockReturnValue([makeSession()]);
    const authError = Object.assign(new Error("HTTP 401: Bad credentials"), {
      stderr: "Bad credentials",
    });
    ghMock.mockRejectedValueOnce(authError);
    const logger = { info: vi.fn(), warn: vi.fn() };

    const handle = await githubSourceModule.start({
      sourceId: "pr-watch",
      projectId: "api",
      dataDir: "/tmp/spur-data",
      config: {
        type: "github",
        intervalMs: 60_000,
        runOnStart: false,
        emitExisting: false,
        query: "repo:acme/api",
      },
      emit: vi.fn(),
      signal: new AbortController().signal,
      logger,
      resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
    });

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logSpurEventMock).toHaveBeenCalledTimes(1);
    expect(logSpurEventMock).toHaveBeenCalledWith(
      "/tmp/spur-data",
      expect.objectContaining({
        event: "source.auth.disabled",
        message: expect.stringContaining("Bad credentials"),
      }),
    );
    expect(ghMock).toHaveBeenCalledTimes(1);
    expect(writeReviewSourceSnapshotMock).not.toHaveBeenCalled();
    expect(deleteReviewSourceSnapshotMock).not.toHaveBeenCalled();
    expect(recordWorkItemMock).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(5 * 60_000);

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logSpurEventMock).toHaveBeenCalledTimes(1);
    expect(ghMock).toHaveBeenCalledTimes(1);
    expect(writeReviewSourceSnapshotMock).not.toHaveBeenCalled();
    expect(deleteReviewSourceSnapshotMock).not.toHaveBeenCalled();
    expect(recordWorkItemMock).not.toHaveBeenCalled();
    handle.stop();
  });

  it("does not spawn a git worktree probe on the review-poll hot path", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map());
    listSessionsMock.mockReturnValue([makeSession()]);
    isGitWorktreeMock.mockResolvedValue(false);
    mockLifecyclePoll(prView());
    mockLifecyclePoll(prView());
    mockLifecyclePoll(prView());
    const logger = { info: vi.fn(), warn: vi.fn() };

    const handle = await githubSourceModule.start({
      sourceId: "pr-watch",
      projectId: "api",
      dataDir: "/tmp/spur-data",
      config: { type: "github", intervalMs: 3_600_000, runOnStart: true, emitExisting: false },
      emit: vi.fn(),
      signal: new AbortController().signal,
      logger,
      resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
    });

    handle.runOnStart?.();
    await flushPollCycle();
    handle.runOnStart?.();
    await flushPollCycle();
    handle.runOnStart?.();
    await flushPollCycle();

    expect(ghMock).toHaveBeenCalledTimes(15);
    expect(isGitWorktreeMock).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
    const deadWorktreeEvents = logSpurEventMock.mock.calls.filter(
      (call) =>
        typeof call[1] === "object" &&
        call[1] !== null &&
        (call[1] as { event?: string }).event === "source.poll.dead_worktree",
    );
    expect(deadWorktreeEvents).toHaveLength(0);
    handle.stop();
  });

  it("polls a session whose worktree is a valid git repository without a dead-worktree warning", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
    listSessionsMock.mockReturnValue([makeSession()]);
    mockLifecyclePoll(prView());
    const logger = { info: vi.fn(), warn: vi.fn() };

    const handle = await githubSourceModule.start({
      sourceId: "pr-watch",
      projectId: "api",
      dataDir: "/tmp/spur-data",
      config: { type: "github", intervalMs: 3_600_000, runOnStart: true, emitExisting: false },
      emit: vi.fn(),
      signal: new AbortController().signal,
      logger,
      resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
    });

    handle.runOnStart?.();
    await flushPollCycle();

    expect(ghMock).toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalledWith(
      expect.stringContaining("worktree missing or not a git repository"),
    );
    expect(logSpurEventMock).not.toHaveBeenCalledWith(
      "/tmp/spur-data",
      expect.objectContaining({ event: "source.poll.dead_worktree" }),
    );
    handle.stop();
  });

  it("still polls a stale-parked session", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
    listSessionsMock.mockReturnValue([
      makeSession({ status: "stopped", stopReason: "stale_timeout" }),
    ]);
    mockLifecyclePoll(prView());
    const logger = { info: vi.fn(), warn: vi.fn() };

    const handle = await githubSourceModule.start({
      sourceId: "pr-watch",
      projectId: "api",
      dataDir: "/tmp/spur-data",
      config: { type: "github", intervalMs: 3_600_000, runOnStart: true, emitExisting: false },
      emit: vi.fn(),
      signal: new AbortController().signal,
      logger,
      resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
    });

    handle.runOnStart?.();
    await flushPollCycle();

    expect(ghMock).toHaveBeenCalled();
    handle.stop();
  });

  it("does not poll a killed session", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
    listSessionsMock.mockReturnValue([makeSession({ status: "killed" })]);
    mockLifecyclePoll(prView());
    const logger = { info: vi.fn(), warn: vi.fn() };

    const handle = await githubSourceModule.start({
      sourceId: "pr-watch",
      projectId: "api",
      dataDir: "/tmp/spur-data",
      config: { type: "github", intervalMs: 3_600_000, runOnStart: true, emitExisting: false },
      emit: vi.fn(),
      signal: new AbortController().signal,
      logger,
      resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
    });

    handle.runOnStart?.();
    await flushPollCycle();

    expect(ghMock).not.toHaveBeenCalled();
    handle.stop();
  });

  // Pruning on poll eligibility wiped the snapshot and lifecycle baseline of any
  // session that left eligibility for a single cycle, so its return re-baselined
  // and re-emitted lifecycle events. Prune only on absence from disk.
  it("keeps persisted snapshot and lifecycle baseline for an existing but ineligible session", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
    listSessionsMock.mockReturnValue([makeSession({ status: "stopped" })]);
    const logger = { info: vi.fn(), warn: vi.fn() };

    const handle = await githubSourceModule.start({
      sourceId: "pr-watch",
      projectId: "api",
      dataDir: "/tmp/spur-data",
      config: { type: "github", intervalMs: 3_600_000, runOnStart: true, emitExisting: false },
      emit: vi.fn(),
      signal: new AbortController().signal,
      logger,
      resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
    });

    handle.runOnStart?.();
    await flushPollCycle();

    expect(deleteReviewSourceSnapshotMock).not.toHaveBeenCalled();
    expect(removeLifecycleBaselinedSessionMock).not.toHaveBeenCalled();
    expect(clearGitHubMergeConflictRestoreReplayMock).not.toHaveBeenCalled();
    handle.stop();
  });

  it("prunes persisted snapshot and lifecycle baseline once the session is gone from disk", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
    listSessionsMock.mockReturnValue([]);
    const logger = { info: vi.fn(), warn: vi.fn() };

    const handle = await githubSourceModule.start({
      sourceId: "pr-watch",
      projectId: "api",
      dataDir: "/tmp/spur-data",
      config: { type: "github", intervalMs: 3_600_000, runOnStart: true, emitExisting: false },
      emit: vi.fn(),
      signal: new AbortController().signal,
      logger,
      resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
    });

    handle.runOnStart?.();
    await flushPollCycle();

    expect(deleteReviewSourceSnapshotMock).toHaveBeenCalledWith(
      "/tmp/spur-data",
      "github",
      "api",
      "pr-watch",
      "api-a1b2",
    );
    expect(removeLifecycleBaselinedSessionMock).toHaveBeenCalledWith(
      "/tmp/spur-data",
      "api",
      "pr-watch",
      "api-a1b2",
    );
    expect(clearGitHubMergeConflictRestoreReplayMock).toHaveBeenCalledWith(
      "/tmp/spur-data",
      "api",
      "pr-watch",
      "api-a1b2",
    );
    handle.stop();
  });

  it("uses structured session state instead of the git worktree probe", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
    listSessionsMock.mockReturnValue([makeSession()]);
    isGitWorktreeMock.mockResolvedValueOnce(false).mockResolvedValue(true);
    mockLifecyclePoll(prView());
    const logger = { info: vi.fn(), warn: vi.fn() };

    const handle = await githubSourceModule.start({
      sourceId: "pr-watch",
      projectId: "api",
      dataDir: "/tmp/spur-data",
      config: { type: "github", intervalMs: 3_600_000, runOnStart: true, emitExisting: false },
      emit: vi.fn(),
      signal: new AbortController().signal,
      logger,
      resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
    });

    handle.runOnStart?.();
    await flushPollCycle();
    expect(ghMock).toHaveBeenCalled();
    expect(isGitWorktreeMock).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
    handle.stop();
  });

  it("does not emit dead-worktree events from review polling", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
    listSessionsMock.mockReturnValue([makeSession()]);
    isGitWorktreeMock
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true)
      .mockResolvedValue(false);
    mockLifecyclePoll(prView());
    const logger = { info: vi.fn(), warn: vi.fn() };

    const handle = await githubSourceModule.start({
      sourceId: "pr-watch",
      projectId: "api",
      dataDir: "/tmp/spur-data",
      config: { type: "github", intervalMs: 3_600_000, runOnStart: true, emitExisting: false },
      emit: vi.fn(),
      signal: new AbortController().signal,
      logger,
      resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
    });

    handle.runOnStart?.();
    await flushPollCycle();
    expect(isGitWorktreeMock).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logSpurEventMock).not.toHaveBeenCalledWith(
      "/tmp/spur-data",
      expect.objectContaining({ event: "source.poll.dead_worktree" }),
    );
    handle.stop();
  });

  it("keeps retrying a transient poll failure past its backoff window and does not treat it as a dead worktree", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    readReviewSourceSnapshotsMock.mockReturnValue(new Map());
    listSessionsMock.mockReturnValue([makeSession()]);
    ghMock.mockRejectedValue(new Error("gh offline"));
    const logger = { info: vi.fn(), warn: vi.fn() };

    const handle = await githubSourceModule.start({
      sourceId: "pr-watch",
      projectId: "api",
      dataDir: "/tmp/spur-data",
      config: { type: "github", intervalMs: 3_600_000, runOnStart: true, emitExisting: false },
      emit: vi.fn(),
      signal: new AbortController().signal,
      logger,
      resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
    });

    // A non-classified error is retried past its transient backoff window
    // (SESSION_POLL_BACKOFF_BASE_MS = 120_000ms), not on every poll.
    handle.runOnStart?.();
    await flushPollCycle();
    vi.setSystemTime(new Date(Date.now() + 120_001));
    handle.runOnStart?.();
    await flushPollCycle();
    vi.setSystemTime(new Date(Date.now() + 240_001));
    handle.runOnStart?.();
    await flushPollCycle();

    expect(ghMock).toHaveBeenCalledTimes(3);
    expect(logSpurEventMock).not.toHaveBeenCalledWith(
      "/tmp/spur-data",
      expect.objectContaining({ event: "source.poll.dead_worktree" }),
    );
    handle.stop();
  });

  it("does not emit ci_failed when the GitHub rollup is successful with skipped rows", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
    listSessionsMock.mockReturnValue([makeSession()]);
    ghMock
      .mockResolvedValueOnce(
        JSON.stringify({
          number: 42,
          title: "Fix CI alert",
          url: "https://github.com/acme/api/pull/42",
          reviewDecision: null,
          mergeable: "MERGEABLE",
          mergeStateStatus: "CLEAN",
          statusCheckRollup: [
            { name: "workflow", conclusion: "SUCCESS" },
            { name: "skipped job", conclusion: "SKIPPED" },
          ],
        }),
      )
      .mockResolvedValueOnce(
        JSON.stringify([
          { name: "old failed row", state: "FAILURE" },
          { name: "skipped job", state: "SKIPPED" },
          { name: "neutral job", state: "NEUTRAL" },
        ]),
      )
      .mockResolvedValueOnce("[]")
      .mockResolvedValueOnce("[]")
      .mockResolvedValueOnce("[]");
    const emit = vi.fn();

    const handle = await githubSourceModule.start({
      sourceId: "pr-watch",
      projectId: "api",
      dataDir: "/tmp/spur-data",
      config: { type: "github", intervalMs: 60_000, runOnStart: false, emitExisting: false },
      emit,
      signal: new AbortController().signal,
      logger: { info: vi.fn(), warn: vi.fn() },
      resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
    });

    expect(emit).not.toHaveBeenCalledWith("github:ci_failed", expect.anything());
    const snapshot = writeReviewSourceSnapshotMock.mock.calls[0]?.[5] as ReviewSnapshot;
    expect(snapshot.signals.has("ci_failed")).toBe(false);

    handle.stop();
  });

  it("emits an unseen issue comment without recording it seen (consult-only)", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
    listSessionsMock.mockReturnValue([makeSession()]);
    trackSeenComments();
    ghMock.mockResolvedValueOnce(
      JSON.stringify({
        number: 42,
        title: "Fix CI alert",
        url: "https://github.com/acme/api/pull/42",
        reviewDecision: null,
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        statusCheckRollup: [{ name: "workflow", conclusion: "SUCCESS" }],
      }),
    );
    ghMock.mockResolvedValueOnce("[]");
    ghMock.mockResolvedValueOnce("[]");
    ghMock.mockResolvedValueOnce(
      JSON.stringify([{ id: 9001, body: "first pass please", user: { login: "alice" } }]),
    );
    ghMock.mockResolvedValueOnce("[]");

    const emit = vi.fn();
    const handle = await githubSourceModule.start({
      sourceId: "pr-watch",
      projectId: "api",
      dataDir: "/tmp/spur-data",
      config: { type: "github", intervalMs: 60_000, runOnStart: false, emitExisting: false },
      emit,
      signal: new AbortController().signal,
      logger: { info: vi.fn(), warn: vi.fn() },
      resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
    });

    expect(emit).toHaveBeenCalledWith(
      "github:comment",
      expect.objectContaining({
        signals: [expect.objectContaining({ key: "comment:9001" })],
        prUrl: "https://github.com/acme/api/pull/42",
        repo: "acme/api",
      }),
    );
    // Recording seen at generation time dropped the comment from the next snapshot,
    // letting the trigger retry prune() discard it on a busy worker. Dedup is the
    // snapshot's job now, so generation must never mark issue comments seen.
    expect(recordCommentSeenMock).not.toHaveBeenCalled();
    handle.stop();
  });

  it("drops an in-flight poll's results when the source is aborted: no emit, no snapshot write", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
    listSessionsMock.mockReturnValue([makeSession()]);
    trackSeenComments();
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    ghMock.mockImplementation(async (_cwd: string, ...args: string[]) => {
      await gate;
      if (args[0] === "pr" && args[1] === "view") {
        return JSON.stringify({
          number: 42,
          title: "Fix CI alert",
          url: "https://github.com/acme/api/pull/42",
          reviewDecision: null,
          mergeable: "MERGEABLE",
          mergeStateStatus: "CLEAN",
          statusCheckRollup: [{ name: "workflow", conclusion: "SUCCESS" }],
        });
      }
      if (args[1] === "issues/comments") {
        return JSON.stringify([{ id: 9001, body: "first pass please", user: { login: "alice" } }]);
      }
      return "[]";
    });

    const abort = new AbortController();
    const emit = vi.fn();
    const handle = await githubSourceModule.start({
      sourceId: "pr-watch",
      projectId: "api",
      dataDir: "/tmp/spur-data",
      config: { type: "github", intervalMs: 60_000, runOnStart: true, emitExisting: false },
      deferInitialSync: true,
      emit,
      signal: abort.signal,
      logger: { info: vi.fn(), warn: vi.fn() },
      resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
    });
    handle.runOnStart?.();
    await flushPollCycle();
    expect(ghMock).toHaveBeenCalled();

    abort.abort();
    openGate();
    await flushPollCycle();
    await flushPollCycle();

    expect(emit).not.toHaveBeenCalled();
    expect(writeReviewSourceSnapshotMock).not.toHaveBeenCalled();
    handle.stop();
  });

  it("does not re-emit issue comments observed on a previous poll", async () => {
    trackSeenComments(["9001"]);
    readReviewSourceSnapshotsMock.mockReturnValue(
      new Map([
        [
          "api-a1b2",
          storedSnapshot([
            {
              key: "comment:9001",
              kind: "comment" as const,
              text: 'New PR comment from alice: "first pass please"',
            },
          ]),
        ],
      ]),
    );
    listSessionsMock.mockReturnValue([makeSession()]);
    ghMock.mockResolvedValueOnce(
      JSON.stringify({
        number: 42,
        title: "Fix CI alert",
        url: "https://github.com/acme/api/pull/42",
        reviewDecision: null,
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        statusCheckRollup: [{ name: "workflow", conclusion: "SUCCESS" }],
      }),
    );
    ghMock.mockResolvedValueOnce("[]");
    ghMock.mockResolvedValueOnce("[]");
    ghMock.mockResolvedValueOnce(
      JSON.stringify([{ id: 9001, body: "first pass please", user: { login: "alice" } }]),
    );
    ghMock.mockResolvedValueOnce("[]");

    const emit = vi.fn();
    const handle = await githubSourceModule.start({
      sourceId: "pr-watch",
      projectId: "api",
      dataDir: "/tmp/spur-data",
      config: { type: "github", intervalMs: 60_000, runOnStart: false, emitExisting: false },
      emit,
      signal: new AbortController().signal,
      logger: { info: vi.fn(), warn: vi.fn() },
      resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
    });

    expect(recordCommentSeenMock).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalledWith("github:comment", expect.anything());
    handle.stop();
  });

  it("emits only the issue comment absent from the previous snapshot", async () => {
    trackSeenComments();
    readReviewSourceSnapshotsMock.mockReturnValue(
      new Map([
        [
          "api-a1b2",
          storedSnapshot([
            {
              key: "comment:9001",
              kind: "comment" as const,
              text: 'New PR comment from alice: "first pass please"',
            },
          ]),
        ],
      ]),
    );
    listSessionsMock.mockReturnValue([makeSession()]);
    ghMock.mockResolvedValueOnce(
      JSON.stringify({
        number: 42,
        title: "Fix CI alert",
        url: "https://github.com/acme/api/pull/42",
        reviewDecision: null,
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        statusCheckRollup: [{ name: "workflow", conclusion: "SUCCESS" }],
      }),
    );
    ghMock.mockResolvedValueOnce("[]");
    ghMock.mockResolvedValueOnce("[]");
    ghMock.mockResolvedValueOnce(
      JSON.stringify([
        { id: 9001, body: "first pass please", user: { login: "alice" } },
        { id: 9002, body: "second look", user: { login: "bob" } },
      ]),
    );
    ghMock.mockResolvedValueOnce("[]");

    const emit = vi.fn();
    const handle = await githubSourceModule.start({
      sourceId: "pr-watch",
      projectId: "api",
      dataDir: "/tmp/spur-data",
      config: { type: "github", intervalMs: 60_000, runOnStart: false, emitExisting: false },
      emit,
      signal: new AbortController().signal,
      logger: { info: vi.fn(), warn: vi.fn() },
      resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
    });

    expect(recordCommentSeenMock).not.toHaveBeenCalled();
    expect(emit).toHaveBeenCalledWith(
      "github:comment",
      expect.objectContaining({
        signals: [expect.objectContaining({ key: "comment:9002" })],
      }),
    );
    handle.stop();
  });

  it("emits an unseen review comment without recording it (consult-only)", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
    listSessionsMock.mockReturnValue([makeSession()]);
    trackSeenComments();
    ghMock.mockResolvedValueOnce(
      JSON.stringify({
        number: 42,
        title: "Fix CI alert",
        url: "https://github.com/acme/api/pull/42",
        reviewDecision: null,
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        statusCheckRollup: [{ name: "workflow", conclusion: "SUCCESS" }],
      }),
    );
    ghMock.mockResolvedValueOnce("[]");
    ghMock.mockResolvedValueOnce(
      JSON.stringify([
        { id: 7001, body: "tighten this", path: "src/a.ts", line: 12, user: { login: "alice" } },
      ]),
    );
    ghMock.mockResolvedValueOnce("[]");
    ghMock.mockResolvedValueOnce("[]");

    const emit = vi.fn();
    const handle = await githubSourceModule.start({
      sourceId: "pr-watch",
      projectId: "api",
      dataDir: "/tmp/spur-data",
      config: { type: "github", intervalMs: 60_000, runOnStart: false, emitExisting: false },
      emit,
      signal: new AbortController().signal,
      logger: { info: vi.fn(), warn: vi.fn() },
      resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
    });

    expect(emit).toHaveBeenCalledWith(
      "github:comment",
      expect.objectContaining({
        signals: [expect.objectContaining({ key: "review-comment:7001" })],
      }),
    );
    const commentPayload = emit.mock.calls.find((call) => call[0] === "github:comment")?.[1] as
      | { signals: Array<ReviewSignal & { providerThreadTarget?: unknown }> }
      | undefined;
    expect(commentPayload?.signals[0]).not.toHaveProperty("providerThreadTarget");
    expect(recordCommentSeenMock).not.toHaveBeenCalled();
    handle.stop();
  });

  it("suppresses a review comment whose review-comment key is already seen", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map());
    listSessionsMock.mockReturnValue([makeSession()]);
    trackSeenComments(["review-comment:7001"]);
    ghMock.mockResolvedValueOnce(
      JSON.stringify({
        number: 42,
        title: "Fix CI alert",
        url: "https://github.com/acme/api/pull/42",
        reviewDecision: null,
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        statusCheckRollup: [{ name: "workflow", conclusion: "SUCCESS" }],
      }),
    );
    ghMock.mockResolvedValueOnce("[]");
    ghMock.mockResolvedValueOnce(
      JSON.stringify([
        { id: 7001, body: "our own reply", path: "src/a.ts", line: 12, user: { login: "spur" } },
      ]),
    );
    ghMock.mockResolvedValueOnce("[]");
    ghMock.mockResolvedValueOnce("[]");

    const emit = vi.fn();
    const handle = await githubSourceModule.start({
      sourceId: "pr-watch",
      projectId: "api",
      dataDir: "/tmp/spur-data",
      config: { type: "github", intervalMs: 60_000, runOnStart: false, emitExisting: false },
      emit,
      signal: new AbortController().signal,
      logger: { info: vi.fn(), warn: vi.fn() },
      resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
    });

    expect(emit).not.toHaveBeenCalledWith("github:comment", expect.anything());
    expect(recordCommentSeenMock).not.toHaveBeenCalled();
    handle.stop();
  });

  it("unions restore replay with new comments and persists confirmed conflict clearance", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
    listSessionsMock.mockReturnValue([makeSession()]);
    readGitHubMergeConflictRestoreReplayMock.mockReturnValue("restore-1");
    const emit = vi.fn();
    mockLifecyclePoll(
      prView({ mergeable: "CONFLICTING" }),
      JSON.stringify([
        { id: 999, state: "COMMENTED", body: "New actionable review", user: { login: "reviewer" } },
      ]),
    );
    let handle = await startLifecycle(emit);
    expect(emit.mock.calls.filter(([name]) => name === "github:merge_conflict")).toHaveLength(1);
    expect(emit.mock.calls.filter(([name]) => name === "github:comment")).toHaveLength(1);
    const conflict = writeReviewSourceSnapshotMock.mock.calls.at(-1)?.[5] as ReviewSnapshot;
    expect(conflict.mergeConflictClearId).toBeUndefined();
    handle.stop();
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", conflict]]));
    mockLifecyclePoll(prView());
    handle = await startLifecycle(emit);
    const cleared = writeReviewSourceSnapshotMock.mock.calls.at(-1)?.[5] as ReviewSnapshot;
    expect(cleared.mergeConflictClearId).toEqual(expect.any(String));
    handle.stop();
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", cleared]]));
    mockLifecyclePoll(prView({ mergeable: "CONFLICTING" }));
    handle = await startLifecycle(emit);
    expect(
      (writeReviewSourceSnapshotMock.mock.calls.at(-1)?.[5] as ReviewSnapshot).mergeConflictClearId,
    ).toBe(cleared.mergeConflictClearId);
    expect(emit.mock.calls.at(-1)?.[1]).toMatchObject({
      mergeConflictClearId: cleared.mergeConflictClearId,
    });
    handle.stop();
  });

  it.each(["other-owner", "retired", "invalid"] as const)(
    "explicit PR alert owner suppresses nonowner conflict but preserves comments: %s",
    async (state) => {
      readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
      listSessionsMock.mockReturnValue([makeSession()]);
      readPrAlertOwnershipMock.mockReturnValue(
        state === "other-owner"
          ? { state: "owned", sessionId: "api-helper" }
          : state === "retired"
            ? { state, successorSessionId: "api-next", successorWorkspaceId: "api-next" }
            : { state },
      );
      const emit = vi.fn();
      mockLifecyclePoll(
        prView({ mergeable: "CONFLICTING" }),
        JSON.stringify([
          { id: 999, state: "COMMENTED", body: "Actionable review", user: { login: "reviewer" } },
        ]),
      );
      const handle = await startLifecycle(emit);
      expect(emit.mock.calls.filter(([name]) => name === "github:merge_conflict")).toHaveLength(0);
      expect(emit.mock.calls.filter(([name]) => name === "github:comment")).toHaveLength(1);
      const snapshot = writeReviewSourceSnapshotMock.mock.calls.at(-1)?.[5] as ReviewSnapshot;
      expect(snapshot.signals.has("merge_conflict")).toBe(false);
      handle.stop();
    },
  );

  it("explicit PR alert owner emits its own conflict through native source", async () => {
    const owner = makeSession();
    listSessionsMock.mockReturnValue([owner]);
    readPrAlertOwnershipMock.mockReturnValue({ state: "owned", sessionId: owner.id });
    mockLifecyclePoll(prView({ mergeable: "CONFLICTING" }));
    const emit = vi.fn();
    const handle = await startLifecycle(emit);
    expect(emit.mock.calls.filter(([name]) => name === "github:merge_conflict")).toHaveLength(1);
    expect(emit.mock.calls.find(([name]) => name === "github:merge_conflict")?.[1]).toMatchObject({
      sessionId: owner.id,
    });
    const { createSendBatchParser } = await import("../../src/send-batches.js");
    const { allowsPrAlertBatch } = await import("../../src/pr-alert-owner.js");
    const parse = createSendBatchParser("github", "api", "pr-watch");
    const batch = parse(emit.mock.calls.find(([name]) => name === "github:merge_conflict")?.[1]);
    expect(batch).not.toBeNull();
    if (!batch) throw new Error("Missing native source batch");
    expect(allowsPrAlertBatch("/tmp/spur-data", owner, batch.serialize())).toBe(true);
    handle.stop();
  });

  it.each(["owner", "binding"] as const)(
    "explicit PR alert owner changes %s across collection await without stale conflict emission",
    async (change) => {
      const owner = makeSession();
      listSessionsMock.mockReturnValue([owner]);
      readPrAlertOwnershipMock.mockReturnValue({ state: "owned", sessionId: owner.id });
      let release = () => {};
      const barrier = new Promise<void>((resolve) => {
        release = resolve;
      });
      ghMock
        .mockImplementationOnce(async () => {
          await barrier;
          return prView({ mergeable: "CONFLICTING" });
        })
        .mockResolvedValueOnce("[]")
        .mockResolvedValueOnce("[]")
        .mockResolvedValueOnce("[]")
        .mockResolvedValueOnce("[]");
      const emit = vi.fn();
      const started = startLifecycle(emit);
      await vi.waitFor(() => expect(ghMock).toHaveBeenCalled());
      if (change === "owner")
        readPrAlertOwnershipMock.mockReturnValue({
          state: "retired",
          successorSessionId: "api-next",
          successorWorkspaceId: "api-next",
        });
      else
        resolveWorkspaceStateMock.mockReturnValue({
          pr: { number: 43, repo: "acme/api", url: "https://github.com/acme/api/pull/43" },
        });
      release();
      const handle = await started;
      expect(emit.mock.calls.filter(([name]) => name === "github:merge_conflict")).toHaveLength(0);
      const snapshot = writeReviewSourceSnapshotMock.mock.calls.at(-1)?.[5] as ReviewSnapshot;
      expect(snapshot.signals.has("merge_conflict")).toBe(false);
      handle.stop();
    },
  );

  it.each([true, false])(
    "explicit PR alert owner defers unchanged initial signals until binding (CI head=%s)",
    async (head) => {
      const owner = makeUnboundSession();
      listSessionsMock.mockReturnValue([owner]);
      readPrAlertOwnershipMock.mockReturnValue({ state: "owned", sessionId: owner.id });
      resolveWorkspaceStateMock.mockReturnValue({});
      const view = prView({
        mergeable: "CONFLICTING",
        ...(head ? { headRefOid: "head-initial" } : {}),
        statusCheckRollup: [{ name: "test", conclusion: "FAILURE", status: "COMPLETED" }],
      });
      mockLifecyclePoll(view);
      const first = vi.fn();
      let handle = await startLifecycle(first);
      expect(
        first.mock.calls.some(
          ([name]) => name === "github:ci_failed" || name === "github:merge_conflict",
        ),
      ).toBe(false);
      const held = writeReviewSourceSnapshotMock.mock.calls.at(-1)?.[5] as ReviewSnapshot;
      expect(held.signals.has("ci_failed")).toBe(false);
      expect(held.signals.has("merge_conflict")).toBe(false);
      handle.stop();
      readReviewSourceSnapshotsMock.mockReturnValue(new Map([[owner.id, held]]));
      resolveWorkspaceStateMock.mockReturnValue({ pr: makeSession().pr });
      mockLifecyclePoll(view);
      const bound = vi.fn();
      handle = await startLifecycle(bound);
      expect(bound.mock.calls.filter(([name]) => name === "github:merge_conflict")).toHaveLength(1);
      expect(bound.mock.calls.filter(([name]) => name === "github:ci_failed")).toHaveLength(
        head ? 1 : 0,
      );
      handle.stop();
    },
  );

  it("explicit PR alert owner rechecks unchanged active signals once after an actual owner return", async () => {
    const owner = makeSession({ status: "stopped", stopReason: "stale_timeout" });
    listSessionsMock.mockReturnValue([owner]);
    readPrAlertOwnershipMock.mockReturnValue({ state: "owned", sessionId: owner.id });
    const view = prView({
      mergeable: "CONFLICTING",
      headRefOid: "same-head",
      statusCheckRollup: [{ name: "test", conclusion: "FAILURE", status: "COMPLETED" }],
    });
    mockLifecyclePoll(view);
    let handle = await startLifecycle(vi.fn());
    handle.stop();
    const baseline = writeReviewSourceSnapshotMock.mock.calls.at(-1)?.[5] as ReviewSnapshot;
    expect(baseline.signals.has("ci_failed")).toBe(true);
    expect(baseline.signals.has("merge_conflict")).toBe(true);
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([[owner.id, baseline]]));
    readPrAlertOwnershipMock.mockReturnValue({
      state: "owned",
      sessionId: owner.id,
      ownerRollbackId: "api-failed",
    });
    resolveWorkspaceStateMock.mockReturnValue({});
    mockLifecyclePoll(view);
    handle = await startLifecycle(vi.fn());
    handle.stop();
    const held = writeReviewSourceSnapshotMock.mock.calls.at(-1)?.[5] as ReviewSnapshot;
    expect(held.ownerRollbackId).toBeUndefined();
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([[owner.id, held]]));
    resolveWorkspaceStateMock.mockReturnValue({ pr: owner.pr });
    mockLifecyclePoll(view);
    const returned = vi.fn();
    handle = await startLifecycle(returned);
    handle.stop();
    const replay = returned.mock.calls.filter(
      ([name]) => name === "github:ci_failed" || name === "github:merge_conflict",
    );
    expect(replay.map(([name]) => name).sort()).toEqual([
      "github:ci_failed",
      "github:merge_conflict",
    ]);
    const observed = writeReviewSourceSnapshotMock.mock.calls.at(-1)?.[5] as ReviewSnapshot;
    expect(observed.ownerRollbackId).toBe("api-failed");
    expect(observed.signals).toEqual(baseline.signals);
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([[owner.id, observed]]));
    mockLifecyclePoll(view);
    const restarted = vi.fn();
    handle = await startLifecycle(restarted);
    handle.stop();
    expect(
      restarted.mock.calls.some(
        ([name]) => name === "github:ci_failed" || name === "github:merge_conflict",
      ),
    ).toBe(false);
  });

  const conflictSignal = (extra: Partial<ReviewSignal> = {}): ReviewSignal => ({
    key: "merge_conflict",
    kind: "merge_conflict",
    text: "Merge conflicts are blocking this PR.",
    ...extra,
  });
  const lastSnapshot = (): StoredReviewSnapshot =>
    writeReviewSourceSnapshotMock.mock.calls.at(-1)?.[5] as StoredReviewSnapshot;
  const conflictEmits = (emit: ReturnType<typeof vi.fn>) =>
    emit.mock.calls.filter(([name]) => name === "github:merge_conflict");
  const baseTip = (oid: string) => ({ baseRef: { target: { oid } } });

  describe("merge conflict detection", () => {
    const unknownView = { mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN" };
    const recheckView = (overrides: Record<string, unknown>) => JSON.stringify(overrides);
    const recheckCalls = () =>
      ghMock.mock.calls.filter(
        (call) => call[1] === "pr" && call[2] === "view" && call[3] === "42",
      );

    it("emits a conflict present at the first observation without emitExisting", async () => {
      readReviewSourceSnapshotsMock.mockReturnValue(new Map());
      listSessionsMock.mockReturnValue([makeSession()]);
      mockLifecyclePoll(prView({ mergeable: "CONFLICTING", headRefOid: "h1", ...baseTip("b1") }));
      const emit = vi.fn();
      const handle = await startLifecycle(emit);
      expect(conflictEmits(emit)).toHaveLength(1);
      expect(lastSnapshot().signals.get("merge_conflict")).toMatchObject({
        changeKey: "h1:b1",
        revision: "h1:b1",
      });
      handle.stop();
    });

    it("emits nothing for a conflict already in the persisted snapshot (restart)", async () => {
      readReviewSourceSnapshotsMock.mockReturnValue(
        new Map([
          ["api-a1b2", storedSnapshot([conflictSignal({ revision: "h1:b1", changeKey: "h1:b1" })])],
        ]),
      );
      listSessionsMock.mockReturnValue([makeSession()]);
      mockLifecyclePoll(prView({ mergeable: "CONFLICTING", headRefOid: "h1", ...baseTip("b1") }));
      const emit = vi.fn();
      const handle = await startLifecycle(emit);
      expect(conflictEmits(emit)).toHaveLength(0);
      handle.stop();
    });

    const replayRevisions = async (restoreIds: string[]): Promise<unknown[]> => {
      const stored = conflictSignal({ revision: "h1:b1", changeKey: "h1:b1" });
      readReviewSourceSnapshotsMock.mockReturnValue(
        new Map([["api-a1b2", storedSnapshot([stored])]]),
      );
      listSessionsMock.mockReturnValue([makeSession()]);
      const emit = vi.fn();
      const revisions: unknown[] = [];
      for (const restoreId of restoreIds) {
        readGitHubMergeConflictRestoreReplayMock.mockReturnValue(restoreId);
        mockLifecyclePoll(prView({ mergeable: "CONFLICTING", headRefOid: "h1", ...baseTip("b1") }));
        const handle = await startLifecycle(emit);
        const [, data] = conflictEmits(emit).at(-1) ?? [];
        const signal = (data as { signals: ReviewSignal[] }).signals[0];
        expect(signal?.changeKey).toBe("h1:b1");
        expect(signal?.revision).toBe(`h1:b1:restore:${restoreId}`);
        revisions.push(signal?.revision);
        expect(lastSnapshot().signals.get("merge_conflict")).toEqual(stored);
        handle.stop();
      }
      return revisions;
    };

    it("replays a persisted conflict on each restore with that restore's revision", async () => {
      const revisions = await replayRevisions(["restore-1", "restore-2"]);
      expect(new Set(revisions).size).toBe(2);
    });

    it("keeps the replay revision stable when the restore marker outlives its emit", async () => {
      // Same revision lets auto-ping (head, base, revision) dedupe drop the repeat.
      const revisions = await replayRevisions(["restore-1", "restore-1"]);
      expect(new Set(revisions).size).toBe(1);
    });

    it("rechecks UNKNOWN mergeability once and emits the settled conflict", async () => {
      readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
      listSessionsMock.mockReturnValue([makeSession()]);
      mockLifecyclePoll(prView({ ...unknownView, headRefOid: "h1", ...baseTip("b1") }));
      ghMock.mockResolvedValueOnce(
        recheckView({ mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" }),
      );
      const emit = vi.fn();
      const handle = await startLifecycle(emit);
      expect(recheckCalls()).toHaveLength(1);
      expect(conflictEmits(emit)).toHaveLength(1);
      handle.stop();
    });

    it("holds the prior conflict and its clear id while mergeability stays UNKNOWN", async () => {
      const clearId = "11111111-1111-4111-8111-111111111111";
      const held = conflictSignal({ revision: "h1:b1", changeKey: "h1:b1" });
      readReviewSourceSnapshotsMock.mockReturnValue(
        new Map([["api-a1b2", { ...storedSnapshot([held]), mergeConflictClearId: clearId }]]),
      );
      listSessionsMock.mockReturnValue([makeSession()]);
      const emit = vi.fn();
      let snapshot: ReviewSnapshot | undefined;
      for (let poll = 0; poll < 5; poll += 1) {
        mockLifecyclePoll(prView({ ...unknownView, headRefOid: "h1", ...baseTip("b1") }));
        ghMock.mockResolvedValueOnce(recheckView(unknownView));
        const handle = await startLifecycle(emit);
        snapshot = lastSnapshot();
        readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", snapshot]]));
        handle.stop();
      }
      expect(conflictEmits(emit)).toHaveLength(0);
      expect(snapshot?.signals.get("merge_conflict")).toEqual(held);
      expect(snapshot?.mergeConflictClearId).toBe(clearId);
    });

    it("emits again for an unchanged conflict text on a new head or base commit", async () => {
      readReviewSourceSnapshotsMock.mockReturnValue(
        new Map([
          ["api-a1b2", storedSnapshot([conflictSignal({ revision: "h1:b1", changeKey: "h1:b1" })])],
        ]),
      );
      listSessionsMock.mockReturnValue([makeSession()]);
      mockLifecyclePoll(prView({ mergeable: "CONFLICTING", headRefOid: "h2", ...baseTip("b1") }));
      const emit = vi.fn();
      const handle = await startLifecycle(emit);
      expect(conflictEmits(emit)).toHaveLength(1);
      expect(lastSnapshot().signals.get("merge_conflict")?.revision).toBe("h2:b1");
      handle.stop();
    });

    it("keys the conflict on the base branch tip, so a base-only push emits once", async () => {
      readReviewSourceSnapshotsMock.mockReturnValue(
        new Map([
          ["api-a1b2", storedSnapshot([conflictSignal({ revision: "h1:b1", changeKey: "h1:b1" })])],
        ]),
      );
      listSessionsMock.mockReturnValue([makeSession()]);
      // baseRefOid lags at the merge-base; only baseRef.target.oid moves.
      const view = prView({
        mergeable: "CONFLICTING",
        headRefOid: "h1",
        baseRefOid: "b1",
        ...baseTip("b2"),
      });
      mockLifecyclePoll(view);
      const emit = vi.fn();
      const handle = await startLifecycle(emit);
      expect(conflictEmits(emit)).toHaveLength(1);
      expect(lastSnapshot().signals.get("merge_conflict")?.changeKey).toBe("h1:b2");
      handle.stop();
      readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", lastSnapshot()]]));
      mockLifecyclePoll(view);
      const again = vi.fn();
      const next = await startLifecycle(again);
      expect(conflictEmits(again)).toHaveLength(0);
      next.stop();
    });

    it("adopts a revision on a legacy snapshot with the same text without emitting", async () => {
      readReviewSourceSnapshotsMock.mockReturnValue(
        new Map([["api-a1b2", storedSnapshot([conflictSignal()])]]),
      );
      listSessionsMock.mockReturnValue([makeSession()]);
      mockLifecyclePoll(prView({ mergeable: "CONFLICTING", headRefOid: "h1", ...baseTip("b1") }));
      const emit = vi.fn();
      const handle = await startLifecycle(emit);
      expect(conflictEmits(emit)).toHaveLength(0);
      expect(lastSnapshot().signals.get("merge_conflict")?.revision).toBe("h1:b1");
      handle.stop();
    });
  });

  describe("out of date detection", () => {
    const outSignal = (extra: Partial<ReviewSignal> = {}): ReviewSignal => ({
      key: "out_of_date",
      kind: "out_of_date",
      text: "PR branch is behind its base branch and must be updated before merge.",
      ...extra,
    });
    const lastSnapshot = (): ReviewSnapshot =>
      writeReviewSourceSnapshotMock.mock.calls.at(-1)?.[5] as ReviewSnapshot;
    const outEmits = (emit: ReturnType<typeof vi.fn>) =>
      emit.mock.calls.filter(([name]) => name === "github:out_of_date");
    const baseTip = (oid: string) => ({ baseRef: { target: { oid } } });
    const behind = (head: string, base: string) =>
      prView({ mergeStateStatus: "BEHIND", headRefOid: head, ...baseTip(base) });
    const persisted = (signals: ReviewSignal[]) => {
      readReviewSourceSnapshotsMock.mockReturnValue(
        new Map([["api-a1b2", storedSnapshot(signals)]]),
      );
      listSessionsMock.mockReturnValue([makeSession()]);
    };
    const stored = () => outSignal({ revision: "h1", changeKey: "h1" });

    it("emits at the first observation keyed on the head commit", async () => {
      readReviewSourceSnapshotsMock.mockReturnValue(new Map());
      listSessionsMock.mockReturnValue([makeSession()]);
      mockLifecyclePoll(behind("h1", "b1"));
      const emit = vi.fn();
      const handle = await startLifecycle(emit);
      expect(outEmits(emit)).toHaveLength(1);
      expect(lastSnapshot().signals.get("out_of_date")).toMatchObject({
        changeKey: "h1",
        revision: "h1",
      });
      handle.stop();
    });

    it("emits nothing for a persisted signal (restart)", async () => {
      persisted([stored()]);
      mockLifecyclePoll(behind("h1", "b1"));
      const emit = vi.fn();
      const handle = await startLifecycle(emit);
      expect(outEmits(emit)).toHaveLength(0);
      handle.stop();
    });

    it("does not re-emit when only the base moves", async () => {
      persisted([stored()]);
      const emit = vi.fn();
      for (const base of ["b2", "b3"]) {
        mockLifecyclePoll(behind("h1", base));
        const handle = await startLifecycle(emit);
        readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", lastSnapshot()]]));
        handle.stop();
      }
      expect(outEmits(emit)).toHaveLength(0);
    });

    it("emits once for a new head that is still behind", async () => {
      persisted([stored()]);
      mockLifecyclePoll(behind("h2", "b1"));
      const emit = vi.fn();
      const handle = await startLifecycle(emit);
      expect(outEmits(emit)).toHaveLength(1);
      expect(lastSnapshot().signals.get("out_of_date")?.revision).toBe("h2");
      handle.stop();
    });

    it.each([
      ["DIRTY", "CONFLICTING", "DIRTY"],
      ["BEHIND", "CONFLICTING", "BEHIND"],
    ])("conflict wins over out of date (%s)", async (_label, mergeable, mergeStateStatus) => {
      persisted([]);
      mockLifecyclePoll(prView({ mergeable, mergeStateStatus, headRefOid: "h1" }));
      const emit = vi.fn();
      const handle = await startLifecycle(emit);
      expect(emit.mock.calls.filter(([name]) => name === "github:merge_conflict")).toHaveLength(1);
      expect(outEmits(emit)).toHaveLength(0);
      expect(lastSnapshot().signals.has("out_of_date")).toBe(false);
      handle.stop();
    });

    it("holds the prior signal while mergeability is UNKNOWN", async () => {
      persisted([stored()]);
      const unknown = { mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN" };
      mockLifecyclePoll(prView({ ...unknown, headRefOid: "h1" }));
      ghMock.mockResolvedValueOnce(JSON.stringify(unknown));
      const emit = vi.fn();
      const first = await startLifecycle(emit);
      expect(lastSnapshot().signals.get("out_of_date")).toEqual(stored());
      readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", lastSnapshot()]]));
      first.stop();
      mockLifecyclePoll(behind("h1", "b1"));
      const second = await startLifecycle(emit);
      expect(outEmits(emit)).toHaveLength(0);
      second.stop();
    });

    it("never mints out of date beside a held conflict while UNKNOWN", async () => {
      persisted([
        {
          key: "merge_conflict",
          kind: "merge_conflict",
          text: "Merge conflicts are blocking this PR.",
          revision: "h1:b1",
          changeKey: "h1:b1",
        },
      ]);
      const view = { mergeable: "UNKNOWN", mergeStateStatus: "BEHIND", headRefOid: "h1" };
      mockLifecyclePoll(prView({ ...view, ...baseTip("b1") }));
      ghMock.mockResolvedValueOnce(
        JSON.stringify({ mergeable: "UNKNOWN", mergeStateStatus: "BEHIND" }),
      );
      const emit = vi.fn();
      const handle = await startLifecycle(emit);
      expect(outEmits(emit)).toHaveLength(0);
      expect(lastSnapshot().signals.has("merge_conflict")).toBe(true);
      expect(lastSnapshot().signals.has("out_of_date")).toBe(false);
      handle.stop();
    });

    it("ignores a closed PR", async () => {
      persisted([]);
      mockLifecyclePoll(prView({ state: "MERGED", mergeStateStatus: "BEHIND", headRefOid: "h1" }));
      const emit = vi.fn();
      const handle = await startLifecycle(emit);
      expect(outEmits(emit)).toHaveLength(0);
      expect(lastSnapshot().signals.has("out_of_date")).toBe(false);
      handle.stop();
    });

    it("suppresses out of date for a non-owner session", async () => {
      persisted([]);
      readPrAlertOwnershipMock.mockReturnValue({ state: "owned", sessionId: "api-helper" });
      mockLifecyclePoll(behind("h1", "b1"));
      const emit = vi.fn();
      const handle = await startLifecycle(emit);
      expect(outEmits(emit)).toHaveLength(0);
      expect(lastSnapshot().signals.has("out_of_date")).toBe(false);
      handle.stop();
    });
  });

  describe("CI run identity", () => {
    it("carries the head commit and failing check names on ci_failed", async () => {
      readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
      listSessionsMock.mockReturnValue([makeSession()]);
      ghMock
        .mockResolvedValueOnce(
          prView({
            headRefOid: "head-1",
            baseRefOid: "base-1",
            statusCheckRollup: [
              {
                name: "build",
                conclusion: "FAILURE",
                status: "COMPLETED",
                detailsUrl: "https://github.com/acme/api/actions/runs/9/job/91",
              },
              {
                context: "lint",
                state: "FAILURE",
                createdAt: "2026-01-01T00:00:00Z",
              },
            ],
          }),
        )
        .mockResolvedValueOnce("[]")
        .mockResolvedValueOnce("[]")
        .mockResolvedValueOnce("[]")
        .mockResolvedValueOnce("[]");
      const emit = vi.fn();
      const handle = await startLifecycle(emit);
      const signal = (
        writeReviewSourceSnapshotMock.mock.calls.at(-1)?.[5] as ReviewSnapshot
      ).signals.get("ci_failed");
      expect(signal?.changeKey).toBe("head-1");
      expect(signal?.ciRun?.head).toBe("head-1");
      expect(signal?.ciRun?.checks).toEqual(["build", "lint"]);
      expect(signal?.revision).toBe("head-1:build,lint");
      handle.stop();
    });

    describe("first observation", () => {
      const failingView = () =>
        prView({
          headRefOid: "head-1",
          baseRefOid: "base-1",
          statusCheckRollup: [{ name: "build", conclusion: "FAILURE", status: "COMPLETED" }],
        });
      const ciEmits = (emit: ReturnType<typeof vi.fn>) =>
        emit.mock.calls.filter(([name]) => name === "github:ci_failed");

      it("emits failing CI present at the first observation without emitExisting", async () => {
        readReviewSourceSnapshotsMock.mockReturnValue(new Map());
        listSessionsMock.mockReturnValue([makeSession()]);
        mockLifecyclePoll(failingView());
        const emit = vi.fn();
        const handle = await startLifecycle(emit);
        expect(ciEmits(emit)).toHaveLength(1);
        handle.stop();
      });

      it("does not emit first-observation failing CI without a head commit", async () => {
        readReviewSourceSnapshotsMock.mockReturnValue(new Map());
        listSessionsMock.mockReturnValue([makeSession()]);
        mockLifecyclePoll(
          prView({
            headRefOid: "",
            baseRefOid: "base-1",
            statusCheckRollup: [{ name: "build", conclusion: "FAILURE", status: "COMPLETED" }],
          }),
        );
        const emit = vi.fn();
        const handle = await startLifecycle(emit);
        expect(ciEmits(emit)).toHaveLength(0);
        handle.stop();
      });

      it("emits nothing for failing CI already in the persisted snapshot (restart)", async () => {
        readReviewSourceSnapshotsMock.mockReturnValue(new Map());
        listSessionsMock.mockReturnValue([makeSession()]);
        mockLifecyclePoll(failingView());
        const first = await startLifecycle(vi.fn());
        const persisted = writeReviewSourceSnapshotMock.mock.calls.at(-1)?.[5] as ReviewSnapshot;
        first.stop();
        readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", persisted]]));
        mockLifecyclePoll(failingView());
        const emit = vi.fn();
        const handle = await startLifecycle(emit);
        expect(ciEmits(emit)).toHaveLength(0);
        handle.stop();
      });

      it("emits nothing for a legacy snapshot with the same failing text", async () => {
        readReviewSourceSnapshotsMock.mockReturnValue(new Map());
        listSessionsMock.mockReturnValue([makeSession()]);
        mockLifecyclePoll(failingView());
        const first = await startLifecycle(vi.fn());
        const persisted = writeReviewSourceSnapshotMock.mock.calls.at(-1)?.[5] as ReviewSnapshot;
        first.stop();
        const current = persisted.signals.get("ci_failed");
        if (!current) throw new Error("expected ci_failed signal");
        const { revision: _revision, changeKey: _changeKey, ciRun: _ciRun, ...legacy } = current;
        readReviewSourceSnapshotsMock.mockReturnValue(
          new Map([["api-a1b2", storedSnapshot([legacy])]]),
        );
        mockLifecyclePoll(failingView());
        const emit = vi.fn();
        const handle = await startLifecycle(emit);
        expect(ciEmits(emit)).toHaveLength(0);
        handle.stop();
      });
    });

    it("keeps the revision when the same failing check is re-created with a new job id", async () => {
      const failing = (url: string) =>
        prView({
          headRefOid: "head-1",
          baseRefOid: "base-1",
          statusCheckRollup: [
            { name: "build", conclusion: "FAILURE", status: "COMPLETED", detailsUrl: url },
          ],
        });
      listSessionsMock.mockReturnValue([makeSession()]);
      const emit = vi.fn();
      let previous = storedSnapshot([]);
      const revisions: Array<string | undefined> = [];
      for (const url of [
        "https://x/runs/1/job/1",
        "https://x/runs/1/job/1",
        "https://x/runs/1/job/2",
      ]) {
        readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", previous]]));
        mockLifecyclePoll(failing(url));
        const handle = await startLifecycle(emit);
        previous = writeReviewSourceSnapshotMock.mock.calls.at(-1)?.[5] as ReviewSnapshot;
        revisions.push(previous.signals.get("ci_failed")?.revision);
        handle.stop();
      }
      expect(revisions[0]).toBe(revisions[1]);
      expect(revisions[2]).toBe(revisions[1]);
      expect(emit.mock.calls.filter(([name]) => name === "github:ci_failed")).toHaveLength(1);
    });

    describe("base moves under an unchanged head", () => {
      const dirty = (base: string) =>
        prView({ mergeable: "CONFLICTING", headRefOid: "h1", ...baseTip(base) });

      it("emits once when the base tip moves under an unchanged head (CLEAN -> DIRTY)", async () => {
        readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
        listSessionsMock.mockReturnValue([makeSession()]);
        mockLifecyclePoll(prView({ headRefOid: "h1", ...baseTip("b1") }));
        const emit = vi.fn();
        const handle = await startRepollable(emit);
        handle.runOnStart?.();
        await flushPollCycle();
        expect(conflictEmits(emit)).toHaveLength(0);

        mockLifecyclePoll(dirty("b2"));
        handle.runOnStart?.();
        await flushPollCycle();
        expect(conflictEmits(emit)).toHaveLength(1);
        expect(lastSnapshot().signals.get("merge_conflict")?.revision).toBe("h1:b2");

        mockLifecyclePoll(dirty("b2"));
        handle.runOnStart?.();
        await flushPollCycle();
        expect(conflictEmits(emit)).toHaveLength(1);
        handle.stop();
      });

      it("does not re-emit after restart at the same head and base tip", async () => {
        readReviewSourceSnapshotsMock.mockReturnValue(
          new Map([
            [
              "api-a1b2",
              storedSnapshot([conflictSignal({ revision: "h1:b2", changeKey: "h1:b2" })]),
            ],
          ]),
        );
        listSessionsMock.mockReturnValue([makeSession()]);
        mockLifecyclePoll(dirty("b2"));
        const emit = vi.fn();
        const handle = await startLifecycle(emit);
        expect(conflictEmits(emit)).toHaveLength(0);
        handle.stop();
      });
    });

    describe("ownership through the live worktree branch", () => {
      const LIVE = "feature/native-pr-binding";
      const GATED = [
        "github:merge_conflict",
        "github:changes_requested",
        "github:ci_failed",
        "github:out_of_date",
      ];
      const dirtyView = (extra: Record<string, unknown> = {}) =>
        prView({ mergeable: "CONFLICTING", headRefOid: "h1", ...baseTip("b1"), ...extra });
      const emitsFor = (emit: ReturnType<typeof vi.fn>, name: string, sessionId = "api-a1b2") =>
        emit.mock.calls.filter(
          ([emitted, data]) =>
            emitted === name && (data as { sessionId?: string }).sessionId === sessionId,
        );
      const gatedEmits = (emit: ReturnType<typeof vi.fn>, sessionId = "api-a1b2") =>
        GATED.flatMap((name) => emitsFor(emit, name, sessionId));
      const spawnNamed = () => makeSession({ branch: "feature/spawn-name" });
      const repoll = async (
        handle: Awaited<ReturnType<typeof startRepollable>>,
        view: string,
        liveBranch: string | Error,
      ) => {
        if (liveBranch instanceof Error) readCurrentBranchMock.mockRejectedValue(liveBranch);
        else readCurrentBranchMock.mockResolvedValue(liveBranch);
        mockLifecyclePoll(view);
        handle.runOnStart?.();
        await flushPollCycle();
      };
      const emptyFor = (...ids: string[]) =>
        new Map(ids.map((id) => [id, storedSnapshot([])] as const));

      it("emits the conflict for a session whose live branch is the PR head", async () => {
        readReviewSourceSnapshotsMock.mockReturnValue(emptyFor("api-a1b2"));
        listSessionsMock.mockReturnValue([spawnNamed()]);
        readCurrentBranchMock.mockResolvedValue(LIVE);
        mockLifecyclePoll(dirtyView());
        const emit = vi.fn();
        const handle = await startLifecycle(emit);
        expect(conflictEmits(emit)).toHaveLength(1);
        expect(readBranchPushUrlMock).toHaveBeenCalledWith("/tmp/spur-worktrees/api-a1b2", LIVE);
        handle.stop();
      });

      it("skips the live-branch read when the spawn branch is the PR head", async () => {
        readReviewSourceSnapshotsMock.mockReturnValue(emptyFor("api-a1b2"));
        listSessionsMock.mockReturnValue([makeSession()]);
        mockLifecyclePoll(dirtyView());
        const emit = vi.fn();
        const handle = await startLifecycle(emit);
        expect(conflictEmits(emit)).toHaveLength(1);
        expect(readCurrentBranchMock).not.toHaveBeenCalled();
        handle.stop();
      });

      it.each([
        ["a read-only shared-checkout reviewer", { worktree: false, restrictWrites: true }],
        ["a writable worktree:false session", { worktree: false }],
      ])("keeps %s unowned when the checkout is on the PR head", async (_name, flags) => {
        const reviewer = makeSession({
          id: "review-x",
          workspaceId: "review-x",
          branch: "feature/spawn-other",
          branchSource: "shared_workspace",
          worktreePath: "/tmp/spur-worktrees/review-x",
          ...flags,
        });
        readReviewSourceSnapshotsMock.mockReturnValue(emptyFor("api-a1b2", "review-x"));
        listSessionsMock.mockReturnValue([makeSession(), reviewer]);
        readCurrentBranchMock.mockResolvedValue(LIVE);
        mockLifecyclePoll(dirtyView({ reviewDecision: "CHANGES_REQUESTED" }));
        const emit = vi.fn();
        const handle = await startLifecycle(emit);
        expect(emitsFor(emit, "github:merge_conflict")).toHaveLength(1);
        expect(emitsFor(emit, "github:changes_requested")).toHaveLength(1);
        expect(gatedEmits(emit, "review-x")).toHaveLength(0);
        expect(readCurrentBranchMock).not.toHaveBeenCalled();
        handle.stop();
      });

      it.each([false, true])(
        "does not hand a writable worktree member's ownership to a read-only one (read-only first: %s)",
        async (readOnlyFirst) => {
          const shared = {
            worktree: true,
            branch: "feature/spawn",
            worktreePath: "/tmp/spur-worktrees/shared",
          };
          const writable = makeSession({ id: "w", workspaceId: "w", ...shared });
          const readOnly = makeSession({
            id: "r",
            workspaceId: "r",
            restrictWrites: true,
            ...shared,
          });
          readReviewSourceSnapshotsMock.mockReturnValue(emptyFor("w", "r"));
          listSessionsMock.mockReturnValue(
            readOnlyFirst ? [readOnly, writable] : [writable, readOnly],
          );
          readCurrentBranchMock.mockResolvedValue(LIVE);
          mockLifecyclePoll(dirtyView({ reviewDecision: "CHANGES_REQUESTED" }));
          const emit = vi.fn();
          const handle = await startLifecycle(emit);
          expect(emitsFor(emit, "github:merge_conflict", "w")).toHaveLength(1);
          expect(emitsFor(emit, "github:changes_requested", "w")).toHaveLength(1);
          expect(gatedEmits(emit, "r")).toHaveLength(0);
          handle.stop();
        },
      );

      describe.each([
        ["detached HEAD", "HEAD"],
        ["another branch", "main"],
        ["an unreadable worktree", new Error("missing worktree")],
      ])("while ownership is unproven (%s)", (_name, away) => {
        it("holds owner-gated signals across the gap", async () => {
          readReviewSourceSnapshotsMock.mockReturnValue(emptyFor("api-a1b2"));
          listSessionsMock.mockReturnValue([spawnNamed()]);
          readCurrentBranchMock.mockResolvedValue(LIVE);
          mockLifecyclePoll(prView({ reviewDecision: "CHANGES_REQUESTED" }));
          const emit = vi.fn();
          const handle = await startRepollable(emit);
          handle.runOnStart?.();
          await flushPollCycle();
          expect(emitsFor(emit, "github:changes_requested")).toHaveLength(1);

          await repoll(handle, prView({ reviewDecision: "CHANGES_REQUESTED" }), away);
          expect(lastSnapshot().signals.has("changes_requested")).toBe(true);
          await repoll(handle, prView({ reviewDecision: "CHANGES_REQUESTED" }), LIVE);
          expect(emitsFor(emit, "github:changes_requested")).toHaveLength(1);
          handle.stop();
        });
      });

      it("holds across restart while detached and stays silent once back on the head", async () => {
        const held = [
          conflictSignal({ revision: "h1:b1", changeKey: "h1:b1" }),
          {
            key: "changes_requested",
            kind: "changes_requested",
            text: "Changes requested in review.",
          } satisfies ReviewSignal,
        ];
        readReviewSourceSnapshotsMock.mockReturnValue(
          new Map([["api-a1b2", storedSnapshot(held)]]),
        );
        listSessionsMock.mockReturnValue([spawnNamed()]);
        readCurrentBranchMock.mockResolvedValue("HEAD");
        const view = dirtyView({ reviewDecision: "CHANGES_REQUESTED" });
        mockLifecyclePoll(view);
        const emit = vi.fn();
        const handle = await startRepollable(emit);
        handle.runOnStart?.();
        await flushPollCycle();
        expect(gatedEmits(emit)).toHaveLength(0);
        expect([...lastSnapshot().signals.keys()]).toEqual(
          expect.arrayContaining(["merge_conflict", "changes_requested"]),
        );

        await repoll(handle, view, LIVE);
        expect(gatedEmits(emit)).toHaveLength(0);
        handle.stop();
      });

      it("drops a held conflict that clears while detached", async () => {
        readReviewSourceSnapshotsMock.mockReturnValue(emptyFor("api-a1b2"));
        listSessionsMock.mockReturnValue([spawnNamed()]);
        readCurrentBranchMock.mockResolvedValue(LIVE);
        mockLifecyclePoll(dirtyView());
        const emit = vi.fn();
        const handle = await startRepollable(emit);
        handle.runOnStart?.();
        await flushPollCycle();
        expect(conflictEmits(emit)).toHaveLength(1);
        const clearIdBefore = lastSnapshot().mergeConflictClearId;

        await repoll(handle, prView({ headRefOid: "h1", ...baseTip("b1") }), "HEAD");
        expect(lastSnapshot().signals.has("merge_conflict")).toBe(false);
        expect(lastSnapshot().mergeConflictClearId).toBeDefined();
        expect(lastSnapshot().mergeConflictClearId).not.toBe(clearIdBefore);
        await repoll(handle, prView({ headRefOid: "h1", ...baseTip("b1") }), LIVE);
        expect(gatedEmits(emit)).toHaveLength(1);
        handle.stop();
      });

      it("drops a held conflict whose revision moved while detached, then emits once", async () => {
        readReviewSourceSnapshotsMock.mockReturnValue(emptyFor("api-a1b2"));
        listSessionsMock.mockReturnValue([spawnNamed()]);
        readCurrentBranchMock.mockResolvedValue(LIVE);
        mockLifecyclePoll(dirtyView());
        const emit = vi.fn();
        const handle = await startRepollable(emit);
        handle.runOnStart?.();
        await flushPollCycle();
        expect(conflictEmits(emit)).toHaveLength(1);

        const moved = prView({ mergeable: "CONFLICTING", headRefOid: "h1", ...baseTip("b2") });
        await repoll(handle, moved, "HEAD");
        expect(lastSnapshot().signals.has("merge_conflict")).toBe(false);
        expect(conflictEmits(emit)).toHaveLength(1);
        await repoll(handle, moved, LIVE);
        expect(conflictEmits(emit)).toHaveLength(2);
        expect(lastSnapshot().signals.get("merge_conflict")?.revision).toBe("h1:b2");
        handle.stop();
      });

      describe("restore replay and owner rollback while unproven", () => {
        const heldConflict = () =>
          new Map([
            [
              "api-a1b2",
              storedSnapshot([conflictSignal({ revision: "h1:b1", changeKey: "h1:b1" })]),
            ],
          ]);
        const clean = () => prView({ headRefOid: "h1", ...baseTip("b1") });

        it("defers restore replay of a held conflict until ownership is proven", async () => {
          readReviewSourceSnapshotsMock.mockReturnValue(heldConflict());
          readGitHubMergeConflictRestoreReplayMock.mockReturnValue("restore-1");
          listSessionsMock.mockReturnValue([spawnNamed()]);
          readCurrentBranchMock.mockResolvedValue("HEAD");
          mockLifecyclePoll(dirtyView());
          const emit = vi.fn();
          const handle = await startRepollable(emit);
          handle.runOnStart?.();
          await flushPollCycle();
          expect(conflictEmits(emit)).toHaveLength(0);
          expect(clearGitHubMergeConflictRestoreReplayMock).not.toHaveBeenCalled();

          await repoll(handle, dirtyView(), LIVE);
          const replays = conflictEmits(emit);
          expect(replays).toHaveLength(1);
          expect((replays[0]?.[1] as { signals: ReviewSignal[] }).signals[0]?.revision).toBe(
            "h1:b1:restore:restore-1",
          );
          expect(clearGitHubMergeConflictRestoreReplayMock).toHaveBeenCalledTimes(1);
          handle.stop();
        });

        it("keeps the marker through a detached clear, then clears it silently once proven", async () => {
          readReviewSourceSnapshotsMock.mockReturnValue(heldConflict());
          readGitHubMergeConflictRestoreReplayMock.mockReturnValue("restore-1");
          listSessionsMock.mockReturnValue([spawnNamed()]);
          readCurrentBranchMock.mockResolvedValue("HEAD");
          mockLifecyclePoll(clean());
          const emit = vi.fn();
          const handle = await startRepollable(emit);
          handle.runOnStart?.();
          await flushPollCycle();
          expect(lastSnapshot().signals.has("merge_conflict")).toBe(false);
          expect(gatedEmits(emit)).toHaveLength(0);
          expect(clearGitHubMergeConflictRestoreReplayMock).not.toHaveBeenCalled();

          await repoll(handle, clean(), LIVE);
          expect(gatedEmits(emit)).toHaveLength(0);
          expect(clearGitHubMergeConflictRestoreReplayMock).toHaveBeenCalledTimes(1);
          handle.stop();
        });

        it("does not promote held alerts on owner rollback while unproven", async () => {
          const session = spawnNamed();
          readReviewSourceSnapshotsMock.mockReturnValue(heldConflict());
          listSessionsMock.mockReturnValue([session]);
          readPrAlertOwnershipMock.mockReturnValue({
            state: "owned",
            sessionId: session.id,
            ownerRollbackId: "rb-1",
          });
          readCurrentBranchMock.mockResolvedValue("HEAD");
          mockLifecyclePoll(dirtyView());
          const emit = vi.fn();
          const handle = await startRepollable(emit);
          handle.runOnStart?.();
          await flushPollCycle();
          expect(conflictEmits(emit)).toHaveLength(0);
          expect(lastSnapshot().ownerRollbackId).toBeUndefined();

          await repoll(handle, dirtyView(), LIVE);
          expect(conflictEmits(emit)).toHaveLength(1);
          expect(lastSnapshot().ownerRollbackId).toBe("rb-1");

          await repoll(handle, dirtyView(), LIVE);
          expect(conflictEmits(emit)).toHaveLength(1);
          handle.stop();
        });
      });

      describe("designated live-branch owner", () => {
        const founder = () => makeSession({ branch: "feature/spawn" });
        const reuse = () =>
          makeSession({ id: "api-c3d4", workspaceId: "api-a1b2", branch: "feature/spawn" });
        const run = async (sessions: SessionRecord[]) => {
          readReviewSourceSnapshotsMock.mockReturnValue(
            emptyFor(...sessions.map((member) => member.id)),
          );
          listSessionsMock.mockReturnValue(sessions);
          readCurrentBranchMock.mockResolvedValue(LIVE);
          mockLifecyclePoll(dirtyView({ reviewDecision: "CHANGES_REQUESTED" }));
          const emit = vi.fn();
          const handle = await startLifecycle(emit);
          handle.stop();
          return emit;
        };

        it.each([false, true])(
          "gives live-branch ownership to the founder only (reuse first: %s)",
          async (reuseFirst) => {
            const emit = await run(reuseFirst ? [reuse(), founder()] : [founder(), reuse()]);
            expect(emitsFor(emit, "github:changes_requested", "api-a1b2")).toHaveLength(1);
            expect(emitsFor(emit, "github:merge_conflict", "api-a1b2")).toHaveLength(1);
            expect(gatedEmits(emit, "api-c3d4")).toHaveLength(0);
          },
        );

        it("gives it to the claimed owner only when the workspace is claimed", async () => {
          readPrAlertOwnershipMock.mockReturnValue({ state: "owned", sessionId: "api-c3d4" });
          const emit = await run([founder(), reuse()]);
          expect(emitsFor(emit, "github:changes_requested", "api-c3d4")).toHaveLength(1);
          expect(gatedEmits(emit, "api-a1b2")).toHaveLength(0);
        });

        it("gives it to a handoff successor of the founder", async () => {
          const successor = makeSession({
            id: "api-e5f6",
            workspaceId: "api-a1b2",
            handoffSourceId: "api-a1b2",
            branch: "feature/spawn",
          });
          readSessionMock.mockImplementation((_dataDir: string, id: string) =>
            id === "api-a1b2" ? founder() : null,
          );
          const emit = await run([successor]);
          expect(emitsFor(emit, "github:changes_requested", "api-e5f6")).toHaveLength(1);
        });

        describe("handoff window", () => {
          const parked = () =>
            makeSession({
              status: "stopped",
              stopReason: "stale_timeout",
              branch: "feature/spawn",
              createdAt: "2026-04-26T09:00:00.000Z",
            });
          const newer = (status: SessionRecord["status"] = "running") =>
            makeSession({
              id: "api-e5f6",
              workspaceId: "api-a1b2",
              handoffSourceId: "api-a1b2",
              branch: "feature/spawn",
              createdAt: "2026-04-26T10:00:00.000Z",
              status,
            });
          const crView = () => dirtyView({ reviewDecision: "CHANGES_REQUESTED" });
          const seed = () => {
            readSessionMock.mockImplementation((_dataDir: string, id: string) =>
              id === "api-a1b2" ? parked() : null,
            );
            readReviewSourceSnapshotsMock.mockReturnValue(emptyFor("api-a1b2", "api-e5f6"));
            readCurrentBranchMock.mockResolvedValue(LIVE);
          };

          it.each([false, true])(
            "emits only to the running successor of a stale-parked predecessor (successor first: %s)",
            async (successorFirst) => {
              seed();
              listSessionsMock.mockReturnValue(
                successorFirst ? [newer(), parked()] : [parked(), newer()],
              );
              mockLifecyclePoll(crView());
              const emit = vi.fn();
              const handle = await startLifecycle(emit);
              handle.stop();
              expect(emitsFor(emit, "github:changes_requested", "api-e5f6")).toHaveLength(1);
              expect(emitsFor(emit, "github:changes_requested", "api-a1b2")).toHaveLength(0);
              expect(
                emit.mock.calls.filter(([name]) => name === "github:changes_requested"),
              ).toHaveLength(1);
            },
          );

          it("returns ownership to the predecessor when the handoff aborts, once", async () => {
            seed();
            listSessionsMock.mockReturnValue([parked(), newer()]);
            mockLifecyclePoll(crView());
            const emit = vi.fn();
            const handle = await startRepollable(emit);
            handle.runOnStart?.();
            await flushPollCycle();
            expect(emitsFor(emit, "github:changes_requested", "api-e5f6")).toHaveLength(1);
            expect(emitsFor(emit, "github:changes_requested", "api-a1b2")).toHaveLength(0);

            listSessionsMock.mockReturnValue([parked(), newer("killed")]);
            await repoll(handle, crView(), LIVE);
            expect(emitsFor(emit, "github:changes_requested", "api-a1b2")).toHaveLength(1);

            await repoll(handle, crView(), LIVE);
            expect(emitsFor(emit, "github:changes_requested", "api-a1b2")).toHaveLength(1);
            expect(emitsFor(emit, "github:changes_requested", "api-e5f6")).toHaveLength(1);
            handle.stop();
          });

          it("keeps the predecessor as owner while the successor is still spawning", async () => {
            seed();
            listSessionsMock.mockReturnValue([parked(), newer("spawning")]);
            mockLifecyclePoll(crView());
            const emit = vi.fn();
            const handle = await startLifecycle(emit);
            handle.stop();
            expect(emitsFor(emit, "github:changes_requested", "api-a1b2")).toHaveLength(1);
            expect(gatedEmits(emit, "api-e5f6")).toHaveLength(0);
          });

          describe("handoff baseline carry", () => {
            const crStored: ReviewSignal = {
              key: "changes_requested",
              kind: "changes_requested",
              text: "Changes requested in review.",
            };
            // Identity of the polled PR: a carried baseline must record it.
            const IDENTITY = "github.com/acme/api#42";
            // The successor never has a snapshot of its own on its first poll.
            const seedPredecessor = (
              snapshot: ReviewSnapshot,
              ...others: Array<[string, ReviewSnapshot]>
            ) => {
              seed();
              // Written by the current writer: a carry needs the recorded identity and baseline.
              const predecessor: StoredReviewSnapshot = {
                labelEventsBaselined: IDENTITY,
                gatedBaselineIdentity: IDENTITY,
                gatedBaseline: new Map(
                  [...snapshot.signals].filter(([key]) =>
                    ["merge_conflict", "changes_requested", "ci_failed", "out_of_date"].includes(
                      key,
                    ),
                  ),
                ),
                gatedOwnedOnce: true,
                ...snapshot,
              };
              readReviewSourceSnapshotsMock.mockReturnValue(
                new Map([["api-a1b2", predecessor], ...others]),
              );
            };
            const successorWrites = () =>
              writeReviewSourceSnapshotMock.mock.calls
                .filter((call) => call[4] === "api-e5f6")
                .map((call) => call[5] as StoredReviewSnapshot);
            const predecessorWrites = () =>
              writeReviewSourceSnapshotMock.mock.calls
                .filter((call) => call[4] === "api-a1b2")
                .map((call) => call[5] as StoredReviewSnapshot);
            const pollOnce = async (
              emit: (name: string, data?: unknown) => void,
            ): Promise<void> => {
              const handle = await startLifecycle(emit);
              handle.stop();
            };
            const unknown = { mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN" };
            const startCycle = async (
              sessions: SessionRecord[],
              view: string,
            ): Promise<{
              emit: ReturnType<typeof vi.fn>;
              handle: Awaited<ReturnType<typeof startRepollable>>;
            }> => {
              listSessionsMock.mockReturnValue(sessions);
              mockLifecyclePoll(view);
              const emit = vi.fn();
              const handle = await startRepollable(emit);
              handle.runOnStart?.();
              await flushPollCycle();
              return { emit, handle };
            };

            it.each([false, true])(
              "emits a flip that happened before the successor's first poll (successor first: %s)",
              async (successorFirst) => {
                seedPredecessor(storedSnapshot([]));
                const members = successorFirst ? [newer(), parked()] : [parked(), newer()];
                const poll = async () => {
                  listSessionsMock.mockReturnValue(members);
                  mockLifecyclePoll(crView());
                  const emit = vi.fn();
                  const handle = await startLifecycle(emit);
                  handle.stop();
                  return emit;
                };
                const first = await poll();
                expect(emitsFor(first, "github:changes_requested", "api-e5f6")).toHaveLength(1);
                expect(emitsFor(first, "github:changes_requested", "api-a1b2")).toHaveLength(0);
                const written = (id: string) =>
                  writeReviewSourceSnapshotMock.mock.calls
                    .filter((call) => call[4] === id)
                    .at(-1)?.[5] as ReviewSnapshot;
                readReviewSourceSnapshotsMock.mockReturnValue(
                  new Map([
                    ["api-a1b2", written("api-a1b2")],
                    ["api-e5f6", written("api-e5f6")],
                  ]),
                );
                const second = await poll();
                expect(gatedEmits(second)).toHaveLength(0);
                expect(gatedEmits(second, "api-e5f6")).toHaveLength(0);
              },
            );

            it.each([false, true])(
              "does not re-emit a predecessor-held signal (successor first: %s)",
              async (successorFirst) => {
                seedPredecessor(storedSnapshot([crStored]));
                const { emit, handle } = await startCycle(
                  successorFirst ? [newer(), parked()] : [parked(), newer()],
                  crView(),
                );
                expect(emitsFor(emit, "github:changes_requested", "api-e5f6")).toHaveLength(0);
                handle.stop();
              },
            );

            it("still replays the active conflict once to the successor", async () => {
              seedPredecessor(
                storedSnapshot([conflictSignal({ revision: "h1:b1", changeKey: "h1:b1" })]),
              );
              const { emit, handle } = await startCycle([parked(), newer()], dirtyView());
              expect(emitsFor(emit, "github:merge_conflict", "api-e5f6")).toHaveLength(1);
              handle.stop();
            });

            it("leaves a first observation without a handoff source silent", async () => {
              readReviewSourceSnapshotsMock.mockReturnValue(new Map());
              listSessionsMock.mockReturnValue([makeSession()]);
              mockLifecyclePoll(crView());
              const emit = vi.fn();
              const handle = await startLifecycle(emit);
              handle.stop();
              expect(emitsFor(emit, "github:changes_requested")).toHaveLength(0);
            });

            it.each([
              ["a baseline for another PR", "api-a1b2", "api-a1b2", 41],
              ["a predecessor in another workspace", "other-ws", "api-e5f6", 42],
            ])("ignores %s", async (_name, predecessorWorkspace, successorWorkspace, prNumber) => {
              seed();
              const predecessor = makeSession({
                status: "stopped",
                stopReason: "stale_timeout",
                workspaceId: predecessorWorkspace,
              });
              const successor = makeSession({
                id: "api-e5f6",
                workspaceId: successorWorkspace,
                handoffSourceId: "api-a1b2",
                createdAt: "2026-04-26T10:00:00.000Z",
              });
              readReviewSourceSnapshotsMock.mockReturnValue(
                new Map([["api-a1b2", storedSnapshot([], prNumber)]]),
              );
              listSessionsMock.mockReturnValue([predecessor, successor]);
              mockLifecyclePoll(crView());
              const emit = vi.fn();
              const handle = await startLifecycle(emit);
              handle.stop();
              expect(emitsFor(emit, "github:changes_requested", "api-e5f6")).toHaveLength(0);
            });

            it("lets the predecessor regain ownership without re-emitting what it held", async () => {
              seedPredecessor(storedSnapshot([crStored]));
              const view = dirtyView({ reviewDecision: "CHANGES_REQUESTED" });
              const { emit, handle } = await startCycle([parked(), newer()], view);
              // The successor carries the delivered request and sees only the new conflict.
              expect(emitsFor(emit, "github:changes_requested", "api-e5f6")).toHaveLength(0);
              expect(emitsFor(emit, "github:merge_conflict", "api-e5f6")).toHaveLength(1);
              // Superseded: gated history stays in its baseline, out of its saved signals.
              expect(predecessorWrites().at(-1)?.gatedBaseline?.has("changes_requested")).toBe(
                true,
              );
              expect(predecessorWrites().at(-1)?.signals.has("changes_requested")).toBe(false);
              expect(gatedEmits(emit, "api-a1b2")).toHaveLength(0);
              listSessionsMock.mockReturnValue([parked(), newer("killed")]);
              await repoll(handle, view, LIVE);
              expect(emitsFor(emit, "github:changes_requested", "api-a1b2")).toHaveLength(0);
              expect(emitsFor(emit, "github:merge_conflict", "api-a1b2")).toHaveLength(1);
              await repoll(handle, view, LIVE);
              expect(gatedEmits(emit, "api-a1b2")).toHaveLength(1);
              handle.stop();
            });

            it.each([
              ["another repository's PR of the same number", "github.com/acme/old#42", 0],
              ["a legacy snapshot without identity", undefined, 0],
              ["the same PR", IDENTITY, 1],
            ])("carries a baseline only for %s", async (_name, identity, expected) => {
              seed();
              const predecessor: StoredReviewSnapshot =
                identity === undefined
                  ? storedSnapshot([])
                  : {
                      ...storedSnapshot([]),
                      labelEventsBaselined: identity,
                      gatedBaselineIdentity: identity,
                      gatedBaseline: new Map(),
                    };
              readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", predecessor]]));
              listSessionsMock.mockReturnValue([parked(), newer()]);
              mockLifecyclePoll(crView());
              const emit = vi.fn();
              const handle = await startLifecycle(emit);
              handle.stop();
              expect(emitsFor(emit, "github:changes_requested", "api-e5f6")).toHaveLength(expected);
            });

            const restartFrom = (ids: string[]) =>
              readReviewSourceSnapshotsMock.mockReturnValue(
                new Map(
                  ids.map((id) => [
                    id,
                    writeReviewSourceSnapshotMock.mock.calls
                      .filter((call) => call[4] === id)
                      .at(-1)?.[5] as ReviewSnapshot,
                  ]),
                ),
              );

            it.each([false, true])(
              "keeps carried history while the successor is detached (restart: %s)",
              async (restart) => {
                seedPredecessor(storedSnapshot([crStored]));
                readCurrentBranchMock.mockResolvedValue("HEAD");
                const view = crView();
                let { emit, handle } = await startCycle([parked(), newer()], view);
                expect(gatedEmits(emit, "api-e5f6")).toHaveLength(0);
                expect(successorWrites().at(-1)?.gatedBaseline?.has("changes_requested")).toBe(
                  true,
                );
                expect(successorWrites().at(-1)?.gatedOwnedOnce).toBeUndefined();
                expect(predecessorWrites().at(-1)?.gatedBaseline?.has("changes_requested")).toBe(
                  true,
                );

                const detachedConflict = dirtyView({ reviewDecision: "CHANGES_REQUESTED" });
                await repoll(handle, detachedConflict, "HEAD");
                expect(gatedEmits(emit, "api-e5f6")).toHaveLength(0);
                expect(predecessorWrites().at(-1)?.gatedBaseline?.has("changes_requested")).toBe(
                  true,
                );
                if (restart) {
                  handle.stop();
                  restartFrom(["api-a1b2", "api-e5f6"]);
                  ({ emit, handle } = await startCycle([parked(), newer()], detachedConflict));
                  expect(gatedEmits(emit, "api-e5f6")).toHaveLength(0);
                }
                await repoll(handle, detachedConflict, LIVE);
                expect(emitsFor(emit, "github:changes_requested", "api-e5f6")).toHaveLength(0);
                expect(emitsFor(emit, "github:merge_conflict", "api-e5f6")).toHaveLength(1);
                expect(successorWrites().at(-1)?.gatedOwnedOnce).toBe(true);
                await repoll(handle, detachedConflict, LIVE);
                expect(gatedEmits(emit, "api-e5f6")).toHaveLength(1);
                handle.stop();
              },
            );

            it("records a silent gated first observation once a non-handoff session proves the head", async () => {
              seed();
              readReviewSourceSnapshotsMock.mockReturnValue(new Map());
              listSessionsMock.mockReturnValue([spawnNamed()]);
              readCurrentBranchMock.mockResolvedValue("HEAD");
              mockLifecyclePoll(crView());
              const first = vi.fn();
              await pollOnce(first);
              expect(gatedEmits(first)).toHaveLength(0);
              const detached = writeReviewSourceSnapshotMock.mock.calls.at(
                -1,
              )?.[5] as StoredReviewSnapshot;
              expect(detached.gatedBaseline?.has("changes_requested")).toBe(true);
              expect(detached.gatedOwnedOnce).toBeUndefined();

              readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", detached]]));
              readCurrentBranchMock.mockResolvedValue(LIVE);
              mockLifecyclePoll(crView());
              const second = vi.fn();
              await pollOnce(second);
              // No carry: the request is a silent baseline; the active conflict replays once.
              expect(emitsFor(second, "github:changes_requested")).toHaveLength(0);
              expect(emitsFor(second, "github:merge_conflict")).toHaveLength(1);
              expect(lastSnapshot().gatedOwnedOnce).toBe(true);
              expect(lastSnapshot().signals.has("changes_requested")).toBe(true);
            });

            it("keeps the baseline unchanged through a poll whose ownership is disproven", async () => {
              seedPredecessor(storedSnapshot([crStored]));
              listSessionsMock.mockReturnValue([parked(), newer()]);
              readCurrentBranchMock.mockResolvedValue(LIVE);
              readBranchPushUrlMock.mockResolvedValue("git@github.com:elsewhere/fork.git");
              mockLifecyclePoll(crView());
              const emit = vi.fn();
              await pollOnce(emit);
              expect(gatedEmits(emit, "api-e5f6")).toHaveLength(0);
              expect(successorWrites().at(-1)?.gatedBaseline?.has("changes_requested")).toBe(true);
              expect(successorWrites().at(-1)?.gatedOwnedOnce).toBeUndefined();

              restartFrom(["api-a1b2", "api-e5f6"]);
              readBranchPushUrlMock.mockResolvedValue("git@github.com:acme/api.git");
              mockLifecyclePoll(crView());
              const proven = vi.fn();
              await pollOnce(proven);
              expect(emitsFor(proven, "github:changes_requested", "api-e5f6")).toHaveLength(0);
              expect(successorWrites().at(-1)?.gatedOwnedOnce).toBe(true);
            });

            it("keeps the carried baseline when the push destination is wrong, and does not re-emit once corrected", async () => {
              seedPredecessor(storedSnapshot([crStored]));
              const onHead = { ...newer(), branch: LIVE };
              listSessionsMock.mockReturnValue([parked(), onHead]);
              readBranchPushUrlMock.mockResolvedValue("git@github.com:elsewhere/fork.git");
              mockLifecyclePoll(crView());
              const wrong = vi.fn();
              await pollOnce(wrong);
              expect(gatedEmits(wrong, "api-e5f6")).toHaveLength(0);
              expect(successorWrites().at(-1)?.gatedBaseline?.has("changes_requested")).toBe(true);
              expect(successorWrites().at(-1)?.gatedOwnedOnce).toBeUndefined();

              restartFrom(["api-a1b2", "api-e5f6"]);
              readBranchPushUrlMock.mockResolvedValue("git@github.com:acme/api.git");
              mockLifecyclePoll(crView());
              const fixed = vi.fn();
              await pollOnce(fixed);
              expect(emitsFor(fixed, "github:changes_requested", "api-e5f6")).toHaveLength(0);
              expect(successorWrites().at(-1)?.gatedOwnedOnce).toBe(true);
            });

            it("carries through a predecessor that never proved ownership", async () => {
              const middle = makeSession({
                id: "api-c3d4",
                workspaceId: "api-a1b2",
                handoffSourceId: "api-a1b2",
                branch: "feature/spawn",
                status: "stopped",
                stopReason: "stale_timeout",
                createdAt: "2026-04-26T09:30:00.000Z",
              });
              const last = makeSession({
                id: "api-e5f6",
                workspaceId: "api-a1b2",
                handoffSourceId: "api-c3d4",
                branch: "feature/spawn",
                createdAt: "2026-04-26T10:00:00.000Z",
              });
              seed();
              readSessionMock.mockImplementation((_dataDir: string, id: string) =>
                id === "api-a1b2" ? parked() : id === "api-c3d4" ? middle : null,
              );
              // The middle session never owned the head: it holds what it carried, in its baseline only.
              const carriedMiddle: StoredReviewSnapshot = {
                ...storedSnapshot([]),
                labelEventsBaselined: IDENTITY,
                gatedBaseline: new Map([["changes_requested", crStored]]),
              };
              readReviewSourceSnapshotsMock.mockReturnValue(
                new Map([
                  ["api-a1b2", { ...storedSnapshot([crStored]), labelEventsBaselined: IDENTITY }],
                  ["api-c3d4", carriedMiddle],
                ]),
              );
              listSessionsMock.mockReturnValue([parked(), middle, last]);
              mockLifecyclePoll(crView());
              const emit = vi.fn();
              await pollOnce(emit);
              expect(emitsFor(emit, "github:changes_requested", "api-e5f6")).toHaveLength(0);
              expect(successorWrites().at(-1)?.gatedOwnedOnce).toBe(true);
              expect(successorWrites().at(-1)?.signals.has("changes_requested")).toBe(true);
            });

            it("never defers non-gated kinds behind an unproven head", async () => {
              seed();
              readReviewSourceSnapshotsMock.mockReturnValue(new Map());
              listSessionsMock.mockReturnValue([spawnNamed()]);
              readCurrentBranchMock.mockResolvedValue("main");
              mockLifecyclePoll(prView());
              await pollOnce(vi.fn());
              const written = writeReviewSourceSnapshotMock.mock.calls.at(
                -1,
              )?.[5] as StoredReviewSnapshot;
              expect(written.gatedBaseline).toBeDefined();
              expect(written.gatedOwnedOnce).toBeUndefined();

              readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", written]]));
              ghMock
                .mockResolvedValueOnce(prView())
                .mockResolvedValueOnce("[]")
                .mockResolvedValueOnce("[]")
                .mockResolvedValueOnce(
                  JSON.stringify([{ id: 9001, body: "please look", user: { login: "grace" } }]),
                )
                .mockResolvedValueOnce("[]");
              const emit = vi.fn();
              await pollOnce(emit);
              expect(emitsFor(emit, "github:comment")).toHaveLength(1);
              expect(gatedEmits(emit)).toHaveLength(0);
              expect(lastSnapshot().gatedOwnedOnce).toBeUndefined();
            });

            it("keeps restore marker and rollback id per session", async () => {
              seedPredecessor({ ...storedSnapshot([]), ownerRollbackId: "rb-9" });
              readGitHubMergeConflictRestoreReplayMock.mockImplementation(
                (_dataDir: string, _projectId: string, _sourceId: string, id: string) =>
                  id === "api-a1b2" ? "restore-1" : undefined,
              );
              const completed = { ...parked(), status: "completed" as const };
              const { handle } = await startCycle([completed, newer()], crView());
              handle.stop();
              expect(clearGitHubMergeConflictRestoreReplayMock).not.toHaveBeenCalled();
              expect(successorWrites().at(-1)?.ownerRollbackId).toBeUndefined();
            });

            it("ignores predecessor-authored feedback on the successor's first poll", async () => {
              seedPredecessor(storedSnapshot([]));
              listSessionsMock.mockReturnValue([parked(), newer()]);
              // Ignored feedback is per session on disk; the default mock shares one Set.
              readIgnoredGitHubFeedbackMock.mockImplementation(() => new Set());
              const comments = JSON.stringify([
                { id: 501, body: "done\nWritten by Spur · api-a1b2", user: { login: "grace" } },
              ]);
              const reviews = JSON.stringify([
                {
                  id: 601,
                  state: "COMMENTED",
                  body: "ok\nWritten by Spur · api-a1b2",
                  user: { login: "grace" },
                },
              ]);
              const poll = async () => {
                ghMock
                  .mockResolvedValueOnce(prView())
                  .mockResolvedValueOnce("[]")
                  .mockResolvedValueOnce("[]")
                  .mockResolvedValueOnce(comments)
                  .mockResolvedValueOnce(reviews);
                const emit = vi.fn();
                const handle = await startLifecycle(emit);
                handle.stop();
                return emit;
              };
              const first = await poll();
              expect(emitsFor(first, "github:comment", "api-e5f6")).toHaveLength(0);
              const written = successorWrites().at(-1);
              expect(written?.signals.has("comment:501")).toBe(true);
              readReviewSourceSnapshotsMock.mockReturnValue(
                new Map([
                  ["api-a1b2", storedSnapshot([])],
                  ["api-e5f6", written as ReviewSnapshot],
                ]),
              );
              const second = await poll();
              expect(emitsFor(second, "github:comment", "api-e5f6")).toHaveLength(0);
            });

            it("does not emit a carried conflict while detached, then emits it once when proven", async () => {
              seedPredecessor(
                storedSnapshot([conflictSignal({ revision: "h1:b1", changeKey: "h1:b1" })]),
              );
              readCurrentBranchMock.mockResolvedValue("HEAD");
              const { emit, handle } = await startCycle([parked(), newer()], dirtyView());
              expect(emitsFor(emit, "github:merge_conflict", "api-e5f6")).toHaveLength(0);
              // Detached: the carried conflict survives GitHub reproducing it, in the baseline
              // and (detached owner) in the saved signals.
              expect(successorWrites().at(-1)?.gatedBaseline?.has("merge_conflict")).toBe(true);
              expect(successorWrites().at(-1)?.signals.has("merge_conflict")).toBe(true);
              expect(successorWrites().at(-1)?.gatedOwnedOnce).toBeUndefined();
              await repoll(handle, dirtyView(), LIVE);
              const proven = emitsFor(emit, "github:merge_conflict", "api-e5f6");
              expect(proven).toHaveLength(1);
              expect((proven[0]?.[1] as { signals: ReviewSignal[] }).signals[0]?.revision).toBe(
                "h1:b1",
              );
              expect(successorWrites().at(-1)?.gatedOwnedOnce).toBe(true);
              await repoll(handle, dirtyView(), LIVE);
              expect(emitsFor(emit, "github:merge_conflict", "api-e5f6")).toHaveLength(1);
              handle.stop();
            });

            it("does not emit a carried conflict under UNKNOWN mergeability", async () => {
              seedPredecessor(
                storedSnapshot([conflictSignal({ revision: "h1:b1", changeKey: "h1:b1" })]),
              );
              const unknownView = prView({ ...unknown, headRefOid: "h1", ...baseTip("b1") });
              listSessionsMock.mockReturnValue([parked(), newer()]);
              mockLifecyclePoll(unknownView);
              ghMock.mockResolvedValueOnce(JSON.stringify(unknown));
              const emit = vi.fn();
              const handle = await startRepollable(emit);
              handle.runOnStart?.();
              await flushPollCycle();
              expect(emitsFor(emit, "github:merge_conflict", "api-e5f6")).toHaveLength(0);
              expect(successorWrites().at(-1)?.signals.has("merge_conflict")).toBe(false);
              await repoll(handle, dirtyView(), LIVE);
              expect(emitsFor(emit, "github:merge_conflict", "api-e5f6")).toHaveLength(1);
              handle.stop();
            });

            describe("persisted owner-gated baseline", () => {
              const h1b1 = () => conflictSignal({ revision: "h1:b1", changeKey: "h1:b1" });
              const conflictsFor = (emit: ReturnType<typeof vi.fn>) =>
                emitsFor(emit, "github:merge_conflict");
              const restartFromLast = () =>
                readReviewSourceSnapshotsMock.mockReturnValue(
                  new Map([["api-a1b2", lastSnapshot()]]),
                );

              it("T30: a request that lands while a founder is detached emits once at proof", async () => {
                readReviewSourceSnapshotsMock.mockReturnValue(new Map());
                readCurrentBranchMock.mockResolvedValue("HEAD");
                const { emit, handle } = await startCycle([spawnNamed()], prView());
                expect(gatedEmits(emit)).toHaveLength(0);
                const requested = prView({ reviewDecision: "CHANGES_REQUESTED" });
                await repoll(handle, requested, "HEAD");
                expect(gatedEmits(emit)).toHaveLength(0);
                await repoll(handle, requested, LIVE);
                expect(emitsFor(emit, "github:changes_requested")).toHaveLength(1);
                await repoll(handle, requested, LIVE);
                expect(emitsFor(emit, "github:changes_requested")).toHaveLength(1);
                handle.stop();
              });

              it("T31: a superseded predecessor saves its conflict in the baseline, not in signals", async () => {
                seedPredecessor(storedSnapshot([h1b1()]));
                const { handle } = await startCycle([parked(), newer()], dirtyView());
                handle.stop();
                const written = predecessorWrites().at(-1);
                expect(written?.signals.has("merge_conflict")).toBe(false);
                expect(written?.gatedBaseline?.has("merge_conflict")).toBe(true);
              });

              it("T32: a legacy snapshot upgrades without replaying what it held", async () => {
                readReviewSourceSnapshotsMock.mockReturnValue(
                  new Map([["api-a1b2", storedSnapshot([h1b1()])]]),
                );
                listSessionsMock.mockReturnValue([makeSession()]);
                mockLifecyclePoll(dirtyView());
                const emit = vi.fn();
                await pollOnce(emit);
                expect(conflictsFor(emit)).toHaveLength(0);
                expect(lastSnapshot().gatedBaseline?.has("merge_conflict")).toBe(true);
                expect(lastSnapshot().gatedOwnedOnce).toBe(true);
              });

              it("T32b: a legacy snapshot that lacked the conflict emits it once", async () => {
                readReviewSourceSnapshotsMock.mockReturnValue(
                  new Map([["api-a1b2", storedSnapshot([])]]),
                );
                listSessionsMock.mockReturnValue([makeSession()]);
                mockLifecyclePoll(dirtyView());
                const first = vi.fn();
                await pollOnce(first);
                expect(conflictsFor(first)).toHaveLength(1);
                expect(lastSnapshot().gatedBaseline?.has("merge_conflict")).toBe(true);
                expect(lastSnapshot().gatedOwnedOnce).toBe(true);
                restartFromLast();
                mockLifecyclePoll(dirtyView());
                const second = vi.fn();
                await pollOnce(second);
                expect(conflictsFor(second)).toHaveLength(0);
              });

              it("T33: a detached owner keeps the gated signals GitHub still reproduces", async () => {
                readReviewSourceSnapshotsMock.mockReturnValue(
                  new Map([["api-a1b2", storedSnapshot([h1b1()])]]),
                );
                listSessionsMock.mockReturnValue([spawnNamed()]);
                readCurrentBranchMock.mockResolvedValue("HEAD");
                mockLifecyclePoll(dirtyView());
                const emit = vi.fn();
                await pollOnce(emit);
                expect(conflictsFor(emit)).toHaveLength(0);
                expect(lastSnapshot().signals.has("merge_conflict")).toBe(true);
                expect(lastSnapshot().gatedBaseline?.has("merge_conflict")).toBe(true);
              });

              it("T35: a transient unowned poll keeps the delivered conflict alive and re-sends nothing", async () => {
                readReviewSourceSnapshotsMock.mockReturnValue(
                  new Map([["api-a1b2", storedSnapshot([])]]),
                );
                listSessionsMock.mockReturnValue([makeSession()]);
                mockLifecyclePoll(dirtyView());
                const owned = vi.fn();
                await pollOnce(owned);
                expect(conflictsFor(owned)).toHaveLength(1);
                restartFromLast();
                readBranchPushUrlMock.mockResolvedValue(null);
                mockLifecyclePoll(dirtyView());
                const transient = vi.fn();
                await pollOnce(transient);
                expect(conflictsFor(transient)).toHaveLength(0);
                // Prune keeps a queued item by its key in the saved signals.
                expect(lastSnapshot().signals.has("merge_conflict")).toBe(true);
                expect(lastSnapshot().gatedBaseline?.has("merge_conflict")).toBe(true);
                restartFromLast();
                readBranchPushUrlMock.mockResolvedValue("git@github.com:acme/api.git");
                mockLifecyclePoll(dirtyView());
                const back = vi.fn();
                await pollOnce(back);
                expect(conflictsFor(back)).toHaveLength(0);
              });

              it("T38: a holding session shrinks its baseline when GitHub clears the conflict", async () => {
                readReviewSourceSnapshotsMock.mockReturnValue(
                  new Map([["api-a1b2", storedSnapshot([h1b1()])]]),
                );
                listSessionsMock.mockReturnValue([makeSession()]);
                readBranchPushUrlMock.mockResolvedValue(null);
                mockLifecyclePoll(dirtyView());
                await pollOnce(vi.fn());
                expect(lastSnapshot().signals.has("merge_conflict")).toBe(true);
                expect(lastSnapshot().mergeConflictClearId).toBeUndefined();
                restartFromLast();
                readGitHubMergeConflictRestoreReplayMock.mockReturnValue("restore-1");
                mockLifecyclePoll(prView());
                const cleared = vi.fn();
                await pollOnce(cleared);
                expect(conflictsFor(cleared)).toHaveLength(0);
                expect(lastSnapshot().signals.has("merge_conflict")).toBe(false);
                expect(lastSnapshot().gatedBaseline?.has("merge_conflict")).toBe(false);
                expect(lastSnapshot().mergeConflictClearId).toBeDefined();
                // Holding ended with the empty baseline: the marker is consumed, nothing emits.
                expect(clearGitHubMergeConflictRestoreReplayMock).toHaveBeenCalledTimes(1);
              });

              it("T39: restore replay never emits an as-if-owner conflict for an unowned session", async () => {
                readReviewSourceSnapshotsMock.mockReturnValue(
                  new Map([["api-a1b2", storedSnapshot([h1b1()])]]),
                );
                listSessionsMock.mockReturnValue([makeSession()]);
                readGitHubMergeConflictRestoreReplayMock.mockReturnValue("restore-1");
                readBranchPushUrlMock.mockResolvedValue(null);
                // The base moved: the held h1:b1 conflict is no longer reproduced, so holding
                // ends while GitHub shows a different conflict (h1:b2) the session does not own.
                mockLifecyclePoll(dirtyView(baseTip("b2")));
                const emit = vi.fn();
                await pollOnce(emit);
                expect(conflictsFor(emit)).toHaveLength(0);
                expect(lastSnapshot().signals.has("merge_conflict")).toBe(false);
                expect(lastSnapshot().gatedBaseline?.has("merge_conflict")).toBe(false);
                expect(clearGitHubMergeConflictRestoreReplayMock).toHaveBeenCalledTimes(1);
              });

              it("T36: a never-owner's first poll records the identity but no baseline", async () => {
                readReviewSourceSnapshotsMock.mockReturnValue(new Map());
                listSessionsMock.mockReturnValue([makeSession()]);
                readBranchPushUrlMock.mockResolvedValue(null);
                mockLifecyclePoll(dirtyView());
                await pollOnce(vi.fn());
                expect(lastSnapshot().gatedBaseline).toBeUndefined();
                expect(lastSnapshot().gatedBaselineIdentity).toBe(IDENTITY);
                expect(lastSnapshot().gatedOwnedOnce).toBeUndefined();
                restartFromLast();
                readBranchPushUrlMock.mockResolvedValue("git@github.com:acme/api.git");
                mockLifecyclePoll(dirtyView());
                const owned = vi.fn();
                await pollOnce(owned);
                // First ownership delivers the active conflict once: diff and replay share one send.
                expect(conflictsFor(owned)).toHaveLength(1);
                expect(lastSnapshot().gatedOwnedOnce).toBe(true);
              });

              it("T37: a transient unowned poll keeps the restore marker", async () => {
                readReviewSourceSnapshotsMock.mockReturnValue(
                  new Map([["api-a1b2", storedSnapshot([h1b1()])]]),
                );
                listSessionsMock.mockReturnValue([makeSession()]);
                readGitHubMergeConflictRestoreReplayMock.mockReturnValue("restore-1");
                readBranchPushUrlMock.mockResolvedValue(null);
                mockLifecyclePoll(dirtyView());
                const transient = vi.fn();
                await pollOnce(transient);
                expect(conflictsFor(transient)).toHaveLength(0);
                expect(clearGitHubMergeConflictRestoreReplayMock).not.toHaveBeenCalled();
                restartFromLast();
                readBranchPushUrlMock.mockResolvedValue("git@github.com:acme/api.git");
                mockLifecyclePoll(dirtyView());
                const back = vi.fn();
                await pollOnce(back);
                expect(conflictsFor(back)).toHaveLength(1);
                expect(clearGitHubMergeConflictRestoreReplayMock).toHaveBeenCalledTimes(1);
              });

              it("T40: a destination proven to be another repository drops the saved conflict but keeps the baseline", async () => {
                readReviewSourceSnapshotsMock.mockReturnValue(
                  new Map([["api-a1b2", storedSnapshot([])]]),
                );
                listSessionsMock.mockReturnValue([makeSession()]);
                mockLifecyclePoll(dirtyView());
                const owned = vi.fn();
                await pollOnce(owned);
                expect(conflictsFor(owned)).toHaveLength(1);
                restartFromLast();
                readBranchPushUrlMock.mockResolvedValue("git@github.com:elsewhere/fork.git");
                readGitHubMergeConflictRestoreReplayMock.mockReturnValue("restore-1");
                mockLifecyclePoll(dirtyView());
                const disproven = vi.fn();
                await pollOnce(disproven);
                expect(conflictsFor(disproven)).toHaveLength(0);
                // No saved gated entry: prune drops a queued item. The baseline keeps it.
                expect(lastSnapshot().signals.has("merge_conflict")).toBe(false);
                expect(lastSnapshot().gatedBaseline?.has("merge_conflict")).toBe(true);
                // Fenced like any unowned session: the marker is consumed, nothing replays.
                expect(clearGitHubMergeConflictRestoreReplayMock).toHaveBeenCalledTimes(1);
                restartFromLast();
                readGitHubMergeConflictRestoreReplayMock.mockReturnValue(undefined);
                readBranchPushUrlMock.mockResolvedValue("git@github.com:acme/api.git");
                mockLifecyclePoll(dirtyView());
                const corrected = vi.fn();
                await pollOnce(corrected);
                expect(conflictsFor(corrected)).toHaveLength(0);
              });

              // A silently baselined conflict, a session not yet owned once, mergeability UNKNOWN.
              const unknownFirstOwning = async () => {
                const silent: StoredReviewSnapshot = {
                  ...storedSnapshot([]),
                  labelEventsBaselined: IDENTITY,
                  gatedBaselineIdentity: IDENTITY,
                  gatedBaseline: new Map([["merge_conflict", h1b1()]]),
                };
                readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", silent]]));
                listSessionsMock.mockReturnValue([makeSession()]);
                const failing = {
                  statusCheckRollup: [{ name: "a", conclusion: "FAILURE", status: "COMPLETED" }],
                };
                mockLifecyclePoll(
                  prView({ ...unknown, headRefOid: "h1", ...baseTip("b1"), ...failing }),
                );
                ghMock.mockResolvedValueOnce(JSON.stringify(unknown));
                const first = vi.fn();
                await pollOnce(first);
                return { first, failing };
              };

              it("T39 (R9): the first owning poll under UNKNOWN replays CI once and leaves the conflict to the known poll", async () => {
                const { first, failing } = await unknownFirstOwning();
                expect(emitsFor(first, "github:ci_failed")).toHaveLength(1);
                expect(conflictsFor(first)).toHaveLength(0);
                expect(lastSnapshot().gatedOwnedOnce).toBe(true);
                // Held, not observed: out of the baseline, still saved so a queued prompt lives.
                expect(lastSnapshot().gatedBaseline?.has("merge_conflict")).toBe(false);
                expect(lastSnapshot().signals.has("merge_conflict")).toBe(true);
                restartFromLast();
                mockLifecyclePoll(dirtyView(failing));
                const confirmed = vi.fn();
                await pollOnce(confirmed);
                expect(emitsFor(confirmed, "github:ci_failed")).toHaveLength(0);
                expect(conflictsFor(confirmed)).toHaveLength(1);
                restartFromLast();
                mockLifecyclePoll(dirtyView(failing));
                const again = vi.fn();
                await pollOnce(again);
                expect(conflictsFor(again)).toHaveLength(0);
              });

              const SEEDED_CLEAR_ID = "12345678-1234-1234-1234-123456789012";
              const ciFailing = {
                statusCheckRollup: [{ name: "a", conclusion: "FAILURE", status: "COMPLETED" }],
              };
              const unknownPoll = async (view = {}) => {
                mockLifecyclePoll(
                  prView({ ...unknown, headRefOid: "h1", ...baseTip("b1"), ...view }),
                );
                ghMock.mockResolvedValueOnce(JSON.stringify(unknown));
                const emit = vi.fn();
                await pollOnce(emit);
                return emit;
              };
              const knownPoll = async (view: string) => {
                mockLifecyclePoll(view);
                const emit = vi.fn();
                await pollOnce(emit);
                return emit;
              };
              const holdSeed = (extra: Partial<StoredReviewSnapshot> = {}) =>
                readReviewSourceSnapshotsMock.mockReturnValue(
                  new Map([
                    [
                      "api-a1b2",
                      {
                        ...storedSnapshot([h1b1()]),
                        labelEventsBaselined: IDENTITY,
                        gatedBaselineIdentity: IDENTITY,
                        gatedBaseline: new Map([["merge_conflict", h1b1()]]),
                        mergeConflictClearId: SEEDED_CLEAR_ID,
                        ...extra,
                      } satisfies StoredReviewSnapshot,
                    ],
                  ]),
                );

              it("T40 (R10): a held conflict survives consecutive UNKNOWN polls and emits once when known", async () => {
                holdSeed();
                listSessionsMock.mockReturnValue([makeSession()]);
                const first = await unknownPoll(ciFailing);
                expect(emitsFor(first, "github:ci_failed")).toHaveLength(1);
                expect(conflictsFor(first)).toHaveLength(0);
                expect(lastSnapshot().signals.has("merge_conflict")).toBe(true);
                expect(lastSnapshot().mergeConflictClearId).toBe(SEEDED_CLEAR_ID);
                restartFromLast();
                const second = await unknownPoll(ciFailing);
                expect(gatedEmits(second)).toHaveLength(0);
                expect(lastSnapshot().signals.has("merge_conflict")).toBe(true);
                expect(lastSnapshot().gatedBaseline?.has("merge_conflict")).toBe(false);
                expect(lastSnapshot().mergeConflictClearId).toBe(SEEDED_CLEAR_ID);
                restartFromLast();
                const known = await knownPoll(dirtyView(ciFailing));
                expect(conflictsFor(known)).toHaveLength(1);
                expect(emitsFor(known, "github:ci_failed")).toHaveLength(0);
                restartFromLast();
                const cleared = await knownPoll(prView({ headRefOid: "h1", ...ciFailing }));
                expect(gatedEmits(cleared)).toHaveLength(0);
                expect(lastSnapshot().mergeConflictClearId).not.toBe(SEEDED_CLEAR_ID);
                expect(lastSnapshot().signals.has("merge_conflict")).toBe(false);
              });

              it("T40b (R10): an owner that delivered the conflict stays silent through UNKNOWN flaps", async () => {
                holdSeed({ gatedOwnedOnce: true });
                listSessionsMock.mockReturnValue([makeSession()]);
                for (let poll = 0; poll < 3; poll += 1) {
                  expect(gatedEmits(await unknownPoll())).toHaveLength(0);
                  expect(lastSnapshot().gatedBaseline?.has("merge_conflict")).toBe(true);
                  restartFromLast();
                }
                expect(gatedEmits(await knownPoll(dirtyView()))).toHaveLength(0);
              });

              it("T40c (R10): a conflict that cleared while held mints a clear id", async () => {
                holdSeed();
                listSessionsMock.mockReturnValue([makeSession()]);
                await unknownPoll();
                expect(lastSnapshot().mergeConflictClearId).toBe(SEEDED_CLEAR_ID);
                expect(lastSnapshot().gatedBaseline?.has("merge_conflict")).toBe(false);
                restartFromLast();
                const cleared = await knownPoll(prView({ headRefOid: "h1" }));
                expect(gatedEmits(cleared)).toHaveLength(0);
                expect(lastSnapshot().mergeConflictClearId).not.toBe(SEEDED_CLEAR_ID);
              });

              const asOwner = (live: string) => readCurrentBranchMock.mockResolvedValue(live);
              const asOwnerAt = async (
                live: string,
                poll: () => Promise<ReturnType<typeof vi.fn>>,
              ) => {
                asOwner(live);
                const emit = await poll();
                restartFromLast();
                return emit;
              };

              it("T41 (R11): an unconfirmed hold survives detach and reattach and emits once when known", async () => {
                holdSeed();
                listSessionsMock.mockReturnValue([spawnNamed()]);
                const unknownAt = (live: string) => asOwnerAt(live, () => unknownPoll());
                expect(conflictsFor(await unknownAt(LIVE))).toHaveLength(0);
                expect(lastSnapshot().signals.has("merge_conflict")).toBe(true);
                for (let poll = 0; poll < 2; poll += 1) {
                  expect(gatedEmits(await unknownAt("HEAD"))).toHaveLength(0);
                  expect(lastSnapshot().signals.has("merge_conflict")).toBe(true);
                  expect(lastSnapshot().mergeConflictClearId).toBe(SEEDED_CLEAR_ID);
                }
                const known = await asOwnerAt(LIVE, () => knownPoll(dirtyView()));
                expect(conflictsFor(known)).toHaveLength(1);
                expect(lastSnapshot().mergeConflictClearId).toBe(SEEDED_CLEAR_ID);
                const again = await asOwnerAt(LIVE, () => knownPoll(dirtyView()));
                expect(conflictsFor(again)).toHaveLength(0);
              });

              const rollbackTo = (id: string) =>
                readPrAlertOwnershipMock.mockReturnValue({
                  state: "owned",
                  sessionId: "api-a1b2",
                  ownerRollbackId: id,
                });

              it("T44 (R11): a rollback during an unconfirmed hold neither replays nor consumes its id", async () => {
                holdSeed();
                listSessionsMock.mockReturnValue([spawnNamed()]);
                rollbackTo("rb-1");
                for (let poll = 0; poll < 2; poll += 1) {
                  expect(gatedEmits(await asOwnerAt(LIVE, () => unknownPoll()))).toHaveLength(0);
                  expect(lastSnapshot().ownerRollbackId).toBeUndefined();
                  expect(lastSnapshot().signals.has("merge_conflict")).toBe(true);
                }
                const known = await asOwnerAt(LIVE, () => knownPoll(dirtyView()));
                expect(conflictsFor(known)).toHaveLength(1);
                expect(lastSnapshot().ownerRollbackId).toBe("rb-1");
                expect(
                  conflictsFor(await asOwnerAt(LIVE, () => knownPoll(dirtyView()))),
                ).toHaveLength(0);
              });

              it("T44c (R11): a waiting rollback promotes nothing, then promotes once at the known poll", async () => {
                holdSeed();
                listSessionsMock.mockReturnValue([spawnNamed()]);
                // The first owning poll baselines the active CI failure; the conflict stays held.
                expect(
                  emitsFor(await asOwnerAt(LIVE, () => unknownPoll(ciFailing)), "github:ci_failed"),
                ).toHaveLength(1);
                rollbackTo("rb-1");
                for (let poll = 0; poll < 2; poll += 1) {
                  const emit = await asOwnerAt(LIVE, () => unknownPoll(ciFailing));
                  expect(gatedEmits(emit)).toHaveLength(0);
                  expect(lastSnapshot().ownerRollbackId).toBeUndefined();
                }
                const known = await asOwnerAt(LIVE, () => knownPoll(dirtyView(ciFailing)));
                expect(emitsFor(known, "github:ci_failed")).toHaveLength(1);
                expect(conflictsFor(known)).toHaveLength(1);
                expect(lastSnapshot().ownerRollbackId).toBe("rb-1");
                const again = await asOwnerAt(LIVE, () => knownPoll(dirtyView(ciFailing)));
                expect(gatedEmits(again)).toHaveLength(0);
              });

              it("T44b (R11): an accounted conflict still rolls back under UNKNOWN", async () => {
                holdSeed({ gatedOwnedOnce: true });
                listSessionsMock.mockReturnValue([spawnNamed()]);
                rollbackTo("rb-1");
                const emit = await asOwnerAt(LIVE, () => unknownPoll());
                expect(conflictsFor(emit)).toHaveLength(1);
                expect(lastSnapshot().ownerRollbackId).toBe("rb-1");
              });

              it("T41b (R11): a reattach that is still UNKNOWN emits nothing, the known poll emits once", async () => {
                holdSeed();
                listSessionsMock.mockReturnValue([spawnNamed()]);
                const unknownAt = (live: string) => asOwnerAt(live, () => unknownPoll());
                await unknownAt(LIVE);
                await unknownAt("HEAD");
                await unknownAt("HEAD");
                expect(gatedEmits(await unknownAt(LIVE))).toHaveLength(0);
                expect(lastSnapshot().signals.has("merge_conflict")).toBe(true);
                const known = await asOwnerAt(LIVE, () => knownPoll(dirtyView()));
                expect(conflictsFor(known)).toHaveLength(1);
              });

              it("T41c (R11): a superseded session saves no hold and mints no clear id under UNKNOWN", async () => {
                seed();
                const predecessor: StoredReviewSnapshot = {
                  ...storedSnapshot([h1b1()]),
                  labelEventsBaselined: IDENTITY,
                  gatedBaselineIdentity: IDENTITY,
                  gatedBaseline: new Map(),
                };
                readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", predecessor]]));
                listSessionsMock.mockReturnValue([parked(), newer()]);
                const poll = async (view: () => Promise<ReturnType<typeof vi.fn>>) => {
                  await view();
                  restartFrom(["api-a1b2", "api-e5f6"]);
                };
                await poll(() => unknownPoll());
                expect(predecessorWrites().at(-1)?.signals.has("merge_conflict")).toBe(false);
                expect(predecessorWrites().at(-1)?.mergeConflictClearId).toBeUndefined();
                await poll(() => unknownPoll());
                expect(predecessorWrites().at(-1)?.mergeConflictClearId).toBeUndefined();
                await poll(() => knownPoll(prView({ headRefOid: "h1" })));
                expect(predecessorWrites().at(-1)?.mergeConflictClearId).toBeDefined();
              });

              it("T43 (R11): a holding session keeps an unconfirmed conflict hold after its baseline empties", async () => {
                const ci = {
                  key: "ci_failed",
                  kind: "ci_failed" as const,
                  text: "CI is failing: old.",
                  revision: "h0:old",
                  ciRun: { head: "h0", checks: ["old"] },
                };
                const stale: StoredReviewSnapshot = {
                  ...storedSnapshot([h1b1()]),
                  labelEventsBaselined: IDENTITY,
                  gatedBaselineIdentity: IDENTITY,
                  gatedBaseline: new Map([["ci_failed", ci]]),
                  gatedOwnedOnce: true,
                  mergeConflictClearId: SEEDED_CLEAR_ID,
                };
                readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", stale]]));
                listSessionsMock.mockReturnValue([makeSession()]);
                // Push destination unreadable: unowned, holding. The stale CI entry is not
                // reproduced, so the baseline empties while the conflict hold stays unconfirmed.
                readBranchPushUrlMock.mockResolvedValue(null);
                const first = await unknownPoll();
                expect(gatedEmits(first)).toHaveLength(0);
                expect(lastSnapshot().gatedBaseline?.size).toBe(0);
                expect(lastSnapshot().signals.has("merge_conflict")).toBe(true);
                expect(lastSnapshot().mergeConflictClearId).toBe(SEEDED_CLEAR_ID);
                restartFromLast();
                const known = await knownPoll(dirtyView());
                expect(gatedEmits(known)).toHaveLength(0);
                expect(lastSnapshot().mergeConflictClearId).toBe(SEEDED_CLEAR_ID);
              });

              it("T43b (R11): a known poll while still unreadable never mints a clear id over a shown conflict", async () => {
                const unminted: StoredReviewSnapshot = {
                  ...storedSnapshot([h1b1()]),
                  labelEventsBaselined: IDENTITY,
                  gatedBaselineIdentity: IDENTITY,
                  gatedBaseline: new Map(),
                };
                readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", unminted]]));
                listSessionsMock.mockReturnValue([makeSession()]);
                readBranchPushUrlMock.mockResolvedValue(null);
                expect(gatedEmits(await unknownPoll())).toHaveLength(0);
                expect(lastSnapshot().mergeConflictClearId).toBeUndefined();
                restartFromLast();
                expect(gatedEmits(await knownPoll(dirtyView()))).toHaveLength(0);
                expect(lastSnapshot().mergeConflictClearId).toBeUndefined();
                restartFromLast();
                expect(gatedEmits(await knownPoll(dirtyView()))).toHaveLength(0);
                expect(lastSnapshot().mergeConflictClearId).toBeUndefined();
              });

              it("T42 (R11): a restore during an unconfirmed hold replays once, at the first known poll", async () => {
                holdSeed();
                listSessionsMock.mockReturnValue([makeSession()]);
                await unknownPoll();
                restartFromLast();
                readGitHubMergeConflictRestoreReplayMock.mockReturnValue("r1");
                expect(gatedEmits(await unknownPoll())).toHaveLength(0);
                expect(clearGitHubMergeConflictRestoreReplayMock).not.toHaveBeenCalled();
                restartFromLast();
                const known = await knownPoll(dirtyView());
                const sent = conflictsFor(known);
                expect(sent).toHaveLength(1);
                expect((sent[0]?.[1] as { signals: ReviewSignal[] }).signals[0]?.revision).toBe(
                  "h1:b1:restore:r1",
                );
                expect(clearGitHubMergeConflictRestoreReplayMock).toHaveBeenCalledTimes(1);
                restartFromLast();
                readGitHubMergeConflictRestoreReplayMock.mockReturnValue(undefined);
                expect(conflictsFor(await knownPoll(dirtyView()))).toHaveLength(0);
              });

              it("T42b (R11): an accounted conflict still replays on restore while UNKNOWN", async () => {
                holdSeed({ gatedOwnedOnce: true });
                listSessionsMock.mockReturnValue([makeSession()]);
                readGitHubMergeConflictRestoreReplayMock.mockReturnValue("r1");
                expect(conflictsFor(await unknownPoll())).toHaveLength(1);
              });

              it("T39b (R9): a conflict that cleared before mergeability was known emits nothing", async () => {
                const { first, failing } = await unknownFirstOwning();
                expect(emitsFor(first, "github:ci_failed")).toHaveLength(1);
                restartFromLast();
                mockLifecyclePoll(prView({ headRefOid: "h1", ...failing }));
                const clean = vi.fn();
                await pollOnce(clean);
                expect(conflictsFor(clean)).toHaveLength(0);
                expect(emitsFor(clean, "github:ci_failed")).toHaveLength(0);
              });

              it("T39c (R9): an UNKNOWN flap of an owner already owned once emits nothing", async () => {
                const owned: StoredReviewSnapshot = {
                  ...storedSnapshot([h1b1()]),
                  labelEventsBaselined: IDENTITY,
                  gatedBaselineIdentity: IDENTITY,
                  gatedBaseline: new Map([["merge_conflict", h1b1()]]),
                  gatedOwnedOnce: true,
                };
                readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", owned]]));
                listSessionsMock.mockReturnValue([makeSession()]);
                mockLifecyclePoll(prView({ ...unknown, headRefOid: "h1", ...baseTip("b1") }));
                ghMock.mockResolvedValueOnce(JSON.stringify(unknown));
                const emit = vi.fn();
                await pollOnce(emit);
                expect(gatedEmits(emit)).toHaveLength(0);
                expect(lastSnapshot().gatedBaseline?.has("merge_conflict")).toBe(true);
              });

              it("T42: the first-owner replay is not repeated while mergeability stays UNKNOWN", async () => {
                const failing = {
                  statusCheckRollup: [
                    { name: "build", conclusion: "FAILURE", status: "COMPLETED" },
                  ],
                };
                readReviewSourceSnapshotsMock.mockReturnValue(new Map());
                listSessionsMock.mockReturnValue([makeSession()]);
                const unknownPoll = async (): Promise<ReturnType<typeof vi.fn>> => {
                  mockLifecyclePoll(
                    prView({ ...unknown, headRefOid: "h1", ...baseTip("b1"), ...failing }),
                  );
                  ghMock.mockResolvedValueOnce(JSON.stringify(unknown));
                  const emit = vi.fn();
                  await pollOnce(emit);
                  return emit;
                };
                const ciEmits = (emit: ReturnType<typeof vi.fn>) =>
                  emitsFor(emit, "github:ci_failed");
                const first = await unknownPoll();
                expect(ciEmits(first)).toHaveLength(1);
                for (let poll = 0; poll < 2; poll += 1) {
                  restartFromLast();
                  expect(ciEmits(await unknownPoll())).toHaveLength(0);
                }
                restartFromLast();
                mockLifecyclePoll(dirtyView(failing));
                const confirmed = vi.fn();
                await pollOnce(confirmed);
                expect(conflictsFor(confirmed)).toHaveLength(1);
              });

              const OLD_IDENTITY = "github.com/acme/old#42";
              const ownerOldSnapshot = (
                extra: Partial<StoredReviewSnapshot>,
              ): StoredReviewSnapshot => ({
                ...storedSnapshot([]),
                gatedBaseline: new Map([["merge_conflict", h1b1()]]),
                gatedOwnedOnce: true,
                ...extra,
              });
              const pollAsOwner = async (snapshot: StoredReviewSnapshot, view: string) => {
                readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", snapshot]]));
                listSessionsMock.mockReturnValue([makeSession()]);
                mockLifecyclePoll(view);
                const emit = vi.fn();
                await pollOnce(emit);
                return emit;
              };

              it("T35 (R8): a same-number rebind to another repository drops the old baseline", async () => {
                seed();
                const old: StoredReviewSnapshot = {
                  ...storedSnapshot([]),
                  labelEventsBaselined: OLD_IDENTITY,
                  // Old repository's baseline lacks the request: carried, it would diff as new.
                  gatedBaseline: new Map(),
                  gatedOwnedOnce: true,
                };
                readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", old]]));
                listSessionsMock.mockReturnValue([parked(), newer()]);
                mockLifecyclePoll(crView());
                const emit = vi.fn();
                await pollOnce(emit);
                expect(predecessorWrites().at(-1)?.gatedBaselineIdentity).toBe(IDENTITY);
                // No identity-matched carry: the request is a silent first observation; the
                // active conflict replays once at the first owning poll.
                expect(emitsFor(emit, "github:changes_requested", "api-e5f6")).toHaveLength(0);
                expect(emitsFor(emit, "github:merge_conflict", "api-e5f6")).toHaveLength(1);
              });

              it("T35b (R8): an own session rebound to another repository replays once", async () => {
                const old = ownerOldSnapshot({ labelEventsBaselined: OLD_IDENTITY });
                const first = await pollAsOwner(old, dirtyView());
                expect(conflictsFor(first)).toHaveLength(1);
                expect(lastSnapshot().gatedBaselineIdentity).toBe(IDENTITY);
                restartFromLast();
                mockLifecyclePoll(dirtyView());
                const next = vi.fn();
                await pollOnce(next);
                expect(conflictsFor(next)).toHaveLength(0);
              });

              it("T35c (R8): an identity-less legacy snapshot is read by number", async () => {
                const legacy = storedSnapshot([
                  {
                    key: "ci_failed",
                    kind: "ci_failed",
                    text: "CI is failing: build.",
                    revision: "h1:build",
                    ciRun: { head: "h1", checks: ["build"] },
                  },
                ]);
                const failingAtH2 = prView({
                  headRefOid: "h2",
                  statusCheckRollup: [
                    { name: "build", conclusion: "FAILURE", status: "COMPLETED" },
                  ],
                });
                const first = await pollAsOwner(legacy, failingAtH2);
                expect(emitsFor(first, "github:ci_failed")).toHaveLength(1);
                expect(lastSnapshot().gatedBaselineIdentity).toBe(IDENTITY);
                restartFromLast();
                mockLifecyclePoll(failingAtH2);
                const next = vi.fn();
                await pollOnce(next);
                expect(emitsFor(next, "github:ci_failed")).toHaveLength(0);
              });

              it("T35c2 (R8): an unchanged alert in an identity-less legacy snapshot stays silent", async () => {
                const failing = prView({
                  headRefOid: "h1",
                  statusCheckRollup: [
                    { name: "build", conclusion: "FAILURE", status: "COMPLETED" },
                  ],
                });
                await pollAsOwner(storedSnapshot([]), failing);
                const held = lastSnapshot().signals.get("ci_failed");
                if (!held) throw new Error("expected ci_failed in the snapshot");
                const emit = await pollAsOwner(storedSnapshot([held]), failing);
                expect(emitsFor(emit, "github:ci_failed")).toHaveLength(0);
              });

              it("T37 (R9): an unowned poll after a rebind mints no baseline, so nothing carries", async () => {
                seed();
                const old: StoredReviewSnapshot = {
                  ...storedSnapshot([]),
                  labelEventsBaselined: OLD_IDENTITY,
                  gatedBaselineIdentity: OLD_IDENTITY,
                  gatedBaseline: new Map([["changes_requested", crStored]]),
                  gatedOwnedOnce: true,
                };
                readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", old]]));
                // Ineligible to prove the head: no worktree.
                listSessionsMock.mockReturnValue([{ ...parked(), worktree: false }]);
                mockLifecyclePoll(crView());
                await pollOnce(vi.fn());
                expect(predecessorWrites().at(-1)?.gatedBaselineIdentity).toBe(IDENTITY);
                expect(predecessorWrites().at(-1)?.gatedBaseline).toBeUndefined();
                restartFrom(["api-a1b2"]);
                listSessionsMock.mockReturnValue([parked(), newer()]);
                mockLifecyclePoll(crView());
                const emit = vi.fn();
                await pollOnce(emit);
                expect(emitsFor(emit, "github:changes_requested", "api-e5f6")).toHaveLength(0);
                expect(emitsFor(emit, "github:merge_conflict", "api-e5f6")).toHaveLength(1);
                restartFrom(["api-a1b2", "api-e5f6"]);
                mockLifecyclePoll(crView());
                const next = vi.fn();
                await pollOnce(next);
                expect(gatedEmits(next, "api-e5f6")).toHaveLength(0);
              });

              it("T37b (R9): a legacy predecessor never carries", async () => {
                seed();
                const legacy: StoredReviewSnapshot = {
                  ...storedSnapshot([conflictSignal({ revision: "h0:b0", changeKey: "h0:b0" })]),
                  labelEventsBaselined: IDENTITY,
                };
                readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", legacy]]));
                listSessionsMock.mockReturnValue([parked(), newer()]);
                mockLifecyclePoll(crView());
                const emit = vi.fn();
                await pollOnce(emit);
                // An accepted carry would diff the request as new and emit it.
                expect(emitsFor(emit, "github:changes_requested", "api-e5f6")).toHaveLength(0);
              });

              // Main diffs the first owning poll against a snapshot with no gated signals: every
              // active alert is new to a session that only saw the PR unowned.
              it("T37c (R9): a session unowned on its first polls emits every fresh alert once it owns", async () => {
                readReviewSourceSnapshotsMock.mockReturnValue(new Map());
                listSessionsMock.mockReturnValue([makeSession()]);
                readBranchPushUrlMock.mockResolvedValue("git@github.com:elsewhere/fork.git");
                const view = () => dirtyView({ reviewDecision: "CHANGES_REQUESTED", ...ciFailing });
                for (let poll = 0; poll < 2; poll += 1) {
                  mockLifecyclePoll(view());
                  const foreign = vi.fn();
                  await pollOnce(foreign);
                  expect(gatedEmits(foreign)).toHaveLength(0);
                  expect(lastSnapshot().gatedBaseline).toBeUndefined();
                  restartFromLast();
                }
                readBranchPushUrlMock.mockResolvedValue("git@github.com:acme/api.git");
                mockLifecyclePoll(view());
                const owned = vi.fn();
                await pollOnce(owned);
                expect(emitsFor(owned, "github:changes_requested")).toHaveLength(1);
                expect(emitsFor(owned, "github:ci_failed")).toHaveLength(1);
                expect(conflictsFor(owned)).toHaveLength(1);
                restartFromLast();
                mockLifecyclePoll(view());
                const next = vi.fn();
                await pollOnce(next);
                expect(gatedEmits(next)).toHaveLength(0);
              });

              it("T35d (R8): the baseline identity outranks an absent label identity", async () => {
                const old = ownerOldSnapshot({ gatedBaselineIdentity: OLD_IDENTITY });
                const emit = await pollAsOwner(old, dirtyView());
                expect(conflictsFor(emit)).toHaveLength(1);
              });

              describe("undelivered predecessor items at handoff (R8)", () => {
                const pendingBatch = (
                  batch: Record<string, unknown> = {},
                  record: Record<string, unknown> = {},
                  sourceId = "pr-watch",
                ) =>
                  new Map([
                    [
                      "queue",
                      {
                        queueKey: "queue",
                        projectId: "api",
                        triggerId: "trigger",
                        sourceId,
                        batch: {
                          kind: "review",
                          providerId: "github",
                          projectId: "api",
                          sourceId,
                          sessionId: "api-a1b2",
                          prNumber: 42,
                          prUrl: "https://github.com/acme/api/pull/42",
                          prTitle: "Fix",
                          signals: [crStored],
                          ...batch,
                        },
                        ...record,
                      },
                    ],
                  ]);
                const claim = (submission?: Record<string, unknown>) => ({
                  claim: {
                    controllerId: "c",
                    routeLeaseId: "r",
                    claimId: "id",
                    claimedAt: "2026-04-26T10:00:00.000Z",
                    ...(submission ? { submission } : {}),
                  },
                });
                // The queue's item identity: dedupe key plus a content fingerprint.
                const crItem = () => ({
                  itemKey: JSON.stringify(["github", 42, "changes_requested"]),
                  fingerprint: createHash("sha256")
                    .update(
                      JSON.stringify([crStored.kind, crStored.text, crStored.revision ?? null]),
                    )
                    .digest("hex"),
                });
                const attempted = (deliveryAttempts: number) => ({
                  ...crItem(),
                  deliveryAttempts,
                  nextAttemptAt: 0,
                });
                const handoffPoll = async (
                  pending: ReturnType<typeof pendingBatch> | undefined,
                ) => {
                  seedPredecessor(storedSnapshot([crStored]));
                  readPendingSendBatchesMock.mockReturnValue(pending ?? new Map());
                  const emit = vi.fn();
                  listSessionsMock.mockReturnValue([parked(), newer()]);
                  mockLifecyclePoll(crView());
                  await pollOnce(emit);
                  return emit;
                };

                it("T36: an undelivered predecessor request reaches the successor once", async () => {
                  const emit = await handoffPoll(pendingBatch());
                  expect(emitsFor(emit, "github:changes_requested", "api-e5f6")).toHaveLength(1);
                  expect(gatedEmits(emit, "api-a1b2")).toHaveLength(0);
                  restartFrom(["api-a1b2", "api-e5f6"]);
                  mockLifecyclePoll(crView());
                  const next = vi.fn();
                  await pollOnce(next);
                  expect(emitsFor(next, "github:changes_requested", "api-e5f6")).toHaveLength(0);
                });

                it("T36b: a delivered predecessor request is not re-emitted", async () => {
                  const emit = await handoffPoll(undefined);
                  expect(emitsFor(emit, "github:changes_requested", "api-e5f6")).toHaveLength(0);
                });

                // Delivery may have started: never replayed to the successor.
                it.each([
                  [
                    "T36c a confirmed submission",
                    claim({ phase: "submitting", confirmed: true, items: [crItem()] }),
                  ],
                  ["T36e a preparing claim", claim({ phase: "preparing" })],
                  [
                    "T36f an unconfirmed submission",
                    claim({ phase: "submitting", items: [crItem()] }),
                  ],
                ])("%s keeps the request fenced", async (_name, record) => {
                  const emit = await handoffPoll(pendingBatch({}, record));
                  expect(emitsFor(emit, "github:changes_requested", "api-e5f6")).toHaveLength(0);
                });

                // A definitely rejected item stays queued with no claim: the queue retries it
                // for the predecessor, so the successor takes it over exactly once.
                it("T36g: a rejected, unclaimed item with a charged attempt reaches the successor once", async () => {
                  const emit = await handoffPoll(
                    pendingBatch(
                      {},
                      {
                        retryAccounting: [{ ...attempted(1), nextAttemptAt: Date.now() + 60_000 }],
                      },
                    ),
                  );
                  expect(emitsFor(emit, "github:changes_requested", "api-e5f6")).toHaveLength(1);
                  restartFrom(["api-a1b2", "api-e5f6"]);
                  mockLifecyclePoll(crView());
                  const next = vi.fn();
                  await pollOnce(next);
                  expect(emitsFor(next, "github:changes_requested", "api-e5f6")).toHaveLength(0);
                });

                // The queue drops an exhausted item and keeps its retryable neighbour: only the
                // neighbour is undelivered, the exhausted one stays fenced in the carry.
                it("T36i: an exhausted item stays fenced while a retryable batch mate reaches the successor", async () => {
                  const conflict = h1b1();
                  const conflictItem = {
                    itemKey: JSON.stringify(["github", 42, "merge_conflict"]),
                    fingerprint: createHash("sha256")
                      .update(
                        JSON.stringify([conflict.kind, conflict.text, conflict.revision ?? null]),
                      )
                      .digest("hex"),
                  };
                  seedPredecessor(storedSnapshot([crStored, conflict]));
                  readPendingSendBatchesMock.mockReturnValue(
                    pendingBatch(
                      { signals: [crStored, conflict] },
                      {
                        retryAccounting: [
                          attempted(8),
                          { ...conflictItem, deliveryAttempts: 1, nextAttemptAt: 0 },
                        ],
                      },
                    ),
                  );
                  listSessionsMock.mockReturnValue([parked(), newer()]);
                  mockLifecyclePoll(crView());
                  const emit = vi.fn();
                  await pollOnce(emit);
                  expect(emitsFor(emit, "github:changes_requested", "api-e5f6")).toHaveLength(0);
                  // The conflict is an alert kind: the successor's first owning poll replays it.
                  expect(emitsFor(emit, "github:merge_conflict", "api-e5f6")).toHaveLength(1);
                });

                it("T36h: a queued item of another revision keeps the carried baseline", async () => {
                  const older = { ...crStored, text: "Changes requested earlier." };
                  const emit = await handoffPoll(pendingBatch({ signals: [older] }));
                  expect(emitsFor(emit, "github:changes_requested", "api-e5f6")).toHaveLength(0);
                });

                it.each([
                  ["another session", { sessionId: "api-other" }, "pr-watch"],
                  [
                    "another PR number",
                    { prNumber: 43, prUrl: "https://github.com/acme/api/pull/43" },
                    "pr-watch",
                  ],
                  [
                    "the same number in another repository",
                    { prUrl: "https://github.com/acme/old/pull/42" },
                    "pr-watch",
                  ],
                  ["another source", {}, "other-source"],
                ])("T36d: ignores a pending batch for %s", async (_name, batch, sourceId) => {
                  const emit = await handoffPoll(pendingBatch(batch, {}, sourceId));
                  expect(emitsFor(emit, "github:changes_requested", "api-e5f6")).toHaveLength(0);
                });
              });

              it("T34: a signal filtered by another session's claim emits once the claim lifts", async () => {
                readReviewSourceSnapshotsMock.mockReturnValue(
                  new Map([["api-a1b2", storedSnapshot([])]]),
                );
                listSessionsMock.mockReturnValue([makeSession()]);
                readPrAlertOwnershipMock.mockReturnValue({ state: "owned", sessionId: "other" });
                mockLifecyclePoll(dirtyView());
                const claimed = vi.fn();
                await pollOnce(claimed);
                expect(conflictsFor(claimed)).toHaveLength(0);
                expect(lastSnapshot().gatedBaseline?.has("merge_conflict")).toBe(false);
                restartFromLast();
                readPrAlertOwnershipMock.mockReturnValue({ state: "unclaimed" });
                mockLifecyclePoll(dirtyView());
                const released = vi.fn();
                await pollOnce(released);
                expect(conflictsFor(released)).toHaveLength(1);
                restartFromLast();
                mockLifecyclePoll(dirtyView());
                const again = vi.fn();
                await pollOnce(again);
                expect(conflictsFor(again)).toHaveLength(0);
              });
            });
          });
        });
      });
    });
  });

  function prView(overrides: Record<string, unknown> = {}): string {
    return JSON.stringify({
      number: 42,
      title: "Fix CI alert",
      url: "https://github.com/acme/api/pull/42",
      headRefName: "feature/native-pr-binding",
      headRepository: { nameWithOwner: "acme/api" },
      author: { login: "someone-else" },
      reviewDecision: null,
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      statusCheckRollup: [{ name: "workflow", conclusion: "SUCCESS" }],
      isDraft: false,
      state: "OPEN",
      ...overrides,
    });
  }

  // gh call order for a bound PR session in collectSignals:
  // pr view, pr checks, review comments, issue comments, reviews.
  function mockLifecyclePoll(prViewJson: string, reviewsJson = "[]"): void {
    ghMock
      .mockResolvedValueOnce(prViewJson)
      .mockResolvedValueOnce("[]")
      .mockResolvedValueOnce("[]")
      .mockResolvedValueOnce("[]")
      .mockResolvedValueOnce(reviewsJson);
  }

  beforeEach(() => {
    ghMock.mockReset();
    readBranchPushUrlMock.mockReset().mockResolvedValue("git@github.com:acme/api.git");
  });

  // Interval ticks never fire under vitest fake timers here (node:timers), so a
  // second poll is driven explicitly through runOnStart().
  async function startRepollable(
    emit: (name: string, data?: unknown) => void,
    selfMarker?: string,
  ) {
    return githubSourceModule.start({
      sourceId: "pr-watch",
      projectId: "api",
      dataDir: "/tmp/spur-data",
      config: {
        type: "github",
        intervalMs: 3_600_000,
        runOnStart: true,
        emitExisting: false,
        ...(selfMarker ? { selfMarker } : {}),
      },
      emit,
      signal: new AbortController().signal,
      logger: { info: vi.fn(), warn: vi.fn() },
      resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
    });
  }

  async function startLifecycle(
    emit: (name: string, data?: unknown) => void,
    selfMarker?: string,
    ignoreChecks?: string[],
  ) {
    return githubSourceModule.start({
      sourceId: "pr-watch",
      projectId: "api",
      dataDir: "/tmp/spur-data",
      config: {
        type: "github",
        intervalMs: 60_000,
        runOnStart: false,
        emitExisting: false,
        ...(selfMarker ? { selfMarker } : {}),
        ...(ignoreChecks ? { ignoreChecks } : {}),
      },
      emit,
      signal: new AbortController().signal,
      logger: { info: vi.fn(), warn: vi.fn() },
      resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
    });
  }

  async function pollCiSignal(
    rollup: unknown[],
    ignoreChecks?: string[],
  ): Promise<{ signal: ReviewSignal | undefined; emit: ReturnType<typeof vi.fn> }> {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
    listSessionsMock.mockReturnValue([makeSession()]);
    ghMock
      .mockResolvedValueOnce(prView({ statusCheckRollup: rollup }))
      .mockResolvedValueOnce("[]")
      .mockResolvedValueOnce("[]")
      .mockResolvedValueOnce("[]")
      .mockResolvedValueOnce("[]");
    const emit = vi.fn();
    const handle = await startLifecycle(emit, undefined, ignoreChecks);
    const snapshot = writeReviewSourceSnapshotMock.mock.calls[0]?.[5] as ReviewSnapshot;
    handle.stop();
    return { signal: snapshot.signals.get("ci_failed"), emit };
  }
  const rolledRun = (
    conclusion: string,
    suite: { id: number; createdAt: string; app: number; workflow: number | null },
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
          : { event: "pull_request", workflow: { databaseId: suite.workflow } },
    },
  });

  it("emits no ci_failed for a cancelled run superseded by a later suite of the same workflow", async () => {
    const { signal } = await pollCiSignal([
      rolledRun("CANCELLED", { id: 1, createdAt: "2026-01-01T00:00:00Z", app: 5, workflow: 7 }),
      rolledRun("SUCCESS", { id: 2, createdAt: "2026-01-01T00:05:00Z", app: 5, workflow: 7 }),
    ]);
    expect(signal).toBeUndefined();
  });

  it("emits ci_failed when another app publishes a later success under the same name", async () => {
    const { signal } = await pollCiSignal([
      rolledRun("FAILURE", { id: 1, createdAt: "2026-01-01T00:00:00Z", app: 5, workflow: null }),
      rolledRun("SUCCESS", { id: 2, createdAt: "2026-01-01T00:05:00Z", app: 6, workflow: null }),
    ]);
    expect(signal?.text).toBe("CI is failing: Labeler.");
  });

  it("ignoreChecks drops ci_failed when only ignored checks fail", async () => {
    const { signal, emit } = await pollCiSignal(
      [
        { name: "approvals", conclusion: "FAILURE", status: "COMPLETED" },
        { name: "Spur Approval Gate", conclusion: "FAILURE", status: "COMPLETED" },
      ],
      ["approvals", "Spur Approval Gate"],
    );
    expect(signal).toBeUndefined();
    expect(emit).not.toHaveBeenCalledWith("github:ci_failed", expect.anything());
  });

  it("ignoreChecks keeps non-ignored failing checks in ci_failed", async () => {
    const { signal } = await pollCiSignal(
      [
        { name: "approvals", conclusion: "FAILURE", status: "COMPLETED" },
        { name: "Labeler", conclusion: "FAILURE", status: "COMPLETED" },
      ],
      ["approvals"],
    );
    expect(signal?.text).toBe("CI is failing: Labeler.");
  });

  it("emits github:ready_for_review when a draft PR becomes ready", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
    listSessionsMock.mockReturnValue([makeSession()]);
    mockLifecyclePoll(prView({ isDraft: false }));
    const emit = vi.fn();

    const handle = await startLifecycle(emit);

    expect(emit).toHaveBeenCalledWith(
      "github:ready_for_review",
      expect.objectContaining({
        signals: [expect.objectContaining({ key: "ready_for_review" })],
      }),
    );
    handle.stop();
  });

  it("does not emit github:ready_for_review while the PR is a draft", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
    listSessionsMock.mockReturnValue([makeSession()]);
    mockLifecyclePoll(prView({ isDraft: true }));
    const emit = vi.fn();

    const handle = await startLifecycle(emit);

    expect(emit).not.toHaveBeenCalledWith("github:ready_for_review", expect.anything());
    const snapshot = writeReviewSourceSnapshotMock.mock.calls[0]?.[5] as ReviewSnapshot;
    expect(snapshot.signals.has("ready_for_review")).toBe(false);
    handle.stop();
  });

  describe("github label events", () => {
    const LABEL = "review:requested";
    const timeline = (...events: Array<[string, string, string]>): Record<string, unknown> => ({
      timelineItems: {
        nodes: events.map(([__typename, id, name]) => ({ __typename, id, label: { name } })),
      },
    });
    const added = (id: string, name = LABEL): [string, string, string] => [
      "LabeledEvent",
      id,
      name,
    ];
    const removed = (id: string, name = LABEL): [string, string, string] => [
      "UnlabeledEvent",
      id,
      name,
    ];
    const PR_IDENTITY = "github.com/acme/api#42";
    const baselined = (
      signals: ReviewSignal[] = [],
      identity: string = PR_IDENTITY,
    ): ReviewSnapshot => ({
      ...storedSnapshot(signals),
      labelEventsBaselined: identity,
    });
    const lane = (id = "review-lane-1"): SessionRecord =>
      makeSession({
        id,
        workspaceId: id,
        worktreePath: `/tmp/spur-worktrees/${id}`,
        branch: "review-aaaa",
      });
    const labelEmits = (emit: ReturnType<typeof vi.fn>, name: string): unknown[][] =>
      emit.mock.calls.filter(([emitted]) => emitted === name);
    const labelSignals = (emit: ReturnType<typeof vi.fn>, name: string): unknown[] =>
      labelEmits(emit, name).flatMap(([, data]) => (data as { signals: unknown[] }).signals);
    const writtenSnapshot = (): ReviewSnapshot =>
      writeReviewSourceSnapshotMock.mock.calls[0]?.[5] as ReviewSnapshot;
    const labelSignal = (id: string, name = LABEL): ReviewSignal => ({
      key: `label_added:${id}`,
      kind: "label_added",
      label: name,
      text: `Label ${name} added.`,
      changeKey: id,
      revision: id,
    });

    it("emits label_added once per lane", async () => {
      readReviewSourceSnapshotsMock.mockReturnValue(
        new Map([
          ["review-lane-1", baselined()],
          ["review-lane-2", baselined()],
        ]),
      );
      listSessionsMock.mockReturnValue([lane("review-lane-1"), lane("review-lane-2")]);
      const node = {
        ...(JSON.parse(prView({ ...timeline(added("LE_1")), headRefOid: "head-1" })) as Record<
          string,
          unknown
        >),
        commits: { nodes: [] },
        reviewThreads: { nodes: [] },
        reviews: { nodes: [] },
        comments: { nodes: [] },
      };
      ghTransportMock.mockReset().mockResolvedValueOnce(
        JSON.stringify({
          data: {
            rateLimit: { cost: 1, remaining: 4_800, resetAt: "2026-06-19T11:00:00.000Z" },
            r: { a0: node, a1: node },
          },
        }),
      );
      const emit = vi.fn();

      const handle = await startLifecycle(emit);

      expect(ghTransportMock.mock.calls[0]?.join(" ")).toContain("timelineItems(");
      const emits = labelEmits(emit, "github:label_added");
      expect(emits).toHaveLength(2);
      expect(emits.map(([, data]) => (data as { sessionId: string }).sessionId).sort()).toEqual([
        "review-lane-1",
        "review-lane-2",
      ]);
      for (const [, data] of emits) {
        expect((data as { signals: unknown[] }).signals).toEqual([
          expect.objectContaining({
            key: "label_added:LE_1",
            kind: "label_added",
            label: LABEL,
            changeKey: "LE_1",
          }),
        ]);
      }
      handle.stop();
    });

    it("no re-emit on re-poll", async () => {
      readReviewSourceSnapshotsMock.mockReturnValue(new Map([["review-lane-1", baselined()]]));
      listSessionsMock.mockReturnValue([lane()]);
      mockLifecyclePoll(prView(timeline(added("LE_1"))));
      mockLifecyclePoll(prView(timeline(added("LE_1"))));
      const emit = vi.fn();

      const handle = await startRepollable(emit);
      handle.runOnStart?.();
      await flushPollCycle();
      expect(labelEmits(emit, "github:label_added")).toHaveLength(1);
      handle.runOnStart?.();
      await flushPollCycle();

      expect(labelEmits(emit, "github:label_added")).toHaveLength(1);
      handle.stop();
    });

    it("no re-emit after restart", async () => {
      readReviewSourceSnapshotsMock.mockReturnValue(
        new Map([["review-lane-1", baselined([labelSignal("LE_1")])]]),
      );
      listSessionsMock.mockReturnValue([lane()]);
      mockLifecyclePoll(prView(timeline(added("LE_1"))));
      const emit = vi.fn();

      const handle = await startLifecycle(emit);

      expect(labelEmits(emit, "github:label_added")).toHaveLength(0);
      handle.stop();
    });

    it("remove and re-add within one poll emits again", async () => {
      readReviewSourceSnapshotsMock.mockReturnValue(
        new Map([["review-lane-1", baselined([labelSignal("LE_1")])]]),
      );
      listSessionsMock.mockReturnValue([lane()]);
      mockLifecyclePoll(prView(timeline(added("LE_1"), removed("UNLE_2"), added("LE_3"))));
      const emit = vi.fn();

      const handle = await startLifecycle(emit);

      expect(labelSignals(emit, "github:label_added")).toEqual([
        expect.objectContaining({ key: "label_added:LE_3", label: LABEL }),
      ]);
      expect(labelSignals(emit, "github:label_removed")).toEqual([
        expect.objectContaining({ key: "label_removed:UNLE_2", label: LABEL }),
      ]);
      handle.stop();
    });

    it("first observation is silent", async () => {
      readReviewSourceSnapshotsMock.mockReturnValue(new Map());
      listSessionsMock.mockReturnValue([lane()]);
      mockLifecyclePoll(prView(timeline(added("LE_1"))));
      const emit = vi.fn();

      const handle = await startLifecycle(emit);

      expect(labelEmits(emit, "github:label_added")).toHaveLength(0);
      expect(writtenSnapshot().labelEventsBaselined).toBe(PR_IDENTITY);
      expect(writtenSnapshot().signals.has("label_added:LE_1")).toBe(true);
      handle.stop();
    });

    it("same PR number in another repository is silent", async () => {
      readReviewSourceSnapshotsMock.mockReturnValue(
        new Map([["review-lane-1", baselined([], "github.com/other/api#42")]]),
      );
      listSessionsMock.mockReturnValue([lane()]);
      mockLifecyclePoll(prView(timeline(added("LE_1"))));
      const emit = vi.fn();

      const handle = await startLifecycle(emit);

      expect(labelEmits(emit, "github:label_added")).toHaveLength(0);
      expect(writtenSnapshot().labelEventsBaselined).toBe(PR_IDENTITY);
      handle.stop();
    });

    it("snapshot without the baseline flag is silent and gets the flag", async () => {
      readReviewSourceSnapshotsMock.mockReturnValue(
        new Map([["review-lane-1", storedSnapshot([])]]),
      );
      listSessionsMock.mockReturnValue([lane()]);
      mockLifecyclePoll(prView(timeline(added("LE_1"))));
      const emit = vi.fn();

      const handle = await startLifecycle(emit);

      expect(labelEmits(emit, "github:label_added")).toHaveLength(0);
      expect(writtenSnapshot().labelEventsBaselined).toBe(PR_IDENTITY);
      handle.stop();
    });

    it("owner session receives label events", async () => {
      readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", baselined()]]));
      listSessionsMock.mockReturnValue([makeSession()]);
      mockLifecyclePoll(prView(timeline(added("LE_1", "review:done"))));
      const emit = vi.fn();

      const handle = await startLifecycle(emit);

      expect(labelSignals(emit, "github:label_added")).toEqual([
        expect.objectContaining({ key: "label_added:LE_1", label: "review:done" }),
      ]);
      handle.stop();
    });

    it("terminal PR has no label signals", async () => {
      for (const state of ["CLOSED", "MERGED"]) {
        writeReviewSourceSnapshotMock.mockClear();
        readReviewSourceSnapshotsMock.mockReturnValue(new Map([["review-lane-1", baselined()]]));
        listSessionsMock.mockReturnValue([lane()]);
        mockLifecyclePoll(prView({ ...timeline(added("LE_1")), state }));
        const emit = vi.fn();

        const handle = await startLifecycle(emit);

        expect(labelEmits(emit, "github:label_added"), state).toHaveLength(0);
        const written = writeReviewSourceSnapshotMock.mock.calls[0]?.[5] as
          | ReviewSnapshot
          | undefined;
        expect(written?.signals.has("label_added:LE_1") ?? false, state).toBe(false);
        handle.stop();
      }
    });
  });

  it("emits github:review_requested when the viewer is newly requested", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
    listSessionsMock.mockReturnValue([makeSession()]);
    mockLifecyclePoll(prView(reviewRequests("review-bot")));
    const emit = vi.fn();

    const handle = await startLifecycle(emit);

    expect(emit).toHaveBeenCalledWith(
      "github:review_requested",
      expect.objectContaining({
        signals: [
          expect.objectContaining({
            key: "review_requested",
            kind: "review_requested",
            text: "Review requested from review-bot on this PR.",
          }),
        ],
      }),
    );
    handle.stop();
  });

  it("re-emits github:review_requested on a re-request after the review was submitted", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
    listSessionsMock.mockReturnValue([makeSession()]);
    // Submitting a review clears the request; the author's re-request adds it back.
    mockLifecyclePoll(prView(reviewRequests("review-bot")));
    mockLifecyclePoll(
      prView(reviewRequests()),
      JSON.stringify([{ id: 7, state: "CHANGES_REQUESTED", user: { login: "review-bot" } }]),
    );
    mockLifecyclePoll(prView(reviewRequests("review-bot")));
    const emit = vi.fn();

    const handle = await startRepollable(emit);
    handle.runOnStart?.();
    await flushPollCycle();
    expect(emit).toHaveBeenCalledWith("github:review_requested", expect.anything());

    emit.mockClear();
    handle.runOnStart?.();
    await flushPollCycle();
    expect(emit).not.toHaveBeenCalledWith("github:review_requested", expect.anything());

    handle.runOnStart?.();
    await flushPollCycle();

    expect(ghMock).toHaveBeenCalledTimes(15);
    expect(emit).toHaveBeenCalledWith(
      "github:review_requested",
      expect.objectContaining({
        signals: [expect.objectContaining({ key: "review_requested" })],
      }),
    );
    handle.stop();
  });

  it("emits no github:review_requested for a submitted REQUEST_CHANGES review or a head push", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
    listSessionsMock.mockReturnValue([makeSession()]);
    // The viewer's own CHANGES_REQUESTED review is outbound, and a later push
    // moves the head without ever re-requesting a review.
    mockLifecyclePoll(
      prView({ ...reviewRequests(), reviewDecision: "CHANGES_REQUESTED" }),
      JSON.stringify([{ id: 7, state: "CHANGES_REQUESTED", user: { login: "review-bot" } }]),
    );
    mockLifecyclePoll(
      prView({
        ...reviewRequests(),
        reviewDecision: "CHANGES_REQUESTED",
        headRefOid: "bbbbbbb2222222222222",
      }),
      JSON.stringify([{ id: 7, state: "CHANGES_REQUESTED", user: { login: "review-bot" } }]),
    );
    const emit = vi.fn();

    const handle = await startRepollable(emit);
    handle.runOnStart?.();
    await flushPollCycle();
    handle.runOnStart?.();
    await flushPollCycle();

    expect(ghMock).toHaveBeenCalledTimes(10);
    expect(emit).not.toHaveBeenCalledWith("github:review_requested", expect.anything());
    const snapshot = writeReviewSourceSnapshotMock.mock.calls[0]?.[5] as ReviewSnapshot;
    expect(snapshot.signals.has("review_requested")).toBe(false);
    handle.stop();
  });

  it("emits no github:review_requested when another account is the requested reviewer", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
    listSessionsMock.mockReturnValue([makeSession()]);
    mockLifecyclePoll(prView(reviewRequests("someone-else")));
    const emit = vi.fn();

    const handle = await startLifecycle(emit);

    expect(emit).not.toHaveBeenCalledWith("github:review_requested", expect.anything());
    handle.stop();
  });

  it("keeps github:merged and drops the review request on a merged PR", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
    listSessionsMock.mockReturnValue([makeSession()]);
    mockLifecyclePoll(prView({ ...reviewRequests("review-bot"), state: "MERGED" }));
    const emit = vi.fn();

    const handle = await startLifecycle(emit);

    expect(emit).toHaveBeenCalledWith(
      "github:merged",
      expect.objectContaining({ signals: [expect.objectContaining({ kind: "merged" })] }),
    );
    expect(emit).not.toHaveBeenCalledWith("github:review_requested", expect.anything());
    handle.stop();
  });

  it("polls a bound worktree:false session and emits its review request", async () => {
    // int-review desks run worktree:false against a real checkout path. Poll
    // eligibility keys off worktreePath existing, never the worktree flag.
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
    listSessionsMock.mockReturnValue([makeSession({ worktree: false })]);
    mockLifecyclePoll(prView(reviewRequests("review-bot")));
    const emit = vi.fn();

    const handle = await startLifecycle(emit);

    expect(emit).toHaveBeenCalledWith(
      "github:review_requested",
      expect.objectContaining({
        signals: [expect.objectContaining({ key: "review_requested" })],
      }),
    );
    handle.stop();
  });

  it("emits github:approved once per reviewer and not again on a second poll", async () => {
    vi.useFakeTimers();
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
    listSessionsMock.mockReturnValue([makeSession()]);
    // First poll, then the second poll fired by the interval timer.
    mockLifecyclePoll(prView(), JSON.stringify([{ state: "APPROVED", user: { login: "alice" } }]));
    mockLifecyclePoll(prView(), JSON.stringify([{ state: "APPROVED", user: { login: "alice" } }]));
    const emit = vi.fn();

    const handle = await startLifecycle(emit);

    expect(emit).toHaveBeenCalledWith(
      "github:approved",
      expect.objectContaining({
        signals: [expect.objectContaining({ key: "approved:alice" })],
      }),
    );

    emit.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(emit).not.toHaveBeenCalledWith("github:approved", expect.anything());
    handle.stop();
  });

  it("emits github:approved per distinct reviewer only", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
    listSessionsMock.mockReturnValue([makeSession()]);
    mockLifecyclePoll(
      prView(),
      JSON.stringify([
        { state: "APPROVED", user: { login: "alice" } },
        { state: "APPROVED", user: { login: "alice" } },
        { state: "COMMENTED", user: { login: "bob" } },
      ]),
    );
    const emit = vi.fn();

    const handle = await startLifecycle(emit);

    const approvedCalls = emit.mock.calls.filter((call) => call[0] === "github:approved");
    expect(approvedCalls).toHaveLength(1);
    expect(approvedCalls[0]?.[1]).toMatchObject({
      signals: [expect.objectContaining({ key: "approved:alice" })],
    });
    handle.stop();
  });

  it("keeps deleted-account approvals distinct and uses real logins verbatim", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
    listSessionsMock.mockReturnValue([makeSession()]);
    mockLifecyclePoll(
      prView(),
      JSON.stringify([
        { id: 111, state: "APPROVED", user: null },
        { id: 222, state: "APPROVED", user: { login: null } },
        { id: 333, state: "APPROVED", user: { login: "carol" } },
      ]),
    );
    const emit = vi.fn();

    const handle = await startLifecycle(emit);

    const approvedCalls = emit.mock.calls.filter((call) => call[0] === "github:approved");
    expect(approvedCalls).toHaveLength(1);
    const signals = (approvedCalls[0]?.[1] as { signals: Array<{ key: string; text: string }> })
      .signals;
    const keys = signals.map((signal) => signal.key);
    expect(keys).toContain("approved:deleted-user-111");
    expect(keys).toContain("approved:deleted-user-222");
    expect(keys).toContain("approved:carol");
    expect(new Set(keys).size).toBe(keys.length);
    const carol = signals.find((signal) => signal.key === "approved:carol");
    expect(carol?.text).toBe("carol approved this PR.");
    const ghost = signals.find((signal) => signal.key === "approved:deleted-user-111");
    expect(ghost?.text).toBe("A former user approved this PR.");
    handle.stop();
  });

  it("emits a comment signal for a COMMENTED review body with no inline comments", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
    listSessionsMock.mockReturnValue([makeSession()]);
    mockLifecyclePoll(
      prView(),
      JSON.stringify([
        { id: 555, state: "COMMENTED", body: "please rename the helper", user: { login: "bob" } },
      ]),
    );
    const emit = vi.fn();

    const handle = await startLifecycle(emit);

    expect(emit).toHaveBeenCalledWith(
      "github:comment",
      expect.objectContaining({
        signals: [
          expect.objectContaining({
            key: "review:555",
            text: 'New review from bob: "please rename the helper"',
          }),
        ],
      }),
    );
    expect(recordCommentSeenMock).not.toHaveBeenCalled();
    handle.stop();
  });

  it("moves the PR-wide comment change key for a new review id below an issue comment id", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
    listSessionsMock.mockReturnValue([makeSession()]);
    ghMock
      .mockResolvedValueOnce(prView())
      .mockResolvedValueOnce("[]")
      .mockResolvedValueOnce("[]")
      .mockResolvedValueOnce(
        JSON.stringify([{ id: 9001, body: "first pass please", user: { login: "alice" } }]),
      )
      .mockResolvedValueOnce(
        JSON.stringify([
          { id: 601, state: "COMMENTED", body: "please rename the helper", user: { login: "bob" } },
        ]),
      );
    const emit = vi.fn();

    const handle = await startLifecycle(emit);

    const snapshot = writeReviewSourceSnapshotMock.mock.calls[0]?.[5] as ReviewSnapshot;
    expect(snapshot.signals.get("review:601")?.changeKey).toBe("ic:9001|rv:601");
    expect(snapshot.signals.get("comment:9001")?.changeKey).toBe("ic:9001|rv:601");
    handle.stop();
  });

  it("ignores a review with an empty body and no approval", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
    listSessionsMock.mockReturnValue([makeSession()]);
    mockLifecyclePoll(
      prView(),
      JSON.stringify([{ id: 556, state: "COMMENTED", body: "", user: { login: "bob" } }]),
    );
    const emit = vi.fn();

    const handle = await startLifecycle(emit);

    expect(emit).not.toHaveBeenCalledWith("github:comment", expect.anything());
    const snapshot = writeReviewSourceSnapshotMock.mock.calls[0]?.[5] as ReviewSnapshot;
    expect(snapshot.signals.has("review:556")).toBe(false);
    handle.stop();
  });

  it("emits only the approval, not a body signal, for an APPROVED review with a body", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
    listSessionsMock.mockReturnValue([makeSession()]);
    mockLifecyclePoll(
      prView(),
      JSON.stringify([
        { id: 557, state: "APPROVED", body: "LGTM, one nit inline", user: { login: "carol" } },
      ]),
    );
    const emit = vi.fn();

    const handle = await startLifecycle(emit);

    expect(emit).toHaveBeenCalledWith(
      "github:approved",
      expect.objectContaining({
        signals: [expect.objectContaining({ key: "approved:carol" })],
      }),
    );
    // An APPROVED body must not emit a non-lifecycle comment: it would bypass first-run
    // baseline suppression and re-surface a stale approval on a session's first poll.
    expect(emit).not.toHaveBeenCalledWith("github:comment", expect.anything());
    const snapshot = writeReviewSourceSnapshotMock.mock.calls[0]?.[5] as ReviewSnapshot;
    expect(snapshot.signals.has("review:557")).toBe(false);
    handle.stop();
  });

  it("ignores a DISMISSED review body", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
    listSessionsMock.mockReturnValue([makeSession()]);
    mockLifecyclePoll(
      prView(),
      JSON.stringify([
        { id: 558, state: "DISMISSED", body: "was blocking, now moot", user: { login: "carol" } },
      ]),
    );
    const emit = vi.fn();

    const handle = await startLifecycle(emit);

    expect(emit).not.toHaveBeenCalledWith("github:comment", expect.anything());
    const snapshot = writeReviewSourceSnapshotMock.mock.calls[0]?.[5] as ReviewSnapshot;
    expect(snapshot.signals.has("review:558")).toBe(false);
    handle.stop();
  });

  it("does not re-fire a review body when its only change is a state transition", async () => {
    vi.useFakeTimers();
    // Same review id + body across polls; state flips COMMENTED -> DISMISSED. Because
    // state is absent from the dedup text and DISMISSED is filtered, no re-emit fires.
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
    listSessionsMock.mockReturnValue([makeSession()]);
    mockLifecyclePoll(
      prView(),
      JSON.stringify([
        { id: 559, state: "COMMENTED", body: "take a look", user: { login: "dan" } },
      ]),
    );
    mockLifecyclePoll(
      prView(),
      JSON.stringify([
        { id: 559, state: "DISMISSED", body: "take a look", user: { login: "dan" } },
      ]),
    );
    const emit = vi.fn();

    const handle = await startLifecycle(emit);

    expect(emit).toHaveBeenCalledWith(
      "github:comment",
      expect.objectContaining({
        signals: [expect.objectContaining({ key: "review:559" })],
      }),
    );

    emit.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(emit).not.toHaveBeenCalledWith("github:comment", expect.anything());
    handle.stop();
  });

  it("emits a comment signal for a CHANGES_REQUESTED review body", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
    listSessionsMock.mockReturnValue([makeSession()]);
    mockLifecyclePoll(
      prView(),
      JSON.stringify([
        { id: 600, state: "CHANGES_REQUESTED", body: "blocks merge", user: { login: "dave" } },
      ]),
    );
    const emit = vi.fn();

    const handle = await startLifecycle(emit);

    expect(emit).toHaveBeenCalledWith(
      "github:comment",
      expect.objectContaining({
        signals: [
          expect.objectContaining({
            key: "review:600",
            text: 'New review from dave: "blocks merge"',
          }),
        ],
      }),
    );
    handle.stop();
  });

  it("suppresses its session review while delivering another session on the same login", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
    listSessionsMock.mockReturnValue([makeSession()]);
    mockLifecyclePoll(
      prView({ headRefName: "feature/native-pr-binding" }),
      JSON.stringify([
        {
          id: 610,
          state: "CHANGES_REQUESTED",
          body: "my own review\n[AI-generated, session: api-a1b2]",
          user: { login: "different-login" },
        },
        {
          id: 611,
          state: "CHANGES_REQUESTED",
          body: "fix this\n[AI-generated, session: other-session]",
          user: { login: "review-bot" },
        },
      ]),
    );
    const emit = vi.fn();

    const handle = await startLifecycle(emit);

    const comments = emit.mock.calls
      .filter(([name]) => name === "github:comment")
      .flatMap(([, payload]) => (payload as { signals: ReviewSignal[] }).signals);
    expect(comments.map((signal) => signal.key)).toEqual(["review:611"]);
    handle.stop();
  });

  it("suppresses its session inline and issue comments while delivering the shared account", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
    listSessionsMock.mockReturnValue([makeSession()]);
    ghMock
      .mockResolvedValueOnce(prView({ headRefName: "feature/native-pr-binding" }))
      .mockResolvedValueOnce("[]")
      .mockResolvedValueOnce(
        JSON.stringify([
          {
            id: 620,
            body: "my reply\nWritten by Spur · api-a1b2",
            user: { login: "different-login" },
          },
          {
            id: 621,
            body: "please fix\nWritten by Spur · other-session",
            user: { login: "review-bot" },
          },
        ]),
      )
      .mockResolvedValueOnce(
        JSON.stringify([
          {
            id: 622,
            body: "my note\n[AI-generated, session: api-a1b2]",
            user: { login: "different-login" },
          },
          { id: 623, body: "please check", user: { login: "review-bot" } },
        ]),
      )
      .mockResolvedValueOnce("[]");
    const emit = vi.fn();

    const handle = await startLifecycle(emit);

    const comments = emit.mock.calls
      .filter(([name]) => name === "github:comment")
      .flatMap(([, payload]) => (payload as { signals: ReviewSignal[] }).signals);
    expect(comments.map((signal) => signal.key)).toEqual(["review-comment:621", "comment:623"]);
    handle.stop();
  });

  describe("review comment redelivery", () => {
    function mockCommentPoll(view: string, reviewComments: unknown[] = []): void {
      ghMock
        .mockResolvedValueOnce(view)
        .mockResolvedValueOnce("[]")
        .mockResolvedValueOnce(JSON.stringify(reviewComments))
        .mockResolvedValueOnce("[]")
        .mockResolvedValueOnce("[]");
    }

    type ThreadComment = { id: number; body: string; line: number | null; login: string };
    function thread(id: string, isResolved: boolean, ...comments: ThreadComment[]) {
      return {
        id,
        isResolved,
        comments: {
          nodes: comments.map((comment) => ({
            databaseId: comment.id,
            body: comment.body,
            path: "src/a.ts",
            line: comment.line,
            author: { login: comment.login },
          })),
        },
      };
    }
    function threadsView(...threads: ReturnType<typeof thread>[]): string {
      return prView({ reviewThreads: { nodes: threads } });
    }

    async function deliveredPerPoll(polls: number): Promise<string[][]> {
      const emit = vi.fn();
      const handle = await startRepollable(emit);
      const delivered: string[][] = [];
      for (let poll = 0; poll < polls; poll += 1) {
        emit.mockClear();
        handle.runOnStart?.();
        await flushPollCycle();
        delivered.push(
          emit.mock.calls
            .filter(([name]) => name === "github:comment")
            .flatMap(([, payload]) => (payload as { signals: ReviewSignal[] }).signals)
            .map((signal) => signal.text),
        );
      }
      handle.stop();
      expect(ghMock).toHaveBeenCalledTimes(polls * 5);
      return delivered;
    }

    it("does not re-deliver a review comment when a push only moves or outdates its line", async () => {
      readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
      listSessionsMock.mockReturnValue([makeSession()]);
      const comment = (line: number | null, body = "tighten this") => [
        { id: 7001, body, path: "src/a.ts", line, user: { login: "alice" } },
      ];
      mockCommentPoll(prView(), comment(12));
      mockCommentPoll(prView(), comment(15));
      mockCommentPoll(prView(), comment(null));
      mockCommentPoll(prView(), comment(null, "tighten this and that"));

      expect(await deliveredPerPoll(4)).toEqual([
        ['New review comment from alice on src/a.ts:12: "tighten this"'],
        [],
        [],
        ['New review comment from alice on src/a.ts: "tighten this and that"'],
      ]);
    });

    it("keeps a resolved thread silent on initial replay while delivering an open one", async () => {
      readReviewSourceSnapshotsMock.mockReturnValue(new Map());
      listSessionsMock.mockReturnValue([makeSession()]);
      mockCommentPoll(
        threadsView(
          thread("T_OPEN", false, { id: 7001, body: "tighten this", line: 12, login: "alice" }),
          thread("T_DONE", true, { id: 7101, body: "rename it", line: 40, login: "alice" }),
        ),
      );

      expect(await deliveredPerPoll(1)).toEqual([
        ['New review comment from alice on src/a.ts:12: "tighten this"'],
      ]);
    });

    it("keeps the root of a thread resolved between polls silent but delivers its new reply", async () => {
      readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
      listSessionsMock.mockReturnValue([makeSession()]);
      mockCommentPoll(threadsView());
      mockCommentPoll(
        threadsView(
          thread(
            "T2",
            true,
            { id: 7201, body: "drop this", line: 8, login: "alice" },
            { id: 7202, body: "and this too", line: 8, login: "bob" },
          ),
        ),
      );

      expect(await deliveredPerPoll(2)).toEqual([
        [],
        ['New review comment from bob on src/a.ts:8: "and this too"'],
      ]);
    });

    it("delivers only a new reply in a resolved thread, not its drifted or edited comments", async () => {
      readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
      listSessionsMock.mockReturnValue([makeSession()]);
      const first = { id: 7101, body: "rename it", line: 40, login: "alice" };
      mockCommentPoll(threadsView(thread("T1", false, first)));
      mockCommentPoll(threadsView(thread("T1", true, { ...first, line: 44, body: "rename it!" })));
      mockCommentPoll(
        threadsView(
          thread(
            "T1",
            true,
            { ...first, line: 44, body: "rename it!" },
            { id: 7102, body: "still wrong", line: 44, login: "bob" },
          ),
        ),
      );

      expect(await deliveredPerPoll(3)).toEqual([
        ['New review comment from alice on src/a.ts:40: "rename it"'],
        [],
        ['New review comment from bob on src/a.ts:44: "still wrong"'],
      ]);
    });
  });

  it("does not wake on bot-authored issue comments", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
    listSessionsMock.mockReturnValue([makeSession()]);
    ghMock
      .mockResolvedValueOnce(prView({ headRefName: "feature/native-pr-binding" }))
      .mockResolvedValueOnce("[]")
      .mockResolvedValueOnce("[]")
      .mockResolvedValueOnce(
        JSON.stringify([
          { id: 640, body: "PR Reviewer Guide", user: { login: "github-actions", type: "Bot" } },
          { id: 641, body: "please check", user: { login: "other-reviewer", type: "User" } },
        ]),
      )
      .mockResolvedValueOnce("[]");
    const emit = vi.fn();

    const handle = await startLifecycle(emit);

    const comments = emit.mock.calls
      .filter(([name]) => name === "github:comment")
      .flatMap(([, payload]) => (payload as { signals: ReviewSignal[] }).signals);
    expect(comments.map((signal) => signal.key)).toEqual(["comment:641"]);
    handle.stop();
  });

  describe("review lane BLOCKED verdict", () => {
    const H = "a".repeat(40);
    const B = "b".repeat(40);
    const feedback = (reason: string) => ({
      kind: "capability" as const,
      reason,
      check: "check",
      observed: "observed",
      expected: "expected",
      evidence: "evidence",
      action: "action",
      actor: "Browser lane reviewer",
      constraint: "evidence" as const,
      unproven: "unproven",
    });
    const laneComment = (
      id: number,
      status: "PENDING" | "BLOCKED",
      attempt: string,
      reason = "consent mismatch",
      { session = "review-1", pr = 42, head = H, login = "spur-ui-tester" } = {},
    ) => ({
      id,
      body: stateBody({
        version: 1,
        lane: "browser",
        repo: "acme/api",
        pr,
        session,
        attempt,
        H: head,
        B,
        status,
        evidenceDigest: attempt.padEnd(64, "0"),
        reviewId: null,
        assessment: null,
        feedback:
          status === "PENDING" ? { ...feedback(reason), kind: "plan" as const } : feedback(reason),
      }),
      // GraphQL reports an App author as its bare slug.
      user: { login, type: "Bot" },
    });
    const commentKeysBySession = (emit: ReturnType<typeof vi.fn>) => {
      const keys: Record<string, string[]> = {};
      for (const [name, payload] of emit.mock.calls) {
        if (name !== "github:comment") continue;
        const data = payload as { sessionId: string; signals: ReviewSignal[] };
        keys[data.sessionId] = [
          ...(keys[data.sessionId] ?? []),
          ...data.signals.map((signal) => signal.key),
        ];
      }
      return keys;
    };
    const currentPrView = (head = H) => prView({ headRefOid: head });
    const pollSessions = async (
      sessions: SessionRecord[],
      comments: unknown[],
      view = currentPrView(),
    ) => {
      readReviewSourceSnapshotsMock.mockReturnValue(
        new Map(sessions.map((session) => [session.id, storedSnapshot([])])),
      );
      listSessionsMock.mockReturnValue(sessions);
      ghMock
        .mockResolvedValueOnce(view)
        .mockResolvedValueOnce("[]")
        .mockResolvedValueOnce("[]")
        .mockResolvedValueOnce(JSON.stringify(comments))
        .mockResolvedValueOnce("[]");
      const emit = vi.fn();
      const handle = await startLifecycle(emit);
      handle.stop();
      return commentKeysBySession(emit);
    };
    const pollOnce = async (comments: unknown[], head = H) => {
      readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
      listSessionsMock.mockReturnValue([makeSession()]);
      ghMock
        .mockResolvedValueOnce(currentPrView(head))
        .mockResolvedValueOnce("[]")
        .mockResolvedValueOnce("[]")
        .mockResolvedValueOnce(JSON.stringify(comments))
        .mockResolvedValueOnce("[]");
      const emit = vi.fn();
      const handle = await startLifecycle(emit);
      handle.stop();
      return commentKeysBySession(emit);
    };

    it("wakes the owner once per verdict across restarts", async () => {
      const pending = laneComment(900, "PENDING", "1");
      const blocked = laneComment(901, "BLOCKED", "2");
      // Rerun announces PENDING, then republishes the same verdict under a new attempt.
      const pending2 = laneComment(902, "PENDING", "3");
      const rerun = laneComment(903, "BLOCKED", "3");
      const changed = laneComment(904, "BLOCKED", "4", "evidence missing");
      listSessionsMock.mockReturnValue([makeSession()]);
      const emit = vi.fn();
      let previous = storedSnapshot([]);
      const delivered: string[][] = [];
      for (const comments of [
        [pending],
        [pending, blocked],
        [pending, blocked],
        [pending, blocked, pending2],
        [pending, blocked, pending2, rerun],
        [pending, blocked, pending2, rerun, changed],
      ]) {
        emit.mockClear();
        readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", previous]]));
        ghMock
          .mockResolvedValueOnce(currentPrView())
          .mockResolvedValueOnce("[]")
          .mockResolvedValueOnce("[]")
          .mockResolvedValueOnce(JSON.stringify(comments))
          .mockResolvedValueOnce("[]");
        const handle = await startLifecycle(emit);
        previous = writeReviewSourceSnapshotMock.mock.calls.at(-1)?.[5] as ReviewSnapshot;
        handle.stop();
        delivered.push(commentKeysBySession(emit)["api-a1b2"] ?? []);
      }
      expect(delivered).toEqual([[], ["lane-verdict:901"], [], [], [], ["lane-verdict:904"]]);
    });

    it("accepts a valid state body only from the designated lane App", async () => {
      const foreign = laneComment(910, "BLOCKED", "1", "x", { login: "other-app" });
      // The code lane App posting a browser lane state is not the browser lane App.
      const wrongLane = laneComment(914, "BLOCKED", "1", "x", { login: "spur-code-review" });
      expect(await pollOnce([foreign, wrongLane])).toEqual({});
      expect(await pollOnce([laneComment(915, "BLOCKED", "1")])).toEqual({
        "api-a1b2": ["lane-verdict:915"],
      });
      expect(reviewLaneActorMock).toHaveBeenCalledWith("browser", "acme/api");
    });

    it("ignores lane states when the lane Apps are unavailable, keeping human comments", async () => {
      reviewLaneActorMock.mockRejectedValue(new Error("review-app: app-config-missing"));
      const human = { id: 916, body: "please check", user: { login: "alice", type: "User" } };
      expect(await pollOnce([laneComment(917, "BLOCKED", "1"), human])).toEqual({
        "api-a1b2": ["comment:916"],
      });
    });

    it("delivers a lane verdict when only the other lane's App fails", async () => {
      reviewLaneActorMock.mockImplementation((lane: string) =>
        lane === "code"
          ? Promise.reject(new Error("review-app: http-503"))
          : Promise.resolve("spur-ui-tester[bot]"),
      );
      expect(await pollOnce([laneComment(919, "BLOCKED", "1")])).toEqual({
        "api-a1b2": ["lane-verdict:919"],
      });
    });

    it("ignores lane states from a repo outside the App config", async () => {
      reviewLaneActorMock.mockResolvedValue(null);
      expect(await pollOnce([laneComment(922, "BLOCKED", "1")])).toEqual({});
    });

    it("ignores lane states on a host other than the App's", async () => {
      const ghe = makeSession({
        pr: { number: 42, repo: "acme/api", url: "https://ghe.example/acme/api/pull/42" },
      });
      readBranchPushUrlMock.mockResolvedValue("git@ghe.example:acme/api.git");
      expect(
        await pollSessions(
          [ghe],
          [laneComment(923, "BLOCKED", "1")],
          prView({ headRefOid: H, url: "https://ghe.example/acme/api/pull/42" }),
        ),
      ).toEqual({});
      expect(reviewLaneActorMock).not.toHaveBeenCalled();
    });

    it("logs lane App unavailability once per failure streak", async () => {
      const unavailable = () =>
        logSpurEventMock.mock.calls.filter(
          ([, entry]) => (entry as { event: string }).event === "source.review_lanes.unavailable",
        ).length;
      const failure = new Error("review-app: http-503");
      const counts: number[] = [];
      for (const fails of [false, true, true, false, true]) {
        if (fails) reviewLaneActorMock.mockRejectedValueOnce(failure);
        await pollOnce([laneComment(918, "BLOCKED", "1")]);
        counts.push(unavailable());
      }
      expect(counts).toEqual([0, 1, 1, 1, 2]);
    });

    describe("desk workspace recipient", () => {
      const human = { id: 931, body: "please check", user: { login: "alice", type: "User" } };
      const founder = makeSession();
      const sibling = makeSession({ id: "api-c3d4" });

      it("gives the verdict to the claimed PR alert owner only", async () => {
        readPrAlertOwnershipMock.mockReturnValue({ state: "owned", sessionId: sibling.id });
        expect(
          await pollSessions([founder, sibling], [laneComment(930, "BLOCKED", "1"), human]),
        ).toEqual({
          "api-a1b2": ["comment:931"],
          "api-c3d4": ["comment:931", "lane-verdict:930"],
        });
      });

      it("gives the verdict to the workspace founder when no owner is claimed", async () => {
        expect(
          await pollSessions([founder, sibling], [laneComment(930, "BLOCKED", "1"), human]),
        ).toEqual({
          "api-a1b2": ["comment:931", "lane-verdict:930"],
          "api-c3d4": ["comment:931"],
        });
      });

      it("gives the verdict to nobody when the founder is not on the head branch", async () => {
        const offHead = makeSession({ branch: "feature/other" });
        expect(
          await pollSessions([offHead, sibling], [laneComment(930, "BLOCKED", "1"), human]),
        ).toEqual({
          "api-a1b2": ["comment:931"],
          "api-c3d4": ["comment:931"],
        });
      });

      it("gives the verdict to nobody when the founder's workspace moved to another PR", async () => {
        resolveWorkspaceStateMock.mockReturnValue({
          pr: { number: 43, repo: "acme/api", url: "https://github.com/acme/api/pull/43" },
        });
        expect(
          await pollSessions([founder, sibling], [laneComment(930, "BLOCKED", "1"), human]),
        ).toEqual({
          "api-a1b2": ["comment:931"],
          "api-c3d4": ["comment:931"],
        });
      });

      it("gives the verdict to the founder's handoff successor", async () => {
        const successor = makeSession({ id: "api-e5f6", handoffSourceId: founder.id });
        readSessionMock.mockImplementation((_dataDir: string, id: string) =>
          id === founder.id ? { ...founder, status: "completed" } : null,
        );
        expect(
          await pollSessions([successor, sibling], [laneComment(930, "BLOCKED", "1"), human]),
        ).toEqual({
          "api-e5f6": ["comment:931", "lane-verdict:930"],
          "api-c3d4": ["comment:931"],
        });
      });
    });

    it("ignores a lane state published for another PR", async () => {
      const other = laneComment(911, "BLOCKED", "1", "x", { pr: 43 });
      expect(await pollOnce([other])).toEqual({});
    });

    it("ignores a verdict for a head the PR has moved past", async () => {
      const moved = "c".repeat(40);
      const stale = laneComment(912, "BLOCKED", "1");
      expect(await pollOnce([stale], moved)).toEqual({});
      const current = laneComment(913, "BLOCKED", "2", "x", { head: moved });
      expect(await pollOnce([stale, current], moved)).toEqual({
        "api-a1b2": ["lane-verdict:913"],
      });
    });

    it("routes the verdict to the PR owner only; human comments reach every bound session", async () => {
      const owner = makeSession();
      // The reviewer shares the head branch here, so only the author check keeps it out.
      const author = makeSession({ id: "review-1", workspaceId: "review-1" });
      const bystander = makeSession({ id: "other", workspaceId: "other", branch: "review-y" });
      listSessionsMock.mockReturnValue([owner, author, bystander]);
      readReviewSourceSnapshotsMock.mockReturnValue(
        new Map([
          ["api-a1b2", storedSnapshot([])],
          ["review-1", storedSnapshot([])],
          ["other", storedSnapshot([])],
        ]),
      );
      ghMock
        .mockResolvedValueOnce(currentPrView())
        .mockResolvedValueOnce("[]")
        .mockResolvedValueOnce("[]")
        .mockResolvedValueOnce(
          JSON.stringify([
            laneComment(920, "BLOCKED", "1"),
            { id: 921, body: "please check", user: { login: "alice", type: "User" } },
          ]),
        )
        .mockResolvedValueOnce("[]");
      const emit = vi.fn();
      // A selfMarker replaces footer attribution, so the author check stands alone.
      const handle = await startLifecycle(emit, "[AI-generated, session: {session}]");
      handle.stop();
      expect(commentKeysBySession(emit)).toEqual({
        "api-a1b2": ["comment:921", "lane-verdict:920"],
        "review-1": ["comment:921"],
        other: ["comment:921"],
      });
    });
  });

  it("passes the source marker to a shared PR batch and isolates corrupt ignored state", async () => {
    const a = makeSession({ id: "a", workspaceId: "a" });
    const b = makeSession({ id: "b", workspaceId: "b" });
    listSessionsMock.mockReturnValue([a, b]);
    readReviewSourceSnapshotsMock.mockReturnValue(
      new Map([
        ["a", storedSnapshot([])],
        ["b", storedSnapshot([])],
      ]),
    );
    readIgnoredGitHubFeedbackMock.mockImplementation(
      (_dataDir: string, _project: string, _source: string, sessionId: string) => {
        if (sessionId === "a") throw new Error("Invalid ignored GitHub feedback");
        return new Set<string>();
      },
    );
    ghMock
      .mockResolvedValueOnce(prView({ headRefName: "feature/native-pr-binding" }))
      .mockResolvedValueOnce("[]")
      .mockResolvedValueOnce("[]")
      .mockResolvedValueOnce(
        JSON.stringify([{ id: 701, body: "operator feedback", user: { login: "review-bot" } }]),
      )
      .mockResolvedValueOnce("[]");
    const emit = vi.fn();
    const handle = await startLifecycle(emit, "[AI-generated, session: {session}]");
    expect(emit).toHaveBeenCalledWith(
      "github:comment",
      expect.objectContaining({
        sessionId: "b",
        signals: [expect.objectContaining({ key: "comment:701" })],
      }),
    );
    expect(emit).not.toHaveBeenCalledWith(
      "github:comment",
      expect.objectContaining({ sessionId: "a" }),
    );
    expect(
      logSpurEventMock.mock.calls.some(
        ([, entry]) => entry.event === "source.poll.error" && entry.sessionId === "a",
      ),
    ).toBe(true);
    handle.stop();
  });

  it("removes ignored feedback for an absent session even without a snapshot", async () => {
    listSessionsMock.mockReturnValue([]);
    readReviewSourceSnapshotsMock.mockReturnValue(new Map());
    listIgnoredGitHubFeedbackSessionsMock.mockReturnValue(["orphan"]);
    const handle = await startLifecycle(vi.fn());
    expect(deleteIgnoredGitHubFeedbackMock).toHaveBeenCalledWith(
      "/tmp/spur-data",
      "api",
      "pr-watch",
      "orphan",
    );
    handle.stop();
  });

  it.each([
    { headRefName: "someone-elses-branch", author: "someone-else", ownsPr: false },
    { headRefName: "feature/native-pr-binding", author: "someone-else", ownsPr: true },
    { headRefName: "someone-elses-branch", author: "review-bot", ownsPr: false },
  ])(
    "scopes fix instructions to an owned PR ($headRefName, $author)",
    async ({ headRefName, author, ownsPr }) => {
      readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
      listSessionsMock.mockReturnValue([makeSession()]);
      mockLifecyclePoll(
        prView({
          headRefName,
          author: { login: author },
          reviewDecision: "CHANGES_REQUESTED",
        }),
      );
      const emit = vi.fn();

      const handle = await startLifecycle(emit);

      const snapshot = writeReviewSourceSnapshotMock.mock.calls[0]?.[5] as ReviewSnapshot;
      expect(snapshot.signals.has("changes_requested")).toBe(ownsPr);
      handle.stop();
    },
  );

  it.each([
    { head: "other/api", pushUrl: "git@github.com:acme/api.git", ownsPr: false },
    { head: "contributor/api", pushUrl: "git@github.com:contributor/api.git", ownsPr: true },
  ])(
    "checks same-name fork ownership in a source poll ($head)",
    async ({ head, pushUrl, ownsPr }) => {
      readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
      listSessionsMock.mockReturnValue([makeSession()]);
      readBranchPushUrlMock.mockResolvedValue(pushUrl);
      mockLifecyclePoll(
        prView({
          headRepository: { nameWithOwner: head },
          reviewDecision: "CHANGES_REQUESTED",
        }),
      );

      const handle = await startLifecycle(vi.fn());
      const snapshot = writeReviewSourceSnapshotMock.mock.calls[0]?.[5] as ReviewSnapshot;
      expect(snapshot.signals.has("changes_requested")).toBe(ownsPr);
      handle.stop();
    },
  );

  it.each([
    { reviewer: "different-login", body: "[AI-generated, session: api-a1b2]", actionable: false },
    { reviewer: "review-bot", body: "Written by Spur · other-session", actionable: true },
    { reviewer: "review-bot", body: "unsigned human feedback", actionable: true },
  ])(
    "attributes a current change request by session marker ($reviewer, $body)",
    async ({ reviewer, body, actionable }) => {
      readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
      listSessionsMock.mockReturnValue([makeSession()]);
      mockLifecyclePoll(
        prView({ reviewDecision: "CHANGES_REQUESTED" }),
        JSON.stringify([{ id: 630, state: "CHANGES_REQUESTED", body, user: { login: reviewer } }]),
      );
      const emit = vi.fn();

      const handle = await startLifecycle(emit);

      const snapshot = writeReviewSourceSnapshotMock.mock.calls[0]?.[5] as ReviewSnapshot;
      expect(snapshot.signals.has("changes_requested")).toBe(actionable);
      handle.stop();
    },
  );

  it("keeps another reviewer's change request when the viewer also reviewed", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
    listSessionsMock.mockReturnValue([makeSession()]);
    mockLifecyclePoll(
      prView({ reviewDecision: "CHANGES_REQUESTED" }),
      JSON.stringify([
        { id: 631, state: "CHANGES_REQUESTED", user: { login: "review-bot" } },
        { id: 632, state: "CHANGES_REQUESTED", user: { login: "other-reviewer" } },
      ]),
    );
    const emit = vi.fn();

    const handle = await startLifecycle(emit);

    const snapshot = writeReviewSourceSnapshotMock.mock.calls[0]?.[5] as ReviewSnapshot;
    expect(snapshot.signals.has("changes_requested")).toBe(true);
    handle.stop();
  });

  it("ignores an external change request superseded by that reviewer's approval", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
    listSessionsMock.mockReturnValue([makeSession()]);
    mockLifecyclePoll(
      prView({
        reviewDecision: "CHANGES_REQUESTED",
        latestOpinionatedReviews: {
          nodes: [
            { state: "APPROVED", author: { login: "other-reviewer" } },
            {
              databaseId: 642,
              state: "CHANGES_REQUESTED",
              body: "Written by Spur · api-a1b2",
              author: { login: "review-bot" },
            },
          ],
          pageInfo: { hasPreviousPage: false },
        },
      }),
      JSON.stringify([
        { id: 640, state: "CHANGES_REQUESTED", user: { login: "other-reviewer" } },
        { id: 641, state: "APPROVED", user: { login: "other-reviewer" } },
        { id: 642, state: "CHANGES_REQUESTED", user: { login: "review-bot" } },
      ]),
    );
    const handle = await startLifecycle(vi.fn());

    const snapshot = writeReviewSourceSnapshotMock.mock.calls[0]?.[5] as ReviewSnapshot;
    expect(snapshot.signals.has("changes_requested")).toBe(false);
    handle.stop();
  });

  it("keeps an external current change request absent from historical page", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
    listSessionsMock.mockReturnValue([makeSession()]);
    mockLifecyclePoll(
      prView({
        reviewDecision: "CHANGES_REQUESTED",
        latestOpinionatedReviews: {
          nodes: [
            { state: "CHANGES_REQUESTED", author: { login: "other-reviewer" } },
            { state: "CHANGES_REQUESTED", author: { login: "review-bot" } },
          ],
          pageInfo: { hasPreviousPage: false },
        },
      }),
      JSON.stringify([{ id: 650, state: "CHANGES_REQUESTED", user: { login: "review-bot" } }]),
    );
    const handle = await startLifecycle(vi.fn());

    const snapshot = writeReviewSourceSnapshotMock.mock.calls[0]?.[5] as ReviewSnapshot;
    expect(snapshot.signals.has("changes_requested")).toBe(true);
    handle.stop();
  });

  it("keeps the aggregate change request when current reviewer list is incomplete", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
    listSessionsMock.mockReturnValue([makeSession()]);
    mockLifecyclePoll(
      prView({
        reviewDecision: "CHANGES_REQUESTED",
        latestOpinionatedReviews: {
          nodes: [
            {
              databaseId: 660,
              state: "CHANGES_REQUESTED",
              body: "Written by Spur · api-a1b2",
              author: { login: "review-bot" },
            },
          ],
          pageInfo: { hasPreviousPage: true },
        },
      }),
      JSON.stringify([{ id: 660, state: "CHANGES_REQUESTED", user: { login: "review-bot" } }]),
    );
    const handle = await startLifecycle(vi.fn());

    const snapshot = writeReviewSourceSnapshotMock.mock.calls[0]?.[5] as ReviewSnapshot;
    expect(snapshot.signals.has("changes_requested")).toBe(true);
    handle.stop();
  });

  it("ignores a whitespace-only review body", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
    listSessionsMock.mockReturnValue([makeSession()]);
    mockLifecyclePoll(
      prView(),
      JSON.stringify([{ id: 601, state: "COMMENTED", body: "   \n  ", user: { login: "dave" } }]),
    );
    const emit = vi.fn();

    const handle = await startLifecycle(emit);

    expect(emit).not.toHaveBeenCalledWith("github:comment", expect.anything());
    const snapshot = writeReviewSourceSnapshotMock.mock.calls[0]?.[5] as ReviewSnapshot;
    expect(snapshot.signals.has("review:601")).toBe(false);
    handle.stop();
  });

  it("ignores a body-only review with an unrecognized (null) state", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
    listSessionsMock.mockReturnValue([makeSession()]);
    mockLifecyclePoll(
      prView(),
      JSON.stringify([{ id: 602, state: null, body: "drive-by note", user: { login: "dave" } }]),
    );
    const emit = vi.fn();

    const handle = await startLifecycle(emit);

    expect(emit).not.toHaveBeenCalledWith("github:comment", expect.anything());
    const snapshot = writeReviewSourceSnapshotMock.mock.calls[0]?.[5] as ReviewSnapshot;
    expect(snapshot.signals.has("review:602")).toBe(false);
    handle.stop();
  });

  it("keeps distinct review bodies from one author (not deduped like approvals)", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
    listSessionsMock.mockReturnValue([makeSession()]);
    mockLifecyclePoll(
      prView(),
      JSON.stringify([
        { id: 700, state: "COMMENTED", body: "first round", user: { login: "erin" } },
        { id: 701, state: "COMMENTED", body: "second round", user: { login: "erin" } },
      ]),
    );
    const emit = vi.fn();

    const handle = await startLifecycle(emit);

    const commentCall = emit.mock.calls.find((call) => call[0] === "github:comment");
    const keys = (commentCall?.[1] as { signals: Array<{ key: string }> }).signals.map(
      (signal) => signal.key,
    );
    expect(keys).toEqual(["review:700", "review:701"]);
    handle.stop();
  });

  it("writes the issue comment into the snapshot so retry prune() retains it", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
    listSessionsMock.mockReturnValue([makeSession()]);
    trackSeenComments();
    ghMock
      .mockResolvedValueOnce(prView())
      .mockResolvedValueOnce("[]")
      .mockResolvedValueOnce("[]")
      .mockResolvedValueOnce(
        JSON.stringify([{ id: 9100, body: "please rebase", user: { login: "frank" } }]),
      )
      .mockResolvedValueOnce("[]");
    const emit = vi.fn();

    const handle = await startLifecycle(emit);

    // The comment must persist in the written snapshot. prune() drops batch signals
    // absent from this snapshot, so a comment missing here is lost on a busy worker.
    const snapshot = writeReviewSourceSnapshotMock.mock.calls[0]?.[5] as ReviewSnapshot;
    expect(snapshot.signals.has("comment:9100")).toBe(true);
    expect(recordCommentSeenMock).not.toHaveBeenCalled();
    handle.stop();
  });

  it("does not fetch approvals once the PR is terminal", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
    listSessionsMock.mockReturnValue([makeSession()]);
    // gh call order for a terminal PR: pr view, pr checks, review comments,
    // issue comments. The reviews endpoint is skipped, so no 5th response.
    ghMock
      .mockResolvedValueOnce(prView({ state: "MERGED" }))
      .mockResolvedValueOnce("[]")
      .mockResolvedValueOnce("[]")
      .mockResolvedValueOnce("[]");
    const emit = vi.fn();

    const handle = await startLifecycle(emit);

    expect(emit).not.toHaveBeenCalledWith("github:approved", expect.anything());
    const reviewsCall = ghMock.mock.calls.find((call) =>
      call.some((arg) => typeof arg === "string" && arg.includes("/reviews")),
    );
    expect(reviewsCall).toBeUndefined();
    handle.stop();
  });

  it("collapses two tracked PRs in one repo to one GraphQL invocation", async () => {
    const second = makeSession({
      id: "api-c3d4",
      workspaceId: "api-c3d4",
      worktreePath: "/tmp/spur-worktrees/api-c3d4",
      pr: {
        number: 43,
        repo: "acme/api",
        url: "https://github.com/acme/api/pull/43",
      },
    });
    readReviewSourceSnapshotsMock.mockReturnValue(new Map());
    listSessionsMock.mockReturnValue([makeSession(), second]);
    const node = (number: number) => ({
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
    });
    ghTransportMock.mockReset().mockResolvedValueOnce(
      JSON.stringify({
        data: {
          rateLimit: { cost: 1, remaining: 4_800, resetAt: "2026-06-19T11:00:00.000Z" },
          r: { a0: node(42), a1: node(43) },
        },
      }),
    );

    const handle = await startLifecycle(vi.fn());

    expect(ghTransportMock).toHaveBeenCalledTimes(1);
    expect(ghTransportMock.mock.calls[0]).toEqual(
      expect.arrayContaining(["api", "graphql", "-F", "n0=42", "-F", "n1=43"]),
    );
    expect(ghTransportMock.mock.calls[0]).not.toContain("view");
    expect(ghTransportMock.mock.calls[0]).not.toContain("checks");
    expect(writeReviewSourceSnapshotMock).toHaveBeenCalledTimes(2);
    handle.stop();
  });

  it("preserves an unbound snapshot when the pull-request connection is malformed", async () => {
    const existing = storedSnapshot([
      { key: "changes_requested", kind: "changes_requested", text: "Changes requested." },
    ]);
    const { pr: _pr, ...unbound } = makeSession();
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([[unbound.id, existing]]));
    listSessionsMock.mockReturnValue([unbound]);
    ghTransportMock.mockReset().mockResolvedValueOnce(
      JSON.stringify({
        data: {
          rateLimit: { cost: 1, remaining: 4_800, resetAt: "2099-06-19T11:00:00.000Z" },
          r: { a0: null },
        },
      }),
    );

    const handle = await startLifecycle(vi.fn());

    expect(writeReviewSourceSnapshotMock).not.toHaveBeenCalled();
    expect(deleteReviewSourceSnapshotMock).not.toHaveBeenCalled();
    handle.stop();
  });

  it("spends no review-poll call and preserves snapshots below the GraphQL reserve", async () => {
    const existing = storedSnapshot([
      { key: "changes_requested", kind: "changes_requested", text: "Changes requested." },
    ]);
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", existing]]));
    listSessionsMock.mockReturnValue([makeSession()]);
    recordGraphqlBudget(GH_POLL_MIN_GRAPHQL_REMAINING - 1, Date.now() + 60_000, Date.now());

    const handle = await startLifecycle(vi.fn());

    expect(ghTransportMock).not.toHaveBeenCalled();
    expect(writeReviewSourceSnapshotMock).not.toHaveBeenCalled();
    expect(deleteReviewSourceSnapshotMock).not.toHaveBeenCalled();
    handle.stop();
  });

  it("emits github:merged when the PR state is MERGED and not github:closed", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
    listSessionsMock.mockReturnValue([makeSession()]);
    mockLifecyclePoll(prView({ state: "MERGED" }));
    const emit = vi.fn();

    const handle = await startLifecycle(emit);

    expect(emit).toHaveBeenCalledWith(
      "github:merged",
      // Key is scoped to the PR it was collected from (`session.pr.number` is 42 for
      // the default `makeSession()`); `kind` stays the unscoped "merged".
      expect.objectContaining({ signals: [expect.objectContaining({ key: "merged:42" })] }),
    );
    expect(emit).not.toHaveBeenCalledWith("github:closed", expect.anything());
    handle.stop();
  });

  it("emits github:closed when the PR state is CLOSED and not github:merged", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
    listSessionsMock.mockReturnValue([makeSession()]);
    mockLifecyclePoll(prView({ state: "CLOSED" }));
    const emit = vi.fn();

    const handle = await startLifecycle(emit);

    expect(emit).toHaveBeenCalledWith(
      "github:closed",
      expect.objectContaining({ signals: [expect.objectContaining({ key: "closed:42" })] }),
    );
    expect(emit).not.toHaveBeenCalledWith("github:merged", expect.anything());
    handle.stop();
  });

  it("does not re-emit github:merged on a second identical poll", async () => {
    vi.useFakeTimers();
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
    listSessionsMock.mockReturnValue([makeSession()]);
    mockLifecyclePoll(prView({ state: "MERGED" }));
    mockLifecyclePoll(prView({ state: "MERGED" }));
    const emit = vi.fn();

    const handle = await startLifecycle(emit);

    expect(emit).toHaveBeenCalledWith("github:merged", expect.anything());

    emit.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(emit).not.toHaveBeenCalledWith("github:merged", expect.anything());
    handle.stop();
  });

  it("skips polling a session whose snapshot already has merged for the bound PR", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(
      new Map([
        [
          "api-a1b2",
          storedSnapshot([
            { key: "merged:42", kind: "merged" as const, text: "PR #42 was merged." },
          ]),
        ],
      ]),
    );
    listSessionsMock.mockReturnValue([makeSession()]);
    // gh mock intentionally not primed: the terminal-skip guard must short-circuit
    // before collectSignals runs, so no gh call should occur.
    const emit = vi.fn();

    const handle = await startLifecycle(emit);

    expect(ghMock).not.toHaveBeenCalled();
    expect(ghTransportMock).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
    handle.stop();
  });

  it("skips polling a session whose snapshot already has closed for the bound PR", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(
      new Map([
        [
          "api-a1b2",
          storedSnapshot([
            {
              key: "closed:42",
              kind: "closed" as const,
              text: "PR #42 was closed without merging.",
            },
          ]),
        ],
      ]),
    );
    listSessionsMock.mockReturnValue([makeSession()]);
    const emit = vi.fn();

    const handle = await startLifecycle(emit);

    expect(ghMock).not.toHaveBeenCalled();
    expect(ghTransportMock).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
    handle.stop();
  });

  it("still polls an open session whose snapshot has a non-terminal kind", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(
      new Map([
        [
          "api-a1b2",
          storedSnapshot([
            {
              key: "changes_requested",
              kind: "changes_requested" as const,
              text: "Changes requested on this PR.",
            },
          ]),
        ],
      ]),
    );
    listSessionsMock.mockReturnValue([makeSession()]);
    mockLifecyclePoll(prView({ state: "OPEN" }));
    const emit = vi.fn();

    const handle = await startLifecycle(emit);

    expect(ghMock).toHaveBeenCalled();
    handle.stop();
  });

  it("keeps delivering after a session rebinds off a terminal PR (the incident)", async () => {
    // Session was bound to #3960; the poller observed it close and wrote the
    // scoped terminal key `closed:3960`. `spur slots --link pr=...` then rebound
    // the session to #3963 — the real incident this scoping fixes. The stale
    // terminal snapshot for #3960 must never mute the session for its new PR.
    readReviewSourceSnapshotsMock.mockReturnValue(
      new Map([
        [
          "api-a1b2",
          storedSnapshot(
            [
              {
                key: "closed:3960",
                kind: "closed" as const,
                text: "PR #3960 was closed without merging.",
              },
            ],
            3960,
          ),
        ],
      ]),
    );
    listSessionsMock.mockReturnValue([
      makeSession({
        pr: { number: 3963, repo: "acme/api", url: "https://github.com/acme/api/pull/3963" },
      }),
    ]);
    mockLifecyclePoll(
      prView({ number: 3963, url: "https://github.com/acme/api/pull/3963", state: "OPEN" }),
    );
    const emit = vi.fn();

    // runOnStart:true + handle.runOnStart() drives a second, deterministic poll:
    // the node:timers interval this source polls on is not patched by vitest's
    // fake timers, so advanceTimersByTimeAsync would never actually fire a second
    // tick here (see flushPollCycle's doc comment above).
    const handle = await githubSourceModule.start({
      sourceId: "pr-watch",
      projectId: "api",
      dataDir: "/tmp/spur-data",
      config: { type: "github", intervalMs: 3_600_000, runOnStart: true, emitExisting: false },
      emit,
      signal: new AbortController().signal,
      logger: { info: vi.fn(), warn: vi.fn() },
      resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
    });

    handle.runOnStart?.();
    await flushPollCycle();

    expect(ghMock).toHaveBeenCalled();
    const snapshot = writeReviewSourceSnapshotMock.mock.calls[0]?.[5] as ReviewSnapshot;
    expect(snapshot.prNumber).toBe(3963);
    expect(snapshot.signals.has("closed:3960")).toBe(false);

    // A second poll with fresh activity on #3963 is delivered — the session was
    // never muted by the PR it rebound away from.
    ghMock
      .mockResolvedValueOnce(
        prView({ number: 3963, url: "https://github.com/acme/api/pull/3963", state: "OPEN" }),
      )
      .mockResolvedValueOnce("[]")
      .mockResolvedValueOnce("[]")
      .mockResolvedValueOnce(
        JSON.stringify([{ id: 9300, body: "please look", user: { login: "grace" } }]),
      )
      .mockResolvedValueOnce("[]");
    emit.mockClear();
    handle.runOnStart?.();
    await flushPollCycle();

    expect(emit).toHaveBeenCalledWith(
      "github:comment",
      expect.objectContaining({ signals: [expect.objectContaining({ key: "comment:9300" })] }),
    );
    handle.stop();
  });

  it("migrates a legacy bare-array snapshot silently, without replaying its lifecycle state", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(
      new Map([
        [
          "api-a1b2",
          // Legacy on-disk shape (bare array) parses to `prNumber: null`, which
          // carries no PR identity and matches no scoped terminal key — the stale
          // bare `merged` key must never authorize a skip.
          storedSnapshot(
            [{ key: "merged", kind: "merged" as const, text: "PR #42 was merged." }],
            null,
          ),
        ],
      ]),
    );
    listSessionsMock.mockReturnValue([makeSession()]);
    ghMock
      .mockResolvedValueOnce(prView({ state: "MERGED" }))
      .mockResolvedValueOnce("[]")
      .mockResolvedValueOnce("[]")
      .mockResolvedValueOnce("[]");
    const emit = vi.fn();

    const handle = await startLifecycle(emit);

    expect(ghMock).toHaveBeenCalled();
    const snapshot = writeReviewSourceSnapshotMock.mock.calls[0]?.[5] as ReviewSnapshot;
    expect(snapshot.prNumber).toBe(42);
    expect(snapshot.signals.has("merged:42")).toBe(true);
    // `prNumber: null` mismatches 42, so this is a first observation: the
    // already-true `merged` lifecycle state is baselined away, not replayed.
    expect(emit).not.toHaveBeenCalledWith("github:merged", expect.anything());
    handle.stop();
  });

  it("re-baselines after a PR-number reset without replaying an identical-text signal", async () => {
    // Session rebinds from PR #42 to PR #99; #99 also has changes requested, so
    // the signal text is byte-identical. Only the PR-number mismatch — not the
    // text — must decide this is a first observation of #99, not a repeat.
    readReviewSourceSnapshotsMock.mockReturnValue(
      new Map([
        [
          "api-a1b2",
          storedSnapshot(
            [
              {
                key: "changes_requested",
                kind: "changes_requested" as const,
                text: "Changes requested in review.",
              },
            ],
            42,
          ),
        ],
      ]),
    );
    listSessionsMock.mockReturnValue([
      makeSession({
        pr: { number: 99, repo: "acme/api", url: "https://github.com/acme/api/pull/99" },
      }),
    ]);
    ghMock
      .mockResolvedValueOnce(
        prView({
          number: 99,
          url: "https://github.com/acme/api/pull/99",
          reviewDecision: "CHANGES_REQUESTED",
        }),
      )
      .mockResolvedValueOnce("[]")
      .mockResolvedValueOnce("[]")
      .mockResolvedValueOnce("[]")
      .mockResolvedValueOnce("[]");
    const emit = vi.fn();

    const handle = await startLifecycle(emit);

    expect(emit).not.toHaveBeenCalledWith("github:changes_requested", expect.anything());
    const snapshot = writeReviewSourceSnapshotMock.mock.calls[0]?.[5] as ReviewSnapshot;
    expect(snapshot.prNumber).toBe(99);
    expect(snapshot.signals.has("changes_requested")).toBe(true);
    handle.stop();
  });

  it("replays the reset PR's already-true state when runOnStart requests a replay", async () => {
    // Same PR-number reset as above, but `runOnStart: true` means the caller
    // explicitly wants current state replayed: identity (not text) decided this
    // was a first observation, and `emitInitial` decides a first observation emits.
    readReviewSourceSnapshotsMock.mockReturnValue(
      new Map([
        [
          "api-a1b2",
          storedSnapshot(
            [
              {
                key: "changes_requested",
                kind: "changes_requested" as const,
                text: "Changes requested in review.",
              },
            ],
            42,
          ),
        ],
      ]),
    );
    listSessionsMock.mockReturnValue([
      makeSession({
        pr: { number: 99, repo: "acme/api", url: "https://github.com/acme/api/pull/99" },
      }),
    ]);
    ghMock
      .mockResolvedValueOnce(
        prView({
          number: 99,
          url: "https://github.com/acme/api/pull/99",
          reviewDecision: "CHANGES_REQUESTED",
        }),
      )
      .mockResolvedValueOnce("[]")
      .mockResolvedValueOnce("[]")
      .mockResolvedValueOnce("[]")
      .mockResolvedValueOnce("[]");
    const emit = vi.fn();

    const handle = await githubSourceModule.start({
      sourceId: "pr-watch",
      projectId: "api",
      dataDir: "/tmp/spur-data",
      config: { type: "github", intervalMs: 3_600_000, runOnStart: true, emitExisting: false },
      emit,
      signal: new AbortController().signal,
      logger: { info: vi.fn(), warn: vi.fn() },
      resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
    });

    handle.runOnStart?.();
    await flushPollCycle();

    expect(emit).toHaveBeenCalledWith(
      "github:changes_requested",
      expect.objectContaining({ signals: [expect.objectContaining({ key: "changes_requested" })] }),
    );
    handle.stop();
  });

  it("polls an unbound session despite a terminal snapshot recorded for a prior PR", async () => {
    // Decision 2: a snapshot's own prNumber is never local authority for "the
    // current PR" — only session.pr is, and only when it exists. A session with
    // no binding must always be polled so auto-discovery of a fresh PR is never
    // muted by a stale terminal snapshot.
    readReviewSourceSnapshotsMock.mockReturnValue(
      new Map([
        [
          "api-a1b2",
          storedSnapshot(
            [
              {
                key: "closed:42",
                kind: "closed" as const,
                text: "PR #42 was closed without merging.",
              },
            ],
            42,
          ),
        ],
      ]),
    );
    listSessionsMock.mockReturnValue([makeUnboundSession()]);
    ghMock.mockResolvedValueOnce("[]");
    const emit = vi.fn();

    const handle = await startLifecycle(emit);

    expect(ghMock).toHaveBeenCalled();
    handle.stop();
  });

  const STALE_CLOSED_3960 = (): Map<string, ReviewSnapshot> =>
    new Map([
      [
        "api-a1b2",
        storedSnapshot(
          [
            {
              key: "closed:3960",
              kind: "closed" as const,
              text: "PR #3960 was closed without merging.",
            },
          ],
          3960,
        ),
      ],
    ]);
  const staleRecordPr = {
    number: 3960,
    repo: "acme/api",
    url: "https://github.com/acme/api/pull/3960",
  };
  const workspacePr = {
    number: 3963,
    repo: "acme/api",
    url: "https://github.com/acme/api/pull/3963",
  };

  it("polls the workspace PR binding, not a stale member record pr, and baselines it silently", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(STALE_CLOSED_3960());
    listSessionsMock.mockReturnValue([makeSession({ pr: staleRecordPr })]);
    resolveWorkspaceStateMock.mockReturnValue({ pr: workspacePr });
    mockLifecyclePoll(
      prView({
        number: 3963,
        url: workspacePr.url,
        reviewDecision: "CHANGES_REQUESTED",
      }),
    );
    const emit = vi.fn();

    const handle = await startLifecycle(emit);

    try {
      const graphqlArgs = ghTransportMock.mock.calls.map((call) => call.slice(1).join(" "));
      expect(graphqlArgs.some((args) => args.includes("n0=3963"))).toBe(true);
      expect(graphqlArgs.some((args) => args.includes("=3960"))).toBe(false);
      const snapshot = writeReviewSourceSnapshotMock.mock.calls[0]?.[5] as ReviewSnapshot;
      expect(snapshot.prNumber).toBe(3963);
      expect(snapshot.signals.has("changes_requested")).toBe(true);
      expect(emit).not.toHaveBeenCalled();
    } finally {
      handle.stop();
    }
  });

  it("polls a member as unbound when the workspace has no pr, ignoring a stale record pr", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(STALE_CLOSED_3960());
    listSessionsMock.mockReturnValue([makeSession({ pr: staleRecordPr })]);
    resolveWorkspaceStateMock.mockReturnValue({});
    ghMock.mockResolvedValueOnce("[]");
    const emit = vi.fn();

    const handle = await startLifecycle(emit);

    try {
      const graphqlArgs = ghTransportMock.mock.calls.map((call) => call.slice(1).join(" "));
      expect(graphqlArgs.some((args) => args.includes("b0=feature/native-pr-binding"))).toBe(true);
      expect(graphqlArgs.some((args) => args.includes("=3960"))).toBe(false);
    } finally {
      handle.stop();
    }
  });

  it("suppresses already-true lifecycle state on the first poll, then emits transitions after baseline", async () => {
    // First poll: pre-existing session whose persisted snapshot predates
    // lifecycle keys (only a non-lifecycle ci_failed signal) and is NOT baselined.
    const legacySnapshot = storedSnapshot([
      {
        key: "ci_failed",
        kind: "ci_failed" as const,
        text: "CI is failing: old suite.",
      },
    ]);
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", legacySnapshot]]));
    readLifecycleBaselinedSessionsMock.mockReturnValue(new Set<string>());
    listSessionsMock.mockReturnValue([makeSession()]);
    // gh call order: pr view, pr checks, review comments, issue comments, reviews.
    // PR is already ready + approved, plus a freshly failing check.
    ghMock
      .mockResolvedValueOnce(
        prView({ statusCheckRollup: [{ name: "workflow", conclusion: "FAILURE" }] }),
      )
      .mockResolvedValueOnce(JSON.stringify([{ name: "workflow", state: "FAILURE" }]))
      .mockResolvedValueOnce("[]")
      .mockResolvedValueOnce("[]")
      .mockResolvedValueOnce(JSON.stringify([{ state: "APPROVED", user: { login: "alice" } }]));
    const emit = vi.fn();

    const firstHandle = await startLifecycle(emit);

    // Lifecycle state present in the snapshot is suppressed on the baseline poll.
    expect(emit).not.toHaveBeenCalledWith("github:ready_for_review", expect.anything());
    expect(emit).not.toHaveBeenCalledWith("github:approved", expect.anything());
    // The non-lifecycle changed signal still emits on the same poll.
    expect(emit).toHaveBeenCalledWith(
      "github:ci_failed",
      expect.objectContaining({
        signals: [expect.objectContaining({ key: "ci_failed" })],
      }),
    );
    // The session is recorded as baselined so the next poll emits transitions.
    expect(recordLifecycleBaselinedSessionMock).toHaveBeenCalledWith(
      "/tmp/spur-data",
      "api",
      "pr-watch",
      "api-a1b2",
    );
    firstHandle.stop();

    // Second poll after a daemon restart: the baseline survived in the persistent
    // registry, and the persisted snapshot now carries the lifecycle keys observed
    // on the first poll (ready_for_review, approved) but not yet merged.
    ghMock.mockReset();
    emit.mockClear();
    const baselinedSnapshot = storedSnapshot([
      {
        key: "ready_for_review",
        kind: "ready_for_review" as const,
        text: "PR is ready for review.",
      },
      {
        key: "approved:alice",
        kind: "approved" as const,
        text: "alice approved this PR.",
      },
    ]);
    readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", baselinedSnapshot]]));
    readLifecycleBaselinedSessionsMock.mockReturnValue(new Set(["api-a1b2"]));
    // Terminal PR: approval fetch is skipped, so only four gh calls.
    ghMock
      .mockResolvedValueOnce(prView({ state: "MERGED" }))
      .mockResolvedValueOnce("[]")
      .mockResolvedValueOnce("[]")
      .mockResolvedValueOnce("[]");

    const secondHandle = await startLifecycle(emit);

    expect(emit).toHaveBeenCalledWith(
      "github:merged",
      expect.objectContaining({ signals: [expect.objectContaining({ key: "merged:42" })] }),
    );
    secondHandle.stop();
  });

  it("emits github:work_item.new for unseen query results when the repo already has seen entries", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map());
    listSessionsMock.mockReturnValue([]);
    readWorkItemRegistryMock.mockReturnValue(new Set(["acme/api#1"]));
    ghMock.mockResolvedValueOnce(
      JSON.stringify([
        {
          number: 7,
          title: "Work item",
          url: "https://github.com/acme/api/pull/7",
          repository: { nameWithOwner: "acme/api" },
        },
      ]),
    );
    const emit = vi.fn();

    const handle = await githubSourceModule.start({
      sourceId: "pr-watch",
      projectId: "api",
      dataDir: "/tmp/spur-data",
      config: {
        type: "github",
        intervalMs: 60_000,
        runOnStart: false,
        emitExisting: false,
        query: "repo:acme/api",
      },
      emit,
      signal: new AbortController().signal,
      logger: { info: vi.fn(), warn: vi.fn() },
      resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
    });

    expect(recordWorkItemMock).toHaveBeenCalledWith(
      "/tmp/spur-data",
      "api",
      "pr-watch",
      "acme/api#7",
    );
    expect(emit).toHaveBeenCalledWith("github:work_item.new", {
      externalId: "acme/api#7",
      url: "https://github.com/acme/api/pull/7",
      number: 7,
      title: "Work item",
      repo: "acme/api",
    });

    handle.stop();
  });

  it("drops an in-flight work-item search when the source is aborted: no registry write, no emit", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map());
    listSessionsMock.mockReturnValue([]);
    readWorkItemRegistryMock.mockReturnValue(new Set(["acme/api#1"]));
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    ghMock.mockImplementation(async () => {
      await gate;
      return JSON.stringify([
        {
          number: 7,
          title: "Work item",
          url: "https://github.com/acme/api/pull/7",
          repository: { nameWithOwner: "acme/api" },
        },
      ]);
    });
    const abort = new AbortController();
    const emit = vi.fn();

    const starting = githubSourceModule.start({
      sourceId: "pr-watch",
      projectId: "api",
      dataDir: "/tmp/spur-data",
      config: {
        type: "github",
        intervalMs: 60_000,
        runOnStart: false,
        emitExisting: false,
        query: "repo:acme/api",
      },
      emit,
      signal: abort.signal,
      logger: { info: vi.fn(), warn: vi.fn() },
      resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
    });
    await flushPollCycle();
    expect(ghMock).toHaveBeenCalled();

    abort.abort();
    openGate();
    const handle = await starting;
    await flushPollCycle();

    expect(recordWorkItemMock).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalledWith("github:work_item.new", expect.anything());
    handle.stop();
  });

  it.each([
    ["malformed JSON", "not json"],
    [
      "malformed shape",
      JSON.stringify([
        {
          number: 7,
          title: "Work item",
          url: "https://github.com/acme/api/pull/7",
          repository: {},
        },
      ]),
    ],
  ])("does not emit work items from %s in gh search prs output", async (_name, raw) => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map());
    listSessionsMock.mockReturnValue([]);
    readWorkItemRegistryMock.mockReturnValue(new Set(["acme/api#1"]));
    ghMock.mockResolvedValueOnce(raw);
    const emit = vi.fn();
    const logger = { info: vi.fn(), warn: vi.fn() };

    const handle = await githubSourceModule.start({
      sourceId: "pr-watch",
      projectId: "api",
      dataDir: "/tmp/spur-data",
      config: {
        type: "github",
        intervalMs: 60_000,
        runOnStart: false,
        emitExisting: false,
        query: "repo:acme/api",
      },
      emit,
      signal: new AbortController().signal,
      logger,
      resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
    });

    expect(recordWorkItemMock).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalledWith("github:work_item.new", expect.anything());
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("work-item poll failed"));

    handle.stop();
  });

  it("queries open PRs with a state flag and no is: qualifiers", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map());
    listSessionsMock.mockReturnValue([]);
    ghMock.mockResolvedValueOnce("[]");

    const handle = await githubSourceModule.start({
      sourceId: "pr-watch",
      projectId: "api",
      dataDir: "/tmp/spur-data",
      config: {
        type: "github",
        intervalMs: 60_000,
        runOnStart: false,
        emitExisting: false,
        query: "repo:acme/api",
      },
      emit: vi.fn(),
      signal: new AbortController().signal,
      logger: { info: vi.fn(), warn: vi.fn() },
      resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
    });

    const searchCall = ghMock.mock.calls.find((call) => call[1] === "search" && call[2] === "prs");
    expect(searchCall).toBeDefined();
    const argv = (searchCall ?? []).map(String);
    const stateIndex = argv.indexOf("--state");
    expect(stateIndex).toBeGreaterThan(-1);
    expect(argv[stateIndex + 1]).toBe("open");
    expect(argv.some((arg) => arg.includes("is:"))).toBe(false);
    expect(argv).toContain("--draft=false");
    // A simple query is a single positional token.
    expect(argv[3]).toBe("repo:acme/api");
    expect(argv[4]).toBe("--state");

    handle.stop();
  });

  it("passes --draft=true when the source config opts into draft polling", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map());
    listSessionsMock.mockReturnValue([]);
    ghMock.mockResolvedValueOnce("[]");

    const handle = await githubSourceModule.start({
      sourceId: "pr-watch",
      projectId: "api",
      dataDir: "/tmp/spur-data",
      config: {
        type: "github",
        intervalMs: 60_000,
        runOnStart: false,
        emitExisting: false,
        query: "repo:acme/api",
        draft: true,
      },
      emit: vi.fn(),
      signal: new AbortController().signal,
      logger: { info: vi.fn(), warn: vi.fn() },
      resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
    });

    const searchCall = ghMock.mock.calls.find((call) => call[1] === "search" && call[2] === "prs");
    expect(searchCall).toBeDefined();
    const argv = (searchCall ?? []).map(String);
    expect(argv).toContain("--draft=true");
    expect(argv).not.toContain("--draft=false");

    handle.stop();
  });

  it("splits a multi-qualifier query with a quoted label into separate gh args", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map());
    listSessionsMock.mockReturnValue([]);
    ghMock.mockResolvedValueOnce("[]");

    const handle = await githubSourceModule.start({
      sourceId: "pr-watch",
      projectId: "api",
      dataDir: "/tmp/spur-data",
      config: {
        type: "github",
        intervalMs: 60_000,
        runOnStart: false,
        emitExisting: false,
        query: 'repo:intelas/intelas-web label:"🌞 Front"',
      },
      emit: vi.fn(),
      signal: new AbortController().signal,
      logger: { info: vi.fn(), warn: vi.fn() },
      resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
    });

    const searchCall = ghMock.mock.calls.find((call) => call[1] === "search" && call[2] === "prs");
    expect(searchCall).toBeDefined();
    const argv = (searchCall ?? []).map(String);
    expect(argv).toContain("repo:intelas/intelas-web");
    expect(argv).toContain("label:🌞 Front");
    expect(argv).toContain("--draft=false");

    handle.stop();
  });

  it("suppresses emits on the first poll for a repo with no seen entries", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map());
    listSessionsMock.mockReturnValue([]);
    readWorkItemRegistryMock.mockReturnValue(new Set(["legacy/old#3"]));
    ghMock.mockResolvedValueOnce(
      JSON.stringify([
        {
          number: 7,
          title: "Backlog A",
          url: "https://github.com/acme/api/pull/7",
          repository: { nameWithOwner: "acme/api" },
        },
        {
          number: 8,
          title: "Backlog B",
          url: "https://github.com/acme/api/pull/8",
          repository: { nameWithOwner: "acme/api" },
        },
      ]),
    );
    const emit = vi.fn();

    const handle = await githubSourceModule.start({
      sourceId: "pr-watch",
      projectId: "api",
      dataDir: "/tmp/spur-data",
      config: {
        type: "github",
        intervalMs: 60_000,
        runOnStart: false,
        emitExisting: false,
        query: "repo:acme/api",
      },
      emit,
      signal: new AbortController().signal,
      logger: { info: vi.fn(), warn: vi.fn() },
      resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
    });

    expect(recordWorkItemMock).toHaveBeenCalledWith(
      "/tmp/spur-data",
      "api",
      "pr-watch",
      "acme/api#7",
    );
    expect(recordWorkItemMock).toHaveBeenCalledWith(
      "/tmp/spur-data",
      "api",
      "pr-watch",
      "acme/api#8",
    );
    expect(emit).not.toHaveBeenCalledWith("github:work_item.new", expect.anything());

    handle.stop();
  });

  it("emits the existing backlog and records all when emitExisting is true", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map());
    listSessionsMock.mockReturnValue([]);
    readWorkItemRegistryMock.mockReturnValue(new Set(["legacy/old#3"]));
    ghMock.mockResolvedValueOnce(
      JSON.stringify([
        {
          number: 7,
          title: "Backlog A",
          url: "https://github.com/acme/api/pull/7",
          repository: { nameWithOwner: "acme/api" },
        },
        {
          number: 8,
          title: "Backlog B",
          url: "https://github.com/acme/api/pull/8",
          repository: { nameWithOwner: "acme/api" },
        },
      ]),
    );
    const emit = vi.fn();

    const handle = await githubSourceModule.start({
      sourceId: "pr-watch",
      projectId: "api",
      dataDir: "/tmp/spur-data",
      config: {
        type: "github",
        intervalMs: 60_000,
        runOnStart: false,
        emitExisting: true,
        query: "repo:acme/api",
      },
      emit,
      signal: new AbortController().signal,
      logger: { info: vi.fn(), warn: vi.fn() },
      resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
    });

    expect(recordWorkItemMock).toHaveBeenCalledWith(
      "/tmp/spur-data",
      "api",
      "pr-watch",
      "acme/api#7",
    );
    expect(recordWorkItemMock).toHaveBeenCalledWith(
      "/tmp/spur-data",
      "api",
      "pr-watch",
      "acme/api#8",
    );
    const workItemEmits = emit.mock.calls.filter((call) => call[0] === "github:work_item.new");
    expect(workItemEmits).toHaveLength(2);

    handle.stop();
  });

  it("caps first-poll emits but records every backlog item when emitExisting is true", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map());
    listSessionsMock.mockReturnValue([]);
    readWorkItemRegistryMock.mockReturnValue(new Set(["legacy/old#3"]));
    const backlog = Array.from({ length: 13 }, (_, index) => ({
      number: index + 1,
      title: `Backlog ${index + 1}`,
      url: `https://github.com/acme/api/pull/${index + 1}`,
      repository: { nameWithOwner: "acme/api" },
    }));
    ghMock.mockResolvedValueOnce(JSON.stringify(backlog));
    const emit = vi.fn();

    const handle = await githubSourceModule.start({
      sourceId: "pr-watch",
      projectId: "api",
      dataDir: "/tmp/spur-data",
      config: {
        type: "github",
        intervalMs: 60_000,
        runOnStart: false,
        emitExisting: true,
        query: "repo:acme/api",
      },
      emit,
      signal: new AbortController().signal,
      logger: { info: vi.fn(), warn: vi.fn() },
      resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
    });

    const workItemEmits = emit.mock.calls.filter((call) => call[0] === "github:work_item.new");
    expect(workItemEmits).toHaveLength(10);
    const recordCalls = recordWorkItemMock.mock.calls.filter((call) => call[2] === "pr-watch");
    expect(recordCalls).toHaveLength(13);

    handle.stop();
  });

  it("emits only for genuinely new PRs once the repo has seen entries", async () => {
    readReviewSourceSnapshotsMock.mockReturnValue(new Map());
    listSessionsMock.mockReturnValue([]);
    readWorkItemRegistryMock.mockReturnValue(new Set(["acme/api#7"]));
    ghMock.mockResolvedValueOnce(
      JSON.stringify([
        {
          number: 7,
          title: "Already seen",
          url: "https://github.com/acme/api/pull/7",
          repository: { nameWithOwner: "acme/api" },
        },
        {
          number: 8,
          title: "Brand new",
          url: "https://github.com/acme/api/pull/8",
          repository: { nameWithOwner: "acme/api" },
        },
      ]),
    );
    const emit = vi.fn();

    const handle = await githubSourceModule.start({
      sourceId: "pr-watch",
      projectId: "api",
      dataDir: "/tmp/spur-data",
      config: {
        type: "github",
        intervalMs: 60_000,
        runOnStart: false,
        emitExisting: false,
        query: "repo:acme/api",
      },
      emit,
      signal: new AbortController().signal,
      logger: { info: vi.fn(), warn: vi.fn() },
      resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
    });

    expect(recordWorkItemMock).toHaveBeenCalledWith(
      "/tmp/spur-data",
      "api",
      "pr-watch",
      "acme/api#8",
    );
    expect(recordWorkItemMock).not.toHaveBeenCalledWith(
      "/tmp/spur-data",
      "api",
      "pr-watch",
      "acme/api#7",
    );
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith("github:work_item.new", {
      externalId: "acme/api#8",
      url: "https://github.com/acme/api/pull/8",
      number: 8,
      title: "Brand new",
      repo: "acme/api",
    });

    handle.stop();
  });

  describe("adaptive poll", () => {
    // These tests drive the REAL production gate: the `startInterval` tick at
    // github.ts's `if (!shouldPollThisTick()) return;`. That interval is created via
    // `node:timers`' own `setInterval`, which vitest's fake timers do not intercept
    // (verified empirically: neither a full `vi.useFakeTimers()` nor an explicit
    // `toFake: ["setInterval", "clearInterval"]` list makes a directly-imported
    // `node:timers` callback fire under `vi.advanceTimersByTimeAsync`). So `intervalMs`
    // here is a small REAL duration and ticks are awaited with real waits, while `Date`
    // stays faked and frozen (only moved via explicit `vi.setSystemTime`) so the
    // adaptive-window math above the tick is fully deterministic. `runOnStart: false`
    // is used so the harness's own ungated startup poll (`await pollCycle(false)` in
    // `start()`) seeds `attemptedSessionIds`/snapshots once, and every poll after that
    // is driven exclusively through the real gated interval callback.
    const REAL_INTERVAL_MS = 20;

    function queuePollResponse(checksState: string): void {
      ghMock.mockResolvedValueOnce(
        prView({ statusCheckRollup: [{ name: "check", state: checksState }] }),
      );
      ghMock.mockResolvedValueOnce(JSON.stringify([{ name: "check", state: checksState }]));
      ghMock.mockResolvedValueOnce("[]");
      ghMock.mockResolvedValueOnce("[]");
      ghMock.mockResolvedValueOnce("[]");
    }

    async function waitForGhCallCount(target: number, timeoutMs = 4000): Promise<void> {
      const stepMs = 10;
      let waited = 0;
      while (ghMock.mock.calls.length < target) {
        if (waited >= timeoutMs) {
          throw new Error(
            `timed out waiting for ghMock call count >= ${target}, saw ${ghMock.mock.calls.length}`,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, stepMs));
        waited += stepMs;
      }
    }

    async function waitForTransportCallCount(target: number, timeoutMs = 4000): Promise<void> {
      const stepMs = 10;
      let waited = 0;
      while (ghTransportMock.mock.calls.length < target) {
        if (waited >= timeoutMs) {
          throw new Error(
            `timed out waiting for gh transport call count >= ${target}, saw ${ghTransportMock.mock.calls.length}`,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, stepMs));
        waited += stepMs;
      }
    }

    async function assertGhCallCountStable(
      count: number,
      durationMs = REAL_INTERVAL_MS * 8,
    ): Promise<void> {
      await new Promise((resolve) => setTimeout(resolve, durationMs));
      expect(ghMock).toHaveBeenCalledTimes(count);
    }

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-07-30T00:00:00.000Z"));
      readReviewSourceSnapshotsMock.mockReturnValue(new Map());
      listSessionsMock.mockReturnValue([makeSession()]);
    });

    it("polls every interval tick when adaptivePoll is not configured", async () => {
      queuePollResponse("SUCCESS");
      queuePollResponse("SUCCESS");
      queuePollResponse("SUCCESS");

      const handle = await githubSourceModule.start({
        sourceId: "pr-watch",
        projectId: "api",
        dataDir: "/tmp/spur-data",
        config: {
          type: "github",
          intervalMs: REAL_INTERVAL_MS,
          runOnStart: false,
          emitExisting: false,
        },
        emit: vi.fn(),
        signal: new AbortController().signal,
        logger: { info: vi.fn(), warn: vi.fn() },
        resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
      });

      // Seeded by the ungated startup poll in start().
      expect(ghMock).toHaveBeenCalledTimes(5);

      // Both subsequent cycles run only through the real gated interval tick.
      await waitForGhCallCount(10);
      await waitForGhCallCount(15);

      handle.stop();
    });

    it("polls an in-window tick when the last cycle saw a non-terminal CI check", async () => {
      queuePollResponse("IN_PROGRESS");
      queuePollResponse("IN_PROGRESS");

      const handle = await githubSourceModule.start({
        sourceId: "pr-watch",
        projectId: "api",
        dataDir: "/tmp/spur-data",
        config: {
          type: "github",
          intervalMs: REAL_INTERVAL_MS,
          runOnStart: false,
          emitExisting: false,
          adaptivePoll: { slowIntervalMs: 600_000, activeGraceMs: 600_000 },
        },
        emit: vi.fn(),
        signal: new AbortController().signal,
        logger: { info: vi.fn(), warn: vi.fn() },
        resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
      });

      expect(ghMock).toHaveBeenCalledTimes(5);

      // Well inside the slow window (Date never advanced), but the last cycle's CI
      // was non-terminal, so the real gated tick polls anyway.
      await waitForGhCallCount(10);

      handle.stop();
    });

    it("goes quiet in-window once CI settles with no pending session, then polls again past the slow window", async () => {
      queuePollResponse("SUCCESS");

      const handle = await githubSourceModule.start({
        sourceId: "pr-watch",
        projectId: "api",
        dataDir: "/tmp/spur-data",
        config: {
          type: "github",
          intervalMs: REAL_INTERVAL_MS,
          runOnStart: false,
          emitExisting: false,
          adaptivePoll: { slowIntervalMs: 600_000, activeGraceMs: 600_000 },
        },
        emit: vi.fn(),
        signal: new AbortController().signal,
        logger: { info: vi.fn(), warn: vi.fn() },
        resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
      });

      expect(ghMock).toHaveBeenCalledTimes(5);

      // Still inside the slow window: settled CI, session already attempted, no
      // activity — real ticks keep firing but must stay suppressed.
      await assertGhCallCountStable(5);

      // Past the slow window: the deadline alone re-arms the real gated tick.
      queuePollResponse("SUCCESS");
      vi.setSystemTime(new Date("2026-07-30T00:10:01.000Z"));
      await waitForGhCallCount(10);

      handle.stop();
    });

    it("polls in-window on recent session activity, then quiets again once activity ages out", async () => {
      queuePollResponse("SUCCESS");

      const handle = await githubSourceModule.start({
        sourceId: "pr-watch",
        projectId: "api",
        dataDir: "/tmp/spur-data",
        config: {
          type: "github",
          intervalMs: REAL_INTERVAL_MS,
          runOnStart: false,
          emitExisting: false,
          adaptivePoll: { slowIntervalMs: 600_000, activeGraceMs: 600_000 },
        },
        emit: vi.fn(),
        signal: new AbortController().signal,
        logger: { info: vi.fn(), warn: vi.fn() },
        resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
      });

      expect(ghMock).toHaveBeenCalledTimes(5);

      hasRecentSessionUserActionMock.mockReturnValue(true);
      queuePollResponse("SUCCESS");
      await waitForGhCallCount(10);

      hasRecentSessionUserActionMock.mockReturnValue(false);
      await assertGhCallCountStable(10);

      handle.stop();
    });

    it("keeps polling a member whose record pr is a stale closed PR once the workspace rebinds", async () => {
      readReviewSourceSnapshotsMock.mockReturnValue(
        new Map([
          [
            "api-a1b2",
            storedSnapshot(
              [
                {
                  key: "closed:3960",
                  kind: "closed" as const,
                  text: "PR #3960 was closed without merging.",
                },
              ],
              3960,
            ),
          ],
        ]),
      );
      listSessionsMock.mockReturnValue([
        makeSession({
          pr: { number: 3960, repo: "acme/api", url: "https://github.com/acme/api/pull/3960" },
        }),
      ]);
      resolveWorkspaceStateMock.mockReturnValue({
        pr: { number: 3963, repo: "acme/api", url: "https://github.com/acme/api/pull/3963" },
      });
      const queueWorkspacePr = (issueComments: unknown[]): void => {
        ghMock.mockResolvedValueOnce(
          prView({
            number: 3963,
            url: "https://github.com/acme/api/pull/3963",
            statusCheckRollup: [{ name: "check", state: "SUCCESS" }],
          }),
        );
        ghMock.mockResolvedValueOnce("[]");
        ghMock.mockResolvedValueOnce("[]");
        ghMock.mockResolvedValueOnce(JSON.stringify(issueComments));
        ghMock.mockResolvedValueOnce("[]");
      };
      const emit = vi.fn();
      queueWorkspacePr([]);

      const handle = await githubSourceModule.start({
        sourceId: "pr-watch",
        projectId: "api",
        dataDir: "/tmp/spur-data",
        config: {
          type: "github",
          intervalMs: REAL_INTERVAL_MS,
          runOnStart: false,
          emitExisting: false,
          adaptivePoll: { slowIntervalMs: 600_000, activeGraceMs: 600_000 },
        },
        emit,
        signal: new AbortController().signal,
        logger: { info: vi.fn(), warn: vi.fn() },
        resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
      });

      try {
        // Startup poll is ungated: silent baseline of #3963.
        const c0 = ghMock.mock.calls.length;
        expect(c0).toBeGreaterThan(0);
        expect(emit).not.toHaveBeenCalled();

        // Tick 2 stays inside the slow window; only the terminal gate could skip it.
        hasRecentSessionUserActionMock.mockReturnValue(true);
        queueWorkspacePr([{ id: 9300, body: "please look", user: { login: "grace" } }]);
        await waitForGhCallCount(c0 + 5);
        expect(emit).toHaveBeenCalledTimes(1);
        expect(emit).toHaveBeenCalledWith(
          "github:comment",
          expect.objectContaining({ signals: [expect.objectContaining({ key: "comment:9300" })] }),
        );

        // Tick 3: identical data, nothing new.
        queueWorkspacePr([{ id: 9300, body: "please look", user: { login: "grace" } }]);
        await waitForGhCallCount(c0 + 10);
        expect(emit).toHaveBeenCalledTimes(1);

        hasRecentSessionUserActionMock.mockReturnValue(false);
        await assertGhCallCountStable(c0 + 10);
      } finally {
        handle.stop();
      }
    });

    it("forces a poll for a brand-new session mid-window even when the tracked session is quiet", async () => {
      queuePollResponse("SUCCESS");

      const handle = await githubSourceModule.start({
        sourceId: "pr-watch",
        projectId: "api",
        dataDir: "/tmp/spur-data",
        config: {
          type: "github",
          intervalMs: REAL_INTERVAL_MS,
          runOnStart: false,
          emitExisting: false,
          adaptivePoll: { slowIntervalMs: 600_000, activeGraceMs: 600_000 },
        },
        emit: vi.fn(),
        signal: new AbortController().signal,
        logger: { info: vi.fn(), warn: vi.fn() },
        resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
      });

      expect(ghMock).toHaveBeenCalledTimes(5);

      // A brand-new session appears mid-window: never attempted, forces a real poll.
      const newSession = makeSession({
        id: "api-c3d4",
        pr: { number: 43, repo: "acme/api", url: "https://github.com/acme/api/pull/43" },
      });
      listSessionsMock.mockReturnValue([makeSession(), newSession]);
      queuePollResponse("SUCCESS");
      await waitForGhCallCount(10);

      handle.stop();
    });

    it("keeps a capacity-skipped session unattempted for the next in-window tick", async () => {
      listSessionsMock.mockReturnValue(
        Array.from({ length: 51 }, (_unused, index) =>
          makeSession({
            id: `api-${index}`,
            worktreePath: `/tmp/api-${index}`,
            pr: {
              number: index + 1,
              repo: "acme/api",
              url: `https://github.com/acme/api/pull/${index + 1}`,
            },
          }),
        ),
      );
      queuePollResponse("SUCCESS");
      queuePollResponse("SUCCESS");

      const handle = await githubSourceModule.start({
        sourceId: "pr-watch",
        projectId: "api",
        dataDir: "/tmp/spur-data",
        config: {
          type: "github",
          intervalMs: REAL_INTERVAL_MS,
          runOnStart: false,
          emitExisting: false,
          adaptivePoll: { slowIntervalMs: 600_000, activeGraceMs: 600_000 },
        },
        emit: vi.fn(),
        signal: new AbortController().signal,
        logger: { info: vi.fn(), warn: vi.fn() },
        resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
      });

      expect(ghMock).toHaveBeenCalledTimes(5);
      await waitForGhCallCount(10);

      // Capacity drain ran inside the original slow window. It must not move
      // that deadline forward or the last targets would extend every cycle.
      vi.setSystemTime(new Date("2026-07-30T00:10:00.000Z"));
      queuePollResponse("SUCCESS");
      await waitForGhCallCount(15);

      handle.stop();
    });

    it("keeps the CI-active hysteresis flag intact when a poll cycle is suppressed by a rate-limit cooldown", async () => {
      // Seed lastCycleCiActive = true via the ungated startup poll.
      queuePollResponse("IN_PROGRESS");
      const rateLimitError = Object.assign(new Error("GraphQL: API rate limit already exceeded"), {
        stderr: JSON.stringify({
          errors: [{ message: "API rate limit already exceeded" }],
          data: { rateLimit: { resetAt: "2026-07-30T00:05:00.000Z" } },
        }),
      });
      ghMock.mockRejectedValueOnce(rateLimitError);
      const logger = { info: vi.fn(), warn: vi.fn() };

      const handle = await githubSourceModule.start({
        sourceId: "pr-watch",
        projectId: "api",
        dataDir: "/tmp/spur-data",
        config: {
          type: "github",
          intervalMs: REAL_INTERVAL_MS,
          runOnStart: false,
          emitExisting: false,
          adaptivePoll: { slowIntervalMs: 600_000, activeGraceMs: 600_000 },
        },
        emit: vi.fn(),
        signal: new AbortController().signal,
        logger,
        resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
      });

      expect(ghMock).toHaveBeenCalledTimes(5);

      // Next real tick bypasses the deadline gate on lastCycleCiActive, but the poll
      // itself hits a rate limit on the very first gh call and enters cooldown before
      // ever reassigning lastCycleCiActive.
      await waitForGhCallCount(6);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("GitHub rate limit hit"));

      // While the cooldown holds, shouldSkipGitHubCalls suppresses every further tick.
      await assertGhCallCountStable(6);

      // Lift the cooldown but stay well short of the slow-window deadline (set from
      // the first cycle at T0+600_000ms = 00:10:00). If the suppressed cycle had
      // wrongly reset lastCycleCiActive to false, the deadline gate alone would keep
      // suppressing here and this would time out.
      vi.setSystemTime(new Date("2026-07-30T00:05:01.000Z"));
      queuePollResponse("SUCCESS");
      await waitForGhCallCount(11);

      handle.stop();
    });

    it("preserves the CI-active hysteresis flag when a session poll errors instead of observing settled CI", async () => {
      // Seed lastCycleCiActive = true via the ungated startup poll.
      queuePollResponse("IN_PROGRESS");
      const logger = { info: vi.fn(), warn: vi.fn() };

      const handle = await githubSourceModule.start({
        sourceId: "pr-watch",
        projectId: "api",
        dataDir: "/tmp/spur-data",
        config: {
          type: "github",
          intervalMs: REAL_INTERVAL_MS,
          runOnStart: false,
          emitExisting: false,
          adaptivePoll: { slowIntervalMs: 600_000, activeGraceMs: 600_000 },
        },
        emit: vi.fn(),
        signal: new AbortController().signal,
        logger,
        resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
      });

      expect(ghMock).toHaveBeenCalledTimes(5);

      // Next real tick bypasses the deadline gate on lastCycleCiActive, but the poll
      // itself hits a transient, non-rate-limit error on its very first gh call — the
      // cycle never gets to observe whether CI actually settled.
      ghMock.mockRejectedValueOnce(new Error("gh offline"));
      await waitForGhCallCount(6);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("failed to poll"));

      // A buggy implementation would have reset lastCycleCiActive to false here (no
      // session in this cycle reported ciActive), so the deadline gate alone would
      // suppress every further tick. The flag must instead survive the errored cycle,
      // keeping ticks forced well inside the slow window (deadline stays at 00:10:00).
      // Past the session's own transient poll backoff (120_000ms base) so the next
      // tick's poll is not gated before it can retry.
      vi.setSystemTime(new Date(Date.now() + 120_001));
      queuePollResponse("SUCCESS");
      await waitForGhCallCount(11);

      handle.stop();
    });

    it("preserves the CI-active hysteresis flag when the batched request fails", async () => {
      // Seed lastCycleCiActive = true via the ungated startup poll.
      queuePollResponse("IN_PROGRESS");
      const logger = { info: vi.fn(), warn: vi.fn() };

      const handle = await githubSourceModule.start({
        sourceId: "pr-watch",
        projectId: "api",
        dataDir: "/tmp/spur-data",
        config: {
          type: "github",
          intervalMs: REAL_INTERVAL_MS,
          runOnStart: false,
          emitExisting: false,
          adaptivePoll: { slowIntervalMs: 600_000, activeGraceMs: 600_000 },
        },
        emit: vi.fn(),
        signal: new AbortController().signal,
        logger,
        resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
      });

      expect(ghMock).toHaveBeenCalledTimes(5);

      ghTransportMock.mockRejectedValueOnce(new Error("gh: connection reset by peer"));
      await waitForTransportCallCount(2);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("failed to poll"));

      // A buggy implementation would count the failed checks fetch as a clean
      // observation (no exception propagated) and reset lastCycleCiActive to false,
      // so the deadline gate alone would suppress every further tick. The flag must
      // instead survive, keeping ticks forced well inside the slow window (deadline
      // stays at 00:10:00).
      // Past the session's own transient poll backoff so the next tick is not gated.
      vi.setSystemTime(new Date(Date.now() + 120_001));
      queuePollResponse("SUCCESS");
      await waitForGhCallCount(10);

      handle.stop();
    });

    it("stops letting a persistently erroring session latch the CI-active hysteresis flag after a bounded number of consecutive failures", async () => {
      // A second, healthy session on a different repo is the actual
      // discriminator below: api-a1b2's own transient poll backoff empties it
      // out of every cycle it's ever observed in, regardless of the hysteresis
      // flag, so its own gh calls can't tell a buggy (unbounded) hysteresis
      // implementation from the fix. other-sess never backs off, so it only
      // gets (re-)polled when a full poll cycle actually runs.
      const otherSession = makeSession({
        id: "other-sess",
        workspaceId: "other-sess",
        pr: { number: 77, repo: "acme/other", url: "https://github.com/acme/other/pull/77" },
      });
      listSessionsMock.mockReturnValue([makeSession(), otherSession]);

      // Seed lastCycleCiActive = true via the ungated startup poll.
      queuePollResponse("IN_PROGRESS"); // api-a1b2
      queuePollResponse("SUCCESS"); // other-sess
      const logger = { info: vi.fn(), warn: vi.fn() };

      const handle = await githubSourceModule.start({
        sourceId: "pr-watch",
        projectId: "api",
        dataDir: "/tmp/spur-data",
        config: {
          type: "github",
          intervalMs: REAL_INTERVAL_MS,
          runOnStart: false,
          emitExisting: false,
          adaptivePoll: { slowIntervalMs: 600_000, activeGraceMs: 600_000 },
        },
        emit: vi.fn(),
        signal: new AbortController().signal,
        logger,
        resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
      });

      expect(ghMock).toHaveBeenCalledTimes(10);

      // api-a1b2 errors on every subsequent cycle (e.g. a persistent
      // 404/permission issue) — never producing a clean observation. The first
      // CI_HYSTERESIS_ERROR_TOLERANCE (3) consecutive failures still preserve the
      // flag, each one bypassing the deadline gate for the next tick in turn. Each
      // failure also arms this session's own transient poll backoff (doubling from
      // 120_000ms), so Date must advance past it before the session is eligible
      // for the next attempt. other-sess is polled again in the same cycle each
      // time, adding 5 fresh gh calls of its own.
      ghMock.mockRejectedValueOnce(new Error("gh: permission denied"));
      queuePollResponse("SUCCESS");
      await waitForGhCallCount(16);
      vi.setSystemTime(new Date(Date.now() + 120_001));
      ghMock.mockRejectedValueOnce(new Error("gh: permission denied"));
      queuePollResponse("SUCCESS");
      await waitForGhCallCount(22);
      vi.setSystemTime(new Date(Date.now() + 240_001));
      ghMock.mockRejectedValueOnce(new Error("gh: permission denied"));
      queuePollResponse("SUCCESS");
      await waitForGhCallCount(28);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("failed to poll"));

      // The 4th consecutive failure for api-a1b2 exceeds the tolerance: it no
      // longer counts toward the hysteresis flag, so with other-sess reporting a
      // clean, inactive poll this same cycle, lastCycleCiActive drops to false.
      vi.setSystemTime(new Date(Date.now() + 480_001));
      ghMock.mockRejectedValueOnce(new Error("gh: permission denied"));
      queuePollResponse("SUCCESS");
      await waitForGhCallCount(34);

      // api-a1b2's own transient backoff (armed for 960_000ms after the 4th
      // failure) now empties it out of every cycle regardless of the hysteresis
      // flag. other-sess is the discriminator: a buggy (unbounded)
      // implementation leaves lastCycleCiActive stuck true, which bypasses the
      // deadline gate (github.ts:352) and forces one more full poll cycle —
      // issuing one more ghTransportMock call and 5 more gh calls for
      // other-sess, before the clean observation itself (unrelated to the fix)
      // finally drops the flag. The fix instead lets the deadline gate suppress
      // the tick immediately, so other-sess is never touched again.
      queuePollResponse("SUCCESS");
      const seededTransport = ghTransportMock.mock.calls.length;
      const seededGh = ghMock.mock.calls.length;
      await new Promise((resolve) => setTimeout(resolve, REAL_INTERVAL_MS * 8));
      expect(ghTransportMock.mock.calls.length - seededTransport).toBe(0);
      expect(ghMock.mock.calls.length - seededGh).toBe(0);

      handle.stop();
    });

    it("does not advance the adaptive deadline for a poll cycle suppressed entirely by an active rate-limit cooldown", async () => {
      // Baseline: startup poll succeeds, legitimately arming the deadline at
      // T0 + slowIntervalMs = 00:10:00.
      queuePollResponse("SUCCESS");
      const rateLimitError = Object.assign(new Error("GraphQL: API rate limit already exceeded"), {
        stderr: JSON.stringify({
          errors: [{ message: "API rate limit already exceeded" }],
          data: { rateLimit: { resetAt: "2026-07-30T00:03:00.000Z" } },
        }),
      });

      const handle = await githubSourceModule.start({
        sourceId: "pr-watch",
        projectId: "api",
        dataDir: "/tmp/spur-data",
        config: {
          type: "github",
          intervalMs: REAL_INTERVAL_MS,
          runOnStart: false,
          emitExisting: false,
          adaptivePoll: { slowIntervalMs: 600_000, activeGraceMs: 600_000 },
        },
        emit: vi.fn(),
        signal: new AbortController().signal,
        logger: { info: vi.fn(), warn: vi.fn() },
        resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
      });

      expect(ghMock).toHaveBeenCalledTimes(5);

      // Force the next real tick to attempt a poll mid-window via recent
      // session activity, and let that attempt hit the rate limit. This is
      // the cycle that FIRST enters cooldown: `skippedByCooldown` is false
      // when captured (no cooldown existed yet), so it legitimately re-arms
      // the deadline — unchanged here since Date hasn't moved.
      hasRecentSessionUserActionMock.mockReturnValue(true);
      ghMock.mockRejectedValueOnce(rateLimitError);
      await waitForGhCallCount(6);

      // Move Date forward, still inside the cooldown window (lifts at
      // 00:03:00). The forced tick still fires, but this time
      // `shouldSkipGitHubCalls()` is already true when the cycle captures
      // `skippedByCooldown`, so the whole cycle is suppressed before any gh
      // call is made.
      vi.setSystemTime(new Date("2026-07-30T00:02:00.000Z"));
      await new Promise((resolve) => setTimeout(resolve, REAL_INTERVAL_MS * 4));
      expect(ghMock).toHaveBeenCalledTimes(6);

      // Stop forcing attempts and let the cooldown lift. Land on a Date that
      // is past the ORIGINAL deadline (00:10:00) but well short of where a
      // buggy implementation would have pushed the deadline to from the
      // suppressed cycle above (00:02:00 + 600_000 = 00:12:00). Only the
      // correct "deadline never moved" behavior lets this real tick poll.
      hasRecentSessionUserActionMock.mockReturnValue(false);
      vi.setSystemTime(new Date("2026-07-30T00:10:01.000Z"));
      queuePollResponse("SUCCESS");
      await waitForGhCallCount(11);

      handle.stop();
    });

    it("does not force an adaptive tick for a permanently disabled session", async () => {
      // Overridden entirely: bypasses legacyGhAdapter/ghMock, so only
      // waitForTransportCallCount (not waitForGhCallCount) can observe progress.
      ghTransportMock.mockResolvedValue(notFoundEnvelope(42, { withPath: true }));

      const handle = await githubSourceModule.start({
        sourceId: "pr-watch",
        projectId: "api",
        dataDir: "/tmp/spur-data",
        config: {
          type: "github",
          intervalMs: REAL_INTERVAL_MS,
          runOnStart: false,
          emitExisting: false,
          adaptivePoll: { slowIntervalMs: 600_000, activeGraceMs: 600_000 },
        },
        emit: vi.fn(),
        signal: new AbortController().signal,
        logger: { info: vi.fn(), warn: vi.fn() },
        resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
      });

      // start()'s own ungated poll (runOnStart: false) seeds the permanent map.
      await waitForTransportCallCount(1);
      const seeded = listSessionsMock.mock.calls.length;

      // Recent session activity would otherwise force every real tick (the last
      // `hasRecentSessionUserAction` branch in shouldPollThisTick) regardless of
      // whether this session has already been attempted. With the
      // shouldPollThisTick gate in place, the permanently-disabled session hits its
      // own `continue` before that branch is ever reached, so each real tick makes
      // only the ONE listPollableSessions call inside shouldPollThisTick itself and
      // never invokes pollCycle. Without the gate, the activity check would force
      // pollCycle every tick, adding a SECOND listPollableSessions call from inside
      // pollSignals (github.ts:381) — listSessions is the only observable here: an
      // ungated tick still builds an empty batch and issues zero gh calls either way.
      hasRecentSessionUserActionMock.mockReturnValue(true);
      await new Promise((resolve) => setTimeout(resolve, REAL_INTERVAL_MS * 8));

      expect(listSessionsMock.mock.calls.length - seeded).toBeLessThanOrEqual(12);
      expect(ghTransportMock).toHaveBeenCalledTimes(1);

      handle.stop();
    });
  });

  describe("poll cycle failure", () => {
    const REAL_INTERVAL_MS = 20;
    const SLOW_INTERVAL_MS = 60_000;

    // Start-up scans listSessions once synchronously (pruneIgnoredFeedback); the
    // permanentPrNotFound scan is skipped because the disabled registry is empty.
    // `healthyCalls` counts the scans that return [] before the throws begin.
    function scripted(healthyCalls: number, failures: number): () => number {
      let calls = 0;
      listSessionsMock.mockImplementation(() => {
        calls += 1;
        if (calls > healthyCalls && calls <= healthyCalls + failures) {
          throw new Error("EACCES: permission denied, scandir");
        }
        return [];
      });
      return () => calls;
    }

    async function waitForCalls(calls: () => number, target: number): Promise<void> {
      for (let waited = 0; calls() < target; waited += 10) {
        if (waited >= 4000) throw new Error(`timed out at ${calls()} of ${target} calls`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }

    async function startSource(
      config: Record<string, unknown>,
      deferInitialSync?: boolean,
    ): ReturnType<typeof githubSourceModule.start> {
      return githubSourceModule.start({
        sourceId: "pr-watch",
        projectId: "api",
        dataDir: "/tmp/spur-data",
        config: {
          type: "github",
          intervalMs: SLOW_INTERVAL_MS,
          runOnStart: false,
          emitExisting: false,
          ...config,
        },
        emit: vi.fn(),
        signal: new AbortController().signal,
        logger,
        resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
        ...(deferInitialSync === undefined ? {} : { deferInitialSync }),
      });
    }

    const logger = { info: vi.fn(), warn: vi.fn() };
    const unhandled = vi.fn();
    const uncaught = vi.fn();

    function cycleWarns(): number {
      return logger.warn.mock.calls.filter(([line]) => String(line).includes("poll cycle failed"))
        .length;
    }

    function cycleEvents(): number {
      return logSpurEventMock.mock.calls.filter(
        ([, entry]) => entry.event === "source.poll_cycle.error",
      ).length;
    }

    beforeEach(() => {
      logger.warn.mockClear();
      unhandled.mockClear();
      uncaught.mockClear();
      readReviewSourceSnapshotsMock.mockReturnValue(new Map());
      readGitHubPollDisabledMock.mockReturnValue(new Map());
      process.on("unhandledRejection", unhandled);
      process.on("uncaughtException", uncaught);
    });

    afterEach(() => {
      listSessionsMock.mockReset();
      process.removeListener("unhandledRejection", unhandled);
      process.removeListener("uncaughtException", uncaught);
    });

    it("logs once per failed interval tick and polls again after recovery", async () => {
      // 1: startup scan, 2: awaited initial cycle, 3-4: failing ticks, 5+: recovered.
      const calls = scripted(2, 2);
      const handle = await startSource({ intervalMs: REAL_INTERVAL_MS });
      await waitForCalls(calls, 5);
      handle.stop();
      await new Promise((resolve) => setTimeout(resolve, 5));

      expect(cycleWarns()).toBe(2);
      expect(cycleEvents()).toBe(2);
      expect(logSpurEventMock).toHaveBeenCalledWith(
        "/tmp/spur-data",
        expect.objectContaining({
          event: "source.poll_cycle.error",
          level: "error",
          projectId: "api",
          sourceId: "pr-watch",
        }),
      );
      expect(unhandled).not.toHaveBeenCalled();
      expect(uncaught).not.toHaveBeenCalled();
    });

    it("logs one failed cycle once while later ticks overlap it in flight", async () => {
      // 1: startup scan, 2: awaited initial cycle (empty), then one session whose
      // gh call is held open across several ticks before the cycle throws.
      let scans = 0;
      listSessionsMock.mockImplementation(() => {
        scans += 1;
        return scans <= 2 ? [] : [makeSession()];
      });
      let armed = false;
      let transportCalls = 0;
      ghTransportMock.mockImplementation(async () => {
        transportCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, REAL_INTERVAL_MS * 8));
        armed = true;
        return "[]";
      });
      readGitHubPollDisabledMock.mockImplementation(() => {
        // Only the cycle's own prune read fails; refreshPollDisabled reads (tick gate,
        // pollSignals entry) swallow errors and must not consume the one-shot fault.
        const fromRefresh = new Error().stack?.includes("refreshPollDisabled") ?? false;
        if (armed && !fromRefresh) {
          armed = false;
          throw new Error("EACCES: permission denied, read poll-disabled registry");
        }
        return new Map();
      });
      const handle = await startSource({ intervalMs: REAL_INTERVAL_MS });
      for (let waited = 0; cycleWarns() < 1; waited += 10) {
        if (waited >= 4000) throw new Error("timed out waiting for the failed cycle");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      // Ticks fired while the cycle was in flight (transport held ~8 intervals).
      expect(transportCalls).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, 5));
      handle.stop();

      expect(cycleWarns()).toBe(1);
      expect(cycleEvents()).toBe(1);
      expect(unhandled).not.toHaveBeenCalled();
      expect(uncaught).not.toHaveBeenCalled();
    });

    it("logs once when the adaptive gate throws on a tick", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-07-30T00:00:00.000Z"));
      // 1: startup scan, 2: awaited initial cycle, 3: shouldPollThisTick throws.
      const calls = scripted(2, 1);
      const handle = await startSource({
        intervalMs: REAL_INTERVAL_MS,
        adaptivePoll: { slowIntervalMs: 600_000, activeGraceMs: 600_000 },
      });
      await waitForCalls(calls, 4);
      handle.stop();
      await new Promise((resolve) => setTimeout(resolve, 5));

      expect(cycleWarns()).toBe(1);
      expect(cycleEvents()).toBe(1);
      expect(ghMock).not.toHaveBeenCalled();
      expect(unhandled).not.toHaveBeenCalled();
      expect(uncaught).not.toHaveBeenCalled();
    });

    it("logs once when a deferred initial cycle fails and start still resolves", async () => {
      scripted(1, 1);
      const handle = await startSource({}, true);
      await flushPollCycle();
      await flushPollCycle();
      handle.stop();

      expect(cycleWarns()).toBe(1);
      expect(cycleEvents()).toBe(1);
      expect(unhandled).not.toHaveBeenCalled();
      expect(uncaught).not.toHaveBeenCalled();
    });

    it("logs once when a runOnStart cycle fails", async () => {
      scripted(1, 1);
      const handle = await startSource({ runOnStart: true });
      expect(cycleWarns()).toBe(0);
      handle.runOnStart?.();
      await flushPollCycle();
      await flushPollCycle();
      handle.stop();

      expect(cycleWarns()).toBe(1);
      expect(cycleEvents()).toBe(1);
      expect(unhandled).not.toHaveBeenCalled();
      expect(uncaught).not.toHaveBeenCalled();
    });

    it("still rejects start when the awaited initial cycle fails", async () => {
      scripted(1, 1);
      await expect(startSource({}, false)).rejects.toThrow(/EACCES/);
      expect(cycleWarns()).toBe(0);
      expect(cycleEvents()).toBe(0);
    });
  });

  describe("permanent PR not found", () => {
    // SHARED FIXTURE: one in-memory fake store backing all four poll-disabled
    // metadata mocks, keyed `${projectId}/${sourceId}`, so a mutation made through
    // record*/clear* (what the source actually calls) is visible to a later
    // readGitHubPollDisabled call — including one made by a freshly started handle
    // on the same dataDir (A2, A3's fast-suite sibling).
    interface PollDisabledEntry {
      prNumber: number;
      disabledAtMs: number;
      lastCheckedAtMs: number;
    }
    let pollDisabledStore: Map<string, Map<string, PollDisabledEntry>>;

    beforeEach(() => {
      pollDisabledStore = new Map();
      readGitHubPollDisabledMock.mockImplementation(
        (_dataDir: string, projectId: string, sourceId: string) =>
          new Map(pollDisabledStore.get(`${projectId}/${sourceId}`) ?? []),
      );
      writeGitHubPollDisabledMock.mockImplementation(
        (
          _dataDir: string,
          projectId: string,
          sourceId: string,
          entries: Map<string, PollDisabledEntry>,
        ) => {
          const key = `${projectId}/${sourceId}`;
          if (entries.size === 0) {
            pollDisabledStore.delete(key);
          } else {
            pollDisabledStore.set(key, new Map(entries));
          }
        },
      );
      recordGitHubPollDisabledSessionMock.mockImplementation(
        (
          _dataDir: string,
          projectId: string,
          sourceId: string,
          sessionId: string,
          prNumber: number,
          nowMs: number,
        ) => {
          const key = `${projectId}/${sourceId}`;
          const map = pollDisabledStore.get(key) ?? new Map<string, PollDisabledEntry>();
          const existing = map.get(sessionId);
          if (existing?.prNumber === prNumber) return;
          map.set(sessionId, { prNumber, disabledAtMs: nowMs, lastCheckedAtMs: nowMs });
          pollDisabledStore.set(key, map);
        },
      );
      clearGitHubPollDisabledSessionMock.mockImplementation(
        (_dataDir: string, projectId: string, sourceId: string, sessionId: string) => {
          const key = `${projectId}/${sourceId}`;
          const map = pollDisabledStore.get(key);
          if (!map || !map.has(sessionId)) return null;
          const prNumber = map.get(sessionId)?.prNumber ?? null;
          map.delete(sessionId);
          if (map.size === 0) pollDisabledStore.delete(key);
          return prNumber;
        },
      );
      markGitHubPollDisabledCheckedMock.mockImplementation(
        (
          _dataDir: string,
          projectId: string,
          sourceId: string,
          sessionId: string,
          nowMs: number,
        ) => {
          const key = `${projectId}/${sourceId}`;
          const map = pollDisabledStore.get(key);
          const existing = map?.get(sessionId);
          if (!map || !existing) return false;
          map.set(sessionId, { ...existing, lastCheckedAtMs: nowMs });
          return true;
        },
      );
    });

    function disabledEvents(): { event: string }[] {
      return logSpurEventMock.mock.calls
        .map(([, entry]) => entry as { event?: string })
        .filter((entry): entry is { event: string } => entry.event === "source.poll.disabled");
    }

    function errorEvents(): { event: string; sessionId?: string }[] {
      return logSpurEventMock.mock.calls
        .map(([, entry]) => entry as { event?: string; sessionId?: string })
        .filter(
          (entry): entry is { event: string; sessionId?: string } =>
            entry.event === "source.poll.error",
        );
    }

    function enabledEvents(): { event: string; level?: string; details?: unknown }[] {
      return logSpurEventMock.mock.calls
        .map(([, entry]) => entry as { event?: string; level?: string; details?: unknown })
        .filter(
          (entry): entry is { event: string; level?: string; details?: unknown } =>
            entry.event === "source.poll.enabled",
        );
    }

    describe("bounded auto-recheck", () => {
      const RECHECK_MS = 86_400_000;

      async function startDisabledHandle(): Promise<
        Awaited<ReturnType<typeof githubSourceModule.start>>
      > {
        readReviewSourceSnapshotsMock.mockReturnValue(new Map());
        listSessionsMock.mockReturnValue([makeSession()]);
        ghTransportMock.mockResolvedValueOnce(notFoundEnvelope(42, { withPath: true }));
        const handle = await githubSourceModule.start({
          sourceId: "pr-watch",
          projectId: "api",
          dataDir: "/tmp/spur-data",
          config: { type: "github", intervalMs: 3_600_000, runOnStart: true, emitExisting: false },
          emit: vi.fn(),
          signal: new AbortController().signal,
          logger: { info: vi.fn(), warn: vi.fn() },
          resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
        });
        handle.runOnStart?.();
        await flushPollCycle();
        expect(disabledEvents()).toHaveLength(1);
        expect(ghTransportMock).toHaveBeenCalledTimes(1);
        return handle;
      }

      // A1
      it("makes no gh call for a disabled session before the recheck window elapses", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        const handle = await startDisabledHandle();

        vi.setSystemTime(new Date(Date.now() + RECHECK_MS - 1));
        readReviewSourceSnapshotsMock.mockReturnValue(new Map());
        handle.runOnStart?.();
        await flushPollCycle();

        expect(ghTransportMock).toHaveBeenCalledTimes(1);
        expect(disabledEvents()).toHaveLength(1);

        handle.stop();
      });

      // A2
      it("probes once per window and emits no second source.poll.disabled", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        const handle = await startDisabledHandle();

        vi.setSystemTime(new Date(Date.now() + RECHECK_MS + 1));
        readReviewSourceSnapshotsMock.mockReturnValue(new Map());
        ghTransportMock.mockResolvedValue(notFoundEnvelope(42, { withPath: true }));

        handle.runOnStart?.();
        await flushPollCycle();
        handle.runOnStart?.();
        await flushPollCycle();
        handle.runOnStart?.();
        await flushPollCycle();

        expect(ghTransportMock).toHaveBeenCalledTimes(2);
        expect(disabledEvents()).toHaveLength(1);
        expect(enabledEvents()).toHaveLength(0);

        handle.stop();
      });

      // A2b
      it("reports a transient probe failure and does not retry until the next window", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        const handle = await startDisabledHandle();

        vi.setSystemTime(new Date(Date.now() + RECHECK_MS + 1));
        readReviewSourceSnapshotsMock.mockReturnValue(new Map());
        ghTransportMock.mockRejectedValue(new Error("gh offline"));

        handle.runOnStart?.();
        await flushPollCycle();
        handle.runOnStart?.();
        await flushPollCycle();

        expect(ghTransportMock).toHaveBeenCalledTimes(2);
        expect(errorEvents().filter((entry) => entry.sessionId === "api-a1b2")).toHaveLength(1);
        expect(disabledEvents()).toHaveLength(1);
        expect(enabledEvents()).toHaveLength(0);

        handle.stop();
      });

      // A3
      it("re-enables and emits once when a probe resolves the PR", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        const handle = await startDisabledHandle();

        vi.setSystemTime(new Date(Date.now() + RECHECK_MS + 1));
        readReviewSourceSnapshotsMock.mockReturnValue(new Map());
        mockLifecyclePoll(prView());

        handle.runOnStart?.();
        await flushPollCycle();

        expect(enabledEvents()).toHaveLength(1);
        expect(enabledEvents()[0]).toEqual(
          expect.objectContaining({ event: "source.poll.enabled", level: "warn" }),
        );
        expect(pollDisabledStore.has("api/pr-watch")).toBe(false);

        handle.runOnStart?.();
        await flushPollCycle();
        expect(disabledEvents()).toHaveLength(1);
        expect(enabledEvents()).toHaveLength(1);

        handle.stop();
      });

      // A4
      it("keeps the disable when the probe returns no PR", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        const handle = await startDisabledHandle();

        vi.setSystemTime(new Date(Date.now() + RECHECK_MS + 1));
        readReviewSourceSnapshotsMock.mockReturnValue(new Map());
        ghTransportMock.mockResolvedValue(
          JSON.stringify({
            data: {
              rateLimit: { cost: 1, remaining: 4_800, resetAt: "2026-06-19T11:00:00.000Z" },
              r: { a0: null },
            },
          }),
        );

        handle.runOnStart?.();
        await flushPollCycle();

        expect(enabledEvents()).toHaveLength(0);
        expect(pollDisabledStore.get("api/pr-watch")?.get("api-a1b2")?.prNumber).toBe(42);

        handle.stop();
      });

      // A5
      it("does not consume the recheck window when the batch skips the session", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        const handle = await startDisabledHandle();
        handle.stop();

        vi.setSystemTime(new Date(Date.now() + RECHECK_MS + 1));
        readReviewSourceSnapshotsMock.mockReturnValue(new Map());
        // maxReviewBatchTargets: 0 forces every target to skip for capacity — the
        // recheck-due session never reaches collectGitHubSignalsBatch's per-session
        // loop, so its window must not be stamped.
        const forcedSkipHandle = await githubSourceModule.start({
          sourceId: "pr-watch",
          projectId: "api",
          dataDir: "/tmp/spur-data",
          config: {
            type: "github",
            intervalMs: 3_600_000,
            runOnStart: true,
            emitExisting: false,
            maxReviewBatchTargets: 0,
          },
          emit: vi.fn(),
          signal: new AbortController().signal,
          logger: { info: vi.fn(), warn: vi.fn() },
          resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
        });
        forcedSkipHandle.runOnStart?.();
        await flushPollCycle();
        expect(ghTransportMock).toHaveBeenCalledTimes(1);
        expect(markGitHubPollDisabledCheckedMock).not.toHaveBeenCalled();
        forcedSkipHandle.stop();

        // Unblocked on a fresh handle (same dataDir/registry): the probe happens.
        ghTransportMock.mockResolvedValue(notFoundEnvelope(42, { withPath: true }));
        const unblockedHandle = await githubSourceModule.start({
          sourceId: "pr-watch",
          projectId: "api",
          dataDir: "/tmp/spur-data",
          config: { type: "github", intervalMs: 3_600_000, runOnStart: true, emitExisting: false },
          emit: vi.fn(),
          signal: new AbortController().signal,
          logger: { info: vi.fn(), warn: vi.fn() },
          resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
        });
        unblockedHandle.runOnStart?.();
        await flushPollCycle();
        expect(ghTransportMock).toHaveBeenCalledTimes(2);

        unblockedHandle.stop();
      });

      // A6
      it("probes once per window when the checked-stamp write keeps failing", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        const handle = await startDisabledHandle();

        vi.setSystemTime(new Date(Date.now() + RECHECK_MS + 1));
        readReviewSourceSnapshotsMock.mockReturnValue(new Map());
        ghTransportMock.mockResolvedValue(notFoundEnvelope(42, { withPath: true }));
        markGitHubPollDisabledCheckedMock.mockImplementation(() => {
          throw new Error("disk full");
        });

        handle.runOnStart?.();
        await flushPollCycle();
        handle.runOnStart?.();
        await flushPollCycle();
        handle.runOnStart?.();
        await flushPollCycle();

        expect(ghTransportMock).toHaveBeenCalledTimes(2);
        expect(disabledEvents()).toHaveLength(1);

        handle.stop();
      });

      // A7 (source-half)
      it("keeps gating when the checked-stamp finds no disk entry", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        const handle = await startDisabledHandle();

        vi.setSystemTime(new Date(Date.now() + RECHECK_MS + 1));
        readReviewSourceSnapshotsMock.mockReturnValue(new Map());
        ghTransportMock.mockResolvedValue(notFoundEnvelope(42, { withPath: true }));
        markGitHubPollDisabledCheckedMock.mockReturnValue(false);

        handle.runOnStart?.();
        await flushPollCycle();
        handle.runOnStart?.();
        await flushPollCycle();

        expect(ghTransportMock).toHaveBeenCalledTimes(2);
        expect(disabledEvents()).toHaveLength(1);

        handle.stop();
      });

      // shouldPollThisTick's re-arm branch (github.ts, inside the session loop, right
      // after the gate `continue`) is reachable ONLY through the real setInterval tick
      // — runOnStart()/flushPollCycle drives pollCycle directly and never calls
      // shouldPollThisTick at all, so every other test in this describe is structurally
      // incapable of exercising it. Mirrors the "adaptive poll" describe's real-timer
      // harness: node:timers' setInterval is not intercepted by vi's fake timers, so
      // intervalMs here is a small REAL duration while Date stays faked and frozen
      // except for explicit vi.setSystemTime jumps.
      it("re-arms the tick for a due disabled session before the slow deadline, under adaptivePoll", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        readReviewSourceSnapshotsMock.mockReturnValue(new Map());
        listSessionsMock.mockReturnValue([makeSession()]);
        ghTransportMock.mockResolvedValueOnce(notFoundEnvelope(42, { withPath: true }));

        const REAL_INTERVAL_MS = 20;
        const handle = await githubSourceModule.start({
          sourceId: "pr-watch",
          projectId: "api",
          dataDir: "/tmp/spur-data",
          config: {
            type: "github",
            intervalMs: REAL_INTERVAL_MS,
            runOnStart: false,
            emitExisting: false,
            // Large relative to the recheck window below: the slow deadline alone
            // must NOT be what re-arms the tick here.
            adaptivePoll: { slowIntervalMs: 600_000, activeGraceMs: 600_000 },
            pollDisabledRecheckMs: 100,
          },
          emit: vi.fn(),
          signal: new AbortController().signal,
          logger: { info: vi.fn(), warn: vi.fn() },
          resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
        });

        // Seeded by the ungated startup poll in start() (runOnStart:false): one
        // attempt, disabled.
        expect(ghTransportMock).toHaveBeenCalledTimes(1);
        expect(disabledEvents()).toHaveLength(1);

        // Past the (short) recheck window, nowhere near the 600_000ms slow deadline.
        vi.setSystemTime(new Date(Date.now() + 101));
        ghTransportMock.mockResolvedValue(notFoundEnvelope(42, { withPath: true }));

        try {
          const stepMs = 10;
          const timeoutMs = 4000;
          let waited = 0;
          while (ghTransportMock.mock.calls.length < 2) {
            if (waited >= timeoutMs) {
              throw new Error(
                `timed out waiting for a real gated tick to re-arm and probe; saw ${ghTransportMock.mock.calls.length} calls`,
              );
            }
            await new Promise((resolve) => setTimeout(resolve, stepMs));
            waited += stepMs;
          }

          expect(ghTransportMock).toHaveBeenCalledTimes(2);
        } finally {
          // A thrown timeout above must still stop the real setInterval, or it
          // keeps firing for the rest of the file and can cascade into unrelated
          // tests' assertions.
          handle.stop();
        }
      });
    });

    it("stops polling a session whose bound PR does not exist after one source.poll.disabled", async () => {
      readReviewSourceSnapshotsMock.mockReturnValue(new Map());
      listSessionsMock.mockReturnValue([makeSession()]);
      ghTransportMock.mockResolvedValue(notFoundEnvelope(42, { withPath: true }));

      const handle = await githubSourceModule.start({
        sourceId: "pr-watch",
        projectId: "api",
        dataDir: "/tmp/spur-data",
        config: { type: "github", intervalMs: 3_600_000, runOnStart: true, emitExisting: false },
        emit: vi.fn(),
        signal: new AbortController().signal,
        logger: { info: vi.fn(), warn: vi.fn() },
        resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
      });

      handle.runOnStart?.();
      await flushPollCycle();
      handle.runOnStart?.();
      await flushPollCycle();
      handle.runOnStart?.();
      await flushPollCycle();

      expect(disabledEvents()).toHaveLength(1);
      expect(disabledEvents()[0]).toEqual(
        expect.objectContaining({
          event: "source.poll.disabled",
          level: "warn",
          projectId: "api",
          sourceId: "pr-watch",
          sessionId: "api-a1b2",
          details: { prNumber: 42 },
        }),
      );
      expect(errorEvents()).toHaveLength(0);
      expect(ghTransportMock).toHaveBeenCalledTimes(1);
      expect(recordGitHubPollDisabledSessionMock).toHaveBeenCalledWith(
        "/tmp/spur-data",
        "api",
        "pr-watch",
        "api-a1b2",
        42,
        expect.any(Number),
      );

      handle.stop();
    });

    it("keeps polling a co-batched session when the joined GraphQL error names another PR", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      readReviewSourceSnapshotsMock.mockReturnValue(new Map());
      const otherSession = makeSession({
        id: "api-c3d4",
        workspaceId: "api-c3d4",
        pr: { number: 43, repo: "acme/api", url: "https://github.com/acme/api/pull/43" },
      });
      listSessionsMock.mockReturnValue([makeSession(), otherSession]);
      // No `path`: forces the joined-message fallback onto every alias in the batch.
      ghTransportMock.mockResolvedValueOnce(
        JSON.stringify({
          data: {
            rateLimit: { cost: 1, remaining: 4_800, resetAt: "2026-06-19T11:00:00.000Z" },
            r: { a0: null, a1: null },
          },
          errors: [
            {
              type: "NOT_FOUND",
              message: "Could not resolve to a PullRequest with the number of 43.",
            },
          ],
        }),
      );

      const handle = await githubSourceModule.start({
        sourceId: "pr-watch",
        projectId: "api",
        dataDir: "/tmp/spur-data",
        config: { type: "github", intervalMs: 3_600_000, runOnStart: true, emitExisting: false },
        emit: vi.fn(),
        signal: new AbortController().signal,
        logger: { info: vi.fn(), warn: vi.fn() },
        resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
      });

      handle.runOnStart?.();
      await flushPollCycle();

      expect(disabledEvents()).toHaveLength(1);
      expect(disabledEvents()[0]).toEqual(
        expect.objectContaining({ sessionId: "api-c3d4", details: { prNumber: 43 } }),
      );
      expect(errorEvents().some((entry) => entry.sessionId === "api-a1b2")).toBe(true);
      expect(ghTransportMock).toHaveBeenCalledTimes(1);

      // Without advancing past api-a1b2's own transient backoff (armed by the same
      // poisoned cycle), the next cycle would find it gated too and issue zero gh
      // calls — the assertion below would be wrong, not the code.
      vi.setSystemTime(new Date(Date.now() + 120_001));
      readReviewSourceSnapshotsMock.mockReturnValue(new Map());
      // The "Once" not-found mock above is consumed, so this reverts to the base
      // legacyGhAdapter implementation set in the outer beforeEach.
      mockLifecyclePoll(prView());
      listSessionsMock.mockReturnValue([makeSession()]);
      handle.runOnStart?.();
      await flushPollCycle();

      expect(ghTransportMock).toHaveBeenCalledTimes(2);
      expect(writeReviewSourceSnapshotMock).toHaveBeenCalledWith(
        "/tmp/spur-data",
        "github",
        "api",
        "pr-watch",
        "api-a1b2",
        expect.anything(),
      );

      handle.stop();
    });

    it("does not disable a session when the joined error names two PR numbers", async () => {
      readReviewSourceSnapshotsMock.mockReturnValue(new Map());
      listSessionsMock.mockReturnValue([makeSession()]);
      ghTransportMock.mockResolvedValue(
        JSON.stringify({
          data: {
            rateLimit: { cost: 1, remaining: 4_800, resetAt: "2026-06-19T11:00:00.000Z" },
            r: { a0: null },
          },
          errors: [
            {
              type: "NOT_FOUND",
              message: "Could not resolve to a PullRequest with the number of 42.",
            },
            {
              type: "NOT_FOUND",
              message: "Could not resolve to a PullRequest with the number of 43.",
            },
          ],
        }),
      );

      const handle = await githubSourceModule.start({
        sourceId: "pr-watch",
        projectId: "api",
        dataDir: "/tmp/spur-data",
        config: { type: "github", intervalMs: 3_600_000, runOnStart: false, emitExisting: false },
        emit: vi.fn(),
        signal: new AbortController().signal,
        logger: { info: vi.fn(), warn: vi.fn() },
        resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
      });

      expect(disabledEvents()).toHaveLength(0);
      expect(errorEvents().filter((entry) => entry.sessionId === "api-a1b2")).toHaveLength(1);
      expect(recordGitHubPollDisabledSessionMock).not.toHaveBeenCalled();

      handle.stop();
    });

    it("backs off a transient poll failure instead of retrying every cycle", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      readReviewSourceSnapshotsMock.mockReturnValue(new Map());
      listSessionsMock.mockReturnValue([makeSession()]);
      ghTransportMock.mockRejectedValue(new Error("gh offline"));

      const handle = await githubSourceModule.start({
        sourceId: "pr-watch",
        projectId: "api",
        dataDir: "/tmp/spur-data",
        config: { type: "github", intervalMs: 3_600_000, runOnStart: true, emitExisting: false },
        emit: vi.fn(),
        signal: new AbortController().signal,
        logger: { info: vi.fn(), warn: vi.fn() },
        resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
      });

      handle.runOnStart?.();
      await flushPollCycle();
      expect(ghTransportMock).toHaveBeenCalledTimes(1);
      expect(errorEvents()).toHaveLength(1);

      // Two more cycles with Date frozen: still gated, no new attempt.
      handle.runOnStart?.();
      await flushPollCycle();
      handle.runOnStart?.();
      await flushPollCycle();
      expect(ghTransportMock).toHaveBeenCalledTimes(1);
      expect(errorEvents()).toHaveLength(1);

      // Past the 120_000ms base delay: retries, doubling failures to 2.
      vi.setSystemTime(new Date(Date.now() + 120_001));
      handle.runOnStart?.();
      await flushPollCycle();
      expect(ghTransportMock).toHaveBeenCalledTimes(2);
      expect(errorEvents()).toHaveLength(2);

      // Frozen again: still gated.
      handle.runOnStart?.();
      await flushPollCycle();
      expect(ghTransportMock).toHaveBeenCalledTimes(2);

      // Only 120_000ms past the SECOND failure (window doubled to 240_000): still gated.
      vi.setSystemTime(new Date(Date.now() + 120_001));
      handle.runOnStart?.();
      await flushPollCycle();
      expect(ghTransportMock).toHaveBeenCalledTimes(2);

      // Past the full 240_000ms doubled window from the second failure: retries again.
      vi.setSystemTime(new Date(Date.now() + 240_001));
      handle.runOnStart?.();
      await flushPollCycle();
      expect(ghTransportMock).toHaveBeenCalledTimes(3);
      expect(errorEvents()).toHaveLength(3);
      expect(recordGitHubPollDisabledSessionMock).not.toHaveBeenCalled();

      handle.stop();
    });

    it("clears the transient backoff after a clean poll so the next failure restarts at the base delay", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      readReviewSourceSnapshotsMock.mockReturnValue(new Map());
      listSessionsMock.mockReturnValue([makeSession()]);
      ghTransportMock.mockRejectedValueOnce(new Error("gh offline"));

      const handle = await githubSourceModule.start({
        sourceId: "pr-watch",
        projectId: "api",
        dataDir: "/tmp/spur-data",
        config: { type: "github", intervalMs: 3_600_000, runOnStart: true, emitExisting: false },
        emit: vi.fn(),
        signal: new AbortController().signal,
        logger: { info: vi.fn(), warn: vi.fn() },
        resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
      });

      handle.runOnStart?.();
      await flushPollCycle();
      expect(ghTransportMock).toHaveBeenCalledTimes(1);

      // Frozen Date: the failure just recorded still gates the very next cycle.
      handle.runOnStart?.();
      await flushPollCycle();
      expect(ghTransportMock).toHaveBeenCalledTimes(1);

      // Past the base delay: a healthy poll clears the backoff entirely. The
      // preceding "Once" rejection is consumed, so this reverts to legacyGhAdapter.
      vi.setSystemTime(new Date(Date.now() + 120_001));
      mockLifecyclePoll(prView());
      handle.runOnStart?.();
      await flushPollCycle();
      expect(ghTransportMock).toHaveBeenCalledTimes(2);

      // The next failure restarts at the base delay, not the doubled one: a mere
      // 120_001ms advance (not 240_001) is enough for the following retry to fire.
      ghTransportMock.mockRejectedValueOnce(new Error("gh offline again"));
      handle.runOnStart?.();
      await flushPollCycle();
      expect(ghTransportMock).toHaveBeenCalledTimes(3);

      vi.setSystemTime(new Date(Date.now() + 120_001));
      ghTransportMock.mockRejectedValueOnce(new Error("still offline"));
      handle.runOnStart?.();
      await flushPollCycle();
      expect(ghTransportMock).toHaveBeenCalledTimes(4);

      expect(disabledEvents()).toHaveLength(0);

      handle.stop();
    });

    it("re-polls a session after it rebinds to a different PR number", async () => {
      readReviewSourceSnapshotsMock.mockReturnValue(new Map());
      listSessionsMock.mockReturnValue([makeSession()]);
      ghTransportMock.mockResolvedValueOnce(notFoundEnvelope(42, { withPath: true }));

      const handle = await githubSourceModule.start({
        sourceId: "pr-watch",
        projectId: "api",
        dataDir: "/tmp/spur-data",
        config: { type: "github", intervalMs: 3_600_000, runOnStart: true, emitExisting: false },
        emit: vi.fn(),
        signal: new AbortController().signal,
        logger: { info: vi.fn(), warn: vi.fn() },
        resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
      });

      handle.runOnStart?.();
      await flushPollCycle();
      expect(ghTransportMock).toHaveBeenCalledTimes(1);
      expect(disabledEvents()).toHaveLength(1);

      listSessionsMock.mockReturnValue([
        makeSession({
          pr: { number: 43, repo: "acme/api", url: "https://github.com/acme/api/pull/43" },
        }),
      ]);
      // The "Once" not-found mock above is consumed, so this reverts to legacyGhAdapter.
      mockLifecyclePoll(prView({ number: 43, url: "https://github.com/acme/api/pull/43" }));
      handle.runOnStart?.();
      await flushPollCycle();

      expect(ghTransportMock).toHaveBeenCalledTimes(2);
      expect(disabledEvents()).toHaveLength(1);
      expect(clearGitHubPollDisabledSessionMock).toHaveBeenCalledWith(
        "/tmp/spur-data",
        "api",
        "pr-watch",
        "api-a1b2",
      );

      handle.stop();
    });

    it("re-polls a session after rebinding back to a previously disabled PR number", async () => {
      readReviewSourceSnapshotsMock.mockReturnValue(new Map());
      listSessionsMock.mockReturnValue([makeSession()]);
      ghTransportMock.mockResolvedValueOnce(notFoundEnvelope(42, { withPath: true }));

      const handle = await githubSourceModule.start({
        sourceId: "pr-watch",
        projectId: "api",
        dataDir: "/tmp/spur-data",
        config: { type: "github", intervalMs: 3_600_000, runOnStart: true, emitExisting: false },
        emit: vi.fn(),
        signal: new AbortController().signal,
        logger: { info: vi.fn(), warn: vi.fn() },
        resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
      });

      handle.runOnStart?.();
      await flushPollCycle();
      expect(disabledEvents()).toHaveLength(1);

      listSessionsMock.mockReturnValue([
        makeSession({
          pr: { number: 43, repo: "acme/api", url: "https://github.com/acme/api/pull/43" },
        }),
      ]);
      mockLifecyclePoll(prView({ number: 43, url: "https://github.com/acme/api/pull/43" }));
      handle.runOnStart?.();
      await flushPollCycle();
      expect(ghTransportMock).toHaveBeenCalledTimes(2);

      listSessionsMock.mockReturnValue([makeSession()]);
      mockLifecyclePoll(prView());
      handle.runOnStart?.();
      await flushPollCycle();

      expect(ghTransportMock).toHaveBeenCalledTimes(3);
      expect(disabledEvents()).toHaveLength(1);
      expect(clearGitHubPollDisabledSessionMock).toHaveBeenCalledWith(
        "/tmp/spur-data",
        "api",
        "pr-watch",
        "api-a1b2",
      );

      handle.stop();
    });

    it("never disables an unbound session on a not-found error", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      readReviewSourceSnapshotsMock.mockReturnValue(new Map());
      listSessionsMock.mockReturnValue([makeUnboundSession()]);
      ghTransportMock.mockResolvedValue(
        JSON.stringify({
          data: {
            rateLimit: { cost: 1, remaining: 4_800, resetAt: "2026-06-19T11:00:00.000Z" },
            r: { a0: { nodes: [] } },
          },
          errors: [
            {
              type: "NOT_FOUND",
              message: "Could not resolve to a PullRequest with the number of 42.",
            },
          ],
        }),
      );

      const handle = await githubSourceModule.start({
        sourceId: "pr-watch",
        projectId: "api",
        dataDir: "/tmp/spur-data",
        config: { type: "github", intervalMs: 3_600_000, runOnStart: true, emitExisting: false },
        emit: vi.fn(),
        signal: new AbortController().signal,
        logger: { info: vi.fn(), warn: vi.fn() },
        resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
      });

      handle.runOnStart?.();
      await flushPollCycle();
      expect(disabledEvents()).toHaveLength(0);
      expect(errorEvents()).toHaveLength(1);
      expect(ghTransportMock).toHaveBeenCalledTimes(1);

      vi.setSystemTime(new Date(Date.now() + 120_001));
      handle.runOnStart?.();
      await flushPollCycle();
      expect(ghTransportMock).toHaveBeenCalledTimes(2);

      handle.stop();
    });

    it("drops permanent and backoff state when the session disappears", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      readReviewSourceSnapshotsMock.mockReturnValue(new Map());
      listSessionsMock.mockReturnValue([makeSession()]);
      ghTransportMock.mockResolvedValueOnce(notFoundEnvelope(42, { withPath: true }));

      const handle = await githubSourceModule.start({
        sourceId: "pr-watch",
        projectId: "api",
        dataDir: "/tmp/spur-data",
        config: { type: "github", intervalMs: 3_600_000, runOnStart: true, emitExisting: false },
        emit: vi.fn(),
        signal: new AbortController().signal,
        logger: { info: vi.fn(), warn: vi.fn() },
        resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
      });

      handle.runOnStart?.();
      await flushPollCycle();
      expect(ghTransportMock).toHaveBeenCalledTimes(1);
      expect(disabledEvents()).toHaveLength(1);

      // Session disappears: the sweep at the end of the cycle drops its permanent
      // entry (github.ts's currentSessionIds sweep).
      listSessionsMock.mockReturnValue([]);
      handle.runOnStart?.();
      await flushPollCycle();

      // Session reappears (same id, still bound to PR 42), healthy this time. Date is
      // left frozen, so nothing here can be explained by a backoff/gate expiry — only
      // the sweep having cleared the permanent entry lets this poll happen at all.
      readReviewSourceSnapshotsMock.mockReturnValue(new Map());
      listSessionsMock.mockReturnValue([makeSession()]);
      // The "Once" not-found mock above is consumed, so this reverts to legacyGhAdapter.
      mockLifecyclePoll(prView());
      handle.runOnStart?.();
      await flushPollCycle();

      expect(ghTransportMock).toHaveBeenCalledTimes(2);
      expect(writeReviewSourceSnapshotMock).toHaveBeenCalledWith(
        "/tmp/spur-data",
        "github",
        "api",
        "pr-watch",
        "api-a1b2",
        expect.anything(),
      );
      expect(disabledEvents()).toHaveLength(1);

      handle.stop();
    });

    it("keeps the disable across a source handle restart on the same dataDir", async () => {
      readReviewSourceSnapshotsMock.mockReturnValue(new Map());
      listSessionsMock.mockReturnValue([makeSession()]);
      ghTransportMock.mockResolvedValue(notFoundEnvelope(42, { withPath: true }));

      const handleA = await githubSourceModule.start({
        sourceId: "pr-watch",
        projectId: "api",
        dataDir: "/tmp/spur-data",
        config: { type: "github", intervalMs: 3_600_000, runOnStart: true, emitExisting: false },
        emit: vi.fn(),
        signal: new AbortController().signal,
        logger: { info: vi.fn(), warn: vi.fn() },
        resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
      });
      handleA.runOnStart?.();
      await flushPollCycle();
      expect(disabledEvents()).toHaveLength(1);
      expect(ghTransportMock).toHaveBeenCalledTimes(1);
      handleA.stop();

      // Simulates reloadAutomation recreating the handle: a brand new closure, same
      // dataDir/projectId/sourceId. Its start-time seed must see handle A's
      // record*-mutated store, not an empty in-process Map.
      readReviewSourceSnapshotsMock.mockReturnValue(new Map());
      const handleB = await githubSourceModule.start({
        sourceId: "pr-watch",
        projectId: "api",
        dataDir: "/tmp/spur-data",
        config: { type: "github", intervalMs: 3_600_000, runOnStart: true, emitExisting: false },
        emit: vi.fn(),
        signal: new AbortController().signal,
        logger: { info: vi.fn(), warn: vi.fn() },
        resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
      });
      handleB.runOnStart?.();
      await flushPollCycle();

      expect(disabledEvents()).toHaveLength(1);
      expect(ghTransportMock).toHaveBeenCalledTimes(1);

      handleB.stop();
    });

    it("polls again after the registry entry is cleared", async () => {
      readReviewSourceSnapshotsMock.mockReturnValue(new Map());
      listSessionsMock.mockReturnValue([makeSession()]);
      ghTransportMock.mockResolvedValue(notFoundEnvelope(42, { withPath: true }));

      const handle = await githubSourceModule.start({
        sourceId: "pr-watch",
        projectId: "api",
        dataDir: "/tmp/spur-data",
        config: { type: "github", intervalMs: 3_600_000, runOnStart: true, emitExisting: false },
        emit: vi.fn(),
        signal: new AbortController().signal,
        logger: { info: vi.fn(), warn: vi.fn() },
        resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
      });
      handle.runOnStart?.();
      await flushPollCycle();
      expect(ghTransportMock).toHaveBeenCalledTimes(1);
      expect(disabledEvents()).toHaveLength(1);

      // What enableSourcePoll does in-process: delete the key directly from the
      // backing store, then the handle's per-tick refresh picks it up.
      pollDisabledStore.get("api/pr-watch")?.delete("api-a1b2");

      handle.runOnStart?.();
      await flushPollCycle();

      expect(ghTransportMock).toHaveBeenCalledTimes(2);
      expect(disabledEvents()).toHaveLength(2);

      handle.stop();
    });

    it("prunes a dead session's entry unconditionally at handle start, before any cycle runs", async () => {
      // I4: the start-time prune bounds the one genuinely unbounded leak path
      // (standing authDisabled, where the per-cycle sweep never runs again for the
      // life of the handle) — it must fire on handle construction, independent of
      // whether a poll cycle ever executes.
      pollDisabledStore.set(
        "api/pr-watch",
        new Map([["api-gone", { prNumber: 42, disabledAtMs: 0, lastCheckedAtMs: 0 }]]),
      );
      listSessionsMock.mockReturnValue([]);

      const handle = await githubSourceModule.start({
        sourceId: "pr-watch",
        projectId: "api",
        dataDir: "/tmp/spur-data",
        config: { type: "github", intervalMs: 3_600_000, runOnStart: true, emitExisting: false },
        emit: vi.fn(),
        signal: new AbortController().signal,
        logger: { info: vi.fn(), warn: vi.fn() },
        resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
      });

      expect(writeGitHubPollDisabledMock).toHaveBeenCalledWith(
        "/tmp/spur-data",
        "api",
        "pr-watch",
        new Map(),
      );
      expect(pollDisabledStore.has("api/pr-watch")).toBe(false);
      expect(ghTransportMock).not.toHaveBeenCalled();

      handle.stop();
    });

    it("prunes the registry only when the session is gone from disk", async () => {
      readReviewSourceSnapshotsMock.mockReturnValue(new Map());
      listSessionsMock.mockReturnValue([makeSession()]);
      ghTransportMock.mockResolvedValueOnce(notFoundEnvelope(42, { withPath: true }));

      const handle = await githubSourceModule.start({
        sourceId: "pr-watch",
        projectId: "api",
        dataDir: "/tmp/spur-data",
        config: { type: "github", intervalMs: 3_600_000, runOnStart: true, emitExisting: false },
        emit: vi.fn(),
        signal: new AbortController().signal,
        logger: { info: vi.fn(), warn: vi.fn() },
        resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
      });

      // 1. Disable the session.
      handle.runOnStart?.();
      await flushPollCycle();
      expect(ghTransportMock).toHaveBeenCalledTimes(1);
      expect(pollDisabledStore.get("api/pr-watch")?.get("api-a1b2")?.prNumber).toBe(42);

      // 2. Same session, made ineligible (stopped). A cycle must NOT prune it.
      listSessionsMock.mockReturnValue([makeSession({ status: "stopped" })]);
      handle.runOnStart?.();
      await flushPollCycle();
      expect(pollDisabledStore.get("api/pr-watch")?.get("api-a1b2")?.prNumber).toBe(42);

      // 3. Session eligible again: still gated, still zero extra gh calls.
      listSessionsMock.mockReturnValue([makeSession()]);
      handle.runOnStart?.();
      await flushPollCycle();
      expect(ghTransportMock).toHaveBeenCalledTimes(1);

      // 4. Session gone from disk entirely: prune fires, empty map removes the key.
      listSessionsMock.mockReturnValue([]);
      handle.runOnStart?.();
      await flushPollCycle();
      expect(pollDisabledStore.has("api/pr-watch")).toBe(false);
      expect(writeGitHubPollDisabledMock).toHaveBeenCalledWith(
        "/tmp/spur-data",
        "api",
        "pr-watch",
        new Map(),
      );

      handle.stop();
    });

    it("survives a registry write failure without escaping the poll cycle", async () => {
      readReviewSourceSnapshotsMock.mockReturnValue(new Map());
      const sessionA = makeSession();
      // A different repo than sessionA's so collectGitHubSignalsBatch groups them
      // into two separate gh() calls (grouping is per-repo) — session order within
      // the per-session loop below is still A-then-B (listSessions order), which is
      // what the assertion on "B processed after A in the same loop" depends on.
      const sessionB = makeSession({
        id: "api-c3d4",
        workspaceId: "api-c3d4",
        pr: { number: 43, repo: "acme/other", url: "https://github.com/acme/other/pull/43" },
      });
      listSessionsMock.mockReturnValue([sessionA, sessionB]);
      recordGitHubPollDisabledSessionMock.mockImplementationOnce(() => {
        throw new Error("disk full");
      });
      // sessionA's call (first): permanent not-found for PR 42.
      ghTransportMock.mockResolvedValueOnce(notFoundEnvelope(42, { withPath: true }));
      // sessionB's call (second): a healthy lifecycle poll via the legacyGhAdapter
      // ghMock chain (pr view, pr checks, review comments, issue comments, reviews).
      mockLifecyclePoll(prView({ number: 43, url: "https://github.com/acme/other/pull/43" }));
      const logger = { info: vi.fn(), warn: vi.fn() };

      const handle = await githubSourceModule.start({
        sourceId: "pr-watch",
        projectId: "api",
        dataDir: "/tmp/spur-data",
        config: { type: "github", intervalMs: 3_600_000, runOnStart: true, emitExisting: false },
        emit: vi.fn(),
        signal: new AbortController().signal,
        logger,
        resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
      });

      handle.runOnStart?.();
      await flushPollCycle();

      expect(disabledEvents()).toHaveLength(1);
      expect(disabledEvents()[0]).toEqual(expect.objectContaining({ sessionId: "api-a1b2" }));
      expect(writeReviewSourceSnapshotMock).toHaveBeenCalledWith(
        "/tmp/spur-data",
        "github",
        "api",
        "pr-watch",
        "api-c3d4",
        expect.anything(),
      );
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("failed to persist poll-disabled state"),
      );

      handle.stop();
    });

    it("a persistently failing registry write still emits only once across repeated cycles", async () => {
      // M1: refreshPollDisabled re-reads the WHOLE registry from disk every tick.
      // Without pendingPollDisabledOverrides, a persistent write failure means the
      // disabled entry never lands on disk, so every refresh wipes it from the cache
      // and the very next cycle re-disables and re-emits — reproducing the measured
      // defect (repeat source.poll.disabled every tick) via an IO error instead of a
      // handle restart. This must stay bounded to exactly one event, one gh call.
      readReviewSourceSnapshotsMock.mockReturnValue(new Map());
      listSessionsMock.mockReturnValue([makeSession()]);
      ghTransportMock.mockResolvedValue(notFoundEnvelope(42, { withPath: true }));
      recordGitHubPollDisabledSessionMock.mockImplementation(() => {
        throw new Error("disk full");
      });

      const handle = await githubSourceModule.start({
        sourceId: "pr-watch",
        projectId: "api",
        dataDir: "/tmp/spur-data",
        config: { type: "github", intervalMs: 3_600_000, runOnStart: true, emitExisting: false },
        emit: vi.fn(),
        signal: new AbortController().signal,
        logger: { info: vi.fn(), warn: vi.fn() },
        resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
      });

      handle.runOnStart?.();
      await flushPollCycle();
      handle.runOnStart?.();
      await flushPollCycle();
      handle.runOnStart?.();
      await flushPollCycle();

      expect(disabledEvents()).toHaveLength(1);
      expect(ghTransportMock).toHaveBeenCalledTimes(1);
      // The disk itself never got the write (every record* call threw) — the bound
      // comes entirely from the in-memory override surviving each tick's refresh.
      expect(pollDisabledStore.has("api/pr-watch")).toBe(false);

      handle.stop();
    });

    it("clearPollDisabledOverride re-arms a session gated only by a failed-write override, without a handle restart", async () => {
      // Same failure mode as the previous case (record* always throws, so the
      // gate lives entirely in pendingPollDisabledOverrides, never on disk),
      // but here the override is dropped via the handle's
      // clearPollDisabledOverride rather than a restart, mirroring what
      // SessionService.enableSourcePoll now calls in addition to the disk
      // clear (which is a no-op here since disk never held the entry).
      readReviewSourceSnapshotsMock.mockReturnValue(new Map());
      listSessionsMock.mockReturnValue([makeSession()]);
      ghTransportMock.mockResolvedValueOnce(notFoundEnvelope(42, { withPath: true }));
      recordGitHubPollDisabledSessionMock.mockImplementation(() => {
        throw new Error("disk full");
      });

      const handle = await githubSourceModule.start({
        sourceId: "pr-watch",
        projectId: "api",
        dataDir: "/tmp/spur-data",
        config: { type: "github", intervalMs: 3_600_000, runOnStart: true, emitExisting: false },
        emit: vi.fn(),
        signal: new AbortController().signal,
        logger: { info: vi.fn(), warn: vi.fn() },
        resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
      });

      handle.runOnStart?.();
      await flushPollCycle();
      expect(ghTransportMock).toHaveBeenCalledTimes(1);
      expect(disabledEvents()).toHaveLength(1);

      // Still gated one more cycle without the clear.
      handle.runOnStart?.();
      await flushPollCycle();
      expect(ghTransportMock).toHaveBeenCalledTimes(1);

      mockLifecyclePoll(prView({ number: 42 }));
      const cleared = handle.clearPollDisabledOverride?.("api-a1b2");
      expect(cleared).toBe(42);

      handle.runOnStart?.();
      await flushPollCycle();
      // MUTATION CHECK (manual, run while iterating): commenting out the
      // clearPollDisabledOverride call above must leave this at 1, not 2 —
      // confirmed while writing this test.
      expect(ghTransportMock).toHaveBeenCalledTimes(2);

      handle.stop();
    });

    it("survives a poll-disabled clear failure during the self-heal rebind", async () => {
      readReviewSourceSnapshotsMock.mockReturnValue(new Map());
      // Session rebound to PR 43 while the registry (seeded below) still names the
      // now-stale disabled PR 42. Reached via :452, not shouldPollThisTick — this
      // config has runOnStart:true and intervalMs long enough that only
      // handle.runOnStart() + flushPollCycle ever drives a poll, matching this
      // file's own note (:99-102) that node:timers ticks never fire here.
      listSessionsMock.mockReturnValue([
        makeSession({
          pr: { number: 43, repo: "acme/api", url: "https://github.com/acme/api/pull/43" },
        }),
      ]);
      pollDisabledStore.set(
        "api/pr-watch",
        new Map([["api-a1b2", { prNumber: 42, disabledAtMs: 0, lastCheckedAtMs: 0 }]]),
      );
      clearGitHubPollDisabledSessionMock.mockImplementationOnce(() => {
        throw new Error("disk full");
      });
      mockLifecyclePoll(prView({ number: 43, url: "https://github.com/acme/api/pull/43" }));

      const handle = await githubSourceModule.start({
        sourceId: "pr-watch",
        projectId: "api",
        dataDir: "/tmp/spur-data",
        config: { type: "github", intervalMs: 3_600_000, runOnStart: true, emitExisting: false },
        emit: vi.fn(),
        signal: new AbortController().signal,
        logger: { info: vi.fn(), warn: vi.fn() },
        resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
      });

      handle.runOnStart?.();
      await flushPollCycle();

      expect(ghTransportMock).toHaveBeenCalledTimes(1);

      handle.stop();
    });

    it("a mid-cycle clear survives a second session's disable in the same cycle", async () => {
      readReviewSourceSnapshotsMock.mockReturnValue(new Map());
      // lastCheckedAtMs recent (not 0): the entry must still be within its recheck
      // window, or isSessionPollGated would let session A's own probe through and
      // this test would no longer exercise the concurrent-mutation scenario it names.
      pollDisabledStore.set(
        "api/pr-watch",
        new Map([
          ["api-a1b2", { prNumber: 42, disabledAtMs: Date.now(), lastCheckedAtMs: Date.now() }],
        ]),
      );
      const sessionA = makeSession();
      const sessionB = makeSession({
        id: "api-c3d4",
        workspaceId: "api-c3d4",
        pr: { number: 43, repo: "acme/api", url: "https://github.com/acme/api/pull/43" },
      });
      listSessionsMock.mockReturnValue([sessionA, sessionB]);
      // Session A is already disabled (seeded above), so isSessionPollGated filters
      // it out of pollableSessions before collectGitHubSignalsBatch is even called —
      // the batch this cycle carries only session B's target, one alias (a0). This
      // mock's own resolution is the real interleave point after :452's gate check
      // and before the per-session loop reaches session B's :590 write: it mutates
      // the shared store directly, exactly what a concurrent `poll-enable` request
      // does in-process, so by the time the loop runs session A's key is already gone.
      ghTransportMock.mockImplementationOnce(async () => {
        pollDisabledStore.get("api/pr-watch")?.delete("api-a1b2");
        return JSON.stringify({
          data: {
            rateLimit: { cost: 1, remaining: 4_800, resetAt: "2026-06-19T11:00:00.000Z" },
            r: { a0: null },
          },
          errors: [
            {
              path: ["a0"],
              type: "NOT_FOUND",
              message: "Could not resolve to a PullRequest with the number of 43.",
            },
          ],
        });
      });

      const handle = await githubSourceModule.start({
        sourceId: "pr-watch",
        projectId: "api",
        dataDir: "/tmp/spur-data",
        config: { type: "github", intervalMs: 3_600_000, runOnStart: false, emitExisting: false },
        emit: vi.fn(),
        signal: new AbortController().signal,
        logger: { info: vi.fn(), warn: vi.fn() },
        resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
      });

      const store = pollDisabledStore.get("api/pr-watch");
      expect(store?.has("api-a1b2")).toBe(false);
      expect(store?.get("api-c3d4")?.prNumber).toBe(43);

      handle.stop();
    });
  });

  describe("batch failure containment", () => {
    it("keeps the review snapshot when the batch fails at envelope level", async () => {
      readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
      listSessionsMock.mockReturnValue([makeSession()]);
      ghTransportMock.mockResolvedValueOnce(
        JSON.stringify({
          data: {
            rateLimit: { cost: 1, remaining: 4_800, resetAt: "2026-06-19T11:00:00.000Z" },
            r: { a0: null },
          },
          errors: [{ message: "Something went wrong while executing your query." }],
        }),
      );

      const handle = await githubSourceModule.start({
        sourceId: "pr-watch",
        projectId: "api",
        dataDir: "/tmp/spur-data",
        config: { type: "github", intervalMs: 3_600_000, runOnStart: true, emitExisting: false },
        emit: vi.fn(),
        signal: new AbortController().signal,
        logger: { info: vi.fn(), warn: vi.fn() },
        resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
      });

      handle.runOnStart?.();
      await flushPollCycle();

      expect(deleteReviewSourceSnapshotMock).not.toHaveBeenCalled();
      expect(writeReviewSourceSnapshotMock).not.toHaveBeenCalled();
      expect(
        logSpurEventMock.mock.calls.some(
          ([, entry]) => (entry as { event?: string }).event === "source.poll.error",
        ),
      ).toBe(true);

      handle.stop();
    });

    it.each([
      ["a bare-string envelope error", () => ["boom"]],
      ["a pathed error with no message", () => [{ type: "NOT_FOUND", path: ["r", "a0"] }]],
    ])("keeps the review snapshot when the batch fails on %s", async (_name, buildErrors) => {
      readReviewSourceSnapshotsMock.mockReturnValue(new Map([["api-a1b2", storedSnapshot([])]]));
      listSessionsMock.mockReturnValue([makeSession()]);
      ghTransportMock.mockResolvedValueOnce(
        JSON.stringify({
          data: {
            rateLimit: { cost: 1, remaining: 4_800, resetAt: "2026-06-19T11:00:00.000Z" },
            r: { a0: null },
          },
          errors: buildErrors(),
        }),
      );

      const handle = await githubSourceModule.start({
        sourceId: "pr-watch",
        projectId: "api",
        dataDir: "/tmp/spur-data",
        config: { type: "github", intervalMs: 3_600_000, runOnStart: true, emitExisting: false },
        emit: vi.fn(),
        signal: new AbortController().signal,
        logger: { info: vi.fn(), warn: vi.fn() },
        resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
      });

      handle.runOnStart?.();
      await flushPollCycle();

      expect(deleteReviewSourceSnapshotMock).not.toHaveBeenCalled();
      expect(writeReviewSourceSnapshotMock).not.toHaveBeenCalled();
      expect(
        logSpurEventMock.mock.calls.some(
          ([, entry]) => (entry as { event?: string }).event === "source.poll.error",
        ),
      ).toBe(true);

      handle.stop();
    });

    it("logs one source.poll.error for a failed batch of three sessions", async () => {
      readReviewSourceSnapshotsMock.mockReturnValue(new Map());
      const sessions = [0, 1, 2].map((offset) =>
        makeSession({
          id: `api-${offset}`,
          workspaceId: `api-${offset}`,
          pr: {
            number: 40 + offset,
            repo: "acme/api",
            url: `https://github.com/acme/api/pull/${40 + offset}`,
          },
        }),
      );
      listSessionsMock.mockReturnValue(sessions);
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
      ghTransportMock.mockRejectedValueOnce(rawError);

      const handle = await githubSourceModule.start({
        sourceId: "pr-watch",
        projectId: "api",
        dataDir: "/tmp/spur-data",
        config: { type: "github", intervalMs: 3_600_000, runOnStart: true, emitExisting: false },
        emit: vi.fn(),
        signal: new AbortController().signal,
        logger: { info: vi.fn(), warn: vi.fn() },
        resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
      });

      handle.runOnStart?.();
      await flushPollCycle();

      const errorEventsAll = logSpurEventMock.mock.calls
        .map(([, entry]) => entry as { event?: string; message?: string })
        .filter((entry) => entry.event === "source.poll.error");
      expect(errorEventsAll).toHaveLength(1);
      expect(errorEventsAll[0]?.message).toContain("acme/api");
      expect(errorEventsAll[0]?.message).toContain("3 sessions");
      expect(errorEventsAll[0]?.message).toContain("HTTP 503");
      expect(errorEventsAll[0]?.message).not.toContain("query=");
      expect(errorEventsAll[0]?.message).not.toContain("-F n0=");
      expect(errorEventsAll[0]?.message).not.toContain("query(");

      // I9: every member still backs off even though only one event was logged.
      ghTransportMock.mockClear();
      handle.runOnStart?.();
      await flushPollCycle();
      expect(ghTransportMock).not.toHaveBeenCalled();

      handle.stop();
    });

    // S1: bound and unbound legs of the SAME repo run as two separate batch calls in
    // one cycle (byRepo shares repoKey across both axes). Their dedupeKeys must stay
    // distinct or one leg's failure would silently swallow the other's event.
    it("logs two events when a bound-leg and unbound-leg batch fail on the same repo in one cycle", async () => {
      readReviewSourceSnapshotsMock.mockReturnValue(new Map());
      const boundOnly = makeSession({ id: "api-bound", workspaceId: "api-bound" });
      const unboundOnly = makeUnboundSession({
        id: "api-unbound",
        workspaceId: "api-unbound",
      });
      listSessionsMock.mockReturnValue([boundOnly, unboundOnly]);
      ghTransportMock
        .mockRejectedValueOnce(new Error("gh offline bound"))
        .mockRejectedValueOnce(new Error("gh offline unbound"));

      const handle = await githubSourceModule.start({
        sourceId: "pr-watch",
        projectId: "api",
        dataDir: "/tmp/spur-data",
        config: { type: "github", intervalMs: 3_600_000, runOnStart: true, emitExisting: false },
        emit: vi.fn(),
        signal: new AbortController().signal,
        logger: { info: vi.fn(), warn: vi.fn() },
        resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
      });

      handle.runOnStart?.();
      await flushPollCycle();

      const errorEventsAll = logSpurEventMock.mock.calls
        .map(([, entry]) => entry as { event?: string })
        .filter((entry) => entry.event === "source.poll.error");
      expect(errorEventsAll).toHaveLength(2);

      handle.stop();
    });
  });
});

describe("tokenizeSearchQuery", () => {
  it("returns a single token for a simple query", () => {
    expect(tokenizeSearchQuery("repo:ashugaev/spur")).toEqual(["repo:ashugaev/spur"]);
  });

  it("splits two bare qualifiers into separate tokens", () => {
    expect(tokenizeSearchQuery("repo:cli/cli label:bug")).toEqual(["repo:cli/cli", "label:bug"]);
  });

  it("keeps a quoted value with a space as one token and strips the quotes", () => {
    expect(tokenizeSearchQuery('repo:intelas/intelas-web label:"🌞 Front"')).toEqual([
      "repo:intelas/intelas-web",
      "label:🌞 Front",
    ]);
  });

  it("ignores extra, leading, and trailing whitespace", () => {
    expect(tokenizeSearchQuery("  repo:cli/cli   label:bug  ")).toEqual([
      "repo:cli/cli",
      "label:bug",
    ]);
  });
});
