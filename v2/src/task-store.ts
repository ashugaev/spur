import { Buffer } from "node:buffer";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MAX_TASK_ID, TASK_ID_PATTERN } from "./task-id.js";
import type { TaskDispatchPublication } from "./task-queue-store.js";
import { AGENT_NAMES, type AgentName } from "./types.js";

export type TaskPriority = "low" | "normal" | "high" | "urgent";
export type TaskAssignee = { kind: "agent" | "member"; id: string };
export type TaskSource = { kind: "manual" } | { kind: "linear"; externalId: string; url: string };
export type TaskLink =
  | { kind: "ticket" | "pr" | "url"; url: string }
  | { kind: "branch"; name: string };
export interface TaskStatusDef {
  id: string;
  name: string;
  color?: string;
  order: number;
}
export interface TaskStatusSetInput {
  statuses: TaskStatusDef[];
  initialStatus: string;
  finalStatuses: string[];
}
export interface StoredStatusSet extends TaskStatusSetInput {
  revision: number;
  updatedAt: string;
}

export interface TaskInput {
  title: string;
  description: string;
  status: string;
  priority: TaskPriority;
  source: TaskSource;
  links: TaskLink[];
  assignedAgent: string | null;
  dependsOn: string[];
  paused: boolean;
}

export interface Task extends TaskInput {
  projectId: string;
  id: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
  assignedMember?: string;
  archivedAtMs: number | null;
  retentionDays: number | null;
}

type TaskPatch = Partial<Omit<TaskInput, "source"> & Pick<Task, "archivedAtMs" | "retentionDays">>;

export interface OnDoneRule {
  from: string;
  to: string;
}
export interface AgentDefinitionInput {
  name: string;
  runtime: AgentName;
  model?: string;
  mode?: string;
  prompt: string;
  readOnly: boolean;
  maxCopies: number;
  onDone: OnDoneRule[];
}
export interface StoredAgentDefinition extends AgentDefinitionInput {
  id: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
}
/** One manual run; sessionId is the root session, null until the spawn is accepted. */
export interface TaskRun {
  projectId: string;
  runId: string;
  taskId: string;
  agentId: string;
  agentRevision: number;
  fromStatus: string;
  onDoneTo: string | null;
  requestKey: string | null;
  sessionId: string | null;
  createdAt: string;
  /** Set by the first completion that evaluated ON DONE; later completions skip it. */
  onDoneConsumedAt: string | null;
}

export type TaskWriteResult = { status: "ok"; task: Task } | { status: "conflict" };
export type StatusSetWriteResult = { status: "ok"; set: StoredStatusSet } | { status: "conflict" };
export type AgentWriteResult =
  | { status: "ok"; agent: StoredAgentDefinition }
  | { status: "conflict" };

export type TaskSessionJournalEvent =
  | {
      kind: "session_joined";
      sessionId: string;
      details: { workspaceId: string; reason: "spawn" | "reopened" };
    }
  | {
      kind: "session_left";
      sessionId: string;
      details: { status: "completed" | "killed" | "spawn_failed" };
    };

export type TaskJournalEvent =
  | TaskSessionJournalEvent
  | {
      kind: "status_changed";
      sessionId: string | null;
      details: {
        from: string;
        to: string;
        revision: number;
        final: boolean;
        cause?: "on_done";
        agentId?: string;
      };
    }
  | { kind: "note"; sessionId: string | null; details: { text: string } };

export interface TaskJournalEntry {
  seq: number;
  at: string;
  kind: TaskJournalEvent["kind"];
  sessionId: string | null;
  details: object;
}

/** Primitives that run only inside a caller-owned {@link TaskStore.transaction}. */
export interface TaskTransaction {
  /** Same connection, for caller-owned rows committed or rolled back with the task rows. */
  readonly db: DatabaseSync;
  create(projectId: string, input: TaskInput, now: string): Task;
  update(
    projectId: string,
    id: string,
    expectedRevision: number,
    patch: TaskPatch,
    now: string,
  ): TaskWriteResult;
  get(projectId: string, id: string): Task | null;
  list(projectId: string, options: { limit: number; beforeId?: number }): Task[];
  listAssignedMember(
    projectId: string,
    memberId: string,
    options: { limit: number; beforeId?: number },
  ): Task[];
  statusCounts(projectId: string): { status: string; count: number }[];
  getStatusSet(projectId: string): StoredStatusSet | null;
  putStatusSet(
    projectId: string,
    expectedRevision: number,
    set: TaskStatusSetInput,
    now: string,
  ): StatusSetWriteResult;
  appendJournal(
    projectId: string,
    taskId: string,
    event: TaskJournalEvent,
    now: string,
  ): TaskJournalEntry;
  listJournal(
    projectId: string,
    taskId: string,
    options: { after: number; limit: number },
  ): TaskJournalEntry[];
  /** Definitions of a project, by id. */
  listAgents(projectId: string): StoredAgentDefinition[];
  getAgent(projectId: string, id: string): StoredAgentDefinition | null;
  /** expectedRevision 0 inserts; otherwise replaces at that revision. */
  putAgent(
    projectId: string,
    id: string,
    expectedRevision: number,
    input: AgentDefinitionInput,
    now: string,
  ): AgentWriteResult;
  /** False when absent or at another revision. */
  deleteAgent(projectId: string, id: string, expectedRevision: number): boolean;
  insertRun(run: TaskRun): void;
  getRun(projectId: string, runId: string): TaskRun | null;
  getRunByRequestKey(projectId: string, requestKey: string): TaskRun | null;
  getRunBySession(projectId: string, sessionId: string): TaskRun | null;
  /** Root session ids of an agent's runs. */
  runSessionIds(projectId: string, agentId: string): string[];
  /** Fills a NULL session id; false when the run is absent or already bound. */
  setRunSession(projectId: string, runId: string, sessionId: string): boolean;
  /** Replaces the snapshot of a run no spawn accepted; false when absent or already bound. */
  refreshRun(
    projectId: string,
    runId: string,
    snapshot: Pick<TaskRun, "agentRevision" | "fromStatus" | "onDoneTo">,
  ): boolean;
  /** Marks ON DONE evaluated for the run; false when absent or already consumed. */
  consumeRunOnDone(projectId: string, runId: string, now: string): boolean;
}

