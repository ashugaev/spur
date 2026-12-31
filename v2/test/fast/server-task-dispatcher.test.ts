import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { startServer } from "../../src/server.js";
import { TaskAuthority, taskTokenVerifier } from "../../src/task-authority.js";
import { TASK_DISPATCH_BIRTH_PREFIX } from "../../src/task-queue-store.js";
import { TaskStore } from "../../src/task-store.js";
import { TaskService } from "../../src/tasks.js";
import type { HandoffIdempotencyReceipt } from "../../src/types.js";
import { createTempDir, findFreePort } from "../helpers/common.js";

const op = "fixture-project-operator-token-00000001";
const member = "fixture-project-member-token-00000002";

it("fences a verified writing worker to its own task, current launch and narrow edit rights", async () => {
  const dataDir = await createTempDir("spur-task-grant-scope-");
  await writeFile(
    join(dataDir, "task-principals.json"),
    JSON.stringify({
      principals: [
        { id: "owner", projects: { api: "project-operator" }, verifier: taskTokenVerifier(op) },
      ],
    }),
    { mode: 0o600 },
  );
  const runId = "24ba26e0-5471-401a-858a-a7fa32fde6e5";
  let agentLaunchId = "launch-first";
  let phase: "workspace_ready" | "launching" = "workspace_ready";
  let status: "spawning" | "stopped" = "spawning";
  let handoffIdempotency: HandoffIdempotencyReceipt | undefined;
  const authority = new TaskAuthority(
    () => dataDir,
    (id) =>
      id === "worker"
        ? {
            project: "api",
            taskId: "1",
            status,
            agentLaunchId,
            triggerBirthKey: `${TASK_DISPATCH_BIRTH_PREFIX}${runId}`,
            spawnIntent: { phase },
            ...(handoffIdempotency ? { handoffIdempotency } : {}),
          }
        : null,
  );
  const service = new TaskService(
    { hasProject: (id) => id === "api", getDataDir: () => dataDir },
    authority,
  );
  await service.create({ project: "api", title: "Worker task" }, `Bearer ${op}`);
  await service.create({ project: "api", title: "Another task" });
  const token = `task-worker.${runId}.${"x".repeat(43)}`;
  const header = `Bearer ${token}`;
  const now = new Date().toISOString();
  const store = new TaskStore(dataDir);
  try {
    store.transaction((tx) => {
      const result = tx.putAgent(
        "api",
        "a",
        0,
        {
          name: "A",
          runtime: "codex",
          prompt: "fixture",
          readOnly: false,
          maxCopies: 1,
          onDone: [],
        },
        now,
      );
      if (result.status !== "ok") throw new Error("could not create fixture agent");
      tx.db
        .prepare(
          `INSERT INTO task_queue_occurrences
        (project_id, task_id, phase, generation, rule_id, edge, status_generation, due_at, root, state)
        VALUES ('api', '1', 'live', 1, 'rule', 'create:0', 0, 0, 'root', 'taken')`,
        )
        .run();
      tx.db
        .prepare(
          `INSERT INTO task_queue_attempts
        (run_id, occurrence_id, project_id, task_id, epoch, rule_id, root, task_status,
          agent_id, owner, request, state, session_id, original_launch, grant_launch, grant_verifier)
        VALUES (?, 1, 'api', '1', 1, 'rule', 'root', 'backlog', 'a', 'owner', ?, 'owned',
          'worker', 'launch-first', 'launch-first', ?)`,
        )
        .run(
          runId,
          JSON.stringify({ agent: result.agent, prompt: "fixture" }),
          taskTokenVerifier(token),
        );
    });
  } finally {
    store.close();
  }
  const assign = { expectedRevision: 1, assignee: { kind: "member", id: "owner" } };
  await expect(service.assign("api", "1", assign, header)).rejects.toMatchObject({
    statusCode: 403,
  });
  phase = "launching";
  await expect(service.assign("api", "2", assign, header)).rejects.toMatchObject({
    statusCode: 403,
  });
  await expect(
    service.update("api", "1", { expectedRevision: 1, priority: "high" }, header),
  ).rejects.toMatchObject({ statusCode: 403 });
  expect(await service.assign("api", "1", assign, header)).toMatchObject({
    task: { status: "backlog", assignee: { kind: "member", id: "owner" }, revision: 2 },
  });
  expect(
    await service.changeStatus("api", "1", { expectedRevision: 2, status: "todo" }, header),
  ).toMatchObject({ task: { status: "todo", revision: 3 } });
  status = "stopped";
  await expect(
    service.changeStatus("api", "1", { expectedRevision: 3, status: "done" }, header),
  ).rejects.toMatchObject({ statusCode: 403 });
  status = "spawning";
  handoffIdempotency = {
    key: "fixture-handoff",
    request: { agent: "claude" },
    successorId: "successor",
    movedTodoItems: 0,
  };
  await expect(
    service.changeStatus("api", "1", { expectedRevision: 3, status: "done" }, header),
  ).rejects.toMatchObject({ statusCode: 403 });
  handoffIdempotency = undefined;
  agentLaunchId = "launch-replacement";
  await expect(
    service.changeStatus("api", "1", { expectedRevision: 3, status: "done" }, header),
  ).rejects.toMatchObject({ statusCode: 403 });
});

