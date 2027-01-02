import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import type { SQLOutputValue } from "node:sqlite";
import { z } from "zod";
import type { StoredAgentDefinition, Task, TaskTransaction } from "./task-store.js";
import {
  activeQueueAttempt,
  appendQueueOccurrence,
  ownedPrelaunchOccurrence,
  pendingQueueOccurrence,
  projectQueueAttempts,
  protectTaskProject,
  queueAgentReservations,
  queuePolicySchema,
  queueProject,
  queueReferences,
  queueSpawnSnapshot,
  queueTaskState,
  setQueueEnrollment,
  taskAssignee,
  taskDispatchPublication,
  type QueueActivation,
  type QueueAttempt,
  type QueuePolicy,
  type QueueRule,
} from "./task-queue-store.js";
import type { TaskAuthority } from "./task-authority.js";
import {
  assertTaskProject,
  effectiveStatusSet,
  parseBody,
  revisionSchema,
  TaskError,
  taskNotFoundError,
  transactTasks,
  type TaskServiceDeps,
} from "./tasks.js";

const policyWrite = queuePolicySchema.extend({ expectedRevision: revisionSchema.min(0) }).strict();
const revision = z.object({ expectedRevision: revisionSchema.min(0) }).strict();
const activate = revision
  .extend({
    previewId: z.string().uuid(),
    trustedControlPlaneAttested: z.boolean().optional(),
  })
  .strict();
const enrollment = revision.extend({ enrolled: z.boolean() }).strict();
const promotion = revision.extend({ promoted: z.boolean() }).strict();
const cursorSchema = z
  .object({
    project: z.string(),
    revision: z.number().int(),
    at: z.number().int(),
    after: z.string(),
  })
  .strict();

export type QueueBlocker =
  | "paused"
  | "operator"
  | "not_enrolled"
  | "unverified_status"
  | "dependency"
  | "unverified_dependency"
  | "no_rule"
  | "no_occurrence"
  | "schedule"
  | "stale_rule"
  | "budget"
  | "no_agent"
  | "copy_limit"
  | "writer_busy"
  | "capacity"
  | "rate_limit"
  | "launch_pending"
  | "launch_unresolved"
  | "launch_rejected"
  | "active_session";

export interface QueueBlock {
  reason: QueueBlocker;
  nextAt?: number;
}

export type TaskDispatchRefusal = "rate_limit" | "capacity" | "writer_busy" | "launch_rejected";
export type TaskDispatchLaunchOutcome =
  | { status: "owned" }
  | { status: "rejected"; reason: TaskDispatchRefusal; nextAt?: number };

function isTaskDispatchRefusal(value: string | null): value is TaskDispatchRefusal {
  return (
    value === "rate_limit" ||
    value === "capacity" ||
    value === "writer_busy" ||
    value === "launch_rejected"
  );
}

interface QueueRuntime {
  refresh?(): Promise<void>;
  availability(project: string, task: Task, agent: StoredAgentDefinition): QueueBlock | null;
  activeTask(project: string, taskId: string): boolean;
  activeAgentRoots(project: string, agentId: string, roots: readonly string[]): ReadonlySet<string>;
  lifecycle(attempt: QueueAttempt): "binding" | "queued" | "running" | "operator" | "unknown";
  withAgent<T>(project: string, agentId: string, fn: () => Promise<T>): Promise<T>;
  prompt(task: Task, agent: StoredAgentDefinition): string;
  launch(
    attempt: QueueAttempt,
    agent: StoredAgentDefinition,
    prompt: string,
  ): Promise<TaskDispatchLaunchOutcome>;
  error(error: unknown): void;
}

export interface QueueRow {
  taskId: string;
  status: string;
  assignee: ReturnType<typeof taskAssignee>;
  position: number;
  state: "paused" | "waiting_for_operator" | "waiting_for_agent" | "working" | "eligible";
  reason?: QueueBlocker;
  nextAt?: number;
  ruleId?: string;
  agentId?: string;
  occurrenceId?: number;
}

export interface TaskQueueView {
  rows: QueueRow[];
  selectedNext: QueueRow | null;
  observations: Record<string, SQLOutputValue>[];
  occurrences: Record<string, SQLOutputValue>[];
  nextCursor?: string;
}

const priority = { low: 0, normal: 1, high: 2, urgent: 3 };
const defaultPageSize = 50;
const maxPageSize = 200;

