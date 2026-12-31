import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  appendSessionJournalEdge,
  migrateTaskDb,
  TaskStore,
  TaskStoreBusyError,
  type AgentDefinitionInput,
  type Task,
  type TaskInput,
  type TaskTransaction,
} from "../../src/task-store.js";
import { TASK_ID_PATTERN } from "../../src/task-id.js";
import { readTaskDispatchPublicationRows } from "../../src/task-queue-store.js";
import { createTempDir } from "../helpers/common.js";

const NOW = "2026-01-02T03:04:05.000Z";
const LATER = "2026-01-03T00:00:00.000Z";
const conflict = { status: "conflict" };
const dbFile = "tasks.sqlite";

function input(title: string, overrides: Partial<TaskInput> = {}): TaskInput {
  return {
    title,
    description: "",
    status: "backlog",
    priority: "normal",
    source: { kind: "manual" },
    links: [],
    assignedAgent: null,
    dependsOn: [],
    paused: false,
    ...overrides,
  };
}

const seed: Task = {
  projectId: "A",
  id: "1",
  revision: 1,
  ...input("Seed"),
  createdAt: NOW,
  updatedAt: NOW,
  archivedAtMs: null,
  retentionDays: null,
};

function openStore(directory: string): TaskStore {
  const store = new TaskStore(directory);
  onTestFinished(() => store.close());
  return store;
}

function createSeed(store: TaskStore, projectId = "A", title = "Seed"): Task {
  return store.transaction((tx) => tx.create(projectId, input(title), NOW));
}

function seedAndClose(directory: string): void {
  const store = new TaskStore(directory);
  try {
    expect(createSeed(store)).toEqual(seed);
  } finally {
    store.close();
  }
}

function read(store: TaskStore, projectId: string, id: string): Task | null {
  return store.transaction((tx) => tx.get(projectId, id));
}

function userVersion(db: DatabaseSync): unknown {
  return db.prepare("PRAGMA user_version").get()?.user_version;
}

