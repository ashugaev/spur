import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { PROJECT_ID_PATTERN } from "./config.js";
import { logSpurEvent } from "./event-log.js";
import {
  MAX_TASK_KNOWLEDGE_BYTES,
  readKnowledge,
  writeKnowledge,
  type TaskKnowledge,
} from "./task-data.js";
import { TASK_ID_PATTERN } from "./task-id.js";
import type { TaskActor, TaskAuthority } from "./task-authority.js";
import {
  protectTaskProject,
  putQueueAssignee,
  queueStatusReferences,
  recordQueueEdge,
  setQueueEnrollment,
  taskAssignee,
  verifyQueueStatus,
} from "./task-queue-store.js";
import type * as TaskStoreModule from "./task-store.js";
import type {
  StoredStatusSet,
  Task,
  TaskAssignee,
  TaskInput,
  TaskJournalEntry,
  TaskLink,
  TaskPriority,
  TaskSource,
  TaskStatusDef,
  TaskStatusSetInput,
  TaskTransaction,
} from "./task-store.js";

export type TaskErrorPayload =
  | { code: "project_not_found"; project: string; error: string }
  | { code: "missing_project"; error: string }
  | { code: "task_not_found"; project: string; taskId: string; error: string }
  | {
      code: "knowledge_not_found";
      project: string;
      taskId: string;
      revision: number;
      error: string;
    }
  | { code: "invalid_task" | "no_changes_requested"; error: string }
  | { code: "task_not_final" | "task_not_archived" | "cleanup_preview_changed"; error: string }
  | { code: "invalid_status"; status: string; allowed: string[]; error: string }
  | { code: "invalid_statuses"; reason: string; error: string }
  | { code: "statuses_in_use"; inUse: { status: string; count: number }[]; error: string }
  | { code: "unknown_dependency"; missing: string[]; error: string }
  | { code: "dependency_cycle"; cycle: string[]; error: string }
  | { code: "revision_conflict"; revision: number; error: string }
  | { code: "task_store_busy"; error: string }
  | { code: "task_forbidden" | "queue_conflict"; error: string }
  | { code: "task_writer_busy"; project: string; taskId: string; holder: string; error: string }
  | { code: "task_worktree_conflict"; project: string; taskId: string; error: string }
  | { code: "agent_not_found"; project: string; agentId: string; error: string }
  | { code: "invalid_agent"; reason: string; error: string }
  | {
      code: "statuses_referenced";
      references: { agent: string; status: string }[];
      error: string;
    }
  | {
      code: "copy_limit_reached";
      agent: string;
      limit: number;
      sessions: string[];
      error: string;
    }
  | { code: "run_key_conflict"; runId: string; error: string }
  | {
      code:
        | "linear_not_configured"
        | "jira_backlog_not_configured"
        | "jira_unavailable"
        | "issue_not_in_backlog"
        | "binding_conflict";
      error: string;
    }
  | { code: "linear_unavailable"; reason: string; error: string };

const TASK_ERROR_STATUS: Partial<Record<TaskErrorPayload["code"], 403 | 404 | 409 | 503>> = {
  project_not_found: 404,
  task_not_found: 404,
  knowledge_not_found: 404,
  agent_not_found: 404,
  revision_conflict: 409,
  task_not_final: 409,
  task_not_archived: 409,
  cleanup_preview_changed: 409,
  copy_limit_reached: 409,
  run_key_conflict: 409,
  task_writer_busy: 409,
  task_worktree_conflict: 409,
  task_store_busy: 503,
  task_forbidden: 403,
  queue_conflict: 409,
  linear_not_configured: 404,
  jira_backlog_not_configured: 404,
  jira_unavailable: 503,
  issue_not_in_backlog: 404,
  binding_conflict: 409,
  linear_unavailable: 503,
};

export class TaskError extends Error {
  readonly statusCode: 400 | 403 | 404 | 409 | 503;
  readonly payload: TaskErrorPayload;

  constructor(payload: TaskErrorPayload) {
    super(payload.error);
    this.name = "TaskError";
    this.payload = payload;
    this.statusCode = TASK_ERROR_STATUS[payload.code] ?? 400;
  }
}

export interface TaskView {
  project: string;
  id: string;
  revision: number;
  title: string;
  description: string;
  status: string;
  final: boolean;
  priority: TaskPriority;
  source: TaskSource;
  links: TaskLink[];
  assignedAgent: string | null;
  assignee: TaskAssignee | null;
  dependsOn: string[];
  paused: boolean;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
  retentionDays: number | null;
}

export interface StatusSetView {
  project: string;
  custom: boolean;
  revision: number;
  statuses: TaskStatusDef[];
  initialStatus: string;
  finalStatuses: string[];
}