function requiredTask(
  tx: TaskTransaction,
  project: string,
  taskId: string,
  expected: number,
): Task {
  const task = tx.get(project, taskId);
  if (!task) throw taskNotFoundError(project, taskId);
  requireRevision(task.revision, expected);
  return task;
}

function requireRevision(current: number, expected: number): void {
  if (current !== expected)
    throw new TaskError({
      code: "revision_conflict",
      revision: current,
      error: `Expected revision ${expected}, found ${current}`,
    });
}

function queueConflict(error: string): never {
  throw new TaskError({ code: "queue_conflict", error });
}

function allTasks(tx: TaskTransaction, project: string): Task[] {
  const rows: Task[] = [];
  let beforeId: number | undefined;
  for (;;) {
    const page = tx.list(project, {
      limit: maxPageSize,
      ...(beforeId === undefined ? {} : { beforeId }),
    });
    rows.push(...page);
    const last = page.at(-1);
    if (!last || page.length < maxPageSize) return rows;
    beforeId = Number(last.id);
  }
}

export function boundQueueReferences(
  tx: TaskTransaction,
  project: string,
  policy: QueuePolicy,
): string {
  const set = effectiveStatusSet(tx, project);
  return queueReferences(
    tx,
    project,
    policy.rules.flatMap((rule) => rule.agents),
    {
      ids: set.statuses.map(({ id }) => id),
      initial: set.initialStatus,
      final: set.finalStatuses,
    },
  );
}

function validatePolicy(tx: TaskTransaction, project: string, policy: QueuePolicy): void {
  const set = effectiveStatusSet(tx, project);
  const statuses = new Set(set.statuses.map(({ id }) => id));
  const knownAgents = new Set(tx.listAgents(project).map(({ id }) => id));
  for (const rule of policy.rules) {
    if (
      rule.statuses.some((status) => !statuses.has(status) || set.finalStatuses.includes(status)) ||
      (rule.trigger.kind === "status_entry" && !rule.statuses.includes(rule.trigger.status)) ||
      rule.agents.some((agent) => !knownAgents.has(agent))
    ) {
      throw new TaskError({
        code: "invalid_task",
        error: `Rule ${rule.id} names an unavailable agent or status`,
      });
    }
  }
}

function retire(tx: TaskTransaction, project: string, epoch: number): void {
  tx.db
    .prepare(
      `UPDATE task_queue_occurrences SET state = 'retired'
    WHERE project_id = ? AND phase = 'live' AND generation = ?
    AND (state = 'pending' OR id IN (SELECT occurrence_id FROM task_queue_attempts
      WHERE project_id = ? AND epoch = ? AND state = 'prepared'))`,
    )
    .run(project, epoch, project, epoch);
  tx.db
    .prepare(
      `UPDATE task_queue_attempts SET state = 'refunded'
    WHERE project_id = ? AND epoch = ? AND state = 'prepared'`,
    )
    .run(project, epoch);
  tx.db
    .prepare(
      "UPDATE task_queue_projects SET activation = NULL, preview = NULL WHERE project_id = ?",
    )
    .run(project);
}

function budgetAvailable(
  tx: TaskTransaction,
  project: string,
  root: string,
  status: string,
): boolean {
  const counts = tx.db
    .prepare(
      `SELECT COUNT(*) AS launches, COUNT(CASE WHEN task_status = ? THEN 1 END) AS visits
    FROM task_queue_attempts WHERE project_id = ? AND root = ? AND state != 'refunded'`,
    )
    .get(status, project, root);
  return Number(counts?.launches) < 3 && Number(counts?.visits) < 2;
}

export class TaskDispatcher {
  private timer: ReturnType<typeof setInterval> | undefined;
  private activeTick: Promise<void> | undefined;
  private stopped = false;

  constructor(
    private readonly deps: TaskServiceDeps,
    private readonly authority: TaskAuthority,
    private readonly runtime: QueueRuntime,
    private readonly now: () => number = Date.now,
  ) {}

  private transact<T>(
    create: boolean,
    empty: T | undefined,
    fn: (tx: TaskTransaction) => T,
  ): Promise<T> {
    return transactTasks(this.deps.getDataDir(), create, empty, fn);
  }

  private operator(tx: TaskTransaction, project: string, header: string | undefined): string {
    const actor = this.authority.resolve(tx, project, undefined, header);
    if (actor?.kind !== "operator")
      throw new TaskError({
        code: "task_forbidden",
        error: "A verified project operator is required",
      });
    return actor.id;
  }

