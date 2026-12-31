import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished } from "vitest";
import { eventLogPath } from "../../src/event-log.js";
import { archiveSessions, listSessions, readSession, writeSession } from "../../src/metadata.js";
import {
  applyRunCompletion,
  describeRunCompletion,
  TaskAgentService,
} from "../../src/task-agents.js";
import * as taskStore from "../../src/task-store.js";
import {
  runTaskTransaction,
  TaskError,
  TaskService,
  type TaskErrorPayload,
} from "../../src/tasks.js";
import type {
  SessionRecord,
  SessionView,
  SpawnSessionRequest,
  SpawnSessionResponse,
} from "../../src/types.js";
import { createTempDir } from "../helpers/common.js";

let clock = Date.parse("2026-01-01T00:00:00.000Z");

function rec(id: string, overrides: Partial<SessionRecord> = {}): SessionRecord {
  clock += 1000;
  const at = new Date(clock).toISOString();
  return {
    id,
    project: "api",
    agent: "claude",
    prompt: `prompt of ${id}`,
    branch: "main",
    worktree: false,
    worktreePath: "/tmp/spur-task-agents",
    tmuxSession: id,
    launchCommand: "claude",
    status: "running",
    createdAt: at,
    updatedAt: at,
    ...overrides,
  };
}

/** A keyed spawn's birth fields; metadata keeps the key only with its request fingerprint. */
function born(
  idempotencyKey: string,
): Pick<SessionRecord, "triggerBirthKey" | "triggerBirthRequest"> {
  return {
    triggerBirthKey: `api:${idempotencyKey}`,
    triggerBirthRequest: { project: "api", prompt: "fingerprint" },
  };
}

function view(id: string): SpawnSessionResponse {
  return { id } as unknown as SpawnSessionResponse;
}

async function setup() {
  const dataDir = await createTempDir("spur-task-agents-");
  const spawned: SpawnSessionRequest[] = [];
  let sessionSeq = 0;
  const hooks: {
    beforeReturn?: () => void | Promise<void>;
    fail?: Error;
    onFindSpawn?: () => void;
  } = {};
  const deps = {
    hasProject: (project: string) => project === "api",
    getDataDir: () => dataDir,
    spawn: async (request: SpawnSessionRequest): Promise<SpawnSessionResponse> => {
      spawned.push(request);
      if (hooks.fail) throw hooks.fail;
      sessionSeq += 1;
      const id = `api-s${sessionSeq}`;
      writeSession(
        dataDir,
        rec(id, {
          ...(request.taskId !== undefined ? { taskId: request.taskId } : {}),
          ...born(request.idempotencyKey ?? ""),
        }),
      );
      await hooks.beforeReturn?.();
      return view(id);
    },
    findSpawn: (_project: string, key: string) => {
      hooks.onFindSpawn?.();
      return listSessions(dataDir).find((session) => session.triggerBirthKey === `api:${key}`);
    },
    getSession: async (id: string): Promise<SessionView> => view(id),
  };
  const agents = new TaskAgentService(deps);
  const tasks = new TaskService(deps);
  const events = (name: string) => {
    try {
      return readFileSync(eventLogPath(dataDir), "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { event: string; details: Record<string, unknown> })
        .filter((entry) => entry.event === name);
    } catch {
      return [];
    }
  };
  const holdLock = () => {
    const raw = new DatabaseSync(join(dataDir, "tasks.sqlite"));
    raw.exec("PRAGMA busy_timeout = 0");
    raw.exec("BEGIN IMMEDIATE");
    let held = true;
    const release = () => {
      if (!held) return;
      held = false;
      raw.exec("ROLLBACK");
      raw.close();
    };
    onTestFinished(release);
    return release;
  };
  const tx = <T>(fn: (tx: taskStore.TaskTransaction) => T): T =>
    runTaskTransaction(taskStore, dataDir, fn);
  return { dataDir, agents, tasks, spawned, hooks, events, holdLock, tx };
}

async function failure(promise: Promise<unknown>): Promise<TaskError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof TaskError) return error;
    throw error;
  }
  throw new Error("expected TaskError");
}

