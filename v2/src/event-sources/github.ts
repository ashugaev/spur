import { clearInterval, setInterval as startInterval } from "node:timers";
import { createHash, randomUUID } from "node:crypto";
import { logSpurEvent } from "../event-log.js";
import { extractGithubErrorText, gh, isGitHubRateLimitError, runGhPollCycle } from "../gh.js";
import {
  GITHUB_PR_LABEL_KINDS,
  GITHUB_PR_LIFECYCLE_KINDS,
  GITHUB_WORK_ITEM_NEW_EVENT,
  isTerminalSessionStatus,
  reviewSnapshotBaseline,
  type GitHubCheck,
  type GitHubPrSummary,
  type GitHubSourceConfig,
  type ReviewEventData,
  type ReviewSignal,
  type ReviewSnapshot,
  type SessionRecord,
  type SessionPrBinding,
  type WorkItemEventData,
} from "../types.js";
import {
  isEligibleForSourcePoll,
  type SourceHandle,
  type SourceModule,
  type SourceStartDeps,
} from "./types.js";
import {
  clearGitHubMergeConflictRestoreReplay,
  deleteIgnoredGitHubFeedback,
  clearGitHubPollDisabledSession,
  deleteReviewSourceSnapshot,
  readGitHubMergeConflictRestoreReplay,
  listSessions,
  listIgnoredGitHubFeedbackSessions,
  markGitHubPollDisabledChecked,
  isCurrentGitHubBehindEpisode,
  observeGitHubBehindEpisode,
  readGitHubPollDisabled,
  readLifecycleBaselinedSessions,
  readPendingSendBatches,
  readSession,
  readReviewSourceSnapshots,
  readWorkItemRegistry,
  recordGitHubPollDisabledSession,
  recordLifecycleBaselinedSession,
  removeLifecycleBaselinedSession,
  writeGitHubPollDisabled,
  writeReviewSourceSnapshot,
  type GitHubPollDisabledEntry,
} from "../metadata.js";
import { hasRecentSessionUserAction } from "../user-action-log.js";
import {
  GitHubReviewBatchError,
  hasTerminalSignal,
  isLaneVerdictKey,
  stageGitHubSignalsBatch,
  type GitHubCollectedSignals,
} from "../review-providers/github.js";
import { reviewPrIdentity, reviewSignalChanged } from "../review-providers/shared.js";
import { readPrAlertOwnership, resolveWorkspaceState } from "../workspace-store.js";
import { workspaceIdOf } from "../session-desk.js";
import {
  allowsLaneVerdict,
  allowsPrAlertIdentity,
  admitsLegacyPrAlertRecovery,
  admitsPrAlertRecovery,
  isPrAlertEvent,
  PR_ALERT_KINDS,
} from "../pr-alert-owner.js";
import { emitWorkItemBacklog } from "./work-item-backlog.js";

export {
  shortText,
  parseRepoFromUrl,
  normalizeReviewDecision,
  summarizeFailingCi,
  hasMergeConflict,
  resolvePrSummary,
  resolveTrackedBranch,
} from "../review-providers/github.js";

export type { GitHubCheck, GitHubPrSummary };

const LIFECYCLE_KINDS = new Set<string>(GITHUB_PR_LIFECYCLE_KINDS);
const LABEL_KINDS = new Set<string>(GITHUB_PR_LABEL_KINDS);
const RATE_LIMIT_BACKOFF_BASE_MS = 5 * 60 * 1000;
const RATE_LIMIT_BACKOFF_MAX_MS = 60 * 60 * 1000;
// Must exceed the configured eventLog.collapseWindowMs (default 60_000, user-settable
// with no upper bound, config.ts:2109-2110) or the event-log collapse summary/append
// pair returns for a transiently-failing session (event-log.ts:170-183).
const SESSION_POLL_BACKOFF_BASE_MS = 2 * 60 * 1000;
const SESSION_POLL_BACKOFF_MAX_MS = 30 * 60 * 1000;
// Default bound on the auto-recheck for a durably poll-disabled session: at most one
// probe request per pair per window. Overridable per source via
// GitHubSourceConfig.pollDisabledRecheckMs.
const POLL_DISABLED_RECHECK_INTERVAL_MS = 86_400_000;
const ADAPTIVE_ACTIVITY_ACTIONS = new Set(["session.send", "session.source_reply"]);
// After this many consecutive poll failures for the same session, its failures stop
// counting toward the CI-active hysteresis flag (see consecutiveSessionPollErrors).
const CI_HYSTERESIS_ERROR_TOLERANCE = 3;

interface GitHubPollRoute {
  projectId: string;
  sourceId: string;
  config?: GitHubSourceConfig;
  snapshots: Map<string, ReviewSnapshot>;
}

function bindingIdentity(pr: SessionPrBinding): string {
  return reviewPrIdentity({ prUrl: pr.url, repo: pr.repo, prNumber: pr.number });
}

function matchingSnapshot(
  snapshot: ReviewSnapshot | undefined,
  identity: string,
): ReviewSnapshot | undefined {
  const stored = snapshot?.prIdentity ?? snapshot?.labelEventsBaselined;
  return stored === undefined || stored === identity ? snapshot : undefined;
}

