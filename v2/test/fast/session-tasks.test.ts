import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished, vi } from "vitest";
import { eventLogPath } from "../../src/event-log.js";
import {
  archiveSessions,
  listSessions,
  readArchivedSession,
  readSession,
  sessionFilePath,
  writeSession,
} from "../../src/metadata.js";
import {
  readTaskHolds,
  SessionTaskBinder,
  TASK_BACKFILL_BATCH_DESKS,
  type BinderLogEvent,
} from "../../src/session-tasks.js";
import { acknowledgeSessionJournalEdge } from "../../src/session-journal-edges.js";
import { TaskAgentService } from "../../src/task-agents.js";
import {
  ackTaskDispatchPublication,
  insertTaskDispatchPublication,
  taskDispatchPublication,
  taskDispatchPublications,
} from "../../src/task-queue-store.js";
import * as taskStore from "../../src/task-store.js";
import { runTaskTransaction, TaskError, TaskService } from "../../src/tasks.js";
import type { SessionRecord, SpawnSessionRequest, SpawnSessionResponse } from "../../src/types.js";
import type * as MetadataModule from "../../src/metadata.js";
import type * as JournalEdgesModule from "../../src/session-journal-edges.js";
import { createTempDir } from "../helpers/common.js";

vi.mock("../../src/session-journal-edges.js", async (importOriginal) => {
  const actual = await importOriginal<typeof JournalEdgesModule>();
  return {
    ...actual,
    acknowledgeSessionJournalEdge: vi.fn(actual.acknowledgeSessionJournalEdge),
  };
});

// ESM spies cannot replace these exports; the mock passes through unless a test overrides it.
vi.mock("../../src/metadata.js", async (importOriginal) => {
  const actual = await importOriginal<typeof MetadataModule>();
  return {
    ...actual,
    readSession: vi.fn(actual.readSession),
    readArchivedSession: vi.fn(actual.readArchivedSession),
    writeSession: vi.fn(actual.writeSession),
  };
});

let clock = Date.parse("2026-01-01T00:00:00.000Z");

function rec(id: string, overrides: Partial<SessionRecord> = {}): SessionRecord {
  clock += 1000;
  const at = new Date(clock).toISOString();
  return {
    id,
    project: "demo",
    agent: "claude",
    prompt: `prompt of ${id}`,
    branch: "main",
    worktree: false,
    worktreePath: "/tmp/spur-session-tasks",
    tmuxSession: id,
    launchCommand: "claude",
    status: "completed",
    createdAt: at,
    updatedAt: at,
    ...overrides,
  };
}

