import {
  AUTOMATIC_REMINDER_MAX_ATTEMPTS,
  type SessionRecord,
  type TodoHoldWakeState,
  type TodoProjection,
  type TodoWaitTarget,
} from "./types.js";

export const TODO_WAIT_SWEEP_INTERVAL_MS = 60_000;
export const TODO_WAIT_PR_RECHECK_MS = 300_000;
/** Failed-send retry spacing and per-hold skip backoff. */
export const TODO_WAIT_RETRY_MS = 600_000;
export const TODO_HOLD_REMINDER_INTERVAL_MS = 14_400_000;
export const TODO_WAIT_PR_NOT_FOUND_LIMIT = 3;

/** An external hold: its current hold event, and what it waits on (absent: free-text hold). */
export interface HeldExternalItem {
  itemId: string;
  text: string;
  reason: string;
  heldAt: string;
  holdEventId: string;
  waitFor?: TodoWaitTarget[];
}

export function heldExternalItems(projection: TodoProjection): HeldExternalItem[] {
  const held: HeldExternalItem[] = [];
  for (const item of projection.items) {
    const transition = item.latestTransition;
    const last = item.history[item.history.length - 1];
    if (
      item.status !== "held" ||
      transition?.type !== "held" ||
      transition.blocker?.kind !== "external" ||
      last?.type !== "item_held"
    ) {
      continue;
    }
    held.push({
      itemId: item.id,
      text: item.text,
      reason: transition.reason ?? "",
      heldAt: transition.at,
      holdEventId: last.eventId,
      ...(transition.blocker.waitFor ? { waitFor: transition.blocker.waitFor } : {}),
    });
  }
  return held;
}

type SessionWaitRecord = Pick<SessionRecord, "id" | "status" | "stopReason">;

export interface SessionWaitLookup {
  live(id: string): SessionWaitRecord | undefined;
  /** Live records whose handoffSourceId is `id`. */
  successors(id: string): SessionWaitRecord[];
  /** Archived records whose handoffSourceId is `id`. Read only once the live ones all resolved. */
  archivedSuccessors(id: string): SessionWaitRecord[];
  archived(id: string): boolean;
  /** Handoff, reopen or a pending lifecycle operation owns the session right now. */
  inFlight(id: string): boolean;
}

export type SessionWaitOutcome = "completed" | "killed" | "stopped" | "archived" | "missing";

export type SessionWaitResolution =
  | { resolved: true; outcome: SessionWaitOutcome }
  | { resolved: false };

const UNRESOLVED: SessionWaitResolution = { resolved: false };

/**
 * A session wait resolves when the session ended for good: completed, killed, archived, gone, or
 * stopped by the user. Daemon parks and errors do not. A handoff is followed through its live
 * successors, then its archived ones (read only when every live branch resolved), except killed
 * (rolled-back) leaves; in-flight operations never resolve.
 */
export function resolveSessionWait(
  id: string,
  lookup: SessionWaitLookup,
  visited: Set<string> = new Set(),
): SessionWaitResolution {
  if (visited.has(id) || lookup.inFlight(id)) return UNRESOLVED;
  visited.add(id);
  // A live source that is not itself ended (reopened, running, daemon-parked) keeps the wait
  // open whatever its successors did.
  const own = lookup.live(id);
  if (own && !isSessionWaitTerminal(own)) return UNRESOLVED;
  // A rolled-back handoff leaves a killed successor with no successors of its own: ignored. A
  // completed or user-killed successor that handed off further is traversed, so its chain decides.
  const handedOff = (record: SessionWaitRecord): boolean =>
    record.status !== "killed" ||
    lookup.successors(record.id).length > 0 ||
    lookup.archivedSuccessors(record.id).length > 0;
  let last: SessionWaitResolution | undefined;
  for (const successors of [() => lookup.successors(id), () => lookup.archivedSuccessors(id)]) {
    for (const successor of successors().filter(handedOff)) {
      last = resolveSessionWait(successor.id, lookup, visited);
      if (!last.resolved) return UNRESOLVED;
    }
  }
  if (last) return last;
  if (!own) {
    if (lookup.archived(id)) return { resolved: true, outcome: "archived" };
    return { resolved: true, outcome: "missing" };
  }
  return {
    resolved: true,
    outcome:
      own.status === "completed" ? "completed" : own.status === "killed" ? "killed" : "stopped",
  };
}

/** The one rule for a session that ended for good: completed, killed, or stopped by the user. */
export function isSessionWaitTerminal(
  record: Pick<SessionWaitRecord, "status" | "stopReason">,
): boolean {
  return (
    record.status === "completed" ||
    record.status === "killed" ||
    record.status === "paused" ||
    (record.status === "stopped" && record.stopReason === "manual_pause")
  );
}

export type TodoWaitResolution =
  | { target: Extract<TodoWaitTarget, { kind: "pr" }>; outcome: "merged" | "closed" }
  | { target: Extract<TodoWaitTarget, { kind: "session" }>; outcome: SessionWaitOutcome };