  async policy(project: string) {
    assertTaskProject(this.deps, project);
    return this.transact<{
      policy: QueuePolicy | null;
      activation: Pick<QueueActivation, "epoch" | "activatedAt"> | null;
    }>(false, { policy: null, activation: null }, (tx) => {
      const { policy, activation } = queueProject(tx, project);
      return {
        policy,
        activation: activation
          ? { epoch: activation.epoch, activatedAt: activation.activatedAt }
          : null,
      };
    });
  }

  async setPolicy(project: string, body: unknown, header: string | undefined) {
    assertTaskProject(this.deps, project);
    const { expectedRevision, ...input } = parseBody(policyWrite, body, "invalid_task");
    return this.transact(true, undefined, (tx) => {
      this.operator(tx, project, header);
      const current = queueProject(tx, project);
      requireRevision(current.policy?.revision ?? 0, expectedRevision);
      const policy = { ...input, revision: expectedRevision + 1, savedAt: this.now() };
      validatePolicy(tx, project, policy);
      protectTaskProject(tx, project);
      retire(tx, project, current.epoch);
      tx.db
        .prepare(
          `UPDATE task_queue_projects SET policy = ?, rank_revision = rank_revision + 1
        WHERE project_id = ?`,
        )
        .run(JSON.stringify(policy), project);
      return { policy };
    });
  }

  async preview(project: string, body: unknown, header: string | undefined) {
    assertTaskProject(this.deps, project);
    const { expectedRevision } = parseBody(revision, body, "invalid_task");
    await this.runtime.refresh?.();
    return this.transact(true, undefined, (tx) => {
      this.operator(tx, project, header);
      const { policy } = queueProject(tx, project);
      if (!policy) queueConflict("Save a queue policy before previewing");
      requireRevision(policy.revision, expectedRevision);
      validatePolicy(tx, project, policy);
      const preview = {
        id: randomUUID(),
        revision: policy.revision,
        references: boundQueueReferences(tx, project, policy),
      };
      tx.db
        .prepare("UPDATE task_queue_projects SET preview = ? WHERE project_id = ?")
        .run(JSON.stringify(preview), project);
      const projected = this.rows(tx, project, this.now(), true);
      return {
        previewId: preview.id,
        revision: preview.revision,
        selectedNext: projected.find((row) => row.state === "eligible") ?? null,
      };
    });
  }

  async activate(project: string, body: unknown, header: string | undefined) {
    assertTaskProject(this.deps, project);
    const input = parseBody(activate, body, "invalid_task");
    return this.transact(true, undefined, (tx) => {
      const owner = this.operator(tx, project, header);
      if (input.trustedControlPlaneAttested !== true)
        throw new TaskError({
          code: "task_forbidden",
          error: "Activation requires attestation that the legacy daemon control plane is confined",
        });
      const current = queueProject(tx, project);
      const { policy, preview } = current;
      if (
        !policy ||
        !preview ||
        preview.id !== input.previewId ||
        preview.revision !== input.expectedRevision ||
        preview.revision !== policy.revision
      )
        queueConflict("Preview the exact current policy revision before activation");
      validatePolicy(tx, project, policy);
      if (preview.references !== boundQueueReferences(tx, project, policy))
        queueConflict("Policy references changed after preview");
      retire(tx, project, current.epoch);
      const epoch = current.epoch + 1;
      const active: QueueActivation = { ...preview, owner, epoch, activatedAt: this.now() };
      tx.db
        .prepare("UPDATE task_queue_projects SET epoch = ?, activation = ? WHERE project_id = ?")
        .run(epoch, JSON.stringify(active), project);
      return { revision: policy.revision, epoch, activatedAt: active.activatedAt };
    });
  }

  async disable(project: string, body: unknown, header: string | undefined) {
    assertTaskProject(this.deps, project);
    const { expectedRevision } = parseBody(revision, body, "invalid_task");
    return this.transact(true, undefined, (tx) => {
      this.operator(tx, project, header);
      const current = queueProject(tx, project);
      requireRevision(current.policy?.revision ?? 0, expectedRevision);
      retire(tx, project, current.epoch);
      return { revision: expectedRevision };
    });
  }

