import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  archiveSessions,
  readArchivedSession,
  readSession,
  writeSession,
} from "../../src/metadata.js";
import { selectSessionJournalEdge } from "../../src/session-journal-edges.js";
import { SessionRecordBusyError, withSessionRecordLock } from "../../src/session-record-lock.js";
import type { SessionRecord } from "../../src/types.js";
import { createTempDir } from "../helpers/common.js";

const key = { project: "test", id: "test-1" };
const at = "2026-01-02T03:04:05.000Z";
const sourceRoot = new URL("../../src/", import.meta.url).href;
const crash = `
import fs from "node:fs";
import { register, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

const [sourceRoot, dataDir, phase] = process.argv.slice(1);
const loader = ${JSON.stringify(`
  let sourceRoot;
  export function initialize(root) {
    sourceRoot = root;
  }
  export function resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(".") && specifier.endsWith(".js") &&
        context.parentURL?.startsWith(sourceRoot)) {
      return nextResolve(specifier.slice(0, -3) + ".ts", context);
    }
    return nextResolve(specifier, context);
  }
`)};
register("data:text/javascript," + encodeURIComponent(loader), import.meta.url, { data: sourceRoot });
const { readSession, writeSession } = await import(sourceRoot + "metadata.ts");
if (phase === "recovery-sync-error") {
  const { selectSessionJournalEdge } = await import(sourceRoot + "session-journal-edges.ts");
  fs.fsyncSync = () => { throw new Error("fixture directory sync failure"); };
  syncBuiltinESMExports();
  try {
    selectSessionJournalEdge(dataDir, { project: "test", id: "test-1" });
    throw new Error("expected a sync failure");
  } catch (error) {
    if (error.message !== "fixture directory sync failure") throw error;
  }
  process.exit(0);
}
const target = join(fs.realpathSync(dataDir), "sessions", "test", "test-1.json");
const rename = fs.renameSync;
const sync = fs.fsyncSync;
let installed = false;
fs.renameSync = (from, to) => {
  if (to !== target) return rename(from, to);
  if (phase === "before-rename") process.kill(process.pid, "SIGKILL");
  rename(from, to);
  installed = true;
  if (phase === "after-rename") process.kill(process.pid, "SIGKILL");
};
fs.fsyncSync = (fd) => {
  sync(fd);
  if (installed && phase === "after-sync") process.kill(process.pid, "SIGKILL");
};
syncBuiltinESMExports();
writeSession(dataDir, { ...readSession(dataDir, "test-1"), status: "completed" });
`;

function runEdgeProcess(dataDir: string, phase: string) {
  const child = spawnSync(
    process.execPath,
    [
      "--experimental-transform-types",
      "--input-type=module",
      "--eval",
      crash,
      sourceRoot,
      dataDir,
      phase,
    ],
    { env: { TMPDIR: dataDir }, encoding: "utf8", timeout: 20_000, killSignal: "SIGKILL" },
  );
  if (child.error) throw child.error;
  return child;
}

function killEdgeWriter(dataDir: string, phase: string): void {
  const child = runEdgeProcess(dataDir, phase);
  expect(child.status, child.stderr).toBeNull();
  expect(child.signal, child.stderr).toBe("SIGKILL");
}

function seed(dataDir: string, id = key.id): SessionRecord {
  const record: SessionRecord = {
    ...key,
    id,
    agent: "claude",
    branch: "main",
    worktree: false,
    worktreePath: dataDir,
    prompt: "Fixture",
    tmuxSession: id,
    launchCommand: "claude",
    taskId: "1",
    status: "running",
    createdAt: at,
    updatedAt: at,
  };
  writeSession(dataDir, record);
  return record;
}

function projectDir(dataDir: string): string {
  return join(dataDir, "sessions", key.project);
}

function descriptorNames(dataDir: string): string[] {
  return readdirSync(projectDir(dataDir)).filter((name) => name.endsWith(".edge"));
}

it.each(["before-rename", "after-rename", "after-sync"])(
  "recovers only committed edges after writer SIGKILL: %s",
  async (phase) => {
    const dataDir = await createTempDir("spur-journal-crash-");
    seed(dataDir);
    const lockRoot = join(dataDir, ".session-record-locks");
    const [lock] = readdirSync(lockRoot);
    expect(lock).toBeDefined();
    const lockPath = join(lockRoot, lock!);
    const inode = statSync(lockPath).ino;
    const live = join(projectDir(dataDir), `${key.id}.json`);
    const mode = statSync(live).mode;
    killEdgeWriter(dataDir, phase);
    expect(descriptorNames(dataDir)).toHaveLength(1);
    const edge = selectSessionJournalEdge(dataDir, key);
    if (phase === "before-rename") {
      expect(readSession(dataDir, key.id)?.status).toBe("running");
      expect(edge).toBeNull();
      expect(descriptorNames(dataDir)).toEqual([]);
    } else {
      expect(readSession(dataDir, key.id)?.status).toBe("completed");
      expect(edge?.descriptor.event).toMatchObject({
        sessionId: key.id,
        kind: "session_left",
        details: { status: "completed" },
      });
    }
    expect(statSync(live).mode).toBe(mode);
    expect(statSync(lockPath).ino).toBe(inode);
  },
);

