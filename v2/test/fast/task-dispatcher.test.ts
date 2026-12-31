import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { TaskAgentService, taskAgentPrompt } from "../../src/task-agents.js";
import { TaskAuthority, taskTokenVerifier } from "../../src/task-authority.js";
import { TaskDispatcher, type QueueBlock } from "../../src/task-dispatcher.js";
import type { QueueAttempt } from "../../src/task-queue-store.js";
import { TaskStore, type TaskTransaction } from "../../src/task-store.js";
import { TaskService } from "../../src/tasks.js";
import { createTempDir } from "../helpers/common.js";

const operatorToken = "test-dispatch-operator-credential-00000001";
const authorization = `Bearer ${operatorToken}`;
const project = "dispatch";
const schedule = {
  id: "iteration",
  agents: ["a", "b"],
  statuses: ["backlog"],
  trigger: { kind: "interval", intervalSeconds: 60 },
};

async function fixture() {
  const dataDir = await createTempDir("spur-task-dispatcher-");
  const deps = { hasProject: (id: string) => id === project, getDataDir: () => dataDir };
  await writeFile(
    join(dataDir, "task-principals.json"),
    JSON.stringify({
      principals: [
        {
          id: "op",
          projects: { [project]: "project-operator" },
          verifier: taskTokenVerifier(operatorToken),
        },
      ],
    }),
    { mode: 0o600 },
  );
  const authority = new TaskAuthority(deps.getDataDir, () => null);
  const tasks = new TaskService(deps, authority);
  const agents = new TaskAgentService({
    ...deps,
    spawn: async () => {
      throw new Error("unexpected manual launch");
    },
    findSpawn: () => undefined,
    getSession: async () => {
      throw new Error("unexpected session lookup");
    },
  });
  const launches: QueueAttempt[] = [];
  let time = Date.parse("2026-01-02T00:00:00Z");
  let blocker: QueueBlock | null = null;
  const transaction = <T>(fn: (tx: TaskTransaction) => T): T => {
    const store = new TaskStore(dataDir);
    try {
      return store.transaction(fn);
    } finally {
      store.close();
    }
  };
  const makeDispatcher = () =>
    new TaskDispatcher(
      deps,
      authority,
      {
        availability: () => blocker,
        activeTask: () => false,
        activeAgentRoots: () => new Set(),
        lifecycle: () => "unknown",
        withAgent: (project, id, fn) => agents.withAgent(project, id, fn),
        prompt: taskAgentPrompt,
        launch: async (attempt) => {
          launches.push(attempt);
          transaction((tx) => {
            tx.setRunSession(project, attempt.runId, `fixture-${launches.length}`);
            tx.db
              .prepare(
                "UPDATE task_queue_attempts SET state = 'owned', session_id = ? WHERE run_id = ?",
              )
              .run(`fixture-${launches.length}`, attempt.runId);
          });
          return { status: "owned" };
        },
        error: (error) => {
          throw error;
        },
      },
      () => time,
    );
  for (const id of ["a", "b"])
    await agents.put(project, id, {
      expectedRevision: 0,
      name: id,
      runtime: "codex",
      prompt: "Review {{taskId}}",
      maxCopies: 1,
    });
  return {
    agents,
    tasks,
    launches,
    transaction,
    makeDispatcher,
    advance: (seconds: number) => {
      time += seconds * 1_000;
    },
    deny: (reason: QueueBlock | null) => {
      blocker = reason;
    },
    create: async (title: string, trusted = true) =>
      (await tasks.create({ project, title }, trusted ? authorization : undefined)).task,
  };
}

async function activate(dispatcher: TaskDispatcher, expectedRevision: number) {
  const preview = await dispatcher.preview(project, { expectedRevision }, authorization);
  return dispatcher.activate(
    project,
    {
      expectedRevision,
      previewId: preview.previewId,
      trustedControlPlaneAttested: true,
    },
    authorization,
  );
}

it("records a single shadow sample and starts a separate activation-relative clock", async () => {
  const context = await fixture();
  const task = await context.create("Persistent");
  const anonymous = await context.create("No enrollment", false);
  const dispatcher = context.makeDispatcher();
  await dispatcher.setPolicy(project, { expectedRevision: 0, rules: [schedule] }, authorization);
  await activate(dispatcher, 1);
  context.advance(60);
  await context.makeDispatcher().tick();
  await dispatcher.tick();
  expect(context.launches).toMatchObject([{ taskId: task.id, agentId: "a" }]);
  const view = await dispatcher.list(project, new URLSearchParams());
  expect(view.observations).toMatchObject([{ phase: "live" }, { phase: "shadow" }]);
  expect(view.rows.find(({ taskId }) => taskId === anonymous.id)).toMatchObject({
    reason: "not_enrolled",
  });
  expect(view.rows.find(({ taskId }) => taskId === task.id)).toMatchObject({
    reason: "launch_unresolved",
  });
});

