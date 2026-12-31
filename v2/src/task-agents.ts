import { randomUUID } from "node:crypto";
import {
  queueAgentReferenced,
  queueAgentReservations,
  queueAttempt,
  recordQueueEdge,
  verifyQueueStatus,
} from "./task-queue-store.js";
import { z } from "zod";
import { createConcurrencyGate, type ConcurrencyGate } from "./concurrency-gate.js";
import { logSpurEvent } from "./event-log.js";
import {
  listArchivedSessions,
  listSessions,
  readArchivedSession,
  readSession,
} from "./metadata.js";
import { PROMPT_PLACEHOLDER_RE, renderSpawnPrompt } from "./prompt-template.js";
import type {
  AgentDefinitionInput,
  StoredAgentDefinition,
  Task,
  TaskJournalEvent,
  TaskRun,
  TaskTransaction,
} from "./task-store.js";
import {
  assertTaskProject,
  effectiveStatusSet,
  idSchema,
  invalidAgent,
  parseBody,
  revisionSchema,
  TaskError,
  taskNotFoundError,
  taskStatusPatch,
  transactTasks,
  type TaskServiceDeps,
} from "./tasks.js";
import {
  AGENT_NAMES,
  isTerminalSessionStatus,
  type SessionRecord,
  type SessionView,
  type SpawnSessionRequest,
  type SpawnSessionResponse,
} from "./types.js";

const MAX_AGENT_DEFINITIONS = 100;
const AGENT_PROMPT_PLACEHOLDERS = [
  "project",
  "taskId",
  "taskTitle",
  "taskStatus",
  "taskDescription",
] as const;
/** Birth keys of run spawns: spawnFromRequest namespaces an idempotencyKey under "api:". */
const RUN_BIRTH_PREFIX = "api:task-run:";
const RUN_BIRTH_KEY = /^api:task-run:([a-zA-Z0-9_-]{1,64}):([0-9a-f-]{36})$/;

export function taskAgentPrompt(task: Task, agent: StoredAgentDefinition): string {
  return renderSpawnPrompt(agent.prompt, {
    project: task.projectId,
    taskId: task.id,
    taskTitle: task.title,
    taskStatus: task.status,
    taskDescription: task.description,
  });
}

export interface AgentDefinitionView extends StoredAgentDefinition {
  project: string;
}

export interface TaskRunView {
  project: string;
  runId: string;
  taskId: string;
  agentId: string;
  agentRevision: number;
  fromStatus: string;
  onDoneTo: string | null;
  requestKey: string | null;
  sessionId: string | null;
  createdAt: string;
}

export interface TaskRunResult {
  run: TaskRunView;
  session: SpawnSessionResponse;
  replayed?: true;
}

export interface TaskAgentServiceDeps extends TaskServiceDeps {
  spawn: (request: SpawnSessionRequest) => Promise<SpawnSessionResponse>;
  /** The session an earlier spawn with this idempotencyKey created, if any. */
  findSpawn: (project: string, idempotencyKey: string) => SessionRecord | undefined;
  getSession: (sessionId: string) => Promise<SessionView>;
}

const putSchema = z
  .object({
    expectedRevision: revisionSchema.min(0),
    name: z
      .string()
      .max(64)
      .refine((value) => value.trim().length > 0, "must be 1..64 non-blank characters"),
    runtime: z.enum(AGENT_NAMES),
    model: z.string().min(1).max(128).regex(/^\S+$/, "must not contain whitespace").optional(),
    mode: z.string().min(1).max(64).optional(),
    prompt: z.string().min(1).max(20_000),
    readOnly: z.boolean().optional(),
    maxCopies: z.number().int().min(1).max(50).optional(),
    onDone: z
      .array(z.object({ from: z.string().min(1), to: z.string().min(1) }).strict())
      .max(50)
      .optional(),
  })
  .strict();
const runSchema = z
  .object({
    agent: idSchema,
    idempotencyKey: z
      .string()
      .min(1)
      .max(128)
      .refine(
        (value) => ![...value].some((char) => char <= "\u001f" || char === "\u007f"),
        "must not contain control characters",
      )
      .optional(),
  })
  .strict();

