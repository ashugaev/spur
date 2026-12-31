import { randomUUID } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { authProviderSchema } from "./auth-accounts.js";
import { AUTH_LEASE_ID_PATTERN } from "./auth-lease.js";
import { authSessionSchema, endpointSchema } from "./auth-proxy.js";
import type { StoredAgentDefinition, Task, TaskAssignee, TaskTransaction } from "./task-store.js";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const ids = (max: number) =>
  z
    .array(id)
    .min(1)
    .max(max)
    .refine((list) => new Set(list).size === list.length);
const interval = z.number().int().min(60).max(2_592_000);
const rule = z
  .object({
    id,
    statuses: ids(32),
    agents: ids(16),
    trigger: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("create") }).strict(),
      z.object({ kind: z.literal("status_entry"), status: id }).strict(),
      z.object({ kind: z.literal("interval"), intervalSeconds: interval }).strict(),
    ]),
  })
  .strict();

export const queuePolicySchema = z.object({
  order: z.enum(["priority", "oldest"]).default("priority"),
  agingIntervalSeconds: interval.optional(),
  rules: z
    .array(rule)
    .max(32)
    .refine((list) => new Set(list.map(({ id }) => id)).size === list.length),
});
const storedPolicySchema = queuePolicySchema
  .extend({
    revision: z.number().int().positive(),
    savedAt: z.number().int(),
  })
  .strict();
const previewSchema = z
  .object({
    id: z.string(),
    revision: z.number().int(),
    references: z.string(),
  })
  .strict();
const activationSchema = previewSchema
  .extend({
    owner: id,
    epoch: z.number().int().positive(),
    activatedAt: z.number().int(),
  })
  .strict();

export type QueuePolicy = z.infer<typeof storedPolicySchema>;
export type QueueRule = z.infer<typeof rule>;
export type QueueActivation = z.infer<typeof activationSchema>;

interface QueueProject {
  protected: boolean;
  rankRevision: number;
  epoch: number;
  policy: QueuePolicy | null;
  preview: z.infer<typeof previewSchema> | null;
  activation: QueueActivation | null;
}

export interface QueueTaskState {
  enrolled: boolean;
  generation: number;
  verifiedGeneration: number | null;
  promotion: number | null;
}

export interface QueueOccurrence {
  id: number;
  taskId: string;
  generation: number;
  ruleId: string;
  statusGeneration: number;
  dueAt: number;
  retryAfter: number | null;
  blocker: string | null;
  root: string;
}

export const TASK_DISPATCH_BIRTH_PREFIX = "task-dispatch:";

export interface QueueAttempt {
  runId: string;
  occurrenceId: number;
  project: string;
  taskId: string;
  epoch: number;
  ruleId: string;
  root: string;
  agentId: string;
  state: "prepared" | "owned" | "finished" | "refunded";
  sessionId: string | null;
  originalLaunch: string | null;
  grantVerifier: string | null;
  grantLaunch: string | null;
}

export interface TaskDispatchPublication {
  runId: string;
  project: string;
  taskId: string;
  sessionId: string;
  fresh: boolean;
  envelope: string;
  authorization?: TaskDispatchAuthorization;
}

