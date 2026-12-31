import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { writeSession } from "../../src/metadata.js";
import { activeTaskAgentRoots, TaskAgentService, taskAgentPrompt } from "../../src/task-agents.js";
import { TaskAuthority, taskTokenVerifier } from "../../src/task-authority.js";
import { TaskDispatcher, type QueueBlock } from "../../src/task-dispatcher.js";
import {
  ackTaskDispatchPublication,
  insertTaskDispatchPublication,
  ownedPrelaunchOccurrence,
  queueAgentReservations,
  queueAttempt,
  recordQueueEdge,
  taskDispatchPublication,
  updateTaskDispatchAuthorization,
  verifyQueueStatus,
  type QueueAttempt,
} from "../../src/task-queue-store.js";
import { TaskStore, type TaskTransaction } from "../../src/task-store.js";
import { TaskService } from "../../src/tasks.js";
import type { SpawnSessionRequest, SpawnSessionResponse } from "../../src/types.js";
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

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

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
  const hooks: {
    beforeManualBirth?: () => Promise<void>;
    beforeDispatchBirth?: () => Promise<void>;
    lifecycle?: "binding" | "queued" | "running";
  } = {};
  const agents = new TaskAgentService({
    ...deps,
    spawn: async (request: SpawnSessionRequest) => {
      if (!hooks.beforeManualBirth) throw new Error("unexpected manual launch");
      await hooks.beforeManualBirth();
      const id = "manual-worker";
      const at = new Date().toISOString();
      writeSession(dataDir, {
        id,
        project,
        agent: "codex",
        prompt: request.prompt ?? "",
        branch: "main",
        worktree: false,
        worktreePath: dataDir,
        tmuxSession: id,
        launchCommand: "codex",
        status: "running",
        createdAt: at,
        updatedAt: at,
        ...(request.taskId ? { taskId: request.taskId } : {}),
        triggerBirthKey: `api:${request.idempotencyKey}`,
        triggerBirthRequest: request,
      });
      return { id } as SpawnSessionResponse;
    },
    findSpawn: () => undefined,
    getSession: async () => {
      throw new Error("unexpected session lookup");
    },
  });
  const launches: QueueAttempt[] = [];
  let time = Date.now();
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
        activeAgentRoots: (project, agent, roots) =>
          new Set(activeTaskAgentRoots(dataDir, project, agent, new Set(roots)).keys()),
        lifecycle: () => hooks.lifecycle ?? "unknown",
        withAgent: (project, id, fn) => agents.withAgent(project, id, fn),
        prompt: taskAgentPrompt,
        launch: async (attempt) => {
          await hooks.beforeDispatchBirth?.();
          const id = `fixture-${launches.length + 1}`;
          const owned = transaction((tx) => {
            if (queueAttempt(tx, attempt.runId)?.state !== "prepared") return false;
            tx.setRunSession(project, attempt.runId, id);
            tx.db
              .prepare(
                "UPDATE task_queue_attempts SET state = 'owned', session_id = ? WHERE run_id = ?",
              )
              .run(id, attempt.runId);
            return true;
          });
          if (!owned) return { status: "rejected", reason: "launch_rejected" };
          launches.push(attempt);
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
    hooks,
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

it("reports an owned prelaunch cooldown without selecting a second attempt", async () => {
  const context = await fixture();
  const task = await context.create("Wait for authorization");
  const dispatcher = context.makeDispatcher();
  await dispatcher.setPolicy(project, { expectedRevision: 0, rules: [schedule] }, authorization);
  await activate(dispatcher, 1);
  context.advance(60);
  await dispatcher.tick();
  const [accepted] = context.launches;
  if (!accepted) throw new Error("Missing fixture attempt");
  context.hooks.lifecycle = "queued";
  const nextAt = Date.now() + 120_000;
  context.transaction((tx) => {
    tx.db
      .prepare(
        "UPDATE task_queue_occurrences SET retry_after = ?, blocker = 'rate_limit' WHERE id = ?",
      )
      .run(nextAt, accepted.occurrenceId);
  });
  const held = () => dispatcher.list(project, new URLSearchParams());
  expect(await held()).toMatchObject({
    selectedNext: null,
    rows: [{ taskId: task.id, state: "waiting_for_agent", reason: "rate_limit", nextAt }],
  });
  context.advance(180);
  await dispatcher.tick();
  expect(await held()).toMatchObject({
    selectedNext: null,
    rows: [{ taskId: task.id, reason: "capacity" }],
  });
  expect(context.launches).toEqual([accepted]);
});

it("retains one private publication through cooldown and unresolved authorization", async () => {
  const context = await fixture();
  const task = await context.create("Private joined authorization");
  const dispatcher = context.makeDispatcher();
  await dispatcher.setPolicy(project, { expectedRevision: 0, rules: [schedule] }, authorization);
  await activate(dispatcher, 1);
  context.advance(60);
  await dispatcher.tick();
  const [accepted] = context.launches;
  if (!accepted) throw new Error("Missing fixture attempt");
  const publication = context.transaction((tx) => {
    const sessionId = queueAttempt(tx, accepted.runId)?.sessionId;
    if (!sessionId) throw new Error("Missing accepted Session ID");
    const row = {
      runId: accepted.runId,
      project,
      taskId: task.id,
      sessionId,
      fresh: false,
      envelope: "private fixture",
    };
    insertTaskDispatchPublication(tx, row);
    return row;
  });
  const held = async () => (await dispatcher.list(project, new URLSearchParams())).rows[0];
  expect(await held()).toMatchObject({ taskId: task.id, reason: "launch_pending" });

  const binding = {
    kind: "binding",
    route: {
      provider: "codex",
      accountId: null,
      lease: {
        url: "http://127.0.0.1:31337",
        id: "lease_00000000000000000000000000000000",
        ownerDir: "/isolated/owner",
      },
    },
  } as const;
  const pending = context.transaction((tx) => {
    const next = updateTaskDispatchAuthorization(tx, publication, binding);
    if (!next) throw new Error("Missing private authorization checkpoint");
    expect(updateTaskDispatchAuthorization(tx, publication, { kind: "direct" })).toBeNull();
    expect(ackTaskDispatchPublication(tx, publication)).toBe(false);
    const auth = {
      sessionId: "different-session",
      provider: "codex",
      mode: "auto",
      accountId: null,
      effectiveAccountId: "test-account",
      generation: 1,
      leaseUrl: binding.route.lease.url,
    } as const;
    expect(() =>
      updateTaskDispatchAuthorization(tx, next, { kind: "managed", route: binding.route, auth }),
    ).toThrow("Task dispatch managed authorization does not match its route");
    const unsafeAuth = { ...auth, sessionId: next.sessionId, token: "discard-me" };
    expect(() =>
      updateTaskDispatchAuthorization(tx, next, {
        kind: "managed",
        route: binding.route,
        auth: unsafeAuth,
      }),
    ).toThrow();
    expect(taskDispatchPublication(tx, next.runId)).toEqual(next);
    return next;
  });
  expect(await held()).toMatchObject({ reason: "launch_unresolved" });
  context.hooks.lifecycle = "binding";
  expect(await held()).toMatchObject({ reason: "launch_pending" });

  const nextAt = Date.now() + 120_000;
  context.transaction((tx) => {
    expect(updateTaskDispatchAuthorization(tx, pending, undefined, nextAt)).toEqual(publication);
    expect(updateTaskDispatchAuthorization(tx, publication, undefined, nextAt - 2_000)).toEqual(
      publication,
    );
    expect(ownedPrelaunchOccurrence(tx, accepted.runId, publication.sessionId)).toMatchObject({
      retryAfter: nextAt,
      blocker: "rate_limit",
    });
  });
  delete context.hooks.lifecycle;
  expect(await held()).toMatchObject({ reason: "rate_limit", nextAt });
  context.advance(180);
  await dispatcher.tick();
  expect(await held()).toMatchObject({ reason: "launch_pending" });
  expect(context.launches).toEqual([accepted]);

  context.transaction((tx) => {
    expect(updateTaskDispatchAuthorization(tx, publication, binding)).toEqual(pending);
    const retired = {
      kind: "retiring",
      binding,
      reason: "checkout_replaced",
    } as const;
    const retiring = updateTaskDispatchAuthorization(tx, pending, retired);
    expect(retiring).toEqual({
      ...publication,
      authorization: retired,
    });
    if (!retiring) throw new Error("Missing private retirement checkpoint");
    expect(() => updateTaskDispatchAuthorization(tx, retiring, { kind: "direct" })).toThrow(
      "Task dispatch cannot advance joined authorization",
    );
    expect(taskDispatchPublication(tx, accepted.runId)?.authorization).toEqual(retired);
    expect(ackTaskDispatchPublication(tx, pending)).toBe(false);
  });
  expect(await held()).toMatchObject({ reason: "launch_unresolved" });
});

it.each(["manual", "dispatch"] as const)(
  "shares maxCopies 1 while the %s worker is prepared but not born",
  async (first) => {
    const context = await fixture();
    const scheduled = await context.create("Scheduled");
    const manual = await context.create("Manual", false);
    const dispatcher = context.makeDispatcher();
    await dispatcher.setPolicy(
      project,
      { expectedRevision: 0, rules: [{ ...schedule, agents: ["a"] }] },
      authorization,
    );
    await activate(dispatcher, 1);
    context.advance(60);
    const entered = deferred();
    const birth = deferred();
    const stallBirth = async () => {
      entered.resolve();
      await birth.promise;
    };
    context.hooks.beforeManualBirth = first === "manual" ? stallBirth : async () => undefined;
    if (first === "dispatch") context.hooks.beforeDispatchBirth = stallBirth;
    const run = () => context.agents.run(project, manual.id, { agent: "a" });
    const leading = first === "manual" ? run() : dispatcher.tick();
    await entered.promise;
    const following =
      first === "manual"
        ? dispatcher.tick().then(() => "done")
        : run().then(
            () => "started",
            (error: unknown) => error,
          );
    birth.resolve();
    await leading;
    const outcome = await following;
    if (first === "manual") {
      expect(outcome).toBe("done");
      expect(context.launches).toEqual([]);
      expect(
        (await dispatcher.list(project, new URLSearchParams())).rows.find(
          (row) => row.taskId === scheduled.id,
        ),
      ).toMatchObject({ reason: "copy_limit" });
    } else {
      expect(outcome).toMatchObject({ statusCode: 409, payload: { code: "copy_limit_reached" } });
      expect(context.launches).toMatchObject([{ taskId: scheduled.id, agentId: "a" }]);
    }
  },
);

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

it("requires operator authority to archive and retains already owned dispatch work", async () => {
  const context = await fixture();
  const task = await context.create("Archive after worker");
  const dispatcher = context.makeDispatcher();
  await dispatcher.setPolicy(project, { expectedRevision: 0, rules: [schedule] }, authorization);
  await activate(dispatcher, 1);
  context.advance(60);
  await dispatcher.tick();
  expect(context.launches).toHaveLength(1);
  const [launch] = context.launches;
  if (!launch) throw new Error("missing fixture launch");
  const finished = await context.tasks.changeStatus(
    project,
    task.id,
    {
      expectedRevision: task.revision,
      status: "done",
    },
    authorization,
  );
  const archive = { expectedRevision: finished.task.revision, archived: true, retentionDays: 17 };
  await expect(context.tasks.updateRetention(project, task.id, archive)).rejects.toMatchObject({
    statusCode: 403,
    payload: { code: "task_forbidden" },
  });
  const saved = await context.tasks.updateRetention(project, task.id, archive, authorization);
  expect(saved.task).toMatchObject({
    status: "done",
    archivedAt: expect.any(String),
    retentionDays: 17,
  });
  expect((await dispatcher.list(project, new URLSearchParams())).rows).toEqual([]);
  expect(context.transaction((tx) => queueAttempt(tx, launch.runId))).toMatchObject({
    state: "owned",
    root: launch.root,
    sessionId: "fixture-1",
  });
  expect(
    context.transaction((tx) => queueAgentReservations(tx, project, launch.agentId, new Set())),
  ).toEqual(["fixture-1"]);
  context.advance(60);
  await dispatcher.tick();
  expect(context.launches).toHaveLength(1);
  expect(context.transaction((tx) => tx.getRun(project, launch.runId))).not.toBeNull();
});

it("retires pending and prepared work on archive without requeueing it on unarchive", async () => {
  const context = await fixture();
  const task = await context.create("Archive prepared dispatch");
  const pending = await context.create("Archive pending dispatch");
  const dispatcher = context.makeDispatcher();
  await dispatcher.setPolicy(project, { expectedRevision: 0, rules: [schedule] }, authorization);
  await activate(dispatcher, 1);
  const entered = deferred();
  const birth = deferred();
  context.hooks.beforeDispatchBirth = async () => {
    entered.resolve();
    await birth.promise;
  };
  context.advance(60);
  const tick = dispatcher.tick();
  try {
    await Promise.race([
      entered.promise,
      tick.then(() => {
        throw new Error("dispatch was not prepared");
      }),
    ]);
    expect((await dispatcher.list(project, new URLSearchParams())).occurrences).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ taskId: task.id, phase: "live", state: "taken" }),
        expect.objectContaining({ taskId: pending.id, phase: "live", state: "pending" }),
      ]),
    );
    const { statuses } = await context.tasks.getStatuses(project);
    await context.tasks.setStatuses(project, {
      expectedRevision: 0,
      statuses,
      initialStatus: "todo",
      finalStatuses: ["backlog", "done"],
    });
    const saved = await context.tasks.updateRetention(
      project,
      task.id,
      {
        expectedRevision: task.revision,
        archived: true,
      },
      authorization,
    );
    await context.tasks.updateRetention(
      project,
      pending.id,
      {
        expectedRevision: pending.revision,
        archived: true,
      },
      authorization,
    );
    expect(
      context.transaction(
        (tx) => tx.db.prepare("SELECT state FROM task_queue_attempts").get()?.state,
      ),
    ).toBe("refunded");
    expect(
      context.transaction((tx) => queueAgentReservations(tx, project, "a", new Set())),
    ).toEqual([]);
    await context.tasks.updateRetention(
      project,
      task.id,
      {
        expectedRevision: saved.task.revision,
        archived: false,
      },
      authorization,
    );
  } finally {
    birth.resolve();
    await tick;
  }
  expect((await dispatcher.list(project, new URLSearchParams())).occurrences).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ taskId: task.id, phase: "live", state: "retired" }),
      expect.objectContaining({ taskId: pending.id, phase: "live", state: "retired" }),
    ]),
  );
  expect(context.launches).toEqual([]);
});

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