async function expectError(
  promise: Promise<unknown>,
  statusCode: number,
  payload: Partial<TaskErrorPayload>,
): Promise<void> {
  const error = await failure(promise);
  expect(error.statusCode).toBe(statusCode);
  expect(error.payload).toMatchObject(payload);
}

const definition = {
  expectedRevision: 0,
  name: "Developer",
  runtime: "codex",
  model: "gpt-x",
  mode: "manager",
  prompt: "{{project}}#{{taskId}} {{ taskTitle }} [{{taskStatus}}] {{taskDescription}}",
  readOnly: true,
  maxCopies: 1,
  onDone: [{ from: "in_progress", to: "review" }],
};

async function taskIn(
  tasks: TaskService,
  status: string,
  title = "Fix login",
): Promise<{ id: string }> {
  const { task } = await tasks.create({ project: "api", title, description: "Details" });
  if (status !== task.status) {
    await tasks.changeStatus("api", task.id, { expectedRevision: 1, status });
  }
  return { id: task.id };
}

it("AC2 creates, replaces, lists, reads and deletes definitions under revision CAS", async () => {
  const { agents, events } = await setup();
  expect(await agents.list("api")).toEqual({ project: "api", agents: [] });
  const created = await agents.put("api", "dev", definition);
  expect(created).toMatchObject({
    created: true,
    agent: {
      project: "api",
      id: "dev",
      revision: 1,
      name: "Developer",
      runtime: "codex",
      model: "gpt-x",
      mode: "manager",
      readOnly: true,
      maxCopies: 1,
      onDone: [{ from: "in_progress", to: "review" }],
    },
  });
  await expectError(agents.put("api", "dev", definition), 409, {
    code: "revision_conflict",
    revision: 1,
  });
  const replaced = await agents.put("api", "dev", {
    expectedRevision: 1,
    name: "Dev",
    runtime: "claude",
    prompt: "Plain",
  });
  expect(replaced.created).toBe(false);
  expect(replaced.agent).toEqual({
    project: "api",
    id: "dev",
    revision: 2,
    name: "Dev",
    runtime: "claude",
    prompt: "Plain",
    readOnly: false,
    maxCopies: 1,
    onDone: [],
    createdAt: created.agent.createdAt,
    updatedAt: replaced.agent.updatedAt,
  });
  expect((await agents.get("api", "dev")).agent).toEqual(replaced.agent);
  expect((await agents.list("api")).agents.map((agent) => agent.id)).toEqual(["dev"]);
  await expectError(agents.get("api", "nope"), 404, { code: "agent_not_found", agentId: "nope" });
  await expectError(agents.get("web", "dev"), 404, { code: "project_not_found" });
  await expectError(agents.delete("api", "dev", new URLSearchParams("expectedRevision=1")), 409, {
    code: "revision_conflict",
    revision: 2,
  });
  await expectError(agents.delete("api", "dev", new URLSearchParams()), 400, {
    code: "invalid_agent",
  });
  expect(await agents.delete("api", "dev", new URLSearchParams("expectedRevision=2"))).toEqual({
    project: "api",
    id: "dev",
    deleted: true,
  });
  await expectError(agents.delete("api", "dev", new URLSearchParams("expectedRevision=2")), 404, {
    code: "agent_not_found",
  });
  expect(events("task.agent.saved").map((entry) => entry.details)).toEqual([
    { agentId: "dev", revision: 1 },
    { agentId: "dev", revision: 2 },
  ]);
  expect(events("task.agent.deleted").map((entry) => entry.details)).toEqual([
    { agentId: "dev", revision: 2 },
  ]);
});

