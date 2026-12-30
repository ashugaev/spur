import type { QueryClient } from "@tanstack/react-query";
import { readApiErrorMessage, readResponsePayload } from "./json-payload";
import { readLifecycleSnapshot } from "./session-lifecycle";
import {
  isTerminalSession,
  sessionDeskKey,
  type DashboardSession,
  type SpurSessionView,
} from "./types";

interface TagChange {
  add?: string[];
  remove?: string[];
}

export type TagIntent = TagChange | { toggle: string };

export type SessionTagTarget = Pick<
  DashboardSession,
  "id" | "deskKey" | "status" | "lifecycle" | "tags"
>;
type TagSnapshot = { sessions: SpurSessionView[] };
type Receipt = { id: string; deskKey: string; instanceId: string; tags: string[]; owner?: string };
type WriteOutcome =
  | { type: "accepted"; receipt: Receipt }
  | { type: "rejected"; message: string }
  | { type: "unknown"; message?: string };
type TagEdit = {
  caller: string;
  deskKey: string;
  change: TagChange;
  tags: string[];
  confirmed: string[];
  workspaceProjection?: string[];
  read: number;
  callerRead: number;
  ownerChanged?: true;
  phase: "sending" | "unknown" | "settled";
  queued: TagChange[];
  matchingRead?: true;
  summaryTags?: Map<string, string[]>;
  verifying?: true;
};

const CACHE_KEYS = [["sessions"], ["dashboard-project-facets"]];

function ownerKey(row: { id: string; deskKey: string; status: string }): string {
  return isTerminalSession(row) ? `terminal:${row.id}` : `desk:${row.deskKey}`;
}

function snapshotKey(row: SpurSessionView): string {
  return ownerKey({ id: row.id, status: row.status, deskKey: sessionDeskKey(row) });
}

function sameTags(first: string[], second: string[]): boolean {
  return first.length === second.length && first.every((tag, index) => tag === second[index]);
}

function reflectsChange(tags: string[], { add, remove }: TagChange): boolean {
  return (
    !add?.some((tag) => !remove?.includes(tag) && !tags.includes(tag)) &&
    !remove?.some((tag) => tags.includes(tag))
  );
}

function applyChange(tags: string[], { add, remove }: TagChange): string[] {
  return [...new Set([...tags, ...(add ?? [])])].filter((tag) => !remove?.includes(tag));
}

function projectInFlight(edit: TagEdit): string[] {
  return edit.matchingRead
    ? edit.confirmed
    : applyChange(edit.workspaceProjection ?? edit.confirmed, edit.change);
}

function readReceipt(value: unknown): Receipt | undefined {
  if (
    typeof value !== "object" ||
    value === null ||
    !("id" in value) ||
    typeof value.id !== "string"
  ) {
    return;
  }
  const lifecycle = readLifecycleSnapshot("lifecycle" in value ? value.lifecycle : undefined);
  if (!lifecycle) return;
  const slots = "slots" in value ? value.slots : undefined;
  if (slots !== undefined && (typeof slots !== "object" || slots === null || Array.isArray(slots)))
    return;
  const tags = slots && "tags" in slots ? slots.tags : undefined;
  if (tags !== undefined && (!Array.isArray(tags) || !tags.every((tag) => typeof tag === "string")))
    return;
  const deskKey = sessionDeskKey({
    id: value.id,
    workspaceId:
      "workspaceId" in value && typeof value.workspaceId === "string"
        ? value.workspaceId
        : undefined,
    deskId: "deskId" in value && typeof value.deskId === "string" ? value.deskId : undefined,
  });
  const status = "status" in value && typeof value.status === "string" ? value.status : undefined;
  return {
    id: value.id,
    deskKey,
    instanceId: lifecycle.instanceId,
    tags: tags ?? [],
    owner: status === undefined ? undefined : ownerKey({ id: value.id, deskKey, status }),
  };
}

export class SessionTags {
  private instanceId: string | undefined;
  private retired = new Set<string>();
  private reads = 0;
  private instanceRead = 0;
  private revision = 0;
  private edits = new Map<string, TagEdit>();
  private pendingByDesk = new Map<string, TagEdit>();
  private listeners = new Set<() => void>();
  private errorListeners = new Set<(message: string) => void>();
  private queuedErrors: string[] = [];