interface GitHubSearchPrItem {
  number: number;
  title: string;
  url: string;
  repository: { nameWithOwner: string };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isGitHubSearchPrItem(value: unknown): value is GitHubSearchPrItem {
  if (!isRecord(value) || !isRecord(value.repository)) return false;
  return (
    Number.isInteger(value.number) &&
    typeof value.title === "string" &&
    typeof value.url === "string" &&
    typeof value.repository.nameWithOwner === "string"
  );
}

function parseGitHubSearchPrItems(raw: string): GitHubSearchPrItem[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid GitHub search PR JSON: ${message}`, { cause: error });
  }

  if (!Array.isArray(parsed)) {
    throw new Error("Invalid GitHub search PR JSON: expected an array");
  }

  return parsed.map((item, index) => {
    if (!isGitHubSearchPrItem(item)) {
      throw new Error(`Invalid GitHub search PR item at index ${index}`);
    }
    return item;
  });
}

function isGitHubBadCredentialsError(text: string): boolean {
  return text.toLowerCase().includes("bad credentials");
}

// True only when `text` is unambiguously a "this PR number does not exist" error for
// `prNumber` and nothing else. A pathless envelope error now settles the whole batch
// as one GitHubReviewBatchError (review-providers/github.ts runReviewRepoBatch) whose
// message is shared across every co-batched session; that shared message can still
// name several PR numbers or a PR number belonging to a different session, so this
// predicate must stay this narrow or a healthy co-batched session could be mistaken
// for a dead one.
export function isGitHubPermanentNotFoundError(text: string, prNumber: number): boolean {
  const lower = text.toLowerCase();
  if (!lower.includes("could not resolve to a") || !lower.includes("pullrequest")) return false;
  if (isGitHubRateLimitError(text) || isGitHubBadCredentialsError(text)) return false;
  const matches = new Set<number>();
  for (const match of text.matchAll(/with the number of (\d+)/g)) {
    matches.add(Number(match[1]));
  }
  return matches.size === 1 && matches.has(prNumber);
}

function parseEpochResetMs(value: number): number | null {
  if (!Number.isFinite(value) || value <= 0) return null;
  return value < 10_000_000_000 ? value * 1000 : value;
}

function parseStringResetMs(value: string): number | null {
  const numeric = Number(value);
  const fromEpoch = parseEpochResetMs(numeric);
  if (fromEpoch !== null) return fromEpoch;
  const fromDate = Date.parse(value);
  return Number.isNaN(fromDate) ? null : fromDate;
}

function findResetMs(value: unknown): number | null {
  if (Array.isArray(value)) {
    for (const item of value) {
      const resetMs = findResetMs(item);
      if (resetMs !== null) return resetMs;
    }
    return null;
  }
  if (typeof value !== "object" || value === null) {
    return null;
  }

  if ("resetAt" in value && typeof value.resetAt === "string") {
    const resetMs = parseStringResetMs(value.resetAt);
    if (resetMs !== null) return resetMs;
  }
  if ("reset_at" in value && typeof value.reset_at === "string") {
    const resetMs = parseStringResetMs(value.reset_at);
    if (resetMs !== null) return resetMs;
  }
  if ("reset" in value) {
    if (typeof value.reset === "number") {
      const resetMs = parseEpochResetMs(value.reset);
      if (resetMs !== null) return resetMs;
    }
    if (typeof value.reset === "string") {
      const resetMs = parseStringResetMs(value.reset);
      if (resetMs !== null) return resetMs;
    }
  }
  if ("x-ratelimit-reset" in value && typeof value["x-ratelimit-reset"] === "string") {
    const resetMs = parseStringResetMs(value["x-ratelimit-reset"]);
    if (resetMs !== null) return resetMs;
  }

  for (const item of Object.values(value)) {
    const resetMs = findResetMs(item);
    if (resetMs !== null) return resetMs;
  }
  return null;
}

function parseResetDeadlineMs(text: string, nowMs: number): number | null {
  const candidates = [
    text.trim(),
    ...text
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("{") || line.startsWith("[")),
  ];
  for (const candidate of candidates) {
    if (!candidate.startsWith("{") && !candidate.startsWith("[")) continue;
    try {
      const parsed = JSON.parse(candidate) as unknown;
      const resetMs = findResetMs(parsed);
      if (resetMs !== null && resetMs > nowMs) return resetMs;
    } catch {
      continue;
    }
  }
  return null;
}

function emitSignalsByKind(
  deps: SourceStartDeps<GitHubSourceConfig>,
  data: Omit<ReviewEventData, "signals">,
  signals: ReviewSignal[],
): void {
  const grouped = new Map<ReviewSignal["kind"], ReviewSignal[]>();
  for (const signal of signals) {
    const existing = grouped.get(signal.kind);
    if (existing) {
      existing.push(signal);
      continue;
    }
    grouped.set(signal.kind, [signal]);
  }

  for (const [kind, items] of grouped) {
    deps.emit<ReviewEventData>(`github:${kind}`, {
      ...data,
      signals: items,
    });
  }
}
export function tokenizeSearchQuery(query: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let inQuotes = false;
  let hasContent = false;
  for (const char of query) {
    if (char === '"') {
      inQuotes = !inQuotes;
      hasContent = true;
      continue;
    }
    if (!inQuotes && /\s/.test(char)) {
      if (hasContent) {
        tokens.push(current);
        current = "";
        hasContent = false;
      }
      continue;
    }
    current += char;
    hasContent = true;
  }
  if (hasContent) {
    tokens.push(current);
  }
  return tokens;
}

async function pollWorkItems(
  deps: SourceStartDeps<GitHubSourceConfig>,
  query: string,
  seenWorkItems: Set<string>,
) {
  const raw = await gh(
    process.cwd(),
    "search",
    "prs",
    ...tokenizeSearchQuery(query),
    "--state",
    "open",
    deps.config.draft === true ? "--draft=true" : "--draft=false",
    "--json",
    "number,title,url,repository",
    "--limit",
    "100",
  );
  // An abandoned generation must not write the registry or emit: its replacement polls
  // the same query and would emit the same work item again.
  if (deps.signal.aborted) return;
  const items = parseGitHubSearchPrItems(raw);
  const candidates = items.map((item) => {
    const repo = item.repository.nameWithOwner;
    const data: WorkItemEventData = {
      externalId: `${repo}#${item.number}`,
      url: item.url,
      number: item.number,
      title: item.title,
      repo,
    };
    return { repo, externalId: data.externalId, data };
  });
  emitWorkItemBacklog(deps, GITHUB_WORK_ITEM_NEW_EVENT, seenWorkItems, candidates);
}

