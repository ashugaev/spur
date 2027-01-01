import { readdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { linearExternalId } from "../../src/backlog/linear.js";
import { LinearBacklogService } from "../../src/backlog/linear-backlog.js";
import * as taskStore from "../../src/task-store.js";
import { runTaskTransaction, TaskError, type TaskErrorPayload } from "../../src/tasks.js";
import type { LinearBacklogConfig } from "../../src/types.js";
import { createTempDir } from "../helpers/common.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const config: LinearBacklogConfig = {
  token: "fixture-only",
  organizationId: "org",
  teamId: "team",
  trackerProjectId: "tracker",
  stateIds: ["ready", "open"],
};
const externalId = linearExternalId("org", "issue-1");
const issueUrl = "https://linear.app/example/issue/DEV-1/fix-it";

function linearTransport(status = 200) {
  return vi.fn(async (_url: string, init: RequestInit) => {
    if (status !== 200) return new Response("denied", { status });
    const { query, variables } = JSON.parse(String(init.body)) as {
      query: string;
      variables: { team: string; project: string; states: string[] };
    };
    const team = { id: variables.team };
    const organization = { id: "org" };
    if (query.includes("query Scope")) {
      return Response.json({
        data: {
          organization,
          team: {
            ...team,
            projects: { nodes: [{ id: variables.project }] },
            states: { nodes: variables.states.map((id) => ({ id, team })) },
          },
        },
      });
    }
    return Response.json({
      data: {
        organization,
        issues: {
          nodes: [
            {
              id: "issue-1",
              identifier: "DEV-1",
              title: "Fix it",
              url: issueUrl,
              team,
              project: { id: variables.project },
              state: { id: variables.states[0] },
            },
          ],
          pageInfo: { endCursor: null, hasNextPage: false },
        },
      },
    });
  });
}

async function setup(overrides: Partial<Record<string, LinearBacklogConfig | undefined>> = {}) {
  const dataDir = await createTempDir("spur-linear-backlog-");
  roots.push(dataDir);
  const transport = linearTransport();
  const configs: Record<string, LinearBacklogConfig | undefined> = {
    api: config,
    web: config,
    plain: undefined,
    ...overrides,
  };
  const active = { dataDir };
  const service = (transportOverride = transport) =>
    new LinearBacklogService({
      hasProject: (project) => project in configs,
      getDataDir: () => active.dataDir,
      getLinearBacklog: (project) => configs[project],
      transport: transportOverride,
    });
  const db = <T>(fn: (db: DatabaseSync) => T): T => {
    const reader = new DatabaseSync(join(dataDir, "tasks.sqlite"), { readOnly: true });
    try {
      return fn(reader);
    } finally {
      reader.close();
    }
  };
  const count = (table: string) =>
    db((reader) => reader.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n);
  const makeTask = (project = "api", title = "Existing") =>
    runTaskTransaction(taskStore, dataDir, (tx) =>
      tx.create(
        project,
        {
          title,
          description: "",
          status: "backlog",
          priority: "normal",
          source: { kind: "manual" },
          links: [],
          assignedAgent: null,
          dependsOn: [],
          paused: false,
        },
        "2026-12-25T00:00:00.000Z",
      ),
    );
  return { dataDir, active, transport, service, count, db, makeTask, configs };
}

async function failure(promise: Promise<unknown>): Promise<TaskErrorPayload> {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(TaskError);
  return (error as TaskError).payload;
}

const take = { project: "api", externalId, action: "take" };

it("takes an issue into the initial status without enrollment, session or attempt", async () => {
  const { dataDir, transport, service, count, db } = await setup();
  runTaskTransaction(taskStore, dataDir, (tx) =>
    tx.putStatusSet(
      "api",
      0,
      {
        statuses: [
          { id: "queued", name: "Queued", order: 1 },
          { id: "closed", name: "Closed", order: 2 },
        ],
        initialStatus: "queued",
        finalStatuses: ["closed"],
      },
      "2026-12-25T00:00:00.000Z",
    ),
  );
  const first = await service().bind(take);
  expect(first.status).toBe(201);
  expect(first.body).toMatchObject({
    binding: {
      provider: "linear",
      organizationId: "org",
      issueId: "issue-1",
      project: "api",
      taskId: "1",
      action: "take",
    },
    replayed: false,
    task: {
      id: "1",
      title: "Fix it",
      status: "queued",
      source: { kind: "linear", externalId, url: issueUrl },
      links: [{ kind: "ticket", url: issueUrl }],
      assignedAgent: null,
    },
  });
  expect(count("tasks")).toBe(1);
  expect(
    db((reader) => reader.prepare("SELECT COUNT(*) AS n FROM task_queue_attempts").get()?.n),
  ).toBe(0);
  expect(
    db(
      (reader) =>
        reader.prepare("SELECT COUNT(*) AS n FROM task_queue_tasks WHERE enrolled = 1").get()?.n,
    ),
  ).toBe(0);
  expect(
    db(
      (reader) =>
        reader
          .prepare("SELECT COUNT(*) AS n FROM task_queue_occurrences WHERE phase = 'live'")
          .get()?.n,
    ),
  ).toBe(0);

  const calls = transport.mock.calls.length;
  const repeat = await service().bind(take);
  expect(repeat.status).toBe(200);
  expect(repeat.body).toMatchObject({ binding: { taskId: "1" }, replayed: true });
  expect(repeat.body.task).toEqual(first.body.task);
  expect(count("tasks")).toBe(1);
  expect(transport.mock.calls.length).toBe(calls);
});