export const DEFAULT_TASK_STATUSES: TaskStatusSetInput = {
  statuses: [
    { id: "backlog", name: "Backlog", order: 1 },
    { id: "todo", name: "To do", order: 2 },
    { id: "in_progress", name: "In progress", order: 3 },
    { id: "review", name: "Review", order: 4 },
    { id: "done", name: "Done", order: 5 },
  ],
  initialStatus: "backlog",
  finalStatuses: ["done"],
};

export const TASK_TITLE_MAX = 200;
export const TASK_DESCRIPTION_MAX = 20_000;
const TASK_LIST_DEFAULT_LIMIT = 50;
const TASK_LIST_MAX_LIMIT = 100;
const MAX_STATUSES = 50;
const MAX_LINKS = 20;
const MAX_DEPENDENCIES = 50;
const COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;

// Checked at parse time, not module load: CLI tests mock ./config.js without this export.
export const idSchema = z
  .string()
  .max(64)
  .refine((value) => PROJECT_ID_PATTERN.test(value), "must match ^[a-zA-Z0-9_-]+$");
const taskIdSchema = z.string().regex(TASK_ID_PATTERN);
const absoluteHttpUrl = z
  .string()
  .max(2048)
  .refine((value) => {
    try {
      const { protocol } = new URL(value);
      return protocol === "http:" || protocol === "https:";
    } catch {
      return false;
    }
  }, "must be an absolute http(s) URL");
const linkSchema = z.union([
  z.object({ kind: z.enum(["ticket", "pr", "url"]), url: absoluteHttpUrl }).strict(),
  z.object({ kind: z.literal("branch"), name: z.string().min(1).max(255).regex(/^\S+$/) }).strict(),
]);
const fieldShape = {
  title: z.string().trim().min(1).max(TASK_TITLE_MAX),
  description: z.string().max(TASK_DESCRIPTION_MAX),
  priority: z.enum(["low", "normal", "high", "urgent"]),
  links: z.array(linkSchema).max(MAX_LINKS),
  assignedAgent: idSchema.nullable(),
  dependsOn: z
    .array(taskIdSchema)
    .max(MAX_DEPENDENCIES)
    .refine((ids) => new Set(ids).size === ids.length, "must be unique"),
  paused: z.boolean(),
};
export const revisionSchema = z.number().int().safe();
const optionalFields = {
  title: fieldShape.title.optional(),
  description: fieldShape.description.optional(),
  priority: fieldShape.priority.optional(),
  links: fieldShape.links.optional(),
  assignedAgent: fieldShape.assignedAgent.optional(),
  dependsOn: fieldShape.dependsOn.optional(),
  paused: fieldShape.paused.optional(),
};
const createSchema = z
  .object({ project: z.string().min(1), ...optionalFields, title: fieldShape.title })
  .strict();
const updateSchema = z
  .object({ expectedRevision: revisionSchema.min(1), ...optionalFields })
  .strict();
const statusChangeSchema = z
  .object({ expectedRevision: revisionSchema.min(1), status: z.string().min(1) })
  .strict();
const retentionSchema = z
  .object({
    expectedRevision: revisionSchema.min(1),
    archived: z.boolean().optional(),
    retentionDays: revisionSchema.min(1).nullable().optional(),
  })
  .strict()
  .refine(
    (body) => body.archived !== undefined || body.retentionDays !== undefined,
    "Supply archived or retentionDays",
  );
const authorSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]+$/)
  .optional();
const noteSchema = z
  .object({
    text: z
      .string()
      .min(1)
      .max(4000)
      .refine((text) => text.trim().length > 0),
    sessionId: authorSchema,
  })
  .strict();
const knowledgeWriteSchema = z
  .object({
    expectedRevision: revisionSchema.min(0),
    content: z
      .string()
      .refine(
        (content) => Buffer.byteLength(content, "utf8") <= MAX_TASK_KNOWLEDGE_BYTES,
        `Knowledge must be at most ${MAX_TASK_KNOWLEDGE_BYTES} UTF-8 bytes`,
      ),
    sessionId: authorSchema,
  })
  .strict();
const statusSetSchema = z
  .object({
    expectedRevision: revisionSchema.min(0),
    statuses: z.array(
      z
        .object({
          id: z.string(),
          name: z.string(),
          color: z.string().optional(),
          order: z.number().int().safe(),
        })
        .strict(),
    ),
    initialStatus: z.string(),
    finalStatuses: z.array(z.string()),
  })
  .strict();

type Editable = Partial<Omit<TaskInput, "source" | "status">>;

function definedFields(body: {
  title?: string | undefined;
  description?: string | undefined;
  priority?: TaskPriority | undefined;
  links?: TaskLink[] | undefined;
  assignedAgent?: string | null | undefined;
  dependsOn?: string[] | undefined;
  paused?: boolean | undefined;
}): Editable {
  const patch: Editable = {};
  if (body.title !== undefined) patch.title = body.title;
  if (body.description !== undefined) patch.description = body.description;
  if (body.priority !== undefined) patch.priority = body.priority;
  if (body.links !== undefined) patch.links = body.links;
  if (body.assignedAgent !== undefined) patch.assignedAgent = body.assignedAgent;
  if (body.dependsOn !== undefined) patch.dependsOn = body.dependsOn;
  if (body.paused !== undefined) patch.paused = body.paused;
  return patch;
}