function agentView(project: string, agent: StoredAgentDefinition): AgentDefinitionView {
  return { project, ...agent };
}

function runView(run: TaskRun): TaskRunView {
  return {
    project: run.projectId,
    runId: run.runId,
    taskId: run.taskId,
    agentId: run.agentId,
    agentRevision: run.agentRevision,
    fromStatus: run.fromStatus,
    onDoneTo: run.onDoneTo,
    requestKey: run.requestKey,
    sessionId: run.sessionId,
    createdAt: run.createdAt,
  };
}

function runIdempotencyKey(agentId: string, runId: string): string {
  return `task-run:${agentId}:${runId}`;
}

function agentNotFound(project: string, agentId: string): TaskError {
  return new TaskError({
    code: "agent_not_found",
    project,
    agentId,
    error: `Agent ${agentId} not found in project "${project}"`,
  });
}

function assertPrompt(prompt: string): void {
  const allowed: readonly string[] = AGENT_PROMPT_PLACEHOLDERS;
  for (const [match, key] of prompt.matchAll(PROMPT_PLACEHOLDER_RE)) {
    if (key === undefined || !allowed.includes(key)) {
      invalidAgent(`prompt: unknown placeholder ${match}; allowed: ${allowed.join(", ")}`);
    }
  }
}

function assertOnDone(tx: TaskTransaction, project: string, input: AgentDefinitionInput): void {
  const known = new Set(effectiveStatusSet(tx, project).statuses.map((status) => status.id));
  const froms = new Set<string>();
  for (const { from, to } of input.onDone) {
    for (const status of [from, to]) {
      if (!known.has(status)) invalidAgent(`onDone: status "${status}" is not in the status set`);
    }
    if (from === to) invalidAgent(`onDone: rule "${from}" moves to itself`);
    if (froms.has(from)) invalidAgent(`onDone: duplicate from status "${from}"`);
    froms.add(from);
  }
}

function readAnySession(dataDir: string, sessionId: string): SessionRecord | null {
  return readSession(dataDir, sessionId) ?? readArchivedSession(dataDir, sessionId);
}

/** First session of a handoff chain: follows handoffSourceId through live and archived records. */
function runRootOf(
  dataDir: string,
  record: SessionRecord,
): { id: string; birthKey: string | undefined } {
  const seen = new Set([record.id]);
  let current = record;
  while (current.handoffSourceId !== undefined && !seen.has(current.handoffSourceId)) {
    const source = readAnySession(dataDir, current.handoffSourceId);
    if (!source) return { id: current.handoffSourceId, birthKey: undefined };
    seen.add(source.id);
    current = source;
  }
  return { id: current.id, birthKey: current.triggerBirthKey };
}

function parseRunBirthKey(key: string | undefined): { agentId: string; runId: string } | null {
  const match = key === undefined ? null : RUN_BIRTH_KEY.exec(key);
  return match?.[1] && match[2] ? { agentId: match[1], runId: match[2] } : null;
}

/** Live copies of an agent: non-terminal sessions whose root is one of its runs. Sorted ids. */
export function activeTaskAgentRoots(
  dataDir: string,
  project: string,
  agentId: string,
  runSessions: ReadonlySet<string>,
): Map<string, string> {
  const prefix = `${RUN_BIRTH_PREFIX}${agentId}:`;
  const copies = listSessions(dataDir, [project])
    .filter((session) => !isTerminalSessionStatus(session.status))
    .flatMap((session) => {
      const root = runRootOf(dataDir, session);
      return runSessions.has(root.id) || (root.birthKey?.startsWith(prefix) ?? false)
        ? [[root.id, session.id] as const]
        : [];
    })
    .sort(([, left], [, right]) => left.localeCompare(right));
  return new Map(copies);
}

/** What a completed session means for ON DONE; read before the store transaction. */
export interface RunCompletion {
  sessionId: string;
  rootId: string;
  agentLaunchId?: string;
  birth: { agentId: string; runId: string } | null;
  /** True when a live or archived successor names this session as its handoff source. */
  handedOff: () => boolean;
}

