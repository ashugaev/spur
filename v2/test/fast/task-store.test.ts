import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished } from "vitest";
import { TaskStore, TaskStoreBusyError } from "../../src/task-store.js";
import { createTempDir } from "../helpers/common.js";

const seed = { projectId: "A", id: "shared", revision: 1, title: "Seed" };
const conflict = { status: "conflict" };
const dbFile = "tasks.sqlite";

function openStore(directory: string): TaskStore {
  const store = new TaskStore(directory);
  onTestFinished(() => store.close());
  return store;
}

function seedAndClose(directory: string): void {
  const store = new TaskStore(directory);
  try {
    expect(store.create("A", "shared", "Seed")).toEqual({ status: "ok", task: seed });
  } finally {
    store.close();
  }
}

it("creates and reopens a task in a directory with zero sessions", async () => {
  const directory = await createTempDir("spur-task-store-");
  expect(readdirSync(directory)).toEqual([]);
  seedAndClose(directory);
  expect(readdirSync(directory)).toEqual([dbFile]);
  expect(openStore(directory).get("A", "shared")).toEqual(seed);
});

it("scopes reads, updates and duplicate creates to the project", async () => {
  const store = openStore(await createTempDir("spur-task-store-"));
  store.create("A", "shared", "Seed");

  for (const id of ["shared", "missing"]) {
    expect(store.get("B", id)).toBeNull();
    expect(store.update("B", id, 1, "Wrong project")).toStrictEqual(conflict);
  }
  expect(store.get("A", "shared")).toEqual(seed);

  const other = { ...seed, projectId: "B", title: "Other" };
  expect(store.create("B", "shared", "Other")).toEqual({ status: "ok", task: other });
  const edited = { ...other, revision: 2, title: "Edited" };
  expect(store.update("B", "shared", 1, "Edited")).toEqual({ status: "ok", task: edited });
  expect(store.create("B", "shared", "Duplicate")).toStrictEqual(conflict);
  expect(store.get("B", "shared")).toEqual(edited);
  expect(store.get("A", "shared")).toEqual(seed);
});

it("preserves embedded NULs in project IDs, task IDs and titles", async () => {
  const store = openStore(await createTempDir("spur-task-store-"));
  const projectId = "A\0suffix";
  const id = "shared\0suffix";
  const task = { projectId, id, revision: 1, title: "Seed\0🐱" };
  expect(store.create(projectId, id, task.title)).toEqual({ status: "ok", task });
  expect(store.get(projectId, id)).toEqual(task);
  expect(store.get("A", id)).toBeNull();
  expect(store.get(projectId, "shared")).toBeNull();

  const edited = { ...task, revision: 2, title: "Edited\0🐱" };
  expect(store.update(projectId, id, 1, edited.title)).toEqual({ status: "ok", task: edited });
  expect(store.get(projectId, id)).toEqual(edited);
});

it("rejects a stale revision from a second TaskStore connection", async () => {
  const directory = await createTempDir("spur-task-store-");
  const first = openStore(directory);
  const second = openStore(directory);
  first.create("A", "shared", "Seed");
  const firstRead = first.get("A", "shared");
  const secondRead = second.get("A", "shared");
  assert.ok(firstRead && secondRead);
  expect(firstRead).toEqual(seed);
  expect(secondRead).toEqual(seed);

  const winner = { ...seed, revision: 2, title: "Winner" };
  expect(first.update("A", "shared", firstRead.revision, "Winner")).toEqual({
    status: "ok",
    task: winner,
  });
  expect(second.update("A", "shared", secondRead.revision, "Loser")).toStrictEqual(conflict);
  expect(second.get("A", "shared")).toEqual(winner);
});

const holdUpdate =
  "UPDATE tasks SET title = ?, revision = revision + 1 WHERE project_id = ? AND id = ? AND revision = ?";

it("reports SQLITE_BUSY while a lock owner writes, then rejects a stale retry", async () => {
  const directory = await createTempDir("spur-task-store-");
  seedAndClose(directory);
  const contender = openStore(directory);
  const observed = contender.get("A", "shared");
  assert.ok(observed);
  expect(observed).toEqual(seed);

  const owner = new DatabaseSync(join(directory, dbFile));
  onTestFinished(() => owner.close());
  owner.exec("BEGIN IMMEDIATE");
  expect(owner.prepare(holdUpdate).run("Lock owner", "A", "shared", 1).changes).toBe(1);
  expect(contender.get("A", "shared")).toEqual(seed);

  const retry = () => contender.update("A", "shared", observed.revision, "Contender");
  expect(retry).toThrow(
    expect.objectContaining({ constructor: TaskStoreBusyError, code: "SQLITE_BUSY" }),
  );
  owner.exec("COMMIT");
  expect(retry()).toStrictEqual(conflict);
  expect(contender.get("A", "shared")).toEqual({ ...seed, revision: 2, title: "Lock owner" });
});

const crashWriter = `
import assert from "node:assert/strict";
import { writeSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { TaskStore } from "./task-store.mts";

const phase = process.argv[1];
if (phase === "before") {
  // Hold the commit boundary open without a production test hook.
  const writer = new DatabaseSync(${JSON.stringify(dbFile)});
  writer.exec("PRAGMA synchronous = FULL; BEGIN IMMEDIATE");
  const write = writer.prepare(${JSON.stringify(holdUpdate)});
  assert.equal(write.run("Uncommitted", "A", "shared", 1).changes, 1);
} else {
  assert.equal(phase, "after");
  const writer = new TaskStore(".");
  const result = writer.update("A", "shared", 1, "Committed");
  assert.equal(result.status, "ok");
  assert.equal(result.task.revision, 2);
}
writeSync(1, phase);
process.kill(process.pid, "SIGKILL");
`;

function crash(directory: string, phase: "before" | "after"): void {
  copyFileSync(
    new URL("../../src/task-store.ts", import.meta.url),
    join(directory, "task-store.mts"),
  );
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

it("keeps the previous row after the writer dies before commit", async () => {
  const directory = await createTempDir("spur-task-store-");
  seedAndClose(directory);
  crash(directory, "before");
  expect(openStore(directory).get("A", "shared")).toEqual(seed);
});

it("recovers a committed update from WAL after the writer dies", async () => {
  const directory = await createTempDir("spur-task-store-");
  seedAndClose(directory);
  const filename = join(directory, dbFile);
  const checkpointedSeed = readFileSync(filename);

  crash(directory, "after");
  expect(statSync(filename + "-wal").size).toBeGreaterThan(32);
  expect(readFileSync(filename).equals(checkpointedSeed)).toBe(true);
  expect(openStore(directory).get("A", "shared")).toEqual({
    ...seed,
    revision: 2,
    title: "Committed",
  });
});