type BlobColumn = Uint8Array;

/** Binding key of a task's home worktree: `worktree:<home session id>`. */
export const WORKTREE_KEY_PREFIX = "worktree:";
// ';' is the character after ':', so [prefix, end) is every key starting with the prefix.
export const WORKTREE_KEY_END = "worktree;";

export interface WorktreeHomeRow {
  projectId: string;
  taskId: string;
  homeId: string;
  status: string;
  statusSet: StoredStatusSet | null;
  pendingPublication?: true;
}

interface TaskRow {
  projectId: BlobColumn;
  id: BlobColumn;
  revision: number;
  title: BlobColumn;
  description: BlobColumn;
  status: BlobColumn;
  priority: BlobColumn;
  source: BlobColumn;
  links: BlobColumn;
  assignedAgent: BlobColumn | null;
  assignedMember: BlobColumn | null;
  dependsOn: BlobColumn;
  paused: number;
  createdAt: BlobColumn;
  updatedAt: BlobColumn;
  archivedAtMs: number | null;
  retentionDays: number | null;
}
interface StatusSetRow {
  revision: number;
  statuses: BlobColumn;
  initialStatus: BlobColumn;
  finalStatuses: BlobColumn;
  updatedAt: BlobColumn;
}

interface JournalRow {
  seq: number;
  at: BlobColumn;
  kind: BlobColumn;
  sessionId: BlobColumn | null;
  details: BlobColumn;
}

interface AgentRow {
  id: BlobColumn;
  revision: number;
  definition: BlobColumn;
  createdAt: BlobColumn;
  updatedAt: BlobColumn;
}

