import { listSessions, readSession } from "./metadata.js";
import { githubFeedbackIdentity, isLaneVerdictKey } from "./review-providers/github.js";
import { workspaceIdOf } from "./session-desk.js";
import {
  readPrAlertOwnership,
  readWorkspaceState,
  resolveWorkspaceState,
} from "./workspace-store.js";
import {
  isTerminalSessionStatus,
  type PersistedSendBatch,
  type ProjectConfig,
  type ReviewEventData,
  type SessionPrBinding,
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
  return PR_ALERT_KINDS.some((kind) => event === `github:${kind}`);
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

export function admitsPrAlertRecovery(
  dataDir: string,
  session: SessionRecord,
  identity: Pick<ReviewEventData, "prUrl" | "prNumber" | "repo">,
  ownerRollbackId?: string | null,
): boolean {
  const owner = readPrAlertOwnership(dataDir, workspaceIdOf(session));
  return (
    owner.state === "owned" &&
    owner.sessionId === session.id &&
    (ownerRollbackId === undefined || (owner.ownerRollbackId ?? null) === ownerRollbackId) &&
    isCurrentPr(dataDir, session, identity)
  );
}

/** Legacy recovery also requires the provider's existing local-head proof. */
export function admitsLegacyPrAlertRecovery(
  dataDir: string,
  session: SessionRecord,
  identity: Pick<ReviewEventData, "prUrl" | "prNumber" | "repo">,
): boolean {
  const workspaceId = workspaceIdOf(session);
  return (
    readPrAlertOwnership(dataDir, workspaceId).state === "unclaimed" &&
    isCurrentPr(dataDir, session, identity) &&
    isWorkspaceFounderLine(dataDir, session) &&
    !listSessions(dataDir, [session.project]).some(
      (member) =>
        member.id !== session.id &&
        workspaceIdOf(member) === workspaceId &&
        !isTerminalSessionStatus(member.status),
    )
  );
}

/** A deleted session can still be the recorded owner of an unchanged PR. */
export function retainsPrAlertClaim(
  dataDir: string,
  workspaceId: string,
  sessionId: string,
  identity: Pick<ReviewEventData, "prUrl" | "prNumber" | "repo">,
  ownerRollbackId: string | undefined,
): boolean {
  const workspace = readWorkspaceState(dataDir, workspaceId);
  return (
    workspace?.prAlertOwner?.state === "owned" &&
    workspace.prAlertOwner.sessionId === sessionId &&
    workspace.prAlertOwner.ownerRollbackId === ownerRollbackId &&
    matchesPr(workspace.pr, identity)
  );
}

// The session's current workspace PR binding is the PR the signal is about.
function isCurrentPr(
  dataDir: string,
  session: SessionRecord,
  identity: Pick<ReviewEventData, "prUrl" | "prNumber" | "repo">,
): boolean {
  return matchesPr(resolveWorkspaceState(dataDir, session).pr, identity);
}

function matchesPr(
  pr: SessionPrBinding | undefined,
  identity: Pick<ReviewEventData, "prUrl" | "prNumber" | "repo">,
): boolean {
  if (!identity.prUrl) return false;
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
function isWorkspaceFounderLine(dataDir: string, session: SessionRecord): boolean {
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
  if (batch.kind === "review" && batch.providerId === "github")
    return hasLaneVerdict(batch)
      ? allowsLaneVerdict(dataDir, session, batch)
      : allowsPrAlertIdentity(dataDir, session, batch);
  return readPrAlertOwnership(dataDir, workspaceIdOf(session)).state === "unclaimed";
}