it("AC2 rejects every invalid field with 400 invalid_agent naming the field", async () => {
  const { agents, dataDir } = await setup();
  const cases: [Record<string, unknown>, string][] = [
    [{ name: "  " }, "name:"],
    [{ name: "x".repeat(65) }, "name:"],
    [{ runtime: "gpt" }, "runtime:"],
    [{ model: "a b" }, "model:"],
    [{ model: "" }, "model:"],
    [{ mode: "" }, "mode:"],
    [{ prompt: "" }, "prompt:"],
    [{ prompt: "x".repeat(20_001) }, "prompt:"],
    [{ prompt: "Hi {{user}}" }, "prompt: unknown placeholder {{user}}"],
    [{ readOnly: "yes" }, "readOnly:"],
    [{ maxCopies: 0 }, "maxCopies:"],
    [{ maxCopies: 51 }, "maxCopies:"],
    [{ maxCopies: 1.5 }, "maxCopies:"],
    [{ onDone: [{ from: "todo", to: "nowhere" }] }, 'onDone: status "nowhere"'],
    [{ onDone: [{ from: "todo", to: "todo" }] }, "onDone: rule"],
    [
      {
        onDone: [
          { from: "todo", to: "done" },
          { from: "todo", to: "review" },
        ],
      },
      "onDone: duplicate",
    ],
    [{ onDone: [{ from: "todo", to: "done", extra: 1 }] }, "onDone.0:"],
    [{ triggers: [] }, "body:"],
    [{ expectedRevision: -1 }, "expectedRevision:"],
  ];
  for (const [patch, reason] of cases) {
    const error = await failure(agents.put("api", "dev", { ...definition, ...patch }));
    expect(error.statusCode, reason).toBe(400);
    expect(error.payload.code, reason).toBe("invalid_agent");
    expect(error.payload.code === "invalid_agent" && error.payload.reason, reason).toContain(
      reason,
    );
  }
  await expectError(agents.put("api", "bad id", definition), 400, {
    code: "invalid_agent",
    reason: "id: must match ^[a-zA-Z0-9_-]{1,64}$",
  });
  expect(runTaskTransaction(taskStore, dataDir, (tx) => tx.listAgents("api"))).toEqual([]);
});

it("AC2 caps a project at 100 definitions", async () => {
  const { agents } = await setup();
  for (let i = 0; i < 100; i += 1) {
    await agents.put("api", `a${i}`, { ...definition, onDone: [] });
  }
  await expectError(agents.put("api", "a100", definition), 400, { code: "invalid_agent" });
  expect(
    (await agents.put("api", "a1", { ...definition, expectedRevision: 1 })).agent.revision,
  ).toBe(2);
});

it("AC4 runs spawn with the definition's runtime, model, mode, write restriction, rendered prompt and run key", async () => {
  const { agents, tasks, spawned, events, tx } = await setup();
  await agents.put("api", "dev", definition);
  const task = await taskIn(tasks, "in_progress");
  const result = await agents.run("api", task.id, { agent: "dev" });
  const runId = result.run.runId;
  expect(runId).toMatch(/^[0-9a-f-]{36}$/);
  expect(spawned).toEqual([
    {
      project: "api",
      taskId: task.id,
      agent: "codex",
      model: "gpt-x",
      mode: "manager",
      restrictWrites: true,
      prompt: `api#${task.id} Fix login [in_progress] Details`,
      idempotencyKey: `task-run:dev:${runId}`,
    },
  ]);
  expect(result).toEqual({
    run: {
      project: "api",
      runId,
      taskId: task.id,
      agentId: "dev",
      agentRevision: 1,
      fromStatus: "in_progress",
      onDoneTo: "review",
      requestKey: null,
      sessionId: "api-s1",
      createdAt: result.run.createdAt,
    },
    session: { id: "api-s1" },
  });
  expect(tx((t) => t.getRun("api", runId))?.sessionId).toBe("api-s1");
  expect(events("task.run.started").map((entry) => entry.details)).toEqual([
    {
      taskId: task.id,
      agentId: "dev",
      runId,
      sessionId: "api-s1",
      fromStatus: "in_progress",
      sessionIdPersisted: true,
    },
  ]);

  await agents.put("api", "plain", { ...definition, readOnly: false, onDone: [] });
  const other = await taskIn(tasks, "todo");
  const plain = await agents.run("api", other.id, { agent: "plain" });
  expect(plain.run).toMatchObject({ fromStatus: "todo", onDoneTo: null });
  expect(spawned[1]).not.toHaveProperty("restrictWrites");
});