const dispatchAuthRouteSchema = z
  .object({
    provider: authProviderSchema,
    accountId: z.string().min(1).nullable(),
    lease: z
      .object({
        url: endpointSchema,
        id: z.string().regex(AUTH_LEASE_ID_PATTERN),
        ownerDir: z.string().refine((path) => isAbsolute(path) && resolve(path) === path),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine(
    ({ provider, accountId, lease }) => !lease || (provider === "codex" && accountId === null),
  );
const bindingAuthorization = z
  .object({ kind: z.literal("binding"), route: dispatchAuthRouteSchema })
  .strict();
const managedAuthorization = z
  .object({
    kind: z.literal("managed"),
    route: dispatchAuthRouteSchema,
    auth: authSessionSchema.strict(),
  })
  .strict();
const dispatchAuthorizationSchema = z.discriminatedUnion("kind", [
  bindingAuthorization,
  managedAuthorization,
  z.object({ kind: z.literal("direct") }).strict(),
  z
    .object({
      kind: z.literal("retiring"),
      binding: z.union([bindingAuthorization, managedAuthorization]).nullable(),
      reason: z.string().min(1),
    })
    .strict(),
]);
export type TaskDispatchAuthRoute = z.infer<typeof dispatchAuthRouteSchema>;
export type TaskDispatchAuthorization = z.infer<typeof dispatchAuthorizationSchema>;

const publicationColumns = `run_id AS runId, project_id AS project, task_id AS taskId,
  session_id AS sessionId, fresh, envelope`;
const publicationIdentity = `run_id = ? AND project_id = ? AND task_id = ? AND session_id = ?
  AND fresh = ? AND envelope = ? AND authorization IS ?`;

const publicationRowSchema = z.object({
  runId: z.string().min(1),
  project: z.string().min(1),
  taskId: z.string().min(1),
  sessionId: z.string().min(1),
  fresh: z.union([z.literal(0), z.literal(1)]).transform((value) => value === 1),
  envelope: z.string().min(1),
  authorization: z.string().nullable(),
});

function validateDispatchAuthorization(
  row: Pick<TaskDispatchPublication, "fresh" | "sessionId">,
  authorization: TaskDispatchAuthorization,
): void {
  if (row.fresh) throw new Error("Fresh task dispatch cannot have joined authorization");
  const binding = authorization.kind === "retiring" ? authorization.binding : authorization;
  if (binding?.kind !== "managed") return;
  const { route, auth } = binding;
  if (
    auth.sessionId !== row.sessionId ||
    auth.provider !== route.provider ||
    auth.accountId !== route.accountId ||
    auth.mode !== (route.accountId === null ? "auto" : "pinned") ||
    auth.leaseUrl !== route.lease?.url
  )
    throw new Error("Task dispatch managed authorization does not match its route");
}

function serializeDispatchAuthorization(
  row: Pick<TaskDispatchPublication, "fresh" | "sessionId">,
  authorization: TaskDispatchAuthorization | undefined,
): string | null {
  if (!authorization) return null;
  const checked = dispatchAuthorizationSchema.parse(authorization);
  validateDispatchAuthorization(row, checked);
  return JSON.stringify(checked);
}

function readPublicationRow(raw: unknown): TaskDispatchPublication {
  const { authorization: rawAuthorization, ...row } = publicationRowSchema.parse(raw);
  const authorization = stored(dispatchAuthorizationSchema, rawAuthorization);
  if (!authorization) return row;
  validateDispatchAuthorization(row, authorization);
  return { ...row, authorization };
}

function publicationValues(row: TaskDispatchPublication) {
  return [
    row.runId,
    row.project,
    row.taskId,
    row.sessionId,
    row.fresh ? 1 : 0,
    row.envelope,
    serializeDispatchAuthorization(row, row.authorization),
  ] as const;
}

/** The caller binds the run and accepts its attempt in this transaction before adding the outbox row. */
export function insertTaskDispatchPublication(
  tx: TaskTransaction,
  row: TaskDispatchPublication,
): void {
  if (row.authorization) throw new Error("Task dispatch publication must begin unselected");
  const result = tx.db
    .prepare(
      `INSERT INTO task_dispatch_publications (run_id, project_id, task_id, session_id, fresh, envelope)
       SELECT a.run_id, a.project_id, a.task_id, a.session_id, ?, ?
       FROM task_queue_attempts a
       JOIN task_runs r ON r.project_id = a.project_id AND r.run_id = a.run_id
         AND r.task_id = a.task_id AND r.session_id = a.session_id
       WHERE a.run_id = ? AND a.project_id = ? AND a.task_id = ? AND a.session_id = ?
         AND a.state = 'owned'`,
    )
    .run(row.fresh ? 1 : 0, row.envelope, row.runId, row.project, row.taskId, row.sessionId);
  if (result.changes !== 1) throw new Error("Task dispatch publication has no accepted owner");
}

export function taskDispatchPublication(
  tx: TaskTransaction,
  runId: string,
): TaskDispatchPublication | null {
  const row = tx.db
    .prepare(
      `SELECT ${publicationColumns}, authorization FROM task_dispatch_publications WHERE run_id = ?`,
    )
    .get(runId);
  return row ? readPublicationRow(row) : null;
}

export function readTaskDispatchPublicationRows(
  db: DatabaseSync,
  privateAuthorization = true,
): TaskDispatchPublication[] {
  const authorization = privateAuthorization ? "authorization" : "NULL AS authorization";
  return db
    .prepare(
      `SELECT ${publicationColumns}, ${authorization} FROM task_dispatch_publications ORDER BY rowid`,
    )
    .all()
    .map(readPublicationRow);
}

export function taskDispatchPublications(tx: TaskTransaction): TaskDispatchPublication[] {
  return readTaskDispatchPublicationRows(tx.db);
}

export function ackTaskDispatchPublication(
  tx: TaskTransaction,
  row: TaskDispatchPublication,
): boolean {
  return (
    tx.db
      .prepare(`DELETE FROM task_dispatch_publications WHERE ${publicationIdentity}`)
      .run(...publicationValues(row)).changes === 1
  );
}

/** Checkpoint authorization and any cooldown under the same accepted occurrence. */
export function updateTaskDispatchAuthorization(
  tx: TaskTransaction,
  row: TaskDispatchPublication,
  next: TaskDispatchAuthorization | undefined,
  retryAt?: number,
): TaskDispatchPublication | null {
  if (row.fresh || (row.authorization?.kind === "retiring" && next?.kind !== "retiring"))
    throw new Error("Task dispatch cannot advance joined authorization");
  if (retryAt !== undefined && (next !== undefined || !Number.isSafeInteger(retryAt)))
    throw new Error("Invalid task dispatch authorization cooldown");
  const occurrence = ownedPrelaunchOccurrence(tx, row.runId, row.sessionId);
  if (!occurrence) return null;
  const value = serializeDispatchAuthorization(row, next);
  const changed = tx.db
    .prepare(`UPDATE task_dispatch_publications SET authorization = ? WHERE ${publicationIdentity}`)
    .run(value, ...publicationValues(row)).changes;
  if (changed !== 1) return null;
  if (retryAt !== undefined) recordPrelaunchAuthorizationCooldown(tx, occurrence, retryAt);
  const { authorization: _previous, ...identity } = row;
  return next ? { ...identity, authorization: next } : identity;
}

const attemptColumns = `run_id AS runId, occurrence_id AS occurrenceId,
  project_id AS project, task_id AS taskId, epoch, rule_id AS ruleId, root, agent_id AS agentId,
  state, session_id AS sessionId, original_launch AS originalLaunch,
  grant_verifier AS grantVerifier, grant_launch AS grantLaunch`;

function stored<T>(schema: z.ZodType<T>, raw: unknown): T | null {
  if (raw === null || raw === undefined) return null;
  try {
    return schema.parse(JSON.parse(String(raw)));
  } catch {
    throw new Error("Task queue store contains an invalid record");
  }
}

export function queueProject(tx: TaskTransaction, project: string): QueueProject {
  const row = tx.db.prepare("SELECT * FROM task_queue_projects WHERE project_id = ?").get(project);
  return {
    protected: row?.protected === 1,
    rankRevision: Number(row?.rank_revision ?? 0),
    epoch: Number(row?.epoch ?? 0),
    policy: stored(storedPolicySchema, row?.policy),
    preview: stored(previewSchema, row?.preview),
    activation: stored(activationSchema, row?.activation),
  };
}

export function protectTaskProject(tx: TaskTransaction, project: string): void {
  tx.db
    .prepare(
      `INSERT INTO task_queue_projects (project_id, protected) VALUES (?, 1)
    ON CONFLICT (project_id) DO UPDATE SET protected = 1`,
    )
    .run(project);
}

export function queueTaskState(
  tx: TaskTransaction,
  project: string,
  taskId: string,
): QueueTaskState {
  const row = tx.db
    .prepare(
      `SELECT enrolled, status_generation, verified_generation, promotion
    FROM task_queue_tasks WHERE project_id = ? AND task_id = ?`,
    )
    .get(project, taskId);
  return {
    enrolled: row?.enrolled === 1,
    generation: Number(row?.status_generation ?? 0),
    verifiedGeneration:
      typeof row?.verified_generation === "number" ? row.verified_generation : null,
    promotion: typeof row?.promotion === "number" ? row.promotion : null,
  };
}

export function setQueueEnrollment(tx: TaskTransaction, task: Task, enrolled: boolean): void {
  tx.db
    .prepare(
      `INSERT INTO task_queue_tasks (project_id, task_id, enrolled, verified_generation)
    VALUES (?, ?, ?, ?) ON CONFLICT (project_id, task_id) DO UPDATE SET enrolled = excluded.enrolled,
      verified_generation = CASE WHEN excluded.enrolled = 1 THEN status_generation ELSE NULL END`,
    )
    .run(task.projectId, task.id, enrolled ? 1 : 0, enrolled ? 0 : null);
}

export function verifyQueueStatus(tx: TaskTransaction, task: Task): void {
  tx.db
    .prepare(
      `INSERT INTO task_queue_tasks (project_id, task_id, verified_generation)
    VALUES (?, ?, 0) ON CONFLICT (project_id, task_id)
    DO UPDATE SET verified_generation = status_generation`,
    )
    .run(task.projectId, task.id);
}

export function taskAssignee(task: Task): TaskAssignee | null {
  if (task.assignedMember !== undefined) return { kind: "member", id: task.assignedMember };
  return task.assignedAgent === null ? null : { kind: "agent", id: task.assignedAgent };
}

export function putQueueAssignee(
  tx: TaskTransaction,
  task: Task,
  assignee: TaskAssignee | null,
  now: string,
): Task {
  tx.db
    .prepare(
      `UPDATE tasks SET assigned_member = ?, assigned_agent = ?, revision = revision + 1,
    updated_at = ? WHERE project_id = ? AND id = ? AND revision = ?`,
    )
    .run(
      assignee?.kind === "member" ? assignee.id : null,
      assignee?.kind === "agent" ? assignee.id : null,
      now,
      task.projectId,
      task.id,
      task.revision,
    );
  const changed = tx.get(task.projectId, task.id);
  if (!changed || changed.revision !== task.revision + 1)
    throw new Error("Task assignment write lost");
  return changed;
}

export function pendingQueueOccurrence(
  tx: TaskTransaction,
  project: string,
  taskId: string,
  epoch: number,
  statusGeneration: number,
): QueueOccurrence | null {
  return (tx.db
    .prepare(
      `SELECT id, task_id AS taskId, generation, rule_id AS ruleId,
      status_generation AS statusGeneration, due_at AS dueAt, retry_after AS retryAfter, blocker, root
    FROM task_queue_occurrences WHERE project_id = ? AND task_id = ? AND phase = 'live'
      AND generation = ? AND status_generation = ? AND state = 'pending'
    ORDER BY due_at, rule_id, id LIMIT 1`,
    )
    .get(project, taskId, epoch, statusGeneration) ?? null) as QueueOccurrence | null;
}

export function appendQueueOccurrence(
  tx: TaskTransaction,
  task: Task,
  policy: QueuePolicy,
  activation: QueueActivation | null,
  rule: QueueRule,
  edge: string,
  generation: number,
  dueAt: number,
  root: string,
  overlap = false,
): void {
  tx.db
    .prepare(
      `INSERT INTO task_queue_occurrences
    (project_id, task_id, phase, generation, rule_id, edge, status_generation, due_at, root, state)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
    )
    .run(
      task.projectId,
      task.id,
      activation ? "live" : "shadow",
      activation?.epoch ?? policy.revision,
      rule.id,
      edge,
      generation,
      dueAt,
      root,
      activation ? (overlap ? "overlap" : "pending") : "observed",
    );
}

export function recordQueueEdge(
  tx: TaskTransaction,
  task: Task,
  kind: "create" | "status_entry",
  now: string,
  trustedRoot: string | null,
): void {
  if (task.archivedAtMs !== null) return;
  const { policy, activation } = queueProject(tx, task.projectId);
  if (!policy) return;
  const state = queueTaskState(tx, task.projectId, task.id);
  const live =
    trustedRoot !== null && state.enrolled && state.generation === state.verifiedGeneration
      ? activation
      : null;
  const root = trustedRoot ?? randomUUID();
  for (const rule of policy.rules) {
    if (!rule.statuses.includes(task.status) || rule.trigger.kind !== kind) continue;
    if (rule.trigger.kind === "status_entry" && rule.trigger.status !== task.status) continue;
    appendQueueOccurrence(
      tx,
      task,
      policy,
      live,
      rule,
      `${kind}:${state.generation}`,
      state.generation,
      Date.parse(now),
      root,
    );
  }
}

export function queueAttempt(tx: TaskTransaction, runId: string): QueueAttempt | null {
  return (tx.db
    .prepare(`SELECT ${attemptColumns} FROM task_queue_attempts WHERE run_id = ?`)
    .get(runId) ?? null) as QueueAttempt | null;
}

export function activeQueueAttempt(
  tx: TaskTransaction,
  project: string,
  taskId: string,
): QueueAttempt | null {
  return (tx.db
    .prepare(
      `SELECT ${attemptColumns} FROM task_queue_attempts
    WHERE project_id = ? AND task_id = ? AND state IN ('prepared', 'owned')`,
    )
    .get(project, taskId) ?? null) as QueueAttempt | null;
}

export function ownedPrelaunchOccurrence(
  tx: TaskTransaction,
  runId: string,
  sessionId: string | null,
): Pick<QueueOccurrence, "id" | "retryAfter" | "blocker"> | null {
  const row = tx.db
    .prepare(
      `SELECT o.id, o.retry_after AS retryAfter, o.blocker
      FROM task_queue_attempts a
      JOIN task_runs r ON r.project_id = a.project_id AND r.run_id = a.run_id
        AND r.task_id = a.task_id AND r.session_id = a.session_id AND r.agent_id = a.agent_id
      JOIN task_queue_occurrences o ON o.id = a.occurrence_id
        AND o.project_id = a.project_id AND o.task_id = a.task_id
      WHERE a.run_id = ? AND a.session_id = ? AND a.state = 'owned' AND o.state = 'taken'
        AND a.original_launch IS NULL AND a.grant_launch IS NULL AND a.grant_verifier IS NULL`,
    )
    .get(runId, sessionId);
  return (row ?? null) as Pick<QueueOccurrence, "id" | "retryAfter" | "blocker"> | null;
}

export function recordPrelaunchAuthorizationCooldown(
  tx: TaskTransaction,
  occurrence: Pick<QueueOccurrence, "id" | "retryAfter">,
  retryAt: number,
): number {
  const deadline = Math.max(occurrence.retryAfter ?? retryAt, retryAt);
  tx.db
    .prepare(
      "UPDATE task_queue_occurrences SET retry_after = ?, blocker = 'rate_limit' WHERE id = ?",
    )
    .run(deadline, occurrence.id);
  return deadline;
}

export function projectQueueAttempts(tx: TaskTransaction, project: string): QueueAttempt[] {
  return tx.db
    .prepare(
      `SELECT ${attemptColumns} FROM task_queue_attempts
    WHERE project_id = ? AND state IN ('prepared', 'owned') ORDER BY rowid`,
    )
    .all(project) as unknown as QueueAttempt[];
}

export function queueAgentReservations(
  tx: TaskTransaction,
  project: string,
  agentId: string,
  countedSessions: ReadonlySet<string>,
): string[] {
  return projectQueueAttempts(tx, project)
    .filter(
      (attempt) => attempt.agentId === agentId && !countedSessions.has(attempt.sessionId ?? ""),
    )
    .map((attempt) => attempt.sessionId ?? attempt.runId);
}

export function queueAgentReferenced(
  tx: TaskTransaction,
  project: string,
  agentId: string,
): boolean {
  return (
    (queueProject(tx, project).policy?.rules.some((rule) => rule.agents.includes(agentId)) ??
      false) ||
    projectQueueAttempts(tx, project).some((attempt) => attempt.agentId === agentId)
  );
}

export function queueStatusReferences(tx: TaskTransaction, project: string, kept: Set<string>) {
  return (queueProject(tx, project).policy?.rules ?? []).flatMap((rule) =>
    rule.statuses
      .filter((status) => !kept.has(status))
      .map((status) => ({ rule: rule.id, status })),
  );
}

export function queueReferences(
  tx: TaskTransaction,
  project: string,
  agents: string[],
  statuses: { ids: string[]; initial: string; final: string[] },
): string {
  const definitions = [...new Set(agents)].sort().map((id) => tx.getAgent(project, id));
  return JSON.stringify({
    statusRevision: tx.getStatusSet(project)?.revision ?? 0,
    statuses,
    definitions,
  });
}

const agentSnapshotSchema = z.object({
  id,
  revision: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
  name: z.string(),
  runtime: z.enum(["claude", "codex", "cursor", "opencode"]),
  model: z.string().optional(),
  mode: z.string().optional(),
  prompt: z.string(),
  readOnly: z.boolean(),
  maxCopies: z.number().int(),
  onDone: z.array(z.object({ from: z.string(), to: z.string() })),
});
const requestSchema = z.object({ agent: agentSnapshotSchema, prompt: z.string() });

export function queueSpawnSnapshot(
  tx: TaskTransaction,
  runId: string,
): { agent: StoredAgentDefinition; prompt: string } | null {
  const row = tx.db.prepare("SELECT request FROM task_queue_attempts WHERE run_id = ?").get(runId);
  const snapshot = stored(requestSchema, row?.request);
  if (!snapshot) return null;
  const { model, mode, ...agent } = snapshot.agent;
  return {
    agent: {
      ...agent,
      ...(model === undefined ? {} : { model }),
      ...(mode === undefined ? {} : { mode }),
    },
    prompt: snapshot.prompt,
  };
}