async function setup() {
  const dataDir = await createTempDir("spur-session-tasks-");
  const log = vi.fn<BinderLogEvent>();
  const dirs = { current: dataDir };
  const binder = new SessionTaskBinder(() => dirs.current, log);
  onTestFinished(() => binder.closeSessionJournalScan());
  await binder.ready();
  const write = (...records: SessionRecord[]) => {
    for (const record of records) writeSession(dataDir, record);
  };
  const tasks = (project = "demo", directory = dataDir) =>
    runTaskTransaction(taskStore, directory, (tx) => tx.list(project, { limit: 100 }));
  const bindings = () =>
    runTaskTransaction(taskStore, dataDir, (tx) =>
      (
        tx.db
          .prepare("SELECT project_id, binding_key, task_id FROM task_bindings ORDER BY 1, 2")
          .all() as unknown as { project_id: string; binding_key: string; task_id: string }[]
      ).map((row) => `${row.project_id}/${row.binding_key}=${row.task_id}`),
    );
  const createdEvents = () => {
    try {
      return readFileSync(eventLogPath(dataDir), "utf8")
        .split("\n")
        .filter((line) => line.includes('"event":"task.created"')).length;
    } catch {
      return 0;
    }
  };
  const holdLock = (directory = dataDir) => {
    if (!taskStore.TaskStore.exists(directory)) new taskStore.TaskStore(directory).close();
    const raw = new DatabaseSync(join(directory, "tasks.sqlite"));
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
  return { dataDir, dirs, log, binder, write, tasks, bindings, createdEvents, holdLock };
}

it("bounds journal discovery per tick and eventually passes an orphan run", async () => {
  const { dataDir, write, binder } = await setup();
  const anchor = rec("demo-journal");
  const taskId = binder.bindPlaceholder(anchor, {});
  const countDepartures = () =>
    runTaskTransaction(
      taskStore,
      dataDir,
      (tx) =>
        tx
          .listJournal("demo", taskId, { after: 0, limit: 200 })
          .filter((event) => event.kind === "session_left").length,
    );
  const dir = join(dataDir, "sessions", "demo");
  mkdirSync(dir, { recursive: true });
  for (let i = 0; i < 520; i++) writeFileSync(join(dir, `.fixture-${i}.stage`), "");
  for (let i = 0; i < 18; i++) {
    const running = rec(`demo-journal-${i}`, { taskId, status: "running" });
    write(running, { ...running, status: "completed" });
  }
  await binder.drainSessionJournalEdges(() => true);
  expect(countDepartures()).toBeLessThanOrEqual(16);
  for (let i = 0; i < 8 && countDepartures() < 18; i++) {
    await binder.drainSessionJournalEdges(() => true);
  }
  expect(countDepartures()).toBe(18);
});

it("B1 bindPlaceholder on a new desk creates one task with derived title, description and initial status", async () => {
  const { dataDir, binder, tasks, createdEvents } = await setup();
  const long = "x".repeat(300);
  const id = binder.bindPlaceholder(
    rec("demo-ab12", {
      workspaceId: "demo-ab12",
      originalTaskPrompt: `\n  \n  ${long}   tail\nsecond`,
    }),
    {},
  );
  expect(id).toBe("1");
  const [task] = tasks();
  expect(task?.title).toBe(long.slice(0, 200));
  expect(task?.description).toBe(`\n  \n  ${long}   tail\nsecond`);
  expect(task).toMatchObject({ status: "backlog", priority: "normal", source: { kind: "manual" } });
  expect(createdEvents()).toBe(1);

  const big = binder.bindPlaceholder(
    rec("demo-cd34", { workspaceId: "demo-cd34", originalTaskPrompt: "y".repeat(25_000) }),
    {},
  );
  expect(tasks().find((entry) => entry.id === big)?.description).toHaveLength(20_000);

  const empty = binder.bindPlaceholder(
    rec("demo-ef56", { workspaceId: "demo-ef56", prompt: "", originalTaskPrompt: "  \n " }),
    {},
  );
  expect(tasks().find((entry) => entry.id === empty)?.title).toBe("Session demo-ef56");

  runTaskTransaction(taskStore, dataDir, (tx) =>
    tx.putStatusSet(
      "other",
      0,
      {
        statuses: [
          { id: "queued", name: "Queued", order: 1 },
          { id: "closed", name: "Closed", order: 2 },
        ],
        initialStatus: "queued",
        finalStatuses: ["closed"],
      },
      new Date().toISOString(),
    ),
  );
  binder.bindPlaceholder(
    rec("other-ab12", { project: "other", workspaceId: "other-ab12", originalTaskPrompt: "t" }),
    {},
  );
  expect(tasks("other")[0]?.status).toBe("queued");
  expect(createdEvents()).toBe(4);
});

it("B2 a second placeholder of the same desk joins its task", async () => {
  const { write, binder, tasks, createdEvents } = await setup();
  const anchor = rec("demo-ab12", { workspaceId: "demo-ab12", originalTaskPrompt: "anchor" });
  const first = binder.bindPlaceholder(anchor, {});
  write({ ...anchor, taskId: first });
  const second = binder.bindPlaceholder(
    rec("demo-cd34", { workspaceId: "demo-ab12", originalTaskPrompt: "sibling" }),
    {},
  );
  expect(second).toBe(first);
  expect(tasks()).toHaveLength(1);
  expect(createdEvents()).toBe(1);
});

it("B3 request taskId: existing binds, unknown 404, other project 404, bad shape 400, early check never creates the file", async () => {
  const { dataDir, binder, tasks } = await setup();
  const fresh = rec("demo-ab12", { workspaceId: "demo-ab12" });
  const missing = (call: () => unknown) => {
    try {
      call();
    } catch (error) {
      if (error instanceof TaskError) return error;
      throw error;
    }
    throw new Error("expected TaskError");
  };

  const early = missing(() => binder.assertSpawnTask({ project: "demo", taskId: "1" }));
  expect(early.statusCode).toBe(404);
  expect(existsSync(join(dataDir, "tasks.sqlite"))).toBe(false);
  expect(() => binder.assertSpawnTask({ project: "demo" })).not.toThrow();

  const base = binder.bindPlaceholder(rec("demo-aa00", { workspaceId: "demo-aa00" }), {});
  const revision = tasks()[0]?.revision;
  expect(binder.bindPlaceholder(fresh, { taskId: base })).toBe(base);
  expect(tasks()).toHaveLength(1);
  expect(tasks()[0]?.revision).toBe(revision);
  expect(() => binder.assertSpawnTask({ project: "demo", taskId: base })).not.toThrow();

  const unknown = missing(() => binder.bindPlaceholder(fresh, { taskId: "99" }));
  expect(unknown.statusCode).toBe(404);
  expect(unknown.payload).toMatchObject({
    code: "task_not_found",
    project: "demo",
    taskId: "99",
  });
  const otherProject = missing(() =>
    binder.bindPlaceholder(rec("web-ab12", { project: "web", workspaceId: "web-ab12" }), {
      taskId: base,
    }),
  );
  expect(otherProject.statusCode).toBe(404);
  expect(missing(() => binder.assertSpawnTask({ project: "web", taskId: base })).statusCode).toBe(
    404,
  );

  for (const bad of [5, "", null]) {
    const error = missing(() =>
      binder.bindPlaceholder(fresh, { taskId: bad as unknown as string }),
    );
    expect(error.statusCode).toBe(400);
    expect(error.payload.code).toBe("invalid_task");
  }
  const combined = missing(() =>
    binder.bindPlaceholder(rec("demo-cd34", { workspaceId: "demo-aa00" }), { taskId: base }),
  );
  expect(combined.statusCode).toBe(400);
  expect(
    missing(() =>
      binder.assertSpawnTask({
        project: "demo",
        taskId: base,
        reuseWorkspaceSessionId: "demo-aa00",
      }),
    ).statusCode,
  ).toBe(400);
});

it("B4 existing-desk seed comes from the anchor, else the earliest member, never the reading route", async () => {
  const { write, binder, tasks, bindings } = await setup();
  const anchor = rec("demo-aaaa", { originalTaskPrompt: "anchor task" });
  const sibling = rec("demo-bbbb", { workspaceId: "demo-aaaa", originalTaskPrompt: "later" });
  const first = rec("demo-c1c1", { workspaceId: "demo-cccc", originalTaskPrompt: "first" });
  const second = rec("demo-c2c2", { workspaceId: "demo-cccc", originalTaskPrompt: "second" });
  write(anchor, sibling, first, second);

  binder.bindRecords([sibling]);
  binder.bindRecords([second]);
  expect(
    tasks()
      .map((task) => task.title)
      .sort(),
  ).toEqual(["anchor task", "first"]);
  expect((await bindings()).every((row) => row.includes("/desk:"))).toBe(true);
});

it("B5 bindRecords backfills legacy desks, returns readSession objects and the input array when nothing is unbound", async () => {
  const { dataDir, binder, write, tasks, createdEvents } = await setup();
  const anchor = rec("demo-aaaa");
  const sibling = rec("demo-bbbb", { workspaceId: "demo-aaaa" });
  const legacy = rec("demo-cccc");
  Object.assign(legacy, { deskId: "demo-aaaa" });
  const single = rec("demo-dddd");
  const other = rec("web-eeee", { project: "web" });
  write(anchor, sibling, legacy, single, other);

  const input = listSessions(dataDir);
  const output = binder.bindRecords(input);
  expect(output).toHaveLength(5);
  expect(tasks()).toHaveLength(2);
  expect(tasks("web")).toHaveLength(1);
  for (const record of output) {
    const raw = JSON.parse(
      readFileSync(sessionFilePath(dataDir, record.project, record.id), "utf8"),
    );
    expect(raw.taskId).toBeTruthy();
    expect(record).toBe(readSession(dataDir, record.id));
  }
  const ids = new Map(output.map((record) => [record.id, record.taskId]));
  expect(ids.get("demo-aaaa")).toBe(ids.get("demo-bbbb"));
  expect(ids.get("demo-aaaa")).toBe(ids.get("demo-cccc"));
  expect(ids.get("demo-dddd")).not.toBe(ids.get("demo-aaaa"));
  expect(createdEvents()).toBe(3);

  const bound = listSessions(dataDir);
  const again = binder.bindRecords(bound);
  expect(again).toBe(bound);
  expect(createdEvents()).toBe(3);
  expect(binder.bindRecords([bound[0] as SessionRecord])[0]).toBe(bound[0]);
});

it("B6 25 interleaved callers create one task per desk", async () => {
  const { dataDir, binder, write, tasks } = await setup();
  const records: SessionRecord[] = [];
  for (let desk = 0; desk < 5; desk += 1) {
    const anchor = rec(`demo-a${desk}a${desk}`);
    records.push(
      anchor,
      ...[1, 2, 3, 4].map((n) => rec(`demo-s${desk}${n}${n}${n}`, { workspaceId: anchor.id })),
    );
  }
  write(...records);
  await Promise.all(
    records.map((record, index) =>
      binder.ready().then(() => {
        if (index % 2 === 0) binder.bindRecords(listSessions(dataDir));
        else binder.bindRecords([readSession(dataDir, record.id) as SessionRecord]);
      }),
    ),
  );
  expect(tasks()).toHaveLength(5);
  expect(listSessions(dataDir).every((record) => record.taskId)).toBe(true);
});

it("B7 a restart mid-backfill reuses committed bindings", async () => {
  const { dataDir, dirs, log, binder, write, tasks } = await setup();
  write(rec("demo-aaaa"), rec("demo-bbbb", { workspaceId: "demo-aaaa" }), rec("demo-cccc"));
  const first = new Map(binder.bindRecords(listSessions(dataDir)).map((r) => [r.id, r.taskId]));
  for (const record of listSessions(dataDir)) {
    const { taskId: _dropped, ...rest } = record;
    writeSession(dataDir, rest);
  }
  const restarted = new SessionTaskBinder(() => dirs.current, log);
  await restarted.ready();
  const second = new Map(restarted.bindRecords(listSessions(dataDir)).map((r) => [r.id, r.taskId]));
  expect(second).toEqual(first);
  expect(tasks()).toHaveLength(2);
});

it("B8 a busy store leaves records unbound, logs once per streak and recovers", async () => {
  const { dataDir, binder, write, log, holdLock, tasks } = await setup();
  write(rec("demo-aaaa"));
  const release = holdLock();
  for (let call = 0; call < 3; call += 1) {
    const input = listSessions(dataDir);
    const output = binder.bindRecords(input);
    expect(output[0]).toBe(input[0]);
  }
  expect(listSessions(dataDir)[0]?.taskId).toBeUndefined();
  expect(log).toHaveBeenCalledTimes(1);
  expect(log.mock.calls[0]?.[1]).toMatchObject({
    level: "warn",
    details: { trigger: "read", workspaceIds: 1 },
  });
  expect(() => binder.bindPlaceholder(rec("demo-ab12", { workspaceId: "demo-ab12" }), {})).toThrow(
    TaskError,
  );
  try {
    binder.bindPlaceholder(rec("demo-ab12", { workspaceId: "demo-ab12" }), {});
  } catch (error) {
    expect((error as TaskError).statusCode).toBe(503);
  }
  release();
  expect(binder.bindRecords(listSessions(dataDir))[0]?.taskId).toBe("1");
  expect(tasks()).toHaveLength(1);
});

it("B8b the read path catches range exhaustion per project; seed and post-commit errors propagate", async () => {
  const { dataDir, binder, write, log, bindings } = await setup();
  runTaskTransaction(taskStore, dataDir, (tx) =>
    tx.db
      .prepare(
        "INSERT INTO tasks (project_id, id, revision, title) VALUES ('x', '999999999999999', 1, 'top')",
      )
      .run(),
  );
  write(rec("x-aaaa", { project: "x" }), rec("demo-aaaa"));
  const output = binder.bindRecords(listSessions(dataDir));
  expect(output.find((record) => record.project === "x")?.taskId).toBeUndefined();
  expect(output.find((record) => record.project === "demo")?.taskId).toBe("1");
  expect(log).toHaveBeenCalledTimes(1);
  expect(log.mock.calls[0]?.[1].projectId).toBe("x");
  expect(String(log.mock.calls[0]?.[1].details["error"])).toContain("range is exhausted");
  expect((await bindings()).length).toBe(1);
});

it("B8c phase A drops records archived after listing", async () => {
  const { dataDir, binder, write, tasks } = await setup();
  write(rec("demo-aaaa"));
  const input = listSessions(dataDir);
  const archive = join(dataDir, "sessions-archive", "demo");
  mkdirSync(archive, { recursive: true });
  renameSync(sessionFilePath(dataDir, "demo", "demo-aaaa"), join(archive, "demo-aaaa.json"));
  expect(binder.bindRecords(input)).toEqual(input);
  expect(existsSync(join(dataDir, "tasks.sqlite")) ? tasks() : []).toHaveLength(0);
});

it("B14 startup failures always log with trigger startup; read failures dedupe", async () => {
  const { dataDir, binder, write, log, holdLock } = await setup();
  write(rec("demo-aaaa"));
  holdLock();
  for (let call = 0; call < 3; call += 1) {
    binder.bindRecords(listSessions(dataDir), "startup");
  }
  expect(log).toHaveBeenCalledTimes(3);
  expect(log.mock.calls.every(([, entry]) => entry.details["trigger"] === "startup")).toBe(true);
});

it("B9 taskIdFor resolves a legacy record without writing it and answers repeats from the cache", async () => {
  const { dataDir, binder, write, tasks } = await setup();
  write(rec("demo-aaaa"));
  const before = readFileSync(sessionFilePath(dataDir, "demo", "demo-aaaa"), "utf8");
  const record = readSession(dataDir, "demo-aaaa") as SessionRecord;
  const id = await binder.taskIdFor(record);
  expect(id).toBe("1");
  expect(readFileSync(sessionFilePath(dataDir, "demo", "demo-aaaa"), "utf8")).toBe(before);
  expect(await binder.taskIdFor(record)).toBe("1");
  expect(tasks()).toHaveLength(1);
  expect(await binder.taskIdFor({ ...record, taskId: "9" })).toBe("9");
});

it("B10 nothing unbound never creates tasks.sqlite", async () => {
  const { dataDir, binder, write } = await setup();
  write(rec("demo-aaaa", { taskId: "4" }));
  const input = listSessions(dataDir);
  expect(binder.bindRecords(input)).toBe(input);
  expect(existsSync(join(dataDir, "tasks.sqlite"))).toBe(false);
});

it("B11 every operation uses the current data dir and leaves no open handle", async () => {
  const { dataDir, dirs, binder, write, tasks } = await setup();
  const second = await createTempDir("spur-session-tasks-");
  write(rec("demo-aaaa"));
  expect(binder.bindRecords(listSessions(dataDir))[0]?.taskId).toBe("1");
  dirs.current = second;
  writeSession(second, rec("demo-bbbb"));
  expect(binder.bindRecords(listSessions(second))[0]?.taskId).toBe("1");
  expect(tasks("demo", dataDir)).toHaveLength(1);
  expect(tasks("demo", second)).toHaveLength(1);
  for (const directory of [dataDir, second]) {
    const raw = new DatabaseSync(join(directory, "tasks.sqlite"));
    raw.exec("PRAGMA busy_timeout = 0");
    raw.exec("BEGIN IMMEDIATE");
    raw.exec("ROLLBACK");
    raw.close();
  }
});

it("B12 a reissued archived desk id never inherits the archived desk's task", async () => {
  const { dataDir, binder, write, tasks, bindings } = await setup();
  runTaskTransaction(taskStore, dataDir, (tx) => {
    const now = new Date().toISOString();
    tx.create(
      "demo",
      {
        title: "old",
        description: "",
        status: "backlog",
        priority: "normal",
        source: { kind: "manual" },
        links: [],
        assignedAgent: null,
        dependsOn: [],
        paused: false,
      },
      now,
    );
    tx.db.prepare("INSERT INTO task_bindings VALUES ('demo', 'desk:demo-ab12', '1', ?)").run(now);
  });
  const placeholder = rec("demo-ab12", { workspaceId: "demo-ab12", originalTaskPrompt: "new" });
  expect(binder.bindPlaceholder(placeholder, {})).toBe("2");
  expect(await bindings()).toEqual(["demo/desk:demo-ab12=2"]);
  expect(tasks()).toHaveLength(2);

  runTaskTransaction(taskStore, dataDir, (tx) =>
    tx.db.prepare("UPDATE task_bindings SET task_id = '1'").run(),
  );
  const fresh = new SessionTaskBinder(() => dataDir, vi.fn());
  await fresh.ready();
  expect(fresh.bindPlaceholder(placeholder, { taskId: "1" })).toBe("1");
  runTaskTransaction(taskStore, dataDir, (tx) =>
    tx.db.prepare("UPDATE task_bindings SET task_id = '2'").run(),
  );
  expect(fresh.bindPlaceholder(placeholder, { taskId: "2" })).toBe("2");
  write(placeholder);
  const sibling = rec("demo-cd34", { workspaceId: "demo-ab12" });
  expect(fresh.bindPlaceholder(sibling, {})).toBe("2");
  expect(tasks()).toHaveLength(2);
});

it("B13 taskIdFor owns the store import on a fresh binder", async () => {
  const dataDir = await createTempDir("spur-session-tasks-");
  writeSession(dataDir, rec("demo-aaaa"));
  const binder = new SessionTaskBinder(() => dataDir, vi.fn());
  expect(await binder.taskIdFor(readSession(dataDir, "demo-aaaa") as SessionRecord)).toBe("1");
});

it("exposes the startup batch size", () => {
  expect(TASK_BACKFILL_BATCH_DESKS).toBe(50);
});

it("lists legacy and new desks for the same task and journals only new spawns", async () => {
  const { binder, dataDir, write, holdLock, log } = await setup();
  const legacy = rec("demo-aaaa");
  write(legacy);
  const [first] = binder.bindRecords([legacy]);
  const taskId = first?.taskId;
  if (!taskId) throw new Error("missing backfilled task");
  const joined = rec("demo-cccc");
  expect(binder.bindPlaceholder(joined, { taskId })).toBe(taskId);
  expect(binder.taskDesks("demo", taskId)).toEqual(["demo-aaaa", "demo-cccc"]);
  const rows = () =>
    runTaskTransaction(taskStore, dataDir, (tx) =>
      tx.listJournal("demo", taskId, { after: 0, limit: 20 }),
    );
  expect(rows()).toMatchObject([
    {
      seq: 1,
      kind: "session_joined",
      sessionId: joined.id,
      details: { workspaceId: joined.id, reason: "spawn" },
    },
  ]);
  const release = holdLock();
  try {
    await binder.appendSessionEntry(
      { ...joined, taskId },
      {
        kind: "session_left",
        sessionId: joined.id,
        details: { status: "completed" },
      },
    );
  } finally {
    release();
  }
  expect(log).toHaveBeenCalledExactlyOnceWith(
    "task.journal.append_failed",
    expect.objectContaining({
      details: expect.objectContaining({ kind: "session_left", taskId }),
    }),
  );
  expect(rows()).toHaveLength(1);
});

it("B8d seed derivation and post-commit write errors propagate; the committed row is reused", async () => {
  const { dataDir, binder, write, tasks } = await setup();
  write(rec("demo-aaaa"), rec("demo-bbbb", { workspaceId: "demo-aaaa" }));
  const actualRead = vi.mocked(readSession).getMockImplementation();
  vi.mocked(readSession).mockImplementation((directory, id) => {
    if (id === "demo-aaaa") throw new Error("seed read failed");
    return (actualRead as typeof readSession)(directory, id);
  });
  try {
    expect(() => binder.bindRecords([readSession(dataDir, "demo-bbbb") as SessionRecord])).toThrow(
      "seed read failed",
    );
  } finally {
    vi.mocked(readSession).mockImplementation(actualRead as typeof readSession);
  }
  expect(existsSync(join(dataDir, "tasks.sqlite"))).toBe(false);

  const actualWrite = vi.mocked(writeSession).getMockImplementation();
  vi.mocked(writeSession).mockImplementationOnce(() => {
    throw new Error("write failed");
  });
  expect(() => binder.bindRecords(listSessions(dataDir))).toThrow("write failed");
  const restarted = new SessionTaskBinder(() => dataDir, vi.fn());
  await restarted.ready();
  vi.mocked(writeSession).mockImplementation(actualWrite as typeof writeSession);
  const bound = restarted.bindRecords(listSessions(dataDir));
  expect(bound.map((record) => record.taskId)).toEqual(["1", "1"]);
  expect(tasks()).toHaveLength(1);
});

async function homeSetup() {
  const ctx = await setup();
  const taskId = ctx.binder.bindPlaceholder(rec("demo-task"), {});
  const worktrees = await createTempDir("spur-session-tasks-wt-");
  const checkout = (name: string): string => {
    const path = join(worktrees, name);
    mkdirSync(path);
    return path;
  };
  const claim = (id: string, observed: string | null, home = id) =>
    ctx.binder.bindPlaceholder(rec(id), { taskId, worktree: { observed, home } });
  const worktreeRows = () => ctx.bindings().filter((row) => row.includes("/worktree:"));
  return { ...ctx, taskId, checkout, claim, worktreeRows };
}

it("claims a task home with compare-and-set and rebinds it", async () => {
  const { binder, taskId, claim, worktreeRows } = await homeSetup();
  const index = await binder.homeIndex();
  expect(index.isEmpty).toBe(true);

  claim("demo-home1", null);
  expect(worktreeRows()).toEqual([`demo/worktree:demo-home1=${taskId}`]);
  expect(index.homeIdOf("demo", taskId)).toBe("demo-home1");

  expect(() => claim("demo-late", null)).toThrow(
    expect.objectContaining({
      statusCode: 409,
      payload: expect.objectContaining({ code: "task_worktree_conflict" }),
    }),
  );
  expect(worktreeRows()).toEqual([`demo/worktree:demo-home1=${taskId}`]);

  claim("demo-home2", "demo-home1");
  expect(worktreeRows()).toEqual([`demo/worktree:demo-home2=${taskId}`]);
  expect(index.homeIdOf("demo", taskId)).toBe("demo-home2");
  expect(index.homeOf("demo-home1")).toBeUndefined();

  claim("demo-join", "demo-home2", "demo-home2");
  expect(worktreeRows()).toEqual([`demo/worktree:demo-home2=${taskId}`]);
});

it("commits a private home reservation with the exact accepted run and protects it after restart", async () => {
  const { binder, taskId, dataDir, claim, write, checkout, worktreeRows } = await homeSetup();
  claim("demo-prior", null);
  const index = await binder.homeIndex();
  const worker = rec("demo-private", {
    taskId,
    status: "spawning",
    worktree: true,
    worktreePath: "",
  });
  const worktree = { observed: "demo-prior", home: worker.id };
  const publication = {
    runId: "run",
    project: worker.project,
    taskId,
    sessionId: worker.id,
    fresh: true,
    envelope: JSON.stringify(worker),
  };
  binder.dispatchTransaction((tx) => {
    const occurrence = tx.db
      .prepare(
        `INSERT INTO task_queue_occurrences
         (project_id, task_id, phase, generation, rule_id, edge, status_generation, due_at, root, state)
         VALUES (?, ?, 'live', 1, 'rule', 'create:0', 0, 0, 'root', 'taken')`,
      )
      .run(worker.project, taskId);
    tx.insertRun({
      projectId: worker.project,
      runId: publication.runId,
      taskId,
      agentId: "dev",
      agentRevision: 1,
      fromStatus: "backlog",
      onDoneTo: null,
      requestKey: null,
      sessionId: null,
      createdAt: worker.createdAt,
      onDoneConsumedAt: null,
    });
    tx.db
      .prepare(
        `INSERT INTO task_queue_attempts
         (run_id, occurrence_id, project_id, task_id, epoch, rule_id, root, task_status,
          agent_id, owner, request, state)
         VALUES (?, ?, ?, ?, 1, 'rule', 'root', 'backlog', 'dev', 'operator', '{}', 'prepared')`,
      )
      .run(publication.runId, occurrence.lastInsertRowid, worker.project, taskId);
  });
  expect(() =>
    binder.dispatchTransaction((tx) => insertTaskDispatchPublication(tx, publication)),
  ).toThrow("Task dispatch publication has no accepted owner");
  const accept = (tx: taskStore.TaskTransaction) => {
    binder.bindExistingPlaceholder(tx, worker, taskId, worktree);
    expect(tx.setRunSession(worker.project, publication.runId, worker.id)).toBe(true);
    tx.db
      .prepare("UPDATE task_queue_attempts SET state = 'owned', session_id = ? WHERE run_id = ?")
      .run(worker.id, publication.runId);
    insertTaskDispatchPublication(tx, publication);
  };
  expect(() =>
    binder.dispatchTransaction((tx) => {
      accept(tx);
      throw new Error("rollback");
    }),
  ).toThrow("rollback");
  expect(worktreeRows()).toEqual([`demo/worktree:demo-prior=${taskId}`]);
  binder.dispatchTransaction((tx) => {
    expect(taskDispatchPublications(tx)).toEqual([]);
    expect(tx.getRun(worker.project, publication.runId)?.sessionId).toBeNull();
    expect(tx.listJournal(worker.project, taskId, { after: 0, limit: 10 })).toHaveLength(2);
    accept(tx);
  });
  expect(index.homeIdOf(worker.project, taskId)).toBe("demo-prior");
  binder.rememberPlaceholderBinding(worker, taskId, worktree, true);
  expect(index.hasPendingPublication(worker.id)).toBe(true);
  expect(index.pathOf(worker.id)).toBeNull();
  expect(readSession(dataDir, worker.id)).toBeNull();

  const restarted = new SessionTaskBinder(() => dataDir, vi.fn());
  const restartedIndex = await restarted.homeIndex();
  expect(restartedIndex.homeIdOf(worker.project, taskId)).toBe(worker.id);
  expect(restartedIndex.hasPendingPublication(worker.id)).toBe(true);
  expect(restartedIndex.pathOf(worker.id)).toBeNull();
  expect(() =>
    restarted.bindPlaceholder(rec("demo-other"), {
      taskId,
      worktree: { observed: worker.id, home: "demo-other" },
    }),
  ).toThrow(
    expect.objectContaining({
      payload: expect.objectContaining({ code: "task_worktree_conflict" }),
    }),
  );
  binder.dispatchTransaction((tx) => {
    expect(binder.ownsWorktreeClaim(tx, worker.project, taskId, worker.id)).toBe(true);
    expect(taskDispatchPublication(tx, publication.runId)).toEqual(publication);
    expect(ackTaskDispatchPublication(tx, { ...publication, envelope: "different" })).toBe(false);
    expect(taskDispatchPublications(tx)).toEqual([publication]);
    expect(tx.listJournal(worker.project, taskId, { after: 0, limit: 10 })).toHaveLength(3);
  });

  const path = checkout("published");
  write({ ...worker, worktreePath: path, status: "completed" });
  binder.dispatchTransaction((tx) => {
    expect(ackTaskDispatchPublication(tx, publication)).toBe(true);
    expect(restarted.readDispatchPublications()).toEqual([publication]);
    expect(ackTaskDispatchPublication(tx, publication)).toBe(false);
    expect(taskDispatchPublication(tx, publication.runId)).toBeNull();
    expect(tx.getRun(worker.project, publication.runId)?.sessionId).toBe(worker.id);
  });
  expect(restarted.readDispatchPublications()).toEqual([]);
  restartedIndex.finishPublication(worker.id);
  expect(restartedIndex.hasPendingPublication(worker.id)).toBe(false);
  expect(restartedIndex.pathOf(worker.id)).toBe(path);
  const publishedIndex = await new SessionTaskBinder(() => dataDir, vi.fn()).homeIndex();
  expect(publishedIndex.hasPendingPublication(worker.id)).toBe(false);
  claim("demo-after-publication", worker.id);
  expect(worktreeRows()).toEqual([`demo/worktree:demo-after-publication=${taskId}`]);
});

it("task desks list excludes worktree bindings", async () => {
  const { binder, taskId, claim } = await homeSetup();
  claim("demo-home1", null);
  expect(binder.taskDesks("demo", taskId)).toEqual(["demo-home1", "demo-task"]);
  expect(binder.taskDesks("demo", taskId)).not.toContain("worktree:demo-home1");
});

it("homeIndex retries after a load failure and logs once per streak", async () => {
  const { dataDir, binder, log } = await homeSetup();
  const store = join(dataDir, "tasks.sqlite");
  renameSync(store, `${store}.keep`);
  writeFileSync(store, "not a database".repeat(400));
  await expect(binder.homeIndex()).rejects.toThrow();
  await expect(binder.homeIndex()).rejects.toThrow();
  expect(await binder.holdsWorktree("/unknown")).toBe(true);
  const failures = log.mock.calls.filter(([event]) => event === "session.task.hold_check_failed");
  expect(failures).toHaveLength(1);

  renameSync(`${store}.keep`, store);
  expect((await binder.homeIndex()).isEmpty).toBe(true);
});

it("caches a missing home as gone after one archive scan and tolerates a bad archive", async () => {
  const { dataDir, binder, taskId, claim, write, checkout } = await homeSetup();
  const home = rec("demo-home1", { worktree: true, worktreePath: checkout("home1") });
  write(home);
  claim("demo-home1", null);
  const index = await binder.homeIndex();
  expect(index.pathOf("demo-home1")).toBe(home.worktreePath);

  archiveSessions(dataDir, [home]);
  vi.mocked(readArchivedSession).mockClear();
  expect(index.pathOf("demo-home1")).toBe(home.worktreePath);
  expect(readArchivedSession).not.toHaveBeenCalled();

  const missing = rec("demo-home2", { worktree: true, worktreePath: join(dataDir, "absent") });
  write(missing);
  claim("demo-home2", "demo-home1");
  archiveSessions(dataDir, [missing]);
  vi.mocked(readArchivedSession).mockClear();
  for (let i = 0; i < 3; i++) expect(index.pathOf("demo-home2")).toBeNull();
  expect(readArchivedSession).toHaveBeenCalledTimes(1);
  expect(index.homeAtPath(join(dataDir, "absent"))).toBeUndefined();

  vi.mocked(readArchivedSession).mockImplementationOnce(() => {
    throw new Error("invalid archive file");
  });
  claim("demo-home3", "demo-home2");
  expect(index.pathOf("demo-home3")).toBeNull();
  expect(index.pathOf("demo-home3")).toBeNull();
  expect(taskId).toBeTruthy();
});

it("holds a home checkout until the task is final and keeps it when status is unreadable", async () => {
  const { dataDir, binder, taskId, claim, write, checkout, log } = await homeSetup();
  const path = checkout("home1");
  write(rec("demo-home1", { worktree: true, worktreePath: path }));
  claim("demo-home1", null);
  expect(await binder.holdsWorktree(path)).toBe(true);
  expect(await binder.holdsWorktree(checkout("other"))).toBe(false);
  expect((await readTaskHolds(dataDir)).holdOf(path)).toEqual({ project: "demo", taskId });

  const spy = vi.spyOn(taskStore.TaskStore, "readWorktreeHomeRows");
  spy.mockImplementationOnce(() => {
    throw new Error("status unreadable");
  });
  expect(await binder.holdsWorktree(path)).toBe(true);
  expect(log).toHaveBeenCalledWith(
    "session.task.hold_check_failed",
    expect.objectContaining({ details: expect.objectContaining({ path }) }),
  );
  spy.mockRestore();

  runTaskTransaction(taskStore, dataDir, (tx) =>
    tx.db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(taskId),
  );
  expect(await binder.holdsWorktree(path)).toBe(false);
  expect((await readTaskHolds(dataDir)).holdOf(path)).toBeUndefined();
});

it("readTaskHolds throws on a corrupt store and returns no holds without one", async () => {
  const dataDir = await createTempDir("spur-session-tasks-");
  expect((await readTaskHolds(dataDir)).holdOf("/x")).toBeUndefined();
  expect(existsSync(join(dataDir, "tasks.sqlite"))).toBe(false);
  writeFileSync(join(dataDir, "tasks.sqlite"), "not a database".repeat(400));
  await expect(readTaskHolds(dataDir)).rejects.toThrow();
});

async function runSetup() {
  const base = await setup();
  const { dataDir, binder } = base;
  const deps = {
    hasProject: (project: string) => project === "demo",
    getDataDir: () => dataDir,
    spawn: async (request: SpawnSessionRequest): Promise<SpawnSessionResponse> => {
      const record = rec(`demo-run-${request.idempotencyKey?.slice(-4)}`, {
        status: "running",
        ...(request.taskId !== undefined ? { taskId: request.taskId } : {}),
        triggerBirthKey: `api:${request.idempotencyKey}`,
        triggerBirthRequest: { project: "demo", prompt: "fingerprint" },
      });
      writeSession(dataDir, record);
      return { id: record.id } as unknown as SpawnSessionResponse;
    },
    findSpawn: () => undefined,
    getSession: () => Promise.reject(new Error("unused")),
  };
  const service = new TaskService(deps);
  const agents = new TaskAgentService(deps);
  await agents.put("demo", "dev", {
    expectedRevision: 0,
    name: "Dev",
    runtime: "claude",
    prompt: "Work on {{taskId}}",
    onDone: [{ from: "in_progress", to: "review" }],
  });
  const { task } = await service.create({ project: "demo", title: "Run" });
  await service.changeStatus("demo", task.id, { expectedRevision: 1, status: "in_progress" });
  const { session } = await agents.run("demo", task.id, { agent: "dev" });
  const finish = (status: "completed" | "killed") => {
    const current = readSession(dataDir, session.id);
    if (!current) throw new Error("missing run session");
    writeSession(dataDir, { ...current, status });
  };
  const project = () =>
    binder.projectSessionJournalEdge({ project: "demo", id: session.id }, dataDir, () => true);
  const status = async () => (await service.get("demo", task.id)).task.status;
  const onDoneEntries = async () =>
    (await service.listJournal("demo", task.id, new URLSearchParams())).entries.filter(
      (entry) => entry.kind === "status_changed" && "cause" in entry.details,
    );
  return { ...base, service, task, session, finish, project, status, onDoneEntries };
}

it("ON DONE: a completion edge moves the task once and journals the run session", async () => {
  const { finish, project, status, onDoneEntries, session } = await runSetup();
  finish("completed");
  await project();
  expect(await status()).toBe("review");
  expect(await onDoneEntries()).toEqual([
    expect.objectContaining({
      kind: "status_changed",
      sessionId: session.id,
      details: expect.objectContaining({ from: "in_progress", to: "review", cause: "on_done" }),
    }),
  ]);
  await project();
  expect(await onDoneEntries()).toHaveLength(1);
});

it("ON DONE: an edge replayed after a lost acknowledgement moves nothing", async () => {
  const { finish, project, status, service, task, onDoneEntries } = await runSetup();
  finish("completed");
  vi.mocked(acknowledgeSessionJournalEdge).mockImplementationOnce(() => {
    throw new Error("projector died before acknowledging");
  });
  await project();
  expect(await status()).toBe("review");
  await service.changeStatus("demo", task.id, { expectedRevision: 3, status: "in_progress" });
  await project();
  expect(await status()).toBe("in_progress");
  expect(await onDoneEntries()).toHaveLength(1);
});

it("ON DONE: a reopened run session completing again never moves the task twice", async () => {
  const { finish, project, status, service, task, session, dataDir, onDoneEntries } =
    await runSetup();
  finish("completed");
  await project();
  expect(await status()).toBe("review");
  await service.changeStatus("demo", task.id, { expectedRevision: 3, status: "in_progress" });
  const completed = readSession(dataDir, session.id);
  if (!completed) throw new Error("missing run session");
  writeSession(dataDir, { ...completed, status: "running" });
  await project();
  finish("completed");
  await project();
  expect(await status()).toBe("in_progress");
  expect(await onDoneEntries()).toHaveLength(1);
});

it("ON DONE: a killed run session moves nothing", async () => {
  const { finish, project, status, onDoneEntries } = await runSetup();
  finish("killed");
  await project();
  expect(await status()).toBe("in_progress");
  expect(await onDoneEntries()).toEqual([]);
});

it("ON DONE: a status moved mid-run stays put and logs task.run.on_done_skipped", async () => {
  const { finish, project, status, service, task, session, dataDir } = await runSetup();
  await service.changeStatus("demo", task.id, { expectedRevision: 2, status: "todo" });
  finish("completed");
  await project();
  expect(await status()).toBe("todo");
  const skipped = readFileSync(eventLogPath(dataDir), "utf8")
    .split("\n")
    .filter((line) => line.includes('"event":"task.run.on_done_skipped"'))
    .map((line) => (JSON.parse(line) as { details: unknown }).details);
  expect(skipped).toEqual([
    expect.objectContaining({
      taskId: task.id,
      agentId: "dev",
      sessionId: session.id,
      reason: "status_changed",
    }),
  ]);
});

it("ON DONE: a busy store leaves the edge pending and the next drain applies it once", async () => {
  const { finish, project, status, onDoneEntries, holdLock, binder } = await runSetup();
  finish("completed");
  const release = holdLock();
  await project();
  release();
  expect(await status()).toBe("in_progress");
  await binder.drainSessionJournalEdges(() => true);
  expect(await status()).toBe("review");
  await binder.closeSessionJournalScan();
  await binder.drainSessionJournalEdges(() => true);
  expect(await onDoneEntries()).toHaveLength(1);
});