it("AC4 rejects unknown task, agent, project and malformed bodies; spawn errors propagate with no slot held", async () => {
  const { agents, tasks, hooks, spawned } = await setup();
  await expectError(agents.run("api", "1", { agent: "dev" }), 404, { code: "task_not_found" });
  const task = await taskIn(tasks, "in_progress");
  await expectError(agents.run("api", task.id, { agent: "dev" }), 404, {
    code: "agent_not_found",
  });
  await expectError(agents.run("web", task.id, { agent: "dev" }), 404, {
    code: "project_not_found",
  });
  await expectError(agents.run("api", task.id, {}), 400, { code: "invalid_agent" });
  await expectError(agents.run("api", task.id, { agent: "dev", idempotencyKey: "a\nb" }), 400, {
    code: "invalid_agent",
  });
  await agents.put("api", "dev", definition);
  await expectError(agents.run("api", "99", { agent: "dev" }), 404, { code: "task_not_found" });
  hooks.fail = new Error("spawn refused");
  await expect(agents.run("api", task.id, { agent: "dev" })).rejects.toThrow("spawn refused");
  delete hooks.fail;
  expect((await agents.run("api", task.id, { agent: "dev" })).session.id).toBe("api-s1");
  expect(spawned).toHaveLength(2);
  expect(agents.activeGates).toBe(0);
});

it("AC5 refuses a run at the copy limit while a copy is non-terminal, paused included", async () => {
  const { agents, tasks, dataDir } = await setup();
  await agents.put("api", "dev", { ...definition, maxCopies: 1 });
  const task = await taskIn(tasks, "in_progress");
  await agents.run("api", task.id, { agent: "dev" });
  const first = readSession(dataDir, "api-s1");
  if (!first) throw new Error("missing session");
  for (const status of ["running", "paused", "stopped", "errored"] as const) {
    writeSession(dataDir, { ...first, status });
    await expectError(agents.run("api", task.id, { agent: "dev" }), 409, {
      code: "copy_limit_reached",
      agent: "dev",
      limit: 1,
      sessions: ["api-s1"],
    });
  }
  writeSession(dataDir, { ...first, status: "completed" });
  expect((await agents.run("api", task.id, { agent: "dev" })).session.id).toBe("api-s2");
});

it("AC5 counts a handoff successor as the same copy", async () => {
  const { agents, tasks, dataDir } = await setup();
  await agents.put("api", "dev", definition);
  const task = await taskIn(tasks, "in_progress");
  await agents.run("api", task.id, { agent: "dev" });
  const source = readSession(dataDir, "api-s1");
  if (!source) throw new Error("missing session");
  writeSession(dataDir, rec("api-next", { taskId: task.id, handoffSourceId: "api-s1" }));
  writeSession(dataDir, { ...source, status: "completed" });
  await expectError(agents.run("api", task.id, { agent: "dev" }), 409, {
    code: "copy_limit_reached",
    sessions: ["api-next"],
  });
});

it("AC5 admits a run against the definition revision it launches with", async () => {
  const { agents, tasks, hooks, spawned, tx } = await setup();
  await agents.put("api", "dev", { ...definition, maxCopies: 2 });
  const live = await taskIn(tasks, "in_progress");
  await agents.run("api", live.id, { agent: "dev" });
  const task = await taskIn(tasks, "in_progress");
  hooks.fail = new Error("spawn refused");
  await expect(agents.run("api", task.id, { agent: "dev", idempotencyKey: "k" })).rejects.toThrow(
    "spawn refused",
  );
  delete hooks.fail;
  hooks.onFindSpawn = () => {
    delete hooks.onFindSpawn;
    // A concurrent PUT lowers the limit after the keyed retry was loaded.
    tx((t) =>
      t.putAgent(
        "api",
        "dev",
        1,
        {
          name: "Developer",
          runtime: "codex",
          prompt: definition.prompt,
          readOnly: true,
          maxCopies: 1,
          onDone: [],
        },
        "2026-02-01T00:00:00.000Z",
      ),
    );
  };
  await expectError(agents.run("api", task.id, { agent: "dev", idempotencyKey: "k" }), 409, {
    code: "copy_limit_reached",
    limit: 1,
    sessions: ["api-s1"],
  });
  expect(spawned).toHaveLength(2);
});