export function parseBody<T>(
  schema: z.ZodType<T>,
  body: unknown,
  code: "invalid_task" | "invalid_statuses" | "invalid_agent",
): T {
  const parsed = schema.safeParse(body);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  const reason = issue ? `${issue.path.join(".") || "body"}: ${issue.message}` : "invalid body";
  if (code === "invalid_agent") return invalidAgent(reason);
  throw code === "invalid_statuses"
    ? new TaskError({ code, reason, error: `Invalid statuses: ${reason}` })
    : new TaskError({ code, error: `Invalid task request: ${reason}` });
}

export function invalidAgent(reason: string): never {
  throw new TaskError({ code: "invalid_agent", reason, error: `Invalid agent: ${reason}` });
}

function invalidStatuses(reason: string): TaskError {
  return new TaskError({ code: "invalid_statuses", reason, error: `Invalid statuses: ${reason}` });
}

/** Semantic validation of a replacement status set; returns it sorted by order. */
function validateStatusSet(input: TaskStatusSetInput): TaskStatusSetInput {
  const { statuses, initialStatus, finalStatuses } = input;
  if (statuses.length < 1 || statuses.length > MAX_STATUSES) {
    throw invalidStatuses(`statuses must have 1..${MAX_STATUSES} entries`);
  }
  const ids = new Set<string>();
  const orders = new Set<number>();
  for (const status of statuses) {
    if (!PROJECT_ID_PATTERN.test(status.id) || status.id.length > 64) {
      throw invalidStatuses(`status id "${status.id}" must match ^[a-zA-Z0-9_-]{1,64}$`);
    }
    if (ids.has(status.id)) throw invalidStatuses(`duplicate status id "${status.id}"`);
    ids.add(status.id);
    if (!status.name.trim() || status.name.length > 64) {
      throw invalidStatuses(`status "${status.id}" name must be 1..64 non-blank characters`);
    }
    if (status.color !== undefined && !COLOR_PATTERN.test(status.color)) {
      throw invalidStatuses(`status "${status.id}" color must match #rrggbb`);
    }
    if (orders.has(status.order)) throw invalidStatuses(`duplicate order ${status.order}`);
    orders.add(status.order);
  }
  if (!ids.has(initialStatus)) {
    throw invalidStatuses(`initialStatus "${initialStatus}" is not in statuses`);
  }
  if (finalStatuses.length < 1) throw invalidStatuses("finalStatuses must have 1+ entries");
  if (new Set(finalStatuses).size !== finalStatuses.length) {
    throw invalidStatuses("finalStatuses must be unique");
  }
  for (const id of finalStatuses) {
    if (!ids.has(id)) throw invalidStatuses(`final status "${id}" is not in statuses`);
  }
  if (finalStatuses.includes(initialStatus)) {
    throw invalidStatuses("initialStatus must not be a final status");
  }
  return {
    statuses: [...statuses].sort((a, b) => a.order - b.order),
    initialStatus,
    finalStatuses,
  };
}

function setView(project: string, stored: StoredStatusSet | null): StatusSetView {
  const set = stored ?? DEFAULT_TASK_STATUSES;
  return {
    project,
    custom: stored !== null,
    revision: stored?.revision ?? 0,
    statuses: [...set.statuses].sort((a, b) => a.order - b.order),
    initialStatus: set.initialStatus,
    finalStatuses: set.finalStatuses,
  };
}

export function taskView(task: Task, set: TaskStatusSetInput): TaskView {
  return {
    project: task.projectId,
    id: task.id,
    revision: task.revision,
    title: task.title,
    description: task.description,
    status: task.status,
    final: set.finalStatuses.includes(task.status),
    priority: task.priority,
    source: task.source,
    links: task.links,
    assignedAgent: task.assignedAgent,
    assignee: taskAssignee(task),
    dependsOn: task.dependsOn,
    paused: task.paused,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    archivedAt: task.archivedAtMs === null ? null : new Date(task.archivedAtMs).toISOString(),
    retentionDays: task.retentionDays,
  };
}

function encodeCursor(id: string): string {
  return Buffer.from(id, "utf8").toString("base64url");
}

function decodeCursor(cursor: string): number {
  const id = /^[\w-]{1,32}$/.test(cursor) ? Buffer.from(cursor, "base64url").toString("utf8") : "";
  if (!TASK_ID_PATTERN.test(id) || encodeCursor(id) !== cursor) {
    throw new TaskError({ code: "invalid_task", error: "Invalid task list cursor" });
  }
  return Number(id);
}

