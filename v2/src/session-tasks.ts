import { Buffer } from "node:buffer";
import { resolve } from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { extractBareUserTask } from "./handoff-prompt.js";
import { listSessions, readArchivedSession, readSession, writeSession } from "./metadata.js";
import { workspaceIdOf } from "./session-desk.js";
import type { TaskHolds } from "./session-gc.js";
import {
  acknowledgeSessionJournalEdge,
  cleanupPendingSessionJournalEdge,
  scanSessionJournalEdges,
  selectSessionJournalEdge,
} from "./session-journal-edges.js";
import { SessionRecordBusyError, type SessionRecordKey } from "./session-record-lock.js";
import { applyRunCompletion, describeRunCompletion, logRunCompletion } from "./task-agents.js";
import {
  readTaskDispatchPublicationRows,
  type TaskDispatchPublication,
} from "./task-queue-store.js";
import type * as TaskStoreModule from "./task-store.js";
import type {
  Task,
  TaskInput,
  TaskSessionJournalEvent,
  TaskTransaction,
  WorktreeHomeRow,
} from "./task-store.js";
import {
  DEFAULT_TASK_STATUSES,
  effectiveStatusSet,
  logTaskCreated,
  runTaskTransaction,
  TASK_DESCRIPTION_MAX,
  TASK_TITLE_MAX,
  TaskError,
  taskNotFoundError,
} from "./tasks.js";
import type { SessionRecord, SpawnSessionRequest } from "./types.js";
import { canonicalPathIfPresent } from "./workspace.js";

/** Desks per project handled by one startup-sweep transaction. */
export const TASK_BACKFILL_BATCH_DESKS = 50;
export const TASK_RETENTION_DAY_MS = 86_400_000;

type StoreModule = typeof TaskStoreModule;
export type TaskBindTrigger = "read" | "startup";
export type BinderLogEvent = (
  event:
    | "session.task.bind_failed"
    | "session.task.hold_check_failed"
    | "task.journal.append_failed",
  entry: { level: "warn"; projectId?: string; details: Record<string, unknown> },
) => void;

interface TaskSeed {
  title: string;
  description: string;
}

interface Desk {
  project: string;
  workspaceId: string;
  key: string;
  seed: TaskSeed;
}

let storeModule: StoreModule | undefined;
let storeLoading: Promise<void> | undefined;

const DESK_KEY_PREFIX = "desk:";
const JOURNAL_SCAN_ENTRIES_PER_TICK = 256;
const JOURNAL_SCAN_RECORDS_PER_TICK = 16;
const JOURNAL_WARNING_INTERVAL_MS = 60_000;

function deskBindingKey(workspaceId: string): string {
  return `${DESK_KEY_PREFIX}${workspaceId}`;
}

export interface TaskDeskCursor {
  project: string;
  taskId: string;
  deskId: string;
}

function deskIdFromBinding(key: string): string {
  return key.slice(DESK_KEY_PREFIX.length);
}

export function taskDeskIds(tx: TaskTransaction, project: string, taskId: string): string[] {
  const rows = tx.db
    .prepare(
      `SELECT CAST(binding_key AS BLOB) AS key FROM task_bindings
       WHERE project_id = ? AND task_id = ? AND binding_key GLOB ? ORDER BY binding_key`,
    )
    .all(project, taskId, `${DESK_KEY_PREFIX}*`) as unknown as { key: Uint8Array }[];
  return rows.map((row) => deskIdFromBinding(Buffer.from(row.key).toString("utf8")));
}

export function taskOwnsDeskRoot(tx: TaskTransaction, desk: TaskDeskCursor): boolean {
  const rows = tx.db
    .prepare(
      `SELECT CAST(project_id AS BLOB) AS project, CAST(task_id AS BLOB) AS taskId
       FROM task_bindings WHERE binding_key = ? LIMIT 2`,
    )
    .all(deskBindingKey(desk.deskId)) as unknown as { project: Uint8Array; taskId: Uint8Array }[];
  const [row] = rows;
  return (
    rows.length === 1 &&
    row !== undefined &&
    Buffer.from(row.project).toString("utf8") === desk.project &&
    Buffer.from(row.taskId).toString("utf8") === desk.taskId
  );
}

