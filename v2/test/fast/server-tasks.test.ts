import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { writeSession } from "../../src/metadata.js";
import { startServer } from "../../src/server.js";
import * as taskStore from "../../src/task-store.js";
import { runTaskTransaction } from "../../src/tasks.js";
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
  const call = async (
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) => {
    const response = await fetch(`http://127.0.0.1:${setup.port}${path}`, {
      method,
      headers: { "content-type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  return { call, stop };
}

const taskFiles = async (dataDir: string) =>
  (await readdir(dataDir)).filter((name) => name.startsWith("tasks.sqlite"));

it("exposes archive fields and limits retention writes to callers without a session header", async () => {
  const { call } = await boot(await prepare());
  const root = "/tasks/api/1";
  const cli = { "x-spur-origin": "cli" };
  expect(await call("POST", "/tasks", { project: "api", title: "Retain" })).toMatchObject({
    status: 201,
    body: { task: { archivedAt: null, retentionDays: null } },
  });
  const archive = { expectedRevision: 2, archived: true, retentionDays: 7 };
  expect(await call("PATCH", root + "/retention", archive)).toMatchObject({ status: 403 });
  expect(
    await call("PATCH", root + "/retention", archive, {
      ...cli,
      "x-spur-caller-session": "api-test",
    }),
  ).toMatchObject({ status: 403 });
  expect(
    await call("POST", root + "/status", { status: "done", expectedRevision: 1 }),
  ).toMatchObject({ status: 200 });
  expect(await call("PATCH", root + "/retention", archive, cli)).toMatchObject({
    status: 200,
    body: { task: { archivedAt: expect.any(String), retentionDays: 7 } },
  });
  expect(await call("PATCH", root + "/retention", archive, cli)).toMatchObject({
    status: 409,
    body: { code: "revision_conflict" },
  });
  const preview = await call("POST", root + "/cleanup", {});
  expect(preview).toMatchObject({
    status: 200,
    body: { token: expect.stringMatching(/^[a-f0-9]{64}$/), candidates: [], candidateBytes: 0 },
  });
  expect(
    await call(
      "POST",
      root + "/cleanup",
      { apply: preview.body.token },
      { "x-spur-origin": "mcp" },
    ),
  ).toMatchObject({ status: 403 });
  expect(await call("POST", root + "/cleanup", { apply: "0".repeat(64) }, cli)).toMatchObject({
    status: 409,
    body: { code: "cleanup_preview_changed" },
  });
  expect(await call("POST", root + "/cleanup", { apply: preview.body.token }, cli)).toMatchObject({
    status: 200,
    body: { removed: [], removedBytes: 0 },
  });
});

it("serves task journals, revisioned knowledge, snapshots, ToDo and bound artifacts", async () => {
  const setup = await prepare();
  const { call } = await boot(setup);
  const root = "/tasks/api/1";
  expect(await call("POST", "/tasks", { project: "api", title: "T3" })).toMatchObject({
    status: 201,
  });
  expect(await call("GET", root + "/snapshots")).toEqual({
    status: 200,
    body: { snapshots: [], truncated: false },
  });
  const snapshots = join(setup.dataDir, "tasks", "api", "1", "snapshots");
  await mkdir(snapshots, { recursive: true });
  const corrupt = join(snapshots, "1.json");
  await writeFile(corrupt, "{invalid canonical snapshot");
  expect(await call("GET", root + "/snapshots?limit=1")).toMatchObject({
    status: 500,
    body: { code: "snapshot_corrupt" },
  });
  await rm(corrupt);
  expect(await call("GET", root + "/todo")).toMatchObject({
    status: 200,
    body: { sources: [], items: [] },
  });
  expect(await call("GET", root + "/journal?limit=0")).toMatchObject({
    status: 400,
    body: { code: "invalid_task" },
  });
  expect(await call("POST", root + "/journal", { text: "  " })).toMatchObject({
    status: 400,
    body: { code: "invalid_task" },
  });
  expect(
    await call("POST", root + "/journal", { text: "Decision", sessionId: "api-a" }),
  ).toMatchObject({
    status: 201,
    body: { entry: { seq: 1, kind: "note", sessionId: "api-a", details: { text: "Decision" } } },
  });
  const done = { expectedRevision: 1, status: "done" };
  expect(await call("POST", root + "/status", done)).toMatchObject({ status: 200 });
  expect(await call("POST", root + "/status", done)).toMatchObject({ status: 409 });
  expect(await call("POST", root + "/status", { ...done, expectedRevision: 2 })).toMatchObject({
    status: 200,
  });
  expect(await call("GET", root + "/journal?limit=1")).toMatchObject({
    status: 200,
    body: { entries: [{ seq: 1, kind: "note" }], nextAfter: 1 },
  });
  const last = await call("GET", root + "/journal?after=1");
  expect(last).toMatchObject({
    status: 200,
    body: {
      entries: [
        { seq: 2, kind: "status_changed", details: { from: "backlog", to: "done", final: true } },
      ],
    },
  });
  expect(last.body).not.toHaveProperty("nextAfter");
  expect(await call("GET", root + "/knowledge")).toMatchObject({
    status: 200,
    body: { revision: 0, content: "" },
  });
  expect(
    await call("PUT", root + "/knowledge", { expectedRevision: 0, content: "é".repeat(32769) }),
  ).toMatchObject({ status: 400, body: { code: "invalid_task" } });
  const content = { expectedRevision: 0, content: "# Decision", sessionId: "api-a" };
  expect(await call("PUT", root + "/knowledge", content)).toMatchObject({
    status: 200,
    body: { revision: 1, content: "# Decision" },
  });
  expect(await call("PUT", root + "/knowledge", content)).toMatchObject({
    status: 409,
    body: { code: "revision_conflict", revision: 1 },
  });
  expect(await call("GET", root + "/knowledge?revision=1")).toMatchObject({
    status: 200,
    body: { revision: 1, content: "# Decision" },
  });
  expect(await call("GET", root + "/knowledge?revision=2")).toMatchObject({
    status: 404,
    body: { code: "knowledge_not_found", revision: 2 },
  });
  expect(await call("GET", "/tasks/api/9/artifacts")).toMatchObject({
    status: 404,
    body: { code: "task_not_found" },
  });
  runTaskTransaction(taskStore, setup.dataDir, (tx) => {
    tx.db
      .prepare("INSERT INTO task_bindings VALUES ('api', 'desk:api-a', '1', ?)")
      .run(new Date().toISOString());
  });
  const desk = join(setup.dataDir, "session-artifacts", "api-a");
  await mkdir(desk, { recursive: true });
  await writeFile(join(desk, "report.html"), "<p>Report</p>");
  expect(await call("GET", root + "/artifacts")).toMatchObject({
    status: 200,
    body: { artifacts: [{ deskId: "api-a", name: "report.html" }], truncated: false },
  });
  expect(await call("GET", root + "/artifacts/unbound/report.html")).toMatchObject({ status: 404 });
  const artifact = await fetch(`http://127.0.0.1:${setup.port}${root}/artifacts/api-a/report.html`);
  expect(artifact.status).toBe(200);
  expect(artifact.headers.get("content-security-policy")).toMatch(/^sandbox /);
  expect(await artifact.text()).toBe("<p>Report</p>");
});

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

it("serves agent definitions and runs ahead of task-id routes with documented codes", async () => {
  const setup = await prepare();
  const { call } = await boot(setup);
  await call("POST", "/tasks", { project: "api", title: "t" });
  const definition = {
    expectedRevision: 0,
    name: "Developer",
    runtime: "claude",
    prompt: "Implement {{taskId}}",
    onDone: [{ from: "in_progress", to: "review" }],
  };

  expect(await call("GET", "/tasks/api/agents")).toEqual({
    status: 200,
    body: { project: "api", agents: [] },
  });
  expect(await call("GET", "/tasks/api/agents/journal")).toMatchObject({
    status: 404,
    body: { code: "agent_not_found", project: "api", agentId: "journal" },
  });
  expect(await call("PUT", "/tasks/api/agents/dev", definition)).toMatchObject({
    status: 201,
    body: { agent: { project: "api", id: "dev", revision: 1, maxCopies: 1, readOnly: false } },
  });
  expect(await call("PUT", "/tasks/api/agents/dev", definition)).toMatchObject({
    status: 409,
    body: { code: "revision_conflict", revision: 1 },
  });
  expect(
    await call("PUT", "/tasks/api/agents/dev", {
      ...definition,
      expectedRevision: 1,
      model: "a b",
    }),
  ).toMatchObject({
    status: 400,
    body: { code: "invalid_agent", reason: expect.stringMatching(/^model:/) },
  });
  expect(
    await call("PUT", "/tasks/api/agents/dev", { ...definition, prompt: "{{secret}}" }),
  ).toMatchObject({ status: 400, body: { code: "invalid_agent" } });
  expect(
    await call("PUT", "/tasks/api/agents/dev", {
      ...definition,
      expectedRevision: 1,
      maxCopies: 2,
    }),
  ).toMatchObject({ status: 200, body: { agent: { revision: 2, maxCopies: 2 } } });
  expect(await call("GET", "/tasks/api/agents")).toMatchObject({
    status: 200,
    body: { agents: [{ id: "dev", revision: 2 }] },
  });
  expect(await call("GET", "/tasks/api/agents/dev")).toMatchObject({
    status: 200,
    body: { agent: { id: "dev", revision: 2 } },
  });
  expect(await call("GET", "/tasks/api/1")).toMatchObject({
    status: 200,
    body: { task: { id: "1" } },
  });
  expect(await call("GET", "/tasks/nope/agents")).toMatchObject({
    status: 404,
    body: { code: "project_not_found" },
  });

  expect(
    await call("POST", "/tasks/api/statuses", {
      expectedRevision: 0,
      statuses: [
        { id: "backlog", name: "Backlog", order: 1 },
        { id: "done", name: "Done", order: 2 },
      ],
      initialStatus: "backlog",
      finalStatuses: ["done"],
    }),
  ).toMatchObject({
    status: 400,
    body: {
      code: "statuses_referenced",
      references: [
        { agent: "dev", status: "in_progress" },
        { agent: "dev", status: "review" },
      ],
    },
  });

  expect(await call("POST", "/tasks/api/9/runs", { agent: "dev" })).toMatchObject({
    status: 404,
    body: { code: "task_not_found" },
  });
  expect(await call("POST", "/tasks/api/1/runs", { agent: "qa" })).toMatchObject({
    status: 404,
    body: { code: "agent_not_found", agentId: "qa" },
  });
  for (const id of ["api-copy-1", "api-copy-2"]) {
    writeSession(setup.dataDir, {
      id,
      project: "api",
      agent: "claude",
      prompt: "copy",
      branch: "main",
      worktree: false,
      worktreePath: setup.dataDir,
      tmuxSession: id,
      launchCommand: "claude",
      status: "stopped",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      triggerBirthKey: `api:task-run:dev:${id === "api-copy-1" ? "1" : "2"}1111111-1111-4111-8111-111111111111`,
      triggerBirthRequest: { project: "api", prompt: "copy" },
    });
  }
  expect(await call("POST", "/tasks/api/1/runs", { agent: "dev" })).toEqual({
    status: 409,
    body: {
      code: "copy_limit_reached",
      agent: "dev",
      limit: 2,
      sessions: ["api-copy-1", "api-copy-2"],
      error: "Agent dev has 2 of 2 live copies",
    },
  });

  expect(await call("DELETE", "/tasks/api/agents/dev?expectedRevision=1")).toMatchObject({
    status: 409,
    body: { code: "revision_conflict", revision: 2 },
  });
  expect(await call("DELETE", "/tasks/api/agents/dev?expectedRevision=2")).toEqual({
    status: 200,
    body: { project: "api", id: "dev", deleted: true },
  });
  expect(await call("DELETE", "/tasks/api/agents/dev?expectedRevision=2")).toMatchObject({
    status: 404,
    body: { code: "agent_not_found" },
  });
});