  constructor(private readonly client: QueryClient) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  snapshot = () => this.revision;

  subscribeToErrors(listener: (message: string) => void) {
    this.errorListeners.add(listener);
    for (const message of this.queuedErrors.splice(0)) listener(message);
    return () => {
      this.errorListeners.delete(listener);
    };
  }

  private reportError(message: string) {
    const listener = [...this.errorListeners].at(-1);
    if (listener) listener(message);
    else this.queuedErrors.push(message);
  }

  beginRead() {
    return ++this.reads;
  }

  private publish() {
    this.revision++;
    for (const listener of this.listeners) listener();
  }

  private acceptInstance(instanceId: string, read: number) {
    if (this.retired.has(instanceId)) return false;
    if (instanceId !== this.instanceId) {
      if (read < this.instanceRead) return false;
      this.queuedErrors = [];
      if (this.instanceId) {
        this.retired.add(this.instanceId);
        for (const edit of this.pendingByDesk.values()) {
          edit.tags = edit.confirmed;
          const unsent = edit.queued.flatMap(({ add, remove }) => [
            ...(add ?? []).map((tag) => `add “${tag}”`),
            ...(remove ?? []).map((tag) => `remove “${tag}”`),
          ]);
          if (unsent.length > 0) {
            this.reportError(
              `Spur restarted while saving tags. Unsent changes: ${unsent.join(", ")}. Check the tags and apply these changes again.`,
            );
          }
        }
        if (this.pendingByDesk.size) this.patchCaches();
      }
      this.instanceId = instanceId;
      this.edits.clear();
      this.pendingByDesk.clear();
      this.publish();
    }
    this.instanceRead = Math.max(read, this.instanceRead);
    return true;
  }

  observe(instanceId: string, rows: readonly SpurSessionView[], read: number, detail = false) {
    if (!instanceId || !this.acceptInstance(instanceId, read)) return;
    // One authoritative observation per desk and read; prefer the caller over a cached sibling.
    for (const [key, edit] of this.edits) {
      if (detail && edit.phase === "sending" && read > edit.callerRead) {
        const caller = rows.find(
          (row) => row.id === edit.caller && row.lifecycle.instanceId === instanceId,
        );
        if (caller) {
          edit.callerRead = read;
          if (snapshotKey(caller) !== key || sessionDeskKey(caller) !== edit.deskKey) {
            this.interruptQueue(edit);
          }
        }
      }
      if (read <= edit.read) continue;
      if (!detail && edit.phase === "unknown") {
        this.verifyChangedSummary(instanceId, key, edit, rows);
        continue;
      }
      const row =
        rows.find((row) => row.id === edit.caller && snapshotKey(row) === key) ??
        rows.find((row) => snapshotKey(row) === key);
      if (!row || row.lifecycle.instanceId !== instanceId) continue;
      const tags = row.slots?.tags ?? [];
      // The dashboard summary can serve a warm sibling snapshot after a workspace write.
      if (!detail && !sameTags(tags, edit.confirmed)) {
        void this.verify(instanceId, key, edit, row.id);
        continue;
      }
      this.observeTags(edit, tags, read);
    }
  }

  private verifyChangedSummary(
    instanceId: string,
    key: string,
    edit: TagEdit,
    rows: readonly SpurSessionView[],
  ) {
    if (edit.verifying) return;
    const summary = new Map(edit.summaryTags);
    let changedId: string | undefined;
    for (const row of rows) {
      if (row.lifecycle.instanceId !== instanceId || snapshotKey(row) !== key) continue;
      const tags = row.slots?.tags ?? [];
      const seen = summary.get(row.id);
      summary.set(row.id, tags);
      if ((!seen || !sameTags(seen, tags)) && !sameTags(edit.confirmed, tags)) {
        changedId ??= row.id;
      }
    }
    if (changedId) void this.verify(instanceId, key, edit, changedId, summary);
    else edit.summaryTags = summary;
  }

  project<T extends SessionTagTarget>(row: T): T {
    const edit = this.editFor(row);
    return edit && !sameTags(edit.tags, row.tags) ? { ...row, tags: edit.tags } : row;
  }

  projectSnapshot(row: SpurSessionView): SpurSessionView {
    const edit = row.lifecycle.instanceId === this.instanceId && this.edits.get(snapshotKey(row));
    return edit && !sameTags(edit.tags, row.slots?.tags ?? [])
      ? { ...row, slots: { links: [], ...row.slots, tags: edit.tags } }
      : row;
  }