  async enroll(project: string, taskId: string, body: unknown, header: string | undefined) {
    assertTaskProject(this.deps, project);
    const { expectedRevision, enrolled } = parseBody(enrollment, body, "invalid_task");
    return this.transact(true, undefined, (tx) => {
      this.operator(tx, project, header);
      const task = requiredTask(tx, project, taskId, expectedRevision);
      protectTaskProject(tx, project);
      setQueueEnrollment(tx, task, enrolled);
      if (!enrolled) {
        tx.db
          .prepare(
            `UPDATE task_queue_occurrences SET state = 'retired'
          WHERE project_id = ? AND task_id = ? AND phase = 'live'
            AND (state = 'pending' OR id IN (SELECT occurrence_id FROM task_queue_attempts
              WHERE project_id = ? AND task_id = ? AND state = 'prepared'))`,
          )
          .run(project, taskId, project, taskId);
        tx.db
          .prepare(
            `UPDATE task_queue_attempts SET state = 'refunded'
          WHERE project_id = ? AND task_id = ? AND state = 'prepared'`,
          )
          .run(project, taskId);
      }
      return { taskId, enrolled, revision: this.touch(tx, task) };
    });
  }

  async promote(project: string, taskId: string, body: unknown, header: string | undefined) {
    assertTaskProject(this.deps, project);
    const { expectedRevision, promoted } = parseBody(promotion, body, "invalid_task");
    return this.transact(true, undefined, (tx) => {
      this.operator(tx, project, header);
      const task = requiredTask(tx, project, taskId, expectedRevision);
      const rank = tx.db
        .prepare(
          `INSERT INTO task_queue_projects (project_id, rank_revision) VALUES (?, 1)
        ON CONFLICT (project_id) DO UPDATE SET rank_revision = rank_revision + 1 RETURNING rank_revision`,
        )
        .get(project)?.rank_revision;
      tx.db
        .prepare(
          `INSERT INTO task_queue_tasks (project_id, task_id, promotion) VALUES (?, ?, ?)
        ON CONFLICT (project_id, task_id) DO UPDATE SET promotion = excluded.promotion`,
        )
        .run(project, taskId, promoted && typeof rank === "number" ? rank : null);
      return { taskId, promoted, revision: this.touch(tx, task) };
    });
  }

  private touch(tx: TaskTransaction, task: Task): number {
    const result = tx.update(
      task.projectId,
      task.id,
      task.revision,
      {},
      new Date(this.now()).toISOString(),
    );
    if (result.status === "conflict") queueConflict("Task changed during the queue write");
    return result.task.revision;
  }

  async list(project: string, params: URLSearchParams): Promise<TaskQueueView> {
    assertTaskProject(this.deps, project);
    const rawLimit = params.get("limit");
    const limit = rawLimit === null ? defaultPageSize : Number(rawLimit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > maxPageSize)
      throw new TaskError({
        code: "invalid_task",
        error: "limit must be an integer from 1 to 200",
      });
    const encoded = params.get("cursor");
    let cursor: z.infer<typeof cursorSchema> | undefined;
    if (encoded !== null) {
      try {
        if (encoded.length > 1024) throw new Error("Long cursor");
        cursor = cursorSchema.parse(JSON.parse(Buffer.from(encoded, "base64url").toString()));
      } catch {
        throw new TaskError({ code: "invalid_task", error: "Invalid queue cursor" });
      }
    }
    const now = this.now();
    await this.runtime.refresh?.();
    return this.transact<TaskQueueView>(
      false,
      { rows: [], selectedNext: null, observations: [], occurrences: [] },
      (tx) => {
        const state = queueProject(tx, project);
        if (cursor && (cursor.project !== project || cursor.revision !== state.rankRevision))
          queueConflict("Queue ranking changed; restart pagination");
        const at = cursor?.at ?? now;
        const rows = this.rows(tx, project, now, false, at);
        const after = cursor ? rows.findIndex((row) => row.taskId === cursor.after) : -1;
        if (cursor && after < 0) queueConflict("Queue cursor task is no longer ranked");
        const page = rows.slice(after + 1, after + 1 + limit);
        const last = page.at(-1);
        const observations = tx.db
          .prepare(
            `SELECT phase, generation, rule_id AS ruleId,
          due_at AS dueAt, observed_at AS observedAt, observation FROM task_queue_slots
        WHERE project_id = ? ORDER BY observed_at DESC, rule_id LIMIT 200`,
          )
          .all(project);
        const occurrences = tx.db
          .prepare(
            `SELECT id, task_id AS taskId, phase, generation, rule_id AS ruleId,
          due_at AS dueAt, state FROM task_queue_occurrences
        WHERE project_id = ? ORDER BY id DESC LIMIT 200`,
          )
          .all(project);
        return {
          rows: page,
          selectedNext:
            (at === now ? rows : this.rows(tx, project, now)).find(
              (row) => row.state === "eligible",
            ) ?? null,
          observations,
          occurrences,
          ...(last && rows.length > after + 1 + limit
            ? {
                nextCursor: Buffer.from(
                  JSON.stringify({ project, revision: state.rankRevision, at, after: last.taskId }),
                ).toString("base64url"),
              }
            : {}),
        };
      },
    );
  }