interface RunRow {
  projectId: BlobColumn;
  runId: BlobColumn;
  taskId: BlobColumn;
  agentId: BlobColumn;
  agentRevision: number;
  fromStatus: BlobColumn;
  onDoneTo: BlobColumn | null;
  requestKey: BlobColumn | null;
  sessionId: BlobColumn | null;
  createdAt: BlobColumn;
  onDoneConsumedAt: BlobColumn | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tasks (
  project_id TEXT NOT NULL,
  id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  title TEXT NOT NULL,
  PRIMARY KEY (project_id, id)
);
`;

/**
 * v0 rows carried caller-chosen ids. Keep canonical ids; give every other row the lowest free
 * canonical id of its project, in rowid order, so each stays addressable and inside the range.
 */
function renumberLegacyIds(db: DatabaseSync): void {
  const rows = db
    .prepare(
      "SELECT rowid AS rowid, CAST(project_id AS BLOB) AS projectId, CAST(id AS BLOB) AS id FROM tasks ORDER BY rowid",
    )
    .all() as unknown as { rowid: number; projectId: BlobColumn; id: BlobColumn }[];
  const used = new Map<string, Set<number>>();
  const legacy: { rowid: number; project: string }[] = [];
  for (const row of rows) {
    const project = text(row.projectId);
    const id = text(row.id);
    if (!used.has(project)) used.set(project, new Set());
    if (TASK_ID_PATTERN.test(id)) used.get(project)?.add(Number(id));
    else legacy.push({ rowid: row.rowid, project });
  }
  const update = db.prepare("UPDATE tasks SET id = ? WHERE rowid = ?");
  for (const { rowid, project } of legacy) {
    const taken = used.get(project) ?? new Set<number>();
    let next = 1;
    while (taken.has(next)) next += 1;
    taken.add(next);
    update.run(String(next), rowid);
  }
}

/** Index i moves user_version i -> i+1. Append only; never edit a shipped step. */
const MIGRATIONS: readonly ((db: DatabaseSync) => void)[] = [
  (db) => {
    db.exec(`
      ALTER TABLE tasks ADD COLUMN description TEXT NOT NULL DEFAULT '';
      ALTER TABLE tasks ADD COLUMN status TEXT NOT NULL DEFAULT 'backlog';
      ALTER TABLE tasks ADD COLUMN priority TEXT NOT NULL DEFAULT 'normal';
      ALTER TABLE tasks ADD COLUMN source TEXT NOT NULL DEFAULT '{"kind":"manual"}';
      ALTER TABLE tasks ADD COLUMN links TEXT NOT NULL DEFAULT '[]';
      ALTER TABLE tasks ADD COLUMN assigned_agent TEXT;
      ALTER TABLE tasks ADD COLUMN depends_on TEXT NOT NULL DEFAULT '[]';
      ALTER TABLE tasks ADD COLUMN paused INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE tasks ADD COLUMN created_at TEXT NOT NULL DEFAULT '';
      ALTER TABLE tasks ADD COLUMN updated_at TEXT NOT NULL DEFAULT '';
    `);
    const now = new Date().toISOString();
    db.prepare("UPDATE tasks SET created_at = ?, updated_at = ? WHERE created_at = ''").run(
      now,
      now,
    );
    renumberLegacyIds(db);
    db.exec(`
      CREATE TABLE task_status_sets (
        project_id TEXT PRIMARY KEY,
        revision INTEGER NOT NULL,
        statuses TEXT NOT NULL,
        initial_status TEXT NOT NULL,
        final_statuses TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
  },
  (db) => {
    db.exec(`
      CREATE TABLE task_bindings (
        project_id TEXT NOT NULL,
        binding_key TEXT NOT NULL,
        task_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (project_id, binding_key)
      );
    `);
  },
  (db) => {
    db.exec(`
      CREATE TABLE task_journal (
        project_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        at TEXT NOT NULL,
        kind TEXT NOT NULL,
        session_id TEXT,
        details TEXT NOT NULL,
        PRIMARY KEY (project_id, task_id, seq)
      );
      CREATE TRIGGER task_journal_no_update BEFORE UPDATE ON task_journal
        BEGIN SELECT RAISE(ABORT, 'task_journal is append-only'); END;
      CREATE TRIGGER task_journal_no_delete BEFORE DELETE ON task_journal
        BEGIN SELECT RAISE(ABORT, 'task_journal is append-only'); END;
      CREATE INDEX task_bindings_task ON task_bindings (project_id, task_id);
    `);
  },
  (db) => {
    db.exec(`
      CREATE TABLE task_agents (
        project_id TEXT NOT NULL,
        id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        definition TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (project_id, id)
      );
      CREATE TABLE task_runs (
        project_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        agent_revision INTEGER NOT NULL,
        from_status TEXT NOT NULL,
        on_done_to TEXT,
        request_key TEXT,
        session_id TEXT,
        created_at TEXT NOT NULL,
        on_done_consumed_at TEXT,
        PRIMARY KEY (project_id, run_id)
      );
      CREATE UNIQUE INDEX task_runs_request_key ON task_runs (project_id, request_key)
        WHERE request_key IS NOT NULL;
      CREATE INDEX task_runs_session ON task_runs (project_id, session_id);
    `);
  },
  (db) => {
    db.exec(`
      ALTER TABLE tasks ADD COLUMN archived_at_ms INTEGER;
      ALTER TABLE tasks ADD COLUMN retention_days INTEGER CHECK (retention_days > 0);
      CREATE INDEX task_retention_due ON tasks (archived_at_ms + retention_days * 86400000)
        WHERE archived_at_ms IS NOT NULL AND retention_days IS NOT NULL;
      CREATE INDEX task_bindings_root ON task_bindings (binding_key);
    `);
  },
  (db) => {
    db.exec(`
      ALTER TABLE tasks ADD COLUMN assigned_member TEXT;
      CREATE INDEX tasks_assigned_member ON tasks (project_id, assigned_member)
        WHERE assigned_member IS NOT NULL;
      CREATE TABLE task_queue_projects (
        project_id TEXT PRIMARY KEY,
        protected INTEGER NOT NULL DEFAULT 0,
        rank_revision INTEGER NOT NULL DEFAULT 0,
        epoch INTEGER NOT NULL DEFAULT 0,
        policy TEXT,
        preview TEXT,
        activation TEXT
      );
      CREATE TABLE task_queue_tasks (
        project_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        enrolled INTEGER NOT NULL DEFAULT 0,
        status_generation INTEGER NOT NULL DEFAULT 0,
        verified_generation INTEGER,
        promotion INTEGER,
        PRIMARY KEY (project_id, task_id)
      );
      CREATE TABLE task_queue_slots (
        project_id TEXT NOT NULL,
        phase TEXT NOT NULL CHECK (phase IN ('shadow', 'live')),
        generation INTEGER NOT NULL,
        rule_id TEXT NOT NULL,
        due_at INTEGER NOT NULL,
        observed_at INTEGER NOT NULL,
        observation TEXT,
        PRIMARY KEY (project_id, phase, generation, rule_id)
      );
      CREATE TABLE task_queue_occurrences (
        id INTEGER PRIMARY KEY,
        project_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        phase TEXT NOT NULL CHECK (phase IN ('shadow', 'live')),
        generation INTEGER NOT NULL,
        rule_id TEXT NOT NULL,
        edge TEXT NOT NULL,
        status_generation INTEGER NOT NULL,
        due_at INTEGER NOT NULL,
        retry_after INTEGER,
        blocker TEXT,
        root TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending', 'observed', 'overlap', 'retired', 'taken', 'budget')),
        UNIQUE (project_id, task_id, phase, generation, rule_id, edge)
      );
      CREATE INDEX task_queue_occurrences_pending
        ON task_queue_occurrences (project_id, task_id, generation, due_at, rule_id)
        WHERE phase = 'live' AND state = 'pending';
      CREATE TABLE task_queue_attempts (
        run_id TEXT PRIMARY KEY,
        occurrence_id INTEGER NOT NULL REFERENCES task_queue_occurrences(id),
        project_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        epoch INTEGER NOT NULL,
        rule_id TEXT NOT NULL,
        root TEXT NOT NULL,
        task_status TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        owner TEXT NOT NULL,
        request TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('prepared', 'owned', 'finished', 'refunded')),
        session_id TEXT,
        original_launch TEXT,
        grant_verifier TEXT,
        grant_launch TEXT
      );
      CREATE UNIQUE INDEX task_queue_attempts_active
        ON task_queue_attempts (project_id, task_id) WHERE state IN ('prepared', 'owned');
      CREATE INDEX task_queue_attempts_root ON task_queue_attempts (project_id, root);
      CREATE INDEX task_queue_attempts_agent ON task_queue_attempts (project_id, agent_id);

      CREATE TRIGGER task_queue_rank_insert AFTER INSERT ON tasks BEGIN
        INSERT INTO task_queue_projects (project_id, rank_revision) VALUES (NEW.project_id, 1)
          ON CONFLICT (project_id) DO UPDATE SET rank_revision = rank_revision + 1;
      END;
      CREATE TRIGGER task_queue_rank_update AFTER UPDATE OF priority, status, archived_at_ms ON tasks
        WHEN OLD.priority != NEW.priority OR OLD.status != NEW.status
          OR (OLD.archived_at_ms IS NULL) != (NEW.archived_at_ms IS NULL)
      BEGIN
        INSERT INTO task_queue_projects (project_id, rank_revision) VALUES (NEW.project_id, 1)
          ON CONFLICT (project_id) DO UPDATE SET rank_revision = rank_revision + 1;
      END;
      CREATE TRIGGER task_queue_status_generation AFTER UPDATE OF status ON tasks
        WHEN OLD.status != NEW.status
      BEGIN
        INSERT INTO task_queue_tasks (project_id, task_id, status_generation)
          VALUES (NEW.project_id, NEW.id, 1)
          ON CONFLICT (project_id, task_id) DO UPDATE SET status_generation = status_generation + 1;
      END;
      CREATE TRIGGER task_queue_retire_occurrences AFTER UPDATE OF status, archived_at_ms ON tasks
        WHEN OLD.status != NEW.status OR (OLD.archived_at_ms IS NULL AND NEW.archived_at_ms IS NOT NULL)
      BEGIN
        UPDATE task_queue_occurrences SET state = 'retired'
          WHERE project_id = NEW.project_id AND task_id = NEW.id AND phase = 'live'
            AND (state = 'pending' OR id IN (SELECT occurrence_id FROM task_queue_attempts
              WHERE project_id = NEW.project_id AND task_id = NEW.id AND state = 'prepared'));
        UPDATE task_queue_attempts SET state = 'refunded'
          WHERE project_id = NEW.project_id AND task_id = NEW.id AND state = 'prepared';
      END;
      CREATE TRIGGER task_queue_status_set_insert AFTER INSERT ON task_status_sets BEGIN
        INSERT INTO task_queue_projects (project_id, rank_revision) VALUES (NEW.project_id, 1)
          ON CONFLICT (project_id) DO UPDATE SET rank_revision = rank_revision + 1;
      END;
      CREATE TRIGGER task_queue_status_set_update AFTER UPDATE ON task_status_sets BEGIN
        INSERT INTO task_queue_projects (project_id, rank_revision) VALUES (NEW.project_id, 1)
          ON CONFLICT (project_id) DO UPDATE SET rank_revision = rank_revision + 1;
      END;
    `);
  },
  (db) => {
    db.exec(`
      CREATE TABLE task_dispatch_publications (
        run_id TEXT NOT NULL PRIMARY KEY REFERENCES task_queue_attempts(run_id),
        project_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        session_id TEXT NOT NULL UNIQUE,
        fresh INTEGER NOT NULL CHECK (fresh IN (0, 1)),
        envelope TEXT NOT NULL
      );
    `);
  },
  (db) => {
    db.exec("ALTER TABLE task_dispatch_publications ADD COLUMN authorization TEXT");
  },
];