export function dueTaskDesks(
  tx: TaskTransaction,
  now: number,
  after: TaskDeskCursor | null,
  limit: number,
): TaskDeskCursor[] {
  const rows = tx.db
    .prepare(
      `SELECT CAST(t.project_id AS BLOB) AS project, CAST(t.id AS BLOB) AS taskId,
              CAST(b.binding_key AS BLOB) AS key
       FROM tasks t INDEXED BY task_retention_due
       CROSS JOIN task_bindings b INDEXED BY task_bindings_task
         ON b.project_id = t.project_id AND b.task_id = t.id
       WHERE t.archived_at_ms IS NOT NULL AND t.retention_days IS NOT NULL
         AND t.archived_at_ms + t.retention_days * ${TASK_RETENTION_DAY_MS} <= ?
         AND b.binding_key GLOB ?
         AND (? IS NULL OR (t.project_id, t.id, b.binding_key) > (?, ?, ?))
       ORDER BY t.project_id, t.id, b.binding_key LIMIT ?`,
    )
    .all(
      now,
      `${DESK_KEY_PREFIX}*`,
      after?.project ?? null,
      after?.project ?? null,
      after?.taskId ?? null,
      after ? deskBindingKey(after.deskId) : null,
      limit,
    ) as unknown as { project: Uint8Array; taskId: Uint8Array; key: Uint8Array }[];
  return rows.map((row) => ({
    project: Buffer.from(row.project).toString("utf8"),
    taskId: Buffer.from(row.taskId).toString("utf8"),
    deskId: deskIdFromBinding(Buffer.from(row.key).toString("utf8")),
  }));
}

function seedText(record: SessionRecord): string {
  return record.originalTaskPrompt ?? extractBareUserTask(record.prompt);
}

/** Title: first non-blank line, whitespace collapsed, cut to the task limit. */
function deriveTaskSeed(text: string, workspaceId: string): TaskSeed {
  const firstLine = text.split(/\r?\n/).find((line) => line.trim() !== "") ?? "";
  const title = firstLine.replace(/\s+/g, " ").trim().slice(0, TASK_TITLE_MAX).trimEnd();
  return {
    title: title === "" ? `Session ${workspaceId}` : title,
    description: text.slice(0, TASK_DESCRIPTION_MAX),
  };
}

/** Seed of an existing desk: its anchor record, else its earliest live member. */
function existingDeskSeed(dataDir: string, project: string, workspaceId: string): TaskSeed {
  const anchor = readSession(dataDir, workspaceId);
  const source =
    anchor && anchor.project === project
      ? anchor
      : listSessions(dataDir, [project])
          .filter((session) => workspaceIdOf(session) === workspaceId)
          .reduce<SessionRecord | undefined>(
            (earliest, session) =>
              earliest === undefined || session.createdAt < earliest.createdAt ? session : earliest,
            undefined,
          );
  return deriveTaskSeed(source ? seedText(source) : "", workspaceId);
}

function newTaskInput(status: string, seed: TaskSeed): TaskInput {
  return {
    title: seed.title,
    description: seed.description,
    status,
    priority: "normal",
    source: { kind: "manual" },
    links: [],
    assignedAgent: null,
    dependsOn: [],
    paused: false,
  };
}

function selectBinding(tx: TaskTransaction, project: string, workspaceId: string): string | null {
  const row = tx.db
    .prepare(
      "SELECT CAST(task_id AS BLOB) AS taskId FROM task_bindings WHERE project_id = ? AND binding_key = ?",
    )
    .get(project, deskBindingKey(workspaceId)) as unknown as { taskId: Uint8Array } | undefined;
  return row ? Buffer.from(row.taskId).toString("utf8") : null;
}

function insertBinding(
  tx: TaskTransaction,
  project: string,
  workspaceId: string,
  taskId: string,
  now: string,
  overwrite: boolean,
): void {
  tx.db
    .prepare(
      `INSERT INTO task_bindings (project_id, binding_key, task_id, created_at) VALUES (?, ?, ?, ?)${
        overwrite
          ? " ON CONFLICT(project_id, binding_key) DO UPDATE SET task_id = excluded.task_id, created_at = excluded.created_at"
          : ""
      }`,
    )
    .run(project, deskBindingKey(workspaceId), taskId, now);
}

/** Compare-and-set of a task's home: observed is the home id the spawn resolved against. */
export interface WorktreeClaim {
  observed: string | null;
  home: string;
}

function worktreeBindingKeys(
  store: StoreModule,
  tx: TaskTransaction,
  project: string,
  taskId: string,
): string[] {
  const { WORKTREE_KEY_PREFIX, WORKTREE_KEY_END } = store;
  const rows = tx.db
    .prepare(
      `SELECT CAST(binding_key AS BLOB) AS key FROM task_bindings
       WHERE project_id = ? AND task_id = ? AND binding_key >= ? AND binding_key < ? LIMIT 2`,
    )
    .all(project, taskId, WORKTREE_KEY_PREFIX, WORKTREE_KEY_END) as unknown as {
    key: Uint8Array;
  }[];
  return rows.map(({ key }) => Buffer.from(key).toString("utf8"));
}