export function describeRunCompletion(
  dataDir: string,
  project: string,
  sessionId: string,
): RunCompletion | undefined {
  const record = readAnySession(dataDir, sessionId);
  if (!record) return undefined;
  const root = runRootOf(dataDir, record);
  return {
    sessionId,
    rootId: root.id,
    ...(record.agentLaunchId === undefined ? {} : { agentLaunchId: record.agentLaunchId }),
    birth: parseRunBirthKey(root.birthKey),
    handedOff: () => {
      const isSuccessor = (session: SessionRecord) => session.handoffSourceId === sessionId;
      return (
        listSessions(dataDir, [project]).some(isSuccessor) ||
        listArchivedSessions(dataDir, () => true, new Set([project])).some(isSuccessor)
      );
    },
  };
}

export type RunCompletionOutcome =
  | {
      kind: "moved";
      taskId: string;
      sessionId: string;
      runId: string;
      details: Extract<TaskJournalEvent, { kind: "status_changed" }>["details"];
    }
  | {
      kind: "skipped";
      taskId: string;
      sessionId: string;
      runId: string;
      agentId: string;
      reason: "handed_off" | "status_changed" | "status_missing";
    };

/** The run whose root session is the completion's root; binds it by birth key when unbound. */
function findCompletedRun(
  tx: TaskTransaction,
  project: string,
  completion: RunCompletion,
): TaskRun | null {
  const bound = tx.getRunBySession(project, completion.rootId);
  if (bound || !completion.birth) return bound;
  const run = tx.getRun(project, completion.birth.runId);
  if (
    run?.agentId !== completion.birth.agentId ||
    run.sessionId !== null ||
    !tx.setRunSession(project, run.runId, completion.rootId)
  ) {
    return null;
  }
  return { ...run, sessionId: completion.rootId };
}

/**
 * ON DONE for one fresh completion edge, inside the edge projection transaction. Moves the task
 * from the run's start status to its rule target only while the task is still in that status.
 */
export function applyRunCompletion(
  tx: TaskTransaction,
  project: string,
  taskId: string,
  completion: RunCompletion,
  now: string,
): RunCompletionOutcome | undefined {
  const run = findCompletedRun(tx, project, completion);
  if (!run || run.taskId !== taskId || run.onDoneTo === null) return undefined;
  const to = run.onDoneTo;
  const skip = (reason: "handed_off" | "status_changed" | "status_missing") => ({
    kind: "skipped" as const,
    taskId,
    sessionId: completion.sessionId,
    runId: run.runId,
    agentId: run.agentId,
    reason,
  });
  if (completion.handedOff()) return skip("handed_off");
  // Once per run: a reopened run session completing again never re-evaluates.
  if (!tx.consumeRunOnDone(project, run.runId, now)) return undefined;
  const task = tx.get(project, taskId);
  if (!task) throw taskNotFoundError(project, taskId);
  if (task.status !== run.fromStatus) return skip("status_changed");
  const set = effectiveStatusSet(tx, project);
  if (!set.statuses.some((status) => status.id === to)) return skip("status_missing");
  const written = tx.update(project, taskId, task.revision, taskStatusPatch(to, set), now);
  if (written.status === "conflict") throw new Error(`Task ${taskId} changed inside ON DONE`);
  const details = {
    revision: written.task.revision,
    from: task.status,
    to,
    final: set.finalStatuses.includes(to),
    cause: "on_done" as const,
    agentId: run.agentId,
  };
  tx.appendJournal(
    project,
    taskId,
    { kind: "status_changed", sessionId: completion.sessionId, details },
    now,
  );
  const attempt = queueAttempt(tx, run.runId);
  const verified =
    attempt?.state === "owned" &&
    attempt.sessionId === completion.sessionId &&
    attempt.originalLaunch !== null &&
    attempt.originalLaunch === completion.agentLaunchId;
  if (verified) verifyQueueStatus(tx, written.task);
  recordQueueEdge(tx, written.task, "status_entry", now, verified ? attempt.root : null);
  return { kind: "moved", taskId, sessionId: completion.sessionId, runId: run.runId, details };
}