async function startGitHubSource(deps: SourceStartDeps<GitHubSourceConfig>): Promise<SourceHandle> {
  const snapshots = readReviewSourceSnapshots(
    deps.dataDir,
    "github",
    deps.projectId,
    deps.sourceId,
  );
  const localRoute = {
    projectId: deps.projectId,
    sourceId: deps.sourceId,
    config: deps.config,
    snapshots,
  };
  const foreignRoutes = new Map<string, GitHubPollRoute[]>();
  const routesForProject = (projectId: string): GitHubPollRoute[] | null => {
    if (projectId === deps.projectId) return [localRoute];
    const configs = deps.githubPolling?.foreignSources(projectId);
    if (!configs) return null;
    const cached = foreignRoutes.get(projectId);
    if (cached) return cached;
    const routes = [...configs].map(([sourceId, config]) => ({
      projectId,
      sourceId,
      config,
      snapshots: readReviewSourceSnapshots(deps.dataDir, "github", projectId, sourceId),
    }));
    const allRoutes: GitHubPollRoute[] =
      routes.length > 0
        ? routes
        : [
            {
              projectId,
              sourceId: "",
              snapshots: readReviewSourceSnapshots(deps.dataDir, "github", projectId, ""),
            },
          ];
    foreignRoutes.set(projectId, allRoutes);
    return allRoutes;
  };
  const pruneIgnoredFeedback = (sessionIds: Set<string>): void => {
    for (const sessionId of listIgnoredGitHubFeedbackSessions(
      deps.dataDir,
      deps.projectId,
      deps.sourceId,
    )) {
      if (!sessionIds.has(sessionId)) {
        deleteIgnoredGitHubFeedback(deps.dataDir, deps.projectId, deps.sourceId, sessionId);
      }
    }
  };
  pruneIgnoredFeedback(new Set(listSessions(deps.dataDir).map((session) => session.id)));
  const seenWorkItems = deps.config.query
    ? readWorkItemRegistry(deps.dataDir, deps.projectId, deps.sourceId)
    : null;
  const lifecycleBaselined = readLifecycleBaselinedSessions(
    deps.dataDir,
    deps.projectId,
    deps.sourceId,
  );
  const adaptive = deps.config.adaptivePoll;
  const recheckMs = deps.config.pollDisabledRecheckMs ?? POLL_DISABLED_RECHECK_INTERVAL_MS;
  const attemptedSessionIds = new Set<string>();
  // Tracks consecutive poll failures per session (catch-block errors or a failed CI
  // checks fetch). A session erroring on *every* cycle (persistent 404/permission
  // issue, not rate-limit/bad-creds — those are handled separately) would otherwise
  // never produce a "clean" cycle, latching lastCycleCiActive true forever and
  // defeating adaptivePoll source-wide. Past the tolerance, that session's failures
  // stop counting toward the hysteresis flag (still logged, just excluded from it).
  const consecutiveSessionPollErrors = new Map<string, number>();
  // sessionId -> the PR number that was found permanently unresolvable. A cache over
  // the on-disk registry (metadata.ts readGitHubPollDisabled/writeGitHubPollDisabled):
  // seeded here at handle start so the disable survives reloadAutomation recreating
  // this handle and daemon restart, write-through on every mutation (never a whole-map
  // dump — see safeRecordPollDisabled/safeClearPollDisabled), and refreshed once per
  // poll tick (refreshPollDisabled) so an in-process `poll-enable` interleaving this
  // handle's own event loop takes effect within one tick. Cleared when the session
  // rebinds away from that number or disappears (see the sweep at cycle end).
  let permanentPrNotFound = readGitHubPollDisabled(deps.dataDir, deps.projectId, deps.sourceId);
  // An unconditional start-time prune, independent of the per-cycle sweep below.
  // Bounds the one genuinely unbounded leak path — authDisabled (see below) never
  // resets for the life of a handle, so under standing-bad-credentials the per-cycle
  // sweep in pollSignals never runs again until the next handle recreation.
  // Skipped entirely on the overwhelmingly common empty-registry start (the measured
  // shape is 2 sessions ever hitting this per source) — reloadAutomation recreates
  // every source handle on each config reload (27+ times in the measured 14.4h
  // window), so an unconditional listSessions(dataDir) here would cost one full
  // session-dir scan per source per reload for nothing.
  if (permanentPrNotFound.size > 0) {
    const startupSessionIds = new Set(listSessions(deps.dataDir).map((session) => session.id));
    const deadAtStartIds = [...permanentPrNotFound.keys()].filter(
      (sessionId) => !startupSessionIds.has(sessionId),
    );
    if (deadAtStartIds.length > 0) {
      // A genuinely independent fresh read, not the just-seeded cache above: feeding
      // writeGitHubPollDisabled from the cache (even a filtered copy of it) is the one
      // whole-map-write shape that must be avoided. This read happens with no await since the
      // seed above, so it is byte-identical to the cache at this point anyway — this
      // buys textual/structural cleanliness, not a different on-disk result.
      const startupRegistry = readGitHubPollDisabled(deps.dataDir, deps.projectId, deps.sourceId);
      for (const sessionId of deadAtStartIds) {
        permanentPrNotFound.delete(sessionId);
        startupRegistry.delete(sessionId);
      }
      try {
        writeGitHubPollDisabled(deps.dataDir, deps.projectId, deps.sourceId, startupRegistry);
      } catch (error) {
        deps.logger.warn?.(
          `[source:${deps.projectId}/${deps.sourceId}] failed to prune poll-disabled registry at start: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
  }
  // sessionId -> transient poll-failure backoff state. Cleared on a clean observation
  // or when the session disappears.
  const transientPollBackoff = new Map<string, { failures: number; nextRetryAtMs: number }>();

  // sessionId -> the prNumber a failed record* write couldn't get onto disk (memory
  // says disabled, disk doesn't). refreshPollDisabled re-reads the whole registry
  // from disk every tick, which would otherwise silently undo an in-memory-only
  // record* mutation on the very next refresh — reproducing the measured defect
  // (repeat emits every tick) via a persistent write failure instead of a handle
  // restart. No clear-side entry: a failed clear leaves the stale disk entry, but
  // the in-memory delete in isSessionPollGated already happened (its
  // self-heal doesn't gate on the cache being write-clean), and overriding the next
  // refresh to re-delete it would suppress that refresh's own retry of the clear —
  // the disk entry would never heal even once writes recover. Cleared once a later
  // record* for that sessionId succeeds; also dropped by the sweep when the session
  // disappears.
  const pendingPollDisabledOverrides = new Map<string, GitHubPollDisabledEntry>();

  // Both wrap a synchronous fs write in try/catch and swallow-and-log, mirroring
  // logSpurEvent's own `catch {}` (event-log.ts:232-234). Mandatory, not defensive
  // style: safeRecordPollDisabled runs inside the per-session catch block in pollSignals —
  // an unguarded throw there escapes the session loop and lands on `void
  // pollCycle(false)` with no unhandledRejection handler anywhere in v2/src (the
  // review provider's poll loop has the same shape). safeClearPollDisabled runs from the
  // self-heal at isSessionPollGated, reached synchronously from the plain
  // setInterval callback below — an unguarded throw there is an uncaught exception,
  // not a rejection. A swallowed write failure degrades the disable to best-effort DURING THE
  // FAILURE WINDOW ONLY: pendingPollDisabledOverrides keeps the in-memory Map correct
  // across every refresh, so a persistently failing disk never re-arms more than the
  // one event already emitted before the first failure — it does not reproduce the
  // measured defect. No record* call is ever retried for that session: once the
  // override reapplies the entry on refresh, isSessionPollGated sees it as already
  // disabled and never re-enters safeRecordPollDisabled. The override only drops via
  // a rebind (the self-heal clear path, which does retry its own write every cycle —
  // see safeClearPollDisabled below), the sweep pruning a disappeared session, or
  // handle recreation reseeding from whatever the disk last held.
  const safeRecordPollDisabled = (
    sessionId: string,
    prNumber: number,
    nowMs: number,
    prIdentity?: string,
  ): void => {
    try {
      recordGitHubPollDisabledSession(
        deps.dataDir,
        deps.projectId,
        deps.sourceId,
        sessionId,
        prNumber,
        nowMs,
        prIdentity,
      );
      pendingPollDisabledOverrides.delete(sessionId);
    } catch (error) {
      pendingPollDisabledOverrides.set(sessionId, {
        prNumber,
        ...(prIdentity !== undefined ? { prIdentity } : {}),
        disabledAtMs: nowMs,
        lastCheckedAtMs: nowMs,
      });
      deps.logger.warn?.(
        `[source:${deps.projectId}/${deps.sourceId}] failed to persist poll-disabled state for ${sessionId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  };

  // Updates the in-memory entry's lastCheckedAtMs unconditionally (so a due window
  // never re-probes until the NEXT recheck window even if the write below fails), then
  // tries to persist the stamp. A thrown write, or a false return (no disk entry — a
  // prior record* write never landed), sets the pending override to the stamped entry
  // so a persistently failing disk still bounds the probe to once per window. A true
  // return drops the override — the disk already reflects the stamp.
  const safeMarkPollDisabledChecked = (sessionId: string, nowMs: number): void => {
    const current = permanentPrNotFound.get(sessionId);
    if (!current) return;
    const stamped: GitHubPollDisabledEntry = { ...current, lastCheckedAtMs: nowMs };
    permanentPrNotFound.set(sessionId, stamped);
    try {
      const wrote = markGitHubPollDisabledChecked(
        deps.dataDir,
        deps.projectId,
        deps.sourceId,
        sessionId,
        nowMs,
      );
      if (wrote) {
        pendingPollDisabledOverrides.delete(sessionId);
      } else {
        pendingPollDisabledOverrides.set(sessionId, stamped);
      }
    } catch (error) {
      pendingPollDisabledOverrides.set(sessionId, stamped);
      deps.logger.warn?.(
        `[source:${deps.projectId}/${deps.sourceId}] failed to persist poll-disabled recheck stamp for ${sessionId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  };

  const safeClearPollDisabled = (sessionId: string): void => {
    // No override on failure (see pendingPollDisabledOverrides above): the caller
    // already deletes sessionId from the in-memory cache regardless of this call's
    // outcome, and letting the next refresh bring the stale disk entry back is what
    // makes isSessionPollGated's self-heal retry the clear on the following cycle.
    pendingPollDisabledOverrides.delete(sessionId);
    try {
      clearGitHubPollDisabledSession(deps.dataDir, deps.projectId, deps.sourceId, sessionId);
    } catch (error) {
      deps.logger.warn?.(
        `[source:${deps.projectId}/${deps.sourceId}] failed to clear poll-disabled state for ${sessionId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  };

  // Refreshes the cache from disk once per tick so an in-process `poll-enable` (which
  // runs in the same daemon process and can interleave at any await in pollSignals)
  // takes effect within one tick. On a read failure, keep the current in-memory Map
  // rather than wiping it — a transient read error must not re-arm suppressed events.
  // Every pending override (a record* disk couldn't yet absorb) is re-applied on top
  // of the fresh disk read, so a persistent write failure can't undo its own
  // in-memory mutation on the very next tick.
  const refreshPollDisabled = (): void => {
    try {
      const fresh = readGitHubPollDisabled(deps.dataDir, deps.projectId, deps.sourceId);
      for (const [sessionId, entry] of pendingPollDisabledOverrides) {
        fresh.set(sessionId, entry);
      }
      permanentPrNotFound = fresh;
    } catch (error) {
      deps.logger.warn?.(
        `[source:${deps.projectId}/${deps.sourceId}] failed to refresh poll-disabled state: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  };

  // The second clause clamps a future timestamp (clock skew, hand-edited file) that
  // would otherwise gate the session forever — the exact failure mode this recheck
  // exists to kill.
  const isPollDisabledRecheckDue = (entry: GitHubPollDisabledEntry, nowMs: number): boolean =>
    nowMs >= entry.lastCheckedAtMs + recheckMs || entry.lastCheckedAtMs > nowMs;

  const isSessionPollGated = (session: SessionRecord, nowMs: number): boolean => {
    const entry = permanentPrNotFound.get(session.id);
    if (entry !== undefined) {
      if (
        !session.pr ||
        session.pr.number !== entry.prNumber ||
        (entry.prIdentity !== undefined && entry.prIdentity !== bindingIdentity(session.pr))
      ) {
        safeClearPollDisabled(session.id);
        permanentPrNotFound.delete(session.id);
      } else if (!isPollDisabledRecheckDue(entry, nowMs)) {
        return true;
      }
    }
    return (transientPollBackoff.get(session.id)?.nextRetryAtMs ?? 0) > nowMs;
  };

  let nextEligiblePollAtMs = 0;
  let lastCycleCiActive = false;
  let stopped = false;
  let pollingStarted = deps.githubPolling === undefined;
  let polling = false;
  let pollingWorkItems = false;
  let activePoll: Promise<void> | null = null;
  let cooldownUntilMs = 0;
  let rateLimitFailures = 0;
  let authDisabled = false;
  let authWarned = false;

  const shouldSkipGitHubCalls = (): boolean => authDisabled || Date.now() < cooldownUntilMs;

  // Records a poll failure for a session and reports whether it should still count
  // toward this cycle's CI-active hysteresis flag. Returns false once the session has
  // failed more than CI_HYSTERESIS_ERROR_TOLERANCE cycles in a row, so a persistently
  // erroring session can't wedge the flag true forever.
  const countsTowardCiHysteresis = (sessionId: string): boolean => {
    const count = (consecutiveSessionPollErrors.get(sessionId) ?? 0) + 1;
    consecutiveSessionPollErrors.set(sessionId, count);
    return count <= CI_HYSTERESIS_ERROR_TOLERANCE;
  };

  // The workspace file owns the PR binding; a member record's own `pr` can be a
  // stale handoff copy.
  const listPollableSessions = (allSessions: ReturnType<typeof listSessions>) =>
    allSessions.flatMap((record) => {
      const routes = routesForProject(record.project);
      if (!routes || isTerminalSessionStatus(record.status)) return [];
      const { pr: _recordPr, ...session } = record;
      const { pr } = resolveWorkspaceState(deps.dataDir, record);
      const fullPoll = isEligibleForSourcePoll(record, deps.projectId);
      const identity = pr ? { prUrl: pr.url, prNumber: pr.number, repo: pr.repo } : null;
      const boundOwner = identity !== null && admitsPrAlertRecovery(deps.dataDir, record, identity);
      if (!fullPoll && (!identity || !["running", "stopped", "errored"].includes(record.status))) {
        return [];
      }
      const target: SessionRecord = pr ? { ...session, pr } : session;
      return [{ session: target, routes, healthOnly: !fullPoll, boundOwner }];
    });

  const hasTerminalSnapshot = (
    target: ReturnType<typeof listPollableSessions>[number],
  ): boolean => {
    const pr = target.session.pr;
    if (!pr) return false;
    const identity = bindingIdentity(pr);
    return target.routes.every(({ snapshots: scoped }) => {
      const snapshot = matchingSnapshot(scoped.get(target.session.id), identity);
      return (
        snapshot !== undefined &&
        (hasTerminalSignal(snapshot.signals, pr.number) ||
          (target.healthOnly && snapshot.healthOnlyTerminalObserved === true))
      );
    });
  };

  const shouldPollThisTick = (): boolean => {
    refreshPollDisabled();
    if (!adaptive) return true;
    if (Date.now() >= nextEligiblePollAtMs) return true;
    if (lastCycleCiActive) return true;
    for (const target of listPollableSessions(listSessions(deps.dataDir))) {
      const { session } = target;
      if (isSessionPollGated(session, Date.now())) continue;
      // A disabled session whose recheck window is due is no longer gated above, but
      // it was already attempted before being disabled, so the attemptedSessionIds
      // check below would not re-arm the tick. Explicit branch: re-arm immediately
      // rather than waiting on the slow adaptive deadline.
      const disabledEntry = permanentPrNotFound.get(session.id);
      if (disabledEntry && isPollDisabledRecheckDue(disabledEntry, Date.now())) return true;
      if (hasTerminalSnapshot(target)) continue;
      if (!attemptedSessionIds.has(session.id)) return true;
      if (
        hasRecentSessionUserAction(
          deps.dataDir,
          session.id,
          ADAPTIVE_ACTIVITY_ACTIONS,
          Date.now() - adaptive.activeGraceMs,
        )
      ) {
        return true;
      }
    }
    return false;
  };

  const handleGitHubSuppressionError = (error: unknown): boolean => {
    const message = extractGithubErrorText(error);
    if (isGitHubBadCredentialsError(message)) {
      authDisabled = true;
      if (!authWarned) {
        authWarned = true;
        deps.logger.warn?.(
          `[source:${deps.projectId}/${deps.sourceId}] GitHub polling disabled: Bad credentials`,
        );
        logSpurEvent(deps.dataDir, {
          event: "source.auth.disabled",
          level: "error",
          projectId: deps.projectId,
          sourceId: deps.sourceId,
          message: `GitHub polling disabled for ${deps.projectId}/${deps.sourceId}: Bad credentials`,
        });
      }
      return true;
    }
    if (!isGitHubRateLimitError(message)) {
      return false;
    }

    rateLimitFailures += 1;
    const nowMs = Date.now();
    const resetMs = parseResetDeadlineMs(message, nowMs);
    const fallbackMs = Math.min(
      RATE_LIMIT_BACKOFF_BASE_MS * 2 ** (rateLimitFailures - 1),
      RATE_LIMIT_BACKOFF_MAX_MS,
    );
    cooldownUntilMs = resetMs ?? nowMs + fallbackMs;
    deps.logger.warn?.(
      `[source:${deps.projectId}/${deps.sourceId}] GitHub rate limit hit; polling paused until ${new Date(
        cooldownUntilMs,
      ).toISOString()}`,
    );
    return true;
  };

  const isSourceAborted = (): boolean => stopped || deps.signal.aborted;

  const commitObservation = ({
    route,
    session,
    healthOnly,
    emitInitial,
    collected,
  }: {
    route: GitHubPollRoute;
    session: SessionRecord;
    healthOnly: boolean;
    emitInitial: boolean;
    collected: GitHubCollectedSignals;
  }): (() => Promise<void>) | undefined => {
    const workspaceId = workspaceIdOf(session);
    const alertOwner = readPrAlertOwnership(deps.dataDir, workspaceId);
    const prIdentity = reviewPrIdentity(collected.data);
    const admitPrAlert = route.config ? deps.githubPolling?.admitPrAlert : undefined;
    const isCurrent = (): boolean => {
      if (isSourceAborted()) return false;
      if (!deps.githubPolling) return true;
      const current = readSession(deps.dataDir, session.id);
      if (
        !current ||
        current.project !== session.project ||
        workspaceIdOf(current) !== workspaceId ||
        isTerminalSessionStatus(current.status)
      )
        return false;
      const pr = resolveWorkspaceState(deps.dataDir, current).pr;
      if (pr ? bindingIdentity(pr) !== prIdentity : session.pr !== undefined) return false;
      const currentOwner = readPrAlertOwnership(deps.dataDir, workspaceId);
      return (
        currentOwner.state === alertOwner.state &&
        (currentOwner.state !== "owned" ||
          (alertOwner.state === "owned" &&
            currentOwner.sessionId === alertOwner.sessionId &&
            currentOwner.ownerRollbackId === alertOwner.ownerRollbackId))
      );
    };
    if (!isCurrent()) return;
    const priorSnapshot = matchingSnapshot(route.snapshots.get(session.id), prIdentity);
    const previous = reviewSnapshotBaseline(priorSnapshot, collected.data.prNumber);
    const next =
      collected.healthSnapshot?.(route.config?.ignoreChecks) ?? new Map(collected.snapshot);
    // UNKNOWN mergeability cannot clear an existing conflict or behind observation.
    for (const kind of ["merge_conflict", "out_of_date"]) {
      const previousSignal = previous?.get(kind);
      if (
        collected.mergeableUnknown &&
        !collected.behindCleared &&
        previousSignal &&
        !next.has(kind)
      ) {
        next.set(kind, previousSignal);
      }
    }
    const alertReady =
      allowsPrAlertIdentity(deps.dataDir, session, collected.data) &&
      (!healthOnly ||
        alertOwner.state === "owned" ||
        admitsLegacyPrAlertRecovery(deps.dataDir, session, collected.data));
    const rollbackId =
      alertReady && alertOwner.state === "owned" && alertOwner.sessionId === session.id
        ? alertOwner.ownerRollbackId
        : undefined;
    const recheckRollback =
      rollbackId !== undefined && rollbackId !== priorSnapshot?.ownerRollbackId;
    const migrateInactiveAlert =
      admitPrAlert !== undefined &&
      session.status !== "running" &&
      priorSnapshot?.prIdentity === undefined;
    const observedRollbackId = rollbackId ?? priorSnapshot?.ownerRollbackId;
    if (!alertReady) {
      for (const kind of PR_ALERT_KINDS) next.delete(kind);
    }
    if (
      [...next.keys()].some(isLaneVerdictKey) &&
      !allowsLaneVerdict(deps.dataDir, session, collected.data)
    ) {
      for (const key of next.keys()) if (isLaneVerdictKey(key)) next.delete(key);
    }
    const firstCi = next.get("ci_failed");
    if (firstCi && !firstCi.ciRun && !previous?.has("ci_failed") && alertOwner.state === "owned") {
      next.delete("ci_failed");
    }
    const behindSignal = next.get("out_of_date");
    const previousBehind = previous?.get("out_of_date");
    const behindState = collected.behindCleared
      ? "clear"
      : collected.mergeConflictConfirmed
        ? "conflict"
        : behindSignal && !collected.mergeableUnknown
          ? "behind"
          : undefined;
    const behindObservation =
      admitPrAlert && alertReady && behindState
        ? observeGitHubBehindEpisode(
            deps.dataDir,
            session.id,
            prIdentity,
            behindState,
            previousBehind !== undefined,
            collected.behindObservationOrder,
            session.project,
          )
        : undefined;
    const staleBehind = behindObservation?.status === "stale";
    const behindEpisode =
      behindObservation?.status === "current" ? behindObservation.episodeId : undefined;
    if (staleBehind) {
      // This route's earlier queued work can still be current. Reject the
      // out-of-order update without consuming or replacing its pending state.
      if (previousBehind) next.set("out_of_date", previousBehind);
      else next.delete("out_of_date");
    } else if (behindSignal && behindEpisode !== undefined) {
      next.set("out_of_date", {
        ...behindSignal,
        revision: `${behindSignal.revision ?? ""}:behind:${behindEpisode}`,
      });
    }
    const candidates = new Map(
      [...next.values()]
        .filter((signal) =>
          previous
            ? reviewSignalChanged(previous.get(signal.key), signal)
            : emitInitial && !signal.resolvedThread,
        )
        .map((signal) => [signal.key, signal]),
    );
    for (const key of PR_ALERT_KINDS) {
      const signal = next.get(key);
      if (!signal || candidates.has(key)) continue;
      if (
        priorSnapshot?.pendingPrAlertKinds?.includes(key) ||
        (key === "out_of_date" &&
          behindEpisode !== undefined &&
          previous?.get(key)?.revision !== signal.revision) ||
        ((!previous || recheckRollback || migrateInactiveAlert) &&
          (key !== "ci_failed" || signal.ciRun))
      ) {
        candidates.set(key, signal);
      }
    }
    if (staleBehind) candidates.delete("out_of_date");
    const restoreReplayId = readGitHubMergeConflictRestoreReplay(
      deps.dataDir,
      route.projectId,
      route.sourceId,
      session.id,
    );
    const mergeConflictSignal = next.get("merge_conflict");
    if (restoreReplayId && mergeConflictSignal) {
      candidates.set("merge_conflict", {
        ...mergeConflictSignal,
        revision: `${mergeConflictSignal.revision ?? ""}:restore:${restoreReplayId}`,
      });
    }
    const baselined = lifecycleBaselined.has(session.id);
    const labelsBaselined = priorSnapshot?.labelEventsBaselined === prIdentity;
    const toEmit = [...candidates.values()].filter((signal) =>
      healthOnly
        ? isPrAlertEvent(`github:${signal.kind}`)
        : (baselined || !LIFECYCLE_KINDS.has(signal.kind)) &&
          (labelsBaselined || !LABEL_KINDS.has(signal.kind)),
    );
    const alerts = admitPrAlert
      ? toEmit.filter((signal) => isPrAlertEvent(`github:${signal.kind}`))
      : [];
    const pendingPrAlertKinds = alerts.map((signal) => signal.key);
    if (
      staleBehind &&
      previousBehind &&
      priorSnapshot?.pendingPrAlertKinds?.includes("out_of_date")
    ) {
      pendingPrAlertKinds.push("out_of_date");
    }
    const healthOnlyTerminalObserved =
      healthOnly && hasTerminalSignal(next, collected.data.prNumber);
    if (healthOnly) {
      // Only full polls own the lifecycle baseline. A terminal signal here
      // would skip the first full poll that can emit the transition.
      for (const [key, signal] of next) {
        if (LIFECYCLE_KINDS.has(signal.kind)) next.delete(key);
      }
      for (const [key, signal] of previous ?? []) {
        if (!isPrAlertEvent(`github:${signal.kind}`)) next.set(key, signal);
      }
    }
    const priorClearId = previous ? priorSnapshot?.mergeConflictClearId : undefined;
    const mergeConflictClearId =
      !next.has("merge_conflict") && (!priorClearId || previous?.has("merge_conflict"))
        ? randomUUID()
        : priorClearId;
    const nextSnapshot: ReviewSnapshot = {
      prNumber: collected.data.prNumber,
      prIdentity,
      signals: next,
      ...(!healthOnly || labelsBaselined ? { labelEventsBaselined: prIdentity } : {}),
      ...(mergeConflictClearId !== undefined ? { mergeConflictClearId } : {}),
      ...(observedRollbackId !== undefined ? { ownerRollbackId: observedRollbackId } : {}),
      ...(healthOnlyTerminalObserved ? { healthOnlyTerminalObserved: true } : {}),
      ...(pendingPrAlertKinds.length > 0 ? { pendingPrAlertKinds } : {}),
    };
    const persist = (snapshot: ReviewSnapshot): void => {
      writeReviewSourceSnapshot(
        deps.dataDir,
        "github",
        route.projectId,
        route.sourceId,
        session.id,
        snapshot,
      );
      route.snapshots.set(session.id, snapshot);
    };
    persist(nextSnapshot);
    if (!healthOnly && !baselined) {
      recordLifecycleBaselinedSession(deps.dataDir, route.projectId, route.sourceId, session.id);
      lifecycleBaselined.add(session.id);
    }
    const data = {
      ...collected.data,
      ...(mergeConflictClearId !== undefined ? { mergeConflictClearId } : {}),
    };
    if (route === localRoute) {
      emitSignalsByKind(
        deps,
        data,
        toEmit.filter((signal) => !alerts.includes(signal)),
      );
    }
    const clearRestoreReplay = (): void => {
      if (
        restoreReplayId &&
        readGitHubMergeConflictRestoreReplay(
          deps.dataDir,
          route.projectId,
          route.sourceId,
          session.id,
        ) === restoreReplayId
      ) {
        clearGitHubMergeConflictRestoreReplay(
          deps.dataDir,
          route.projectId,
          route.sourceId,
          session.id,
        );
      }
    };
    if (!admitPrAlert || alerts.length === 0) {
      clearRestoreReplay();
      return;
    }
    // The queue prunes against the current signals. Pending kinds keep an alert
    // eligible across restart until admitted. Await them after synchronous
    // dispatch of all ordinary observations that share the pagination commit.
    return async () => {
      const pending = new Set(nextSnapshot.pendingPrAlertKinds);
      for (const signal of alerts) {
        if (!isCurrent()) return;
        const canAdmit =
          signal.kind === "out_of_date"
            ? () =>
                isCurrent() &&
                isCurrentGitHubBehindEpisode(
                  deps.dataDir,
                  session.id,
                  prIdentity,
                  signal.revision,
                  {
                    projectId: session.project,
                  },
                )
            : isCurrent;
        if (!canAdmit()) continue;
        const occurrenceId = createHash("sha256")
          .update(
            JSON.stringify([
              route.projectId,
              workspaceId,
              session.id,
              rollbackId,
              prIdentity,
              signal.key,
              signal.revision,
              signal.changeKey,
              signal.ciRun,
              signal.text,
            ]),
          )
          .digest("hex");
        const accepted = await admitPrAlert(
          {
            projectId: route.projectId,
            sourceId: route.sourceId,
            name: `github:${signal.kind}`,
            occurrenceId,
            data: { ...data, signals: [signal] },
          },
          canAdmit,
          healthOnly,
        );
        if (!isCurrent()) return;
        if (accepted) pending.delete(signal.key);
      }
      if (pending.size !== pendingPrAlertKinds.length) {
        persist({ ...nextSnapshot, pendingPrAlertKinds: [...pending] });
      }
      if (!pending.has("merge_conflict")) clearRestoreReplay();
    };
  };

  const pollSignals = async (emitInitial: boolean): Promise<void> => {
    if (stopped || deps.signal.aborted || polling || shouldSkipGitHubCalls()) return;
    polling = true;
    try {
      refreshPollDisabled();
      const allSessions = listSessions(deps.dataDir);
      const sessions = listPollableSessions(allSessions);
      const currentSessionIds = new Set(sessions.map(({ session }) => session.id));
      // Persisted per-session state prunes on absence from disk, never on poll
      // eligibility: a session that loses eligibility for one cycle (stopped into a
      // non-parked status, worktree temporarily gone) must keep its snapshot and
      // lifecycle baseline, or the source re-baselines and re-emits on its return.
      const existingSessionIds = new Set(allSessions.map((session) => session.id));
      let cycleCiActive = false;
      let cycleHadPollError = false;
      // Cycle-scoped: a batch-level failure logs one source.poll.error for every
      // member sharing its dedupeKey, not one per session (D4). Per-session backoff
      // and CI hysteresis below stay unconditional.
      const loggedBatchFailures = new Set<string>();
      const pollableSessions = [];
      const pendingAdmissions: Array<() => Promise<void>> = [];

      for (const target of sessions) {
        const { session } = target;
        // Skip only when the session is bound to a PR and the snapshot's terminal
        // signal is *for that PR*: terminal state, no new signals possible, and
        // re-polling burns the shared gh rate limit. Scoped by PR number so a
        // rebind to a new PR (`spur slots --link pr=...`) is always polled again —
        // a stale terminal snapshot from the PR the session used to be bound to
        // must never mute it. Unbound sessions are always polled (the only local
        // authority for "the current PR" is `session.pr`; see decision 2).
        // The snapshot persists to disk and reloads at startup, so the skip is
        // sticky across restarts: a CLOSED PR later reopened won't be re-detected
        // while the session stays bound to that PR number (no `reopened` lifecycle
        // kind exists). MERGED is unconditionally terminal.
        if (isSessionPollGated(session, Date.now())) continue;
        if (hasTerminalSnapshot(target)) continue;
        pollableSessions.push(target);
      }

      const { results: collectedBySession, commit: commitReviewState } =
        await stageGitHubSignalsBatch(
          pollableSessions.map(({ session }) => session),
          deps.dataDir,
          deps.projectId,
          deps.sourceId,
          deps.config.maxReviewBatchTargets,
          deps.config.selfMarker,
          deps.config.ignoreChecks,
          {
            healthOnly: new Set(
              pollableSessions
                .filter((target) => target.healthOnly)
                .map(({ session }) => session.id),
            ),
            boundOwners: new Set(
              pollableSessions
                .filter((target) => target.boundOwner)
                .map(({ session }) => session.id),
            ),
          },
        );
      // The code below is synchronous, so this is its only abort point. An abandoned
      // poll must neither emit nor persist: a replacement generation may already hold a
      // newer baseline, and the next poll recomputes from the last persisted one.
      // (Read through a call: TS keeps the entry guard's `aborted === false` narrowing
      // across the await otherwise.)
      if (isSourceAborted()) return;
      // Cursors advance with the emit below: committed earlier, an abort between would skip
      // pages no generation delivered.
      commitReviewState();
      for (const { session, routes, healthOnly } of pollableSessions) {
        if (isSourceAborted()) return;
        try {
          const batchResult = collectedBySession.get(session.id);
          if (batchResult?.status !== "skipped" || batchResult.reason !== "capacity") {
            attemptedSessionIds.add(session.id);
          }
          if (!batchResult || batchResult.status === "skipped") continue;
          // Consumes this session's recheck window: reached only when a request was
          // actually made (skipped results `continue`d above). A probe that throws
          // below (permanent-not-found again, or transient) still burns it; a
          // successful probe burns it and clears the entry via the recovery block
          // below anyway.
          if (permanentPrNotFound.has(session.id)) {
            safeMarkPollDisabledChecked(session.id, Date.now());
          }
          if (batchResult.status === "error") throw batchResult.error;
          const collected = batchResult.collected;
          if (collected?.ciActive) {
            cycleCiActive = true;
          }
          // A failed CI-check fetch is not a clean observation: it must not count
          // toward letting this cycle lower the CI-active hysteresis flag (see the
          // cycleHadPollError comment below), even though collectSignals itself
          // returned successfully. `!collected` (PR genuinely gone/not found) is a
          // clean observation, not a failure — only a failed checks fetch resets the
          // session's error streak below.
          if (collected?.ciCheckFetchFailed) {
            if (countsTowardCiHysteresis(session.id)) cycleHadPollError = true;
          } else {
            consecutiveSessionPollErrors.delete(session.id);
            transientPollBackoff.delete(session.id);
          }
          if (!collected) {
            for (const route of routes) {
              route.snapshots.delete(session.id);
              deleteReviewSourceSnapshot(
                deps.dataDir,
                "github",
                route.projectId,
                route.sourceId,
                session.id,
              );
              clearGitHubMergeConflictRestoreReplay(
                deps.dataDir,
                route.projectId,
                route.sourceId,
                session.id,
              );
            }
            continue;
          }

          // `collected` truthy is the only proof the PR resolved — a clean not-found
          // above must never clear the disable, since that is the same negative
          // answer arriving without an exception.
          if (permanentPrNotFound.has(session.id)) {
            permanentPrNotFound.delete(session.id);
            safeClearPollDisabled(session.id);
            deps.logger.warn?.(
              `[source:${deps.projectId}/${deps.sourceId}] signal polling re-enabled for ${session.id}: PR #${collected.data.prNumber} resolved`,
            );
            logSpurEvent(deps.dataDir, {
              event: "source.poll.enabled",
              level: "warn",
              projectId: deps.projectId,
              sourceId: deps.sourceId,
              sessionId: session.id,
              message: `Signal polling re-enabled for ${deps.projectId}/${deps.sourceId}/${session.id}: PR #${collected.data.prNumber} resolved`,
              details: { prNumber: collected.data.prNumber },
            });
          }

          for (const route of routes) {
            const admit = commitObservation({ route, session, healthOnly, emitInitial, collected });
            if (admit) pendingAdmissions.push(admit);
          }
        } catch (error) {
          if (isSourceAborted()) return;
          const message = extractGithubErrorText(error);
          if (session.pr && isGitHubPermanentNotFoundError(message, session.pr.number)) {
            if (permanentPrNotFound.get(session.id)?.prNumber !== session.pr.number) {
              const nowMs = Date.now();
              const prIdentity = bindingIdentity(session.pr);
              permanentPrNotFound.set(session.id, {
                prNumber: session.pr.number,
                prIdentity,
                disabledAtMs: nowMs,
                lastCheckedAtMs: nowMs,
              });
              safeRecordPollDisabled(session.id, session.pr.number, nowMs, prIdentity);
              deps.logger.warn?.(
                `[source:${deps.projectId}/${deps.sourceId}] signal polling disabled for ${session.id}: PR #${session.pr.number} not found`,
              );
              logSpurEvent(deps.dataDir, {
                event: "source.poll.disabled",
                level: "warn",
                projectId: deps.projectId,
                sourceId: deps.sourceId,
                sessionId: session.id,
                message: `Signal polling disabled for ${deps.projectId}/${deps.sourceId}/${session.id}: PR #${session.pr.number} not found`,
                details: { prNumber: session.pr.number },
              });
            }
            transientPollBackoff.delete(session.id);
            consecutiveSessionPollErrors.delete(session.id);
            continue;
          }
          if (handleGitHubSuppressionError(error)) return;
          if (countsTowardCiHysteresis(session.id)) cycleHadPollError = true;
          // A batch-level failure (GitHubReviewBatchError) shares one dedupeKey across
          // every co-batched member: log it once per cycle, not once per member. Every
          // member still gets its own warn-worthy backoff update below regardless.
          const dedupeKey = error instanceof GitHubReviewBatchError ? error.dedupeKey : null;
          const alreadyLogged = dedupeKey !== null && loggedBatchFailures.has(dedupeKey);
          if (dedupeKey !== null) loggedBatchFailures.add(dedupeKey);
          if (!alreadyLogged) {
            deps.logger.warn?.(
              `[source:${deps.projectId}/${deps.sourceId}] failed to poll ${session.id}: ${message}`,
            );
            logSpurEvent(deps.dataDir, {
              event: "source.poll.error",
              level: "error",
              projectId: deps.projectId,
              sourceId: deps.sourceId,
              sessionId: session.id,
              message: `Signal poll failed for ${deps.projectId}/${deps.sourceId}/${session.id}: ${message}`,
            });
          }
          const existingBackoff = transientPollBackoff.get(session.id);
          const failures = (existingBackoff?.failures ?? 0) + 1;
          transientPollBackoff.set(session.id, {
            failures,
            nextRetryAtMs:
              Date.now() +
              Math.min(
                SESSION_POLL_BACKOFF_BASE_MS * 2 ** (failures - 1),
                SESSION_POLL_BACKOFF_MAX_MS,
              ),
          });
        }
      }

      // A per-session poll error means this cycle's CI observation is incomplete, not
      // that CI stopped: only let the cycle *lower* the hysteresis flag to false when
      // every session was actually observed cleanly. A freshly observed active check
      // still raises it regardless.
      lastCycleCiActive = cycleCiActive || (cycleHadPollError && lastCycleCiActive);

      let retainedAlertSnapshots: Set<string> | undefined;
      for (const route of [localRoute, ...[...foreignRoutes.values()].flat()]) {
        for (const sessionId of [...route.snapshots.keys()]) {
          if (!existingSessionIds.has(sessionId)) {
            // Keep positive and negative observations until the matching durable
            // alert settles. A missing snapshot cannot authorize fallback.
            retainedAlertSnapshots ??= new Set(
              [...readPendingSendBatches(deps.dataDir, { strict: true }).values()].flatMap(
                (record) =>
                  record.prAlert
                    ? [JSON.stringify([record.projectId, record.sourceId, record.batch.sessionId])]
                    : [],
              ),
            );
            if (
              retainedAlertSnapshots.has(
                JSON.stringify([route.projectId, route.sourceId, sessionId]),
              )
            )
              continue;
            route.snapshots.delete(sessionId);
            deleteReviewSourceSnapshot(
              deps.dataDir,
              "github",
              route.projectId,
              route.sourceId,
              sessionId,
            );
            clearGitHubMergeConflictRestoreReplay(
              deps.dataDir,
              route.projectId,
              route.sourceId,
              sessionId,
            );
            removeLifecycleBaselinedSession(
              deps.dataDir,
              route.projectId,
              route.sourceId,
              sessionId,
            );
            if (route === localRoute) lifecycleBaselined.delete(sessionId);
          }
        }
      }
      pruneIgnoredFeedback(existingSessionIds);

      for (const sessionId of [...attemptedSessionIds]) {
        if (!currentSessionIds.has(sessionId)) attemptedSessionIds.delete(sessionId);
      }

      for (const sessionId of [...consecutiveSessionPollErrors.keys()]) {
        if (!currentSessionIds.has(sessionId)) consecutiveSessionPollErrors.delete(sessionId);
      }

      // Prunes on absence from ALL sessions on disk (existingSessionIds), not
      // eligibility (currentSessionIds): a stopped or stale-parked session keeps
      // its entry. This is the one legitimate multi-key registry write: the map it
      // writes is a FRESH readGitHubPollDisabled minus the dead ids, never the cache,
      // and there is no await between that read and the write so no
      // concurrent poll-enable can interleave and be clobbered.
      for (const sessionId of [...permanentPrNotFound.keys()]) {
        if (!existingSessionIds.has(sessionId)) permanentPrNotFound.delete(sessionId);
      }
      for (const sessionId of [...pendingPollDisabledOverrides.keys()]) {
        if (!existingSessionIds.has(sessionId)) pendingPollDisabledOverrides.delete(sessionId);
      }
      const freshPollDisabled = readGitHubPollDisabled(deps.dataDir, deps.projectId, deps.sourceId);
      let prunedPollDisabled = false;
      for (const sessionId of [...freshPollDisabled.keys()]) {
        if (!existingSessionIds.has(sessionId)) {
          freshPollDisabled.delete(sessionId);
          prunedPollDisabled = true;
        }
      }
      if (prunedPollDisabled) {
        try {
          writeGitHubPollDisabled(deps.dataDir, deps.projectId, deps.sourceId, freshPollDisabled);
        } catch (error) {
          deps.logger.warn?.(
            `[source:${deps.projectId}/${deps.sourceId}] failed to prune poll-disabled registry: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }

      for (const sessionId of [...transientPollBackoff.keys()]) {
        if (!currentSessionIds.has(sessionId)) transientPollBackoff.delete(sessionId);
      }
      for (const admit of pendingAdmissions) {
        if (isSourceAborted()) return;
        await admit();
      }
    } finally {
      polling = false;
    }
  };

  const syncWorkItems = async (): Promise<void> => {
    if (
      !deps.config.query ||
      !seenWorkItems ||
      stopped ||
      deps.signal.aborted ||
      pollingWorkItems ||
      shouldSkipGitHubCalls()
    ) {
      return;
    }
    pollingWorkItems = true;
    try {
      await pollWorkItems(deps, deps.config.query, seenWorkItems);
    } catch (error) {
      if (handleGitHubSuppressionError(error)) return;
      const message = extractGithubErrorText(error);
      deps.logger.warn?.(
        `[source:${deps.projectId}/${deps.sourceId}] work-item poll failed: ${message}`,
      );
      logSpurEvent(deps.dataDir, {
        event: "source.work_item_poll.error",
        level: "error",
        projectId: deps.projectId,
        sourceId: deps.sourceId,
        message: `Work-item poll failed for ${deps.projectId}/${deps.sourceId}: ${message}`,
      });
    } finally {
      pollingWorkItems = false;
    }
  };

  const pollCycle = (emitInitial: boolean): Promise<void> => {
    if (stopped || deps.signal.aborted) return Promise.resolve();
    if (activePoll) return activePoll;
    activePoll = Promise.resolve().then(async () => {
      // No refreshPollDisabled() here: pollSignals (called synchronously below, with no
      // await in between) does its own refresh at its try-block entry, and the interval
      // tick path already refreshed in shouldPollThisTick immediately before calling this.
      // Captured before pollSignals runs: if a cooldown/auth-disabled gate was
      // already active going into this cycle, no real polling happened, so the
      // adaptive deadline must not move — otherwise it silently consumes the
      // slow window during an outage instead of resuming promptly once it lifts.
      const skippedByCooldown = shouldSkipGitHubCalls();
      const adaptiveDeadlineAtStart = nextEligiblePollAtMs;
      try {
        if (stopped || deps.signal.aborted) return;
        await runGhPollCycle(
          { kind: "github_source", projectId: deps.projectId, sourceId: deps.sourceId },
          async () => {
            await pollSignals(emitInitial);
            if (shouldSkipGitHubCalls()) return;
            await syncWorkItems();
            if (!shouldSkipGitHubCalls()) {
              rateLimitFailures = 0;
            }
          },
        );
      } finally {
        if (adaptive && !skippedByCooldown && Date.now() >= adaptiveDeadlineAtStart) {
          nextEligiblePollAtMs = Date.now() + adaptive.slowIntervalMs;
        }
        activePoll = null;
      }
    });
    return activePoll;
  };

  // Fire-and-forget cycles (tick, deferred start, runOnStart) end here: a throw is
  // logged once for that cycle and the next tick polls again. The awaited startup
  // cycle is not routed through it, so start() still rejects there.
  const reportPollCycleFailure = (error: unknown): void => {
    const message = extractGithubErrorText(error);
    deps.logger.warn?.(`[source:${deps.projectId}/${deps.sourceId}] poll cycle failed: ${message}`);
    logSpurEvent(deps.dataDir, {
      event: "source.poll_cycle.error",
      level: "error",
      projectId: deps.projectId,
      sourceId: deps.sourceId,
      message: `Poll cycle failed for ${deps.projectId}/${deps.sourceId}: ${message}`,
    });
  };

  // pollCycle hands back the in-flight cycle when one is running: attach the
  // catch only to a cycle this call started, so a failure is reported once.
  const firePollCycle = (emitInitial: boolean): void => {
    if (activePoll) return;
    pollCycle(emitInitial).catch(reportPollCycleFailure);
  };

  const timer = startInterval(() => {
    if (!pollingStarted) return;
    try {
      if (!shouldPollThisTick()) return;
    } catch (error) {
      reportPollCycleFailure(error);
      return;
    }
    firePollCycle(false);
  }, deps.config.intervalMs);

  if (!deps.config.runOnStart && pollingStarted) {
    if (deps.deferInitialSync) {
      firePollCycle(false);
    } else {
      await pollCycle(false);
    }
  }

  return {
    async stop(): Promise<void> {
      stopped = true;
      clearInterval(timer);
      await activePoll;
    },
    ...(deps.config.runOnStart
      ? {
          runOnStart(): void {
            if (pollingStarted) firePollCycle(true);
          },
        }
      : {}),
    ...(deps.githubPolling
      ? {
          startPolling(): void {
            if (pollingStarted || stopped) return;
            pollingStarted = true;
            if (!deps.config.runOnStart) firePollCycle(false);
          },
        }
      : {}),
    clearPollDisabledOverride(sessionId: string): number | null {
      const pending = pendingPollDisabledOverrides.get(sessionId)?.prNumber ?? null;
      pendingPollDisabledOverrides.delete(sessionId);
      // Also drop the live gate, not just the override. Both isSessionPollGated
      // call sites already run refreshPollDisabled first in the same
      // synchronous entry, which would otherwise re-derive an up-to-date
      // permanentPrNotFound from disk + overrides on its own — this delete's
      // real value is covering the case where that refresh's disk read
      // throws and leaves the stale map in place instead.
      permanentPrNotFound.delete(sessionId);
      return pending;
    },
  };
}

export const githubSourceModule: SourceModule<GitHubSourceConfig> = {
  type: "github",
  start: startGitHubSource,
};