const TASK_DISPATCH_PUBLICATIONS_VERSION = 7;
const TASK_DISPATCH_AUTHORIZATION_VERSION = 8;

// Node 22 truncates TEXT results at embedded NULs. Read the complete UTF-8 bytes.
const TASK_COLUMNS = `CAST(project_id AS BLOB) AS projectId, CAST(id AS BLOB) AS id, revision,
  CAST(title AS BLOB) AS title, CAST(description AS BLOB) AS description,
  CAST(status AS BLOB) AS status, CAST(priority AS BLOB) AS priority,
  CAST(source AS BLOB) AS source, CAST(links AS BLOB) AS links,
  CAST(assigned_agent AS BLOB) AS assignedAgent, CAST(assigned_member AS BLOB) AS assignedMember,
  CAST(depends_on AS BLOB) AS dependsOn,
  paused, CAST(created_at AS BLOB) AS createdAt, CAST(updated_at AS BLOB) AS updatedAt,
  archived_at_ms AS archivedAtMs, retention_days AS retentionDays`;
const STATUS_SET_COLUMNS = `revision, CAST(statuses AS BLOB) AS statuses,
  CAST(initial_status AS BLOB) AS initialStatus, CAST(final_statuses AS BLOB) AS finalStatuses,
  CAST(updated_at AS BLOB) AS updatedAt`;
const AGENT_COLUMNS = `CAST(id AS BLOB) AS id, revision, CAST(definition AS BLOB) AS definition,
  CAST(created_at AS BLOB) AS createdAt, CAST(updated_at AS BLOB) AS updatedAt`;
const RUN_COLUMNS = `CAST(project_id AS BLOB) AS projectId, CAST(run_id AS BLOB) AS runId,
  CAST(task_id AS BLOB) AS taskId, CAST(agent_id AS BLOB) AS agentId, agent_revision AS agentRevision,
  CAST(from_status AS BLOB) AS fromStatus, CAST(on_done_to AS BLOB) AS onDoneTo,
  CAST(request_key AS BLOB) AS requestKey, CAST(session_id AS BLOB) AS sessionId,
  CAST(created_at AS BLOB) AS createdAt, CAST(on_done_consumed_at AS BLOB) AS onDoneConsumedAt`;
const AGENT_RUNTIMES: readonly string[] = AGENT_NAMES;
const PATCH_COLUMNS = {
  title: "title",
  description: "description",
  status: "status",
  priority: "priority",
  links: "links",
  assignedAgent: "assigned_agent",
  dependsOn: "depends_on",
  paused: "paused",
  archivedAtMs: "archived_at_ms",
  retentionDays: "retention_days",
} as const satisfies Record<keyof TaskPatch, string>;
const SQLITE_BUSY = 5;
const PRIORITIES: readonly string[] = ["low", "normal", "high", "urgent"];

function text(value: BlobColumn): string {
  return Buffer.from(value).toString("utf8");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function isTaskSource(value: unknown): value is TaskSource {
  if (!isRecord(value)) return false;
  if (value.kind === "manual") return true;
  return (
    value.kind === "linear" && typeof value.externalId === "string" && typeof value.url === "string"
  );
}

function isTaskLink(value: unknown): value is TaskLink {
  if (!isRecord(value)) return false;
  if (value.kind === "ticket" || value.kind === "pr" || value.kind === "url") {
    return typeof value.url === "string";
  }
  return value.kind === "branch" && typeof value.name === "string";
}

function isStatusDef(value: unknown): value is TaskStatusDef {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.name === "string" &&
    typeof value.order === "number" &&
    (value.color === undefined || typeof value.color === "string")
  );
}

function parseJson<T>(
  raw: BlobColumn,
  guard: (value: unknown) => value is T,
  what: string,
  where: string,
): T {
  let value: unknown;
  try {
    value = JSON.parse(text(raw));
  } catch {
    throw new Error(`Task store ${what} is not valid JSON for ${where}`);
  }
  if (!guard(value)) throw new Error(`Task store ${what} has an invalid shape for ${where}`);
  return value;
}

