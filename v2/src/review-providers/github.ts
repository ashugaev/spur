import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  extractGithubErrorText,
  gh,
  pollBudgetState,
  recordGraphqlBudgetFromEnvelope,
  withGhPollBudget,
} from "../gh.js";
import {
  readIgnoredGitHubFeedback,
  recordIgnoredGitHubFeedback,
  readCommentSeenRegistry,
  readGitHubReviewPagination,
  writeGitHubReviewPagination,
} from "../metadata.js";
import {
  claimPollPrLookup,
  gqlErrorsByAlias,
  parseRepoSlugFromRemoteUrl,
  resolvePrLookupRepo,
  type PollPrLookupClaim,
  type PrLookupOutcome,
} from "../pr-lookup.js";
import { PR_LOOKUP_LIVE_CAP_MS, type PrRepoSlug } from "../pr-lookup-cache.js";
import { logSpurEvent } from "../event-log.js";
import { REVIEW_APP_HOST, reviewLaneActor } from "../review-app.js";
import { isStateBody, readStateBody, type LaneState } from "../review-state.js";
import { readBranchPushUrl, readCurrentBranch } from "../workspace.js";
import type {
  GitHubCheck,
  GitHubPrSummary,
  AutoPingThreadTarget,
  ReviewEventData,
  ReviewSignal,
  SessionPrBinding,
  SessionRecord,
} from "../types.js";
import {
  hasMergeConflict,
  normalizeReviewDecision,
  normalizeReviewState,
  shortText,
} from "./shared.js";
import type {
  RefreshReviewSignalsInput,
  ReviewProvider,
  ReviewSignalRefreshResult,
} from "./types.js";

export { hasMergeConflict, normalizeReviewDecision, shortText } from "./shared.js";

const FAILING_GITHUB_CI_STATES = new Set([
  "FAILURE",
  "FAILED",
  "TIMED_OUT",
  "CANCELLED",
  "CANCELED",
  "ACTION_REQUIRED",
  "ERROR",
  "STARTUP_FAILURE",
]);
const IGNORED_GITHUB_CI_STATES = new Set(["SKIPPED", "NEUTRAL", "STALE"]);
const PENDING_GITHUB_CI_STATES = new Set([
  "EXPECTED",
  "IN_PROGRESS",
  "PENDING",
  "QUEUED",
  "REQUESTED",
  "WAITING",
]);
const TERMINAL_GITHUB_CI_STATES = new Set([
  ...FAILING_GITHUB_CI_STATES,
  ...IGNORED_GITHUB_CI_STATES,
  "SUCCESS",
]);

// Review states whose body is unsolicited feedback worth surfacing. APPROVED is
// intentionally absent (see fetchReviewSummarySignals); DISMISSED/PENDING are not
// actionable.
const REVIEW_BODY_FEEDBACK_STATES = new Set(["COMMENTED", "CHANGES_REQUESTED"]);
const GITHUB_REVIEW_BATCH_MAX_TARGETS = 50;
const GITHUB_GRAPHQL_NODE_LIMIT = 500_000;
const GITHUB_REVIEW_THREAD_COUNT = 100;
const GITHUB_REVIEW_REQUEST_COUNT = 20;
const GITHUB_LABEL_EVENT_COUNT = 50;
const GITHUB_CONNECTION_PAGE_SIZE = 100;
const GITHUB_BOUND_PR_NODE_BUDGET =
  1 +
  GITHUB_CONNECTION_PAGE_SIZE +
  GITHUB_REVIEW_THREAD_COUNT * (1 + GITHUB_CONNECTION_PAGE_SIZE) +
  GITHUB_CONNECTION_PAGE_SIZE * 3 +
  GITHUB_REVIEW_REQUEST_COUNT +
  GITHUB_LABEL_EVENT_COUNT;
const GITHUB_UNBOUND_PR_CANDIDATES = 5;
const GITHUB_UNBOUND_TARGET_NODE_BUDGET =
  GITHUB_UNBOUND_PR_CANDIDATES * (1 + GITHUB_BOUND_PR_NODE_BUDGET);
const GITHUB_REVIEW_PAGINATION_ALIASES_PER_REQUEST = 100;
const GITHUB_REVIEW_PAGINATION_REQUEST_BUDGET = 10;
const GITHUB_REVIEW_PAGINATION_NODE_BUDGET =
  GITHUB_REVIEW_PAGINATION_ALIASES_PER_REQUEST *
  GITHUB_CONNECTION_PAGE_SIZE *
  GITHUB_REVIEW_PAGINATION_REQUEST_BUDGET;
const GITHUB_REVIEW_THREAD_PAGE_NODE_BUDGET =
  GITHUB_REVIEW_THREAD_COUNT * (1 + GITHUB_CONNECTION_PAGE_SIZE);
const reviewBatchCursor = new Map<string, number>();

export function _resetGitHubReviewBatchForTests(): void {
  reviewBatchCursor.clear();
}

// A batch-level failure (transport error, a pathless GraphQL error, or a mixed-repo
// caller bug) settles every member of the batch with ONE shared error object instead
// of smearing the raw cause or a per-alias duplicate. `batchKey` is the reported
// host/owner/repo identity; `dedupeKey` additionally carries the bound/unbound axis
// because one repo can run two independent batches (bound and unbound) in the same
// poll cycle, and those are two distinct failures that must not collapse into one
// logged event (see event-sources/github.ts's loggedBatchFailures set).
export class GitHubReviewBatchError extends Error {
  readonly batchKey: string;
  readonly dedupeKey: string;
  readonly memberCount: number;

  constructor(
    batchKey: string,
    dedupeKey: string,
    memberCount: number,
    cause: string,
    options?: { cause?: unknown },
  ) {
    super(`GitHub review batch ${batchKey} (${memberCount} sessions) failed: ${cause}`, options);
    this.name = "GitHubReviewBatchError";
    this.batchKey = batchKey;
    this.dedupeKey = dedupeKey;
    this.memberCount = memberCount;
  }
}

// Cap on retained GitHub-sourced text (stderr line, joined GraphQL error messages)
// folded into a GitHubReviewBatchError's message.
const GITHUB_BATCH_ERROR_TEXT_MAX = 500;

function capBatchErrorText(text: string): string {
  return text.length > GITHUB_BATCH_ERROR_TEXT_MAX
    ? text.slice(0, GITHUB_BATCH_ERROR_TEXT_MAX)
    : text;
}

function firstNonEmptyLine(text: string): string {
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return "";
}

// Classifies a thrown gh/execFile failure into a short, argv-free cause string.
// NEVER reads error.message from a raw execFile rejection as a fallback: that
// message is `Command failed: <full argv>`, which embeds the GraphQL query body.
function classifyGhBatchFailure(error: unknown): string {
  if (!isRecord(error)) return "gh call failed";
  if (error.killed === true || typeof error.signal === "string") {
    const signal = typeof error.signal === "string" ? error.signal : "unknown";
    return `timeout after 30s (signal ${signal})`;
  }
  const stderr = typeof error.stderr === "string" ? error.stderr : "";
  if (stderr.trim()) {
    return capBatchErrorText(firstNonEmptyLine(stderr));
  }
  const message = typeof error.message === "string" ? error.message : "";
  if (message.startsWith("gh cwd does not exist")) {
    return message;
  }
  // A raw execFileAsync rejection's message is always `Command failed: <full argv>`
  // (gh.ts's execFileAsync call) — that shape, and only that shape, embeds the
  // GraphQL query body and must never surface. Any other message (a thrown
  // `new Error("...")` with a short, argv-free reason) is safe to keep.
  if (message && !message.startsWith("Command failed:")) {
    return capBatchErrorText(message);
  }
  const code = typeof error.code === "string" || typeof error.code === "number" ? error.code : null;
  return code !== null ? `gh call failed (${code})` : "gh call failed";
}

// Mirrors gqlErrorsByAlias's own walk (pr-lookup.ts:260-287) but counts every entry
// that walk drops without attributing to an alias: a non-record entry, an entry with
// no message or an empty one, an entry with no `path` at all, or a `path` that names
// none of this batch's aliases. Every one of those shapes can't be attributed to one
// member, so it must trigger the batch-level branch rather than vanish silently.
function unattributedGraphqlErrorCount(errorsRaw: unknown, aliases: Set<string>): number {
  if (!Array.isArray(errorsRaw)) return 0;
  let count = 0;
  for (const entry of errorsRaw) {
    // gqlErrorsByAlias's own walk (pr-lookup.ts:266-272) drops a non-record entry and
    // an entry with an empty/missing message the same way it drops a pathless or
    // unmatched-path entry: by `continue`ing without attributing it to any alias. All
    // four shapes are equally unattributable, so the count must catch all four or an
    // envelope like `errors: ["boom"]` or `{type:"NOT_FOUND", path:["r","a1"]}` with no
    // message falls through to the per-alias loop and can settle an absent alias
    // ok/collected:null — the exact silent snapshot-deletion hole this count exists to
    // close (I2).
    if (!isRecord(entry)) {
      count += 1;
      continue;
    }
    const message = typeof entry.message === "string" ? entry.message.trim() : "";
    if (!message) {
      count += 1;
      continue;
    }
    const path = entry.path;
    if (!Array.isArray(path)) {
      count += 1;
      continue;
    }
    const alias = path.find((segment) => typeof segment === "string" && aliases.has(segment));
    if (!alias) count += 1;
  }
  return count;
}

// Configured width can only LOWER the node-derived limit, never raise it — the
// node-budget derivation stays a hard clamp.
function effectiveBatchTargetLimit(bound: boolean, maxTargets?: number): number {
  const nodeLimit = reviewBatchTargetLimit(bound);
  return maxTargets === undefined ? nodeLimit : Math.min(maxTargets, nodeLimit);
}

function settleBatchAsError(
  targets: GitHubBatchTarget[],
  results: Map<string, GitHubSignalBatchResult>,
  error: GitHubReviewBatchError,
): Map<string, GitHubSignalBatchResult> {
  for (const target of targets) {
    settleTargetLookup(target, { status: "skipped", reason: "error" });
    results.set(target.session.id, { status: "error", error });
  }
  return results;
}

// One dead worktree cannot fail the batch: prefer the first member whose worktree
// still exists on disk over blindly trusting targets[0]. Falls back to targets[0]'s
// path (possibly "") when none exist. Shared by the main batch call AND the three
// pagination legs below — a dead targets[0] worktree must not fail the paginating
// member's requests either, once the batch call itself already resolved a live one.
function resolveBatchWorktreeCwd(targets: GitHubBatchTarget[]): string {
  return (
    targets.find((target) => target.session.worktreePath && existsSync(target.session.worktreePath))
      ?.session.worktreePath ??
    targets[0]?.session.worktreePath ??
    ""
  );
}

export function reviewCommentSeenKey(id: number | string): string {
  return `review-comment:${id}`;
}

type TerminalLifecycleKind = "merged" | "closed";

function terminalSignalKey(kind: TerminalLifecycleKind, prNumber: number): string {
  return `${kind}:${prNumber}`;
}

// Single place the terminal-key format is spelled: `<merged|closed>:<prNumber>`.
// A session's snapshot authorizes a poll-skip only when it holds the terminal
// key for the PR the session is *currently* bound to (`session.pr.number`) —
// never for a stale, previously-closed PR the session has since rebound away
// from.
export function hasTerminalSignal(signals: Map<string, ReviewSignal>, prNumber: number): boolean {
  return (
    signals.has(terminalSignalKey("merged", prNumber)) ||
    signals.has(terminalSignalKey("closed", prNumber))
  );
}

type IssueComment = {
  id: number;
  body: string;
  user?: { login?: string | null } | null;
  laneState?: LaneState;
};

type PullRequestReviewComment = {
  id: number;
  body: string;
  reviewThreadId?: string;
  resolvedThread?: "root" | "reply";
  path?: string | null;
  line?: number | null;
  user?: { login?: string | null } | null;
};

type ReviewSignalWithThreadTarget = ReviewSignal & {
  providerThreadTarget?: AutoPingThreadTarget;
};
type RefreshableCommentKind = "issue-comment" | "review-comment" | "review";

interface RefreshableCommentSignal {
  kind: RefreshableCommentKind;
  id: string;
  signal: ReviewSignal;
}

type GitHubPrStatusSummary = GitHubPrSummary & {
  statusCheckRollupState: string;
  draft: boolean;
  state: string;
  headRefOid: string;
  baseRefOid: string;
};

type ReviewEntry = {
  id?: number | string | null;
  state?: string | null;
  body?: string | null;
  user?: { login?: string | null } | null;
};

export type GitHubCollectedSignals = {
  data: ReviewEventData;
  snapshot: Map<string, ReviewSignal>;
  ciActive: boolean;
  ciCheckFetchFailed: boolean;
  /** Mergeability still UNKNOWN after the recheck: absence of a conflict is not proof. */
  mergeableUnknown: boolean;
  /** The session owns the PR head (or has no bound PR), so owner-gated signals are in `snapshot`. */
  ownsPr: boolean;
  headRefOid: string;
  /**
   * Set only for a session that does not own the head but may (unproven live branch, or
   * superseded by a newer workspace member): the owner-gated signals an owner would see now.
   */
  ownerGated?: { signals: Map<string, ReviewSignal>; superseded: boolean };
  /** Set for an unowned session: derives the owner-gated signals lazily, so only holders pay. */
  gatedIfOwned?: () => Map<string, ReviewSignal>;
  /** The push destination could not be read: a transient gap, not proof of another repository. */
  pushUnreadable?: true;
};

/** Snapshot kinds produced only for the session that owns the PR head. */
const OWNER_GATED_KINDS: ReadonlySet<ReviewSignal["kind"]> = new Set<ReviewSignal["kind"]>([
  "changes_requested",
  "ci_failed",
  "merge_conflict",
  "out_of_date",
]);

export function isOwnerGatedSignal(signal: ReviewSignal): boolean {
  return OWNER_GATED_KINDS.has(signal.kind) || isLaneVerdictKey(signal.key);
}

/**
 * Resolved head repository of the session's branch; "unproven" when the live branch is unknown,
 * "superseded" when a newer workspace member owns the head, "unreadable" when the push
 * destination could not be read (a readable one that differs from the head is `null`).
 */
type ExpectedHead = PrRepoSlug | "unproven" | "superseded" | "unreadable" | null;

/** Whether a session may prove PR head ownership through its live worktree branch. */
export type LiveBranchRole = "owner" | "superseded" | "ineligible";
export type LiveBranchOwner = (session: SessionRecord) => LiveBranchRole;

/** Per-cycle git facts only; ownership is derived per session, never cached. */
type HeadProofCache = {
  /** worktreePath -> trimmed live branch, null when detached or unreadable. */
  liveBranches: Map<string, Promise<string | null>>;
  /** [worktreePath, branch] -> push destination of that branch. */
  pushTargets: Map<string, Promise<PrRepoSlug | "unreadable" | null>>;
};