it("truncates a long title to the task limit", async () => {
  const { service } = await setup();
  const transport = linearTransport();
  const long = "x".repeat(250);
  const wrapped = vi.fn(async (url: string, init: RequestInit) => {
    const response = await transport(url, init);
    const text = await response.text();
    return new Response(text.replace("Fix it", long), { status: response.status });
  });
  const result = await service(wrapped).bind(take);
  expect(result.body.task.title).toBe("x".repeat(200));
});

it("links an existing task and leaves the row unchanged", async () => {
  const { service, makeTask, dataDir } = await setup();
  const task = makeTask();
  const before = runTaskTransaction(taskStore, dataDir, (tx) => tx.get("api", task.id));
  const link = { project: "api", externalId, action: "link", taskId: task.id };
  const first = await service().bind(link);
  expect(first.status).toBe(201);
  expect(first.body).toMatchObject({
    binding: { taskId: task.id, action: "link" },
    replayed: false,
  });
  expect(runTaskTransaction(taskStore, dataDir, (tx) => tx.get("api", task.id))).toEqual(before);
  const repeat = await service().bind(link);
  expect(repeat.status).toBe(200);
  expect(repeat.body.replayed).toBe(true);
  expect(runTaskTransaction(taskStore, dataDir, (tx) => tx.get("api", task.id))).toEqual(before);
});

it("answers 404 task_not_found for a missing link target and writes no claim", async () => {
  const { service, count, makeTask } = await setup();
  makeTask();
  const payload = await failure(
    service().bind({ project: "api", externalId, action: "link", taskId: "99" }),
  );
  expect(payload.code).toBe("task_not_found");
  expect(count("task_issue_claims")).toBe(0);
});

it("commits two concurrent takes once and returns the same task to both", async () => {
  const { service, count } = await setup();
  const [a, b] = await Promise.all([service().bind(take), service().bind(take)]);
  expect([a.status, b.status].sort()).toEqual([200, 201]);
  expect(a.body.binding.taskId).toBe(b.body.binding.taskId);
  expect(count("tasks")).toBe(1);
  expect(count("task_issue_claims")).toBe(1);
});

it("answers 409 binding_conflict for every non-replay request and keeps the claim", async () => {
  const { service, makeTask, count, db, configs } = await setup();
  const task = makeTask();
  const other = makeTask("api", "Other");
  await service().bind({ project: "api", externalId, action: "link", taskId: task.id });
  const claim = () => db((reader) => reader.prepare("SELECT * FROM task_issue_claims").all());
  const stored = claim();

  for (const request of [
    { project: "api", externalId, action: "link", taskId: other.id },
    { project: "api", externalId, action: "take" },
    { project: "web", externalId, action: "take" },
  ]) {
    expect((await failure(service().bind(request))).code).toBe("binding_conflict");
  }
  expect(claim()).toEqual(stored);

  configs["api"] = { ...config, stateIds: ["ready", "open", "triage"] };
  expect((await failure(service().bind({ ...take, project: "api" }))).code).toBe(
    "binding_conflict",
  );
  expect(claim()).toEqual(stored);
  expect(count("tasks")).toBe(2);
  expect(count("task_issue_claims")).toBe(1);
});

it("answers 409 for Link after Take on the same task and Take after Link", async () => {
  const { service } = await setup();
  const first = await service().bind(take);
  const payload = await failure(
    service().bind({
      project: "api",
      externalId,
      action: "link",
      taskId: first.body.binding.taskId,
    }),
  );
  expect(payload.code).toBe("binding_conflict");
  expect(payload).not.toHaveProperty("taskId");
});

it("reads null receipt from a store without claim table and then commits first", async () => {
  const { service, makeTask, db } = await setup();
  makeTask();
  const result = await service().bind({ ...take });
  expect(result.status).toBe(201);
  expect(
    db((reader) => reader.prepare("SELECT COUNT(*) AS n FROM task_issue_claims").get()?.n),
  ).toBe(1);
});

