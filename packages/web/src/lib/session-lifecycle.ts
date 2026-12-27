import type { SessionLifecycleSnapshot, SessionTransition, SpurSessionView } from "./types";

export const CLOSE_SESSION_TOOLTIP =
  "Stop the agent and services, delete artifacts, remove the worktree";

export function killConfirmText(sessionId: string): string {
  return `Kill session ${sessionId}? This forces cleanup even with local changes.`;
}

/** Client-only transitions: no daemon receipt, a read showing this status settles them. */
const CONFIRMED_STATUS: Partial<Record<SessionTransition, string>> = {
  pause: "stopped",
  kill: "killed",
};
/** A held client-only intent with no confirming read by then is released. */
export const CLIENT_TRANSITION_HOLD_MS = 20_000;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readLifecycleSnapshot(value: unknown): SessionLifecycleSnapshot | null {
  if (
    !record(value) ||
    typeof value.instanceId !== "string" ||
    !value.instanceId.trim() ||
    !Number.isSafeInteger(value.revision) ||
    Number(value.revision) < 0
  )
    return null;
  const operation = value.operation;
  if (operation === null)
    return value.revision === 0 ? (value as unknown as SessionLifecycleSnapshot) : null;
  if (
    !record(operation) ||
    typeof operation.operationId !== "string" ||
    !operation.operationId.trim() ||
    operation.operationId.length > 128 ||
    operation.operationId.trim() !== operation.operationId ||
    !["complete", "restore", "reopen"].includes(String(operation.action)) ||
    !["pending", "succeeded", "failed"].includes(String(operation.phase)) ||
    Number(value.revision) === 0 ||
    !Array.isArray(operation.targetIds) ||
    !operation.targetIds.every((id) => typeof id === "string" && id.length > 0) ||
    !Array.isArray(operation.outcomes) ||
    !operation.outcomes.every(
      (outcome) =>
        record(outcome) &&
        typeof outcome.sessionId === "string" &&
        operation.targetIds instanceof Array &&
        operation.targetIds.includes(outcome.sessionId) &&
        (outcome.phase === "succeeded" || outcome.phase === "failed"),
    )
  )
    return null;
  if (operation.phase === "pending" && operation.outcomes.length > 0) return null;
  const targets = new Set(operation.targetIds);
  const outcomes = new Set(operation.outcomes.map((outcome) => outcome.sessionId));
  if (
    targets.size !== operation.targetIds.length ||
    outcomes.size !== operation.outcomes.length ||
    (operation.phase !== "pending" && outcomes.size !== targets.size)
  )
    return null;
  return value as unknown as SessionLifecycleSnapshot;
}

export interface LifecycleRead {
  generation: number;
  sequence: number;
}
export interface LifecycleIntent {
  operationId: string;
  generation: number;
  instanceId: string;
  action: SessionTransition;
  revisions: ReadonlyMap<string, number>;
}

/** Mounted consumer ordering; the daemon owns all work after its receipt arrives. */
export class SessionLifecycleConsumer {
  instanceId: string | null = null;
  generation = 0;
  private sequence = 0;
  private acceptedSequence = 0;
  private retired = new Set<string>();
  private rows = new Map<string, SpurSessionView>();
  private rejectedRows = new Set<string>();
  private intents = new Map<
    string,
    { owner: LifecycleIntent; source: SpurSessionView; heldUntil?: number }
  >();
  private expired: string[] = [];

  constructor(private readonly now: () => number = Date.now) {}

  beginRead(): LifecycleRead {
    return { generation: this.generation, sequence: ++this.sequence };
  }

  accept(
    instanceId: string,
    rows: readonly SpurSessionView[],
    read: LifecycleRead,
  ): SpurSessionView[] | null {
    if (
      read.generation !== this.generation ||
      read.sequence < this.acceptedSequence ||
      !instanceId.trim() ||
      this.retired.has(instanceId)
    )
      return null;
    for (const row of rows) {
      const snapshot = readLifecycleSnapshot(row.lifecycle);
      if (
        !snapshot ||
        snapshot.instanceId !== instanceId ||
        (snapshot.operation && !snapshot.operation.targetIds.includes(row.id))
      )
        throw new Error("Invalid session lifecycle snapshot");
    }
    if (this.instanceId !== instanceId) {
      if (this.instanceId !== null) {
        this.retired.add(this.instanceId);
        this.generation += 1;
      }
      this.instanceId = instanceId;
      this.rows.clear();
      this.intents.clear();
    }
    this.acceptedSequence = read.sequence;
    this.rejectedRows.clear();
    const accepted = rows.map((row) => this.acceptRow(row));
    const now = this.now();
    for (const [id, intent] of this.intents)
      if (intent.heldUntil !== undefined && intent.heldUntil <= now) {
        this.intents.delete(id);
        this.expired.push(id);
      }
    return accepted;
  }