  private rows(
    tx: TaskTransaction,
    project: string,
    now: number,
    preview = false,
    at = now,
    onlyRule?: string,
  ): QueueRow[] {
    const state = queueProject(tx, project);
    const { policy, activation } = state;
    const final = new Set(effectiveStatusSet(tx, project).finalStatuses);
    const ranked = allTasks(tx, project)
      .filter((task) => task.archivedAtMs === null && !final.has(task.status))
      .map((task) => {
        const provenance = queueTaskState(tx, project, task.id);
        const age =
          policy?.agingIntervalSeconds === undefined
            ? 0
            : Math.max(
                0,
                Math.floor(
                  (at - Date.parse(task.createdAt)) / (1_000 * policy.agingIntervalSeconds),
                ),
              );
        return { task, provenance, rank: Math.min(priority.urgent, priority[task.priority] + age) };
      });
    ranked.sort((left, right) => {
      const promoted = (right.provenance.promotion ?? 0) - (left.provenance.promotion ?? 0);
      const byPriority = right.rank - left.rank;
      const byAge = left.task.createdAt.localeCompare(right.task.createdAt);
      return (
        promoted ||
        (policy?.order === "oldest" ? byAge || byPriority : byPriority || byAge) ||
        Number(left.task.id) - Number(right.task.id)
      );
    });
    const live = Boolean(
      activation && policy && this.validActivation(tx, project, activation, policy),
    );
    return ranked.map(({ task, provenance }, index) => {
      const row = {
        taskId: task.id,
        status: task.status,
        assignee: taskAssignee(task),
        position: index + 1,
      };
      const waiting = (reason: QueueBlocker, extra: Partial<QueueRow> = {}): QueueRow => ({
        ...row,
        state: "waiting_for_agent",
        reason,
        ...extra,
      });
      if (task.paused) return { ...row, state: "paused", reason: "paused" };
      if (row.assignee?.kind === "member")
        return { ...row, state: "waiting_for_operator", reason: "operator" };
      const held = activeQueueAttempt(tx, project, task.id);
      if (held) {
        const lifecycle = this.runtime.lifecycle(held);
        const extra = {
          ruleId: held.ruleId,
          agentId: held.agentId,
          occurrenceId: held.occurrenceId,
        };
        if (lifecycle === "operator")
          return { ...row, ...extra, state: "waiting_for_operator", reason: "operator" };
        if (lifecycle === "running") return { ...row, ...extra, state: "working" };
        if (held.state === "owned") {
          const publication = taskDispatchPublication(tx, held.runId);
          const kind = publication?.authorization?.kind;
          if (kind === "retiring" || (kind === "binding" && lifecycle !== "binding"))
            return waiting("launch_unresolved", extra);
          if (publication || lifecycle === "queued") {
            const occurrence = ownedPrelaunchOccurrence(tx, held.runId, held.sessionId);
            const nextAt = occurrence?.retryAfter;
            if (occurrence?.blocker === "rate_limit" && typeof nextAt === "number" && nextAt > now)
              return waiting("rate_limit", { ...extra, nextAt });
          }
          if (publication && lifecycle !== "queued") {
            return waiting("launch_pending", extra);
          }
        }
        return waiting(
          held.state === "prepared"
            ? "launch_pending"
            : lifecycle === "queued"
              ? "capacity"
              : "launch_unresolved",
          extra,
        );
      }
      if (this.runtime.activeTask(project, task.id)) return waiting("active_session");
      if (!policy) return waiting("no_rule");
      const matching = policy.rules.filter(
        (rule) =>
          rule.statuses.includes(task.status) && (onlyRule === undefined || rule.id === onlyRule),
      );
      if (matching.length === 0) return waiting("no_rule");
      if (!provenance.enrolled && live && !preview) return waiting("not_enrolled");
      if (provenance.verifiedGeneration !== provenance.generation && live && !preview)
        return waiting("unverified_status");
      for (const dependencyId of task.dependsOn) {
        const dependency = tx.get(project, dependencyId);
        if (!dependency || !final.has(dependency.status)) return waiting("dependency");
        const dep = queueTaskState(tx, project, dependencyId);
        if (dep.verifiedGeneration !== dep.generation) return waiting("unverified_dependency");
      }
      if (activation && !live && !preview) return waiting("stale_rule");
      const occurrence =
        live && activation
          ? pendingQueueOccurrence(tx, project, task.id, activation.epoch, provenance.generation)
          : null;
      const shadow = preview || !activation;
      const rule = shadow
        ? matching[0]
        : occurrence
          ? matching.find(({ id }) => id === occurrence.ruleId)
          : undefined;
      if (!rule) {
        const nextAt = activation
          ? this.nextDue(tx, project, policy, activation, matching)
          : undefined;
        return nextAt === undefined ? waiting("no_occurrence") : waiting("schedule", { nextAt });
      }
      const context = { ruleId: rule.id, ...(occurrence ? { occurrenceId: occurrence.id } : {}) };
      if (occurrence && !budgetAvailable(tx, project, occurrence.root, task.status))
        return waiting("budget", context);
      if (occurrence && occurrence.dueAt > now)
        return waiting("schedule", { ...context, nextAt: occurrence.dueAt });
      if (
        occurrence?.retryAfter !== null &&
        occurrence?.retryAfter !== undefined &&
        occurrence.retryAfter > now &&
        isTaskDispatchRefusal(occurrence.blocker)
      ) {
        return waiting(occurrence.blocker, { ...context, nextAt: occurrence.retryAfter });
      }
      const choice = this.chooseAgent(tx, task, rule);
      const nextAt = shadow ? this.nextDue(tx, project, policy, null, [rule]) : undefined;
      return typeof choice === "string"
        ? {
            ...row,
            ...context,
            state: "eligible",
            agentId: choice,
            ...(nextAt === undefined ? {} : { nextAt }),
          }
        : waiting(choice.reason, {
            ...context,
            ...(choice.nextAt === undefined ? {} : { nextAt: choice.nextAt }),
          });
    });
  }

