import { isEligibleForSourcePoll } from "./event-sources/types.js";
import { GITHUB_CI_PASSED_EVENT, githubCiWakeFromBatch } from "./github-ci-wakes.js";
import { listSessions, readReviewSourceSnapshot, readSession } from "./metadata.js";
import {
  githubFeedbackIdentity,
  isLaneVerdictKey,
  type LiveBranchRole,
} from "./review-providers/github.js";
import { reviewPrIdentity } from "./review-providers/shared.js";
import { workspaceIdOf } from "./session-desk.js";
import { readPrAlertOwnership, resolveWorkspaceState } from "./workspace-store.js";
import {
  isTerminalSessionStatus,
  type PersistedSendBatch,
  type ProjectConfig,
  type ReviewEventData,
  type SessionRecord,
} from "./types.js";

export class PrAlertOwnerRequestError extends Error {
  readonly statusCode: 400 | 409;
  readonly payload: { code: "pr_alert_owner_invalid" | "pr_alert_owner_conflict"; error: string };

  constructor(kind: "invalid" | "conflict", message: string) {
    super(message);
    this.statusCode = kind === "invalid" ? 400 : 409;
    this.payload = {
      code: kind === "invalid" ? "pr_alert_owner_invalid" : "pr_alert_owner_conflict",
      error: message,
    };
  }
}

export function assertPrAlertRoutes(
  project: ProjectConfig,
  allowedTriggers?: readonly string[],
): void {
  const permitted = new Set<string>();
  for (const [id, trigger] of Object.entries(project.triggers)) {
    if (
      "send" in trigger &&
      project.sources[trigger.source]?.type === "github" &&
      (allowedTriggers === undefined || allowedTriggers.includes(id))
    )
      permitted.add(trigger.event);
  }
  for (const event of ["github:ci_failed", "github:merge_conflict"]) {
    if (!permitted.has(event))
      throw new PrAlertOwnerRequestError(
        "invalid",
        `prAlertOwner requires an allowed ${event} send route`,
      );
  }
}

export const PR_ALERT_KINDS = ["ci_failed", "merge_conflict", "out_of_date"] as const;

export function isPrAlertEvent(event: string): boolean {
  return (
    event === GITHUB_CI_PASSED_EVENT || PR_ALERT_KINDS.some((kind) => event === `github:${kind}`)
  );
}

export function allowsPrAlertIdentity(
  dataDir: string,
  session: SessionRecord,
  identity: Pick<ReviewEventData, "prUrl" | "prNumber" | "repo">,
): boolean {
  const owner = readPrAlertOwnership(dataDir, workspaceIdOf(session));
  if (owner.state === "unclaimed") return true;
  if (owner.state !== "owned" || owner.sessionId !== session.id) return false;
  return isCurrentPr(dataDir, session, identity);
}

// The session's current workspace PR binding is the PR the signal is about.
export function isCurrentPr(
  dataDir: string,
  session: SessionRecord,
  identity: Pick<ReviewEventData, "prUrl" | "prNumber" | "repo">,
): boolean {
  if (!identity.prUrl) return false;
  const { pr } = resolveWorkspaceState(dataDir, session);
  if (!pr || pr.number !== identity.prNumber) return false;
  try {
    const actual = githubFeedbackIdentity(identity.prUrl, identity.prNumber, identity.repo);
    const current = githubFeedbackIdentity(pr.url, pr.number, pr.repo);
    return (
      actual.hostname.toLowerCase() === current.hostname.toLowerCase() &&
      actual.repo === current.repo
    );
  } catch {
    return false;
  }
}

// The workspace founder, or a session handed off from it, directly or along a handoff chain.
export function isWorkspaceFounderLine(dataDir: string, session: SessionRecord): boolean {
  const workspaceId = workspaceIdOf(session);
  const visited = new Set<string>();
  let current: SessionRecord | null = session;
  while (current && !visited.has(current.id)) {
    if (current.id === workspaceId) return true;
    if (!current.handoffSourceId || workspaceIdOf(current) !== workspaceId) return false;
    visited.add(current.id);
    try {
      current = readSession(dataDir, current.handoffSourceId);
    } catch {
      return false;
    }
  }
  return false;
}

export function selectPrAlertOwner(
  dataDir: string,
  identity: Pick<ReviewEventData, "prUrl" | "prNumber" | "repo">,
  sessions: readonly SessionRecord[],
): SessionRecord | undefined {
  const explicit: SessionRecord[] = [];
  const closeout: SessionRecord[] = [];
  const founders: SessionRecord[] = [];
  for (const candidate of sessions) {
    if (
      candidate.restrictWrites === true ||
      isTerminalSessionStatus(candidate.status) ||
      !isCurrentPr(dataDir, candidate, identity)
    )
      continue;
    const ownership = readPrAlertOwnership(dataDir, workspaceIdOf(candidate));
    if (ownership.state === "owned" && ownership.sessionId === candidate.id)
      explicit.push(candidate);
    if (ownership.state !== "unclaimed") continue;
    if (candidate.closeoutOwner === true) closeout.push(candidate);
    else if (isWorkspaceFounderLine(dataDir, candidate)) founders.push(candidate);
  }
  const candidates = explicit.length ? explicit : closeout.length ? closeout : founders;
  return candidates.length === 1 ? candidates[0] : undefined;
}