function rowToTask(row: TaskRow): Task {
  const projectId = text(row.projectId);
  const id = text(row.id);
  const where = `${projectId}/${id}`;
  const priority = text(row.priority);
  if (!PRIORITIES.includes(priority)) {
    throw new Error(`Task store priority is invalid for ${where}`);
  }
  return {
    projectId,
    id,
    revision: row.revision,
    title: text(row.title),
    description: text(row.description),
    status: text(row.status),
    priority: priority as TaskPriority,
    source: parseJson(row.source, isTaskSource, "source", where),
    links: parseJson(
      row.links,
      (value): value is TaskLink[] => Array.isArray(value) && value.every(isTaskLink),
      "links",
      where,
    ),
    assignedAgent: row.assignedAgent === null ? null : text(row.assignedAgent),
    ...(row.assignedMember === null ? {} : { assignedMember: text(row.assignedMember) }),
    dependsOn: parseJson(row.dependsOn, isStringArray, "dependsOn", where),
    paused: row.paused !== 0,
    createdAt: text(row.createdAt),
    updatedAt: text(row.updatedAt),
    archivedAtMs: row.archivedAtMs,
    retentionDays: row.retentionDays,
  };
}

function rowToStatusSet(projectId: string, row: StatusSetRow): StoredStatusSet {
  return {
    revision: row.revision,
    statuses: parseJson(
      row.statuses,
      (value): value is TaskStatusDef[] => Array.isArray(value) && value.every(isStatusDef),
      "statuses",
      projectId,
    ),
    initialStatus: text(row.initialStatus),
    finalStatuses: parseJson(row.finalStatuses, isStringArray, "finalStatuses", projectId),
    updatedAt: text(row.updatedAt),
  };
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function isAgentDefinitionInput(value: unknown): value is AgentDefinitionInput {
  return (
    isRecord(value) &&
    typeof value.name === "string" &&
    typeof value.runtime === "string" &&
    AGENT_RUNTIMES.includes(value.runtime) &&
    isOptionalString(value.model) &&
    isOptionalString(value.mode) &&
    typeof value.prompt === "string" &&
    typeof value.readOnly === "boolean" &&
    typeof value.maxCopies === "number" &&
    Array.isArray(value.onDone) &&
    value.onDone.every(
      (rule) => isRecord(rule) && typeof rule.from === "string" && typeof rule.to === "string",
    )
  );
}

function optionalText(value: BlobColumn | null): string | null {
  return value === null ? null : text(value);
}

function rowToAgent(projectId: string, row: AgentRow): StoredAgentDefinition {
  const id = text(row.id);
  const { name, runtime, model, mode, prompt, readOnly, maxCopies, onDone } = parseJson(
    row.definition,
    isAgentDefinitionInput,
    "agent definition",
    `${projectId}/${id}`,
  );
  return {
    id,
    revision: row.revision,
    name,
    runtime,
    ...(model !== undefined ? { model } : {}),
    ...(mode !== undefined ? { mode } : {}),
    prompt,
    readOnly,
    maxCopies,
    onDone: onDone.map((rule) => ({ from: rule.from, to: rule.to })),
    createdAt: text(row.createdAt),
    updatedAt: text(row.updatedAt),
  };
}

function rowToRun(row: RunRow): TaskRun {
  return {
    projectId: text(row.projectId),
    runId: text(row.runId),
    taskId: text(row.taskId),
    agentId: text(row.agentId),
    agentRevision: row.agentRevision,
    fromStatus: text(row.fromStatus),
    onDoneTo: optionalText(row.onDoneTo),
    requestKey: optionalText(row.requestKey),
    sessionId: optionalText(row.sessionId),
    createdAt: text(row.createdAt),
    onDoneConsumedAt: optionalText(row.onDoneConsumedAt),
  };
}

export class TaskStoreBusyError extends Error {
  readonly code = "SQLITE_BUSY";

  constructor(cause: Error) {
    super("Task store is busy", { cause });
    this.name = "TaskStoreBusyError";
  }
}

function withBusyError<T>(operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    // Node exposes the numeric SQLite result. The low byte is the primary code.
    if (
      error instanceof Error &&
      "errcode" in error &&
      typeof error.errcode === "number" &&
      (error.errcode & 0xff) === SQLITE_BUSY
    ) {
      throw new TaskStoreBusyError(error);
    }
    throw error;
  }
}

function userVersion(db: DatabaseSync): number {
  const version = db.prepare("PRAGMA user_version").get()?.user_version;
  if (typeof version !== "number") throw new Error("Task store user_version is unreadable");
  return version;
}

function assertSchemaKnown(version: number): void {
  if (version > MIGRATIONS.length) {
    throw new Error(`Task store schema ${version} is newer than this Spur`);
  }
}

/** Forward-only schema steps. Re-reads user_version after taking the write lock. */
export function migrateTaskDb(db: DatabaseSync): void {
  const first = userVersion(db);
  assertSchemaKnown(first);
  if (first === MIGRATIONS.length) return;
  withBusyError(() => db.exec("BEGIN IMMEDIATE"));
  try {
    const current = userVersion(db);
    assertSchemaKnown(current);
    for (const step of MIGRATIONS.slice(current)) step(db);
    db.exec(`PRAGMA user_version = ${MIGRATIONS.length}`);
    db.exec("COMMIT");
  } catch (error) {
    rollbackQuietly(db);
    throw error;
  }
}

function rollbackQuietly(db: DatabaseSync): void {
  try {
    db.exec("ROLLBACK");
  } catch {
    // The original error is the one to surface.
  }
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    "then" in value &&
    typeof value.then === "function"
  );
}