it("rolls back the task and claim when the claim insert fails", async () => {
  const { service, count, dataDir } = await setup();
  await service().bind(take);
  runTaskTransaction(taskStore, dataDir, (tx) => {
    tx.db.exec(`
      DELETE FROM task_issue_claims;
      CREATE TRIGGER reject_claim BEFORE INSERT ON task_issue_claims
      BEGIN SELECT RAISE(ABORT, 'fixture claim rejected'); END;
    `);
  });
  const before = count("tasks");
  await expect(service().bind(take)).rejects.toThrow("fixture claim rejected");
  expect(count("tasks")).toBe(before);
  expect(count("task_issue_claims")).toBe(0);
});

it("answers 503 for a Linear failure and 404 for an absent or foreign issue, writing nothing", async () => {
  const { service, dataDir } = await setup();
  const denied = await failure(service(linearTransport(401)).bind(take));
  expect(denied).toMatchObject({ code: "linear_unavailable", reason: "auth" });
  for (const id of [
    linearExternalId("org", "missing"),
    linearExternalId("foreign-org", "issue-1"),
    "not-an-id",
  ]) {
    expect((await failure(service().bind({ ...take, externalId: id }))).code).toBe(
      "issue_not_in_backlog",
    );
  }
  expect(readdirSync(dataDir).filter((name) => name.startsWith("tasks.sqlite"))).toEqual([]);
});

it("answers 404 linear_not_configured and creates no store when Linear is off", async () => {
  const { service, dataDir, transport } = await setup();
  expect((await failure(service().bind({ ...take, project: "plain" }))).code).toBe(
    "linear_not_configured",
  );
  expect((await failure(service().list(new URLSearchParams({ project: "plain" })))).code).toBe(
    "linear_not_configured",
  );
  expect((await failure(service().bind({ ...take, project: "nope" }))).code).toBe(
    "project_not_found",
  );
  expect((await failure(service().list(new URLSearchParams()))).code).toBe("missing_project");
  expect(readdirSync(dataDir)).toEqual([]);
  expect(transport).not.toHaveBeenCalled();
});

it("lists verified issues without creating a store", async () => {
  const { service, dataDir } = await setup();
  expect(await service().list(new URLSearchParams({ project: "api" }))).toEqual({
    items: [{ externalId, key: "DEV-1", title: "Fix it", url: issueUrl }],
    truncated: false,
  });
  expect(readdirSync(dataDir)).toEqual([]);
});

it("rejects malformed bodies as invalid_task", async () => {
  const { service } = await setup();
  for (const body of [
    {},
    { ...take, extra: 1 },
    { ...take, taskId: "1" },
    { project: "api", externalId, action: "link" },
    { project: "api", externalId, action: "link", taskId: "abc" },
  ]) {
    expect((await failure(service().bind(body))).code).toBe("invalid_task");
  }
});

it("writes nothing when the config scope changes between the Linear read and the commit", async () => {
  for (const next of [undefined, { ...config, stateIds: ["ready", "open", "triage"] }]) {
    const { service, configs, transport, count, db } = await setup();
    const swapping = vi.fn(async (url: string, init: RequestInit) => {
      const response = await transport(url, init);
      if (String(init.body).includes("query Issues")) configs["api"] = next;
      return response;
    });
    const payload = await failure(service(swapping).bind(take));
    expect(payload.code).toBe(next ? "binding_conflict" : "linear_not_configured");
    expect(count("tasks")).toBe(0);
    expect(
      db((reader) =>
        reader.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'task_issue_claim%'").all(),
      ),
    ).toEqual([]);
  }
});

it("writes nothing when the task store changes between the Linear read and the commit", async () => {
  const { service, active, dataDir, transport, count, db } = await setup();
  const next = await createTempDir("spur-linear-backlog-next-");
  roots.push(next);
  const swapping = vi.fn(async (url: string, init: RequestInit) => {
    const response = await transport(url, init);
    if (String(init.body).includes("query Issues")) active.dataDir = next;
    return response;
  });
  const payload = await failure(service(swapping).bind(take));
  expect(payload.code).toBe("binding_conflict");
  expect(count("tasks")).toBe(0);
  expect(
    db((reader) =>
      reader.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'task_issue_claim%'").all(),
    ),
  ).toEqual([]);
  expect(readdirSync(next)).toEqual([]);

  const retry = await service().bind(take);
  expect(retry.status).toBe(201);
  expect(dataDir).not.toBe(next);
  expect(runTaskTransaction(taskStore, next, (tx) => tx.list("api", { limit: 10 }))).toHaveLength(
    1,
  );
});