it("coalesces missed live intervals, excludes overlapping iterations and rotates the next worker", async () => {
  const context = await fixture();
  const task = await context.create("Continues");
  const dispatcher = context.makeDispatcher();
  await dispatcher.setPolicy(project, { expectedRevision: 0, rules: [schedule] }, authorization);
  await activate(dispatcher, 1);
  context.advance(60);
  await dispatcher.tick();
  context.advance(185);
  await context.makeDispatcher().tick();
  expect(context.launches).toMatchObject([{ taskId: task.id, agentId: "a" }]);
  expect((await dispatcher.list(project, new URLSearchParams())).occurrences).toMatchObject([
    { state: "overlap" },
    { state: "taken" },
  ]);
  context.transaction((tx) =>
    tx.db.prepare("UPDATE task_queue_attempts SET state = 'finished'").run(),
  );
  await dispatcher.tick();
  expect(context.launches).toHaveLength(1);
  context.advance(55);
  await dispatcher.tick();
  expect(context.launches).toMatchObject([{ agentId: "a" }, { taskId: task.id, agentId: "b" }]);
  expect((await context.tasks.get(project, task.id)).task.status).toBe("backlog");
});

it("retires unsent occurrences on disable and on unenroll", async () => {
  const context = await fixture();
  const task = await context.create("Retire pending");
  const dispatcher = context.makeDispatcher();
  const saved = await dispatcher.setPolicy(
    project,
    { expectedRevision: 0, rules: [schedule] },
    authorization,
  );
  await activate(dispatcher, saved.policy.revision);
  context.advance(60);
  context.deny({ reason: "capacity" });
  await dispatcher.tick();
  expect((await dispatcher.list(project, new URLSearchParams())).rows[0]).toMatchObject({
    reason: "capacity",
  });
  const { revision } = await dispatcher.enroll(
    project,
    task.id,
    { expectedRevision: 1, enrolled: false },
    authorization,
  );
  await dispatcher.enroll(
    project,
    task.id,
    { expectedRevision: revision, enrolled: true },
    authorization,
  );
  context.deny(null);
  await dispatcher.tick();
  expect(context.launches).toEqual([]);
  await dispatcher.disable(project, { expectedRevision: 1 }, authorization);
  const next = await activate(dispatcher, 1);
  expect(next.epoch).toBe(2);
  context.advance(59);
  await dispatcher.tick();
  expect(context.launches).toEqual([]);
  context.advance(1);
  await dispatcher.tick();
  expect(context.launches).toHaveLength(1);
});

it("keeps repeatable rank pages and rejects edited rankings and previews with changed definitions", async () => {
  const context = await fixture();
  const older = await context.create("First");
  const newer = await context.create("Second");
  const dispatcher = context.makeDispatcher();
  await dispatcher.setPolicy(
    project,
    { expectedRevision: 0, agingIntervalSeconds: 60, rules: [schedule] },
    authorization,
  );
  const preview = await dispatcher.preview(project, { expectedRevision: 1 }, authorization);
  await expect(
    context.agents.delete(project, "a", new URLSearchParams({ expectedRevision: "1" })),
  ).rejects.toMatchObject({ statusCode: 409 });
  await context.agents.put(project, "a", {
    expectedRevision: 1,
    name: "edited",
    runtime: "codex",
    prompt: "new task scope",
  });
  await expect(
    dispatcher.activate(
      project,
      {
        expectedRevision: 1,
        previewId: preview.previewId,
        trustedControlPlaneAttested: true,
      },
      authorization,
    ),
  ).rejects.toMatchObject({ statusCode: 409 });
  const first = await dispatcher.list(project, new URLSearchParams({ limit: "1" }));
  const cursor = first.nextCursor;
  if (!cursor) throw new Error("first rank page lacks cursor");
  expect(first.rows).toMatchObject([{ taskId: older.id, position: 1 }]);
  context.advance(60);
  expect((await dispatcher.list(project, new URLSearchParams({ cursor }))).rows).toMatchObject([
    { taskId: newer.id, position: 2 },
  ]);
  await dispatcher.promote(
    project,
    newer.id,
    { expectedRevision: 1, promoted: true },
    authorization,
  );
  await expect(dispatcher.list(project, new URLSearchParams({ cursor }))).rejects.toMatchObject({
    statusCode: 409,
  });
  expect((await dispatcher.list(project, new URLSearchParams())).rows[0]).toMatchObject({
    taskId: newer.id,
  });
});