export function logRunCompletion(
  dataDir: string,
  project: string,
  outcome: RunCompletionOutcome,
): void {
  if (outcome.kind === "moved") {
    const { taskId, details, sessionId, runId } = outcome;
    logSpurEvent(dataDir, {
      event: "task.status_changed",
      level: "info",
      projectId: project,
      details: { taskId, ...details, sessionId, runId },
    });
    return;
  }
  const { taskId, sessionId, runId, agentId, reason } = outcome;
  logSpurEvent(dataDir, {
    event: "task.run.on_done_skipped",
    level: "info",
    projectId: project,
    details: { taskId, agentId, runId, sessionId, reason },
  });
}

/** Owns agent definitions and manual runs. Persistence stays in task-store.ts. */
export class TaskAgentService {
  private readonly deps: TaskAgentServiceDeps;
  private readonly gates = new Map<string, { gate: ConcurrencyGate; users: number }>();

  constructor(deps: TaskAgentServiceDeps) {
    this.deps = deps;
  }

  async list(project: string): Promise<{ project: string; agents: AgentDefinitionView[] }> {
    assertTaskProject(this.deps, project);
    const agents = await this.transact(false, [], (tx) => tx.listAgents(project));
    return { project, agents: agents.map((agent) => agentView(project, agent)) };
  }

  async get(project: string, agentId: string): Promise<{ agent: AgentDefinitionView }> {
    assertTaskProject(this.deps, project);
    const agent = await this.transact(false, null, (tx) => tx.getAgent(project, agentId));
    if (!agent) throw agentNotFound(project, agentId);
    return { agent: agentView(project, agent) };
  }

  /** Replaces the whole definition; created is true for expectedRevision 0. */
  async put(
    project: string,
    agentId: string,
    body: unknown,
  ): Promise<{ created: boolean; agent: AgentDefinitionView }> {
    assertTaskProject(this.deps, project);
    if (!idSchema.safeParse(agentId).success) {
      invalidAgent("id: must match ^[a-zA-Z0-9_-]{1,64}$");
    }
    const request = parseBody(putSchema, body, "invalid_agent");
    const input: AgentDefinitionInput = {
      name: request.name,
      runtime: request.runtime,
      ...(request.model !== undefined ? { model: request.model } : {}),
      ...(request.mode !== undefined ? { mode: request.mode } : {}),
      prompt: request.prompt,
      readOnly: request.readOnly ?? false,
      maxCopies: request.maxCopies ?? 1,
      onDone: request.onDone ?? [],
    };
    assertPrompt(input.prompt);
    const now = new Date().toISOString();
    const agent = await this.transact(true, undefined, (tx) => {
      const current = tx.getAgent(project, agentId);
      const revision = current?.revision ?? 0;
      if (revision !== request.expectedRevision) throw this.revisionConflict(agentId, revision);
      if (!current && tx.listAgents(project).length >= MAX_AGENT_DEFINITIONS) {
        invalidAgent(`id: project already has ${MAX_AGENT_DEFINITIONS} agents`);
      }
      assertOnDone(tx, project, input);
      const written = tx.putAgent(project, agentId, revision, input, now);
      if (written.status === "conflict") throw this.revisionConflict(agentId, revision);
      return written.agent;
    });
    this.log(project, "task.agent.saved", { agentId, revision: agent.revision });
    return { created: agent.revision === 1, agent: agentView(project, agent) };
  }

