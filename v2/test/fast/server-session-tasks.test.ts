import { mkdir, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sessionFilePath, writeSession } from "../../src/metadata.js";
import { startServer } from "../../src/server.js";
import { SessionService } from "../../src/session-service.js";
import type { SessionRecord } from "../../src/types.js";
import { createTempDir, execFileAsync, findFreePort } from "../helpers/common.js";

const roots: string[] = [];
const stops: (() => Promise<void>)[] = [];

beforeEach(() => {
  // No periodic runtime work races the fixture; the sweep is the one startup task under test.
  vi.spyOn(SessionService.prototype, "startBackgroundLoops").mockImplementation(() => {});
});

afterEach(async () => {
  await Promise.all(stops.splice(0).map((stop) => stop()));
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function prepare() {
  const root = await createTempDir("spur-server-session-tasks-");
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
      "  demo:",
      `    path: ${repoDir}`,
    ].join("\n"),
    "utf8",
  );
  let tick = Date.parse("2026-01-01T00:00:00.000Z");
  const legacy = (id: string, overrides: Partial<SessionRecord> = {}) => {
    tick += 1000;
    const at = new Date(tick).toISOString();
    writeSession(dataDir, {
      id,
      project: "demo",
      agent: "claude",
      prompt: `prompt of ${id}`,
      branch: "main",
      worktree: false,
      worktreePath: repoDir,
      tmuxSession: id,
      launchCommand: "",
      status: "completed",
      createdAt: at,
      updatedAt: at,
      ...overrides,
    });
  };
  // Two desks, three sessions.
  const seedDesks = () => {
    legacy("demo-aaaa");
    legacy("demo-bbbb", { workspaceId: "demo-aaaa" });
    legacy("demo-cccc");
  };
  const raw = (id: string) =>
    JSON.parse(readFileSync(sessionFilePath(dataDir, "demo", id), "utf8")) as SessionRecord;
  const rawIn = (project: string, id: string) =>
    JSON.parse(readFileSync(sessionFilePath(dataDir, project, id), "utf8")) as SessionRecord;
  return { configPath, dataDir, port, legacy, seedDesks, raw, rawIn };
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
  return { server, call, stop };
}

const demoTaskCount = async (call: Awaited<ReturnType<typeof boot>>["call"]) =>
  ((await call("GET", "/tasks?project=demo")).body["tasks"] as unknown[]).length;

it("H1 list views bind nothing; single-session reads bind once per desk across concurrent routes", async () => {
  vi.spyOn(SessionService.prototype, "startTaskBindingSweep").mockImplementation(() => {});
  const setup = await prepare();
  setup.seedDesks();
  const { call } = await boot(setup);

  for (const view of ["full", "dashboard"]) {
    const rows = (await call("GET", `/sessions?includeCompleted=1&view=${view}`))
      .body as unknown as { taskId?: string }[];
    expect(rows.some((row) => row.taskId !== undefined)).toBe(false);
  }
  expect(await demoTaskCount(call)).toBe(0);
  for (const id of ["demo-aaaa", "demo-bbbb", "demo-cccc"])
    expect(setup.raw(id).taskId).toBeUndefined();

  const reads = await Promise.all(
    ["demo-aaaa", "demo-bbbb", "demo-cccc", "demo-bbbb", "demo-aaaa", "demo-cccc"].map((id) =>
      call("GET", `/sessions/${id}`),
    ),
  );
  expect(reads.every((read) => read.status === 200)).toBe(true);
  expect(await demoTaskCount(call)).toBe(2);

  const listed = (await call("GET", "/sessions?includeCompleted=1")).body as unknown as {
    id: string;
    taskId: string;
  }[];
  const byId = new Map(listed.map((row) => [row.id, row.taskId]));
  expect(byId.get("demo-aaaa")).toBe(byId.get("demo-bbbb"));
  expect(byId.get("demo-cccc")).toBeTruthy();
  expect(byId.get("demo-cccc")).not.toBe(byId.get("demo-aaaa"));
});

it("H1b the summary view binds nothing and adds no taskId to its rows", async () => {
  vi.spyOn(SessionService.prototype, "startTaskBindingSweep").mockImplementation(() => {});
  const setup = await prepare();
  setup.seedDesks();
  const { call } = await boot(setup);

  const summary = await call("GET", "/sessions?view=summary");
  expect(summary.status).toBe(200);
  expect(JSON.stringify(summary.body)).not.toContain("taskId");
  for (const id of ["demo-aaaa", "demo-bbbb", "demo-cccc"])
    expect(setup.raw(id).taskId).toBeUndefined();
  expect(await demoTaskCount(call)).toBe(0);
});

it("H2 a restart keeps the task ids and creates no new tasks", async () => {
  const setup = await prepare();
  setup.seedDesks();
  const first = await boot(setup);
  await first.server.settleBackgroundSpawns();
  const ids = ["demo-aaaa", "demo-bbbb", "demo-cccc"].map((id) => setup.raw(id).taskId);
  expect(ids.every(Boolean)).toBe(true);
  await first.stop();

  const second = await boot(setup);
  await second.server.settleBackgroundSpawns();
  expect(["demo-aaaa", "demo-bbbb", "demo-cccc"].map((id) => setup.raw(id).taskId)).toEqual(ids);
  expect(await demoTaskCount(second.call)).toBe(2);
});