export type GitHubSignalBatchResult =
  | { status: "ok"; collected: GitHubCollectedSignals | null }
  | { status: "skipped"; reason: "budget" | "cached" | "capacity" | "repo_unresolved" }
  | { status: "error"; error: unknown };

/**
 * Persisted state a batch derives while collecting. Held in memory until the caller
 * commits it: the event source must not persist after its poll was aborted, and an abort
 * can land at any await inside the batch.
 */
export interface GitHubStagedState {
  /** Latest full cursor map; null when no group completed a clean pagination pass. */
  pagination: Map<string, string> | null;
  ignoredFeedback: { sessionId: string; prNumber: number; ids: string[] }[];
}

export type GitHubStagedBatch = {
  results: Map<string, GitHubSignalBatchResult>;
  /**
   * Writes the staged cursors and ignored-feedback keys. Synchronous. A failed ignored write
   * replaces that session's entry in `results` with an error; a failed cursor write throws.
   */
  commit: () => void;
};

interface GitHubBatchTarget {
  session: SessionRecord;
  slug: PrRepoSlug;
  branch: string | null;
  number: number | null;
  lookupClaim?: Extract<PollPrLookupClaim, { status: "owner" }>;
}

interface GitHubBatchAlias {
  alias: string;
  target: GitHubBatchTarget;
}

function parseJson(raw: string): unknown | null {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function readNumber(value: unknown): number | null {
  return typeof value === "number" ? value : null;
}

function connectionNodes(value: unknown): unknown[] {
  return isRecord(value) && Array.isArray(value.nodes) ? value.nodes : [];
}

function readRollupState(value: unknown): string {
  if (Array.isArray(value)) {
    const states = value
      .map(readRollupState)
      .filter((state) => state && !IGNORED_GITHUB_CI_STATES.has(state));
    return states.length > 0 && states.every((state) => state === "SUCCESS") ? "SUCCESS" : "";
  }
  if (!isRecord(value)) return "";
  const state = readString(value.state);
  if (state) return normalizeReviewState(state);
  const conclusion = readString(value.conclusion);
  return conclusion ? normalizeReviewState(conclusion) : "";
}

function readPrStatusSummary(value: unknown): GitHubPrStatusSummary | null {
  if (!isRecord(value)) return null;
  const number = readNumber(value.number);
  const title = readString(value.title);
  if (number === null || title === null) return null;
  const url = readString(value.url);
  return {
    number,
    title,
    url: url ?? "",
    reviewDecision: normalizeReviewDecision(readString(value.reviewDecision)),
    repo: url ? parseRepoFromUrl(url) : "",
    mergeable: readString(value.mergeable) ?? "",
    mergeStateStatus: readString(value.mergeStateStatus) ?? "",
    statusCheckRollupState: readRollupState(value.statusCheckRollup),
    draft: value.isDraft === true,
    state: readString(value.state) ?? "",
    headRefOid: readString(value.headRefOid) ?? "",
    baseRefOid: readString(value.baseRefOid) ?? "",
  };
}

// A re-run (e.g. draft->ready) leaves the superseded run on the same head commit.
// Runs are superseded per check suite, never per run: within one (kind, app,
// workflow, trigger event, name) key a run is dropped only when a suite of that
// key was created strictly later; siblings of one suite share a createdAt, so
// they are kept. Fail closed: a check whose producer identity is not fully
// proven (no `producer`), or without a parseable timestamp, is kept and never
// takes part in supersession. A later run that did not re-execute the check
// (SKIPPED, NEUTRAL, STALE) supersedes nothing. StatusContext: keyed by context
// and creator; the latest createdAt wins.
export type GitHubRunProducer =
  | {
      kind: "check_run";
      appId: number;
      // null: non-Actions check (workflowRun absent). Present: both ids proven.
      workflow: { id: number; event: string } | null;
      suiteId: number;
    }
  | { kind: "status_context"; creator: string };

export interface GitHubRunCheck extends GitHubCheck {
  producer?: GitHubRunProducer;
  nodeId?: string;
  appId?: number;
  // CheckRun: check suite createdAt. StatusContext: context createdAt.
  createdAt?: string;
}

interface GitHubRequiredCheck {
  name: string;
  appId: number | null;
}

/** Share one policy lookup per base branch within a single CI-only poll. */
export type GitHubCiPolicyCache = Map<string, Promise<GitHubRequiredCheck[] | null>>;

export type GitHubCiObservation = { head: string; revision: string | null };

function checkRunKey(check: GitHubRunCheck, producer: GitHubRunProducer): string {
  return producer.kind === "status_context"
    ? JSON.stringify([producer.kind, producer.creator, check.name])
    : JSON.stringify([
        producer.kind,
        producer.appId,
        producer.workflow?.id ?? null,
        producer.workflow?.event ?? null,
        check.name,
      ]);
}

function latestChecksByName(checks: GitHubRunCheck[]): GitHubRunCheck[] {
  const entries = checks.map((check) => ({
    check,
    key: check.producer ? checkRunKey(check, check.producer) : null,
    at: check.createdAt ? Date.parse(check.createdAt) : Number.NaN,
  }));
  const decisive = new Map<string, { at: number; suiteId: number | undefined }[]>();
  for (const { check, key, at } of entries) {
    if (key === null || Number.isNaN(at)) continue;
    if (IGNORED_GITHUB_CI_STATES.has(normalizeReviewState(check.conclusion ?? check.state))) {
      continue;
    }
    const suiteId = check.producer?.kind === "check_run" ? check.producer.suiteId : undefined;
    decisive.set(key, [...(decisive.get(key) ?? []), { at, suiteId }]);
  }
  return entries
    .filter(({ check, key, at }) => {
      if (key === null || Number.isNaN(at)) return true;
      const suiteId = check.producer?.kind === "check_run" ? check.producer.suiteId : undefined;
      return !decisive
        .get(key)
        ?.some((later) => later.at > at && (suiteId === undefined || later.suiteId !== suiteId));
    })
    .map(({ check }) => check);
}

function failingCiChecks(
  checks: GitHubRunCheck[],
  ignoreChecks: readonly string[] = [],
): GitHubRunCheck[] {
  return latestChecksByName(checks).filter((check) => {
    const state = normalizeReviewState(check.conclusion ?? check.state);
    return FAILING_GITHUB_CI_STATES.has(state) && !ignoreChecks.includes(check.name);
  });
}

export function summarizeFailingCi(
  checks: GitHubRunCheck[],
  ignoreChecks: readonly string[] = [],
): string | null {
  const failing = failingCiChecks(checks, ignoreChecks);
  return failing.length > 0
    ? `CI is failing: ${failing.map((check) => check.name).join(", ")}.`
    : null;
}

export function hasActiveChecks(checks: GitHubCheck[]): boolean {
  return checks.some(
    (check) =>
      !TERMINAL_GITHUB_CI_STATES.has(normalizeReviewState(check.conclusion ?? check.state)),
  );
}

export function parseRepoFromUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const match = parsed.pathname.match(/^\/([^/]+)\/([^/]+)\/pull\/\d+/);
    if (!match) return "";
    return `${match[1]}/${match[2]}`;
  } catch {
    return "";
  }
}

export async function resolveTrackedBranch(
  worktreePath: string,
  sessionBranch: string,
): Promise<string> {
  try {
    const currentBranch = (await readCurrentBranch(worktreePath)).trim();
    if (currentBranch && currentBranch !== "HEAD") {
      return currentBranch;
    }
  } catch {
    // Fall back to persisted metadata when the worktree is unavailable.
  }
  return sessionBranch;
}

// A branch with `--state all` can list several PRs (e.g. an old closed one
// plus the current open one). Picking `prs[0]` trusted `gh`'s ordering, which
// is not a documented contract. Deterministic rule instead: the
// highest-numbered OPEN PR wins (the branch's live PR); if none is open, fall
// back to the highest-numbered PR overall so a fully-closed/merged branch
// still resolves to its most recent history.
function selectPrSummary(prs: GitHubPrStatusSummary[]): GitHubPrStatusSummary | null {
  const open = prs.filter((pr) => pr.state === "OPEN");
  const pool = open.length > 0 ? open : prs;
  return pool.reduce<GitHubPrStatusSummary | null>(
    (highest, pr) => (!highest || pr.number > highest.number ? pr : highest),
    null,
  );
}

const GITHUB_REVIEW_THREAD_FIELDS = `id isResolved comments(last:100){nodes{databaseId body path line author{login}} pageInfo{hasPreviousPage startCursor}}`;
const GITHUB_CHECK_CONTEXT_FIELDS = `... on CheckRun{id name conclusion status checkSuite{databaseId createdAt app{databaseId} workflowRun{event workflow{databaseId}}}} ... on StatusContext{id context state createdAt creator{login}}`;
const GITHUB_REVIEW_BATCH_PR_FIELDS = `id number title url headRefName headRefOid baseRef{target{oid}} headRepository{nameWithOwner} author{login} reviewDecision mergeable mergeStateStatus isDraft state
  commits(last:1){nodes{commit{statusCheckRollup{contexts(last:100){nodes{
    ${GITHUB_CHECK_CONTEXT_FIELDS}
  } pageInfo{hasPreviousPage startCursor}}}}}}
  reviewThreads(last:100){nodes{${GITHUB_REVIEW_THREAD_FIELDS}} pageInfo{hasPreviousPage startCursor}}
  reviews(last:100){nodes{databaseId state body author{login}} pageInfo{hasPreviousPage startCursor}}
  latestOpinionatedReviews(last:100){nodes{databaseId state body author{login}} pageInfo{hasPreviousPage}}
  comments(last:100){nodes{databaseId body author{__typename login}} pageInfo{hasPreviousPage startCursor}}
  reviewRequests(last:${GITHUB_REVIEW_REQUEST_COUNT}){nodes{requestedReviewer{... on User{login}}}}
  timelineItems(last:${GITHUB_LABEL_EVENT_COUNT},itemTypes:[LABELED_EVENT,UNLABELED_EVENT]){nodes{__typename ... on LabeledEvent{id label{name}} ... on UnlabeledEvent{id label{name}}}}`;

function reviewBatchTargetLimit(bound: boolean): number {
  const nodesPerTarget = bound ? GITHUB_BOUND_PR_NODE_BUDGET : GITHUB_UNBOUND_TARGET_NODE_BUDGET;
  return Math.min(
    GITHUB_REVIEW_BATCH_MAX_TARGETS,
    Math.floor(GITHUB_GRAPHQL_NODE_LIMIT / nodesPerTarget),
  );
}

function buildGitHubReviewBatchQuery(targets: GitHubBatchTarget[]): {
  query: string;
  aliases: GitHubBatchAlias[];
} {
  const aliases: GitHubBatchAlias[] = [];
  const declarations = ["$owner:String!", "$name:String!"];
  const fields: string[] = [];
  for (const [index, target] of targets.entries()) {
    const alias = `a${index}`;
    aliases.push({ alias, target });
    if (target.number !== null) {
      declarations.push(`$n${index}:Int!`);
      fields.push(`${alias}:pullRequest(number:$n${index}){${GITHUB_REVIEW_BATCH_PR_FIELDS}}`);
    } else {
      declarations.push(`$b${index}:String!`);
      fields.push(
        `${alias}:pullRequests(headRefName:$b${index},first:5,orderBy:{field:CREATED_AT,direction:DESC}){nodes{${GITHUB_REVIEW_BATCH_PR_FIELDS}}}`,
      );
    }
  }
  return {
    query: `query(${declarations.join(",")}){viewer{login} rateLimit{cost remaining resetAt} r:repository(owner:$owner,name:$name){${fields.join(" ")}}}`,
    aliases,
  };
}

export function checksFromPrNode(value: Record<string, unknown>): GitHubRunCheck[] {
  return checksFromContexts(connectionNodes(signalConnection(value, "checks")));
}

function checksFromContexts(nodes: readonly unknown[]): GitHubRunCheck[] {
  return nodes.flatMap((raw): GitHubRunCheck[] => {
    if (!isRecord(raw)) return [];
    const checkName = readString(raw.name);
    const name = checkName ?? readString(raw.context);
    const state = readString(raw.conclusion) ?? readString(raw.state) ?? readString(raw.status);
    if (!name || !state) return [];
    const nodeId = readString(raw.id);
    const suite = isRecord(raw.checkSuite) ? raw.checkSuite : null;
    const appId = isRecord(suite?.app) ? readNumber(suite.app.databaseId) : null;
    const createdAt = readString(suite ? suite.createdAt : raw.createdAt);
    const creator = isRecord(raw.creator) ? readString(raw.creator.login) : null;
    const producer = checkName
      ? checkRunProducer(suite)
      : creator !== null
        ? ({ kind: "status_context", creator } as const)
        : null;
    return [
      {
        name,
        state,
        ...(nodeId ? { nodeId } : {}),
        ...(appId !== null ? { appId } : {}),
        ...(producer ? { producer } : {}),
        ...(createdAt ? { createdAt } : {}),
      },
    ];
  });
}

function lastPrCommit(pr: Record<string, unknown>): Record<string, unknown> | null {
  const entry = connectionNodes(pr.commits).at(-1);
  return isRecord(entry) && isRecord(entry.commit) ? entry.commit : null;
}

// Proven only with suite id, app id, and either workflowRun null (non-Actions)
// or workflowRun with both workflow id and event. Anything else is unproven.
function checkRunProducer(suite: Record<string, unknown> | null): GitHubRunProducer | null {
  if (!suite) return null;
  const suiteId = readNumber(suite.databaseId);
  const appId = isRecord(suite.app) ? readNumber(suite.app.databaseId) : null;
  if (suiteId === null || appId === null) return null;
  if (suite.workflowRun === null) return { kind: "check_run", appId, workflow: null, suiteId };
  if (!isRecord(suite.workflowRun)) return null;
  const id = isRecord(suite.workflowRun.workflow)
    ? readNumber(suite.workflowRun.workflow.databaseId)
    : null;
  const event = readString(suite.workflowRun.event);
  return id !== null && event !== null
    ? { kind: "check_run", appId, workflow: { id, event }, suiteId }
    : null;
}