  private acceptRow(row: SpurSessionView): SpurSessionView {
    const snapshot = row.lifecycle;
    const previous = this.rows.get(row.id);
    if (previous?.lifecycle && previous.lifecycle.revision > snapshot.revision) {
      this.rejectedRows.add(row.id);
      return previous;
    }
    this.rows.set(row.id, row);
    const intent = this.intents.get(row.id);
    if (
      intent &&
      ((snapshot.operation &&
        (snapshot.operation.operationId === intent.owner.operationId ||
          snapshot.revision > (intent.source.lifecycle?.revision ?? 0))) ||
        row.status === CONFIRMED_STATUS[intent.owner.action])
    )
      this.intents.delete(row.id);
    return row;
  }

  acceptMutation(
    row: SpurSessionView,
    owner: LifecycleIntent,
    read?: LifecycleRead,
  ): SpurSessionView | null {
    if (!this.isCurrent(owner)) return null;
    return this.acceptUpdate(row, read, true);
  }

  acceptUpdate(
    row: SpurSessionView,
    read?: LifecycleRead,
    allowNewerReceipt = false,
  ): SpurSessionView | null {
    if (read && read.generation !== this.generation) return null;
    const snapshot = readLifecycleSnapshot(row.lifecycle);
    if (
      !snapshot ||
      snapshot.instanceId !== this.instanceId ||
      (snapshot.operation && !snapshot.operation.targetIds.includes(row.id))
    )
      return null;
    if (read && read.sequence < this.acceptedSequence) {
      // Another scope can publish unrelated rows while a mutation resolves.
      // Only a higher receipt revision can win across that sequence boundary.
      return allowNewerReceipt &&
        snapshot.revision > (this.rows.get(row.id)?.lifecycle.revision ?? 0)
        ? this.acceptRow(row)
        : null;
    }
    this.acceptedSequence = read?.sequence ?? ++this.sequence;
    return this.acceptRow(row);
  }

  reserve(rows: readonly SpurSessionView[], action: SessionTransition): LifecycleIntent | null {
    if (
      !this.instanceId ||
      rows.length === 0 ||
      rows.some(
        (row) =>
          readLifecycleSnapshot(row.lifecycle)?.instanceId !== this.instanceId ||
          this.rows.get(row.id)?.status !== row.status ||
          (this.rows.get(row.id)?.lifecycle.revision ?? 0) > row.lifecycle.revision ||
          this.pending(row.id),
      )
    )
      return null;
    const owner = {
      operationId: crypto.randomUUID(),
      generation: this.generation,
      instanceId: this.instanceId,
      action,
      revisions: new Map(rows.map((row) => [row.id, row.lifecycle?.revision ?? 0])),
    };
    for (const row of rows) this.intents.set(row.id, { owner, source: row });
    return owner;
  }

  isCurrent(owner: LifecycleIntent): boolean {
    if (owner.generation !== this.generation || owner.instanceId !== this.instanceId) return false;
    for (const [id, revision] of owner.revisions) {
      const intent = this.intents.get(id);
      if (intent && intent.owner !== owner) return false;
      const snapshot = this.rows.get(id)?.lifecycle;
      if (
        snapshot &&
        snapshot.revision > revision &&
        snapshot.operation?.operationId !== owner.operationId
      )
        return false;
    }
    return true;
  }

  releaseUnmatched(owner: LifecycleIntent): void {
    if (!this.isCurrent(owner)) return;
    for (const [id, intent] of this.intents)
      if (intent.owner === owner && intent.heldUntil === undefined && !this.rejectedRows.has(id))
        this.intents.delete(id);
  }

  /** Accepted client-only request: keep projecting until a read confirms or the hold expires. */
  hold(owner: LifecycleIntent): void {
    if (!this.isCurrent(owner)) return;
    const heldUntil = this.now() + CLIENT_TRANSITION_HOLD_MS;
    for (const intent of this.intents.values())
      if (intent.owner === owner) intent.heldUntil = heldUntil;
  }

  /** Ids whose held intent expired unconfirmed since the last call. */
  takeExpired(): string[] {
    const expired = this.expired;
    this.expired = [];
    return expired;
  }

  pending(id: string): SessionTransition | null {
    const intent = this.intents.get(id);
    if (intent) return intent.owner.action;
    const operation = this.rows.get(id)?.lifecycle?.operation;
    return operation?.phase === "pending" ? operation.action : null;
  }

  project(rows: readonly SpurSessionView[]): SpurSessionView[] {
    const result = rows.flatMap((row) => {
      if (this.instanceId && row.lifecycle.instanceId !== this.instanceId) return [];
      const current = this.rows.get(row.id);
      return [current && current.lifecycle.revision >= row.lifecycle.revision ? current : row];
    });
    for (const [id, intent] of this.intents)
      if (!result.some((row) => row.id === id)) result.push(intent.source);
    return result.map((row) => projectLifecycleSession(row, this.pending(row.id)));
  }
}

export function projectLifecycleSession<T extends { status: string; state: string }>(
  row: T,
  action: SessionTransition | null = null,
): T {
  switch (action) {
    case null:
      return row;
    case "complete":
      return { ...row, status: "completed", state: "stopped", lifecyclePending: action };
    case "kill":
      return { ...row, status: "killed", state: "killed", lifecyclePending: action };
    case "pause":
      return { ...row, status: "stopped", state: "stopped", lifecyclePending: action };
    case "restore":
    case "reopen":
      return { ...row, status: "running", state: "working", lifecyclePending: action };
  }
}