function legacyFile(directory: string): DatabaseSync {
  const db = new DatabaseSync(join(directory, dbFile));
  onTestFinished(() => {
    if (db.isOpen) db.close();
  });
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE tasks (
      project_id TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL, title TEXT NOT NULL,
      PRIMARY KEY (project_id, id)
    );
    INSERT INTO tasks VALUES ('A', '1', 3, 'Old');
  `);
  return db;
}

it("creates and reopens a task in a directory with zero sessions", async () => {
  const directory = await createTempDir("spur-task-store-");
  expect(readdirSync(directory)).toEqual([]);
  expect(TaskStore.exists(directory)).toBe(false);
  seedAndClose(directory);
  expect(TaskStore.exists(directory)).toBe(true);
  expect(readdirSync(directory).filter((name) => !name.includes("-"))).toEqual([dbFile]);
  expect(read(openStore(directory), "A", "1")).toEqual(seed);
});

it("scopes reads, updates and ids to the project", async () => {
  const store = openStore(await createTempDir("spur-task-store-"));
  createSeed(store);
  store.transaction((tx) => {
    tx.create("A", input("Second"), NOW);
  });

  for (const id of ["1", "missing"]) {
    expect(read(store, "B", id)).toBeNull();
    expect(
      store.transaction((tx) => tx.update("B", id, 1, { title: "Wrong" }, LATER)),
    ).toStrictEqual(conflict);
  }
  expect(read(store, "A", "1")).toEqual(seed);

  const other = createSeed(store, "B", "Other");
  expect(other).toMatchObject({ projectId: "B", id: "1", revision: 1, title: "Other" });
  const edited = store.transaction((tx) => tx.update("B", "1", 1, { title: "Edited" }, LATER));
  expect(edited).toEqual({
    status: "ok",
    task: { ...other, revision: 2, title: "Edited", updatedAt: LATER },
  });
  expect(read(store, "A", "1")).toEqual(seed);
  expect(store.transaction((tx) => tx.list("A", { limit: 10 }).map((task) => task.id))).toEqual([
    "2",
    "1",
  ]);
  expect(
    store.transaction((tx) => tx.list("A", { limit: 10, beforeId: 2 }).map((task) => task.id)),
  ).toEqual(["1"]);
});

it("preserves embedded NULs and round-trips every field", async () => {
  const store = openStore(await createTempDir("spur-task-store-"));
  const projectId = "A\0suffix";
  const fields = input("Seed\0🐱", {
    description: "d\0e",
    status: "in\0progress",
    priority: "urgent",
    links: [
      { kind: "url", url: "https://example.com/a" },
      { kind: "branch", name: "feature/x" },
    ],
    assignedAgent: "claude",
    dependsOn: [],
    paused: true,
  });
  const task = store.transaction((tx) => tx.create(projectId, fields, NOW));
  expect(task).toEqual({
    projectId,
    id: "1",
    revision: 1,
    ...fields,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAtMs: null,
    retentionDays: null,
  });
  expect(read(store, projectId, "1")).toEqual(task);
  expect(read(store, "A", "1")).toBeNull();

  const edited = store.transaction((tx) =>
    tx.update(
      projectId,
      "1",
      1,
      { title: "Edited\0🐱", assignedAgent: null, paused: false },
      LATER,
    ),
  );
  expect(edited).toEqual({
    status: "ok",
    task: {
      ...task,
      revision: 2,
      title: "Edited\0🐱",
      assignedAgent: null,
      paused: false,
      updatedAt: LATER,
    },
  });
});

it("rejects a stale revision from a second TaskStore connection", async () => {
  const directory = await createTempDir("spur-task-store-");
  const first = openStore(directory);
  const second = openStore(directory);
  createSeed(first);
  expect(read(first, "A", "1")).toEqual(seed);
  expect(read(second, "A", "1")).toEqual(seed);

  const winner = first.transaction((tx) => tx.update("A", "1", 1, { title: "Winner" }, LATER));
  expect(winner).toMatchObject({ status: "ok", task: { revision: 2, title: "Winner" } });
  expect(
    second.transaction((tx) => tx.update("A", "1", 1, { title: "Loser" }, LATER)),
  ).toStrictEqual(conflict);
  expect(read(second, "A", "1")?.title).toBe("Winner");
});

const holdUpdate =
  "UPDATE tasks SET title = ?, revision = revision + 1 WHERE project_id = ? AND id = ? AND revision = ?";
const departed = {
  uuid: "09eaf509-c0f3-4678-8463-82e914936612",
  project: "A",
  taskId: "1",
  event: { kind: "session_left", sessionId: "A-1", details: { status: "completed" } },
  at: NOW,
} as const;

it("reports SQLITE_BUSY while a lock owner writes, then rejects a stale retry", async () => {
  const directory = await createTempDir("spur-task-store-");
  seedAndClose(directory);
  const contender = openStore(directory);

  const owner = new DatabaseSync(join(directory, dbFile));
  onTestFinished(() => owner.close());
  owner.exec("BEGIN IMMEDIATE");
  expect(owner.prepare(holdUpdate).run("Lock owner", "A", "1", 1).changes).toBe(1);

  const retry = () => contender.transaction((tx) => tx.update("A", "1", 1, { title: "C" }, LATER));
  expect(retry).toThrow(
    expect.objectContaining({ constructor: TaskStoreBusyError, code: "SQLITE_BUSY" }),
  );
  owner.exec("COMMIT");
  expect(retry()).toStrictEqual(conflict);
  expect(read(contender, "A", "1")).toMatchObject({ revision: 2, title: "Lock owner" });
});

const crashWriter = `
import assert from "node:assert/strict";
import { writeSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { appendSessionJournalEdge, TaskStore } from "./task-store.mts";

const phase = process.argv[1];
if (phase === "before") {
  // Hold the commit boundary open without a production test hook.
  const writer = new DatabaseSync(${JSON.stringify(dbFile)});
  writer.exec("PRAGMA synchronous = FULL; BEGIN IMMEDIATE");
  const write = writer.prepare(${JSON.stringify(holdUpdate)});
  assert.equal(write.run("Uncommitted", "A", "1", 1).changes, 1);
} else if (phase === "journal") {
  const writer = new TaskStore(".");
  assert.deepEqual(writer.transaction((tx) => appendSessionJournalEdge(tx, ${JSON.stringify(departed)})), { seq: 1, appended: true });
} else {
  assert.equal(phase, "after");
  const writer = new TaskStore(".");
  const result = writer.transaction((tx) =>
    tx.update("A", "1", 1, { title: "Committed" }, "2026-01-03T00:00:00.000Z"),
  );
  assert.equal(result.status, "ok");
  assert.equal(result.task.revision, 2);
}
writeSync(1, phase);
process.kill(process.pid, "SIGKILL");
`;

function crash(directory: string, phase: "before" | "after" | "journal"): void {
  // Type stripping runs .mts files only: copy the store and its value-import leaves under that
  // name; types.ts has only type imports, which stripping erases.
  const store = readFileSync(new URL("../../src/task-store.ts", import.meta.url), "utf8");
  expect(store).toContain('"./task-id.js"');
  expect(store).toContain('"./types.js"');
  writeFileSync(
    join(directory, "task-store.mts"),
    store.replace('"./task-id.js"', '"./task-id.mts"').replace('"./types.js"', '"./types.mts"'),
  );
  copyFileSync(new URL("../../src/task-id.ts", import.meta.url), join(directory, "task-id.mts"));
  copyFileSync(new URL("../../src/types.ts", import.meta.url), join(directory, "types.mts"));
  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--input-type=module", "--eval", crashWriter, phase],
    {
      cwd: directory,
      env: { TMPDIR: directory },
      encoding: "utf8",
      timeout: 5_000,
      killSignal: "SIGKILL",
    },
  );
  if (result.error) throw result.error;
  expect(result.status, result.stderr).toBeNull();
  expect(result.signal, result.stderr).toBe("SIGKILL");
  expect(result.stdout).toBe(phase);
}

it("deduplicates a journal edge after the projector dies after commit", async () => {
  const directory = await createTempDir("spur-task-store-");
  seedAndClose(directory);
  crash(directory, "journal");
  const store = openStore(directory);
  store.transaction((tx) => {
    expect(appendSessionJournalEdge(tx, departed)).toEqual({ seq: 1, appended: false });
    const reopened = {
      uuid: "1fce629d-bddf-4bb7-8df6-fcc17a3a86c7",
      project: "A",
      taskId: "1",
      event: {
        kind: "session_joined",
        sessionId: "A-1",
        details: { workspaceId: "A-1", reason: "reopened" },
      },
      at: LATER,
    } as const;
    expect(appendSessionJournalEdge(tx, reopened)).toEqual({ seq: 2, appended: true });
    expect(appendSessionJournalEdge(tx, reopened)).toEqual({ seq: 2, appended: false });
    expect(tx.listJournal("A", "1", { after: 0, limit: 10 })).toEqual([
      { seq: 1, at: NOW, ...departed.event },
      { seq: 2, at: LATER, ...reopened.event },
    ]);
  });
});

it("keeps the previous row after the writer dies before commit", async () => {
  const directory = await createTempDir("spur-task-store-");
  seedAndClose(directory);
  crash(directory, "before");
  expect(read(openStore(directory), "A", "1")).toEqual(seed);
});

it("recovers a committed update from WAL after the writer dies", async () => {
  const directory = await createTempDir("spur-task-store-");
  seedAndClose(directory);
  const filename = join(directory, dbFile);
  const checkpointedSeed = readFileSync(filename);

  crash(directory, "after");
  expect(statSync(filename + "-wal").size).toBeGreaterThan(32);
  expect(readFileSync(filename).equals(checkpointedSeed)).toBe(true);
  expect(read(openStore(directory), "A", "1")).toEqual({
    ...seed,
    revision: 2,
    title: "Committed",
    updatedAt: LATER,
  });
});

it("migrates a v0 file: rows get defaults, backlog status and the current user_version", async () => {
  const directory = await createTempDir("spur-task-store-");
  const legacy = legacyFile(directory);
  expect(userVersion(legacy)).toBe(0);
  legacy.close();

  const store = openStore(directory);
  const task = read(store, "A", "1");
  expect(task).toMatchObject({
    projectId: "A",
    id: "1",
    revision: 3,
    title: "Old",
    description: "",
    status: "backlog",
    priority: "normal",
    source: { kind: "manual" },
    links: [],
    assignedAgent: null,
    dependsOn: [],
    paused: false,
  });
  expect(task?.createdAt).toMatch(/^\d{4}-\d\d-\d\dT/);
  expect(task?.updatedAt).toBe(task?.createdAt);

  const raw = new DatabaseSync(join(directory, dbFile));
  onTestFinished(() => raw.close());
  expect(userVersion(raw)).toBe(8);
  const reopened = openStore(directory);
  expect(read(reopened, "A", "1")).toEqual(task);
});

it("migrates caller-chosen v0 ids to the lowest free canonical ids per project", async () => {
  const directory = await createTempDir("spur-task-store-");
  const legacy = legacyFile(directory);
  legacy.exec("DELETE FROM tasks");
  const insert = legacy.prepare("INSERT INTO tasks VALUES (?, ?, 1, ?)");
  for (const [project, id] of [
    ["A", "shared"],
    ["A", "007"],
    ["A", "1000000000000000"],
    ["A", "3"],
    ["A", "999999999999999"],
    ["B", "abc"],
  ] as const) {
    insert.run(project, id, `${project}:${id}`);
  }
  legacy.close();

  const store = openStore(directory);
  const migrated = store.transaction((tx) =>
    ["A", "B"].flatMap((project) =>
      tx.list(project, { limit: 100 }).map((task) => [project, task.id, task.title] as const),
    ),
  );
  expect(migrated).toEqual([
    ["A", "999999999999999", "A:999999999999999"],
    ["A", "4", "A:1000000000000000"],
    ["A", "3", "A:3"],
    ["A", "2", "A:007"],
    ["A", "1", "A:shared"],
    ["B", "1", "B:abc"],
  ]);
  for (const [, id] of migrated) expect(id).toMatch(TASK_ID_PATTERN);
});

it("migrates canonical v0 ids up to the top of the range, then refuses to allocate past it", async () => {
  const directory = await createTempDir("spur-task-store-");
  const legacy = legacyFile(directory);
  legacy.exec("INSERT INTO tasks VALUES ('A', '999999999999999', 1, 'Top')");
  legacy.close();

  const store = openStore(directory);
  expect(read(store, "A", "999999999999999")).toMatchObject({ title: "Top", status: "backlog" });
  expect(() => createSeed(store)).toThrow('Task id range is exhausted in project "A"');
  expect(store.transaction((tx) => tx.list("A", { limit: 10 }).map((task) => task.id))).toEqual([
    "999999999999999",
    "1",
  ]);
  expect(createSeed(store, "B").id).toBe("1");
});

it("refuses a schema newer than this Spur", async () => {
  const directory = await createTempDir("spur-task-store-");
  seedAndClose(directory);
  const raw = new DatabaseSync(join(directory, dbFile));
  raw.exec("PRAGMA user_version = 9");
  raw.close();
  expect(() => new TaskStore(directory)).toThrow("Task store schema 9 is newer than this Spur");
});

const DROP_V7 = "DROP TABLE task_dispatch_publications;";
const DROP_V6 = `
  ${DROP_V7}
  DROP TRIGGER task_queue_rank_insert;
  DROP TRIGGER task_queue_rank_update;
  DROP TRIGGER task_queue_status_generation;
  DROP TRIGGER task_queue_status_set_insert;
  DROP TRIGGER task_queue_status_set_update;
  DROP TRIGGER task_queue_retire_occurrences;
  DROP TABLE task_queue_attempts;
  DROP TABLE task_queue_occurrences;
  DROP TABLE task_queue_slots;
  DROP TABLE task_queue_tasks;
  DROP TABLE task_queue_projects;
  DROP INDEX tasks_assigned_member;
  ALTER TABLE tasks DROP COLUMN assigned_member;
`;
const DROP_V4 = "DROP TABLE task_agents; DROP TABLE task_runs;";
const DROP_V5 = `DROP INDEX task_retention_due; DROP INDEX task_bindings_root;
  ALTER TABLE tasks DROP COLUMN archived_at_ms; ALTER TABLE tasks DROP COLUMN retention_days;`;

it("adds the private publication outbox without changing existing v6 worktree homes", async () => {
  const directory = await createTempDir("spur-task-store-");
  const selectPublications = vi.fn().mockReturnValue([]);
  expect(TaskStore.readDispatchPublications(directory, selectPublications)).toEqual([]);
  expect(readdirSync(directory)).toEqual([]);
  seedAndClose(directory);
  const raw = new DatabaseSync(join(directory, dbFile));
  onTestFinished(() => raw.close());
  raw.prepare("INSERT INTO task_bindings VALUES (?, ?, ?, ?)").run("A", "worktree:home", "1", NOW);
  raw.exec(`${DROP_V7} PRAGMA user_version = 6`);
  const original = TaskStore.readWorktreeHomeRows(directory);
  expect(original).toHaveLength(1);
  expect(original[0]).toMatchObject({ projectId: "A", taskId: "1", homeId: "home" });
  expect(original[0]).not.toHaveProperty("pendingPublication");
  expect(TaskStore.readDispatchPublications(directory, selectPublications)).toEqual([]);
  expect(selectPublications).not.toHaveBeenCalled();
  expect(userVersion(raw)).toBe(6);

  openStore(directory).transaction((tx) => {
    expect(userVersion(tx.db)).toBe(8);
    expect(tx.db.prepare("SELECT * FROM task_dispatch_publications").all()).toEqual([]);
  });
  expect(TaskStore.readWorktreeHomeRows(directory)).toEqual(original);
});

it("reads a v7 publication outbox without migrating until it opens for writing", async () => {
  const directory = await createTempDir("spur-task-store-");
  seedAndClose(directory);
  const raw = new DatabaseSync(join(directory, dbFile));
  onTestFinished(() => raw.close());
  raw.exec(
    "ALTER TABLE task_dispatch_publications DROP COLUMN authorization; PRAGMA user_version = 7",
  );
  expect(TaskStore.readDispatchPublications(directory, readTaskDispatchPublicationRows)).toEqual(
    [],
  );
  expect(userVersion(raw)).toBe(7);

  openStore(directory).transaction((tx) => {
    expect(userVersion(tx.db)).toBe(8);
    expect(tx.db.prepare("SELECT authorization FROM task_dispatch_publications").all()).toEqual([]);
  });
});

it("migrates a user_version 1 file with task_bindings keyed per project", async () => {
  const directory = await createTempDir("spur-task-store-");
  seedAndClose(directory);
  const raw = new DatabaseSync(join(directory, dbFile));
  onTestFinished(() => raw.close());
  raw.exec(
    `${DROP_V6} ${DROP_V5} ${DROP_V4} DROP TABLE task_journal; DROP INDEX task_bindings_task; DROP TABLE task_bindings; PRAGMA user_version = 1`,
  );

  const store = openStore(directory);
  expect(userVersion(raw)).toBe(8);
  const insert =
    "INSERT INTO task_bindings (project_id, binding_key, task_id, created_at) VALUES (?, ?, ?, ?)";
  store.transaction((tx) => {
    tx.db.prepare(insert).run("A", "desk:x", "1", NOW);
    tx.db.prepare(insert).run("B", "desk:x", "1", NOW);
    expect(() => tx.db.prepare(insert).run("A", "desk:x", "2", NOW)).toThrow(/UNIQUE|PRIMARY/);
  });
  expect(read(store, "A", "1")).toEqual(seed);
  const reopened = openStore(directory);
  expect(
    reopened.transaction((tx) => tx.db.prepare("SELECT COUNT(*) AS n FROM task_bindings").get()?.n),
  ).toBe(2);
  expect(userVersion(raw)).toBe(8);
});

it("migrates a user_version 2 file with an append-only task_journal and a task index", async () => {
  const directory = await createTempDir("spur-task-store-");
  seedAndClose(directory);
  const raw = new DatabaseSync(join(directory, dbFile));
  onTestFinished(() => raw.close());
  raw.exec(
    `${DROP_V6} ${DROP_V5} ${DROP_V4} DROP TABLE task_journal; DROP INDEX task_bindings_task; PRAGMA user_version = 2`,
  );

  const store = openStore(directory);
  expect(userVersion(raw)).toBe(8);
  const insert =
    "INSERT INTO task_journal (project_id, task_id, seq, at, kind, session_id, details) VALUES (?, ?, ?, ?, ?, ?, ?)";
  store.transaction((tx) => {
    tx.db.prepare(insert).run("A", "1", 1, NOW, "note", null, "{}");
    expect(() => tx.db.prepare(insert).run("A", "1", 1, NOW, "note", null, "{}")).toThrow(
      /UNIQUE|PRIMARY/,
    );
    expect(() => tx.db.prepare("UPDATE task_journal SET kind = 'x'").run()).toThrow(
      "task_journal is append-only",
    );
    expect(() => tx.db.prepare("DELETE FROM task_journal").run()).toThrow(
      "task_journal is append-only",
    );
    expect(tx.db.prepare("SELECT COUNT(*) AS n FROM task_journal").get()?.n).toBe(1);
  });
  expect(
    raw.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'task_bindings_task'").get()
      ?.n,
  ).toBe(1);
});

it("migrates a user_version 3 file with task_agents and task_runs", async () => {
  const directory = await createTempDir("spur-task-store-");
  seedAndClose(directory);
  const raw = new DatabaseSync(join(directory, dbFile));
  onTestFinished(() => raw.close());
  raw.exec(`${DROP_V6} ${DROP_V5} ${DROP_V4} PRAGMA user_version = 3`);
  const schema = () =>
    raw
      .prepare(
        "SELECT name, sql FROM sqlite_master WHERE name LIKE 'task_agents%' OR name LIKE 'task_runs%' ORDER BY name",
      )
      .all();
  expect(schema()).toEqual([]);

  openStore(directory);
  expect(userVersion(raw)).toBe(8);
  const migrated = schema();
  expect(migrated.map((row) => row.name)).toEqual([
    "task_agents",
    "task_runs",
    "task_runs_request_key",
    "task_runs_session",
  ]);
  expect(read(openStore(directory), "A", "1")).toEqual(seed);
  expect(schema()).toEqual(migrated);
  expect(userVersion(raw)).toBe(8);
});

it("adds null retention to a v4 task without losing its journal or agent definition", async () => {
  const directory = await createTempDir("spur-task-store-");
  const store = new TaskStore(directory);
  store.transaction((tx) => {
    tx.create("A", input("Seed"), NOW);
    tx.appendJournal("A", "1", { kind: "note", sessionId: null, details: { text: "keep" } }, NOW);
    tx.putAgent("A", "dev", 0, agentInput, NOW);
  });
  store.close();
  const raw = new DatabaseSync(join(directory, dbFile));
  onTestFinished(() => raw.close());
  raw.exec(`${DROP_V6} ${DROP_V5} PRAGMA user_version = 4`);
  openStore(directory).transaction((tx) => {
    expect(tx.get("A", "1")).toEqual(seed);
    expect(tx.listJournal("A", "1", { after: 0, limit: 1 })[0]?.details).toEqual({ text: "keep" });
    expect(tx.getAgent("A", "dev")).toMatchObject(agentInput);
  });
  expect(userVersion(raw)).toBe(8);
});

const agentInput = {
  name: "Developer",
  runtime: "codex",
  model: "gpt-x",
  prompt: "Work on {{taskId}}\0 now",
  readOnly: false,
  maxCopies: 2,
  onDone: [{ from: "in_progress", to: "review" }],
} satisfies AgentDefinitionInput;

it("migrates v5 archive, retention, task home and history without enrolling tasks", async () => {
  const directory = await createTempDir("spur-task-store-");
  const initial = new TaskStore(directory);
  const snapshot = (tx: TaskTransaction) => ({
    tasks: tx.list("A", { limit: 10 }),
    home: tx.db.prepare("SELECT * FROM task_bindings").all(),
    statuses: tx.getStatusSet("A"),
    journal: tx.listJournal("A", "1", { after: 0, limit: 10 }),
    run: tx.getRun("A", "run-1"),
  });
  const original = initial.transaction((tx) => {
    tx.putStatusSet(
      "A",
      0,
      {
        statuses: [
          { id: "review", name: "Review", order: 1 },
          { id: "done", name: "Done", order: 2 },
        ],
        initialStatus: "review",
        finalStatuses: ["done"],
      },
      NOW,
    );
    tx.create("A", input("Original", { status: "review", assignedAgent: "dev" }), NOW);
    const archived = tx.create("A", input("Dependency", { status: "done" }), NOW);
    expect(
      tx.update(
        "A",
        archived.id,
        archived.revision,
        {
          archivedAtMs: Date.parse(NOW),
          retentionDays: 17,
        },
        NOW,
      ),
    ).toMatchObject({ status: "ok" });
    tx.db
      .prepare("INSERT INTO task_bindings VALUES (?, ?, ?, ?)")
      .run("A", "worktree:home", "1", NOW);
    tx.appendJournal(
      "A",
      "1",
      { kind: "note", sessionId: null, details: { text: "prior outcome" } },
      NOW,
    );
    tx.insertRun({
      projectId: "A",
      runId: "run-1",
      taskId: "1",
      agentId: "dev",
      agentRevision: 1,
      fromStatus: "review",
      onDoneTo: "done",
      requestKey: null,
      sessionId: "home",
      createdAt: NOW,
      onDoneConsumedAt: null,
    });
    return snapshot(tx);
  });
  initial.close();
  const raw = new DatabaseSync(join(directory, dbFile));
  raw.exec(`${DROP_V6} PRAGMA user_version = 5`);
  raw.close();
  for (let opening = 0; opening < 2; opening += 1) {
    const store = new TaskStore(directory);
    store.transaction((tx) => {
      expect(userVersion(tx.db)).toBe(8);
      expect(snapshot(tx)).toEqual(original);
      expect(tx.db.prepare("SELECT * FROM task_queue_tasks").all()).toEqual([]);
      expect(tx.db.prepare("SELECT * FROM task_queue_occurrences").all()).toEqual([]);
    });
    store.close();
  }
});

it("stores agent definitions under revision CAS, scoped per project", async () => {
  const store = openStore(await createTempDir("spur-task-store-"));
  store.transaction((tx) => {
    expect(tx.listAgents("A")).toEqual([]);
    const created = tx.putAgent("A", "dev", 0, agentInput, NOW);
    expect(created).toEqual({
      status: "ok",
      agent: {
        id: "dev",
        revision: 1,
        ...agentInput,
        createdAt: NOW,
        updatedAt: NOW,
      },
    });
    expect(tx.putAgent("A", "dev", 0, { ...agentInput, onDone: [] }, NOW)).toStrictEqual(conflict);
    expect(tx.putAgent("A", "dev", 5, { ...agentInput, onDone: [] }, NOW)).toStrictEqual(conflict);
    const replaced = tx.putAgent(
      "A",
      "dev",
      1,
      { name: "Dev", runtime: "claude", prompt: "p", readOnly: true, maxCopies: 1, onDone: [] },
      LATER,
    );
    expect(replaced).toEqual({
      status: "ok",
      agent: {
        id: "dev",
        revision: 2,
        name: "Dev",
        runtime: "claude",
        prompt: "p",
        readOnly: true,
        maxCopies: 1,
        onDone: [],
        createdAt: NOW,
        updatedAt: LATER,
      },
    });
    tx.putAgent("A", "alpha", 0, { ...agentInput, onDone: [] }, NOW);
    expect(tx.listAgents("A").map((agent) => agent.id)).toEqual(["alpha", "dev"]);
    expect(tx.getAgent("B", "dev")).toBeNull();
    expect(tx.deleteAgent("A", "dev", 1)).toBe(false);
    expect(tx.deleteAgent("A", "dev", 2)).toBe(true);
    expect(tx.deleteAgent("A", "dev", 2)).toBe(false);
    expect(tx.getAgent("A", "dev")).toBeNull();
    tx.db
      .prepare("UPDATE task_agents SET definition = ? WHERE id = 'alpha'")
      .run('{"name":"x","runtime":"other"}');
    expect(() => tx.getAgent("A", "alpha")).toThrow(
      "Task store agent definition has an invalid shape for A/alpha",
    );
  });
});

it("stores runs with a unique request key per project and binds the root session once", async () => {
  const store = openStore(await createTempDir("spur-task-store-"));
  const run = {
    projectId: "A",
    runId: "11111111-1111-4111-8111-111111111111",
    taskId: "1",
    agentId: "dev",
    agentRevision: 1,
    fromStatus: "in_progress",
    onDoneTo: "review",
    requestKey: "key-1",
    sessionId: null,
    createdAt: NOW,
    onDoneConsumedAt: null,
  };
  store.transaction((tx) => {
    tx.insertRun(run);
    expect(tx.getRun("A", run.runId)).toEqual(run);
    expect(tx.getRunByRequestKey("A", "key-1")).toEqual(run);
    expect(tx.getRunByRequestKey("B", "key-1")).toBeNull();
    expect(() => tx.insertRun({ ...run, runId: "22222222-2222-4222-8222-222222222222" })).toThrow(
      /UNIQUE/,
    );
    tx.insertRun({ ...run, projectId: "B" });
    tx.insertRun({ ...run, runId: "33333333-3333-4333-8333-333333333333", requestKey: null });
    tx.insertRun({ ...run, runId: "44444444-4444-4444-8444-444444444444", requestKey: null });
    expect(tx.runSessionIds("A", "dev")).toEqual([]);
    const snapshot = { agentRevision: 3, fromStatus: "todo", onDoneTo: null };
    expect(tx.refreshRun("A", run.runId, snapshot)).toBe(true);
    expect(tx.getRun("A", run.runId)).toEqual({ ...run, ...snapshot });
    expect(tx.refreshRun("A", "missing", snapshot)).toBe(false);
    expect(tx.setRunSession("A", run.runId, "A-root")).toBe(true);
    expect(tx.refreshRun("A", run.runId, { ...snapshot, fromStatus: "done" })).toBe(false);
    expect(tx.setRunSession("A", run.runId, "A-other")).toBe(false);
    expect(tx.getRunBySession("A", "A-root")).toEqual({ ...run, ...snapshot, sessionId: "A-root" });
    expect(tx.getRunBySession("B", "A-root")).toBeNull();
    expect(tx.runSessionIds("A", "dev")).toEqual(["A-root"]);
    expect(tx.runSessionIds("A", "other")).toEqual([]);
    expect(tx.consumeRunOnDone("A", run.runId, LATER)).toBe(true);
    expect(tx.consumeRunOnDone("A", run.runId, LATER)).toBe(false);
    expect(tx.consumeRunOnDone("A", "missing", LATER)).toBe(false);
    expect(tx.getRun("A", run.runId)?.onDoneConsumedAt).toBe(LATER);
  });
});

it("lets a second migrator re-read user_version after the lock and skip", async () => {
  const directory = await createTempDir("spur-task-store-");
  const first = legacyFile(directory);
  const second = new DatabaseSync(join(directory, dbFile));
  onTestFinished(() => second.close());
  second.exec("PRAGMA busy_timeout = 0");

  // The second migrator reads version 0, then the first commits its migration just before the
  // second takes the lock. The second must re-read 1 after BEGIN IMMEDIATE and skip the ALTERs.
  let interleaved = false;
  const racing = new Proxy(second, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      if (property !== "exec") return value.bind(target);
      return (sql: string) => {
        if (sql === "BEGIN IMMEDIATE") {
          interleaved = true;
          migrateTaskDb(first);
        }
        return value.call(target, sql);
      };
    },
  });
  expect(userVersion(second)).toBe(0);
  expect(() => migrateTaskDb(racing)).not.toThrow();
  expect(interleaved).toBe(true);
  expect(userVersion(second)).toBe(8);
  expect(
    second
      .prepare("SELECT name FROM pragma_table_info('tasks') WHERE name = 'assigned_member'")
      .get()?.name,
  ).toBe("assigned_member");
  expect(second.prepare("SELECT COUNT(*) AS n FROM pragma_table_info('tasks')").get()?.n).toBe(17);
  expect(
    second.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'task_bindings'").get()?.n,
  ).toBe(1);
});

it("rolls back task and caller rows together on a throw, commits both otherwise", async () => {
  const store = openStore(await createTempDir("spur-task-store-"));
  createSeed(store);
  store.transaction((tx) => {
    tx.db.exec("CREATE TABLE claims (task_id TEXT NOT NULL)");
  });
  const claims = () =>
    store.transaction((tx) => tx.db.prepare("SELECT COUNT(*) AS n FROM claims").get()?.n);
  const link = { kind: "ticket" as const, url: "https://linear.app/x/ALE-1" };

  const boom = new Error("claim failed");
  expect(() =>
    store.transaction((tx) => {
      tx.create("A", input("Doomed"), NOW);
      tx.db.prepare("INSERT INTO claims (task_id) VALUES (?)").run("2");
      throw boom;
    }),
  ).toThrow(boom);
  expect(read(store, "A", "2")).toBeNull();
  expect(claims()).toBe(0);

  expect(() =>
    store.transaction((tx) => {
      const current = tx.get("A", "1");
      assert.ok(current);
      tx.update("A", "1", 1, { title: "Changed", links: [...current.links, link] }, LATER);
      tx.db.prepare("INSERT INTO claims (task_id) VALUES (?)").run("1");
      throw boom;
    }),
  ).toThrow(boom);
  expect(read(store, "A", "1")).toEqual(seed);
  expect(claims()).toBe(0);

  store.transaction((tx) => {
    tx.update("A", "1", 1, { title: "Changed", links: [link] }, LATER);
    tx.db.prepare("INSERT INTO claims (task_id) VALUES (?)").run("1");
  });
  expect(read(store, "A", "1")).toMatchObject({ revision: 2, title: "Changed", links: [link] });
  expect(claims()).toBe(1);
});

it("stores a linear source verbatim and rejects unknown stored shapes naming the row", async () => {
  const directory = await createTempDir("spur-task-store-");
  const store = openStore(directory);
  const source = { kind: "linear" as const, externalId: "ALE-1", url: "https://linear.app/x" };
  const task = store.transaction((tx) => tx.create("A", input("From Linear", { source }), NOW));
  expect(task.source).toEqual(source);
  expect(read(store, "A", "1")?.source).toEqual(source);

  const raw = new DatabaseSync(join(directory, dbFile));
  onTestFinished(() => raw.close());
  for (const bad of ['{"kind":"github"}', '{"kind":"linear","externalId":1}', "not json"]) {
    raw.prepare("UPDATE tasks SET source = ? WHERE project_id = 'A' AND id = '1'").run(bad);
    expect(() => read(store, "A", "1")).toThrow(/A\/1/);
  }
});

it("refuses async callbacks, nested transactions and leaked transactions without writing", async () => {
  const store = openStore(await createTempDir("spur-task-store-"));
  store.transaction((tx) => {
    tx.db.exec("CREATE TABLE claims (task_id TEXT NOT NULL)");
  });
  const claims = () =>
    store.transaction((tx) => tx.db.prepare("SELECT COUNT(*) AS n FROM claims").get()?.n);
  const noWrites = () => {
    expect(store.transaction((tx) => tx.list("A", { limit: 10 }))).toEqual([]);
    expect(claims()).toBe(0);
  };

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  onTestFinished(() => void process.off("unhandledRejection", onUnhandled));
  let reachedCreate = false;
  expect(() =>
    store.transaction((tx) =>
      (async () => {
        tx.db.prepare("INSERT INTO claims (task_id) VALUES (?)").run("1");
        await Promise.resolve();
        reachedCreate = true;
        tx.create("A", input("After await"), NOW);
      })(),
    ),
  ).toThrow("Task store transaction callback must be synchronous");
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  expect(reachedCreate).toBe(true);
  expect(unhandled).toEqual([]);
  noWrites();

  const nested = new Error("sentinel");
  expect(() =>
    store.transaction((tx) => {
      tx.create("A", input("Outer"), NOW);
      try {
        store.transaction(() => undefined);
      } catch (error) {
        nested.cause = error;
        throw error;
      }
    }),
  ).toThrow("Task store transaction already active");
  expect(nested.cause).toBeInstanceOf(Error);
  noWrites();

  const leaked = store.transaction((tx) => tx);
  expect(() => leaked.create("A", input("Leaked"), NOW)).toThrow(
    "Task store transaction is finished",
  );
  expect(() => leaked.update("A", "1", 1, { title: "x" }, NOW)).toThrow(
    "Task store transaction is finished",
  );
  expect(() => leaked.db).toThrow("Task store transaction is finished");
  noWrites();
});

it("numbers tasks per project and applies status set revision CAS", async () => {
  const store = openStore(await createTempDir("spur-task-store-"));
  const ids = store.transaction((tx) =>
    ["A", "A", "B", "A"].map((project) => tx.create(project, input("t"), NOW).id),
  );
  expect(ids).toEqual(["1", "2", "1", "3"]);

  const set = {
    statuses: [
      { id: "todo", name: "To do", order: 1 },
      { id: "done", name: "Done", color: "#22aa55", order: 2 },
    ],
    initialStatus: "todo",
    finalStatuses: ["done"],
  };
  const put = (tx: TaskTransaction, revision: number, name: string) =>
    tx.putStatusSet("A", revision, { ...set, initialStatus: name }, LATER);
  store.transaction((tx) => {
    expect(tx.getStatusSet("A")).toBeNull();
    expect(put(tx, 0, "todo")).toEqual({
      status: "ok",
      set: { ...set, revision: 1, updatedAt: LATER },
    });
    expect(put(tx, 0, "todo")).toStrictEqual(conflict);
    expect(put(tx, 5, "todo")).toStrictEqual(conflict);
    expect(put(tx, 1, "done")).toMatchObject({ status: "ok", set: { revision: 2 } });
    expect(tx.getStatusSet("A")).toMatchObject({ revision: 2, initialStatus: "done" });
    expect(tx.getStatusSet("B")).toBeNull();
    expect(tx.statusCounts("A")).toEqual([{ status: "backlog", count: 3 }]);
  });
});

function bindHome(store: TaskStore, project: string, taskId: string, key: string): void {
  store.transaction((tx) =>
    tx.db
      .prepare(
        "INSERT INTO task_bindings (project_id, binding_key, task_id, created_at) VALUES (?, ?, ?, ?)",
      )
      .run(project, key, taskId, NOW),
  );
}

it("readWorktreeHomeRows reads without creating or migrating a store", async () => {
  const directory = await createTempDir("spur-task-store-");
  expect(TaskStore.readWorktreeHomeRows(directory)).toEqual([]);
  expect(readdirSync(directory)).toEqual([]);

  const old = new DatabaseSync(join(directory, dbFile));
  old.exec("CREATE TABLE tasks (project_id TEXT, id TEXT); PRAGMA user_version = 1");
  old.close();
  expect(TaskStore.readWorktreeHomeRows(directory)).toEqual([]);
  const check = new DatabaseSync(join(directory, dbFile));
  expect(userVersion(check)).toBe(1);
  check.close();
});

it("readWorktreeHomeRows lists only worktree bindings with status and status set", async () => {
  const directory = await createTempDir("spur-task-store-");
  const store = openStore(directory);
  const first = createSeed(store, "A");
  const second = createSeed(store, "B");
  store.transaction((tx) => {
    tx.putStatusSet(
      "B",
      0,
      {
        statuses: [
          { id: "open", name: "Open", order: 1 },
          { id: "shipped", name: "Shipped", order: 2 },
        ],
        initialStatus: "open",
        finalStatuses: ["shipped"],
      },
      LATER,
    );
  });
  bindHome(store, "A", first.id, "worktree:sp-1");
  bindHome(store, "A", first.id, "desk:sp-1");
  bindHome(store, "B", second.id, "worktree:sp\0nul");
  bindHome(store, "B", "99", "worktree:orphan");

  const rows = TaskStore.readWorktreeHomeRows(directory).sort((a, b) =>
    a.projectId.localeCompare(b.projectId),
  );
  expect(rows).toHaveLength(2);
  expect(rows[0]).toEqual({
    projectId: "A",
    taskId: first.id,
    homeId: "sp-1",
    status: "backlog",
    statusSet: null,
  });
  expect(rows[1]).toMatchObject({
    projectId: "B",
    taskId: second.id,
    homeId: "sp\0nul",
    statusSet: { finalStatuses: ["shipped"] },
  });
});

it("readWorktreeHomeRows succeeds while a writer holds the write lock", async () => {
  const directory = await createTempDir("spur-task-store-");
  const store = openStore(directory);
  const task = createSeed(store);
  bindHome(store, "A", task.id, "worktree:sp-1");
  const writer = new DatabaseSync(join(directory, dbFile));
  onTestFinished(() => writer.close());
  writer.exec("BEGIN IMMEDIATE");
  expect(TaskStore.readWorktreeHomeRows(directory)).toHaveLength(1);
  writer.exec("ROLLBACK");
});