  async delete(
    project: string,
    agentId: string,
    params: URLSearchParams,
  ): Promise<{ project: string; id: string; deleted: true }> {
    assertTaskProject(this.deps, project);
    const raw = params.getAll("expectedRevision");
    const [first] = raw;
    if (raw.length !== 1 || first === undefined || !/^[1-9][0-9]{0,14}$/.test(first)) {
      invalidAgent("expectedRevision: must be one positive integer");
    }
    const expectedRevision = Number(first);
    const found = await this.transact(false, false, (tx) => {
      const current = tx.getAgent(project, agentId);
      if (!current) return false;
      if (queueAgentReferenced(tx, project, agentId))
        throw new TaskError({
          code: "queue_conflict",
          error: `Agent ${agentId} is referenced by the task queue`,
        });
      if (!tx.deleteAgent(project, agentId, expectedRevision)) {
        throw this.revisionConflict(agentId, current.revision);
      }
      return true;
    });
    if (!found) throw agentNotFound(project, agentId);
    this.log(project, "task.agent.deleted", { agentId, revision: expectedRevision });
    return { project, id: agentId, deleted: true };
  }

  /** Starts one task session from a definition; serialized per (project, agent). */
  async run(project: string, taskId: string, body: unknown): Promise<TaskRunResult> {
    assertTaskProject(this.deps, project);
    const request = parseBody(runSchema, body, "invalid_agent");
    const agentId = request.agent;
    return this.withAgent(project, agentId, () =>
      this.runOnce(project, taskId, agentId, request.idempotencyKey ?? null),
    );
  }

  async withAgent<T>(project: string, agentId: string, fn: () => Promise<T>): Promise<T> {
    const key = `${project}\0${agentId}`;
    const entry = this.gates.get(key) ?? { gate: createConcurrencyGate(1), users: 0 };
    this.gates.set(key, entry);
    entry.users += 1;
    try {
      return await entry.gate.run(fn);
    } finally {
      entry.users -= 1;
      if (entry.users === 0) this.gates.delete(key);
    }
  }

  /** Per (project, agent) gates holding a run or a waiter. Test seam. */
  get activeGates(): number {
    return this.gates.size;
  }

  private async runOnce(
    project: string,
    taskId: string,
    agentId: string,
    requestKey: string | null,
  ): Promise<TaskRunResult> {
    const dataDir = this.deps.getDataDir();
    const loaded = await this.transact(false, null, (tx) => {
      const task = tx.get(project, taskId);
      if (!task) return null;
      const existing = requestKey === null ? null : tx.getRunByRequestKey(project, requestKey);
      if (existing) this.assertSameRun(existing, taskId, agentId);
      return { existing };
    });
    if (!loaded) throw taskNotFoundError(project, taskId);
    if (loaded.existing) {
      const replayed = await this.replay(dataDir, project, loaded.existing);
      if (replayed) return replayed;
    }
    const { run, task, agent } = await this.transact(true, undefined, (tx) =>
      this.prepareRun(tx, dataDir, project, taskId, agentId, requestKey),
    );
    const prompt = taskAgentPrompt(task, agent);
    const session = await this.deps.spawn({
      project,
      taskId,
      agent: agent.runtime,
      ...(agent.model !== undefined ? { model: agent.model } : {}),
      ...(agent.mode !== undefined ? { mode: agent.mode } : {}),
      ...(agent.readOnly ? { restrictWrites: true } : {}),
      prompt,
      idempotencyKey: runIdempotencyKey(agentId, run.runId),
    });
    const sessionIdPersisted = await this.bindRunSession(project, run, session.id);
    this.log(project, "task.run.started", {
      taskId,
      agentId,
      runId: run.runId,
      sessionId: session.id,
      fromStatus: run.fromStatus,
      sessionIdPersisted,
    });
    return {
      run: runView({ ...run, sessionId: sessionIdPersisted ? session.id : run.sessionId }),
      session,
    };
  }

  /**
   * A keyed run whose spawn was accepted: its live session replays; an archived or deleted one
   * conflicts. Undefined when no spawn was ever accepted, so the run may start again.
   */
  private async replay(
    dataDir: string,
    project: string,
    existing: TaskRun,
  ): Promise<TaskRunResult | undefined> {
    const key = runIdempotencyKey(existing.agentId, existing.runId);
    const born = this.deps.findSpawn(project, key);
    if (born) {
      const persisted =
        existing.sessionId !== null || (await this.bindRunSession(project, existing, born.id));
      return {
        run: runView({ ...existing, sessionId: persisted ? born.id : null }),
        session: await this.deps.getSession(born.id),
        replayed: true,
      };
    }
    const gone =
      existing.sessionId ??
      listArchivedSessions(dataDir, () => true, new Set([project])).find(
        (session) => session.triggerBirthKey === `api:${key}`,
      )?.id;
    if (gone === undefined) return undefined;
    if (existing.sessionId === null) await this.bindRunSession(project, existing, gone);
    throw new TaskError({
      code: "run_key_conflict",
      runId: existing.runId,
      error: `idempotencyKey already started run ${existing.runId}; its session ${gone} is archived or deleted, use a new key`,
    });
  }