function parseLimit(raw: string | null): number {
  if (raw === null) return TASK_LIST_DEFAULT_LIMIT;
  const limit = Number(raw);
  if (!/^\d+$/.test(raw) || limit < 1 || limit > TASK_LIST_MAX_LIMIT) {
    throw new TaskError({
      code: "invalid_task",
      error: `limit must be 1-${TASK_LIST_MAX_LIMIT}`,
    });
  }
  return limit;
}

/** Decodes one URL path segment; a malformed escape stays raw and names no existing resource. */
export function decodeTaskSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function integerQuery(
  params: URLSearchParams,
  key: string,
  min: number,
  max = Number.MAX_SAFE_INTEGER,
): number | undefined {
  const [raw, ...rest] = params.getAll(key);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (
    rest.length ||
    !/^(0|[1-9][0-9]*)$/.test(raw) ||
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  ) {
    throw new TaskError({
      code: "invalid_task",
      error: `${key} must be an integer from ${min} to ${max}`,
    });
  }
  return value;
}

export interface TaskServiceDeps {
  hasProject: (project: string) => boolean;
  getDataDir: () => string;
}

type TaskEvent = { event: string; details: Record<string, unknown> };
interface Outcome<T> {
  result: T;
  event?: TaskEvent;
}

export function effectiveStatusSet(tx: TaskTransaction, project: string): TaskStatusSetInput {
  return tx.getStatusSet(project) ?? DEFAULT_TASK_STATUSES;
}

export function taskStatusPatch(status: string, set: TaskStatusSetInput) {
  return set.finalStatuses.includes(status) ? { status } : { status, archivedAtMs: null };
}

export function assertTaskProject(
  deps: Pick<TaskServiceDeps, "hasProject">,
  project: string,
): void {
  if (!deps.hasProject(project)) {
    throw new TaskError({
      code: "project_not_found",
      project,
      error: `Project "${project}" is not configured`,
    });
  }
}

export function taskNotFoundError(project: string, taskId: string): TaskError {
  return new TaskError({
    code: "task_not_found",
    project,
    taskId,
    error: `Task ${taskId} not found in project "${project}"`,
  });
}

export function logTaskCreated(
  dataDir: string,
  project: string,
  task: { id: string; status: string },
): void {
  logSpurEvent(dataDir, {
    event: "task.created",
    level: "info",
    projectId: project,
    details: { taskId: task.id, revision: 1, status: task.status },
  });
}

/** Creates a task in the project's initial status and enrolls trusted creation in dispatch. */
export function createTaskInTransaction(
  tx: TaskTransaction,
  project: string,
  input: Omit<TaskInput, "status">,
  origin: "ordinary" | "operator" | "configured-intake",
  now: string,
): { task: Task; view: TaskView } {
  const set = effectiveStatusSet(tx, project);
  const task = tx.create(project, { ...input, status: set.initialStatus }, now);
  if (origin === "operator") protectTaskProject(tx, project);
  if (origin !== "ordinary") setQueueEnrollment(tx, task, true);
  recordQueueEdge(tx, task, "create", now, origin === "ordinary" ? null : randomUUID());
  return { task, view: taskView(task, set) };
}

/** Opens the store, runs fn in one transaction, closes. Busy maps to TaskError task_store_busy. */
export function runTaskTransaction<T>(
  storeModule: Pick<typeof TaskStoreModule, "TaskStore" | "TaskStoreBusyError">,
  dataDir: string,
  fn: (tx: TaskTransaction) => T,
): T {
  try {
    const store = new storeModule.TaskStore(dataDir);
    try {
      return store.transaction(fn);
    } finally {
      store.close();
    }
  } catch (error) {
    if (error instanceof storeModule.TaskStoreBusyError) {
      throw new TaskError({
        code: "task_store_busy",
        error: "Task store is locked; retry",
      });
    }
    throw error;
  }
}

/**
 * One store transaction; the store module loads on first use. Without `create`, an absent
 * store file returns `empty` and is never created.
 */
export async function transactTasks<T>(
  dataDir: string,
  create: boolean,
  empty: T | undefined,
  fn: (tx: TaskTransaction) => T,
): Promise<T> {
  const storeModule = await import("./task-store.js");
  if (!create && !storeModule.TaskStore.exists(dataDir)) return empty as T;
  return runTaskTransaction(storeModule, dataDir, fn);
}

/** Owns task semantics. Persistence stays in task-store.ts; routes stay in server.ts. */
export class TaskService {
  private readonly deps: TaskServiceDeps;

  constructor(
    deps: TaskServiceDeps,
    private readonly authority?: TaskAuthority,
  ) {
    this.deps = deps;
  }