it("AC5 two concurrent runs at maxCopies 1 start exactly one session", async () => {
  const { agents, tasks, spawned } = await setup();
  await agents.put("api", "dev", definition);
  const task = await taskIn(tasks, "in_progress");
  const results = await Promise.allSettled([
    agents.run("api", task.id, { agent: "dev" }),
    agents.run("api", task.id, { agent: "dev" }),
  ]);
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  const rejected = results.find((result) => result.status === "rejected");
  expect(rejected?.status === "rejected" && rejected.reason).toMatchObject({
    statusCode: 409,
    payload: { code: "copy_limit_reached" },
  });
  expect(spawned).toHaveLength(1);
  expect(agents.activeGates).toBe(0);
});

it("AC5 counts a live copy whose run session id was never persisted", async () => {
  const { agents, tasks, hooks, holdLock, events, tx } = await setup();
  await agents.put("api", "dev", definition);
  const task = await taskIn(tasks, "in_progress");
  let release = () => {};
  hooks.beforeReturn = () => {
    release = holdLock();
  };
  const first = await agents.run("api", task.id, { agent: "dev" });
  release();
  delete hooks.beforeReturn;
  expect(first.run.sessionId).toBeNull();
  expect(first.session.id).toBe("api-s1");
  expect(tx((t) => t.getRun("api", first.run.runId))?.sessionId).toBeNull();
  expect(events("task.run.started")[0]?.details).toMatchObject({ sessionIdPersisted: false });
  await expectError(agents.run("api", task.id, { agent: "dev" }), 409, {
    code: "copy_limit_reached",
    sessions: ["api-s1"],
  });
});

it("AC6 replays the same run and session for one idempotencyKey; another task conflicts", async () => {
  const { agents, tasks, spawned, tx } = await setup();
  await agents.put("api", "dev", { ...definition, maxCopies: 3 });
  const task = await taskIn(tasks, "in_progress");
  const first = await agents.run("api", task.id, { agent: "dev", idempotencyKey: "k1" });
  expect(first.replayed).toBeUndefined();
  expect(first.run.requestKey).toBe("k1");
  const again = await agents.run("api", task.id, { agent: "dev", idempotencyKey: "k1" });
  expect(again).toEqual({ ...first, replayed: true });
  expect(spawned).toHaveLength(1);
  const other = await taskIn(tasks, "todo");
  await expectError(agents.run("api", other.id, { agent: "dev", idempotencyKey: "k1" }), 409, {
    code: "run_key_conflict",
    runId: first.run.runId,
  });
  await agents.put("api", "qa", definition);
  await expectError(agents.run("api", task.id, { agent: "qa", idempotencyKey: "k1" }), 409, {
    code: "run_key_conflict",
  });
  expect(tx((t) => t.getRunByRequestKey("api", "k1"))?.runId).toBe(first.run.runId);
});

it("AC6 a keyed run whose spawn failed retries the same run", async () => {
  const { agents, tasks, hooks, spawned } = await setup();
  await agents.put("api", "dev", definition);
  const task = await taskIn(tasks, "in_progress");
  hooks.fail = new Error("spawn refused");
  await expect(agents.run("api", task.id, { agent: "dev", idempotencyKey: "k" })).rejects.toThrow(
    "spawn refused",
  );
  delete hooks.fail;
  const retried = await agents.run("api", task.id, { agent: "dev", idempotencyKey: "k" });
  expect(retried.replayed).toBeUndefined();
  expect(spawned[1]?.idempotencyKey).toBe(spawned[0]?.idempotencyKey);
  expect(retried.run.sessionId).toBe("api-s1");
});