function reviewCommentsFromPrNode(value: Record<string, unknown>): PullRequestReviewComment[] {
  const comments: PullRequestReviewComment[] = [];
  for (const rawThread of connectionNodes(value.reviewThreads)) {
    if (!isRecord(rawThread)) continue;
    const reviewThreadId = readString(rawThread.id);
    const threadResolved = rawThread.isResolved === true;
    const commentConnection = isRecord(rawThread.comments) ? rawThread.comments : null;
    // The oldest fetched comment is the root only once no older page remains.
    const rootFetched = !(
      commentConnection &&
      isRecord(commentConnection.pageInfo) &&
      commentConnection.pageInfo.hasPreviousPage === true
    );
    for (const [index, raw] of connectionNodes(rawThread.comments).entries()) {
      if (!isRecord(raw)) continue;
      const id = readNumber(raw.databaseId);
      const body = readString(raw.body);
      if (id === null || body === null) continue;
      const author = isRecord(raw.author) ? readString(raw.author.login) : null;
      const resolvedThread = rootFetched && index === 0 ? "root" : "reply";
      comments.push({
        id,
        body,
        ...(reviewThreadId ? { reviewThreadId } : {}),
        ...(threadResolved ? { resolvedThread } : {}),
        path: readString(raw.path),
        line: readNumber(raw.line),
        user: { login: author },
      });
    }
  }
  return comments;
}

function reviewsFromPrNode(value: Record<string, unknown>): ReviewEntry[] {
  return connectionNodes(value.reviews).flatMap((raw): ReviewEntry[] => {
    if (!isRecord(raw)) return [];
    const author = isRecord(raw.author) ? readString(raw.author.login) : null;
    return [
      {
        id: readNumber(raw.databaseId),
        state: readString(raw.state),
        body: readString(raw.body),
        user: { login: author },
      },
    ];
  });
}

function botLaneState(body: string): LaneState | null {
  if (!isStateBody(body)) return null;
  try {
    return readStateBody(body);
  } catch {
    return null;
  }
}

function hasBotLaneState(node: Record<string, unknown>): boolean {
  return connectionNodes(node.comments).some(
    (raw) =>
      isRecord(raw) &&
      isRecord(raw.author) &&
      raw.author.__typename === "Bot" &&
      typeof raw.body === "string" &&
      isStateBody(raw.body),
  );
}

type LaneActors = Partial<Record<LaneState["lane"], string>>;
const REVIEW_LANES: readonly LaneState["lane"][] = ["code", "browser"];
let laneActorsFailureLogged = false;
// Fail closed per lane: a lane without its App, another host, or a repo outside the App
// config ignores that lane's states. Logs once per failure streak.
async function resolveLaneActors(
  host: string,
  repo: string,
  dataDir: string,
  projectId: string,
  sourceId: string,
): Promise<LaneActors> {
  if (host.toLowerCase() !== REVIEW_APP_HOST) return {};
  const actors: LaneActors = {};
  const failures: string[] = [];
  const settled = await Promise.allSettled(REVIEW_LANES.map((lane) => reviewLaneActor(lane, repo)));
  settled.forEach((result, index) => {
    const lane = REVIEW_LANES[index];
    if (!lane) return;
    if (result.status === "rejected") {
      const reason: unknown = result.reason;
      failures.push(`${lane}: ${reason instanceof Error ? reason.message : String(reason)}`);
    } else if (result.value) actors[lane] = result.value;
  });
  if (failures.length === 0) laneActorsFailureLogged = false;
  else if (!laneActorsFailureLogged) {
    laneActorsFailureLogged = true;
    logSpurEvent(dataDir, {
      event: "source.review_lanes.unavailable",
      level: "warn",
      projectId,
      sourceId,
      message: `Review lane Apps unavailable; their lane BLOCKED verdicts ignored: ${failures.join("; ")}`,
    });
  }
  return actors;
}

const LANE_VERDICT_PREFIX = "lane-verdict:";
/** Snapshot/batch key of a review lane BLOCKED verdict; delivered to the PR owner only. */
export function isLaneVerdictKey(key: string): boolean {
  return key.startsWith(LANE_VERDICT_PREFIX);
}

function issueCommentsFromPrNode(
  value: Record<string, unknown>,
  acceptsLaneState: (state: LaneState, author: string | null) => boolean,
): IssueComment[] {
  const comments: IssueComment[] = [];
  // Per lane: first comment of the trailing run of equal verdicts. A rerun that
  // republishes the same verdict keeps that comment, so it never re-wakes.
  const laneRuns = new Map<LaneState["lane"], { verdict: string; comment: IssueComment }>();
  const nodes = connectionNodes(value.comments)
    .filter(isRecord)
    .sort((a, b) => (readNumber(a.databaseId) ?? 0) - (readNumber(b.databaseId) ?? 0));
  for (const raw of nodes) {
    const id = readNumber(raw.databaseId);
    const body = readString(raw.body);
    if (id === null || body === null) continue;
    const author = isRecord(raw.author) ? readString(raw.author.login) : null;
    const comment = { id, body, user: { login: author } };
    // GitHub App and Actions posts (`__typename: "Bot"`) are status chatter, not
    // PR feedback; dropping them keeps them from waking the bound session. Only a
    // review lane BLOCKED verdict has no native review and must reach the owner.
    if (isRecord(raw.author) && raw.author.__typename === "Bot") {
      const state = botLaneState(body);
      // PENDING opens every rerun; only final verdicts form runs.
      if (!state || state.status === "PENDING" || !acceptsLaneState(state, author)) continue;
      const verdict = JSON.stringify([state.H, state.B, state.status, state.feedback ?? null]);
      if (laneRuns.get(state.lane)?.verdict !== verdict)
        laneRuns.set(state.lane, { verdict, comment: { ...comment, laneState: state } });
      continue;
    }
    comments.push(comment);
  }
  for (const run of laneRuns.values()) {
    if (run.comment.laneState?.status === "BLOCKED") comments.push(run.comment);
  }
  return comments;
}

// Logins with a PENDING review request on the PR, lowercased for comparison.
// GitHub clears a reviewer's request when that reviewer submits a review and
// re-adds it on a re-request, so presence in this set is the whole signal: the
// snapshot diff turns each new appearance into one emit.
function requestedReviewerLoginsFromPrNode(value: Record<string, unknown>): Set<string> {
  const logins = new Set<string>();
  for (const raw of connectionNodes(value.reviewRequests)) {
    if (!isRecord(raw) || !isRecord(raw.requestedReviewer)) continue;
    const login = readString(raw.requestedReviewer.login);
    if (login) logins.add(login.toLowerCase());
  }
  return logins;
}

// One signal per timeline label event, keyed by the event id: presence would
// miss a remove plus re-add inside one poll window.
function labelSignalsFromPrNode(value: Record<string, unknown>): ReviewSignal[] {
  const signals: ReviewSignal[] = [];
  for (const raw of connectionNodes(value.timelineItems)) {
    if (!isRecord(raw)) continue;
    const kind =
      raw.__typename === "LabeledEvent"
        ? "label_added"
        : raw.__typename === "UnlabeledEvent"
          ? "label_removed"
          : null;
    const id = readString(raw.id);
    const label = isRecord(raw.label) ? readString(raw.label.name) : "";
    if (!kind || !id || !label) continue;
    const key = `${kind}:${id}`;
    signals.push({
      key,
      kind,
      label,
      text: `Label ${label} ${kind === "label_added" ? "added" : "removed"}.`,
      changeKey: id,
      revision: id,
    });
  }
  return signals;
}

function summaryAndNode(
  value: unknown,
): { summary: GitHubPrStatusSummary; node: Record<string, unknown> } | null {
  if (!isRecord(value)) return null;
  const checks = checksFromPrNode(value);
  // Current base branch tip, not PullRequest.baseRefOid: that one lags at the
  // merge-base, so a base-only push would never change the conflict key.
  const baseTip =
    isRecord(value.baseRef) && isRecord(value.baseRef.target)
      ? readString(value.baseRef.target.oid)
      : undefined;
  const summary = readPrStatusSummary({
    ...value,
    statusCheckRollup: checks,
    baseRefOid: baseTip,
  });
  return summary ? { summary, node: value } : null;
}

function selectSummaryAndNode(value: unknown, bound: boolean) {
  if (bound) return summaryAndNode(value);
  const candidates = connectionNodes(value)
    .map(summaryAndNode)
    .filter((entry) => entry !== null);
  const selected = selectPrSummary(candidates.map((entry) => entry.summary));
  return selected
    ? (candidates.find((entry) => entry.summary.number === selected.number) ?? null)
    : null;
}

function isValidUnboundConnection(value: unknown): boolean {
  if (!isRecord(value) || !Array.isArray(value.nodes)) return false;
  return value.nodes.every((node) => summaryAndNode(node) !== null);
}
export async function resolvePrSummary(
  worktreePath: string,
  branch: string,
): Promise<GitHubPrStatusSummary | null> {
  const raw = await gh(
    worktreePath,
    "pr",
    "list",
    "--head",
    branch,
    "--state",
    "all",
    "--json",
    "number,title,url,reviewDecision,mergeable,mergeStateStatus,statusCheckRollup,state,isDraft,headRefOid,baseRefOid",
  );
  const parsed = parseJson(raw);
  const prs = Array.isArray(parsed)
    ? parsed.map(readPrStatusSummary).filter((pr) => pr !== null)
    : [];
  const pr = selectPrSummary(prs);
  if (!pr) return null;
  const rechecked = await recheckUnknownMergeable(worktreePath, pr);
  return {
    number: pr.number,
    title: pr.title,
    url: pr.url,
    reviewDecision: normalizeReviewDecision(pr.reviewDecision),
    repo: parseRepoFromUrl(pr.url),
    mergeable: rechecked.mergeable,
    mergeStateStatus: rechecked.mergeStateStatus,
    statusCheckRollupState: rechecked.statusCheckRollupState,
    draft: pr.draft,
    state: pr.state,
    headRefOid: pr.headRefOid,
    baseRefOid: pr.baseRefOid,
  };
}

function isMergeabilityUnknown(pr: Pick<GitHubPrStatusSummary, "mergeable" | "mergeStateStatus">) {
  return (
    normalizeReviewState(pr.mergeable) === "UNKNOWN" ||
    normalizeReviewState(pr.mergeStateStatus) === "UNKNOWN"
  );
}

// GitHub computes mergeability lazily: the list and batch reads can report
// UNKNOWN for a PR that has a conflict. A single `gh pr view` usually settles
// it. Still UNKNOWN (or a failed view) leaves the summary's own values; the
// next poll retries.
async function recheckUnknownMergeable(
  worktreePath: string,
  pr: GitHubPrStatusSummary,
): Promise<{ mergeable: string; mergeStateStatus: string; statusCheckRollupState: string }> {
  const result = {
    mergeable: pr.mergeable,
    mergeStateStatus: pr.mergeStateStatus,
    statusCheckRollupState: pr.statusCheckRollupState,
  };
  if (!isMergeabilityUnknown(pr)) return result;
  try {
    const rawView = await gh(
      worktreePath,
      "pr",
      "view",
      String(pr.number),
      "--json",
      "mergeable,mergeStateStatus,statusCheckRollup",
    );
    const view = parseJson(rawView);
    if (isRecord(view)) {
      const viewMergeable = readString(view.mergeable);
      const viewMergeStateStatus = readString(view.mergeStateStatus);
      if (viewMergeable) result.mergeable = viewMergeable;
      if (viewMergeStateStatus) result.mergeStateStatus = viewMergeStateStatus;
      const statusCheckRollupState = readRollupState(view.statusCheckRollup);
      if (statusCheckRollupState) result.statusCheckRollupState = statusCheckRollupState;
    }
  } catch {
    // Leave UNKNOWN; next poll retries.
  }
  return result;
}

export async function resolveBoundPrSummary(
  worktreePath: string,
  pr: SessionPrBinding,
): Promise<GitHubPrStatusSummary> {
  const raw = await gh(
    worktreePath,
    "pr",
    "view",
    String(pr.number),
    "--json",
    "number,title,url,reviewDecision,mergeable,mergeStateStatus,statusCheckRollup,state,isDraft,headRefOid,baseRefOid",
  );
  const summary = readPrStatusSummary(parseJson(raw));
  if (!summary) {
    throw new Error("invalid GitHub PR summary");
  }
  const url = summary.url || pr.url;
  return {
    number: summary.number,
    title: summary.title,
    url,
    reviewDecision: normalizeReviewDecision(summary.reviewDecision),
    repo: parseRepoFromUrl(url),
    mergeable: summary.mergeable,
    mergeStateStatus: summary.mergeStateStatus,
    statusCheckRollupState: summary.statusCheckRollupState,
    draft: summary.draft,
    state: summary.state,
    headRefOid: summary.headRefOid,
    baseRefOid: summary.baseRefOid,
  };
}

function reviewSignalsFromComments(
  comments: PullRequestReviewComment[],
  dataDir: string,
  projectId: string,
  sourceId: string,
  isOwnFeedback: (key: string, body: string) => boolean,
): ReviewSignal[] {
  const seen = readCommentSeenRegistry(dataDir, projectId, sourceId);
  const signals: ReviewSignal[] = [];
  for (const comment of comments) {
    if (isOwnFeedback(reviewCommentSeenKey(comment.id), comment.body)) continue;
    if (seen.has(reviewCommentSeenKey(comment.id))) continue;
    const author = comment.user?.login ?? "unknown";
    const location = comment.path
      ? ` on ${comment.path}${comment.line ? `:${comment.line}` : ""}`
      : "";
    const signal: ReviewSignalWithThreadTarget = {
      key: reviewCommentSeenKey(comment.id),
      kind: "comment",
      text: `New review comment from ${author}${location}: "${shortText(comment.body)}"`,
      // The line moves with every push; only a body edit is a new occurrence.
      revision: createHash("sha256").update(comment.body).digest("hex"),
      ...(comment.resolvedThread ? { resolvedThread: comment.resolvedThread } : {}),
      ...(comment.reviewThreadId
        ? {
            providerThreadTarget: {
              kind: "github-review-thread",
              threadId: comment.reviewThreadId,
            },
          }
        : {}),
    };
    signals.push(signal);
  }
  return signals;
}

function isSessionAuthor(body: string, sessionId: string): boolean {
  const footer = body
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .at(-1);
  return (
    footer === `[AI-generated, session: ${sessionId}]` ||
    footer === `Written by Spur · ${sessionId}`
  );
}