  async list(params: URLSearchParams): Promise<{ tasks: TaskView[]; nextCursor?: string }> {
    const project = params.get("project");
    if (!project) {
      throw new TaskError({
        code: "missing_project",
        error: "project query parameter is required",
      });
    }
    this.assertProject(project);
    const limit = parseLimit(params.get("limit"));
    const cursor = params.get("cursor");
    const beforeId = cursor === null ? undefined : decodeCursor(cursor);
    return this.read<{ tasks: TaskView[]; nextCursor?: string }>({ tasks: [] }, (tx) => {
      const rows = tx.list(project, {
        limit: limit + 1,
        ...(beforeId !== undefined ? { beforeId } : {}),
      });
      const page = rows.slice(0, limit);
      const set = effectiveStatusSet(tx, project);
      const last = page.at(-1);
      return {
        tasks: page.map((task) => taskView(task, set)),
        ...(rows.length > limit && last ? { nextCursor: encodeCursor(last.id) } : {}),
      };
    });
  }

  async get(project: string, taskId: string): Promise<{ task: TaskView }> {
    this.assertProject(project);
    const found = await this.read<{ task: TaskView } | null>(null, (tx) => {
      const task = tx.get(project, taskId);
      return task ? { task: taskView(task, effectiveStatusSet(tx, project)) } : null;
    });
    if (!found) throw taskNotFoundError(project, taskId);
    return found;
  }

  async create(body: unknown, authorization?: string): Promise<{ task: TaskView }> {
    const request = parseBody(createSchema, body, "invalid_task");
    const project = request.project;
    this.assertProject(project);
    const fields = definedFields(request);
    const now = new Date().toISOString();
    const result = await this.write((tx): { task: TaskView } => {
      const actor = this.authority?.resolve(tx, project, undefined, authorization);
      if (
        fields.assignedAgent !== undefined &&
        this.authority?.protected(tx, project) &&
        actor?.kind !== "operator"
      )
        this.forbidden();
      const dependsOn = fields.dependsOn ?? [];
      this.assertDependenciesExist(tx, project, dependsOn);
      const { view } = createTaskInTransaction(
        tx,
        project,
        {
          title: request.title,
          description: fields.description ?? "",
          priority: fields.priority ?? "normal",
          source: { kind: "manual" },
          links: fields.links ?? [],
          assignedAgent: fields.assignedAgent ?? null,
          dependsOn,
          paused: fields.paused ?? false,
        },
        actor?.kind === "operator" ? "operator" : "ordinary",
        now,
      );
      return { task: view };
    });
    logTaskCreated(this.deps.getDataDir(), project, result.task);
    return result;
  }

  async update(
    project: string,
    taskId: string,
    body: unknown,
    authorization?: string,
  ): Promise<{ task: TaskView }> {
    this.assertProject(project);
    const request = parseBody(updateSchema, body, "invalid_task");
    const fields = definedFields(request);
    if (Object.keys(fields).length === 0) {
      throw new TaskError({
        code: "no_changes_requested",
        error: "Supply at least one editable field",
      });
    }
    const now = new Date().toISOString();
    const outcome = await this.write((tx): Outcome<{ task: TaskView }> => {
      const set = effectiveStatusSet(tx, project);
      const current = this.requireTask(tx, project, taskId);
      this.writeActor(
        tx,
        project,
        taskId,
        authorization,
        Object.keys(fields).length === 1 && fields.assignedAgent !== undefined,
      );
      this.assertRevision(current, request.expectedRevision);
      if (fields.dependsOn) this.assertDependencies(tx, project, taskId, fields.dependsOn);
      const changed = (Object.keys(fields) as (keyof Editable)[])
        .filter(
          (key) =>
            (key === "assignedAgent" && current.assignedMember !== undefined) ||
            JSON.stringify(current[key]) !== JSON.stringify(fields[key]),
        )
        .sort();
      if (changed.length === 0) return { result: { task: taskView(current, set) } };
      const { assignedAgent } = fields;
      if (assignedAgent !== undefined && current.assignedMember !== undefined) {
        tx.db
          .prepare("UPDATE tasks SET assigned_member = NULL WHERE project_id = ? AND id = ?")
          .run(project, taskId);
      }
      const written = tx.update(project, taskId, current.revision, fields, now);
      if (written.status === "conflict") throw this.conflict(tx, project, taskId);
      return {
        result: { task: taskView(written.task, set) },
        event: {
          event: "task.updated",
          details: { taskId, revision: written.task.revision, fields: changed },
        },
      };
    });
    return this.finish(project, outcome);
  }