function complete(dataDir: string, sessionId: string, now = "2026-02-01T00:00:00.000Z") {
  return runTaskTransaction(taskStore, dataDir, (tx) => {
    const completion = describeRunCompletion(dataDir, "api", sessionId);
    const taskId = readSession(dataDir, sessionId)?.taskId;
    if (!completion || !taskId) throw new Error("no completion");
    return applyRunCompletion(tx, "api", taskId, completion, now);
  });
}

it("AC7 ON DONE moves the task from the start status and journals the session and cause", async () => {
  const { agents, tasks, dataDir } = await setup();
  await agents.put("api", "dev", definition);
  const task = await taskIn(tasks, "in_progress");
  const { run } = await agents.run("api", task.id, { agent: "dev" });
  expect(complete(dataDir, "api-s1")).toEqual({
    kind: "moved",
    taskId: task.id,
    sessionId: "api-s1",
    runId: run.runId,
    details: {
      revision: 3,
      from: "in_progress",
      to: "review",
      final: false,
      cause: "on_done",
      agentId: "dev",
    },
  });
  expect((await tasks.get("api", task.id)).task.status).toBe("review");
  const journal = await tasks.listJournal("api", task.id, new URLSearchParams());
  expect(journal.entries.at(-1)).toMatchObject({
    kind: "status_changed",
    sessionId: "api-s1",
    details: { from: "in_progress", to: "review", cause: "on_done", agentId: "dev" },
  });
});

it("clears an archive when ON DONE moves the task to a nonfinal status", async () => {
  const { agents, tasks, dataDir } = await setup();
  await agents.put("api", "dev", { ...definition, onDone: [{ from: "done", to: "review" }] });
  const task = await taskIn(tasks, "done");
  await tasks.updateRetention("api", task.id, {
    expectedRevision: 2,
    archived: true,
    retentionDays: 7,
  });
  await agents.run("api", task.id, { agent: "dev" });
  expect(complete(dataDir, "api-s1")).toMatchObject({ kind: "moved" });
  expect((await tasks.get("api", task.id)).task).toMatchObject({
    status: "review",
    archivedAt: null,
    retentionDays: 7,
  });
});

it("AC7 skips when the status changed meanwhile, after a handoff, or when the target status is gone", async () => {
  const { agents, tasks, dataDir } = await setup();
  await agents.put("api", "dev", { ...definition, maxCopies: 5 });
  const moved = await taskIn(tasks, "in_progress");
  await agents.run("api", moved.id, { agent: "dev" });
  await tasks.changeStatus("api", moved.id, { expectedRevision: 2, status: "todo" });
  expect(complete(dataDir, "api-s1")).toMatchObject({ kind: "skipped", reason: "status_changed" });
  expect((await tasks.get("api", moved.id)).task.status).toBe("todo");

  const handed = await taskIn(tasks, "in_progress");
  await agents.run("api", handed.id, { agent: "dev" });
  writeSession(dataDir, rec("api-next", { taskId: handed.id, handoffSourceId: "api-s2" }));
  expect(complete(dataDir, "api-s2")).toMatchObject({ kind: "skipped", reason: "handed_off" });
  expect((await tasks.get("api", handed.id)).task.status).toBe("in_progress");
  expect(complete(dataDir, "api-next")).toMatchObject({ kind: "moved", sessionId: "api-next" });
  expect((await tasks.get("api", handed.id)).task.status).toBe("review");

  const gone = await taskIn(tasks, "in_progress");
  await agents.run("api", gone.id, { agent: "dev" });
  const revision = (await agents.get("api", "dev")).agent.revision;
  await agents.delete("api", "dev", new URLSearchParams(`expectedRevision=${revision}`));
  await tasks.changeStatus("api", moved.id, { expectedRevision: 3, status: "backlog" });
  await tasks.changeStatus("api", handed.id, { expectedRevision: 3, status: "backlog" });
  await tasks.setStatuses("api", {
    expectedRevision: 0,
    statuses: [
      { id: "backlog", name: "Backlog", order: 1 },
      { id: "in_progress", name: "Doing", order: 2 },
      { id: "done", name: "Done", order: 3 },
    ],
    initialStatus: "backlog",
    finalStatuses: ["done"],
  });
  expect(complete(dataDir, "api-s3")).toMatchObject({ kind: "skipped", reason: "status_missing" });
});