  private chooseAgent(tx: TaskTransaction, task: Task, rule: QueueRule): string | QueueBlock {
    const { projectId: project, id: taskId } = task;
    const previous = tx.db
      .prepare(
        `SELECT agent_id AS id FROM task_queue_attempts
      WHERE project_id = ? AND task_id = ? AND rule_id = ? AND state IN ('owned', 'finished')
      ORDER BY rowid DESC LIMIT 1`,
      )
      .get(project, taskId, rule.id)?.id;
    const start = typeof previous === "string" ? rule.agents.indexOf(previous) + 1 : 0;
    const ordered = [...rule.agents.slice(start), ...rule.agents.slice(0, start)];
    let blocker: QueueBlock | undefined;
    for (const id of ordered) {
      if (task.assignedAgent !== null && task.assignedAgent !== id) continue;
      const agent = tx.getAgent(project, id);
      if (!agent) continue;
      const roots = tx.runSessionIds(project, id);
      const counted = this.runtime.activeAgentRoots(project, id, roots);
      if (
        counted.size + queueAgentReservations(tx, project, id, counted).length >=
        agent.maxCopies
      ) {
        blocker ??= { reason: "copy_limit" };
        continue;
      }
      const denied = this.runtime.availability(project, task, agent);
      if (!denied) return id;
      blocker ??= denied;
    }
    return blocker ?? { reason: "no_agent" };
  }

  private nextDue(
    tx: TaskTransaction,
    project: string,
    policy: QueuePolicy,
    activation: QueueActivation | null,
    rules: QueueRule[],
  ): number | undefined {
    const values = rules.flatMap((rule) => {
      if (rule.trigger.kind !== "interval") return [];
      const last = this.slot(
        tx,
        project,
        activation ? "live" : "shadow",
        activation?.epoch ?? policy.revision,
        rule.id,
      );
      if (last !== undefined && !activation) return [];
      return [
        (last ?? activation?.activatedAt ?? policy.savedAt) + rule.trigger.intervalSeconds * 1000,
      ];
    });
    return values.length > 0 ? Math.min(...values) : undefined;
  }

  private slot(
    tx: TaskTransaction,
    project: string,
    phase: "shadow" | "live",
    generation: number,
    rule: string,
  ): number | undefined {
    const due = tx.db
      .prepare(
        `SELECT due_at FROM task_queue_slots
      WHERE project_id = ? AND phase = ? AND generation = ? AND rule_id = ?`,
      )
      .get(project, phase, generation, rule)?.due_at;
    return typeof due === "number" ? due : undefined;
  }

  private validActivation(
    tx: TaskTransaction,
    project: string,
    active: QueueActivation,
    policy: QueuePolicy,
  ): boolean {
    return (
      active.revision === policy.revision &&
      this.authority.isOperator(project, active.owner) &&
      active.references === boundQueueReferences(tx, project, policy)
    );
  }