  async changeStatus(
    project: string,
    taskId: string,
    body: unknown,
    authorization?: string,
  ): Promise<{ task: TaskView }> {
    this.assertProject(project);
    const request = parseBody(statusChangeSchema, body, "invalid_task");
    const now = new Date().toISOString();
    const outcome = await this.write((tx): Outcome<{ task: TaskView }> => {
      const set = effectiveStatusSet(tx, project);
      const current = this.requireTask(tx, project, taskId);
      const actor = this.writeActor(tx, project, taskId, authorization, true);
      const allowed = set.statuses.map((status) => status.id);
      if (!allowed.includes(request.status)) {
        throw new TaskError({
          code: "invalid_status",
          status: request.status,
          allowed,
          error: `Unknown status "${request.status}"; allowed: ${allowed.join(", ")}`,
        });
      }
      this.assertRevision(current, request.expectedRevision);
      if (current.status === request.status) return { result: { task: taskView(current, set) } };
      const written = tx.update(
        project,
        taskId,
        current.revision,
        taskStatusPatch(request.status, set),
        now,
      );
      if (written.status === "conflict") throw this.conflict(tx, project, taskId);
      const details = {
        revision: written.task.revision,
        from: current.status,
        to: request.status,
        final: set.finalStatuses.includes(request.status),
      };
      tx.appendJournal(project, taskId, { kind: "status_changed", sessionId: null, details }, now);
      if (actor?.kind === "operator" || actor?.kind === "worker")
        verifyQueueStatus(tx, written.task);
      recordQueueEdge(
        tx,
        written.task,
        "status_entry",
        now,
        actor?.kind === "operator" ? randomUUID() : actor?.kind === "worker" ? actor.root : null,
      );
      return {
        result: { task: taskView(written.task, set) },
        event: {
          event: "task.status_changed",
          details: { taskId, ...details },
        },
      };
    });
    return this.finish(project, outcome);
  }

  async assign(
    project: string,
    taskId: string,
    body: unknown,
    authorization?: string,
  ): Promise<{ task: TaskView }> {
    this.assertProject(project);
    const schema = z
      .object({
        expectedRevision: revisionSchema,
        assignee: z
          .object({ kind: z.enum(["agent", "member"]), id: idSchema })
          .strict()
          .nullable(),
      })
      .strict();
    const { expectedRevision, assignee } = parseBody(schema, body, "invalid_task");
    const now = new Date().toISOString();
    const outcome = await this.write((tx): Outcome<{ task: TaskView }> => {
      const current = this.requireTask(tx, project, taskId);
      const actor = this.writeActor(tx, project, taskId, authorization, true);
      if (actor?.kind !== "operator" && actor?.kind !== "worker") this.forbidden();
      this.assertRevision(current, expectedRevision);
      if (assignee?.kind === "member" && !this.authority?.isMember(project, assignee.id))
        throw new TaskError({
          code: "invalid_task",
          error: "Assignee is not a member of this project",
        });
      if (assignee?.kind === "agent" && !tx.getAgent(project, assignee.id))
        throw new TaskError({
          code: "agent_not_found",
          project,
          agentId: assignee.id,
          error: "Assignee agent definition not found",
        });
      protectTaskProject(tx, project);
      const set = effectiveStatusSet(tx, project);
      if (JSON.stringify(taskAssignee(current)) === JSON.stringify(assignee))
        return { result: { task: taskView(current, set) } };
      const written = putQueueAssignee(tx, current, assignee, now);
      return {
        result: { task: taskView(written, set) },
        event: {
          event: "task.updated",
          details: { taskId, revision: written.revision, fields: ["assignee"] },
        },
      };
    });
    return this.finish(project, outcome);
  }

  async updateRetention(
    project: string,
    taskId: string,
    body: unknown,
    authorization?: string,
  ): Promise<{ task: TaskView }> {
    this.assertProject(project);
    const request = parseBody(retentionSchema, body, "invalid_task");
    const outcome = await this.write((tx): Outcome<{ task: TaskView }> => {
      const set = effectiveStatusSet(tx, project);
      const current = this.requireTask(tx, project, taskId);
      this.writeActor(tx, project, taskId, authorization, false);
      this.assertRevision(current, request.expectedRevision);
      if (request.archived === true && !set.finalStatuses.includes(current.status)) {
        throw new TaskError({
          code: "task_not_final",
          error: "Move the task to a final status before archiving it",
        });
      }
      const now = new Date();
      const archivedAtMs =
        request.archived === false
          ? null
          : (current.archivedAtMs ?? (request.archived === true ? now.getTime() : null));
      const retentionDays =
        request.retentionDays === undefined ? current.retentionDays : request.retentionDays;
      const changed = [
        ...(archivedAtMs === current.archivedAtMs ? [] : ["archivedAt"]),
        ...(retentionDays === current.retentionDays ? [] : ["retentionDays"]),
      ];
      if (changed.length === 0) return { result: { task: taskView(current, set) } };
      const written = tx.update(
        project,
        taskId,
        current.revision,
        { archivedAtMs, retentionDays },
        now.toISOString(),
      );
      if (written.status === "conflict") throw this.conflict(tx, project, taskId);
      return {
        result: { task: taskView(written.task, set) },
        event: {
          event: "task.updated",
          details: { taskId, revision: written.task.revision, fields: changed },
        },
      };
    });
    return this.finish(project, outcome);
  }