it.each([
  { target: "review", visited: ["todo", "in_progress", "review"], launchCount: 3 },
  { target: "backlog", visited: ["done", "backlog", "done", "backlog"], launchCount: 2 },
])(
  "retains root and revisit limits across restarts and leaves the $target skip visible",
  async ({ target, visited, launchCount }) => {
    const context = await fixture();
    const dispatcher = context.makeDispatcher();
    await dispatcher.setPolicy(
      project,
      {
        expectedRevision: 0,
        rules: [
          { id: "created", statuses: ["backlog"], agents: ["a"], trigger: { kind: "create" } },
          ...["backlog", "todo", "in_progress", "review"].map((status) => ({
            id: `entered-${status}`,
            statuses: [status],
            agents: ["a"],
            trigger: { kind: "status_entry", status },
          })),
        ],
      },
      authorization,
    );
    await activate(dispatcher, 1);
    const task = await context.create("Bounded chain");
    context.advance(1);
    await dispatcher.tick();
    const root = context.launches[0]?.root;
    if (!root) throw new Error("fixture did not launch its root");
    for (const status of visited) {
      context.transaction((tx) => {
        tx.db
          .prepare("UPDATE task_queue_attempts SET state = 'finished' WHERE state = 'owned'")
          .run();
        const current = tx.get(project, task.id);
        if (!current) throw new Error("missing fixture task");
        const at = new Date().toISOString();
        const result = tx.update(project, task.id, current.revision, { status }, at);
        if (result.status !== "ok") throw new Error("fixture CAS failed");
        verifyQueueStatus(tx, result.task);
        recordQueueEdge(tx, result.task, "status_entry", at, root);
      });
      await context.makeDispatcher().tick();
    }
    expect(context.launches).toHaveLength(launchCount);
    expect(context.launches.every((attempt) => attempt.root === root)).toBe(true);
    expect((await dispatcher.list(project, new URLSearchParams())).occurrences[0]).toMatchObject({
      taskId: task.id,
      ruleId: `entered-${target}`,
      state: "budget",
    });
  },
);