  private produce(
    tx: TaskTransaction,
    project: string,
    policy: QueuePolicy,
    activation: QueueActivation | null,
    now: number,
  ): void {
    const phase = activation ? "live" : "shadow";
    const generation = activation?.epoch ?? policy.revision;
    for (const rule of policy.rules) {
      if (rule.trigger.kind !== "interval") continue;
      const interval = rule.trigger.intervalSeconds * 1000;
      const prior = this.slot(tx, project, phase, generation, rule.id);
      if (!activation && prior !== undefined) continue;
      const origin = activation?.activatedAt ?? policy.savedAt;
      const first = (prior ?? origin) + interval;
      if (first > now) continue;
      const dueAt = activation ? origin + Math.floor((now - origin) / interval) * interval : first;
      const observation = activation
        ? null
        : JSON.stringify(
            this.rows(tx, project, now, true, now, rule.id).filter((row) =>
              rule.statuses.includes(row.status),
            ),
          );
      tx.db
        .prepare(
          `INSERT INTO task_queue_slots VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (project_id, phase, generation, rule_id) DO UPDATE
        SET due_at = excluded.due_at, observed_at = excluded.observed_at, observation = excluded.observation`,
        )
        .run(project, phase, generation, rule.id, dueAt, now, observation);
      if (!activation) continue;
      for (const task of allTasks(tx, project)) {
        const state = queueTaskState(tx, project, task.id);
        if (
          task.archivedAtMs !== null ||
          !rule.statuses.includes(task.status) ||
          !state.enrolled ||
          state.generation !== state.verifiedGeneration
        )
          continue;
        const pending = tx.db
          .prepare(
            `SELECT 1 FROM task_queue_occurrences
          WHERE project_id = ? AND task_id = ? AND phase = 'live' AND generation = ?
            AND rule_id = ? AND status_generation = ? AND state = 'pending'`,
          )
          .get(project, task.id, generation, rule.id, state.generation);
        const overlap = Boolean(
          pending ||
          activeQueueAttempt(tx, project, task.id) ||
          this.runtime.activeTask(project, task.id),
        );
        appendQueueOccurrence(
          tx,
          task,
          policy,
          activation,
          rule,
          `slot:${dueAt}`,
          state.generation,
          dueAt,
          randomUUID(),
          overlap,
        );
      }
    }
  }

  private prepare(
    tx: TaskTransaction,
    project: string,
    selected: QueueRow,
    now: number,
  ): QueueAttempt | null {
    const current = this.rows(tx, project, now).find((row) => row.state === "eligible");
    if (
      current?.taskId !== selected.taskId ||
      current.agentId === undefined ||
      current.agentId !== selected.agentId ||
      current.occurrenceId !== selected.occurrenceId ||
      current.occurrenceId === undefined
    )
      return null;
    const { activation } = queueProject(tx, project);
    const task = tx.get(project, current.taskId);
    const agent = tx.getAgent(project, current.agentId);
    if (!activation || !task || !agent) return null;
    const state = queueTaskState(tx, project, task.id);
    const occurrence = pendingQueueOccurrence(
      tx,
      project,
      task.id,
      activation.epoch,
      state.generation,
    );
    if (!occurrence || occurrence.id !== current.occurrenceId) return null;
    const runId = randomUUID();
    tx.insertRun({
      projectId: project,
      runId,
      taskId: task.id,
      agentId: agent.id,
      agentRevision: agent.revision,
      fromStatus: task.status,
      onDoneTo: agent.onDone.find(({ from }) => from === task.status)?.to ?? null,
      requestKey: null,
      sessionId: null,
      createdAt: new Date(now).toISOString(),
      onDoneConsumedAt: null,
    });
    tx.db
      .prepare(
        `INSERT INTO task_queue_attempts
      (run_id, occurrence_id, project_id, task_id, epoch, rule_id, root, task_status, agent_id, owner, request, state)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'prepared')`,
      )
      .run(
        runId,
        occurrence.id,
        project,
        task.id,
        activation.epoch,
        occurrence.ruleId,
        occurrence.root,
        task.status,
        agent.id,
        activation.owner,
        JSON.stringify({ agent, prompt: this.runtime.prompt(task, agent) }),
      );
    tx.db
      .prepare("UPDATE task_queue_occurrences SET state = 'taken' WHERE id = ?")
      .run(occurrence.id);
    return {
      runId,
      occurrenceId: occurrence.id,
      project,
      taskId: task.id,
      epoch: activation.epoch,
      ruleId: occurrence.ruleId,
      root: occurrence.root,
      agentId: agent.id,
      state: "prepared",
      sessionId: null,
      grantVerifier: null,
      grantLaunch: null,
      originalLaunch: null,
    };
  }