  async assignedToMe(
    project: string,
    params: URLSearchParams,
    authorization?: string,
  ): Promise<{ tasks: TaskView[]; nextCursor?: string }> {
    this.assertProject(project);
    const limit = parseLimit(params.get("limit"));
    const cursor = params.get("cursor");
    const beforeId = cursor === null ? undefined : decodeCursor(cursor);
    return this.write((tx) => {
      const actor = this.authority?.resolve(tx, project, undefined, authorization);
      if (actor?.kind !== "operator" && actor?.kind !== "member") this.forbidden();
      const rows = tx.listAssignedMember(project, actor.id, {
        limit: limit + 1,
        ...(beforeId === undefined ? {} : { beforeId }),
      });
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      const set = effectiveStatusSet(tx, project);
      return {
        tasks: page.map((task) => taskView(task, set)),
        ...(rows.length > limit && last ? { nextCursor: encodeCursor(last.id) } : {}),
      };
    });
  }

  private writeActor(
    tx: TaskTransaction,
    project: string,
    taskId: string,
    header: string | undefined,
    workerAllowed: boolean,
  ): TaskActor | null {
    const actor = this.authority?.resolve(tx, project, taskId, header) ?? null;
    if (
      this.authority?.protected(tx, project) &&
      actor?.kind !== "operator" &&
      !(workerAllowed && actor?.kind === "worker")
    )
      this.forbidden();
    return actor;
  }

  private forbidden(): never {
    throw new TaskError({
      code: "task_forbidden",
      error: "This task write requires verified project authority",
    });
  }

  async listJournal(
    project: string,
    taskId: string,
    params: URLSearchParams,
  ): Promise<{ entries: TaskJournalEntry[]; nextAfter?: number }> {
    this.assertProject(project);
    const after = integerQuery(params, "after", 0) ?? 0;
    const limit = integerQuery(params, "limit", 1, 200) ?? 100;
    const rows = await this.read<TaskJournalEntry[] | null>(null, (tx) => {
      this.requireTask(tx, project, taskId);
      return tx.listJournal(project, taskId, { after, limit: limit + 1 });
    });
    if (!rows) throw taskNotFoundError(project, taskId);
    const entries = rows.slice(0, limit);
    const last = entries.at(-1);
    return rows.length > limit && last ? { entries, nextAfter: last.seq } : { entries };
  }

  async appendNote(
    project: string,
    taskId: string,
    body: unknown,
  ): Promise<{ entry: TaskJournalEntry }> {
    this.assertProject(project);
    const { text, sessionId } = parseBody(noteSchema, body, "invalid_task");
    return this.write((tx) => {
      this.requireTask(tx, project, taskId);
      return {
        entry: tx.appendJournal(
          project,
          taskId,
          {
            kind: "note",
            sessionId: sessionId ?? null,
            details: { text },
          },
          new Date().toISOString(),
        ),
      };
    });
  }

  async getKnowledge(
    project: string,
    taskId: string,
    params: URLSearchParams,
  ): Promise<TaskKnowledge> {
    await this.get(project, taskId);
    const revision = integerQuery(params, "revision", 0);
    const knowledge = readKnowledge(this.deps.getDataDir(), { project, taskId }, revision);
    if (knowledge) return knowledge;
    if (revision === undefined) throw new Error("Current task knowledge is missing");
    throw new TaskError({
      code: "knowledge_not_found",
      project,
      taskId,
      revision,
      error: `Knowledge revision ${revision} does not exist`,
    });
  }

  async putKnowledge(project: string, taskId: string, body: unknown): Promise<TaskKnowledge> {
    await this.get(project, taskId);
    const request = parseBody(knowledgeWriteSchema, body, "invalid_task");
    const result = writeKnowledge(this.deps.getDataDir(), { project, taskId }, request);
    if ("conflict" in result)
      throw this.revisionConflict(result.conflict, `Knowledge is at revision ${result.conflict}`);
    return result.knowledge;
  }

  async getStatuses(project: string): Promise<StatusSetView> {
    this.assertProject(project);
    return this.read(setView(project, null), (tx) => setView(project, tx.getStatusSet(project)));
  }

