import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  truncateSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { logSpurEvent } from "./event-log.js";
import { writeSession } from "./metadata.js";
import { type TaskDataOwner, taskDataOwner, taskTodoPath } from "./task-data.js";
import {
  type SessionRecord,
  type TodoActor,
  type TodoBlocker,
  type TodoEvent,
  type TodoHandoffRef,
  type TodoItemProjection,
  type TodoMutationRequest,
  type TodoProjection,
  type TodoWaitTarget,
} from "./types.js";

export class TodoLedgerCorruptError extends Error {
  readonly statusCode = 500;
  readonly code = "todo_ledger_corrupt";
  constructor(
    readonly sessionId: string,
    message: string,
    readonly line?: number,
    /**
     * True only for a file-state race (ledger missing/truncated mid-write),
     * never for a deterministic content error. A transient throw must back
     * off like any other nudge failure, not latch the permanent give-up gate.
     */
    readonly transient = false,
  ) {
    super(message);
  }
}

export class InvalidTodoRequestError extends Error {
  readonly statusCode = 400;
  readonly code = "invalid_todo_request";
}

export class TodoTransitionConflictError extends Error {
  readonly statusCode = 409;
  readonly code = "todo_transition_conflict";
  constructor(
    readonly sessionId: string,
    readonly itemId: string,
    message: string,
  ) {
    super(message);
  }
}

export class TodoOpenWorkError extends Error {
  readonly statusCode = 409;
  readonly code = "todo_open_work";
  constructor(
    readonly sessions: Array<{ sessionId: string; openItemIds: string[]; heldItemIds: string[] }>,
  ) {
    super(
      'Spur ToDo has open or held items. Resolve each with "$SPUR_TODO_COMMAND" complete/cancel/resume --reason <why>.',
    );
  }
}

export class TodoEmptyLedgerError extends Error {
  readonly statusCode = 409;
  readonly code = "todo_ledger_empty";
  constructor(readonly sessionIds: string[]) {
    super(
      'Spur ToDo ledger is empty. Record each step with "$SPUR_TODO_COMMAND" add --text <step> --reason <why>, then complete it.',
    );
  }
}

/**
 * Whose ledger a call reads or writes. A marked record (taskDataVersion 1) keeps its events in the
 * task's shared ledger; any other record keeps them under its session directory.
 */
export type TodoOwner = Pick<SessionRecord, "id" | "project" | "taskId" | "taskDataVersion">;

function sessionLedgerPath(dataDir: string, sessionId: string, project?: string): string {
  const live = join(dataDir, "sessions", sessionId, "todo.jsonl");
  if (existsSync(live)) return live;
  if (project) {
    const archived = join(dataDir, "sessions-archive", project, sessionId, "todo.jsonl");
    if (existsSync(join(dataDir, "sessions-archive", project, sessionId))) return archived;
  }
  const archiveRoot = join(dataDir, "sessions-archive");
  if (existsSync(archiveRoot)) {
    for (const projectId of readdirSync(archiveRoot)) {
      const archived = join(archiveRoot, projectId, sessionId, "todo.jsonl");
      if (existsSync(archived)) return archived;
    }
  }
  return live;
}

function ledgerPath(dataDir: string, owner: TodoOwner): string {
  const task = taskDataOwner(owner);
  return task ? taskTodoPath(dataDir, task) : sessionLedgerPath(dataDir, owner.id, owner.project);
}

/** Builds the corruption error for one reader; a task ledger names the task in every message. */
type CorruptFactory = (
  message: string,
  line?: number,
  transient?: boolean,
) => TodoLedgerCorruptError;

function corruptFactory(readerId: string, task: TaskDataOwner | null): CorruptFactory {
  return (message, line, transient) =>
    new TodoLedgerCorruptError(
      readerId,
      task ? `Task ${task.project}/${task.taskId} ToDo ledger: ${message}` : message,
      line,
      transient,
    );
}