function archive(dataDir: string, id: string): void {
  const record = readSession(dataDir, id);
  if (!record) throw new Error(`missing session ${id}`);
  writeSession(dataDir, { ...record, status: "completed" });
  expect(archiveSessions(dataDir, [{ id, project: "api" }]).archivedIds).toEqual([id]);
}

it("AC6 a key whose run session is archived conflicts and starts nothing", async () => {
  const { agents, tasks, dataDir, spawned } = await setup();
  await agents.put("api", "dev", definition);
  const task = await taskIn(tasks, "in_progress");
  const first = await agents.run("api", task.id, { agent: "dev", idempotencyKey: "k" });
  archive(dataDir, "api-s1");
  await expectError(agents.run("api", task.id, { agent: "dev", idempotencyKey: "k" }), 409, {
    code: "run_key_conflict",
    runId: first.run.runId,
    error: `idempotencyKey already started run ${first.run.runId}; its session api-s1 is archived or deleted, use a new key`,
  });
  expect(spawned).toHaveLength(1);
});

it("AC6 a key whose unbound run session was archived conflicts and binds instead of respawning", async () => {
  const { agents, tasks, dataDir, spawned, hooks, holdLock, tx } = await setup();
  await agents.put("api", "dev", definition);
  const task = await taskIn(tasks, "in_progress");
  let release = () => {};
  hooks.beforeReturn = () => {
    release = holdLock();
  };
  const first = await agents.run("api", task.id, { agent: "dev", idempotencyKey: "k" });
  release();
  delete hooks.beforeReturn;
  expect(first.run.sessionId).toBeNull();
  archive(dataDir, "api-s1");
  await expectError(agents.run("api", task.id, { agent: "dev", idempotencyKey: "k" }), 409, {
    code: "run_key_conflict",
    runId: first.run.runId,
  });
  expect(spawned).toHaveLength(1);
  expect(tx((t) => t.getRun("api", first.run.runId))?.sessionId).toBe("api-s1");
});

it("AC6 a retry after a rejected spawn snapshots and spawns from the same current values", async () => {
  const { agents, tasks, hooks, spawned, tx } = await setup();
  await agents.put("api", "dev", definition);
  const task = await taskIn(tasks, "in_progress");
  hooks.fail = new Error("spawn refused");
  await expect(agents.run("api", task.id, { agent: "dev", idempotencyKey: "k" })).rejects.toThrow(
    "spawn refused",
  );
  delete hooks.fail;
  await tasks.changeStatus("api", task.id, { expectedRevision: 2, status: "todo" });
  await agents.put("api", "dev", {
    ...definition,
    expectedRevision: 1,
    runtime: "claude",
    onDone: [{ from: "todo", to: "done" }],
  });
  const retried = await agents.run("api", task.id, { agent: "dev", idempotencyKey: "k" });
  expect(retried.run).toMatchObject({
    agentRevision: 2,
    fromStatus: "todo",
    onDoneTo: "done",
    sessionId: "api-s1",
  });
  expect(spawned[1]).toMatchObject({ agent: "claude", prompt: expect.stringContaining("[todo]") });
  expect(spawned[1]?.idempotencyKey).toBe(spawned[0]?.idempotencyKey);
  expect(tx((t) => t.getRun("api", retried.run.runId))).toMatchObject({
    agentRevision: 2,
    fromStatus: "todo",
    onDoneTo: "done",
  });
});