  async setStatuses(project: string, body: unknown): Promise<StatusSetView> {
    this.assertProject(project);
    const request = parseBody(statusSetSchema, body, "invalid_statuses");
    const next = validateStatusSet({
      statuses: request.statuses.map(({ id, name, color, order }) => ({
        id,
        name,
        ...(color !== undefined ? { color } : {}),
        order,
      })),
      initialStatus: request.initialStatus,
      finalStatuses: request.finalStatuses,
    });
    const now = new Date().toISOString();
    const outcome = await this.write((tx): Outcome<StatusSetView> => {
      const current = tx.getStatusSet(project);
      const revision = current?.revision ?? 0;
      if (revision !== request.expectedRevision) {
        throw this.revisionConflict(revision, `Status set is at revision ${revision}`);
      }
      const kept = new Set(next.statuses.map((status) => status.id));
      const inUse = tx.statusCounts(project).filter(({ status }) => !kept.has(status));
      if (inUse.length > 0) {
        throw new TaskError({
          code: "statuses_in_use",
          inUse,
          error: `Statuses in use by tasks: ${inUse.map((entry) => `${entry.status} (${entry.count})`).join(", ")}`,
        });
      }
      const references = tx
        .listAgents(project)
        .flatMap((agent) =>
          [...new Set(agent.onDone.flatMap((rule) => [rule.from, rule.to]))]
            .filter((status) => !kept.has(status))
            .map((status) => ({ agent: agent.id, status })),
        );
      const queueReferences = queueStatusReferences(tx, project, kept);
      if (queueReferences.length > 0)
        throw new TaskError({
          code: "queue_conflict",
          error: `Statuses referenced by queue rules: ${queueReferences.map(({ rule, status }) => `${status} (${rule})`).join(", ")}`,
        });
      if (references.length > 0) {
        throw new TaskError({
          code: "statuses_referenced",
          references,
          error: `Statuses named by agent ON DONE rules: ${references.map((entry) => `${entry.status} (${entry.agent})`).join(", ")}`,
        });
      }
      const written = tx.putStatusSet(project, request.expectedRevision, next, now);
      if (written.status === "conflict") {
        throw this.revisionConflict(revision, `Status set is at revision ${revision}`);
      }
      return {
        result: setView(project, written.set),
        event: {
          event: "task.statuses_changed",
          details: {
            revision: written.set.revision,
            statusIds: next.statuses.map((status) => status.id),
            initialStatus: next.initialStatus,
            finalStatuses: next.finalStatuses,
          },
        },
      };
    });
    return this.finish(project, outcome);
  }

  private assertProject(project: string): void {
    assertTaskProject(this.deps, project);
  }

  private requireTask(tx: TaskTransaction, project: string, taskId: string): Task {
    const task = tx.get(project, taskId);
    if (!task) throw taskNotFoundError(project, taskId);
    return task;
  }

  private revisionConflict(revision: number, error: string): TaskError {
    return new TaskError({ code: "revision_conflict", revision, error });
  }

  private assertRevision(task: Task, expectedRevision: number): void {
    if (task.revision !== expectedRevision) {
      throw this.revisionConflict(
        task.revision,
        `Task ${task.id} is at revision ${task.revision}, not ${expectedRevision}`,
      );
    }
  }

  private conflict(tx: TaskTransaction, project: string, taskId: string): TaskError {
    const task = this.requireTask(tx, project, taskId);
    return this.revisionConflict(task.revision, `Task ${taskId} is at revision ${task.revision}`);
  }

  private assertDependenciesExist(tx: TaskTransaction, project: string, ids: string[]): void {
    const missing = ids.filter((id) => !tx.get(project, id));
    if (missing.length > 0) {
      throw new TaskError({
        code: "unknown_dependency",
        missing,
        error: `Unknown dependencies: ${missing.join(", ")}`,
      });
    }
  }

  /** Existence plus acyclicity: no dependency may reach taskId through dependsOn edges. */
  private assertDependencies(
    tx: TaskTransaction,
    project: string,
    taskId: string,
    ids: string[],
  ): void {
    this.assertDependenciesExist(tx, project, ids);
    const parents = new Map<string, string>();
    const pending = ids.map((id) => ({ id, parent: taskId }));
    for (let edge = pending.pop(); edge; edge = pending.pop()) {
      const { id, parent } = edge;
      if (id === taskId) {
        const cycle = [taskId];
        for (let node: string | undefined = parent; node; node = parents.get(node)) {
          cycle.push(node);
        }
        cycle.reverse();
        throw new TaskError({
          code: "dependency_cycle",
          cycle,
          error: `Dependency cycle: ${cycle.join(" -> ")}`,
        });
      }
      if (parents.has(id)) continue;
      parents.set(id, parent);
      for (const next of tx.get(project, id)?.dependsOn ?? []) {
        pending.push({ id: next, parent: id });
      }
    }
  }

  private finish<T>(project: string, outcome: Outcome<T>): T {
    if (outcome.event) {
      logSpurEvent(this.deps.getDataDir(), {
        event: outcome.event.event,
        level: "info",
        projectId: project,
        details: outcome.event.details,
      });
    }
    return outcome.result;
  }

  /** Reads never create the file: when it is absent they return `empty`. */
  private read<T>(empty: T, fn: (tx: TaskTransaction) => T): Promise<T> {
    return this.transact(false, empty, fn);
  }

  private write<T>(fn: (tx: TaskTransaction) => T): Promise<T> {
    return this.transact(true, undefined, fn);
  }

  private transact<T>(
    create: boolean,
    empty: T | undefined,
    fn: (tx: TaskTransaction) => T,
  ): Promise<T> {
    return transactTasks(this.deps.getDataDir(), create, empty, fn);
  }
}