  /**
   * Admits the run against the copy limit and inserts it, or refreshes the snapshot of a keyed run
   * no spawn accepted, all from the definition read in this transaction; the caller spawns from
   * the same values.
   */
  private prepareRun(
    tx: TaskTransaction,
    dataDir: string,
    project: string,
    taskId: string,
    agentId: string,
    requestKey: string | null,
  ): { run: TaskRun; task: Task; agent: StoredAgentDefinition } {
    const task = tx.get(project, taskId);
    if (!task) throw taskNotFoundError(project, taskId);
    const agent = tx.getAgent(project, agentId);
    if (!agent) throw agentNotFound(project, agentId);
    const roots = activeTaskAgentRoots(
      dataDir,
      project,
      agentId,
      new Set(tx.runSessionIds(project, agentId)),
    );
    const sessions = [
      ...roots.values(),
      ...queueAgentReservations(tx, project, agentId, new Set(roots.keys())),
    ].sort();
    if (sessions.length >= agent.maxCopies) {
      throw new TaskError({
        code: "copy_limit_reached",
        agent: agentId,
        limit: agent.maxCopies,
        sessions,
        error: `Agent ${agentId} has ${sessions.length} of ${agent.maxCopies} live copies`,
      });
    }
    const snapshot = {
      agentRevision: agent.revision,
      fromStatus: task.status,
      onDoneTo: agent.onDone.find((rule) => rule.from === task.status)?.to ?? null,
    };
    const existing = requestKey === null ? null : tx.getRunByRequestKey(project, requestKey);
    if (existing) {
      this.assertSameRun(existing, taskId, agentId);
      if (!tx.refreshRun(project, existing.runId, snapshot)) {
        throw new Error(`Run ${existing.runId} was accepted while preparing a retry`);
      }
      return { run: { ...existing, ...snapshot }, task, agent };
    }
    const run: TaskRun = {
      projectId: project,
      runId: randomUUID(),
      taskId,
      agentId,
      ...snapshot,
      requestKey,
      sessionId: null,
      createdAt: new Date().toISOString(),
      onDoneConsumedAt: null,
    };
    tx.insertRun(run);
    return { run, task, agent };
  }

  /** Records the root session; a failed write leaves it to the birth-key fallback. */
  private async bindRunSession(project: string, run: TaskRun, sessionId: string): Promise<boolean> {
    try {
      return await this.transact(true, undefined, (tx) =>
        tx.setRunSession(project, run.runId, sessionId),
      );
    } catch {
      return false;
    }
  }

  private assertSameRun(run: TaskRun, taskId: string, agentId: string): void {
    if (run.taskId !== taskId || run.agentId !== agentId) {
      throw new TaskError({
        code: "run_key_conflict",
        runId: run.runId,
        error: `idempotencyKey already started run ${run.runId} for task ${run.taskId} with agent ${run.agentId}`,
      });
    }
  }

  private revisionConflict(agentId: string, revision: number): TaskError {
    return new TaskError({
      code: "revision_conflict",
      revision,
      error: `Agent ${agentId} is at revision ${revision}`,
    });
  }

  private log(project: string, event: string, details: Record<string, unknown>): void {
    logSpurEvent(this.deps.getDataDir(), { event, level: "info", projectId: project, details });
  }

  private transact<T>(
    create: boolean,
    empty: T | undefined,
    fn: (tx: TaskTransaction) => T,
  ): Promise<T> {
    return transactTasks(this.deps.getDataDir(), create, empty, fn);
  }
}