function claimWorktree(
  store: StoreModule,
  tx: TaskTransaction,
  project: string,
  taskId: string,
  claim: WorktreeClaim,
  now: string,
): void {
  const { WORKTREE_KEY_PREFIX, WORKTREE_KEY_END } = store;
  const current = worktreeBindingKeys(store, tx, project, taskId);
  const homeKey = current[0] ?? null;
  const observedKey = claim.observed === null ? null : `${WORKTREE_KEY_PREFIX}${claim.observed}`;
  // A stale planner may have mistaken a privately reserved home for a missing checkout.
  const replacingPendingPublication =
    claim.observed !== null &&
    claim.home !== claim.observed &&
    tx.db
      .prepare(
        `SELECT 1 FROM task_dispatch_publications
         WHERE project_id = ? AND task_id = ? AND session_id = ? AND fresh = 1`,
      )
      .get(project, taskId, claim.observed) !== undefined;
  if (current.length > 1 || homeKey !== observedKey || replacingPendingPublication) {
    throw new TaskError({
      code: "task_worktree_conflict",
      project,
      taskId,
      error: `Task ${taskId} worktree changed during spawn; retry`,
    });
  }
  if (claim.home === claim.observed) return;
  tx.db
    .prepare(
      "DELETE FROM task_bindings WHERE project_id = ? AND task_id = ? AND binding_key >= ? AND binding_key < ?",
    )
    .run(project, taskId, WORKTREE_KEY_PREFIX, WORKTREE_KEY_END);
  tx.db
    .prepare(
      "INSERT INTO task_bindings (project_id, binding_key, task_id, created_at) VALUES (?, ?, ?, ?)",
    )
    .run(project, `${WORKTREE_KEY_PREFIX}${claim.home}`, taskId, now);
}

function appendSpawnJoin(
  tx: TaskTransaction,
  record: SessionRecord,
  taskId: string,
  workspaceId: string,
  now: string,
): void {
  tx.appendJournal(
    record.project,
    taskId,
    {
      kind: "session_joined",
      sessionId: record.id,
      details: { workspaceId, reason: "spawn" },
    },
    now,
  );
}

function assertTaskIdShape(
  taskId: unknown,
  joinsDesk: boolean,
): asserts taskId is string | undefined {
  if (taskId === undefined) return;
  if (typeof taskId !== "string" || taskId === "") {
    throw new TaskError({ code: "invalid_task", error: "taskId must be a non-empty string" });
  }
  if (joinsDesk) {
    throw new TaskError({
      code: "invalid_task",
      error: "taskId cannot be combined with reuseWorkspaceSessionId",
    });
  }
}

function isBusy(error: unknown): boolean {
  return error instanceof TaskError && error.payload.code === "task_store_busy";
}

function loadStoreModule(): Promise<void> {
  storeLoading ??= import("./task-store.js").then((loaded) => {
    storeModule = loaded;
  });
  return storeLoading;
}