function reviewSummarySignalsFromReviews(
  reviews: ReviewEntry[],
  isOwnFeedback: (key: string, body: string) => boolean,
): ReviewSignal[] {
  const approvedIdentities = new Set<string>();
  const signals: ReviewSignal[] = [];
  for (const review of reviews) {
    const login = review.user?.login ?? null;
    if (isOwnFeedback(`review:${String(review.id ?? "")}`, review.body ?? "")) continue;
    // A review submitted as COMMENTED/CHANGES_REQUESTED with substance only in the
    // body (no inline comments) is otherwise invisible: it is not an issue comment,
    // not an inline review comment, and COMMENTED does not move reviewDecision. Surface
    // the body as a comment signal, deduped by review id through the persisted snapshot
    // (same path as inline review comments — never marked seen before delivery).
    //
    // Restricted to the two unsolicited-feedback states. APPROVED bodies are excluded
    // so the approval stays conveyed only by the baseline-suppressed `approved`
    // lifecycle signal; emitting a non-lifecycle `comment` for it would re-surface a
    // stale, pre-existing approval on a session's first poll. DISMISSED/PENDING are
    // excluded as not-actionable. State is kept out of the dedup-bearing text so a later
    // transition (e.g. dismissal) cannot re-fire the same review id.
    const body = typeof review.body === "string" ? review.body.trim() : "";
    if (body && REVIEW_BODY_FEEDBACK_STATES.has(normalizeReviewState(review.state))) {
      signals.push({
        key: `review:${String(review.id ?? "")}`,
        kind: "comment",
        text: `New review from ${login ?? "a former user"}: "${shortText(body)}"`,
      });
    }
    if (review.state === "APPROVED") {
      const identity = login ?? `deleted-user-${String(review.id ?? "")}`;
      if (approvedIdentities.has(identity)) continue;
      approvedIdentities.add(identity);
      signals.push({
        key: `approved:${identity}`,
        kind: "approved",
        text: `${login ?? "A former user"} approved this PR.`,
      });
    }
  }
  return signals;
}

function issueCommentSignalsFromComments(
  comments: IssueComment[],
  isOwnFeedback: (key: string, body: string) => boolean,
): ReviewSignal[] {
  // Dedup is handled by the persisted snapshot diff, not by marking comments seen
  // here. Recording seen at generation time dropped the comment from the next poll's
  // snapshot, so the trigger's retry prune() discarded it whenever the worker was busy
  // at first delivery — silently losing the comment. Mirror the inline-comment path.
  return comments
    .map((comment) => ({
      comment,
      key: `${comment.laneState ? LANE_VERDICT_PREFIX : "comment:"}${String(comment.id)}`,
    }))
    .filter(({ comment, key }) => !isOwnFeedback(key, comment.body))
    .map(({ comment, key }) => {
      const author = comment.user?.login ?? "unknown";
      return {
        key,
        kind: "comment",
        text: `New PR comment from ${author}: "${shortText(comment.body)}"`,
      };
    });
}

function parseSignalId(signal: ReviewSignal, prefix: string): string | null {
  if (!signal.key.startsWith(prefix)) return null;
  const id = signal.key.slice(prefix.length);
  return /^\d+$/.test(id) ? id : null;
}

function refreshableCommentSignal(signal: ReviewSignal): RefreshableCommentSignal | null {
  if (signal.kind !== "comment") return null;
  const issueCommentId =
    parseSignalId(signal, "comment:") ?? parseSignalId(signal, LANE_VERDICT_PREFIX);
  if (issueCommentId) return { kind: "issue-comment", id: issueCommentId, signal };
  const reviewCommentId = parseSignalId(signal, "review-comment:");
  if (reviewCommentId) return { kind: "review-comment", id: reviewCommentId, signal };
  const reviewId = parseSignalId(signal, "review:");
  if (reviewId) return { kind: "review", id: reviewId, signal };
  return null;
}

function isGithubNotFound(error: unknown): boolean {
  const text = extractGithubErrorText(error).toLowerCase();
  return /\bhttp 404\b/.test(text);
}

export function githubFeedbackIdentity(
  prUrl: string,
  prNumber: number,
  repo?: string,
): {
  hostname: string;
  repo: string;
} {
  const url = new URL(prUrl);
  const path = /^\/([^/]+)\/([^/]+)\/pull\/(\d+)\/?$/.exec(url.pathname);
  const slug = path ? `${path[1]}/${path[2]}`.toLowerCase() : "";
  if (
    !["http:", "https:"].includes(url.protocol) ||
    !url.hostname ||
    url.username ||
    url.password ||
    !path ||
    Number(path[3]) !== prNumber ||
    (repo !== undefined && repo.toLowerCase() !== slug)
  )
    throw new Error("Invalid GitHub feedback identity");
  return { hostname: url.hostname, repo: slug };
}

function liveIssueCommentSignal(signal: ReviewSignal, raw: unknown): ReviewSignal {
  if (!isRecord(raw) || typeof raw["body"] !== "string") {
    throw new Error("Invalid GitHub comment response");
  }
  const user = isRecord(raw["user"]) ? raw["user"] : null;
  const login = typeof user?.["login"] === "string" ? user["login"] : "unknown";
  return {
    ...signal,
    text: `New PR comment from ${login}: "${shortText(raw["body"])}"`,
  };
}

function liveReviewCommentSignal(signal: ReviewSignal, raw: unknown): ReviewSignal {
  if (
    !isRecord(raw) ||
    typeof raw["body"] !== "string" ||
    typeof raw["path"] !== "string" ||
    (raw["line"] !== null && typeof raw["line"] !== "number")
  ) {
    throw new Error("Invalid GitHub review comment response");
  }
  const user = isRecord(raw["user"]) ? raw["user"] : null;
  const login = typeof user?.["login"] === "string" ? user["login"] : "unknown";
  const path = raw["path"];
  const line = raw["line"];
  const location = path ? ` on ${path}${line ? `:${line}` : ""}` : "";
  return {
    ...signal,
    text: `New review comment from ${login}${location}: "${shortText(raw["body"])}"`,
  };
}

function liveReviewBodySignal(signal: ReviewSignal, raw: unknown): ReviewSignal | null {
  if (!isRecord(raw) || typeof raw["body"] !== "string" || typeof raw["state"] !== "string") {
    throw new Error("Invalid GitHub review response");
  }
  const body = raw["body"].trim();
  const state = raw["state"];
  if (!body || !REVIEW_BODY_FEEDBACK_STATES.has(normalizeReviewState(state))) return null;
  const user = isRecord(raw["user"]) ? raw["user"] : null;
  const login = typeof user?.["login"] === "string" ? user["login"] : null;
  return {
    ...signal,
    text: `New review from ${login ?? "a former user"}: "${shortText(body)}"`,
  };
}

async function refreshGitHubCommentSignal(
  hostname: string,
  repo: string,
  prNumber: number,
  cwd: string,
  refreshable: RefreshableCommentSignal,
): Promise<ReviewSignal | null> {
  const endpoint =
    refreshable.kind === "issue-comment"
      ? `repos/${repo}/issues/comments/${refreshable.id}`
      : refreshable.kind === "review-comment"
        ? `repos/${repo}/pulls/comments/${refreshable.id}`
        : `repos/${repo}/pulls/${prNumber}/reviews/${refreshable.id}`;
  try {
    const raw = parseJson(await gh(cwd, "api", endpoint, "--hostname", hostname, "--cache", "0s"));
    if (refreshable.kind === "issue-comment") {
      return liveIssueCommentSignal(refreshable.signal, raw);
    }
    if (refreshable.kind === "review-comment") {
      return liveReviewCommentSignal(refreshable.signal, raw);
    }
    return liveReviewBodySignal(refreshable.signal, raw);
  } catch (error) {
    if (isGithubNotFound(error)) return null;
    throw error;
  }
}

