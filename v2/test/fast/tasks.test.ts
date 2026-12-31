import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished } from "vitest";
import { eventLogPath } from "../../src/event-log.js";
import {
  DEFAULT_TASK_STATUSES,
  TaskError,
  TaskService,
  runTaskTransaction,
  type TaskErrorPayload,
  type TaskView,
} from "../../src/tasks.js";
import { TaskAgentService } from "../../src/task-agents.js";
import { TaskStore } from "../../src/task-store.js";
import { createTempDir } from "../helpers/common.js";

async function setup() {
  const dataDir = await createTempDir("spur-tasks-");
  const projects = ["api", "web"];
  const service = new TaskService({
    hasProject: (project) => projects.includes(project),
    getDataDir: () => dataDir,
  });
  const files = () => readdirSync(dataDir).filter((name) => name.startsWith("tasks.sqlite"));
  const events = () => {
    try {
      return readFileSync(eventLogPath(dataDir), "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { event: string; projectId?: string; details: unknown })
        .filter((entry) => entry.event.startsWith("task."));
    } catch {
      return [];
    }
  };
  return { service, dataDir, files, events };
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
  payload: TaskErrorPayload,
): Promise<void> {
  const error = await failure(promise);
  expect(error.statusCode).toBe(statusCode);
  expect(error.payload).toEqual(payload);
}

const customSet = {
  expectedRevision: 0,
  statuses: [
    { id: "todo", name: "To do", order: 1 },
    { id: "doing", name: "Doing", order: 2 },
    { id: "done", name: "Done", color: "#22aa55", order: 3 },
  ],
  initialStatus: "todo",
  finalStatuses: ["done"],
};

it("archives final tasks and invalidates the archive when their status stops being final", async () => {
  const { service, events } = await setup();
  const created = await service.create({ project: "api", title: "Ship" });
  const { id } = created.task;
  expect(created.task).toMatchObject({ archivedAt: null, retentionDays: null });
  await expect(
    service.updateRetention("api", id, { expectedRevision: 1, archived: true }),
  ).rejects.toMatchObject({ statusCode: 409, payload: { code: "task_not_final" } });
  const { task: policy } = await service.updateRetention("api", id, {
    expectedRevision: 1,
    retentionDays: 30,
  });
  expect(policy).toMatchObject({ archivedAt: null, retentionDays: 30, revision: 2 });
  await service.changeStatus("api", id, { expectedRevision: 2, status: "done" });
  const archived = await service.updateRetention("api", id, {
    expectedRevision: 3,
    archived: true,
  });
  expect(archived.task).toMatchObject({ archivedAt: expect.any(String), revision: 4 });
  await expect(
    service.updateRetention("api", id, { expectedRevision: 3, archived: true }),
  ).rejects.toMatchObject({ payload: { code: "revision_conflict", revision: 4 } });
  expect(await service.updateRetention("api", id, { expectedRevision: 4, archived: true })).toEqual(
    archived,
  );
  expect(events().at(-1)?.details).toEqual({ taskId: id, revision: 4, fields: ["archivedAt"] });

  await service.setStatuses("api", {
    ...DEFAULT_TASK_STATUSES,
    expectedRevision: 0,
    finalStatuses: ["done", "review"],
  });
  const review = await service.changeStatus("api", id, { expectedRevision: 4, status: "review" });
  expect(review.task.archivedAt).toBe(archived.task.archivedAt);
  await service.setStatuses("api", { ...DEFAULT_TASK_STATUSES, expectedRevision: 1 });
  expect((await service.get("api", id)).task).toMatchObject({
    archivedAt: null,
    retentionDays: 30,
    revision: 6,
  });
  await service.setStatuses("api", {
    ...DEFAULT_TASK_STATUSES,
    expectedRevision: 2,
    finalStatuses: ["done", "review"],
  });
  expect((await service.get("api", id)).task.archivedAt).toBeNull();
  await service.updateRetention("api", id, { expectedRevision: 6, archived: true });
  const reopened = await service.changeStatus("api", id, { expectedRevision: 7, status: "todo" });
  expect(reopened.task).toMatchObject({ archivedAt: null, retentionDays: 30, revision: 8 });
});

it("returns 404 for unconfigured and prototype project names without touching the store", async () => {
  const { service, files } = await setup();
  for (const project of ["nope", "constructor", "__proto__", "toString"]) {
    const missing = {
      code: "project_not_found",
      project,
      error: `Project "${project}" is not configured`,
    } as const;
    await expectError(service.list(new URLSearchParams({ project })), 404, missing);
    await expectError(service.get(project, "1"), 404, missing);
    await expectError(service.create({ project, title: "x" }), 404, missing);
    await expectError(
      service.update(project, "1", { expectedRevision: 1, title: "x" }),
      404,
      missing,
    );
    await expectError(
      service.changeStatus(project, "1", { expectedRevision: 1, status: "todo" }),
      404,
      missing,
    );
    await expectError(service.getStatuses(project), 404, missing);
    await expectError(service.setStatuses(project, customSet), 404, missing);
  }
  expect(files()).toEqual([]);
});

it("reads a fresh data dir as empty and defaults, leaving no file", async () => {
  const { service, files } = await setup();
  expect(await service.list(new URLSearchParams({ project: "api" }))).toEqual({ tasks: [] });
  expect(await service.getStatuses("api")).toEqual({
    project: "api",
    custom: false,
    revision: 0,
    ...DEFAULT_TASK_STATUSES,
  });
  await expectError(service.get("api", "1"), 404, {
    code: "task_not_found",
    project: "api",
    taskId: "1",
    error: 'Task 1 not found in project "api"',
  });
  await expectError(service.list(new URLSearchParams()), 400, {
    code: "missing_project",
    error: "project query parameter is required",
  });
  expect(files()).toEqual([]);
});

it("creates in the initial status with defaults and logs task.created", async () => {
  const { service, events } = await setup();
  const { task } = await service.create({
    project: "api",
    title: "  Fix login  ",
    priority: "high",
    links: [{ kind: "pr", url: "https://example.com/pull/1" }],
    assignedAgent: "claude",
    paused: true,
  });
  expect(task).toMatchObject({
    project: "api",
    id: "1",
    revision: 1,
    title: "Fix login",
    description: "",
    status: "backlog",
    final: false,
    priority: "high",
    source: { kind: "manual" },
    assignedAgent: "claude",
    dependsOn: [],
    paused: true,
  });
  expect((await service.create({ project: "web", title: "Other" })).task.id).toBe("1");
  expect(events()[0]).toMatchObject({
    event: "task.created",
    projectId: "api",
    details: { taskId: "1", revision: 1, status: "backlog" },
  });
  expect(JSON.stringify(events())).not.toContain("Fix login");
});

it("rejects a source or unknown field in the create body and malformed fields", async () => {
  const { service, files } = await setup();
  for (const body of [
    { project: "api", title: "x", source: { kind: "linear", externalId: "A", url: "https://x.y" } },
    { project: "api" },
    { project: "api", title: "   " },
    { project: "api", title: "x", priority: "asap" },
    { project: "api", title: "x", links: [{ kind: "url", url: "javascript:alert(1)" }] },
    { project: "api", title: "x", links: [{ kind: "branch", name: "has space" }] },
    { project: "api", title: "x", assignedAgent: "bad agent" },
    { project: "api", title: "x", dependsOn: ["1", "1"] },
  ]) {
    expect((await failure(service.create(body))).payload.code).toBe("invalid_task");
  }
  expect(files()).toEqual([]);
});

it("pages newest first by cursor and rejects bad limit or cursor", async () => {
  const { service } = await setup();
  for (let index = 1; index <= 120; index += 1) {
    await service.create({ project: "api", title: `t${index}` });
  }
  const pages: TaskView[][] = [];
  let cursor: string | undefined;
  const cursors: (string | undefined)[] = [];
  do {
    const query = new URLSearchParams({ project: "api" });
    if (cursor) query.set("cursor", cursor);
    const page: { tasks: TaskView[]; nextCursor?: string } = await service.list(query);
    pages.push(page.tasks);
    cursors.push(page.nextCursor);
    cursor = page.nextCursor;
  } while (cursor);
  expect(pages.map((page) => page.length)).toEqual([50, 50, 20]);
  expect(cursors.map((entry) => entry !== undefined)).toEqual([true, true, false]);
  const ids = pages.flat().map((task) => Number(task.id));
  expect(ids).toEqual(Array.from({ length: 120 }, (_, index) => 120 - index));

  const small = await service.list(new URLSearchParams({ project: "api", limit: "2" }));
  expect(small.tasks.map((task) => task.id)).toEqual(["120", "119"]);
  for (const params of [
    { limit: "0" },
    { limit: "101" },
    { limit: "x" },
    { cursor: "!!" },
    { cursor: Buffer.from("abc").toString("base64url") },
    { cursor: Buffer.from("0").toString("base64url") },
  ]) {
    const error = await failure(service.list(new URLSearchParams({ project: "api", ...params })));
    expect(error.statusCode).toBe(400);
    expect(error.payload.code).toBe("invalid_task");
  }
});

it("changes status within the set, no-ops on same status, rejects invalid and stale", async () => {
  const { service, events } = await setup();
  await service.create({ project: "api", title: "t" });

  const moved = await service.changeStatus("api", "1", {
    expectedRevision: 1,
    status: "in_progress",
  });
  expect(moved.task).toMatchObject({ revision: 2, status: "in_progress", final: false });
  const done = await service.changeStatus("api", "1", { expectedRevision: 2, status: "done" });
  expect(done.task).toMatchObject({ revision: 3, status: "done", final: true });

  const same = await service.changeStatus("api", "1", { expectedRevision: 3, status: "done" });
  expect(same.task.revision).toBe(3);
  await expectError(
    service.changeStatus("api", "1", { expectedRevision: 1, status: "done" }),
    409,
    { code: "revision_conflict", revision: 3, error: "Task 1 is at revision 3, not 1" },
  );
  await expectError(
    service.changeStatus("api", "1", { expectedRevision: 3, status: "nope" }),
    400,
    {
      code: "invalid_status",
      status: "nope",
      allowed: ["backlog", "todo", "in_progress", "review", "done"],
      error: 'Unknown status "nope"; allowed: backlog, todo, in_progress, review, done',
    },
  );
  await expectError(
    service.changeStatus("api", "9", { expectedRevision: 1, status: "done" }),
    404,
    {
      code: "task_not_found",
      project: "api",
      taskId: "9",
      error: 'Task 9 not found in project "api"',
    },
  );
  expect(events().map((entry) => entry.event)).toEqual([
    "task.created",
    "task.status_changed",
    "task.status_changed",
  ]);
  expect(events()[1]?.details).toEqual({
    taskId: "1",
    revision: 2,
    from: "backlog",
    to: "in_progress",
    final: false,
  });
  expect(events()[2]?.details).toMatchObject({ to: "done", final: true });
});

it("updates fields under a revision check, no-ops unchanged, logs sorted changed fields", async () => {
  const { service, events } = await setup();
  await service.create({ project: "api", title: "t", description: "d" });

  await expectError(service.update("api", "1", { expectedRevision: 1 }), 400, {
    code: "no_changes_requested",
    error: "Supply at least one editable field",
  });
  expect(
    (await failure(service.update("api", "1", { expectedRevision: 1, status: "done" }))).payload
      .code,
  ).toBe("invalid_task");

  const unchanged = await service.update("api", "1", {
    expectedRevision: 1,
    title: "t",
    description: "d",
  });
  expect(unchanged.task.revision).toBe(1);
  const edited = await service.update("api", "1", {
    expectedRevision: 1,
    title: "t2",
    paused: true,
    assignedAgent: "codex",
  });
  expect(edited.task).toMatchObject({
    revision: 2,
    title: "t2",
    paused: true,
    assignedAgent: "codex",
  });
  const cleared = await service.update("api", "1", { expectedRevision: 2, assignedAgent: null });
  expect(cleared.task.assignedAgent).toBeNull();
  await expectError(service.update("api", "1", { expectedRevision: 2, title: "late" }), 409, {
    code: "revision_conflict",
    revision: 3,
    error: "Task 1 is at revision 3, not 2",
  });
  expect(events().map((entry) => entry.details)).toEqual([
    { taskId: "1", revision: 1, status: "backlog" },
    { taskId: "1", revision: 2, fields: ["assignedAgent", "paused", "title"] },
    { taskId: "1", revision: 3, fields: ["assignedAgent"] },
  ]);
});

it("validates dependencies: unknown, self, and cycles", async () => {
  const { service } = await setup();
  await expectError(service.create({ project: "api", title: "x", dependsOn: ["7"] }), 400, {
    code: "unknown_dependency",
    missing: ["7"],
    error: "Unknown dependencies: 7",
  });
  await service.create({ project: "api", title: "one" });
  await service.create({ project: "api", title: "two", dependsOn: ["1"] });
  await service.create({ project: "api", title: "three", dependsOn: ["2"] });
  await expectError(service.update("api", "1", { expectedRevision: 1, dependsOn: ["1"] }), 400, {
    code: "dependency_cycle",
    cycle: ["1", "1"],
    error: "Dependency cycle: 1 -> 1",
  });
  await expectError(service.update("api", "1", { expectedRevision: 1, dependsOn: ["3"] }), 400, {
    code: "dependency_cycle",
    cycle: ["1", "3", "2", "1"],
    error: "Dependency cycle: 1 -> 3 -> 2 -> 1",
  });
  await expectError(service.update("api", "1", { expectedRevision: 1, dependsOn: ["9"] }), 400, {
    code: "unknown_dependency",
    missing: ["9"],
    error: "Unknown dependencies: 9",
  });
  const ok = await service.update("api", "3", { expectedRevision: 1, dependsOn: ["1", "2"] });
  expect(ok.task.dependsOn).toEqual(["1", "2"]);
});

it("accepts a deep dependency chain and reports the full cycle when closed", async () => {
  const { service, dataDir } = await setup();
  const store = new TaskStore(dataDir);
  onTestFinished(() => store.close());
  const depth = 5000;
  store.transaction(({ db }) => {
    const insert = db.prepare(
      "INSERT INTO tasks (project_id, id, revision, title, depends_on) VALUES ('api', ?, 1, 'task', ?)",
    );
    for (let id = 1; id <= depth; id++) {
      insert.run(String(id), JSON.stringify(id === 1 ? [] : [String(id - 1)]));
    }
    insert.run(String(depth + 1), "[]");
  });
  const patch = { expectedRevision: 1, dependsOn: [String(depth)] };
  const { task } = await service.update("api", String(depth + 1), patch);
  expect(task.dependsOn).toEqual(patch.dependsOn);
  const cycle = ["1", ...Array.from({ length: depth + 1 }, (_, i) => String(depth + 1 - i))];
  await expectError(
    service.update("api", "1", { expectedRevision: 1, dependsOn: [task.id] }),
    400,
    {
      code: "dependency_cycle",
      cycle,
      error: `Dependency cycle: ${cycle.join(" -> ")}`,
    },
  );
});

it("replaces the status set with revision CAS and applies it to new tasks", async () => {
  const { service, events } = await setup();
  const view = await service.setStatuses("api", {
    ...customSet,
    statuses: [...customSet.statuses].reverse(),
  });
  expect(view).toEqual({
    project: "api",
    custom: true,
    revision: 1,
    statuses: customSet.statuses,
    initialStatus: "todo",
    finalStatuses: ["done"],
  });
  expect(await service.getStatuses("api")).toEqual(view);
  expect((await service.getStatuses("web")).custom).toBe(false);
  expect((await service.create({ project: "api", title: "t" })).task.status).toBe("todo");
  expect((await service.create({ project: "web", title: "t" })).task.status).toBe("backlog");

  await expectError(service.setStatuses("api", customSet), 409, {
    code: "revision_conflict",
    revision: 1,
    error: "Status set is at revision 1",
  });
  const second = await service.setStatuses("api", {
    ...customSet,
    expectedRevision: 1,
    initialStatus: "doing",
  });
  expect(second.revision).toBe(2);
  expect(
    events()
      .filter((entry) => entry.event === "task.statuses_changed")
      .map((entry) => entry.details),
  ).toEqual([
    {
      revision: 1,
      statusIds: ["todo", "doing", "done"],
      initialStatus: "todo",
      finalStatuses: ["done"],
    },
    {
      revision: 2,
      statusIds: ["todo", "doing", "done"],
      initialStatus: "doing",
      finalStatuses: ["done"],
    },
  ]);
});

it("rejects removing an in-use status and writes nothing", async () => {
  const { service, events } = await setup();
  await service.create({ project: "api", title: "a" });
  await service.create({ project: "api", title: "b" });
  await service.changeStatus("api", "2", { expectedRevision: 1, status: "in_progress" });
  const before = events().length;

  await expectError(service.setStatuses("api", customSet), 400, {
    code: "statuses_in_use",
    inUse: [
      { status: "backlog", count: 1 },
      { status: "in_progress", count: 1 },
    ],
    error: "Statuses in use by tasks: backlog (1), in_progress (1)",
  });
  expect((await service.getStatuses("api")).custom).toBe(false);
  expect(events().length).toBe(before);
});

it("rejects removing a status an agent ON DONE rule names and writes nothing", async () => {
  const { service, dataDir, events } = await setup();
  const agents = new TaskAgentService({
    hasProject: (project) => project === "api",
    getDataDir: () => dataDir,
    spawn: () => Promise.reject(new Error("no spawn")),
    findSpawn: () => undefined,
    getSession: () => Promise.reject(new Error("no session")),
  });
  await agents.put("api", "dev", {
    expectedRevision: 0,
    name: "Dev",
    runtime: "claude",
    prompt: "Work",
    onDone: [{ from: "in_progress", to: "review" }],
  });
  const before = events().length;
  const keepsTodo = {
    ...customSet,
    statuses: [
      { id: "backlog", name: "Backlog", order: 1 },
      { id: "review", name: "Review", order: 2 },
      { id: "done", name: "Done", order: 3 },
    ],
    initialStatus: "backlog",
  };

  await expectError(service.setStatuses("api", keepsTodo), 400, {
    code: "statuses_referenced",
    references: [{ agent: "dev", status: "in_progress" }],
    error: "Statuses named by agent ON DONE rules: in_progress (dev)",
  });
  expect((await service.getStatuses("api")).custom).toBe(false);
  expect(events().length).toBe(before);
  const withInProgress = {
    ...keepsTodo,
    statuses: [...keepsTodo.statuses, { id: "in_progress", name: "Doing", order: 4 }],
  };
  expect(await service.setStatuses("api", withInProgress)).toMatchObject({ revision: 1 });
});

it("rejects invalid status sets with a reason", async () => {
  const { service, files } = await setup();
  const status = (id: string, order: number, extra = {}) => ({ id, name: id, order, ...extra });
  const cases: [string, Record<string, unknown>][] = [
    [
      "duplicate status id",
      { statuses: [status("a", 1), status("a", 2)], initialStatus: "a", finalStatuses: ["a"] },
    ],
    [
      "duplicate order 1",
      { statuses: [status("a", 1), status("b", 1)], initialStatus: "a", finalStatuses: ["b"] },
    ],
    [
      "color must match",
      {
        statuses: [status("a", 1), status("b", 2, { color: "red" })],
        initialStatus: "a",
        finalStatuses: ["b"],
      },
    ],
    [
      'initialStatus "z" is not in statuses',
      { statuses: [status("a", 1), status("b", 2)], initialStatus: "z", finalStatuses: ["b"] },
    ],
    [
      "initialStatus must not be a final status",
      { statuses: [status("a", 1), status("b", 2)], initialStatus: "a", finalStatuses: ["a", "b"] },
    ],
    [
      "finalStatuses must have 1+",
      { statuses: [status("a", 1), status("b", 2)], initialStatus: "a", finalStatuses: [] },
    ],
    [
      'final status "q" is not in statuses',
      { statuses: [status("a", 1), status("b", 2)], initialStatus: "a", finalStatuses: ["q"] },
    ],
    [
      "must match",
      { statuses: [status("bad id", 1), status("b", 2)], initialStatus: "b", finalStatuses: ["b"] },
    ],
    ["1..50", { statuses: [], initialStatus: "a", finalStatuses: ["a"] }],
  ];
  for (const [reason, body] of cases) {
    const error = await failure(service.setStatuses("api", { expectedRevision: 0, ...body }));
    expect(error.statusCode).toBe(400);
    expect(error.payload).toMatchObject({ code: "invalid_statuses" });
    expect((error.payload as { reason: string }).reason).toContain(reason);
  }
  const shape = await failure(service.setStatuses("api", { expectedRevision: 0, statuses: "x" }));
  expect(shape.payload.code).toBe("invalid_statuses");
  expect(files()).toEqual([]);
});

it("reads a linear-source task created through a store transaction unchanged", async () => {
  const { service, dataDir } = await setup();
  const source = {
    kind: "linear" as const,
    externalId: "ALE-254",
    url: "https://linear.app/x/ALE-254",
  };
  const store = new TaskStore(dataDir);
  onTestFinished(() => store.close());
  store.transaction((tx) =>
    tx.create(
      "api",
      {
        title: "Take",
        description: "",
        status: "backlog",
        priority: "normal",
        source,
        links: [],
        assignedAgent: null,
        dependsOn: [],
        paused: false,
      },
      "2026-01-01T00:00:00.000Z",
    ),
  );
  expect((await service.get("api", "1")).task.source).toEqual(source);
  expect((await service.list(new URLSearchParams({ project: "api" }))).tasks[0]?.source).toEqual(
    source,
  );
});

it("serves migrated caller-chosen v0 ids: paging, lookup, dependencies, other projects intact", async () => {
  const { service, dataDir } = await setup();
  const legacy = new DatabaseSync(join(dataDir, "tasks.sqlite"));
  legacy.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE tasks (
      project_id TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL, title TEXT NOT NULL,
      PRIMARY KEY (project_id, id)
    );
    INSERT INTO tasks VALUES ('api', 'shared', 1, 'shared'), ('api', '7', 1, 'seven'),
      ('api', '007', 1, 'bond'), ('api', 'abc', 1, 'abc'),
      ('api', '1000000000000000', 1, 'big'), ('api', '3', 1, 'three'),
      ('api', '999999999999999', 1, 'top'), ('web', 'abc', 1, 'abc');
  `);
  legacy.close();

  const seen: string[] = [];
  let cursor: string | undefined;
  do {
    const query = new URLSearchParams({ project: "api", limit: "1" });
    if (cursor) query.set("cursor", cursor);
    const page: { tasks: TaskView[]; nextCursor?: string } = await service.list(query);
    seen.push(...page.tasks.map((task) => `${task.id}:${task.title}`));
    cursor = page.nextCursor;
  } while (cursor && seen.length < 20);
  expect(seen).toEqual([
    "999999999999999:top",
    "7:seven",
    "5:big",
    "4:abc",
    "3:three",
    "2:bond",
    "1:shared",
  ]);
  expect((await service.get("api", "2")).task.title).toBe("bond");
  expect((await service.get("web", "1")).task.title).toBe("abc");
  const created = await service.create({ project: "web", title: "next", dependsOn: ["1"] });
  expect(created.task).toMatchObject({ id: "2", dependsOn: ["1"] });
  await service.update("api", "4", { expectedRevision: 1, dependsOn: ["1", "2"] });
});

it("runTaskTransaction maps a locked store to task_store_busy and closes after success and throw", async () => {
  const dataDir = await createTempDir("spur-tasks-");
  const storeModule = await import("../../src/task-store.js");
  const created = runTaskTransaction(storeModule, dataDir, (tx) =>
    tx.create(
      "api",
      {
        title: "t",
        description: "",
        status: "backlog",
        priority: "normal",
        source: { kind: "manual" },
        links: [],
        assignedAgent: null,
        dependsOn: [],
        paused: false,
      },
      new Date().toISOString(),
    ),
  );
  expect(created.id).toBe("1");
  expect(() =>
    runTaskTransaction(storeModule, dataDir, () => {
      throw new Error("boom");
    }),
  ).toThrow("boom");

  const holder = new DatabaseSync(join(dataDir, "tasks.sqlite"));
  onTestFinished(() => holder.close());
  holder.exec("BEGIN IMMEDIATE");
  let busy: unknown;
  try {
    runTaskTransaction(storeModule, dataDir, () => undefined);
  } catch (error) {
    busy = error;
  }
  expect(busy).toBeInstanceOf(TaskError);
  expect((busy as TaskError).statusCode).toBe(503);
  expect((busy as TaskError).payload.code).toBe("task_store_busy");
  holder.exec("ROLLBACK");

  // Closed after success and after throw: a raw writer takes the lock at once.
  holder.exec("BEGIN IMMEDIATE");
  holder.exec("ROLLBACK");
});

it("maps the task worktree codes to 409", () => {
  const busy = new TaskError({
    code: "task_writer_busy",
    project: "p",
    taskId: "1",
    holder: "p-aaaa",
    error: "busy",
  });
  const conflict = new TaskError({
    code: "task_worktree_conflict",
    project: "p",
    taskId: "1",
    error: "retry",
  });
  expect([busy.statusCode, conflict.statusCode]).toEqual([409, 409]);
});