export function selectCiWakeOwner(
  dataDir: string,
  projectId: string,
  identity: Pick<ReviewEventData, "prUrl" | "prNumber" | "repo">,
  sessions: readonly SessionRecord[],
): SessionRecord | undefined {
  return selectPrAlertOwner(
    dataDir,
    identity,
    sessions.filter((candidate) => isEligibleForSourcePoll(candidate, projectId)),
  );
}

export function allowsCiWakeHead(
  dataDir: string,
  projectId: string,
  sourceId: string,
  sessionId: string,
  pr: Pick<ReviewEventData, "prUrl" | "prNumber" | "repo">,
  head: string,
): boolean {
  return ciWakeHeadState(dataDir, projectId, sourceId, sessionId, pr, head) === "current";
}

export function ciWakeHeadState(
  dataDir: string,
  projectId: string,
  sourceId: string,
  sessionId: string,
  pr: Pick<ReviewEventData, "prUrl" | "prNumber" | "repo">,
  head: string,
): "current" | "stale" | "unknown" {
  const snapshot = readReviewSourceSnapshot(dataDir, "github", projectId, sourceId, sessionId);
  if (snapshot === null || snapshot.labelEventsBaselined !== reviewPrIdentity(pr)) return "unknown";
  if (
    [...snapshot.signals.values()].some(
      (signal) => signal.kind === "merged" || signal.kind === "closed",
    )
  )
    return "stale";
  if (!snapshot.headRefOid) return "unknown";
  return snapshot.headRefOid === head ? "current" : "stale";
}

/** Review lane BLOCKED verdict recipient: the claimed PR alert owner, else the workspace founder line. */
export function allowsLaneVerdict(
  dataDir: string,
  session: SessionRecord,
  identity: Pick<ReviewEventData, "prUrl" | "prNumber" | "repo">,
): boolean {
  return readPrAlertOwnership(dataDir, workspaceIdOf(session)).state === "unclaimed"
    ? isWorkspaceFounderLine(dataDir, session) && isCurrentPr(dataDir, session, identity)
    : allowsPrAlertIdentity(dataDir, session, identity);
}

function passesLiveBranchChecks(dataDir: string, session: SessionRecord): boolean {
  return (
    session.worktree === true &&
    session.restrictWrites !== true &&
    session.pr !== undefined &&
    allowsLaneVerdict(dataDir, session, {
      prUrl: session.pr.url,
      prNumber: session.pr.number,
      repo: session.pr.repo,
    })
  );
}

/**
 * The one session per PR-bound workspace that may prove PR head ownership through its live
 * worktree branch: the newest (createdAt, then id) of `sessions` in the workspace that owns a
 * writable Spur worktree and is the lane-verdict recipient. `winners` caches the result per
 * workspace; pass one map per poll cycle. A session that passes the checks but lost to a newer
 * member is "superseded": it never owns by live branch, yet its ownership is unproven, not denied.
 */
export function mayProvePrHeadByLiveBranch(
  dataDir: string,
  session: SessionRecord,
  sessions: readonly SessionRecord[],
  winners: Map<string, string | null>,
): LiveBranchRole {
  if (!passesLiveBranchChecks(dataDir, session)) return "ineligible";
  const workspaceId = workspaceIdOf(session);
  let winner = winners.get(workspaceId);
  if (winner === undefined) {
    let newest: SessionRecord | null = null;
    for (const candidate of sessions) {
      if (workspaceIdOf(candidate) !== workspaceId || !passesLiveBranchChecks(dataDir, candidate)) {
        continue;
      }
      if (
        !newest ||
        candidate.createdAt > newest.createdAt ||
        (candidate.createdAt === newest.createdAt && candidate.id > newest.id)
      ) {
        newest = candidate;
      }
    }
    winner = newest?.id ?? null;
    winners.set(workspaceId, winner);
  }
  return winner === session.id ? "owner" : "superseded";
}

function hasLaneVerdict(batch: PersistedSendBatch): boolean {
  return (
    batch.kind === "review" &&
    batch.providerId === "github" &&
    batch.signals.some((signal) => isLaneVerdictKey(signal.key))
  );
}

/** Batches whose recipient is re-checked at delivery: PR alerts and lane verdicts. */
export function isOwnerGatedBatch(eventName: string, batch: PersistedSendBatch): boolean {
  return isPrAlertEvent(eventName) || hasLaneVerdict(batch);
}

export function allowsPrAlertBatch(
  dataDir: string,
  session: SessionRecord,
  batch: PersistedSendBatch,
): boolean {
  if (batch.kind === "review" && batch.providerId === "github") {
    const wake = githubCiWakeFromBatch(batch);
    if (wake) {
      return (
        selectCiWakeOwner(dataDir, batch.projectId, batch, listSessions(dataDir))?.id ===
          session.id &&
        allowsCiWakeHead(dataDir, batch.projectId, batch.sourceId, session.id, wake.pr, wake.head)
      );
    }
    return hasLaneVerdict(batch)
      ? allowsLaneVerdict(dataDir, session, batch)
      : allowsPrAlertIdentity(dataDir, session, batch);
  }
  return readPrAlertOwnership(dataDir, workspaceIdOf(session)).state === "unclaimed";
}