  isPending = (row: SessionTagTarget): boolean =>
    row.lifecycle?.instanceId === this.instanceId && this.pendingByDesk.has(row.deskKey);

  isToggleBlocked = (row: SessionTagTarget): boolean => {
    if (!this.isPending(row)) return false;
    const pending = this.pendingByDesk.get(row.deskKey);
    return (
      pending?.phase !== "sending" ||
      pending.ownerChanged === true ||
      pending.caller !== row.id ||
      this.editFor(row) !== pending
    );
  };

  private editFor(row: SessionTagTarget) {
    return row.lifecycle?.instanceId === this.instanceId
      ? this.edits.get(ownerKey(row))
      : undefined;
  }

  private patchCaches() {
    for (const queryKey of CACHE_KEYS) {
      this.client.setQueriesData<TagSnapshot>({ queryKey }, (snapshot) => {
        if (!snapshot) return snapshot;
        const sessions = snapshot.sessions.map((row) => this.projectSnapshot(row));
        return sessions.some((row, i) => row !== snapshot.sessions[i])
          ? { ...snapshot, sessions }
          : snapshot;
      });
    }
  }

  private reconcile(edit: TagEdit, tags: string[]) {
    const changed = edit.phase !== "settled" || !sameTags(edit.tags, tags);
    edit.tags = tags;
    edit.phase = "settled";
    delete edit.workspaceProjection;
    if (this.pendingByDesk.get(edit.deskKey) === edit) this.pendingByDesk.delete(edit.deskKey);
    if (changed) {
      this.patchCaches();
      this.publish();
    }
  }

  private observeTags(edit: TagEdit, tags: string[], read: number) {
    edit.read = read;
    edit.confirmed = tags;
    if (edit.phase === "settled") return this.reconcile(edit, tags);
    // Closed-session reads describe history, not the workspace being edited.
    if (edit.workspaceProjection) return;
    // A matching read can reflect another client's write. Keep delivery unconfirmed.
    if (reflectsChange(tags, edit.change)) edit.matchingRead = true;
    if (edit.phase !== "unknown") return;
    const visible = projectInFlight(edit);
    if (sameTags(edit.tags, visible)) return;
    edit.tags = visible;
    this.patchCaches();
    this.publish();
  }

  private interruptQueue(edit: TagEdit) {
    if (edit.ownerChanged) return;
    edit.ownerChanged = true;
    if (edit.queued.length > 0) {
      edit.queued.length = 0;
      edit.tags = projectInFlight(edit);
      this.patchCaches();
      this.reportError(
        "The session changed while saving tags. Queued changes were not sent. Reopen Tags to try again.",
      );
    }
    this.publish();
  }

  async apply(row: SessionTagTarget, intent: TagIntent) {
    const instanceId = row.lifecycle?.instanceId;
    if (!instanceId || instanceId !== this.instanceId) return;
    const visible = this.project(row).tags;
    const change =
      "toggle" in intent
        ? visible.includes(intent.toggle)
          ? { remove: [intent.toggle] }
          : { add: [intent.toggle] }
        : intent;
    const pending = this.pendingByDesk.get(row.deskKey);
    if (pending) {
      if (!("toggle" in intent) || this.isToggleBlocked(row)) return;
      pending.queued.push(change);
      pending.tags = applyChange(visible, change);
      this.patchCaches();
      this.publish();
      return;
    }
    if (reflectsChange(visible, change)) return;

    const key = ownerKey(row);
    const queued: TagChange[] = [];
    const workspaceProjection = isTerminalSession(row) ? visible : undefined;
    let edit = this.startEdit(row, key, visible, change, queued, workspaceProjection);
    const ownsEdit = () => this.instanceId === instanceId && this.edits.get(key) === edit;
    for (;;) {
      const outcome = await this.send(row, instanceId, edit.change);
      if (!ownsEdit()) return;
      edit.read = this.reads;
      if (outcome.type === "unknown") {
        const unsent = queued.length > 0;
        queued.length = 0;
        edit.phase = "unknown";
        if (unsent) {
          edit.tags = projectInFlight(edit);
          this.patchCaches();
        }
        this.publish();
        const message = outcome.message ?? "Tag change unconfirmed";
        this.reportError(
          unsent
            ? `${message}. Queued changes were not sent. Refresh to check the tags and try again.`
            : `${message}. Refresh to check the tags.`,
        );
        await this.verify(instanceId, key, edit, row.id);
        if (!ownsEdit()) return;
        this.invalidate();
        return true;
      }
      if (outcome.type === "accepted") {
        const { owner, tags } = outcome.receipt;
        if (owner !== undefined && owner !== key) {
          this.interruptQueue(edit);
          if (!edit.matchingRead && !isTerminalSession(row)) {
            edit.confirmed = applyChange(edit.confirmed, edit.change);
          }
        } else {
          if (edit.workspaceProjection) {
            edit.workspaceProjection = applyChange(edit.workspaceProjection, edit.change);
          }
          if (!edit.matchingRead) edit.confirmed = tags;
        }
      }
      if (outcome.type === "rejected") {
        this.reportError(`${outcome.message}. Check the tag and try again.`);
      }
      let next = queued.shift();
      // A closed caller returns frozen tags while the write updates its workspace.
      while (next && !edit.workspaceProjection && reflectsChange(edit.confirmed, next)) {
        next = queued.shift();
      }
      if (!next) {
        this.reconcile(edit, edit.confirmed);
        this.invalidate();
        return true;
      }
      edit = this.startEdit(row, key, edit.confirmed, next, queued, edit.workspaceProjection);
    }
  }