it("H3 spawn taskId errors map to 404, 400 and never write a record", async () => {
  vi.spyOn(SessionService.prototype, "startTaskBindingSweep").mockImplementation(() => {});
  const setup = await prepare();
  const { call } = await boot(setup);
  for (const path of ["/sessions", "/sessions/background"]) {
    const unknown = await call("POST", path, { project: "demo", prompt: "x", taskId: "999" });
    expect(unknown.status).toBe(404);
    expect(unknown.body).toMatchObject({
      code: "task_not_found",
      project: "demo",
      taskId: "999",
      error: expect.any(String),
    });
    const wrongType = await call("POST", path, { project: "demo", prompt: "x", taskId: 5 });
    expect(wrongType.status).toBe(400);
    expect(wrongType.body).toMatchObject({ code: "invalid_task" });
    const combined = await call("POST", path, {
      project: "demo",
      prompt: "x",
      taskId: "1",
      reuseWorkspaceSessionId: "demo-aaaa",
    });
    expect(combined.status).toBe(400);
    expect(combined.body).toMatchObject({ code: "invalid_task" });
  }
  expect((await call("GET", "/sessions")).body).toEqual([]);
});

it("H5 daemon start sweeps legacy desks before any /sessions read", async () => {
  const setup = await prepare();
  setup.seedDesks();
  const { server, call } = await boot(setup);
  await server.settleBackgroundSpawns();
  for (const id of ["demo-aaaa", "demo-bbbb", "demo-cccc"])
    expect(setup.raw(id).taskId).toBeTruthy();
  expect(await demoTaskCount(call)).toBe(2);
});

it("H7 task routes accept a bootstrap project spawn's task; unknown projects stay 404", async () => {
  vi.spyOn(SessionService.prototype, "startTaskBindingSweep").mockImplementation(() => {});
  const setup = await prepare();
  const { call } = await boot(setup);

  const created = await call("POST", "/projects", { displayName: "Boot Strap", prefix: "bs" });
  expect(created.status).toBe(201);
  const project = created.body["id"] as string;
  expect(project).toBeTruthy();
  // A bootstrap spawn binds its task the same way a single-session read does.
  setup.legacy("bs-aaaa", { project });
  const taskId = (await call("GET", "/sessions/bs-aaaa")).body["taskId"] as string;
  expect(taskId).toBeTruthy();
  expect(setup.rawIn(project, "bs-aaaa").taskId).toBe(taskId);
  const task = await call("GET", `/tasks/${project}/${taskId}`);
  expect(task.status).toBe(200);
  expect(task.body).toMatchObject({ task: { id: taskId } });
  const unknown = await call("GET", `/tasks/not-a-project/${taskId}`);
  expect(unknown.status).toBe(404);
  expect(unknown.body).toMatchObject({ code: "project_not_found" });
});

it("H6 task routes accept the built-in Shepherd project; unknown projects stay 404", async () => {
  vi.spyOn(SessionService.prototype, "startTaskBindingSweep").mockImplementation(() => {});
  const setup = await prepare();
  setup.legacy("spur-shepherd-0001", { project: "spur-shepherd" });
  const { call } = await boot(setup);

  const session = await call("GET", "/sessions/spur-shepherd-0001");
  expect(session.status).toBe(200);
  const taskId = session.body["taskId"] as string;
  expect(taskId).toBeTruthy();
  const task = await call("GET", `/tasks/spur-shepherd/${taskId}`);
  expect(task.status).toBe(200);
  expect(task.body).toMatchObject({ task: { id: taskId } });
  const unknown = await call("GET", `/tasks/not-a-project/${taskId}`);
  expect(unknown.status).toBe(404);
  expect(unknown.body).toMatchObject({ code: "project_not_found" });
});

it("H8 a second unrestricted task spawn is 409 task_writer_busy with the holder and writes no record", async () => {
  vi.spyOn(SessionService.prototype, "startTaskBindingSweep").mockImplementation(() => {});
  const setup = await prepare();
  const home = join(setup.dataDir, "home-checkout");
  await mkdir(home, { recursive: true });
  // A task join binds under the project's workspace Git lock, which needs a Git repository.
  await execFileAsync("git", ["init", join(setup.dataDir, "..", "repo")]);
  const { call } = await boot(setup);
  const created = await call("POST", "/tasks", { project: "demo", title: "t" });
  const taskId =
    (created.body["task"] as { id: string } | undefined)?.id ?? String(created.body["id"]);
  setup.legacy("demo-home", {
    status: "running",
    worktree: true,
    worktreePath: home,
    branch: "demo-home",
  });
  const store = await import("../../src/task-store.js");
  const { runTaskTransaction } = await import("../../src/tasks.js");
  runTaskTransaction(store, setup.dataDir, (tx) =>
    tx.db
      .prepare(
        "INSERT INTO task_bindings (project_id, binding_key, task_id, created_at) VALUES ('demo', 'worktree:demo-home', ?, 'now')",
      )
      .run(taskId),
  );
  for (const path of ["/sessions", "/sessions/background"]) {
    const busy = await call("POST", path, { project: "demo", prompt: "x", taskId });
    expect(busy.status).toBe(409);
    expect(busy.body).toMatchObject({
      code: "task_writer_busy",
      project: "demo",
      taskId,
      holder: "demo-home",
      error: expect.any(String),
    });
  }
  expect((await call("GET", "/sessions")).body).toHaveLength(1);
});