it("AC6 a keyed replay of a live run survives deletion of its definition", async () => {
  const { agents, tasks, spawned } = await setup();
  await agents.put("api", "dev", definition);
  const task = await taskIn(tasks, "in_progress");
  const first = await agents.run("api", task.id, { agent: "dev", idempotencyKey: "k" });
  await agents.delete("api", "dev", new URLSearchParams("expectedRevision=1"));
  expect(await agents.run("api", task.id, { agent: "dev", idempotencyKey: "k" })).toEqual({
    ...first,
    replayed: true,
  });
  await expectError(agents.run("api", task.id, { agent: "dev" }), 404, {
    code: "agent_not_found",
  });
  expect(spawned).toHaveLength(1);
});

it("AC7 a delayed completion of a handed-off source skips even when the successor is archived", async () => {
  const { agents, tasks, dataDir } = await setup();
  await agents.put("api", "dev", definition);
  const task = await taskIn(tasks, "in_progress");
  await agents.run("api", task.id, { agent: "dev" });
  writeSession(dataDir, rec("api-next", { taskId: task.id, handoffSourceId: "api-s1" }));
  archive(dataDir, "api-next");
  expect(complete(dataDir, "api-s1")).toMatchObject({ kind: "skipped", reason: "handed_off" });
  expect((await tasks.get("api", task.id)).task.status).toBe("in_progress");
});

it("AC7 a deleted or edited definition keeps the run snapshot", async () => {
  const { agents, tasks, dataDir } = await setup();
  await agents.put("api", "dev", definition);
  const task = await taskIn(tasks, "in_progress");
  await agents.run("api", task.id, { agent: "dev" });
  await agents.put("api", "dev", { ...definition, expectedRevision: 1, onDone: [] });
  await agents.delete("api", "dev", new URLSearchParams("expectedRevision=2"));
  expect(complete(dataDir, "api-s1")).toMatchObject({ kind: "moved", details: { to: "review" } });
});

it("AC7 R4 an archived root with an unbound run still applies ON DONE and binds the run", async () => {
  const { agents, tasks, dataDir, hooks, holdLock, tx } = await setup();
  await agents.put("api", "dev", definition);
  const task = await taskIn(tasks, "in_progress");
  let release = () => {};
  hooks.beforeReturn = () => {
    release = holdLock();
  };
  const { run } = await agents.run("api", task.id, { agent: "dev" });
  release();
  const root = readSession(dataDir, "api-s1");
  if (!root) throw new Error("missing session");
  writeSession(dataDir, { ...root, status: "completed" });
  expect(archiveSessions(dataDir, [{ id: "api-s1", project: "api" }]).archivedIds).toEqual([
    "api-s1",
  ]);
  expect(readSession(dataDir, "api-s1")).toBeNull();
  const outcome = runTaskTransaction(taskStore, dataDir, (t) => {
    const completion = describeRunCompletion(dataDir, "api", "api-s1");
    if (!completion) throw new Error("no completion");
    return applyRunCompletion(t, "api", task.id, completion, "2026-02-01T00:00:00.000Z");
  });
  expect(outcome).toMatchObject({ kind: "moved", runId: run.runId });
  expect(tx((t) => t.getRun("api", run.runId))?.sessionId).toBe("api-s1");
});

it("AC7 a session that no run started never moves a task", async () => {
  const { tasks, dataDir } = await setup();
  const task = await taskIn(tasks, "in_progress");
  writeSession(dataDir, rec("api-free", { taskId: task.id }));
  expect(complete(dataDir, "api-free")).toBeUndefined();
  writeSession(
    dataDir,
    rec("api-forged", {
      taskId: task.id,
      ...born("task-run:dev:11111111-1111-4111-8111-111111111111"),
    }),
  );
  expect(complete(dataDir, "api-forged")).toBeUndefined();
  expect((await tasks.get("api", task.id)).task.status).toBe("in_progress");
});
