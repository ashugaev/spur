import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { startServer } from "../../src/server.js";
import { createTempDir, findFreePort } from "../helpers/common.js";

const roots: string[] = [];
const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(stops.splice(0).map((stop) => stop()));
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function prepare() {
  const root = await createTempDir("spur-server-tasks-");
  roots.push(root);
  const dataDir = join(root, "data");
  const repoDir = join(root, "repo");
  await mkdir(dataDir, { recursive: true });
  await mkdir(repoDir, { recursive: true });
  const port = await findFreePort();
  const configPath = join(root, "spur.yaml");
  await writeFile(
    configPath,
    [
      "server:",
      "  host: 127.0.0.1",
      `  port: ${port}`,
      `dataDir: ${dataDir}`,
      `worktreeDir: ${join(root, "worktrees")}`,
      "projects:",
      "  api:",
      `    path: ${repoDir}`,
      "  web:",
      `    path: ${repoDir}`,
    ].join("\n"),
    "utf8",
  );
  return { configPath, dataDir, port };
}

async function boot(setup: Awaited<ReturnType<typeof prepare>>) {
  const server = await startServer(setup.configPath, {
    info: () => undefined,
    warn: () => undefined,
  });
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await server.stop();
  };
  stops.push(stop);
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${setup.port}${path}`, {
      method,
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  return { call, stop };
}

const taskFiles = async (dataDir: string) =>
  (await readdir(dataDir)).filter((name) => name.startsWith("tasks.sqlite"));

it("serves tasks for configured projects with no task config", async () => {
  const setup = await prepare();
  const { call } = await boot(setup);

  expect(await call("GET", "/tasks?project=api")).toEqual({ status: 200, body: { tasks: [] } });
  expect(await taskFiles(setup.dataDir)).toEqual([]);

  const created = await call("POST", "/tasks", { project: "api", title: "Fix login" });
  expect(created.status).toBe(201);
  expect(created.body).toMatchObject({
    task: { project: "api", id: "1", revision: 1, status: "backlog", title: "Fix login" },
  });

  const moved = await call("POST", "/tasks/api/1/status", {
    expectedRevision: 1,
    status: "review",
  });
  expect(moved).toMatchObject({ status: 200, body: { task: { revision: 2, status: "review" } } });
  const edited = await call("PATCH", "/tasks/api/1", { expectedRevision: 2, title: "Fix logout" });
  expect(edited).toMatchObject({
    status: 200,
    body: { task: { revision: 3, title: "Fix logout" } },
  });
  expect(await call("GET", "/tasks/api/1")).toMatchObject({
    status: 200,
    body: { task: { title: "Fix logout", status: "review" } },
  });
  expect((await call("GET", "/tasks?project=web")).body).toEqual({ tasks: [] });
});

it("returns the documented error codes and payloads verbatim", async () => {
  const setup = await prepare();
  const { call } = await boot(setup);
  await call("POST", "/tasks", { project: "api", title: "t" });

  expect(await call("GET", "/tasks")).toEqual({
    status: 400,
    body: { code: "missing_project", error: "project query parameter is required" },
  });
  expect(await call("GET", "/tasks?project=nope")).toEqual({
    status: 404,
    body: { code: "project_not_found", project: "nope", error: 'Project "nope" is not configured' },
  });
  expect(await call("GET", "/tasks/api/9")).toEqual({
    status: 404,
    body: {
      code: "task_not_found",
      project: "api",
      taskId: "9",
      error: 'Task 9 not found in project "api"',
    },
  });
  expect(await call("PATCH", "/tasks/api/1", { expectedRevision: 5, title: "x" })).toEqual({
    status: 409,
    body: { code: "revision_conflict", revision: 1, error: "Task 1 is at revision 1, not 5" },
  });
  expect(
    await call("POST", "/tasks/api/1/status", { expectedRevision: 1, status: "nope" }),
  ).toEqual({
    status: 400,
    body: {
      code: "invalid_status",
      status: "nope",
      allowed: ["backlog", "todo", "in_progress", "review", "done"],
      error: 'Unknown status "nope"; allowed: backlog, todo, in_progress, review, done',
    },
  });
  expect(
    (
      await call("POST", "/tasks", {
        project: "api",
        title: "x",
        source: { kind: "linear", externalId: "A", url: "https://x.y" },
      })
    ).body,
  ).toMatchObject({ code: "invalid_task" });
  expect(
    (await call("POST", "/tasks", { project: "api", title: "x", dependsOn: ["8"] })).body,
  ).toEqual({
    code: "unknown_dependency",
    missing: ["8"],
    error: "Unknown dependencies: 8",
  });
  expect((await call("GET", "/tasks?project=api&limit=0")).status).toBe(400);
});

it("rejects prototype-named projects without creating the store", async () => {
  const setup = await prepare();
  const { call } = await boot(setup);
  expect(await call("GET", "/tasks?project=constructor")).toMatchObject({
    status: 404,
    body: { code: "project_not_found", project: "constructor" },
  });
  expect(await call("POST", "/tasks", { project: "constructor", title: "x" })).toMatchObject({
    status: 404,
    body: { code: "project_not_found", project: "constructor" },
  });
  expect(await call("GET", "/tasks/__proto__/statuses")).toMatchObject({
    status: 404,
    body: { code: "project_not_found" },
  });
  expect(await call("GET", "/tasks/%E0%A4%A/1")).toMatchObject({ status: 404 });
  expect(await taskFiles(setup.dataDir)).toEqual([]);
});

it("round-trips list limit and cursor", async () => {
  const setup = await prepare();
  const { call } = await boot(setup);
  for (const title of ["a", "b", "c"]) await call("POST", "/tasks", { project: "api", title });

  const first = await call("GET", "/tasks?project=api&limit=2");
  const firstTasks = first.body.tasks as { id: string }[];
  expect(firstTasks.map((task) => task.id)).toEqual(["3", "2"]);
  expect(typeof first.body.nextCursor).toBe("string");
  const second = await call(
    "GET",
    `/tasks?project=api&limit=2&cursor=${encodeURIComponent(String(first.body.nextCursor))}`,
  );
  expect((second.body.tasks as { id: string }[]).map((task) => task.id)).toEqual(["1"]);
  expect(second.body).not.toHaveProperty("nextCursor");
  expect((await call("GET", "/tasks?project=api&cursor=!!")).body).toMatchObject({
    code: "invalid_task",
  });
});

it("reads and replaces the status set, and persists across a server restart", async () => {
  const setup = await prepare();
  const first = await boot(setup);
  expect(await first.call("GET", "/tasks/api/statuses")).toMatchObject({
    status: 200,
    body: { project: "api", custom: false, revision: 0, initialStatus: "backlog" },
  });
  await first.call("POST", "/tasks", { project: "api", title: "t" });
  await first.call("POST", "/tasks/api/1/status", { expectedRevision: 1, status: "in_progress" });

  const set = {
    expectedRevision: 0,
    statuses: [
      { id: "todo", name: "To do", order: 1 },
      { id: "done", name: "Done", color: "#22aa55", order: 2 },
    ],
    initialStatus: "todo",
    finalStatuses: ["done"],
  };
  expect(await first.call("POST", "/tasks/api/statuses", set)).toMatchObject({
    status: 400,
    body: { code: "statuses_in_use", inUse: [{ status: "in_progress", count: 1 }] },
  });
  await first.call("POST", "/tasks/api/1/status", { expectedRevision: 2, status: "done" });
  expect(
    await first.call("POST", "/tasks/api/statuses", { ...set, finalStatuses: [] }),
  ).toMatchObject({
    status: 400,
    body: { code: "invalid_statuses" },
  });
  expect(await first.call("POST", "/tasks/api/statuses", set)).toMatchObject({
    status: 200,
    body: { project: "api", custom: true, revision: 1, initialStatus: "todo" },
  });
  expect(await first.call("POST", "/tasks/api/statuses", set)).toMatchObject({
    status: 409,
    body: { code: "revision_conflict", revision: 1 },
  });
  await first.stop();

  const second = await boot(setup);
  expect(await second.call("GET", "/tasks/api/statuses")).toMatchObject({
    status: 200,
    body: { custom: true, revision: 1, finalStatuses: ["done"] },
  });
  expect(await second.call("GET", "/tasks/api/1")).toMatchObject({
    status: 200,
    body: { task: { status: "done", final: true, revision: 3 } },
  });
  expect(await second.call("POST", "/tasks", { project: "api", title: "after" })).toMatchObject({
    status: 201,
    body: { task: { id: "2", status: "todo" } },
  });
});