function isFinalHomeRow(row: WorktreeHomeRow): boolean {
  return (row.statusSet ?? DEFAULT_TASK_STATUSES).finalStatuses.includes(row.status);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A task home's session record: the live one, else the archived one. Null when neither is readable. */
export function readTaskHomeRecord(
  dataDir: string,
  homeId: string,
): { record: SessionRecord; archived: boolean } | null {
  const live = readSession(dataDir, homeId);
  if (live) return { record: live, archived: false };
  try {
    const record = readArchivedSession(dataDir, homeId);
    return record ? { record, archived: true } : null;
  } catch {
    return null;
  }
}

/**
 * Canonical path of a task home's checkout, from the home session record's stored worktreePath.
 * Only a path that exists is cached. A home with no live record, no archived record or an
 * unreadable archive is cached as gone, so repeated lookups never rescan the archive.
 */
class HomePaths {
  private readonly dataDir: string;
  private readonly canonical = new Map<string, string>();
  private readonly gone = new Set<string>();

  constructor(dataDir: string) {
    this.dataDir = dataDir;
  }

  /** null: pending, missing or gone home. Throws on a filesystem error other than absence. */
  resolve(homeId: string): string | null {
    const cached = this.canonical.get(homeId);
    if (cached !== undefined) return cached;
    if (this.gone.has(homeId)) return null;
    const home = readTaskHomeRecord(this.dataDir, homeId);
    if (home === null) {
      this.gone.add(homeId);
      return null;
    }
    const path = home.record.worktreePath.trim();
    const canonical = path === "" ? null : canonicalPathIfPresent(path);
    if (canonical !== null) {
      this.canonical.set(homeId, canonical);
      return canonical;
    }
    if (home.archived) this.gone.add(homeId);
    return null;
  }

  forget(homeId: string): void {
    this.canonical.delete(homeId);
    this.gone.delete(homeId);
  }
}

export interface TaskHome {
  project: string;
  taskId: string;
  homeId: string;
}

/** In-process map of task home worktrees; rows are written only by bindPlaceholder. */
export class TaskHomeIndex {
  private readonly byTask = new Map<string, TaskHome>();
  private readonly byHome = new Map<string, TaskHome>();
  private readonly pendingPublications = new Set<string>();
  private readonly paths: HomePaths;

  constructor(dataDir: string, rows: readonly WorktreeHomeRow[]) {
    this.paths = new HomePaths(dataDir);
    for (const row of rows) {
      this.add({ project: row.projectId, taskId: row.taskId, homeId: row.homeId });
      if (row.pendingPublication) this.pendingPublications.add(row.homeId);
    }
  }

  get isEmpty(): boolean {
    return this.byHome.size === 0;
  }

  homeIdOf(project: string, taskId: string): string | undefined {
    return this.byTask.get(`${project}\0${taskId}`)?.homeId;
  }

  /** The home whose checkout is this path, compared by canonical path. */
  homeAtPath(path: string): TaskHome | undefined {
    if (this.isEmpty || path.trim() === "") return undefined;
    const target = canonicalPathIfPresent(path.trim()) ?? path.trim();
    for (const home of this.byHome.values()) {
      if (this.paths.resolve(home.homeId) === target) return home;
    }
    return undefined;
  }

  homeOf(homeId: string): TaskHome | undefined {
    return this.byHome.get(homeId);
  }

  /** Canonical checkout path of a home, null when pending or gone. */
  pathOf(homeId: string): string | null {
    return this.paths.resolve(homeId);
  }

  hasPendingPublication(homeId: string): boolean {
    return this.pendingPublications.has(homeId);
  }

  finishPublication(homeId: string): void {
    if (this.pendingPublications.delete(homeId)) this.paths.forget(homeId);
  }

  rebind(project: string, taskId: string, homeId: string, pendingPublication = false): void {
    const previous = this.byTask.get(`${project}\0${taskId}`);
    if (previous) {
      this.byHome.delete(previous.homeId);
      this.paths.forget(previous.homeId);
      this.pendingPublications.delete(previous.homeId);
    }
    this.paths.forget(homeId);
    this.add({ project, taskId, homeId });
    if (pendingPublication) this.pendingPublications.add(homeId);
  }

  private add(home: TaskHome): void {
    this.byTask.set(`${home.project}\0${home.taskId}`, home);
    this.byHome.set(home.homeId, home);
  }
}

/** Task homes whose task is not final, for session GC. Read-only; throws when the store is unreadable. */
export async function readTaskHolds(dataDir: string): Promise<TaskHolds> {
  await loadStoreModule();
  if (!storeModule) throw new Error("Task store module is not loaded");
  const paths = new HomePaths(dataDir);
  const held = new Map<string, { project: string; taskId: string }>();
  for (const row of storeModule.TaskStore.readWorktreeHomeRows(dataDir)) {
    if (isFinalHomeRow(row)) continue;
    const path = paths.resolve(row.homeId);
    if (path !== null) held.set(path, { project: row.projectId, taskId: row.taskId });
  }
  return { holdOf: (path) => held.get(canonicalPathIfPresent(path) ?? path) };
}

/** Owns session-to-task binding: desk resolution, task creation, legacy backfill, env id. */
export class SessionTaskBinder {
  private readonly getDataDir: () => string;
  private readonly logEvent: BinderLogEvent;
  private readonly cache = new Map<string, string>();
  private readonly failing = new Set<string>();
  private journalScan: {
    dataDir: string;
    entries: ReturnType<typeof scanSessionJournalEdges>;
  } | null = null;
  private journalScanRunning = false;
  private journalWarningAt = -Infinity;
  private homes: {
    dataDir: string;
    loading: Promise<TaskHomeIndex>;
    index?: TaskHomeIndex;
  } | null = null;
  private homeLoadFailing = false;

  constructor(getDataDir: () => string, logEvent: BinderLogEvent) {
    this.getDataDir = getDataDir;
    this.logEvent = logEvent;
  }

  /** Loads the store module. Sync entry points need it loaded first. */
  async ready(): Promise<void> {
    await loadStoreModule();
  }

  cachedHomeIndex(): TaskHomeIndex | undefined {
    return this.homes?.dataDir === resolve(this.getDataDir()) ? this.homes.index : undefined;
  }

  dispatchTransaction<T>(fn: (tx: TaskTransaction) => T): T {
    return runTaskTransaction(this.store(), this.getDataDir(), fn);
  }

  readDispatchPublications(join?: {
    project: string;
    checkout: string;
  }): TaskDispatchPublication[] {
    return this.store().TaskStore.readDispatchPublications(this.getDataDir(), (db) =>
      readTaskDispatchPublicationRows(db, join),
    );
  }

  /**
   * Task home index, loaded once per data dir with one read-only query; a failure is returned to
   * the caller and the next call retries. Used only by task-worktree hooks, never by binding.
   */
  homeIndex(): Promise<TaskHomeIndex> {
    const dataDir = resolve(this.getDataDir());
    if (this.homes?.dataDir === dataDir) return this.homes.loading;
    const state: { dataDir: string; loading: Promise<TaskHomeIndex>; index?: TaskHomeIndex } = {
      dataDir,
      loading: this.ready().then(() => {
        const index = new TaskHomeIndex(
          dataDir,
          this.store().TaskStore.readWorktreeHomeRows(dataDir),
        );
        state.index = index;
        return index;
      }),
    };
    this.homes = state;
    state.loading.then(
      () => {
        this.homeLoadFailing = false;
      },
      (error: unknown) => {
        if (this.homes === state) this.homes = null;
        if (this.homeLoadFailing) return;
        this.homeLoadFailing = true;
        this.logHoldFailure({ stage: "index", error: errorMessage(error) });
      },
    );
    return state.loading;
  }

  /**
   * True when path is the checkout of a task home whose task is not final. An unreadable status
   * or an index that cannot load (unknown homes) keeps the worktree.
   */
  async holdsWorktree(path: string): Promise<boolean> {
    let index: TaskHomeIndex;
    try {
      index = await this.homeIndex();
    } catch {
      return true;
    }
    try {
      const home = index.homeAtPath(path);
      if (!home) return false;
      const row = this.store()
        .TaskStore.readWorktreeHomeRows(resolve(this.getDataDir()))
        .find(
          (candidate) => candidate.projectId === home.project && candidate.taskId === home.taskId,
        );
      return row !== undefined && !isFinalHomeRow(row);
    } catch (error) {
      this.logHoldFailure({ stage: "status", path, error: errorMessage(error) });
      return true;
    }
  }

  /** Read-only early check of a request taskId; never creates tasks.sqlite. */
  assertSpawnTask(
    request: Pick<SpawnSessionRequest, "project" | "taskId" | "reuseWorkspaceSessionId">,
  ): void {
    const { taskId } = request;
    assertTaskIdShape(taskId, (request.reuseWorkspaceSessionId ?? "").trim() !== "");
    if (taskId === undefined) return;
    const store = this.store();
    const dataDir = resolve(this.getDataDir());
    const found =
      store.TaskStore.exists(dataDir) &&
      runTaskTransaction(store, dataDir, (tx) => tx.get(request.project, taskId)) !== null;
    if (!found) throw taskNotFoundError(request.project, taskId);
  }

  /** Recheck the accepted home against the authoritative binding in a caller-owned transaction. */
  ownsWorktreeClaim(tx: TaskTransaction, project: string, taskId: string, homeId: string): boolean {
    const store = this.store();
    const keys = worktreeBindingKeys(store, tx, project, taskId);
    return keys.length === 1 && keys[0] === `${store.WORKTREE_KEY_PREFIX}${homeId}`;
  }

  /** Bind an explicit spawn in the same transaction as its dispatch acceptance, if any. */
  bindExistingPlaceholder(
    tx: TaskTransaction,
    record: SessionRecord,
    taskId: string,
    worktree?: WorktreeClaim,
  ): void {
    const { project } = record;
    const workspaceId = workspaceIdOf(record);
    const now = new Date().toISOString();
    if (!tx.get(project, taskId)) throw taskNotFoundError(project, taskId);
    if (worktree) claimWorktree(this.store(), tx, project, taskId, worktree, now);
    insertBinding(tx, project, workspaceId, taskId, now, true);
    appendSpawnJoin(tx, record, taskId, workspaceId, now);
  }

  /** Refresh only after the binding transaction commits. */
  rememberPlaceholderBinding(
    record: SessionRecord,
    taskId: string,
    worktree?: WorktreeClaim,
    pendingPublication = false,
  ): void {
    const dataDir = resolve(this.getDataDir());
    this.cache.set(this.cacheKey(dataDir, record.project, workspaceIdOf(record)), taskId);
    if (worktree && worktree.home !== worktree.observed && this.homes?.dataDir === dataDir) {
      this.homes.index?.rebind(record.project, taskId, worktree.home, pendingPublication);
    }
  }

  /** Binds a spawn's placeholder before its first write; returns the task id. */
  bindPlaceholder(
    record: SessionRecord,
    request: { taskId?: string | undefined; worktree?: WorktreeClaim },
  ): string {
    const { project } = record;
    const workspaceId = workspaceIdOf(record);
    const joinsDesk = workspaceId !== record.id;
    assertTaskIdShape(request.taskId, joinsDesk);
    const store = this.store();
    const dataDir = resolve(this.getDataDir());
    const seed = joinsDesk
      ? existingDeskSeed(dataDir, project, workspaceId)
      : deriveTaskSeed(seedText(record), workspaceId);
    const now = new Date().toISOString();
    const { taskId, created } = runTaskTransaction(
      store,
      dataDir,
      (tx): { taskId: string; created?: Task } => {
        const joinTask = (taskId: string, created?: Task) => {
          appendSpawnJoin(tx, record, taskId, workspaceId, now);
          return created ? { taskId, created } : { taskId };
        };
        const requested = request.taskId;
        if (requested !== undefined) {
          this.bindExistingPlaceholder(tx, record, requested, request.worktree);
          return { taskId: requested };
        }
        if (joinsDesk) {
          const existing = selectBinding(tx, project, workspaceId);
          if (existing !== null) return joinTask(existing);
        }
        const task = tx.create(
          project,
          newTaskInput(effectiveStatusSet(tx, project).initialStatus, seed),
          now,
        );
        insertBinding(tx, project, workspaceId, task.id, now, !joinsDesk);
        return joinTask(task.id, task);
      },
    );
    if (created) logTaskCreated(dataDir, project, created);
    this.rememberPlaceholderBinding(record, taskId, request.worktree);
    return taskId;
  }

  /**
   * Binds every unbound record to its desk's task and rewrites it. Returns an array of the same
   * length and order: rewritten records are the objects readSession returns after the write.
   * A store failure leaves that project's records unbound and is logged, never thrown; onFailure
   * reports it to a caller that must not retry.
   */
  bindRecords(
    records: SessionRecord[],
    trigger: TaskBindTrigger = "read",
    onFailure?: (failure: { busy: boolean }) => void,
  ): SessionRecord[] {
    if (records.every((record) => record.taskId)) return records;
    const store = this.store();
    const dataDir = resolve(this.getDataDir());

    // Phase A: fresh reads and seeds. Errors propagate.
    const fresh = new Map<string, SessionRecord>();
    const resolved = new Map<string, string>();
    const misses = new Map<string, Desk[]>();
    const seen = new Set<string>();
    for (const record of records) {
      if (record.taskId) continue;
      const current = readSession(dataDir, record.id);
      if (!current || current.taskId) continue;
      fresh.set(current.id, current);
      const workspaceId = workspaceIdOf(current);
      const key = this.cacheKey(dataDir, current.project, workspaceId);
      if (seen.has(key)) continue;
      seen.add(key);
      const cached = this.cache.get(key);
      if (cached !== undefined) {
        resolved.set(key, cached);
        continue;
      }
      const desk: Desk = {
        project: current.project,
        workspaceId,
        key,
        seed: existingDeskSeed(dataDir, current.project, workspaceId),
      };
      misses.set(current.project, [...(misses.get(current.project) ?? []), desk]);
    }

    // Phase B: one store transaction per project; only this call is caught.
    const created: { project: string; task: Task }[] = [];
    for (const [project, projectDesks] of misses) {
      try {
        const result = this.resolveDesks(store, dataDir, project, projectDesks);
        for (const [key, taskId] of result.ids) resolved.set(key, taskId);
        for (const task of result.created) created.push({ project, task });
        this.failing.delete(dataDir);
      } catch (error) {
        this.logFailure(dataDir, trigger, project, projectDesks.length, error);
        onFailure?.({ busy: isBusy(error) });
        if (isBusy(error)) break;
      }
    }

    // Phase C: post-commit log, cache, record rewrite. Errors propagate.
    for (const { project, task } of created) logTaskCreated(dataDir, project, task);
    for (const [key, taskId] of resolved) this.cache.set(key, taskId);
    return records.map((record) => {
      const current = fresh.get(record.id);
      if (!current) return record;
      const taskId = resolved.get(this.cacheKey(dataDir, current.project, workspaceIdOf(current)));
      if (taskId === undefined) return record;
      writeSession(dataDir, { ...current, taskId });
      return readSession(dataDir, record.id) ?? record;
    });
  }

  /** Workspace ids of the desks bound to a task, sorted. Needs ready(); no store file, no desks. */
  taskDesks(project: string, taskId: string): string[] {
    const store = this.store();
    const dataDir = resolve(this.getDataDir());
    if (!store.TaskStore.exists(dataDir)) return [];
    return runTaskTransaction(store, dataDir, (tx) => taskDeskIds(tx, project, taskId));
  }

  async appendSessionEntry(record: SessionRecord, event: TaskSessionJournalEvent): Promise<void> {
    const { project, taskId } = record;
    if (!taskId) return;
    const dataDir = resolve(this.getDataDir());
    try {
      await this.ready();
      runTaskTransaction(this.store(), dataDir, (tx) => {
        if (!tx.get(project, taskId)) throw taskNotFoundError(project, taskId);
        tx.appendJournal(project, taskId, event, new Date().toISOString());
      });
    } catch (error) {
      this.logEvent("task.journal.append_failed", {
        level: "warn",
        projectId: project,
        details: {
          projectId: project,
          taskId,
          kind: event.kind,
          error: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  private warnJournalRecovery(error: unknown, key?: SessionRecordKey): void {
    if (error instanceof SessionRecordBusyError) return;
    const now = performance.now();
    if (now - this.journalWarningAt < JOURNAL_WARNING_INTERVAL_MS) return;
    this.journalWarningAt = now;
    this.logEvent("task.journal.append_failed", {
      level: "warn",
      ...(key ? { projectId: key.project } : {}),
      details: {
        ...(key ? { sessionId: key.id } : {}),
        error: error instanceof Error ? error.message : String(error),
      },
    });
  }

  async projectSessionJournalEdge(
    key: SessionRecordKey,
    dataDir: string,
    isCurrent: () => boolean,
  ): Promise<void> {
    try {
      if (!isCurrent()) return;
      // Keep filesystem scans and journal work off the synchronous write observer.
      await yieldToEventLoop();
      if (!isCurrent()) return;
      const pending = selectSessionJournalEdge(dataDir, key);
      if (!pending) return;
      await this.ready();
      if (!isCurrent()) return;
      const store = this.store();
      const edge = pending.descriptor;
      const completion =
        edge.event.kind === "session_left"
          ? describeRunCompletion(dataDir, edge.project, edge.event.sessionId)
          : undefined;
      const outcome = runTaskTransaction(store, dataDir, (tx) => {
        if (!tx.get(edge.project, edge.taskId)) throw taskNotFoundError(edge.project, edge.taskId);
        const { appended } = store.appendSessionJournalEdge(tx, edge);
        if (!appended || !completion || edge.event.kind !== "session_left") return undefined;
        const outcome =
          edge.event.details.status === "completed"
            ? applyRunCompletion(
                tx,
                edge.project,
                edge.taskId,
                completion,
                new Date().toISOString(),
              )
            : undefined;
        if (!completion.handedOff()) {
          tx.db
            .prepare(
              `UPDATE task_queue_attempts SET state = 'finished', grant_verifier = NULL, grant_launch = NULL
            WHERE project_id = ? AND task_id = ? AND session_id = ? AND state = 'owned'`,
            )
            .run(edge.project, edge.taskId, completion.rootId);
        }
        return outcome;
      });
      acknowledgeSessionJournalEdge(dataDir, pending);
      if (outcome) logRunCompletion(dataDir, edge.project, outcome);
    } catch (error) {
      this.warnJournalRecovery(error, key);
    }
  }

  async closeSessionJournalScan(): Promise<void> {
    const scan = this.journalScan;
    this.journalScan = null;
    try {
      await scan?.entries.return(undefined);
    } catch (error) {
      this.warnJournalRecovery(error);
    }
  }

  async drainSessionJournalEdges(isCurrent: () => boolean): Promise<void> {
    if (this.journalScanRunning || !isCurrent()) return;
    this.journalScanRunning = true;
    const dataDir = resolve(this.getDataDir());
    const current = () => isCurrent() && resolve(this.getDataDir()) === dataDir;
    try {
      if (this.journalScan && this.journalScan.dataDir !== dataDir) {
        await this.closeSessionJournalScan();
      }
      if (!current()) return;
      const scan = (this.journalScan ??= { dataDir, entries: scanSessionJournalEdges(dataDir) });
      const visited = new Set<string>();
      let work = 0;
      for (let i = 0; i < JOURNAL_SCAN_ENTRIES_PER_TICK && current(); i++) {
        const entry = await scan.entries.next();
        if (entry.done) {
          if (this.journalScan === scan) this.journalScan = null;
          break;
        }
        if (!entry.value || this.journalScan !== scan || !current()) continue;
        const candidate = entry.value;
        const { project, id } = candidate.key;
        if (candidate.kind === "pending") {
          try {
            cleanupPendingSessionJournalEdge(dataDir, candidate);
          } catch (error) {
            this.warnJournalRecovery(error, candidate.key);
          }
        } else {
          const owner = `${project}\0${id}`;
          if (visited.has(owner)) continue;
          visited.add(owner);
          await this.projectSessionJournalEdge(candidate.key, dataDir, current);
        }
        await yieldToEventLoop();
        if (++work === JOURNAL_SCAN_RECORDS_PER_TICK) break;
      }
    } catch (error) {
      this.warnJournalRecovery(error);
      await this.closeSessionJournalScan();
    } finally {
      this.journalScanRunning = false;
    }
  }

  /** Task id for an agent launch. Never writes the session record; failures give undefined. */
  async taskIdFor(record: SessionRecord): Promise<string | undefined> {
    if (record.taskId) return record.taskId;
    await this.ready();
    const store = this.store();
    const dataDir = resolve(this.getDataDir());
    const workspaceId = workspaceIdOf(record);
    const key = this.cacheKey(dataDir, record.project, workspaceId);
    const cached = this.cache.get(key);
    if (cached !== undefined) return cached;
    const desk: Desk = {
      project: record.project,
      workspaceId,
      key,
      seed: existingDeskSeed(dataDir, record.project, workspaceId),
    };
    try {
      const result = this.resolveDesks(store, dataDir, record.project, [desk]);
      this.failing.delete(dataDir);
      for (const task of result.created) logTaskCreated(dataDir, record.project, task);
      const taskId = result.ids.get(key);
      if (taskId !== undefined) this.cache.set(key, taskId);
      return taskId;
    } catch (error) {
      this.logFailure(dataDir, "read", record.project, 1, error);
      return undefined;
    }
  }

  /** Binds each desk to its binding row, creating the task and row when absent. One transaction. */
  private resolveDesks(
    store: StoreModule,
    dataDir: string,
    project: string,
    desks: Desk[],
  ): { ids: Map<string, string>; created: Task[] } {
    const now = new Date().toISOString();
    return runTaskTransaction(store, dataDir, (tx) => {
      const ids = new Map<string, string>();
      const created: Task[] = [];
      const initialStatus = effectiveStatusSet(tx, project).initialStatus;
      for (const desk of desks) {
        const existing = selectBinding(tx, project, desk.workspaceId);
        if (existing !== null) {
          ids.set(desk.key, existing);
          continue;
        }
        const task = tx.create(project, newTaskInput(initialStatus, desk.seed), now);
        insertBinding(tx, project, desk.workspaceId, task.id, now, false);
        ids.set(desk.key, task.id);
        created.push(task);
      }
      return { ids, created };
    });
  }

  private logHoldFailure(details: Record<string, unknown>): void {
    this.logEvent("session.task.hold_check_failed", { level: "warn", details });
  }

  /** Read failures log once per streak per data dir; startup failures always log. */
  private logFailure(
    dataDir: string,
    trigger: TaskBindTrigger,
    project: string,
    desks: number,
    error: unknown,
  ): void {
    if (trigger === "read") {
      if (this.failing.has(dataDir)) return;
      this.failing.add(dataDir);
    }
    this.logEvent("session.task.bind_failed", {
      level: "warn",
      projectId: project,
      details: {
        trigger,
        projectId: project,
        workspaceIds: desks,
        error: error instanceof Error ? error.message : String(error),
      },
    });
  }

  private store(): StoreModule {
    if (!storeModule) throw new Error("Task store module is not loaded; await ready() first");
    return storeModule;
  }

  private cacheKey(dataDir: string, project: string, workspaceId: string): string {
    return `${dataDir}\0${project}\0${workspaceId}`;
  }
}