  private async launch(attempt: QueueAttempt): Promise<void> {
    if (this.stopped) return;
    const request = await this.transact(false, null, (tx) => queueSpawnSnapshot(tx, attempt.runId));
    if (!request) return;
    const result = await this.runtime.launch(attempt, request.agent, request.prompt);
    if (result.status === "owned") return;
    await this.transact(false, undefined, (tx) => {
      const refunded = tx.db
        .prepare(
          `UPDATE task_queue_attempts SET state = 'refunded'
        WHERE run_id = ? AND state = 'prepared' RETURNING occurrence_id`,
        )
        .get(attempt.runId);
      if (refunded) {
        const failures = tx.db
          .prepare(
            `SELECT COUNT(*) AS n FROM task_queue_attempts
          WHERE occurrence_id = ? AND state = 'refunded'`,
          )
          .get(attempt.occurrenceId)?.n;
        const backoff = 5_000 * 2 ** Math.min(4, Math.max(0, Number(failures) - 1));
        tx.db
          .prepare(
            `UPDATE task_queue_occurrences SET state = 'pending', retry_after = ?, blocker = ?
          WHERE id = ?`,
          )
          .run(
            Math.max(this.now() + backoff, result.nextAt ?? 0),
            result.reason,
            attempt.occurrenceId,
          );
      }
    });
  }

  async tick(): Promise<void> {
    if (this.stopped) return;
    const projects = await this.transact(false, [], (tx) =>
      tx.db
        .prepare(
          `SELECT project_id AS id
      FROM task_queue_projects WHERE policy IS NOT NULL ORDER BY project_id`,
        )
        .all()
        .map(({ id }) => String(id)),
    );
    if (projects.length > 0) await this.runtime.refresh?.();
    for (const project of projects) {
      try {
        await this.tickProject(project);
      } catch (error) {
        this.runtime.error(error);
      }
    }
  }

  private async tickProject(project: string): Promise<void> {
    if (this.stopped || !this.deps.hasProject(project)) return;
    const decision = await this.transact(false, null, (tx) => {
      const { policy, activation } = queueProject(tx, project);
      if (!policy) return null;
      const now = this.now();
      const live =
        activation && this.validActivation(tx, project, activation, policy) ? activation : null;
      if (!live && activation) retire(tx, project, activation.epoch);
      this.produce(tx, project, policy, null, now);
      if (!live) return null;
      this.produce(tx, project, policy, live, now);
      const prepared = projectQueueAttempts(tx, project).find(({ state }) => state === "prepared");
      if (prepared) return { prepared, selected: null };
      const pending = tx.db
        .prepare(
          `SELECT 1 FROM task_queue_occurrences
          WHERE project_id = ? AND phase = 'live' AND state = 'pending' AND generation = ? AND due_at <= ?
            AND (retry_after IS NULL OR retry_after <= ?)
          LIMIT 1`,
        )
        .get(project, live.epoch, now, now);
      if (!pending) return null;
      for (const row of this.rows(tx, project, now)) {
        if (row.reason === "budget" && row.occurrenceId !== undefined)
          tx.db
            .prepare("UPDATE task_queue_occurrences SET state = 'budget' WHERE id = ?")
            .run(row.occurrenceId);
        if (row.state === "eligible" && row.occurrenceId !== undefined)
          return { prepared: null, selected: row };
      }
      return null;
    });
    if (decision?.prepared) {
      const prepared = decision.prepared;
      await this.runtime.withAgent(project, prepared.agentId, () => this.launch(prepared));
    } else if (decision?.selected.agentId) {
      const selected = decision.selected;
      await this.runtime.withAgent(project, decision.selected.agentId, async () => {
        const attempt = await this.transact(false, null, (tx) =>
          this.prepare(tx, project, selected, this.now()),
        );
        if (attempt) await this.launch(attempt);
      });
    }
  }

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    this.timer = setInterval(() => {
      if (!this.activeTick)
        this.activeTick = this.tick()
          .catch((error: unknown) => this.runtime.error(error))
          .finally(() => {
            this.activeTick = undefined;
          });
    }, 1_000);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    this.timer = undefined;
    await this.activeTick;
  }
}