export type TodoHoldWakePlan =
  | {
      kind: "wake";
      item: HeldExternalItem;
      resolution: TodoWaitResolution;
      /** Attempts already persisted for this hold. */
      attempts: number;
    }
  | { kind: "reminder"; item: HeldExternalItem; count: number };

/** The wake state of this hold event, when an earlier attempt or delivery recorded one. */
function holdWake(
  item: HeldExternalItem,
  entry: TodoHoldWakeState | undefined,
): TodoHoldWakeState["wake"] {
  return entry?.wake?.holdEventId === item.holdEventId ? entry.wake : undefined;
}

/**
 * True when a wait hold may check its target now: not delivered, under the attempt cap, and past
 * the retry spacing of the last failed attempt. Free-text holds never are.
 */
export function todoWaitCheckDue(
  item: HeldExternalItem,
  entry: TodoHoldWakeState | undefined,
  nowMs: number,
): boolean {
  if (!item.waitFor) return false;
  const wake = holdWake(item, entry);
  if (wake?.delivered || (wake?.attempts ?? 0) >= AUTOMATIC_REMINDER_MAX_ATTEMPTS) return false;
  return !wake || wake.attempts === 0 || nowMs >= Date.parse(wake.at) + TODO_WAIT_RETRY_MS;
}

/**
 * What one held item needs now, or null. A wait hold wakes once per hold event after its target
 * resolved; failed sends retry up to the shared cap, spaced by TODO_WAIT_RETRY_MS. A free-text
 * hold gets up to the shared cap of reminders per item, spaced by TODO_HOLD_REMINDER_INTERVAL_MS.
 */
export function planTodoHoldWake(
  item: HeldExternalItem,
  entry: TodoHoldWakeState | undefined,
  resolution: TodoWaitResolution | null,
  nowMs: number,
): TodoHoldWakePlan | null {
  if (item.waitFor) {
    if (!resolution || !todoWaitCheckDue(item, entry, nowMs)) return null;
    return { kind: "wake", item, resolution, attempts: holdWake(item, entry)?.attempts ?? 0 };
  }
  const count = entry?.reminders?.count ?? 0;
  if (count >= AUTOMATIC_REMINDER_MAX_ATTEMPTS) return null;
  const sinceMs = Math.max(
    Date.parse(item.heldAt),
    Date.parse(entry?.reminders?.at ?? item.heldAt),
  );
  if (nowMs < sinceMs + TODO_HOLD_REMINDER_INTERVAL_MS) return null;
  return { kind: "reminder", item, count };
}

/**
 * The entries after `plan` took effect: a delivered wake, a failed attempt (counted before the
 * send), or one more reminder. Reminder count and wake state of one item are independent.
 */
export function withTodoHoldWake(
  entries: readonly TodoHoldWakeState[],
  plan: TodoHoldWakePlan,
  atIso: string,
  effect: "delivered" | "attempt",
): TodoHoldWakeState[] {
  const known = entries.find((entry) => entry.itemId === plan.item.itemId);
  const next: TodoHoldWakeState =
    plan.kind === "reminder"
      ? { ...known, itemId: plan.item.itemId, reminders: { count: plan.count + 1, at: atIso } }
      : {
          ...known,
          itemId: plan.item.itemId,
          wake: {
            holdEventId: plan.item.holdEventId,
            attempts: effect === "delivered" ? plan.attempts : plan.attempts + 1,
            at: atIso,
            ...(effect === "delivered" ? { delivered: true as const } : {}),
          },
        };
  return known ? entries.map((entry) => (entry === known ? next : entry)) : [...entries, next];
}

/** Drops state of items that are completed, cancelled or gone; open and held items keep theirs. */
export function pruneTodoHoldWakes(
  entries: readonly TodoHoldWakeState[],
  projection: TodoProjection,
): TodoHoldWakeState[] {
  const live = new Set(
    projection.items
      .filter((item) => item.status === "open" || item.status === "held")
      .map((item) => item.id),
  );
  return entries.filter((entry) => live.has(entry.itemId));
}

export function todoHoldWakeMessage(plan: TodoHoldWakePlan): string {
  const { item } = plan;
  const label = `item ${item.itemId} "${item.text}"`;
  if (plan.kind === "reminder") {
    return `Spur ToDo reminder ${plan.count + 1}/${AUTOMATIC_REMINDER_MAX_ATTEMPTS}: held ${label} since ${item.heldAt}: ${item.reason}. Resume it if unblocked. If it waits on another PR or session, resume and hold it again with --wait-pr <url> or --wait-session <id>. Hold ${item.holdEventId}.`;
  }
  const { target } = plan.resolution;
  const awaited = target.kind === "pr" ? `PR ${target.url}` : `session ${target.sessionId}`;
  return `Spur ToDo wait resolved: ${awaited} ${plan.resolution.outcome}. Held ${label}. Resume it with \`"$SPUR_TODO_COMMAND" resume ${item.itemId}\` and continue. Hold ${item.holdEventId}.`;
}