async function refreshSignals(
  input: RefreshReviewSignalsInput,
): Promise<ReviewSignalRefreshResult[]> {
  return Promise.all(
    input.signals.map(async (signal): Promise<ReviewSignalRefreshResult> => {
      try {
        const refreshable = refreshableCommentSignal(signal);
        if (!refreshable) throw new Error(`Cannot resolve GitHub comment signal ${signal.key}`);
        const live = await refreshGitHubCommentSignal(
          input.hostname,
          input.repo,
          input.prNumber,
          input.cwd,
          refreshable,
        );
        return live
          ? { status: "live", key: signal.key, signal: live }
          : { status: "deleted", key: signal.key };
      } catch (error) {
        return {
          status: "failed",
          key: signal.key,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }),
  );
}

/** Renders a source `selfMarker` template for one session; `{session}` is the only placeholder. */
export function renderSelfMarker(template: string, sessionId: string): string {
  return template.replaceAll("{session}", sessionId);
}

function hasUnquotedMarker(body: string, marker: string): boolean {
  let spanStart = 0;
  let lineStart = 0;
  while (lineStart < body.length) {
    let lineEnd = lineStart;
    while (lineEnd < body.length && body[lineEnd] !== "\r" && body[lineEnd] !== "\n") {
      lineEnd += 1;
    }
    const nextLine =
      body[lineEnd] === "\r" && body[lineEnd + 1] === "\n"
        ? lineEnd + 2
        : lineEnd < body.length
          ? lineEnd + 1
          : lineEnd;
    if (/^\s*>/.test(body.slice(lineStart, lineEnd))) {
      if (body.slice(spanStart, lineStart).includes(marker)) return true;
      spanStart = nextLine;
    }
    lineStart = nextLine;
  }
  return body.slice(spanStart).includes(marker);
}

function collectSignalsFromNode(
  session: SessionRecord,
  pr: GitHubPrStatusSummary,
  node: Record<string, unknown>,
  expectedHead: ExpectedHead,
  prHost: string,
  dataDir: string,
  projectId: string,
  sourceId: string,
  staged: GitHubStagedState,
  viewerLogin: string | null,
  laneActors: LaneActors,
  selfMarker?: string,
  ignoreChecks?: readonly string[],
): GitHubCollectedSignals {
  const headRepository = isRecord(node.headRepository)
    ? readString(node.headRepository.nameWithOwner)
    : null;
  const headParts = headRepository?.split("/");
  const matchingHead =
    expectedHead !== null &&
    expectedHead !== "unproven" &&
    expectedHead !== "superseded" &&
    expectedHead !== "unreadable" &&
    expectedHead.host.toLowerCase() === prHost.toLowerCase() &&
    headParts?.length === 2 &&
    headParts[0]?.toLowerCase() === expectedHead.owner.toLowerCase() &&
    headParts[1]?.toLowerCase() === expectedHead.name.toLowerCase();
  const ownsPr = !session.pr || matchingHead;
  const collect = (owns: boolean, target: GitHubStagedState): GitHubCollectedSignals =>
    collectSignalsForOwnership(
      session,
      pr,
      node,
      owns,
      dataDir,
      projectId,
      sourceId,
      target,
      viewerLogin,
      laneActors,
      selfMarker,
      ignoreChecks,
    );
  const collected = collect(ownsPr, staged);
  // Scratch staging: the second pass re-derives the same ignored feedback keys.
  const gatedIfOwned = (): Map<string, ReviewSignal> =>
    new Map(
      [...collect(true, { pagination: null, ignoredFeedback: [] }).snapshot].filter(([, signal]) =>
        isOwnerGatedSignal(signal),
      ),
    );
  if (expectedHead === "unproven" || expectedHead === "superseded") {
    return {
      ...collected,
      ownerGated: { signals: gatedIfOwned(), superseded: expectedHead === "superseded" },
    };
  }
  // Unowned: only a session still holding baselined signals asks for the second pass.
  return ownsPr
    ? collected
    : {
        ...collected,
        gatedIfOwned,
        ...(expectedHead === "unreadable" ? { pushUnreadable: true } : {}),
      };
}

function collectSignalsForOwnership(
  session: SessionRecord,
  pr: GitHubPrStatusSummary,
  node: Record<string, unknown>,
  ownsPr: boolean,
  dataDir: string,
  projectId: string,
  sourceId: string,
  staged: GitHubStagedState,
  viewerLogin: string | null,
  laneActors: LaneActors,
  selfMarker?: string,
  ignoreChecks?: readonly string[],
): GitHubCollectedSignals {
  const ignored = readIgnoredGitHubFeedback(dataDir, projectId, sourceId, session.id, pr.number);
  const newlyIgnored: string[] = [];
  const renderedMarker =
    selfMarker !== undefined ? renderSelfMarker(selfMarker, session.id) : undefined;
  const isOwnFeedback = (key: string, body: string): boolean => {
    if (key && ignored.has(key)) return true;
    const own =
      renderedMarker !== undefined
        ? hasUnquotedMarker(body, renderedMarker)
        : isSessionAuthor(body, session.id);
    if (own && key) {
      ignored.add(key);
      newlyIgnored.push(key);
    }
    return own;
  };
  const checks = checksFromPrNode(node);
  const reviews = reviewsFromPrNode(node);
  const currentReviewConnection = isRecord(node.latestOpinionatedReviews)
    ? node.latestOpinionatedReviews
    : null;
  const currentReviews = currentReviewConnection
    ? reviewsFromPrNode({ reviews: currentReviewConnection })
    : [];
  const currentReviewsComplete =
    currentReviewConnection &&
    isRecord(currentReviewConnection.pageInfo) &&
    currentReviewConnection.pageInfo.hasPreviousPage === false;
  const reviewSignals = reviewSignalsFromComments(
    reviewCommentsFromPrNode(node),
    dataDir,
    projectId,
    sourceId,
    isOwnFeedback,
  );
  // A lane verdict counts only from its designated lane App, for this PR at the
  // current head, on the head-branch session. B is not matched: the polled base
  // is the live base tip, which moves with main.
  const issueComments = issueCommentsFromPrNode(node, (state, author) => {
    if (!ownsPr || state.session === session.id || state.H !== pr.headRefOid) return false;
    if (state.repo.toLowerCase() !== pr.repo.toLowerCase() || state.pr !== pr.number) return false;
    // GraphQL reports an App author as its bare slug.
    return author !== null && laneActors[state.lane] === `${author}[bot]`;
  });
  const commentSignals = issueCommentSignalsFromComments(issueComments, isOwnFeedback);
  const approvalSignals =
    pr.state === "MERGED" || pr.state === "CLOSED"
      ? []
      : reviewSummarySignalsFromReviews(reviews, isOwnFeedback);
  const ciText =
    normalizeReviewState(pr.statusCheckRollupState) === "SUCCESS"
      ? null
      : summarizeFailingCi(checks, ignoreChecks);
  const currentChangeRequests = currentReviews
    .filter((review) => normalizeReviewState(review.state) === "CHANGES_REQUESTED")
    .map((review) =>
      isOwnFeedback(
        review.id === null || review.id === undefined ? "" : `review:${String(review.id)}`,
        review.body ?? "",
      ),
    );
  if (newlyIgnored.length > 0) {
    staged.ignoredFeedback.push({ sessionId: session.id, prNumber: pr.number, ids: newlyIgnored });
  }
  const snapshot = new Map<string, ReviewSignal>();
  // Terminal PRs are excluded for the same reason approvals are: closing a PR
  // does not clear its pending review requests, and a review on a dead PR is
  // not work.
  if (
    viewerLogin &&
    pr.state !== "MERGED" &&
    pr.state !== "CLOSED" &&
    requestedReviewerLoginsFromPrNode(node).has(viewerLogin.toLowerCase())
  ) {
    snapshot.set("review_requested", {
      key: "review_requested",
      kind: "review_requested",
      text: `Review requested from ${viewerLogin} on this PR.`,
    });
  }
  if (pr.state === "OPEN") {
    for (const signal of labelSignalsFromPrNode(node)) snapshot.set(signal.key, signal);
  }
  if (
    ownsPr &&
    pr.reviewDecision === "changes_requested" &&
    (!currentReviewsComplete ||
      !currentChangeRequests.includes(true) ||
      currentChangeRequests.includes(false))
  ) {
    snapshot.set("changes_requested", {
      key: "changes_requested",
      kind: "changes_requested",
      text: "Changes requested in review.",
    });
  }
  if (ownsPr && ciText) {
    snapshot.set("ci_failed", {
      key: "ci_failed",
      kind: "ci_failed",
      text: ciText,
    });
  }
  if (ownsPr && hasMergeConflict(pr)) {
    snapshot.set("merge_conflict", {
      key: "merge_conflict",
      kind: "merge_conflict",
      text: "Merge conflicts are blocking this PR.",
    });
  } else if (
    ownsPr &&
    pr.state === "OPEN" &&
    !isMergeabilityUnknown(pr) &&
    normalizeReviewState(pr.mergeStateStatus) === "BEHIND"
  ) {
    snapshot.set("out_of_date", {
      key: "out_of_date",
      kind: "out_of_date",
      text: "PR branch is behind its base branch and must be updated before merge.",
    });
  }
  if (pr.draft === false) {
    snapshot.set("ready_for_review", {
      key: "ready_for_review",
      kind: "ready_for_review",
      text: "PR is ready for review.",
    });
  }
  if (pr.state === "MERGED") {
    const key = terminalSignalKey("merged", pr.number);
    snapshot.set(key, {
      key,
      kind: "merged",
      text: `PR #${pr.number} was merged.`,
    });
  } else if (pr.state === "CLOSED") {
    const key = terminalSignalKey("closed", pr.number);
    snapshot.set(key, {
      key,
      kind: "closed",
      text: `PR #${pr.number} was closed without merging.`,
    });
  }

  for (const signal of [...reviewSignals, ...commentSignals, ...approvalSignals]) {
    snapshot.set(signal.key, signal);
  }
  annotateChangeKeys(
    snapshot,
    pr,
    node,
    failingCiChecks(checks, ignoreChecks),
    reviews,
    issueComments,
  );

  return {
    data: {
      sessionId: session.id,
      repo: pr.repo,
      prUrl: pr.url,
      prNumber: pr.number,
      prTitle: pr.title,
      signals: [],
    },
    snapshot,
    ciActive: hasActiveChecks(checks),
    ciCheckFetchFailed: false,
    mergeableUnknown: isMergeabilityUnknown(pr) && !hasMergeConflict(pr),
    ownsPr,
    headRefOid: pr.headRefOid,
  };
}

// Thread key: newest comment id plus the resolved flag, so a new reply or a
// resolve flip moves it.
function reviewThreadChangeKeys(node: Record<string, unknown>): Map<string, string> {
  const keys = new Map<string, string>();
  for (const thread of connectionNodes(node.reviewThreads)) {
    if (!isRecord(thread)) continue;
    const id = readString(thread.id);
    const last = connectionNodes(thread.comments).at(-1);
    const lastId = isRecord(last) ? readNumber(last.databaseId) : null;
    if (id && lastId !== null) keys.set(id, `${lastId}:${thread.isResolved === true}`);
  }
  return keys;
}

// Until-change mute keys and occurrence identity per signal. Without a head
// commit id a signal carries none: its ping then offers no until-change mute.
function annotateChangeKeys(
  snapshot: Map<string, ReviewSignal>,
  pr: GitHubPrStatusSummary,
  node: Record<string, unknown>,
  failing: GitHubRunCheck[],
  reviews: ReviewEntry[],
  issueComments: IssueComment[],
): void {
  const head = pr.headRefOid;
  const base = pr.baseRefOid;
  const threadKeys = reviewThreadChangeKeys(node);
  const issueCommentIds = issueComments.map((comment) => comment.id);
  const reviewIds = reviews.flatMap((review) => (typeof review.id === "number" ? [review.id] : []));
  // Issue comment and review ids are separate id spaces: track each maximum.
  const latestCommentKey =
    issueCommentIds.length + reviewIds.length > 0
      ? `ic:${String(Math.max(0, ...issueCommentIds))}|rv:${String(Math.max(0, ...reviewIds))}`
      : undefined;
  for (const [key, signal] of snapshot) {
    let annotated: ReviewSignal = signal;
    if (signal.kind === "ci_failed") {
      if (head) {
        const checks = [...new Set(failing.map((check) => check.name))].sort();
        annotated = {
          ...signal,
          changeKey: head,
          revision: `${head}:${checks.join(",")}`,
          ciRun: { head, checks },
        };
      }
    } else if (signal.kind === "merge_conflict") {
      if (head && base) {
        annotated = { ...signal, changeKey: `${head}:${base}`, revision: `${head}:${base}` };
      }
    } else if (signal.kind === "out_of_date") {
      if (head) annotated = { ...signal, changeKey: head, revision: head };
    } else if (signal.kind === "comment") {
      const target = signal.providerThreadTarget;
      const changeKey =
        target?.kind === "github-review-thread"
          ? threadKeys.get(target.threadId)
          : latestCommentKey;
      if (changeKey !== undefined) annotated = { ...signal, changeKey };
    } else if (signal.kind === "label_added" || signal.kind === "label_removed") {
      // Keeps the event id set at collection: a new label event lifts any until-change mute.
    } else if (signal.kind !== "merged" && signal.kind !== "closed" && head) {
      annotated = { ...signal, changeKey: head };
    }
    if (annotated !== signal) snapshot.set(key, annotated);
  }
}

function parseRepoName(repo: string): { owner: string; name: string } | null {
  const [owner, name, extra] = repo.split("/");
  return owner && name && extra === undefined ? { owner, name } : null;
}

function boundRepoSlug(session: SessionRecord): PrRepoSlug | null {
  if (!session.pr) return null;
  const repo = parseRepoName(session.pr.repo);
  if (!repo) return null;
  try {
    return { host: new URL(session.pr.url).hostname.toLowerCase(), ...repo };
  } catch {
    return { host: "github.com", ...repo };
  }
}

async function targetForSession(session: SessionRecord): Promise<GitHubBatchTarget | null> {
  if (session.pr) {
    const slug = boundRepoSlug(session);
    return slug ? { session, slug, branch: null, number: session.pr.number } : null;
  }
  const slug = await resolvePrLookupRepo(session.worktreePath);
  if (!slug) return null;
  return {
    session,
    slug,
    branch: session.branch,
    number: null,
  };
}

function settleTargetLookup(target: GitHubBatchTarget, outcome: PrLookupOutcome): void {
  target.lookupClaim?.settle(outcome);
}

function readGraphqlEnvelope(raw: string): Record<string, unknown> | null {
  const parsed = parseJson(raw);
  return isRecord(parsed) ? parsed : null;
}

function graphqlEnvelopeFromError(error: unknown): Record<string, unknown> | null {
  if (!isRecord(error) || typeof error.stdout !== "string") return null;
  return readGraphqlEnvelope(error.stdout);
}

async function requestGraphqlEnvelope(
  cwd: string,
  args: string[],
): Promise<Record<string, unknown>> {
  const requestedAtMs = Date.now();
  let envelope: Record<string, unknown> | null;
  try {
    envelope = readGraphqlEnvelope(await gh(cwd, ...args));
  } catch (error) {
    envelope = graphqlEnvelopeFromError(error);
    if (!envelope) {
      recordGraphqlBudgetFromEnvelope(null, requestedAtMs);
      throw error;
    }
  }
  if (!envelope) {
    recordGraphqlBudgetFromEnvelope(null, requestedAtMs);
    throw new Error("invalid GitHub GraphQL response");
  }
  recordGraphqlBudgetFromEnvelope(envelope, requestedAtMs);
  return envelope;
}

function assertGraphqlEnvelopeSucceeded(envelope: Record<string, unknown>, context: string): void {
  if (Array.isArray(envelope.errors) && envelope.errors.length > 0) {
    throw new Error(`${context} returned GraphQL errors`);
  }
}

const GITHUB_CI_PR_REFS = "state mergeable headRefOid baseRefOid baseRefName";
const GITHUB_CI_MERGE_REFS = "oid parents(first:2){totalCount nodes{oid}}";

function ciCheckPageFields(before = ""): string {
  return `statusCheckRollup{contexts(last:100${before}){totalCount nodes{${GITHUB_CHECK_CONTEXT_FIELDS}} pageInfo{hasPreviousPage startCursor}}}`;
}

function readCiCheckPage(
  commit: Record<string, unknown>,
): { count: number; nodes: unknown[]; before: string | null } | null {
  if (commit.statusCheckRollup === null) return { count: 0, nodes: [], before: null };
  const rollup = commit.statusCheckRollup;
  const contexts = isRecord(rollup) ? rollup.contexts : null;
  if (!isRecord(contexts) || !isRecord(contexts.pageInfo) || !Array.isArray(contexts.nodes))
    return null;
  const count = readNumber(contexts.totalCount);
  const hasPrevious = contexts.pageInfo.hasPreviousPage;
  const before = hasPrevious === true ? readString(contexts.pageInfo.startCursor) : null;
  if (
    count === null ||
    !Number.isSafeInteger(count) ||
    count < contexts.nodes.length ||
    typeof hasPrevious !== "boolean" ||
    (hasPrevious && (!before || contexts.nodes.length === 0))
  )
    return null;
  return { count, nodes: contexts.nodes, before };
}

function readCiPrRefs(pr: unknown) {
  if (!isRecord(pr) || pr.state !== "OPEN" || pr.mergeable !== "MERGEABLE") return null;
  const head = readString(pr.headRefOid);
  const base = readString(pr.baseRefName);
  const baseOid = readString(pr.baseRefOid);
  const merge = pr.potentialMergeCommit;
  if (!head || !base || !baseOid || !isRecord(merge)) return null;
  const mergeOid = readString(merge.oid);
  const parents = connectionNodes(merge.parents);
  if (
    !mergeOid ||
    !isRecord(merge.parents) ||
    merge.parents.totalCount !== 2 ||
    parents.length !== 2 ||
    !isRecord(parents[0]) ||
    !isRecord(parents[1]) ||
    parents[0].oid !== baseOid ||
    parents[1].oid !== head
  )
    return null;
  return { pr, head, base, baseOid, merge, mergeOid };
}

function sameCiPrRefs(
  before: NonNullable<ReturnType<typeof readCiPrRefs>>,
  after: ReturnType<typeof readCiPrRefs>,
): after is NonNullable<ReturnType<typeof readCiPrRefs>> {
  return (
    after?.head === before.head &&
    after.base === before.base &&
    after.baseOid === before.baseOid &&
    after.mergeOid === before.mergeOid
  );
}

/** Read CI independently of the ordinary PR feedback polling budget lock. */
export async function readGitHubCiObservation(
  cwd: string,
  { prUrl, repo, prNumber }: Pick<ReviewEventData, "prUrl" | "repo" | "prNumber">,
  { policies, signal }: { policies?: GitHubCiPolicyCache; signal?: AbortSignal } = {},
): Promise<GitHubCiObservation | null> {
  const repoName = repo ? parseRepoName(repo) : null;
  if (!prUrl || !repoName || !Number.isSafeInteger(prNumber) || prNumber < 1) return null;
  try {
    const url = new URL(prUrl);
    const { owner, name } = repoName;
    if (
      url.pathname.replace(/\/$/, "").toLowerCase() !==
      `/${owner}/${name}/pull/${prNumber}`.toLowerCase()
    )
      return null;
    const slug = { host: url.hostname.toLowerCase(), owner, name };
    const variables = ["-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${prNumber}`];
    const request = async (query: string, extra: string[] = []) => {
      if (signal?.aborted || pollBudgetState().blocked) return null;
      const envelope = await requestGraphqlEnvelope(cwd, [
        "api",
        "--hostname",
        slug.host,
        "graphql",
        "-f",
        `query=${query}`,
        ...variables,
        ...extra,
      ]);
      assertGraphqlEnvelopeSucceeded(envelope, "GitHub CI observation");
      const repository = isRecord(envelope.data) ? envelope.data.r : null;
      return isRecord(repository) ? repository : null;
    };
    const initial = readCiPrRefs(
      (
        await request(
          `query GitHubCiObservationRefs($owner:String!,$name:String!,$number:Int!){rateLimit{cost remaining resetAt} r:repository(owner:$owner,name:$name){pullRequest(number:$number){${GITHUB_CI_PR_REFS} potentialMergeCommit{${GITHUB_CI_MERGE_REFS}}}}}`,
        )
      )?.pullRequest,
    );
    if (!initial) return null;
    const policyKey = JSON.stringify([slug.host, `${owner}/${name}`.toLowerCase(), initial.base]);
    let policy = policies?.get(policyKey);
    if (!policy) {
      policy = readGitHubRequiredChecks(cwd, slug, initial.base, signal);
      policies?.set(policyKey, policy);
    }
    const required = await policy;
    if (!required?.length) return null;

    // Sample checks after the policy requests so a slow policy read cannot stale them.
    const repository = await request(
      `query GitHubCiObservation($owner:String!,$name:String!,$number:Int!){rateLimit{cost remaining resetAt} r:repository(owner:$owner,name:$name){pullRequest(number:$number){${GITHUB_CI_PR_REFS} potentialMergeCommit{${GITHUB_CI_MERGE_REFS} ${ciCheckPageFields()}} commits(last:1){nodes{commit{oid ${ciCheckPageFields()}}}}}}}`,
    );
    const refs = readCiPrRefs(repository?.pullRequest);
    if (!sameCiPrRefs(initial, refs)) return null;
    const mergePage = readCiCheckPage(refs.merge);
    if (!mergePage) return null;
    const useHead = mergePage.count === 0;
    const oid = useHead ? refs.head : refs.mergeOid;
    const commit = useHead ? lastPrCommit(refs.pr) : refs.merge;
    if (commit?.oid !== oid) return null;
    const page = useHead ? readCiCheckPage(commit) : mergePage;
    if (!page) return null;
    const nodes = [...page.nodes];
    const cursors = new Set<string>();
    let before = page.before;
    while (before !== null) {
      if (
        cursors.has(before) ||
        cursors.size >= GITHUB_REVIEW_PAGINATION_REQUEST_BUDGET ||
        nodes.length >= page.count
      )
        return null;
      cursors.add(before);
      const result = await request(
        `query GitHubCiObservationPage($owner:String!,$name:String!,$number:Int!,$oid:GitObjectID!,$before:String!){rateLimit{cost remaining resetAt} r:repository(owner:$owner,name:$name){pullRequest(number:$number){${GITHUB_CI_PR_REFS} potentialMergeCommit{${GITHUB_CI_MERGE_REFS} statusCheckRollup{contexts(first:1){totalCount}}}} commit:object(oid:$oid){... on Commit{oid ${ciCheckPageFields(",before:$before")}}}}}`,
        ["-f", `oid=${oid}`, "-f", `before=${before}`],
      );
      const current = readCiPrRefs(result?.pullRequest);
      const rollup = current?.merge.statusCheckRollup;
      const mergeCount =
        rollup === null
          ? 0
          : isRecord(rollup) && isRecord(rollup.contexts)
            ? rollup.contexts.totalCount
            : null;
      if (
        !sameCiPrRefs(refs, current) ||
        mergeCount !== mergePage.count ||
        !isRecord(result?.commit) ||
        result.commit.oid !== oid
      )
        return null;
      const next = readCiCheckPage(result.commit);
      if (!next || next.count !== page.count) return null;
      nodes.push(...next.nodes);
      before = next.before;
    }
    const checks = checksFromContexts(nodes);
    if (
      nodes.length !== page.count ||
      checks.length !== nodes.length ||
      checks.some((check) => !check.nodeId) ||
      new Set(checks.map((check) => check.nodeId)).size !== nodes.length ||
      signal?.aborted
    )
      return null;
    return observeGitHubCi(refs.head, checks, required);
  } catch {
    // Incomplete CI evidence must never interrupt ordinary PR feedback.
    return null;
  }
}

async function readGitHubRequiredChecks(
  cwd: string,
  { host, owner, name }: PrRepoSlug,
  base: string,
  signal?: AbortSignal,
): Promise<GitHubRequiredCheck[] | null> {
  try {
    if (signal?.aborted || pollBudgetState().blocked) return null;
    const pages = parseJson(
      await gh(
        cwd,
        "api",
        "--hostname",
        host,
        "--method",
        "GET",
        "--paginate",
        "--slurp",
        `repos/${owner}/${name}/rules/branches/${encodeURIComponent(base)}`,
      ),
    );
    if (!Array.isArray(pages) || pages.length === 0) return null;
    const required: GitHubRequiredCheck[] = [];
    for (const page of pages) {
      if (!Array.isArray(page)) return null;
      for (const rule of page) {
        if (!isRecord(rule) || typeof rule.type !== "string") return null;
        // Required workflow rules can block a PR independently of named checks.
        if (rule.type === "workflows") return null;
        if (rule.type !== "required_status_checks") continue;
        const checks = isRecord(rule.parameters) ? rule.parameters.required_status_checks : null;
        if (!Array.isArray(checks)) return null;
        for (const check of checks) {
          if (!isRecord(check) || typeof check.context !== "string" || !check.context) return null;
          const id = check.integration_id;
          const anyApp = id === undefined || id === null || id === -1;
          const appId = anyApp ? null : readNumber(id);
          if (!anyApp && (appId === null || !Number.isSafeInteger(appId) || appId <= 0))
            return null;
          required.push({ name: check.context, appId });
        }
      }
    }

    if (signal?.aborted || pollBudgetState().blocked) return null;
    const envelope = await requestGraphqlEnvelope(cwd, [
      "api",
      "--hostname",
      host,
      "graphql",
      "-f",
      "query=query($owner:String!,$name:String!,$ref:String!){rateLimit{cost remaining resetAt} r:repository(owner:$owner,name:$name){ref(qualifiedName:$ref){branchProtectionRule{requiresStatusChecks requiredStatusChecks{context app{databaseId}}}}}}",
      "-f",
      `owner=${owner}`,
      "-f",
      `name=${name}`,
      "-f",
      `ref=refs/heads/${base}`,
    ]);
    assertGraphqlEnvelopeSucceeded(envelope, "GitHub required status checks");
    const repository = isRecord(envelope.data) ? envelope.data.r : null;
    const ref = isRecord(repository) ? repository.ref : null;
    if (!isRecord(ref)) return null;
    const rule = ref.branchProtectionRule;
    if (rule === null) return required;
    if (!isRecord(rule) || typeof rule.requiresStatusChecks !== "boolean") return null;
    if (!rule.requiresStatusChecks) return required;
    if (!Array.isArray(rule.requiredStatusChecks) || rule.requiredStatusChecks.length === 0)
      return null;
    for (const check of rule.requiredStatusChecks) {
      if (!isRecord(check) || typeof check.context !== "string" || !check.context) return null;
      const appId = isRecord(check.app) ? readNumber(check.app.databaseId) : null;
      if (check.app !== null && (appId === null || !Number.isSafeInteger(appId) || appId <= 0))
        return null;
      required.push({ name: check.context, appId });
    }
    return required;
  } catch {
    // Required policy is optional evidence for this event only.
    return null;
  }
}

function observeGitHubCi(
  head: string,
  checks: GitHubRunCheck[],
  required: GitHubRequiredCheck[],
): GitHubCiObservation | null {
  if (required.length === 0) return null;
  const latest = latestChecksByName(checks);
  const provenance = new Set<string>();
  let waiting = false;
  let green = true;
  for (const { name, appId } of required) {
    const named = latest.filter((check) => check.name === name);
    // StatusContext exposes a creator and isRequired, but neither proves the producing App.
    if (appId !== null && named.some((check) => check.appId === undefined)) return null;
    const matches = named.filter((check) => appId === null || check.appId === appId);
    if (matches.length === 0) {
      waiting = true;
      green = false;
    }
    for (const check of matches) {
      const state = normalizeReviewState(check.conclusion ?? check.state);
      if (state !== "SUCCESS") {
        green = false;
        if (FAILING_GITHUB_CI_STATES.has(state) || PENDING_GITHUB_CI_STATES.has(state))
          waiting = true;
        continue;
      }
      if (check.producer?.kind === "check_run") provenance.add(`suite:${check.producer.suiteId}`);
      else if (check.nodeId) provenance.add(check.nodeId);
    }
  }
  if (green)
    return {
      head,
      revision: JSON.stringify([head, ...[...provenance].sort()]),
    };
  return waiting ? { head, revision: null } : null;
}

function graphqlEnvelopeErrorMessage(errors: unknown): string {
  if (!Array.isArray(errors)) return "GitHub review batch returned GraphQL errors";
  const messages = errors.flatMap((error) =>
    isRecord(error) && typeof error.message === "string" ? [error.message] : [],
  );
  return messages.length > 0 ? messages.join("; ") : "GitHub review batch returned GraphQL errors";
}

interface ReviewThreadPage {
  thread: Record<string, unknown>;
  id: string;
  pullRequestId: string;
  before: string;
}

interface PullRequestThreadPage {
  pullRequest: Record<string, unknown>;
  id: string;
  before: string;
}

const REVIEW_THREAD_CURSOR_PREFIX = "review-thread:";

function reviewThreadCursorKey(pullRequestId: string, threadId: string): string {
  return `${REVIEW_THREAD_CURSOR_PREFIX}${encodeURIComponent(pullRequestId)}:${encodeURIComponent(threadId)}`;
}

function parseReviewThreadCursorKey(
  key: string,
): { pullRequestId: string; threadId: string } | null {
  if (!key.startsWith(REVIEW_THREAD_CURSOR_PREFIX)) return null;
  const parts = key.slice(REVIEW_THREAD_CURSOR_PREFIX.length).split(":");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  try {
    return {
      pullRequestId: decodeURIComponent(parts[0]),
      threadId: decodeURIComponent(parts[1]),
    };
  } catch {
    return null;
  }
}

function pullRequestThreadPageToFetch(
  pullRequest: Record<string, unknown>,
  resumeBefore?: string,
): PullRequestThreadPage | null {
  const id = readString(pullRequest.id);
  const threads = isRecord(pullRequest.reviewThreads) ? pullRequest.reviewThreads : null;
  const pageInfo = threads && isRecord(threads.pageInfo) ? threads.pageInfo : null;
  const before = resumeBefore ?? (pageInfo ? readString(pageInfo.startCursor) : null);
  if (!id || !threads || pageInfo?.hasPreviousPage !== true || !before) return null;
  return { pullRequest, id, before };
}

async function paginateReviewThreads(
  targets: GitHubBatchTarget[],
  aliases: GitHubBatchAlias[],
  repository: Record<string, unknown>,
  cursors: Map<string, string>,
  failures: Map<string, string>,
  cwd: string,
): Promise<void> {
  const resumedPullRequests = new Set(
    [...cursors.keys()].filter((key) => key.startsWith("pull-request:")),
  );
  const pullRequestsWithResumedThreads = new Set(
    [...cursors.keys()].flatMap((key) => {
      const parsed = parseReviewThreadCursorKey(key);
      return parsed ? [parsed.pullRequestId] : [];
    }),
  );
  const pending = aliases.flatMap(({ alias, target }) => {
    const selected = selectSummaryAndNode(repository[alias], target.number !== null);
    if (!selected) return [];
    const id = readString(selected.node.id);
    const cursorKey = id ? `pull-request:${id}` : "";
    if (id && !cursors.has(cursorKey) && pullRequestsWithResumedThreads.has(id)) return [];
    const page = pullRequestThreadPageToFetch(
      selected.node,
      cursorKey ? cursors.get(cursorKey) : undefined,
    );
    return page ? [page] : [];
  });
  pending.sort(
    (left, right) =>
      Number(resumedPullRequests.has(`pull-request:${right.id}`)) -
      Number(resumedPullRequests.has(`pull-request:${left.id}`)),
  );
  for (const page of pending) cursors.set(`pull-request:${page.id}`, page.before);
  let requests = 0;
  let nodes = 0;
  const aliasesPerRequest = Math.floor(
    GITHUB_GRAPHQL_NODE_LIMIT / GITHUB_REVIEW_THREAD_PAGE_NODE_BUDGET,
  );
  while (pending.length > 0) {
    if (
      pollBudgetState().blocked ||
      requests >= GITHUB_REVIEW_PAGINATION_REQUEST_BUDGET ||
      nodes + GITHUB_REVIEW_THREAD_PAGE_NODE_BUDGET > GITHUB_REVIEW_PAGINATION_NODE_BUDGET
    ) {
      break;
    }
    const remainingPages = Math.floor(
      (GITHUB_REVIEW_PAGINATION_NODE_BUDGET - nodes) / GITHUB_REVIEW_THREAD_PAGE_NODE_BUDGET,
    );
    const pages = pending.splice(0, Math.min(pending.length, aliasesPerRequest, remainingPages));
    const declarations: string[] = [];
    const fields: string[] = [];
    const args = ["api", "--hostname", targets[0]?.slug.host ?? "", "graphql"];
    for (const [index, page] of pages.entries()) {
      declarations.push(`$id${index}:ID!`, `$before${index}:String!`);
      fields.push(
        `p${index}:node(id:$id${index}){... on PullRequest{reviewThreads(last:100,before:$before${index}){nodes{${GITHUB_REVIEW_THREAD_FIELDS}} pageInfo{hasPreviousPage startCursor}}}}`,
      );
      args.push("-f", `id${index}=${page.id}`, "-f", `before${index}=${page.before}`);
    }
    const query = `query(${declarations.join(",")}){rateLimit{cost remaining resetAt} ${fields.join(" ")}}`;
    args.splice(4, 0, "-f", `query=${query}`);
    try {
      const envelope = await requestGraphqlEnvelope(cwd, args);
      assertGraphqlEnvelopeSucceeded(envelope, "GitHub review thread pagination");
      const data = isRecord(envelope.data) ? envelope.data : null;
      if (!data) throw new Error("invalid GitHub review thread pagination response");
      requests += 1;
      nodes += pages.length * GITHUB_REVIEW_THREAD_PAGE_NODE_BUDGET;
      for (const [index, page] of pages.entries()) {
        const value = data[`p${index}`];
        const threads =
          isRecord(value) && isRecord(value.reviewThreads) ? value.reviewThreads : null;
        const currentThreads = isRecord(page.pullRequest.reviewThreads)
          ? page.pullRequest.reviewThreads
          : null;
        if (!threads || !currentThreads) throw new Error("invalid GitHub review thread page");
        currentThreads.nodes = [...connectionNodes(threads), ...connectionNodes(currentThreads)];
        currentThreads.pageInfo = threads.pageInfo;
        const nextPage = pullRequestThreadPageToFetch({ id: page.id, reviewThreads: threads });
        const key = `pull-request:${page.id}`;
        if (nextPage) {
          const next = { ...nextPage, pullRequest: page.pullRequest };
          cursors.set(key, next.before);
          pending.push(next);
        } else {
          cursors.delete(key);
        }
      }
    } catch (error) {
      // One pagination request failure is attributed only to the pull requests it
      // was fetching, not the whole batch. cursors already persisted their pre-request
      // position above, so the next cycle resumes from the same page.
      const cause = classifyGhBatchFailure(error);
      for (const page of pages) failures.set(page.id, cause);
      break;
    }
  }
}

function threadPageToFetch(
  thread: Record<string, unknown>,
  seen: ReadonlySet<string>,
  pullRequestId: string,
  resumeBefore?: string,
): ReviewThreadPage | null {
  const id = readString(thread.id);
  const comments = isRecord(thread.comments) ? thread.comments : null;
  const pageInfo = comments && isRecord(comments.pageInfo) ? comments.pageInfo : null;
  const before = resumeBefore ?? (pageInfo ? readString(pageInfo.startCursor) : null);
  if (!id || !comments || pageInfo?.hasPreviousPage !== true || !before) return null;
  const reachedSeenComment = connectionNodes(comments).some((raw) => {
    if (!isRecord(raw)) return false;
    const databaseId = readNumber(raw.databaseId);
    return databaseId !== null && seen.has(reviewCommentSeenKey(databaseId));
  });
  return reachedSeenComment && resumeBefore === undefined
    ? null
    : {
        thread,
        id,
        pullRequestId,
        before,
      };
}

async function paginateReviewThreadComments(
  targets: GitHubBatchTarget[],
  aliases: GitHubBatchAlias[],
  repository: Record<string, unknown>,
  dataDir: string,
  projectId: string,
  sourceId: string,
  cursors: Map<string, string>,
  failures: Map<string, string>,
  cwd: string,
): Promise<void> {
  const seen = readCommentSeenRegistry(dataDir, projectId, sourceId);
  const pullRequests = new Map<string, Record<string, unknown>>();
  for (const { alias, target } of aliases) {
    const selected = selectSummaryAndNode(repository[alias], target.number !== null);
    if (!selected) continue;
    const id = readString(selected.node.id);
    if (id) pullRequests.set(id, selected.node);
  }
  for (const [key, before] of cursors) {
    const persisted = parseReviewThreadCursorKey(key);
    if (!persisted) continue;
    const pullRequest = pullRequests.get(persisted.pullRequestId);
    if (!pullRequest) continue;
    const threads = isRecord(pullRequest.reviewThreads) ? pullRequest.reviewThreads : null;
    if (!threads) continue;
    const existing = connectionNodes(threads).some(
      (thread) => isRecord(thread) && readString(thread.id) === persisted.threadId,
    );
    if (existing) continue;
    threads.nodes = [
      ...connectionNodes(threads),
      {
        id: persisted.threadId,
        comments: {
          nodes: [],
          pageInfo: { hasPreviousPage: true, startCursor: before },
        },
      },
    ];
  }
  const pendingByKey = new Map<string, ReviewThreadPage>();
  for (const [pullRequestId, pullRequest] of pullRequests) {
    for (const raw of connectionNodes(pullRequest.reviewThreads)) {
      if (!isRecord(raw)) continue;
      const id = readString(raw.id);
      if (!id) continue;
      const cursorKey = reviewThreadCursorKey(pullRequestId, id);
      const legacyCursor = cursors.get(id);
      const resumeBefore = cursors.get(cursorKey) ?? legacyCursor;
      const page = threadPageToFetch(raw, seen, pullRequestId, resumeBefore);
      if (legacyCursor !== undefined) {
        cursors.delete(id);
        if (page) cursors.set(cursorKey, page.before);
      }
      if (page) pendingByKey.set(cursorKey, page);
    }
  }
  const resumedThreads = new Set(
    [...cursors.keys()].filter((key) => parseReviewThreadCursorKey(key) !== null),
  );
  const pending = [...pendingByKey.values()];
  pending.sort(
    (left, right) =>
      Number(resumedThreads.has(reviewThreadCursorKey(right.pullRequestId, right.id))) -
      Number(resumedThreads.has(reviewThreadCursorKey(left.pullRequestId, left.id))),
  );
  for (const page of pending) {
    cursors.set(reviewThreadCursorKey(page.pullRequestId, page.id), page.before);
  }
  let requests = 0;
  let nodes = 0;
  while (pending.length > 0) {
    if (
      pollBudgetState().blocked ||
      requests >= GITHUB_REVIEW_PAGINATION_REQUEST_BUDGET ||
      nodes + GITHUB_CONNECTION_PAGE_SIZE > GITHUB_REVIEW_PAGINATION_NODE_BUDGET
    ) {
      break;
    }
    const remainingNodePages = Math.floor(
      (GITHUB_REVIEW_PAGINATION_NODE_BUDGET - nodes) / GITHUB_CONNECTION_PAGE_SIZE,
    );
    const pageCount = Math.min(
      pending.length,
      GITHUB_REVIEW_PAGINATION_ALIASES_PER_REQUEST,
      remainingNodePages,
    );
    const pages = pending.splice(0, pageCount);
    const declarations: string[] = [];
    const fields: string[] = [];
    const args = ["api", "--hostname", targets[0]?.slug.host ?? "", "graphql"];
    for (const [index, page] of pages.entries()) {
      declarations.push(`$id${index}:ID!`, `$before${index}:String!`);
      fields.push(
        `t${index}:node(id:$id${index}){... on PullRequestReviewThread{isResolved comments(last:100,before:$before${index}){nodes{databaseId body path line author{login}} pageInfo{hasPreviousPage startCursor}}}}`,
      );
      args.push("-f", `id${index}=${page.id}`, "-f", `before${index}=${page.before}`);
    }
    const query = `query(${declarations.join(",")}){rateLimit{cost remaining resetAt} ${fields.join(" ")}}`;
    args.splice(4, 0, "-f", `query=${query}`);
    try {
      const envelope = await requestGraphqlEnvelope(cwd, args);
      assertGraphqlEnvelopeSucceeded(envelope, "GitHub review comment pagination");
      const data = isRecord(envelope.data) ? envelope.data : null;
      if (!data) throw new Error("invalid GitHub review comment pagination response");
      requests += 1;
      nodes += pages.length * GITHUB_CONNECTION_PAGE_SIZE;
      for (const [index, page] of pages.entries()) {
        const value = data[`t${index}`];
        const comments = isRecord(value) && isRecord(value.comments) ? value.comments : null;
        const currentComments = isRecord(page.thread.comments) ? page.thread.comments : null;
        if (!comments || !currentComments) {
          throw new Error("invalid GitHub review comment page");
        }
        currentComments.nodes = [...connectionNodes(comments), ...connectionNodes(currentComments)];
        currentComments.pageInfo = comments.pageInfo;
        // A thread resumed from a cursor outside the newest 100 has no resolution of its own.
        if (isRecord(value) && typeof value.isResolved === "boolean") {
          page.thread.isResolved = value.isResolved;
        }
        const nextPage = threadPageToFetch({ id: page.id, comments }, seen, page.pullRequestId);
        const next = nextPage ? { ...nextPage, thread: page.thread } : null;
        const cursorKey = reviewThreadCursorKey(page.pullRequestId, page.id);
        if (next) {
          cursors.set(cursorKey, next.before);
          pending.push(next);
        } else {
          cursors.delete(cursorKey);
        }
      }
    } catch (error) {
      const cause = classifyGhBatchFailure(error);
      for (const page of pages) failures.set(page.pullRequestId, cause);
      break;
    }
  }
}

type PullRequestSignalConnection = "checks" | "reviews" | "comments";

interface PullRequestSignalPage {
  pullRequest: Record<string, unknown>;
  pullRequestId: string;
  kind: PullRequestSignalConnection;
  before: string;
}

function signalCursorKey(kind: PullRequestSignalConnection, pullRequestId: string): string {
  return `pull-request-signal:${kind}:${encodeURIComponent(pullRequestId)}`;
}

function signalConnection(
  pullRequest: Record<string, unknown>,
  kind: PullRequestSignalConnection,
): Record<string, unknown> | null {
  if (kind !== "checks") return isRecord(pullRequest[kind]) ? pullRequest[kind] : null;
  const rollup = lastPrCommit(pullRequest)?.statusCheckRollup;
  return isRecord(rollup) && isRecord(rollup.contexts) ? rollup.contexts : null;
}

function signalPageToFetch(
  pullRequest: Record<string, unknown>,
  kind: PullRequestSignalConnection,
  resumeBefore?: string,
): PullRequestSignalPage | null {
  const pullRequestId = readString(pullRequest.id);
  const connection = signalConnection(pullRequest, kind);
  const pageInfo = connection && isRecord(connection.pageInfo) ? connection.pageInfo : null;
  const before = resumeBefore ?? (pageInfo ? readString(pageInfo.startCursor) : null);
  return pullRequestId && connection && pageInfo?.hasPreviousPage === true && before
    ? { pullRequest, pullRequestId, kind, before }
    : null;
}

function signalPageField(index: number, page: PullRequestSignalPage): string {
  const connection =
    page.kind === "checks"
      ? `commits(last:1){nodes{commit{statusCheckRollup{contexts(last:100,before:$before${index}){nodes{${GITHUB_CHECK_CONTEXT_FIELDS}} pageInfo{hasPreviousPage startCursor}}}}}}`
      : page.kind === "reviews"
        ? `reviews(last:100,before:$before${index}){nodes{databaseId state body author{login}} pageInfo{hasPreviousPage startCursor}}`
        : `comments(last:100,before:$before${index}){nodes{databaseId body author{__typename login}} pageInfo{hasPreviousPage startCursor}}`;
  return `s${index}:node(id:$id${index}){... on PullRequest{${connection}}}`;
}

async function paginatePullRequestSignals(
  targets: GitHubBatchTarget[],
  aliases: GitHubBatchAlias[],
  repository: Record<string, unknown>,
  cursors: Map<string, string>,
  failures: Map<string, string>,
  cwd: string,
): Promise<void> {
  const pending: PullRequestSignalPage[] = [];
  for (const { alias, target } of aliases) {
    const selected = selectSummaryAndNode(repository[alias], target.number !== null);
    if (!selected) continue;
    const pullRequestId = readString(selected.node.id);
    if (!pullRequestId) continue;
    for (const kind of ["checks", "reviews", "comments"] as const) {
      const page = signalPageToFetch(
        selected.node,
        kind,
        cursors.get(signalCursorKey(kind, pullRequestId)),
      );
      if (page) pending.push(page);
    }
  }
  pending.sort(
    (left, right) =>
      Number(cursors.has(signalCursorKey(right.kind, right.pullRequestId))) -
      Number(cursors.has(signalCursorKey(left.kind, left.pullRequestId))),
  );
  for (const page of pending) {
    cursors.set(signalCursorKey(page.kind, page.pullRequestId), page.before);
  }
  let requests = 0;
  let nodes = 0;
  while (
    pending.length > 0 &&
    !pollBudgetState().blocked &&
    requests < GITHUB_REVIEW_PAGINATION_REQUEST_BUDGET &&
    nodes + GITHUB_CONNECTION_PAGE_SIZE <= GITHUB_REVIEW_PAGINATION_NODE_BUDGET
  ) {
    const pageCount = Math.min(
      pending.length,
      GITHUB_REVIEW_PAGINATION_ALIASES_PER_REQUEST,
      Math.floor((GITHUB_REVIEW_PAGINATION_NODE_BUDGET - nodes) / GITHUB_CONNECTION_PAGE_SIZE),
    );
    const pages = pending.splice(0, pageCount);
    const declarations: string[] = [];
    const fields: string[] = [];
    const args = ["api", "--hostname", targets[0]?.slug.host ?? "", "graphql"];
    for (const [index, page] of pages.entries()) {
      declarations.push(`$id${index}:ID!`, `$before${index}:String!`);
      fields.push(signalPageField(index, page));
      args.push("-f", `id${index}=${page.pullRequestId}`, "-f", `before${index}=${page.before}`);
    }
    const query = `query(${declarations.join(",")}){rateLimit{cost remaining resetAt} ${fields.join(" ")}}`;
    args.splice(4, 0, "-f", `query=${query}`);
    try {
      const envelope = await requestGraphqlEnvelope(cwd, args);
      assertGraphqlEnvelopeSucceeded(envelope, "GitHub pull request signal pagination");
      const data = isRecord(envelope.data) ? envelope.data : null;
      if (!data) throw new Error("invalid GitHub pull request signal pagination response");
      requests += 1;
      nodes += pages.length * GITHUB_CONNECTION_PAGE_SIZE;
      for (const [index, page] of pages.entries()) {
        const value = data[`s${index}`];
        if (!isRecord(value)) throw new Error("invalid GitHub pull request signal page");
        const connection = signalConnection(value, page.kind);
        const current = signalConnection(page.pullRequest, page.kind);
        if (!connection || !current) throw new Error("invalid GitHub pull request signal page");
        current.nodes = [...connectionNodes(connection), ...connectionNodes(current)];
        current.pageInfo = connection.pageInfo;
        const next = signalPageToFetch({ ...value, id: page.pullRequestId }, page.kind);
        const key = signalCursorKey(page.kind, page.pullRequestId);
        if (next) {
          cursors.set(key, next.before);
          pending.push({ ...next, pullRequest: page.pullRequest });
        } else {
          cursors.delete(key);
        }
      }
    } catch (error) {
      const cause = classifyGhBatchFailure(error);
      for (const page of pages) failures.set(page.pullRequestId, cause);
      break;
    }
  }
}

async function runReviewRepoBatch(
  targets: GitHubBatchTarget[],
  dataDir: string,
  projectId: string,
  sourceId: string,
  maxTargets: number,
  proofs: HeadProofCache,
  staged: GitHubStagedState,
  selfMarker?: string,
  ignoreChecks?: readonly string[],
  liveBranchOwner?: LiveBranchOwner,
): Promise<Map<string, GitHubSignalBatchResult>> {
  const results = new Map<string, GitHubSignalBatchResult>();
  const slug = targets[0]?.slug;
  if (!slug) return results;
  if (
    targets.some(
      (target) =>
        target.slug.host !== slug.host ||
        target.slug.owner !== slug.owner ||
        target.slug.name !== slug.name,
    )
  ) {
    // Fails closed rather than throwing: a throw here would escape to
    // `void pollCycle(false)` with no unhandledRejection handler anywhere in
    // v2/src, terminating the daemon. Unreachable today — byRepo's sole insertion
    // point (stageGitHubSignalsBatch) keys every group off each target's own
    // slug — but this stays a defense-in-depth guard against a future caller bug.
    const batchKey = `${slug.host}/${slug.owner}/${slug.name}`;
    const bound = targets[0]?.number !== null;
    const dedupeKey = `${batchKey}:${bound ? "bound" : "unbound"}`;
    return settleBatchAsError(
      targets,
      results,
      new GitHubReviewBatchError(batchKey, dedupeKey, targets.length, "batch mixed repositories"),
    );
  }
  const uniqueTargets = [
    ...new Map(
      targets.map((target) => [
        target.number === null ? `branch:${target.branch ?? ""}` : `number:${target.number}`,
        target,
      ]),
    ).values(),
  ];
  const bound = uniqueTargets[0]?.number !== null;
  if (uniqueTargets.some((target) => (target.number !== null) !== bound)) {
    throw new Error("GitHub review batch mixed bound and unbound targets");
  }
  if (uniqueTargets.length > maxTargets) {
    throw new Error(`GitHub review batch exceeds ${maxTargets}-target node budget`);
  }
  const { query, aliases } = buildGitHubReviewBatchQuery(uniqueTargets);
  const args = [
    "api",
    "--hostname",
    slug.host,
    "graphql",
    "-f",
    `query=${query}`,
    "-f",
    `owner=${slug.owner}`,
    "-f",
    `name=${slug.name}`,
  ];
  for (const [index, target] of uniqueTargets.entries()) {
    if (target.number !== null) {
      args.push("-F", `n${index}=${target.number}`);
    } else {
      args.push("-f", `b${index}=${target.branch ?? ""}`);
    }
  }

  const batchKey = `${slug.host}/${slug.owner}/${slug.name}`;
  const dedupeKey = `${batchKey}:${bound ? "bound" : "unbound"}`;
  // Resolved once and reused for the main batch call AND every pagination leg below,
  // so a dead targets[0] worktree can't fail pagination even after the batch call
  // itself already succeeded against a live sibling's cwd.
  const cwd = resolveBatchWorktreeCwd(targets);

  let envelope: Record<string, unknown>;
  try {
    envelope = await requestGraphqlEnvelope(cwd, args);
  } catch (error) {
    const cause = classifyGhBatchFailure(error);
    return settleBatchAsError(
      targets,
      results,
      new GitHubReviewBatchError(batchKey, dedupeKey, targets.length, cause, { cause: error }),
    );
  }
  const data = isRecord(envelope.data) ? envelope.data : null;
  const aliasSet = new Set(aliases.map((entry) => entry.alias));
  const aliasErrors = gqlErrorsByAlias(envelope.errors, aliasSet);
  const hasEnvelopeErrors = Array.isArray(envelope.errors) && envelope.errors.length > 0;
  const errorText = hasEnvelopeErrors
    ? capBatchErrorText(graphqlEnvelopeErrorMessage(envelope.errors))
    : null;
  const unattributedErrorCount = hasEnvelopeErrors
    ? unattributedGraphqlErrorCount(envelope.errors, aliasSet)
    : 0;
  // ONE ordered decision, three outcomes: (1) no repository record at all, or
  // (2) at least one envelope error that gqlErrorsByAlias could not attribute to
  // any alias, are both batch-level failures — settled as error for EVERY member,
  // never {status:"ok", collected:null} (that shape means "GitHub answered, the PR
  // is gone" and deletes the session's review snapshot). Otherwise (3) fall
  // through to the per-alias settlement below, unchanged in logic.
  if (!data || !isRecord(data.r) || unattributedErrorCount > 0) {
    const cause = errorText ?? "response carried no repository data";
    return settleBatchAsError(
      targets,
      results,
      new GitHubReviewBatchError(batchKey, dedupeKey, targets.length, cause),
    );
  }
  const repository = data.r;
  // Root `viewer` rides in the same query as the PR aliases, so identifying the
  // account this daemon authenticates as costs no extra request. Null (an old
  // cached response, a token without the field) simply yields no
  // review_requested signal.
  const viewerLogin = isRecord(data.viewer) ? readString(data.viewer.login) : null;
  const invalidAliases = new Set(
    aliases
      .filter(
        ({ alias, target }) =>
          target.number === null && !isValidUnboundConnection(repository[alias]),
      )
      .map(({ alias }) => alias),
  );
  if (invalidAliases.size === 0) {
    // Copy: a failed pass must not taint the staged map; a later group in this batch reads
    // the earlier group's staged cursors, as it would have read them from disk.
    const cursors = new Map(
      staged.pagination ?? readGitHubReviewPagination(dataDir, projectId, sourceId),
    );
    const paginationFailures = new Map<string, string>();
    await paginateReviewThreads(targets, aliases, repository, cursors, paginationFailures, cwd);
    await paginateReviewThreadComments(
      targets,
      aliases,
      repository,
      dataDir,
      projectId,
      sourceId,
      cursors,
      paginationFailures,
      cwd,
    );
    await paginatePullRequestSignals(
      targets,
      aliases,
      repository,
      cursors,
      paginationFailures,
      cwd,
    );
    // Commit cursors atomically: a failure partway through leaves later legs (or a
    // resumed page within the failing leg) with progress the failed leg's caller
    // never confirmed landed. Only a clean pass (no failures at all) persists —
    // exactly the same effect the old outer try/catch produced by skipping this
    // write on any thrown error, preserved here even though the three paginate*
    // functions no longer throw.
    if (paginationFailures.size === 0) {
      staged.pagination = cursors;
    } else {
      const idToAlias = new Map<string, string>();
      for (const { alias, target } of aliases) {
        const selected = selectSummaryAndNode(repository[alias], target.number !== null);
        const id = selected ? readString(selected.node.id) : null;
        if (id) idToAlias.set(id, alias);
      }
      let unattributedPaginationFailure = false;
      for (const [id, cause] of paginationFailures) {
        const alias = idToAlias.get(id);
        if (alias) {
          if (!aliasErrors.has(alias)) aliasErrors.set(alias, cause);
        } else {
          // An id resolving to no alias can't be attributed to a single member —
          // fail closed onto the batch-level path rather than silently dropping it.
          unattributedPaginationFailure = true;
        }
      }
      if (unattributedPaginationFailure) {
        const cause = [...paginationFailures.values()][0] ?? "pagination failed";
        return settleBatchAsError(
          targets,
          results,
          new GitHubReviewBatchError(batchKey, dedupeKey, targets.length, cause),
        );
      }
    }
  }
  for (const { alias, target } of aliases) {
    const matchingTargets = targets.filter(
      (candidate) => candidate.number === target.number && candidate.branch === target.branch,
    );
    const aliasError = aliasErrors.get(alias);
    if (aliasError) {
      for (const matching of matchingTargets) {
        settleTargetLookup(matching, { status: "skipped", reason: "error" });
        results.set(matching.session.id, { status: "error", error: new Error(aliasError) });
      }
      continue;
    }
    if (invalidAliases.has(alias)) {
      const error = new Error(`invalid GitHub pullRequests payload for ${alias}`);
      for (const matching of matchingTargets) {
        settleTargetLookup(matching, { status: "skipped", reason: "error" });
        results.set(matching.session.id, { status: "error", error });
      }
      continue;
    }
    const selected = selectSummaryAndNode(repository[alias], target.number !== null);
    if (target.branch !== null) {
      if (!selected) {
        settleTargetLookup(target, { status: "absent" });
      } else if (selected.summary.state === "CLOSED" || selected.summary.state === "MERGED") {
        settleTargetLookup(target, {
          status: "terminal",
          pr: { number: selected.summary.number, state: selected.summary.state },
        });
      } else {
        settleTargetLookup(target, {
          status: "found",
          pr: {
            number: selected.summary.number,
            title: selected.summary.title,
            url: selected.summary.url,
            state: "OPEN",
          },
        });
      }
    }
    if (!selected) {
      for (const matching of matchingTargets) {
        results.set(matching.session.id, { status: "ok", collected: null });
      }
      continue;
    }
    const recheckCwd = matchingTargets[0]?.session.worktreePath;
    const summary: GitHubPrStatusSummary = recheckCwd
      ? { ...selected.summary, ...(await recheckUnknownMergeable(recheckCwd, selected.summary)) }
      : selected.summary;
    const laneActors = hasBotLaneState(selected.node)
      ? await resolveLaneActors(target.slug.host, summary.repo, dataDir, projectId, sourceId)
      : {};
    for (const matching of matchingTargets) {
      const session = matching.session;
      let expectedHead: ExpectedHead = null;
      if (session.pr && session.branch && session.worktreePath) {
        const headRefName = readString(selected.node.headRefName);
        let branchToProve: string | null = session.branch === headRefName ? session.branch : null;
        // Only the caller-designated session may prove the head by its live branch; the
        // predicate reads disk, so ask it only when the spawn branch does not prove the head.
        const role = branchToProve === null ? (liveBranchOwner?.(session) ?? "ineligible") : null;
        if (role === "superseded") {
          expectedHead = "superseded";
        } else if (role === "owner") {
          let liveBranch = proofs.liveBranches.get(session.worktreePath);
          if (!liveBranch) {
            liveBranch = readCurrentBranch(session.worktreePath).then(
              (name) => name.trim() || null,
              () => null,
            );
            proofs.liveBranches.set(session.worktreePath, liveBranch);
          }
          const live = await liveBranch;
          if (live !== null && live === headRefName) branchToProve = live;
          else expectedHead = "unproven";
        }
        if (branchToProve !== null) {
          const key = JSON.stringify([session.worktreePath, branchToProve]);
          let pending = proofs.pushTargets.get(key);
          if (!pending) {
            pending = readBranchPushUrl(session.worktreePath, branchToProve).then((url) =>
              url ? parseRepoSlugFromRemoteUrl(url) : "unreadable",
            );
            proofs.pushTargets.set(key, pending);
          }
          expectedHead = await pending;
        }
      }
      try {
        results.set(matching.session.id, {
          status: "ok",
          collected: collectSignalsFromNode(
            session,
            summary,
            selected.node,
            expectedHead,
            matching.slug.host,
            dataDir,
            projectId,
            sourceId,
            staged,
            viewerLogin,
            laneActors,
            selfMarker,
            ignoreChecks,
          ),
        });
      } catch (error) {
        results.set(matching.session.id, { status: "error", error });
      }
    }
  }
  return results;
}

/**
 * Collects without persisting cursors or ignored-feedback keys: the caller calls `commit`
 * once it knows the batch still owns that state.
 */
export async function stageGitHubSignalsBatch(
  sessions: SessionRecord[],
  dataDir: string,
  projectId: string,
  sourceId: string,
  maxTargets?: number,
  selfMarker?: string,
  ignoreChecks?: readonly string[],
  liveBranchOwner?: LiveBranchOwner,
): Promise<GitHubStagedBatch> {
  const staged: GitHubStagedState = { pagination: null, ignoredFeedback: [] };
  const results = new Map<string, GitHubSignalBatchResult>();
  const proofs: HeadProofCache = { liveBranches: new Map(), pushTargets: new Map() };
  const byRepo = new Map<string, GitHubBatchTarget[]>();
  for (const session of sessions) {
    const target = await targetForSession(session);
    if (!target) {
      results.set(session.id, { status: "skipped", reason: "repo_unresolved" });
      continue;
    }
    const repoKey = `${target.slug.host}/${target.slug.owner}/${target.slug.name}`;
    const group = byRepo.get(repoKey) ?? [];
    group.push(target);
    byRepo.set(repoKey, group);
  }
  for (const [repoKey, targets] of byRepo) {
    if (pollBudgetState().blocked) {
      for (const target of targets) {
        results.set(target.session.id, { status: "skipped", reason: "budget" });
      }
      continue;
    }
    const targetsByKey = new Map<string, GitHubBatchTarget[]>();
    for (const target of targets) {
      const key =
        target.number === null ? `branch:${target.branch ?? ""}` : `number:${target.number}`;
      const grouped = targetsByKey.get(key) ?? [];
      grouped.push(target);
      targetsByKey.set(key, grouped);
    }
    for (const bound of [true, false]) {
      const groupedTargets = [...targetsByKey.values()].filter(
        (group) => (group[0]?.number !== null) === bound,
      );
      if (groupedTargets.length === 0) continue;
      if (pollBudgetState().blocked) {
        for (const group of groupedTargets) {
          for (const target of group) {
            results.set(target.session.id, { status: "skipped", reason: "budget" });
          }
        }
        continue;
      }
      const cursorKey = `${repoKey}:${bound ? "bound" : "unbound"}`;
      const start = (reviewBatchCursor.get(cursorKey) ?? 0) % groupedTargets.length;
      const limit = effectiveBatchTargetLimit(bound, maxTargets);
      const selectedGroups = Array.from(
        { length: Math.min(limit, groupedTargets.length) },
        (_, offset) => groupedTargets[(start + offset) % groupedTargets.length] ?? [],
      );
      const selectedIds = new Set(
        selectedGroups.flatMap((group) => group.map((target) => target.session.id)),
      );
      for (const group of groupedTargets) {
        for (const target of group) {
          if (!selectedIds.has(target.session.id)) {
            results.set(target.session.id, { status: "skipped", reason: "capacity" });
          }
        }
      }
      reviewBatchCursor.set(cursorKey, (start + limit) % groupedTargets.length);
      const selected: GitHubBatchTarget[] = [];
      for (const group of selectedGroups) {
        const representative = group[0];
        if (!representative) continue;
        if (representative.branch === null) {
          selected.push(...group);
          continue;
        }
        const claim = claimPollPrLookup({
          dataDir,
          slug: representative.slug,
          branch: representative.branch,
          capMs: PR_LOOKUP_LIVE_CAP_MS,
        });
        if (claim.status === "owner") {
          selected.push(...group.map((target) => ({ ...target, lookupClaim: claim })));
          continue;
        }
        // Never await a claim another actor owns: an actor holding its own
        // owner claims while waiting on a foreign claim closes a
        // hold-and-wait cycle that wedges the poll cycle latch for the
        // process's life. The sibling writes the answer to the pr-lookup
        // cache; this tick reads it from disk on the next pass.
        for (const target of group) {
          results.set(target.session.id, { status: "skipped", reason: "cached" });
        }
      }
      if (selected.length === 0) continue;
      try {
        const admission = await withGhPollBudget(() =>
          runReviewRepoBatch(
            selected,
            dataDir,
            projectId,
            sourceId,
            limit,
            proofs,
            staged,
            selfMarker,
            ignoreChecks,
            liveBranchOwner,
          ),
        );
        if (admission.status === "blocked") {
          for (const target of selected) {
            settleTargetLookup(target, { status: "skipped", reason: "budget" });
          }
        }
        const batch =
          admission.status === "blocked"
            ? new Map(
                selected.map((target) => [
                  target.session.id,
                  { status: "skipped", reason: "budget" } satisfies GitHubSignalBatchResult,
                ]),
              )
            : admission.value;
        for (const [sessionId, result] of batch) {
          results.set(sessionId, result);
        }
      } finally {
        // Releases only what runReviewRepoBatch left unsettled — a throw mid-batch. settle ignores
        // repeat calls, so every success and budget path above keeps its real outcome.
        for (const target of selected) {
          settleTargetLookup(target, { status: "skipped", reason: "error" });
        }
      }
    }
  }
  return {
    results,
    commit: () => {
      // Cursors first, as on main: a failed cursor write throws and fails the whole poll before
      // any ignored write; a failed ignored write turns only that session's result into an error.
      if (staged.pagination) {
        writeGitHubReviewPagination(dataDir, projectId, sourceId, staged.pagination);
      }
      for (const { sessionId, prNumber, ids } of staged.ignoredFeedback) {
        try {
          recordIgnoredGitHubFeedback(dataDir, projectId, sourceId, sessionId, prNumber, ids);
        } catch (error) {
          results.set(sessionId, { status: "error", error });
        }
      }
    },
  };
}

/** Stages a batch and commits it at once, for callers with no abort to fence against. */
export async function collectGitHubSignalsBatch(
  ...args: Parameters<typeof stageGitHubSignalsBatch>
): Promise<Map<string, GitHubSignalBatchResult>> {
  const { results, commit } = await stageGitHubSignalsBatch(...args);
  commit();
  return results;
}

async function collectSignals(
  session: SessionRecord,
  dataDir: string,
  projectId: string,
  sourceId: string,
): Promise<GitHubCollectedSignals | null> {
  const result = (await collectGitHubSignalsBatch([session], dataDir, projectId, sourceId)).get(
    session.id,
  );
  if (!result || result.status === "skipped") return null;
  if (result.status === "error") throw result.error;
  return result.collected;
}

export const githubReviewProvider: ReviewProvider = {
  id: "github",
  displayName: "GitHub",
  requestLabel: "PR",
  requestLabelPlural: "PRs",
  instructionsLine: "Review the latest GitHub updates on the active PR and act on them.",
  commandLine:
    "Use `gh pr view --comments` and `gh pr checks`, then fix, push, and reply if needed.",
  async findReviewUrlByBranch(worktreePath, branch) {
    const pr = await resolvePrSummary(worktreePath, branch);
    return pr?.url ?? null;
  },
  collectSignals,
  refreshSignals,
};