function nonblank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function actorValid(actor: unknown): actor is TodoActor {
  if (!actor || typeof actor !== "object") return false;
  const value = actor as Record<string, unknown>;
  if (value.kind === "agent") {
    return (
      (value.agent === "claude" ||
        value.agent === "codex" ||
        value.agent === "cursor" ||
        value.agent === "opencode") &&
      nonblank(value.sessionId)
    );
  }
  if (value.kind === "human")
    return (
      value.origin === "cli" ||
      value.origin === "ui" ||
      value.origin === "mcp" ||
      value.origin === "telegram"
    );
  return (
    value.kind === "system" &&
    (value.source === "spawn" || value.source === "legacy_migration" || value.source === "handoff")
  );
}

/** Structural check: 1-2 targets of distinct kinds, each with only its own nonblank field. */
export function todoWaitTargetsValid(value: unknown): value is TodoWaitTarget[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 2) return false;
  const kinds = new Set<string>();
  for (const entry of value as unknown[]) {
    if (!entry || typeof entry !== "object") return false;
    const target = entry as Record<string, unknown>;
    const keys = Object.keys(target);
    const valid =
      keys.length === 2 &&
      ((target.kind === "pr" && nonblank(target.url)) ||
        (target.kind === "session" && nonblank(target.sessionId)));
    if (!valid) return false;
    kinds.add(target.kind as string);
  }
  return kinds.size === value.length;
}

function handoffRefValid(ref: unknown): boolean {
  if (ref === undefined) return true;
  if (!ref || typeof ref !== "object") return false;
  const value = ref as Record<string, unknown>;
  return nonblank(value.sessionId) && nonblank(value.itemId);
}

/** `author` is the one session a session ledger may hold; null for a task ledger (any author). */
function parseEvent(
  raw: unknown,
  author: string | null,
  line: number,
  corrupt: CorruptFactory,
): TodoEvent {
  const fail = (message: string): never => {
    throw corrupt(message, line);
  };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("Event is not an object");
  const event = raw as Record<string, unknown>;
  if (
    event.version !== 1 ||
    !nonblank(event.eventId) ||
    (author === null ? !nonblank(event.sessionId) : event.sessionId !== author) ||
    !nonblank(event.at) ||
    Number.isNaN(Date.parse(event.at)) ||
    !actorValid(event.actor) ||
    !nonblank(event.type)
  ) {
    fail("Event envelope is invalid");
  }
  if (event.type === "item_added") {
    if (!nonblank(event.itemId) || !nonblank(event.text) || !nonblank(event.reason)) {
      fail("Added item fields are invalid");
    }
    if (!handoffRefValid(event.handoffFrom)) fail("Handoff source is invalid");
  } else if (event.type === "item_completed" || event.type === "item_cancelled") {
    if (!nonblank(event.itemId) || !nonblank(event.reason)) fail("Resolution fields are invalid");
    if (event.type === "item_cancelled" && !handoffRefValid(event.handoffTo)) {
      fail("Handoff target is invalid");
    }
  } else if (event.type === "item_held") {
    if (
      !nonblank(event.itemId) ||
      !nonblank(event.reason) ||
      !event.blocker ||
      typeof event.blocker !== "object"
    ) {
      fail("Hold fields are invalid");
    }
    const blocker = event.blocker as Record<string, unknown>;
    if (
      blocker.kind !== "external" &&
      !(blocker.kind === "human" && nonblank(blocker.requiredAction))
    ) {
      fail("Hold blocker is invalid");
    }
    if (
      blocker.waitFor !== undefined &&
      (blocker.kind !== "external" || !todoWaitTargetsValid(blocker.waitFor))
    ) {
      fail("Hold wait targets are invalid");
    }
  } else if (event.type === "item_resumed") {
    if (!nonblank(event.itemId)) fail("Resume item id is invalid");
  } else if (event.type === "finish_override_recorded") {
    if (
      !nonblank(event.reason) ||
      !Array.isArray(event.unfinishedItemIds) ||
      !event.unfinishedItemIds.every(nonblank)
    ) {
      fail("Finish override fields are invalid");
    }
  } else {
    fail("Event type is unknown");
  }
  return event as unknown as TodoEvent;
}