it("retains a malformed abandoned stage and holds later edges for its owner only", async () => {
  const dataDir = await createTempDir("spur-journal-stage-");
  const record = seed(dataDir);
  killEdgeWriter(dataDir, "before-rename");
  const [old] = descriptorNames(dataDir);
  expect(old).toBeDefined();
  const stage = join(projectDir(dataDir), `${old}.stage`);
  writeFileSync(stage, "{}");
  writeSession(dataDir, { ...record, status: "completed" });
  const sibling = seed(dataDir, "test-2");
  writeSession(dataDir, { ...sibling, status: "completed" });
  expect(() => selectSessionJournalEdge(dataDir, key)).toThrow("Invalid session journal stage");
  expect(selectSessionJournalEdge(dataDir, sibling)?.descriptor.event.sessionId).toBe(sibling.id);
  expect(existsSync(stage)).toBe(true);
  expect(descriptorNames(dataDir)).toHaveLength(3);
});

it("requires the original project directory before accepting a missing stage", async () => {
  const dataDir = await createTempDir("spur-journal-directory-");
  const record = seed(dataDir);
  writeSession(dataDir, { ...record, status: "completed" });
  const [edge] = descriptorNames(dataDir);
  expect(edge).toBeDefined();
  const directory = projectDir(dataDir);
  const moved = `${directory}-moved`;
  renameSync(directory, moved);
  mkdirSync(directory);
  renameSync(join(moved, edge!), join(directory, edge!));
  expect(() => selectSessionJournalEdge(dataDir, key)).toThrow("another project directory");
  expect(descriptorNames(dataDir)).toHaveLength(1);
});

it("retains a committed edge until its project directory sync succeeds", async () => {
  const dataDir = await createTempDir("spur-journal-sync-");
  const record = seed(dataDir);
  writeSession(dataDir, { ...record, status: "completed" });
  const attempted = runEdgeProcess(dataDir, "recovery-sync-error");
  expect(attempted.status, attempted.stderr).toBe(0);
  expect(descriptorNames(dataDir)).toHaveLength(1);
  expect(selectSessionJournalEdge(dataDir, key)?.descriptor.event.kind).toBe("session_left");
});

it("retains an anchor when its requested sibling cannot take the record lock", async () => {
  const dataDir = await createTempDir("spur-journal-archive-");
  const anchor = seed(dataDir);
  const sibling = { ...seed(dataDir, "test-2"), workspaceId: anchor.id };
  writeSession(dataDir, sibling);
  const result = withSessionRecordLock(dataDir, sibling, 0, () =>
    archiveSessions(dataDir, [anchor, sibling]),
  );
  expect(result.archivedIds).toEqual([]);
  expect(result.retainedAnchorIds).toEqual([anchor.id]);
  expect(readSession(dataDir, sibling.id)).not.toBeNull();
  expect(archiveSessions(dataDir, [anchor, sibling]).archivedIds).toEqual([anchor.id, sibling.id]);
  expect(() => writeSession(dataDir, { ...sibling, status: "completed" })).toThrow("archived");
  expect(readSession(dataDir, sibling.id)).toBeNull();
  expect(readArchivedSession(dataDir, sibling.id)?.status).toBe("running");
});

it("keeps a member and its anchor when a write intervenes during slot capture", async () => {
  const dataDir = await createTempDir("spur-journal-slot-race-");
  const anchor = seed(dataDir);
  const sibling = {
    ...seed(dataDir, "test-2"),
    workspaceId: anchor.id,
    status: "stopped",
  } as const;
  writeSession(dataDir, sibling);
  const result = archiveSessions(dataDir, [anchor, sibling], () => {
    writeSession(dataDir, { ...sibling, status: "running" });
    return {};
  });
  expect(result.archivedIds).toEqual([]);
  expect(result.retainedAnchorIds).toEqual([anchor.id]);
  expect(readSession(dataDir, sibling.id)).toMatchObject({ status: "running" });
  expect(readArchivedSession(dataDir, sibling.id)).toBeNull();
});

it("excludes same-record writers and still accepts an unrelated record", async () => {
  const dataDir = await createTempDir("spur-journal-record-lock-");
  const record = seed(dataDir);
  withSessionRecordLock(dataDir, key, 0, () => {
    expect(() => writeSession(dataDir, { ...record, status: "completed" })).toThrow(
      SessionRecordBusyError,
    );
    const sibling = seed(dataDir, "test-2");
    writeSession(dataDir, { ...sibling, status: "completed" });
    expect(selectSessionJournalEdge(dataDir, sibling)?.descriptor.event.kind).toBe("session_left");
  });
  expect(readSession(dataDir, key.id)?.status).toBe("running");
});