  private startEdit(
    row: SessionTagTarget,
    key: string,
    confirmed: string[],
    change: TagChange,
    queued: TagChange[],
    workspaceProjection?: string[],
  ) {
    const edit: TagEdit = {
      caller: row.id,
      deskKey: row.deskKey,
      change,
      tags: queued.reduce(applyChange, applyChange(workspaceProjection ?? confirmed, change)),
      confirmed,
      workspaceProjection,
      read: this.reads,
      callerRead: this.reads,
      phase: "sending",
      queued,
    };
    this.edits.set(key, edit);
    this.pendingByDesk.set(row.deskKey, edit);
    this.patchCaches();
    this.publish();
    return edit;
  }

  private async send(
    row: SessionTagTarget,
    instanceId: string,
    change: TagChange,
  ): Promise<WriteOutcome> {
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(row.id)}/tags`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(change),
      });
      if (response.ok) {
        const receipt = readReceipt(await readResponsePayload(response));
        if (
          receipt?.id === row.id &&
          receipt.instanceId === instanceId &&
          receipt.deskKey === row.deskKey
        ) {
          return { type: "accepted", receipt };
        }
      } else {
        const message = await readApiErrorMessage(
          response,
          `Failed to update tags (${response.status})`,
        );
        return response.status >= 400 && response.status < 500
          ? { type: "rejected", message }
          : { type: "unknown", message };
      }
    } catch {
      // A failed transport does not tell us whether the daemon wrote the tags.
    }
    return { type: "unknown" };
  }

  private async verify(
    instanceId: string,
    key: string,
    edit: TagEdit,
    id: string,
    summary?: Map<string, string[]>,
  ) {
    if (edit.verifying) return;
    edit.verifying = true;
    const read = this.beginRead();
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(id)}`, {
        cache: "no-store",
      });
      if (!response.ok) return;
      const receipt = readReceipt(await readResponsePayload(response));
      if (
        this.instanceId !== instanceId ||
        this.edits.get(key) !== edit ||
        receipt?.id !== id ||
        receipt.instanceId !== instanceId ||
        receipt.deskKey !== edit.deskKey ||
        read <= edit.read
      )
        return;
      // A failed or superseded read leaves the next poll eligible to check the same summary.
      if (summary) edit.summaryTags = summary;
      this.observeTags(edit, receipt.tags, read);
    } catch {
      // A later read can refresh the displayed tags; it cannot settle the write.
    } finally {
      delete edit.verifying;
    }
  }

  private invalidate() {
    for (const queryKey of CACHE_KEYS) void this.client.invalidateQueries({ queryKey });
  }
}

const controllers = new WeakMap<QueryClient, SessionTags>();

export function sessionTags(client: QueryClient): SessionTags {
  let controller = controllers.get(client);
  if (!controller) {
    controller = new SessionTags(client);
    controllers.set(client, controller);
  }
  return controller;
}