it("writes queue and assignment routes under project authority and preserves the old unprotected task path", async () => {
  const root = await createTempDir("spur-server-task-dispatcher-");
  const dataDir = join(root, "data");
  const repo = join(root, "repo");
  await mkdir(dataDir);
  await mkdir(repo);
  await writeFile(
    join(dataDir, "task-principals.json"),
    JSON.stringify({
      principals: [
        { id: "owner", projects: { api: "project-operator" }, verifier: taskTokenVerifier(op) },
        { id: "human", projects: { api: "member" }, verifier: taskTokenVerifier(member) },
      ],
    }),
    { mode: 0o600 },
  );
  const path = join(root, "spur.yaml");
  const port = await findFreePort();
  await writeFile(
    path,
    `server:
  host: 127.0.0.1
  port: ${port}
dataDir: ${dataDir}
worktreeDir: ${join(root, "worktrees")}
projects:
  api:
    path: ${repo}
  other:
    path: ${repo}
`,
  );
  let daemon = await startServer(path, { info: () => undefined, warn: () => undefined });
  const call = async (
    method: string,
    url: string,
    body?: unknown,
    token?: string,
    agentCaller = true,
  ) => {
    const response = await fetch(`http://127.0.0.1:${port}${url}`, {
      method,
      headers: {
        "content-type": "application/json",
        "x-spur-origin": "cli",
        ...(agentCaller ? { "x-spur-caller-session": "fixture" } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const assign = (expectedRevision: number, id: string | null, token?: string) =>
    call(
      "PUT",
      "/tasks/api/1/assignee",
      {
        expectedRevision,
        assignee: id === null ? null : { kind: "member", id },
      },
      token,
    );
  try {
    expect(await call("POST", "/tasks", { project: "api", title: "Protected" })).toMatchObject({
      status: 201,
      body: { task: { id: "1", status: "backlog", assignee: null } },
    });
    expect(
      await call("PUT", "/tasks/api/agents/a", {
        expectedRevision: 0,
        name: "A",
        runtime: "codex",
        prompt: "first",
      }),
    ).toMatchObject({ status: 201 });
    const policy = {
      expectedRevision: 0,
      rules: [{ id: "batch", statuses: ["backlog"], agents: ["a"], trigger: { kind: "create" } }],
    };
    expect(await call("PUT", "/tasks/api/queue/policy", policy)).toMatchObject({ status: 403 });
    expect(await call("PUT", "/tasks/api/queue/policy", policy, member)).toMatchObject({
      status: 403,
    });
    expect(await call("PUT", "/tasks/api/queue/policy", policy, op)).toMatchObject({ status: 200 });
    const preview = await call("POST", "/tasks/api/queue/preview", { expectedRevision: 1 }, op);
    expect(preview.status).toBe(200);
    expect(
      await call(
        "POST",
        "/tasks/api/queue/activate",
        {
          expectedRevision: 1,
          previewId: preview.body.previewId,
        },
        op,
      ),
    ).toMatchObject({ status: 403 });

    expect(await assign(1, "outside", op)).toMatchObject({ status: 400 });
    expect(await assign(1, "human", member)).toMatchObject({ status: 403 });
    expect(await assign(1, "human", op)).toMatchObject({
      status: 200,
      body: {
        task: {
          status: "backlog",
          revision: 2,
          assignedAgent: null,
          assignee: { kind: "member", id: "human" },
        },
      },
    });
    expect(await call("GET", "/tasks/api/assigned-to-me", undefined, member)).toMatchObject({
      status: 200,
      body: { tasks: [{ id: "1", assignee: { kind: "member", id: "human" } }] },
    });
    expect(await call("GET", "/tasks/other/assigned-to-me", undefined, member)).toMatchObject({
      status: 403,
    });
    expect(await call("GET", "/tasks/api/queue")).toMatchObject({
      status: 200,
      body: { rows: [{ taskId: "1", status: "backlog", state: "waiting_for_operator" }] },
    });
    expect(await assign(1, null, op)).toMatchObject({ status: 409 });
    expect(await assign(2, null)).toMatchObject({ status: 403 });
    expect(
      await call("PATCH", "/tasks/api/1", { expectedRevision: 2, assignedAgent: null }),
    ).toMatchObject({ status: 403 });
    expect(
      await call("POST", "/tasks/api/1/status", { expectedRevision: 2, status: "done" }),
    ).toMatchObject({ status: 403 });
    expect(
      await call("POST", "/tasks", { project: "other", title: "Legacy", assignedAgent: "a" }),
    ).toMatchObject({ status: 201 });
    expect(
      await call("PATCH", "/tasks/other/1", { expectedRevision: 1, assignedAgent: null }),
    ).toMatchObject({ status: 200 });
    expect(await assign(2, null, op)).toMatchObject({
      status: 200,
      body: { task: { revision: 3, assignee: null, status: "backlog" } },
    });
    expect(await assign(3, "human", op)).toMatchObject({ status: 200 });
    const retention = { expectedRevision: 4, retentionDays: 17 };
    expect(
      await call("PATCH", "/tasks/api/1/retention", retention, undefined, false),
    ).toMatchObject({ status: 403, body: { code: "task_forbidden" } });
    expect(await call("PATCH", "/tasks/api/1/retention", retention, op)).toMatchObject({
      status: 403,
    });
    expect(await call("PATCH", "/tasks/api/1/retention", retention, op, false)).toMatchObject({
      status: 200,
      body: { task: { retentionDays: 17, revision: 5 } },
    });
    expect(
      await call(
        "PATCH",
        "/tasks/other/1/retention",
        {
          expectedRevision: 2,
          retentionDays: 10,
        },
        undefined,
        false,
      ),
    ).toMatchObject({ status: 200 });

    await daemon.stop();
    await writeFile(join(dataDir, "task-principals.json"), "malformed");
    daemon = await startServer(path, { info: () => undefined, warn: () => undefined });
    expect(
      await call("PATCH", "/tasks/api/1", { expectedRevision: 5, assignedAgent: "a" }),
    ).toMatchObject({ status: 403 });
    expect(await call("GET", "/tasks/api/1")).toMatchObject({
      status: 200,
      body: { task: { revision: 5, assignee: { kind: "member", id: "human" } } },
    });
  } finally {
    await daemon.stop();
  }
}, 40_000);