/**
 * A task ledger line is durable once its newline is: bytes after the last newline are a torn
 * append that was never acknowledged. Cuts them so the next event starts on a line of its own.
 */
function truncateTornTail(dataDir: string, path: string, task: TaskDataOwner): void {
  if (!existsSync(path)) return;
  const bytes = readFileSync(path);
  if (bytes.length === 0 || bytes[bytes.length - 1] === 0x0a) return;
  const keep = bytes.lastIndexOf(0x0a) + 1;
  truncateSync(path, keep);
  logSpurEvent(dataDir, {
    event: "task.todo.torn_tail_truncated",
    level: "warn",
    projectId: task.project,
    details: { projectId: task.project, taskId: task.taskId, bytes: bytes.length - keep },
  });
}

function appendEvent(dataDir: string, event: TodoEvent, owner: TodoOwner): void {
  const task = taskDataOwner(owner);
  const path = ledgerPath(dataDir, owner);
  mkdirSync(dirname(path), { recursive: true });
  if (task) truncateTornTail(dataDir, path, task);
  const descriptor = openSync(path, "a", 0o600);
  try {
    const bytes = Buffer.from(`${JSON.stringify(event)}\n`, "utf8");
    let offset = 0;
    while (offset < bytes.length) {
      const written = writeSync(descriptor, bytes, offset, bytes.length - offset);
      if (written === 0) throw new Error("ToDo append made no progress");
      offset += written;
    }
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function eventBase(sessionId: string, actor: TodoActor) {
  return {
    version: 1 as const,
    eventId: randomUUID(),
    sessionId,
    at: new Date().toISOString(),
    actor,
  };
}

/**
 * The owner's own projection. A task ledger holds every marked session's events: each line is
 * validated, only the owner's replay, and a missing file is an empty projection.
 */
export function replayTodo(dataDir: string, owner: TodoOwner): TodoProjection {
  const task = taskDataOwner(owner);
  const corrupt = corruptFactory(owner.id, task);
  const path = ledgerPath(dataDir, owner);
  if (task) {
    const events = readTaskEventsByAuthor(path, corrupt).get(owner.id);
    return events ? projectEvents(events, corrupt) : emptyProjection();
  }
  if (!existsSync(path)) throw corrupt("ToDo ledger is missing", undefined, true);
  const text = readFileSync(path, "utf8");
  if (!text || !text.endsWith("\n"))
    throw corrupt("ToDo ledger is empty or truncated", undefined, true);
  return replayTodoLines(text.slice(0, -1).split("\n"), owner.id, corrupt);
}

/**
 * Projection of the ledger without writing, for readers that take no lock: a missing ledger is
 * null, and bytes after the last newline (an append in flight) are ignored. A marked owner with
 * no events of its own in the task ledger is null too.
 */
export function readTodoIfPresent(dataDir: string, owner: TodoOwner): TodoProjection | null {
  const task = taskDataOwner(owner);
  const corrupt = corruptFactory(owner.id, task);
  const path = ledgerPath(dataDir, owner);
  if (task) {
    const events = readTaskEventsByAuthor(path, corrupt).get(owner.id);
    return events ? projectEvents(events, corrupt) : null;
  }
  if (!existsSync(path)) return null;
  const text = readFileSync(path, "utf8");
  const complete = text.slice(0, text.lastIndexOf("\n") + 1);
  if (!complete) return null;
  return replayTodoLines(complete.slice(0, -1).split("\n"), owner.id, corrupt);
}

/** Per-session projections of a task ledger, in order of first event. A missing file is none. */
export function readTaskLedgerSources(
  dataDir: string,
  task: TaskDataOwner,
): Array<{ sessionId: string; projection: TodoProjection }> {
  const corrupt = corruptFactory(`${task.project}/${task.taskId}`, task);
  return [...readTaskEventsByAuthor(taskTodoPath(dataDir, task), corrupt)].map(
    ([sessionId, events]) => ({ sessionId, projection: projectEvents(events, corrupt) }),
  );
}

/** Validate complete records and event IDs across the ledger before replaying any author. */
function readTaskEventsByAuthor(path: string, corrupt: CorruptFactory): Map<string, TodoEvent[]> {
  if (!existsSync(path)) return new Map();
  const text = readFileSync(path, "utf8");
  const complete = text.slice(0, text.lastIndexOf("\n") + 1);
  if (!complete) return new Map();
  const events = parseLines(complete.slice(0, -1).split("\n"), null, corrupt);
  const eventIds = new Set<string>();
  const byAuthor = new Map<string, TodoEvent[]>();
  for (const event of events) {
    if (eventIds.has(event.eventId)) throw corrupt("Duplicate event id");
    eventIds.add(event.eventId);
    const authorEvents = byAuthor.get(event.sessionId);
    if (authorEvents) authorEvents.push(event);
    else byAuthor.set(event.sessionId, [event]);
  }
  return byAuthor;
}

function parseLines(
  lines: readonly string[],
  author: string | null,
  corrupt: CorruptFactory,
): TodoEvent[] {
  return lines.map((line, index) => {
    try {
      return parseEvent(JSON.parse(line) as unknown, author, index + 1, corrupt);
    } catch (error) {
      if (error instanceof TodoLedgerCorruptError) throw error;
      throw corrupt("ToDo ledger contains invalid JSON", index + 1);
    }
  });
}

function replayTodoLines(
  lines: readonly string[],
  sessionId: string,
  corrupt: CorruptFactory,
): TodoProjection {
  return projectEvents(parseLines(lines, sessionId, corrupt), corrupt);
}

function projectEvents(events: readonly TodoEvent[], corrupt: CorruptFactory): TodoProjection {
  const eventIds = new Set<string>();
  const items: TodoItemProjection[] = [];
  const byId = new Map<string, TodoItemProjection>();
  const finishOverrides: TodoEvent[] = [];
  for (const event of events) {
    if (eventIds.has(event.eventId)) throw corrupt("Duplicate event id");
    eventIds.add(event.eventId);
    if (event.type === "item_added") {
      if (byId.has(event.itemId)) throw corrupt("Duplicate item id");
      const item: TodoItemProjection = {
        id: event.itemId,
        text: event.text,
        status: "open",
        added: { reason: event.reason, actor: event.actor, at: event.at },
        ...(event.handoffFrom ? { handoffFrom: event.handoffFrom } : {}),
        history: [event],
      };
      items.push(item);
      byId.set(item.id, item);
      continue;
    }
    // No writer left: overrides ended when a human close stopped being gated.
    // Ledgers written before that still replay, so the branch stays.
    if (event.type === "finish_override_recorded") {
      const unfinished = items
        .filter((item) => item.status === "open" || item.status === "held")
        .map((item) => item.id);
      if (event.unfinishedItemIds.join("\0") !== unfinished.join("\0")) {
        throw corrupt("Finish override item set is invalid");
      }
      finishOverrides.push(event);
      continue;
    }
    const item = byId.get(event.itemId);
    if (!item) throw corrupt("Event references an unknown item");
    const terminal = item.status === "completed" || item.status === "cancelled";
    if (
      terminal ||
      (event.type === "item_resumed" && item.status !== "held") ||
      (event.type === "item_held" && item.status !== "open")
    ) {
      throw corrupt("Event contains an invalid transition");
    }
    item.history.push(event);
    if (event.type === "item_completed") item.status = "completed";
    if (event.type === "item_cancelled") {
      item.status = "cancelled";
      if (event.handoffTo) item.handoffTo = event.handoffTo;
    }
    if (event.type === "item_held") item.status = "held";
    if (event.type === "item_resumed") item.status = "open";
    item.latestTransition = {
      type: event.type.replace("item_", "") as "completed" | "cancelled" | "held" | "resumed",
      ...(event.type !== "item_resumed" ? { reason: event.reason } : {}),
      ...(event.type === "item_held" ? { blocker: event.blocker } : {}),
      actor: event.actor,
      at: event.at,
    };
  }
  const counts = {
    total: items.length,
    open: items.filter((item) => item.status === "open").length,
    held: items.filter((item) => item.status === "held").length,
    completed: items.filter((item) => item.status === "completed").length,
    cancelled: items.filter((item) => item.status === "cancelled").length,
  };
  return {
    revision: events.at(-1)?.eventId ?? "",
    status: counts.open > 0 ? "active" : counts.held > 0 ? "held" : "resolved",
    counts,
    items,
    finishOverrides,
  };
}

function emptyProjection(): TodoProjection {
  return {
    revision: "",
    status: "resolved",
    counts: { total: 0, open: 0, held: 0, completed: 0, cancelled: 0 },
    items: [],
    finishOverrides: [],
  };
}

export function ensureTodoLedger(dataDir: string, session: SessionRecord): TodoProjection {
  if (taskDataOwner(session)) {
    // A marked session is born at ledger version 1 and owns no events yet: nothing to migrate,
    // and a damaged shared ledger must not block a session that has not read it.
    if (session.todoLedgerVersion === 1) return replayTodo(dataDir, session);
    writeSession(dataDir, { ...session, todoLedgerVersion: 1 });
    return emptyProjection();
  }
  const path = ledgerPath(dataDir, session);
  if (!existsSync(path)) {
    if (session.todoLedgerVersion !== 1) {
      writeSession(dataDir, { ...session, todoLedgerVersion: 1 });
    }
    return emptyProjection();
  }
  if (session.todoLedgerVersion === 1) return replayTodo(dataDir, session);
  let projection = replayTodo(dataDir, session);
  if (session.status === "completed" || session.status === "killed") {
    const actor: TodoActor = { kind: "system", source: "legacy_migration" };
    for (const item of projection.items) {
      if (item.status !== "open" && item.status !== "held") continue;
      appendEvent(
        dataDir,
        {
          ...eventBase(session.id, actor),
          type: session.status === "completed" ? "item_completed" : "item_cancelled",
          itemId: item.id,
          reason:
            session.status === "completed"
              ? "Session completed before Spur ToDo tracking"
              : "Session killed before Spur ToDo tracking",
        },
        session,
      );
    }
    projection = replayTodo(dataDir, session);
  }
  writeSession(dataDir, { ...session, todoLedgerVersion: 1 });
  return projection;
}

export function todoLedgerBlock(projection: TodoProjection): "empty" | "unfinished" | null {
  if (projection.counts.total === 0) return "empty";
  const { openItemIds, heldItemIds } = unfinishedTodo(projection);
  if (openItemIds.length > 0 || heldItemIds.length > 0) return "unfinished";
  return null;
}

export function mutateTodo(
  dataDir: string,
  session: SessionRecord,
  request: TodoMutationRequest,
  actor: TodoActor,
): TodoProjection {
  if (
    (request.action === "add" && (!request.text.trim() || !request.reason.trim())) ||
    ((request.action === "complete" || request.action === "cancel" || request.action === "hold") &&
      !request.reason.trim()) ||
    (request.action === "hold" &&
      request.blocker === "human" &&
      !request.requiredHumanAction?.trim())
  ) {
    throw new InvalidTodoRequestError("ToDo text, reason, or human action is blank");
  }
  const projection = ensureTodoLedger(dataDir, session);
  if (session.status === "completed" || session.status === "killed") {
    throw new TodoTransitionConflictError(session.id, "", `Session is already ${session.status}`);
  }
  const base = eventBase(session.id, actor);
  let event: TodoEvent;
  if (request.action === "add") {
    event = {
      ...base,
      type: "item_added",
      itemId: randomUUID(),
      text: request.text.trim(),
      reason: request.reason.trim(),
    };
  } else {
    const item = projection.items.find((candidate) => candidate.id === request.itemId);
    if (!item)
      throw new TodoTransitionConflictError(session.id, request.itemId, "ToDo item not found");
    if (item.status === "completed" || item.status === "cancelled")
      throw new TodoTransitionConflictError(session.id, request.itemId, "ToDo item is terminal");
    if (request.action === "complete")
      event = {
        ...base,
        type: "item_completed",
        itemId: request.itemId,
        reason: request.reason.trim(),
      };
    else if (request.action === "cancel")
      event = {
        ...base,
        type: "item_cancelled",
        itemId: request.itemId,
        reason: request.reason.trim(),
      };
    else if (request.action === "resume") {
      if (item.status !== "held")
        throw new TodoTransitionConflictError(
          session.id,
          request.itemId,
          "Only held items can resume",
        );
      event = { ...base, type: "item_resumed", itemId: request.itemId };
    } else {
      if (item.status !== "open")
        throw new TodoTransitionConflictError(
          session.id,
          request.itemId,
          "Only open items can be held",
        );
      const blocker: TodoBlocker =
        request.blocker === "human"
          ? { kind: "human", requiredAction: request.requiredHumanAction?.trim() ?? "" }
          : { kind: "external", ...(request.waitFor ? { waitFor: request.waitFor } : {}) };
      event = {
        ...base,
        type: "item_held",
        itemId: request.itemId,
        reason: request.reason.trim(),
        blocker,
      };
    }
  }
  appendEvent(dataDir, event, session);
  return replayTodo(dataDir, session);
}

export interface HandoffTodoItem {
  itemId: string;
  text: string;
  addedReason: string;
  from: TodoHandoffRef;
  hold?: { reason: string; blocker: TodoBlocker };
}

const HANDOFF_ACTOR: TodoActor = { kind: "system", source: "handoff" };

/** Open/held items of a source ledger, in ledger order, each with a fresh id for the successor. */
export function planHandoffTodo(projection: TodoProjection, sourceId: string): HandoffTodoItem[] {
  const planned: HandoffTodoItem[] = [];
  for (const item of projection.items) {
    if (item.status !== "open" && item.status !== "held") continue;
    const transition = item.latestTransition;
    if (item.status === "held" && (transition?.type !== "held" || !transition.reason)) {
      throw new TodoLedgerCorruptError(sourceId, `Held item ${item.id} has no hold transition`);
    }
    planned.push({
      itemId: randomUUID(),
      text: item.text,
      addedReason: item.added.reason,
      from: { sessionId: sourceId, itemId: item.id },
      ...(transition?.type === "held" && transition.blocker && transition.reason
        ? { hold: { reason: transition.reason, blocker: transition.blocker } }
        : {}),
    });
  }
  return planned;
}

/**
 * Source items that a successor chain already owns, derived from the ledgers alone, to finish a
 * handoff that stopped between the successor write and the source cancel. `ledgers` holds every
 * same-workspace session's ledger; `live` marks a session that is non-terminal and has begun its
 * launch. A copy is owned unless it is a rollback or a legacy-migration close, and then when
 * (1) its session is live and the copy is still open/held, (2) it left the open state by its
 * session's own decision (completed, cancelled, moved on), or (3) a downstream copy that records
 * it in `handoffFrom` is owned. The source item closes against the first hop.
 */
export function planHandoffReconcile(
  source: TodoProjection,
  sourceId: string,
  ledgers: ReadonlyArray<{ sessionId: string; projection: TodoProjection; live: boolean }>,
): Array<{ successorId: string; itemId: string; handoffTo: TodoHandoffRef }> {
  const refKey = (sessionId: string, itemId: string) => `${sessionId}\0${itemId}`;
  const downstream = new Map<
    string,
    Array<{ ledger: (typeof ledgers)[number]; item: TodoItemProjection }>
  >();
  for (const ledger of ledgers) {
    for (const item of ledger.projection.items) {
      if (!item.handoffFrom) continue;
      const key = refKey(item.handoffFrom.sessionId, item.handoffFrom.itemId);
      const entry = { ledger, item };
      const list = downstream.get(key);
      if (list) list.push(entry);
      else downstream.set(key, [entry]);
    }
  }
  const visiting = new Set<string>();
  const owned = (ledger: (typeof ledgers)[number], item: TodoItemProjection): boolean => {
    const key = refKey(ledger.sessionId, item.id);
    if (visiting.has(key)) return false;
    const unfinished = item.status === "open" || item.status === "held";
    // A rollback or migration close never owns by itself, but work that already moved on from
    // the copy (a live downstream copy) still does.
    const voided = isRolledBackCopy(item) || isMigrationClosed(item);
    if (!voided && (unfinished ? ledger.live : true)) return true;
    visiting.add(key);
    const viaDownstream = (downstream.get(key) ?? []).some((next) => owned(next.ledger, next.item));
    visiting.delete(key);
    return viaDownstream;
  };
  const planned: Array<{ successorId: string; itemId: string; handoffTo: TodoHandoffRef }> = [];
  for (const item of source.items) {
    if (item.status !== "open" && item.status !== "held") continue;
    for (const entry of downstream.get(refKey(sourceId, item.id)) ?? []) {
      if (!owned(entry.ledger, entry.item)) continue;
      planned.push({
        successorId: entry.ledger.sessionId,
        itemId: item.id,
        handoffTo: { sessionId: entry.ledger.sessionId, itemId: entry.item.id },
      });
      break;
    }
  }
  return planned;
}

function isRolledBackCopy(item: TodoItemProjection): boolean {
  const transition = item.latestTransition;
  return (
    item.status === "cancelled" &&
    transition?.actor.kind === "system" &&
    transition.actor.source === "handoff" &&
    !item.handoffTo
  );
}

// A legacy-migration close is the daemon tidying a terminal session, not the owner's decision.
function isMigrationClosed(item: TodoItemProjection): boolean {
  const actor = item.latestTransition?.actor;
  return actor?.kind === "system" && actor.source === "legacy_migration";
}

export function inheritTodo(
  dataDir: string,
  owner: TodoOwner,
  items: readonly HandoffTodoItem[],
): void {
  for (const item of items) {
    appendEvent(
      dataDir,
      {
        ...eventBase(owner.id, HANDOFF_ACTOR),
        type: "item_added",
        itemId: item.itemId,
        text: item.text,
        reason: item.addedReason,
        handoffFrom: item.from,
      },
      owner,
    );
    if (item.hold) {
      appendEvent(
        dataDir,
        {
          ...eventBase(owner.id, HANDOFF_ACTOR),
          type: "item_held",
          itemId: item.itemId,
          reason: item.hold.reason,
          blocker: item.hold.blocker,
        },
        owner,
      );
    }
  }
}

/** Cancels the listed items that are still open/held; returns the ids it closed. */
export function closeTodoItems(
  dataDir: string,
  owner: TodoOwner,
  closes: ReadonlyArray<{ itemId: string; handoffTo?: TodoHandoffRef }>,
  reason: string,
): string[] {
  const projection = replayTodo(dataDir, owner);
  const closed: string[] = [];
  for (const close of closes) {
    const item = projection.items.find((candidate) => candidate.id === close.itemId);
    if (!item || (item.status !== "open" && item.status !== "held")) continue;
    appendEvent(
      dataDir,
      {
        ...eventBase(owner.id, HANDOFF_ACTOR),
        type: "item_cancelled",
        itemId: close.itemId,
        reason,
        ...(close.handoffTo ? { handoffTo: close.handoffTo } : {}),
      },
      owner,
    );
    closed.push(close.itemId);
  }
  return closed;
}

export function unfinishedTodo(projection: TodoProjection) {
  return {
    openItemIds: projection.items.filter((item) => item.status === "open").map((item) => item.id),
    heldItemIds: projection.items.filter((item) => item.status === "held").map((item) => item.id),
  };
}