function buildTransaction(db: DatabaseSync, isDone: () => boolean): TaskTransaction {
  const live = (): void => {
    if (isDone()) throw new Error("Task store transaction is finished");
  };
  return {
    get db() {
      live();
      return db;
    },
    create(projectId, input, now) {
      live();
      const highest = Number(
        db
          .prepare(
            "SELECT COALESCE(MAX(CAST(id AS INTEGER)), 0) AS highest FROM tasks WHERE project_id = ?",
          )
          .get(projectId)?.highest,
      );
      if (highest >= MAX_TASK_ID) {
        throw new Error(`Task id range is exhausted in project "${projectId}"`);
      }
      const next = highest + 1;
      const [row] = db
        .prepare(
          `INSERT INTO tasks (project_id, id, revision, title, description, status, priority, source,
             links, assigned_agent, depends_on, paused, created_at, updated_at)
           VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${TASK_COLUMNS}`,
        )
        .all(
          projectId,
          String(next),
          input.title,
          input.description,
          input.status,
          input.priority,
          JSON.stringify(input.source),
          JSON.stringify(input.links),
          input.assignedAgent,
          JSON.stringify(input.dependsOn),
          input.paused ? 1 : 0,
          now,
          now,
        ) as unknown as TaskRow[];
      if (!row) throw new Error("Task store insert returned no row");
      return rowToTask(row);
    },
    update(projectId, id, expectedRevision, patch, now) {
      live();
      const assignments: string[] = [];
      const values: (string | number | null)[] = [];
      for (const key of Object.keys(PATCH_COLUMNS) as (keyof typeof PATCH_COLUMNS)[]) {
        const value = patch[key];
        if (value === undefined) continue;
        assignments.push(`${PATCH_COLUMNS[key]} = ?`);
        if (typeof value === "boolean") values.push(value ? 1 : 0);
        else if (Array.isArray(value)) values.push(JSON.stringify(value));
        else values.push(value);
      }
      const [row] = db
        .prepare(
          `UPDATE tasks SET ${[...assignments, "updated_at = ?", "revision = revision + 1"].join(", ")}
           WHERE project_id = ? AND id = ? AND revision = ? RETURNING ${TASK_COLUMNS}`,
        )
        .all(...values, now, projectId, id, expectedRevision) as unknown as TaskRow[];
      return row ? { status: "ok", task: rowToTask(row) } : { status: "conflict" };
    },
    get(projectId, id) {
      live();
      const row = db
        .prepare(`SELECT ${TASK_COLUMNS} FROM tasks WHERE project_id = ? AND id = ?`)
        .get(projectId, id) as unknown as TaskRow | undefined;
      return row ? rowToTask(row) : null;
    },
    list(projectId, { limit, beforeId }) {
      live();
      const rows = db
        .prepare(
          `SELECT ${TASK_COLUMNS} FROM tasks WHERE project_id = ?
             AND (? IS NULL OR CAST(id AS INTEGER) < ?)
           ORDER BY CAST(id AS INTEGER) DESC LIMIT ?`,
        )
        .all(projectId, beforeId ?? null, beforeId ?? null, limit) as unknown as TaskRow[];
      return rows.map(rowToTask);
    },
    listAssignedMember(projectId, memberId, { limit, beforeId }) {
      live();
      const rows = db
        .prepare(
          `SELECT ${TASK_COLUMNS} FROM tasks
        WHERE project_id = ? AND assigned_member = ? AND (? IS NULL OR CAST(id AS INTEGER) < ?)
        ORDER BY CAST(id AS INTEGER) DESC LIMIT ?`,
        )
        .all(
          projectId,
          memberId,
          beforeId ?? null,
          beforeId ?? null,
          limit,
        ) as unknown as TaskRow[];
      return rows.map(rowToTask);
    },
    statusCounts(projectId) {
      live();
      const rows = db
        .prepare(
          `SELECT CAST(status AS BLOB) AS status, COUNT(*) AS count FROM tasks
           WHERE project_id = ? GROUP BY status ORDER BY status`,
        )
        .all(projectId) as unknown as { status: BlobColumn; count: number }[];
      return rows.map((row) => ({ status: text(row.status), count: row.count }));
    },
    getStatusSet(projectId) {
      live();
      const row = db
        .prepare(`SELECT ${STATUS_SET_COLUMNS} FROM task_status_sets WHERE project_id = ?`)
        .get(projectId) as unknown as StatusSetRow | undefined;
      return row ? rowToStatusSet(projectId, row) : null;
    },
    putStatusSet(projectId, expectedRevision, set, now) {
      live();
      const statuses = JSON.stringify(set.statuses);
      const finalStatuses = JSON.stringify(set.finalStatuses);
      const [row] = (expectedRevision === 0
        ? db
            .prepare(
              `INSERT INTO task_status_sets
                   (project_id, revision, statuses, initial_status, final_statuses, updated_at)
                 VALUES (?, 1, ?, ?, ?, ?)
                 ON CONFLICT (project_id) DO NOTHING RETURNING ${STATUS_SET_COLUMNS}`,
            )
            .all(projectId, statuses, set.initialStatus, finalStatuses, now)
        : db
            .prepare(
              `UPDATE task_status_sets SET revision = revision + 1, statuses = ?,
                   initial_status = ?, final_statuses = ?, updated_at = ?
                 WHERE project_id = ? AND revision = ? RETURNING ${STATUS_SET_COLUMNS}`,
            )
            .all(
              statuses,
              set.initialStatus,
              finalStatuses,
              now,
              projectId,
              expectedRevision,
            )) as unknown as StatusSetRow[];
      if (!row) return { status: "conflict" };
      db.prepare(
        `UPDATE tasks SET archived_at_ms = NULL, updated_at = ?, revision = revision + 1
         WHERE project_id = ? AND archived_at_ms IS NOT NULL
           AND status NOT IN (SELECT value FROM json_each(?))`,
      ).run(now, projectId, finalStatuses);
      return { status: "ok", set: rowToStatusSet(projectId, row) };
    },
    appendJournal(projectId, taskId, event, now) {
      live();
      const row = db
        .prepare(
          `INSERT INTO task_journal (project_id, task_id, seq, at, kind, session_id, details)
         VALUES (?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM task_journal
                       WHERE project_id = ? AND task_id = ?), ?, ?, ?, ?) RETURNING seq`,
        )
        .get(
          projectId,
          taskId,
          projectId,
          taskId,
          now,
          event.kind,
          event.sessionId,
          JSON.stringify(event.details),
        );
      if (typeof row?.seq !== "number") throw new Error("Task journal insert returned no sequence");
      return { seq: row.seq, at: now, ...event };
    },
    listJournal(projectId, taskId, { after, limit }) {
      live();
      const rows = db
        .prepare(
          `SELECT seq, CAST(at AS BLOB) AS at, CAST(kind AS BLOB) AS kind,
                CAST(session_id AS BLOB) AS sessionId, CAST(details AS BLOB) AS details
           FROM task_journal WHERE project_id = ? AND task_id = ? AND seq > ?
          ORDER BY seq LIMIT ?`,
        )
        .all(projectId, taskId, after, limit) as unknown as JournalRow[];
      return rows.map((row) => {
        const kind = text(row.kind);
        if (
          kind !== "note" &&
          kind !== "status_changed" &&
          kind !== "session_joined" &&
          kind !== "session_left"
        ) {
          throw new Error(`Invalid task journal kind at sequence ${row.seq}`);
        }
        return {
          seq: row.seq,
          at: text(row.at),
          kind,
          sessionId: row.sessionId === null ? null : text(row.sessionId),
          details: parseJson(
            row.details,
            isRecord,
            "task journal details",
            `${projectId}/${taskId}#${row.seq}`,
          ),
        };
      });
    },
    listAgents(projectId) {
      live();
      const rows = db
        .prepare(`SELECT ${AGENT_COLUMNS} FROM task_agents WHERE project_id = ? ORDER BY id`)
        .all(projectId) as unknown as AgentRow[];
      return rows.map((row) => rowToAgent(projectId, row));
    },
    getAgent(projectId, id) {
      live();
      const row = db
        .prepare(`SELECT ${AGENT_COLUMNS} FROM task_agents WHERE project_id = ? AND id = ?`)
        .get(projectId, id) as unknown as AgentRow | undefined;
      return row ? rowToAgent(projectId, row) : null;
    },
    putAgent(projectId, id, expectedRevision, input, now) {
      live();
      const definition = JSON.stringify({
        name: input.name,
        runtime: input.runtime,
        model: input.model,
        mode: input.mode,
        prompt: input.prompt,
        readOnly: input.readOnly,
        maxCopies: input.maxCopies,
        onDone: input.onDone,
      });
      const [row] = (expectedRevision === 0
        ? db
            .prepare(
              `INSERT INTO task_agents (project_id, id, revision, definition, created_at, updated_at)
                 VALUES (?, ?, 1, ?, ?, ?)
                 ON CONFLICT (project_id, id) DO NOTHING RETURNING ${AGENT_COLUMNS}`,
            )
            .all(projectId, id, definition, now, now)
        : db
            .prepare(
              `UPDATE task_agents SET revision = revision + 1, definition = ?, updated_at = ?
                 WHERE project_id = ? AND id = ? AND revision = ? RETURNING ${AGENT_COLUMNS}`,
            )
            .all(definition, now, projectId, id, expectedRevision)) as unknown as AgentRow[];
      return row ? { status: "ok", agent: rowToAgent(projectId, row) } : { status: "conflict" };
    },
    deleteAgent(projectId, id, expectedRevision) {
      live();
      return (
        db
          .prepare("DELETE FROM task_agents WHERE project_id = ? AND id = ? AND revision = ?")
          .run(projectId, id, expectedRevision).changes === 1
      );
    },
    insertRun(run) {
      live();
      db.prepare(
        `INSERT INTO task_runs (project_id, run_id, task_id, agent_id, agent_revision, from_status,
           on_done_to, request_key, session_id, created_at, on_done_consumed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        run.projectId,
        run.runId,
        run.taskId,
        run.agentId,
        run.agentRevision,
        run.fromStatus,
        run.onDoneTo,
        run.requestKey,
        run.sessionId,
        run.createdAt,
        run.onDoneConsumedAt,
      );
    },
    getRun(projectId, runId) {
      live();
      const row = db
        .prepare(`SELECT ${RUN_COLUMNS} FROM task_runs WHERE project_id = ? AND run_id = ?`)
        .get(projectId, runId) as unknown as RunRow | undefined;
      return row ? rowToRun(row) : null;
    },
    getRunByRequestKey(projectId, requestKey) {
      live();
      const row = db
        .prepare(`SELECT ${RUN_COLUMNS} FROM task_runs WHERE project_id = ? AND request_key = ?`)
        .get(projectId, requestKey) as unknown as RunRow | undefined;
      return row ? rowToRun(row) : null;
    },
    getRunBySession(projectId, sessionId) {
      live();
      const row = db
        .prepare(
          `SELECT ${RUN_COLUMNS} FROM task_runs WHERE project_id = ? AND session_id = ?
           ORDER BY created_at, run_id LIMIT 1`,
        )
        .get(projectId, sessionId) as unknown as RunRow | undefined;
      return row ? rowToRun(row) : null;
    },
    runSessionIds(projectId, agentId) {
      live();
      const rows = db
        .prepare(
          `SELECT CAST(session_id AS BLOB) AS sessionId FROM task_runs
           WHERE project_id = ? AND agent_id = ? AND session_id IS NOT NULL`,
        )
        .all(projectId, agentId) as unknown as { sessionId: BlobColumn }[];
      return rows.map((row) => text(row.sessionId));
    },
    setRunSession(projectId, runId, sessionId) {
      live();
      return (
        db
          .prepare(
            "UPDATE task_runs SET session_id = ? WHERE project_id = ? AND run_id = ? AND session_id IS NULL",
          )
          .run(sessionId, projectId, runId).changes === 1
      );
    },
    refreshRun(projectId, runId, { agentRevision, fromStatus, onDoneTo }) {
      live();
      return (
        db
          .prepare(
            `UPDATE task_runs SET agent_revision = ?, from_status = ?, on_done_to = ?
             WHERE project_id = ? AND run_id = ? AND session_id IS NULL`,
          )
          .run(agentRevision, fromStatus, onDoneTo, projectId, runId).changes === 1
      );
    },
    consumeRunOnDone(projectId, runId, now) {
      live();
      return (
        db
          .prepare(
            `UPDATE task_runs SET on_done_consumed_at = ?
             WHERE project_id = ? AND run_id = ? AND on_done_consumed_at IS NULL`,
          )
          .run(now, projectId, runId).changes === 1
      );
    },
  };
}

/**
 * Project a committed session edge and its private receipt in the same transaction.
 * appended is false when the receipt already existed: a replayed edge.
 */
export function appendSessionJournalEdge(
  tx: TaskTransaction,
  edge: {
    uuid: string;
    project: string;
    taskId: string;
    event: TaskSessionJournalEvent;
    at: string;
  },
): { seq: number; appended: boolean } {
  tx.db.exec(`
    CREATE TABLE IF NOT EXISTS task_session_journal_receipts (
      uuid TEXT PRIMARY KEY NOT NULL,
      project_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      seq INTEGER NOT NULL CHECK (seq > 0)
    )
  `);
  const existing = tx.db
    .prepare(
      `SELECT seq, project_id AS project, task_id AS taskId
         FROM task_session_journal_receipts WHERE uuid = ?`,
    )
    .get(edge.uuid);
  if (existing) {
    if (
      typeof existing.seq !== "number" ||
      !Number.isSafeInteger(existing.seq) ||
      existing.seq <= 0 ||
      existing.project !== edge.project ||
      existing.taskId !== edge.taskId
    ) {
      throw new Error("Invalid task session journal receipt");
    }
    return { seq: existing.seq, appended: false };
  }
  const { seq } = tx.appendJournal(edge.project, edge.taskId, edge.event, edge.at);
  tx.db
    .prepare(
      `INSERT INTO task_session_journal_receipts (uuid, project_id, task_id, seq) VALUES (?, ?, ?, ?)`,
    )
    .run(edge.uuid, edge.project, edge.taskId, seq);
  return { seq, appended: true };
}

/** Stores tasks under an existing data directory. The caller supplies the authorized project. */
export class TaskStore {
  private readonly db: DatabaseSync;
  private active = false;

  constructor(dataDir: string) {
    this.db = withBusyError(() => {
      const db = new DatabaseSync(join(dataDir, "tasks.sqlite"));
      try {
        db.exec("PRAGMA busy_timeout = 0");
        if (db.prepare("PRAGMA journal_mode = WAL").get()?.journal_mode !== "wal") {
          throw new Error("Task store requires WAL journal mode");
        }
        db.exec("PRAGMA synchronous = FULL");
        db.exec(SCHEMA);
        migrateTaskDb(db);
        return db;
      } catch (error) {
        db.close();
        throw error;
      }
    });
  }

  static exists(dataDir: string): boolean {
    return existsSync(join(dataDir, "tasks.sqlite"));
  }

  /** Read committed outbox rows without initializing the store or taking its writer lock. */
  static readDispatchPublications(
    dataDir: string,
    select: (db: DatabaseSync, privateAuthorization: boolean) => TaskDispatchPublication[],
  ): TaskDispatchPublication[] {
    if (!TaskStore.exists(dataDir)) return [];
    return withBusyError(() => {
      const db = new DatabaseSync(join(dataDir, "tasks.sqlite"), { readOnly: true });
      try {
        const version = userVersion(db);
        assertSchemaKnown(version);
        return version < TASK_DISPATCH_PUBLICATIONS_VERSION
          ? []
          : select(db, version >= TASK_DISPATCH_AUTHORIZATION_VERSION);
      } finally {
        db.close();
      }
    });
  }

  /**
   * Task worktree homes (`worktree:<sessionId>` bindings) with their task's status and status
   * set. Read-only: no schema creation, no migration, no write lock. No file or a store older than
   * task_bindings gives [].
   */
  static readWorktreeHomeRows(dataDir: string): WorktreeHomeRow[] {
    if (!TaskStore.exists(dataDir)) return [];
    const db = new DatabaseSync(join(dataDir, "tasks.sqlite"), { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout = 0");
      const version = userVersion(db);
      if (version < 2) return [];
      const pendingPublication =
        version >= TASK_DISPATCH_PUBLICATIONS_VERSION
          ? `EXISTS (SELECT 1 FROM task_dispatch_publications p
               WHERE p.project_id = b.project_id AND p.task_id = b.task_id
                 AND p.fresh = 1 AND b.binding_key = '${WORKTREE_KEY_PREFIX}' || p.session_id)`
          : "0";
      const rows = withBusyError(
        () =>
          db
            .prepare(
              `SELECT CAST(b.project_id AS BLOB) AS projectId, CAST(b.task_id AS BLOB) AS taskId,
                 CAST(b.binding_key AS BLOB) AS key, CAST(t.status AS BLOB) AS status,
                 ${pendingPublication} AS pendingPublication
               FROM task_bindings b
               JOIN tasks t ON t.project_id = b.project_id AND t.id = b.task_id
               WHERE b.binding_key >= ? AND b.binding_key < ?`,
            )
            .all(WORKTREE_KEY_PREFIX, WORKTREE_KEY_END) as unknown as {
            projectId: BlobColumn;
            taskId: BlobColumn;
            key: BlobColumn;
            status: BlobColumn;
            pendingPublication: number;
          }[],
      );
      const statusSets = new Map<string, StoredStatusSet | null>();
      return rows.map((row) => {
        const projectId = text(row.projectId);
        if (!statusSets.has(projectId)) {
          const setRow = db
            .prepare(`SELECT ${STATUS_SET_COLUMNS} FROM task_status_sets WHERE project_id = ?`)
            .get(projectId) as unknown as StatusSetRow | undefined;
          statusSets.set(projectId, setRow ? rowToStatusSet(projectId, setRow) : null);
        }
        return {
          projectId,
          taskId: text(row.taskId),
          homeId: text(row.key).slice(WORKTREE_KEY_PREFIX.length),
          status: text(row.status),
          statusSet: statusSets.get(projectId) ?? null,
          ...(row.pendingPublication === 1 ? { pendingPublication: true as const } : {}),
        };
      });
    } finally {
      db.close();
    }
  }

  /**
   * Runs fn in one BEGIN IMMEDIATE transaction; any throw rolls back every write in it.
   * fn must be synchronous: the transaction ends when it returns.
   */
  transaction<T>(fn: (tx: TaskTransaction) => T): T {
    if (this.active) throw new Error("Task store transaction already active");
    withBusyError(() => this.db.exec("BEGIN IMMEDIATE"));
    this.active = true;
    let done = false;
    try {
      const result = fn(buildTransaction(this.db, () => done));
      if (isThenable(result)) {
        // Later rejection of the abandoned callback (use after finish) must not crash the daemon.
        result.then(undefined, () => {});
        throw new Error("Task store transaction callback must be synchronous");
      }
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      rollbackQuietly(this.db);
      throw error;
    } finally {
      done = true;
      this.active = false;
    }
  }

  close(): void {
    this.db.close();
  }
}
