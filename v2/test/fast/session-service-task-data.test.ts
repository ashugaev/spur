import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as hostMemory from "../../src/host-memory.js";
import * as tmux from "../../src/runtime-tmux.js";
import {
  archiveSessions,
  listSessions,
  readArchivedSession,
  readSession,
  writeSession,
} from "../../src/metadata.js";
import { SessionService } from "../../src/session-service.js";
import {
  ensureSessionArtifactsDir,
  setSessionArtifactOrigin,
} from "../../src/session-artifacts.js";
import { TASK_RETENTION_DAY_MS } from "../../src/session-tasks.js";
import type { TaskRetention } from "../../src/task-retention.js";
import { TodoLedgerCorruptError, TodoTransitionConflictError } from "../../src/todo.js";
import * as taskStore from "../../src/task-store.js";
import { runTaskTransaction, TaskService } from "../../src/tasks.js";
import type { SessionRecord, SpawnSessionRequest, TodoActor } from "../../src/types.js";

const directories: string[] = [];
const services: SessionService[] = [];
afterEach(async () => {
  for (const service of services.splice(0)) {
    service.dispose();
    await service.settleBackgroundSpawns();
  }
  vi.restoreAllMocks();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

let clock = Date.parse("2026-01-01T00:00:00.000Z");

function fixture() {
  vi.spyOn(hostMemory, "readHostMemory").mockReturnValue({
    totalBytes: 64_000_000_000,
    availableBytes: 32_000_000_000,
    swapTotalBytes: 8_000_000_000,
    swapFreeBytes: 8_000_000_000,
  });
  vi.spyOn(hostMemory, "readCgroupMemorySnapshot").mockReturnValue(null);
  vi.spyOn(hostMemory, "readCgroupPressure").mockReturnValue(null);
  const dir = mkdtempSync(join(tmpdir(), "spur-task-data-"));
  directories.push(dir);
  const dataDir = join(dir, "data");
  const configPath = join(dir, "spur.yaml");
  writeFileSync(
    configPath,
    JSON.stringify({
      dataDir,
      sessionGc: { enabled: false },
      worktreeDir: join(dir, "worktrees"),
      tmux: { socketName: `spur-t3-test-${process.pid}` },
      projects: { test: { path: dir } },
    }),
  );
  const service = new SessionService(configPath, undefined, { deferBackgroundLoops: true });
  services.push(service);
  const legacy = (id: string, overrides: Partial<SessionRecord> = {}): SessionRecord => {
    clock += 1000;
    const at = new Date(clock).toISOString();
    return {
      id,
      project: "test",
      agent: "claude",
      prompt: `prompt of ${id}`,
      branch: "main",
      worktree: false,
      worktreePath: dir,
      tmuxSession: id,
      launchCommand: "claude",
      status: "running",
      agentLaunchId: "launch-1",
      createdAt: at,
      updatedAt: at,
      ...overrides,
    };
  };
  return { dir, dataDir, service, legacy };
}

const request: SpawnSessionRequest = {
  project: "test",
  prompt: "ship it",
  overrides: { worktree: false },
};

// The spawn fails once its placeholder is written: the errored record keeps the task marker.
function failAfterPlaceholder(service: SessionService): void {
  vi.spyOn(
    service as unknown as { prepareSessionTools(): string },
    "prepareSessionTools",
  ).mockImplementation(() => {
    throw new Error("boom");
  });
}

async function markedPair(f: ReturnType<typeof fixture>): Promise<[SessionRecord, SessionRecord]> {
  failAfterPlaceholder(f.service);
  await expect(f.service.spawn(request)).rejects.toThrow("boom");
  const first = listSessions(f.dataDir)[0] as SessionRecord;
  await expect(f.service.spawn({ ...request, taskId: first.taskId as string })).rejects.toThrow(
    "boom",
  );
  const second = listSessions(f.dataDir).find((record) => record.id !== first.id) as SessionRecord;
  return [first, second];
}

const actor = (id: string): TodoActor => ({ kind: "agent", agent: "claude", sessionId: id });
const add = (text: string) => ({ action: "add" as const, text, reason: "why" });
const snapshot = (content: string, final = false) => ({ content, final });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function retentionFixture(markedTaskData = true) {
  const f = fixture();
  const tasks = new TaskService({ getDataDir: () => f.dataDir, hasProject: () => true });
  const task = (await tasks.create({ project: "test", title: "Retain" })).task;
  await tasks.changeStatus("test", task.id, { expectedRevision: 1, status: "done" });
  const marked = f.legacy("test-retained", {
    taskId: task.id,
    ...(markedTaskData ? { taskDataVersion: 1 as const } : {}),
    status: "completed",
  });
  const ahead = runTaskTransaction(taskStore, f.dataDir, (tx) => {
    tx.db
      .prepare("INSERT INTO task_bindings VALUES (?, ?, ?, ?)")
      .run("test", `desk:${marked.id}`, task.id, marked.createdAt);
    return tx.update(
      "test",
      task.id,
      2,
      {
        archivedAtMs: Date.parse(marked.createdAt) - TASK_RETENTION_DAY_MS,
        retentionDays: 1,
      },
      marked.createdAt,
    );
  });
  expect(ahead.status).toBe("ok");
  writeSession(f.dataDir, marked);
  const id = "agent-history-retained-2026-01-01-working-to-idle.jsonl";
  const path = join(ensureSessionArtifactsDir(f.dataDir, marked.id), id);
  writeFileSync(path, "history");
  setSessionArtifactOrigin(f.dataDir, marked.id, id, "automatic");
  const fleet = vi.spyOn(tmux, "readFreshTmuxFleetNames").mockResolvedValue(new Set());
  const internal = f.service as unknown as {
    discoverSessionOwners(): Promise<{ status: "ok"; sessionIds: string[] }>;
    taskRetention: TaskRetention;
  };
  const detached = vi
    .spyOn(internal, "discoverSessionOwners")
    .mockResolvedValue({ status: "ok", sessionIds: [] });
  const preview = async () => {
    const plan = await f.service.cleanupTaskArtifacts("test", task.id);
    if (!("token" in plan)) throw new Error("Expected preview");
    return plan;
  };
  return {
    ...f,
    tasks,
    task,
    marked,
    id,
    path,
    detached,
    fleet,
    preview,
    retention: internal.taskRetention,
  };
}

describe("task-owned session data", { timeout: 120_000 }, () => {
  it("cleans a quiescent archived-only desk and refuses a foreign archived member", async () => {
    const f = await retentionFixture();
    const foreign = f.legacy("foreign-member", {
      project: "other",
      workspaceId: f.marked.id,
      status: "completed",
    });
    writeSession(f.dataDir, foreign);
    expect(archiveSessions(f.dataDir, [f.marked, foreign]).archivedIds).toEqual([
      f.marked.id,
      foreign.id,
    ]);
    const blocked = await f.preview();
    expect(blocked).toMatchObject({ candidates: [], skipped: [{ deskId: f.marked.id }] });
    await f.retention.sweep(Date.now() + TASK_RETENTION_DAY_MS);
    expect(existsSync(f.path)).toBe(true);

    rmSync(join(f.dataDir, "sessions-archive", foreign.project, `${foreign.id}.json`));
    const preview = await f.preview();
    expect(preview.candidates).toEqual([{ deskId: f.marked.id, artifactId: f.id, bytes: 7 }]);
    expect(await f.service.cleanupTaskArtifacts("test", f.task.id, preview.token)).toMatchObject({
      removedBytes: 7,
      skipped: [],
    });
    expect(existsSync(f.path)).toBe(false);
  });

  it("cleans an archived legacy desk with a matching canonical binding", async () => {
    const f = await retentionFixture(false);
    expect(archiveSessions(f.dataDir, [f.marked]).archivedIds).toEqual([f.marked.id]);
    const archived = readArchivedSession(f.dataDir, f.marked.id);
    expect(archived?.taskId).toBe(f.task.id);
    expect(archived?.taskDataVersion).toBeUndefined();

    const preview = await f.preview();
    expect(preview.candidates).toEqual([{ deskId: f.marked.id, artifactId: f.id, bytes: 7 }]);
    expect(await f.service.cleanupTaskArtifacts("test", f.task.id, preview.token)).toMatchObject({
      removedBytes: 7,
      skipped: [],
    });
    expect(existsSync(f.path)).toBe(false);
  });

  it.each([false, true])(
    "keeps history when a legacy peer names a different task (archived=%s)",
    async (archived) => {
      const f = await retentionFixture();
      const conflicting = f.legacy("test-conflicting", {
        workspaceId: f.marked.id,
        status: "completed",
        taskId: "2",
      });
      writeSession(f.dataDir, conflicting);
      if (archived) {
        expect(archiveSessions(f.dataDir, [conflicting]).archivedIds).toEqual([conflicting.id]);
      }
      const preview = await f.preview();
      expect(preview).toMatchObject({ candidates: [], skipped: [{ deskId: f.marked.id }] });
      await f.retention.sweep(Date.now() + TASK_RETENTION_DAY_MS);
      expect(existsSync(f.path)).toBe(true);
    },
  );

  it("keeps history when a task-data member has no recorded task ID", async () => {
    const f = await retentionFixture();
    const incomplete = f.legacy("test-incomplete", {
      workspaceId: f.marked.id,
      status: "completed",
      taskDataVersion: 1,
    });
    writeSession(f.dataDir, incomplete);
    expect(await f.preview()).toMatchObject({
      candidates: [],
      skipped: [{ deskId: f.marked.id }],
    });
    expect(existsSync(f.path)).toBe(true);
  });

  it("keeps history when no legacy member records the canonical task", async () => {
    const f = await retentionFixture(false);
    const unrecorded = { ...f.marked };
    delete unrecorded.taskId;
    writeSession(f.dataDir, unrecorded);
    expect(await f.preview()).toMatchObject({
      candidates: [],
      skipped: [{ deskId: f.marked.id }],
    });
    expect(existsSync(f.path)).toBe(true);
  });

  it("rechecks archive state after a held runtime probe before removing bytes", async () => {
    const f = await retentionFixture();
    const preview = await f.preview();
    const started = deferred<undefined>();
    const probe = deferred<{ status: "ok"; sessionIds: string[] }>();
    f.detached.mockImplementationOnce(async () => {
      started.resolve(undefined);
      return probe.promise;
    });
    const applying = f.service.cleanupTaskArtifacts("test", f.task.id, preview.token);
    await Promise.race([
      started.promise,
      applying.then(() => {
        throw new Error("Cleanup returned without checking runtime");
      }),
    ]);
    try {
      await f.tasks.updateRetention("test", f.task.id, { expectedRevision: 3, archived: false });
    } finally {
      probe.resolve({ status: "ok", sessionIds: [] });
    }
    await expect(applying).rejects.toMatchObject({ payload: { code: "cleanup_preview_changed" } });
    expect(existsSync(f.path)).toBe(true);
  });

  it("keeps bytes when a reopen claims the desk during an apply probe", async () => {
    const f = await retentionFixture();
    const preview = await f.preview();
    const probeStarted = deferred<undefined>();
    const probeResult = deferred<{ status: "ok"; sessionIds: string[] }>();
    f.detached.mockResolvedValueOnce({ status: "ok", sessionIds: [] });
    f.detached.mockImplementationOnce(() => {
      probeStarted.resolve(undefined);
      return probeResult.promise;
    });
    const applying = f.service.cleanupTaskArtifacts("test", f.task.id, preview.token);
    const reopening = f.service as unknown as {
      withWorkspaceLifecycleLocks<T>(id: string, work: () => Promise<T>): Promise<T>;
      prepareReopenLocked(id: string): Promise<never>;
    };
    const attempted = deferred<undefined>();
    const priorLock = reopening.withWorkspaceLifecycleLocks.bind(reopening);
    vi.spyOn(reopening, "withWorkspaceLifecycleLocks").mockImplementation((id, work) => {
      attempted.resolve(undefined);
      return priorLock(id, work);
    });
    const prepare = vi
      .spyOn(reopening, "prepareReopenLocked")
      .mockRejectedValue(new Error("fixture stops launch"));
    await Promise.race([
      probeStarted.promise,
      applying.then(() => {
        throw new Error("Cleanup returned without entering the apply probe");
      }),
    ]);
    const reopen = expect(f.service.reopen(f.marked.id)).rejects.toThrow("fixture stops launch");
    try {
      await Promise.race([
        attempted.promise,
        reopen.then(() => {
          throw new Error("Reopen returned without entering the lifecycle lock");
        }),
      ]);
      expect(prepare).not.toHaveBeenCalled();
    } finally {
      probeResult.resolve({ status: "ok", sessionIds: [] });
    }
    expect(await applying).toMatchObject({
      removed: [],
      skipped: [{ deskId: f.marked.id, reason: "Desk members or runtime changed" }],
    });
    await reopen;
    expect(prepare).toHaveBeenCalledWith(f.marked.id);
    expect(existsSync(f.path)).toBe(true);
  });

  it("keeps history when the fleet probe fails or an archived session owns a detached process", async () => {
    const f = await retentionFixture();
    expect(archiveSessions(f.dataDir, [f.marked]).archivedIds).toEqual([f.marked.id]);
    f.fleet.mockResolvedValueOnce(null);
    expect(await f.preview()).toMatchObject({
      candidates: [],
      skipped: [{ reason: "Desk runtime could not be checked" }],
    });
    f.detached.mockResolvedValue({ status: "ok", sessionIds: [f.marked.id] });
    expect(await f.preview()).toMatchObject({
      candidates: [],
      skipped: [{ reason: "Desk still has an active runtime" }],
    });
    await f.retention.sweep(Date.now() + TASK_RETENTION_DAY_MS);
    expect(existsSync(f.path)).toBe(true);
  });

  it("blocks cleanup for a terminal runtime and fences history capture completed after close", async () => {
    const f = await retentionFixture();
    f.fleet.mockResolvedValue(new Set([f.marked.tmuxSession]));
    expect(await f.preview()).toMatchObject({
      candidates: [],
      skipped: [{ deskId: f.marked.id, reason: "Desk still has an active runtime" }],
    });
    f.fleet.mockResolvedValue(new Set());
    const running = { ...f.marked, status: "running" as const };
    writeSession(f.dataDir, running);
    const capture = f.service as unknown as {
      findAgentHistoryFile(): Promise<string | null>;
      captureStateTransitionArtifact(
        record: SessionRecord,
        transition: { at: string; fromState: "working"; toState: "idle" },
      ): Promise<string | null>;
    };
    const source = deferred<string>();
    const lookup = vi.spyOn(capture, "findAgentHistoryFile").mockReturnValueOnce(source.promise);
    const exportPath = join(f.dir, "capture.jsonl");
    writeFileSync(exportPath, "{}\n");
    const pending = capture.captureStateTransitionArtifact(running, {
      at: running.createdAt,
      fromState: "working",
      toState: "idle",
    });
    expect(lookup).toHaveBeenCalledOnce();
    writeSession(f.dataDir, f.marked);
    const preview = await f.preview();
    await f.service.cleanupTaskArtifacts("test", f.task.id, preview.token);
    source.resolve(exportPath);
    await expect(pending).resolves.toBeNull();
    expect(existsSync(f.path)).toBe(false);
  });

  it("A4 retains artifacts when the last member's desk has an archived marked member", () => {
    const f = fixture();
    const marked = f.legacy("test-marked", {
      taskId: "1",
      taskDataVersion: 1,
      status: "completed",
    });
    const last = f.legacy("test-last", { workspaceId: marked.id, status: "completed" });
    writeSession(f.dataDir, marked);
    expect(archiveSessions(f.dataDir, [marked]).archivedIds).toEqual([marked.id]);
    writeSession(f.dataDir, last);
    const keepDir = join(f.dataDir, "session-artifacts", marked.id);
    const removeDir = join(f.dataDir, "session-artifacts", "test-legacy");
    for (const dir of [keepDir, removeDir]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "report.txt"), "retained");
    }
    const teardown = f.service as unknown as {
      removeSessionArtifacts(session: SessionRecord): {
        ranCleanup: boolean;
        artifactsKept: boolean;
      };
    };
    expect(teardown.removeSessionArtifacts(last)).toEqual({
      ranCleanup: true,
      artifactsKept: true,
    });
    expect(readFileSync(join(keepDir, "report.txt"), "utf8")).toBe("retained");
    const legacy = f.legacy("test-legacy", { taskId: "1", status: "completed" });
    writeSession(f.dataDir, legacy);
    expect(teardown.removeSessionArtifacts(legacy)).toEqual({
      ranCleanup: true,
      artifactsKept: false,
    });
    expect(existsSync(removeDir)).toBe(false);
  });

  it("A5 journals terminal edges without re-adding a join on a field-only write", async () => {
    const f = fixture();
    failAfterPlaceholder(f.service);
    await expect(f.service.spawn(request)).rejects.toThrow("boom");
    const [record] = listSessions(f.dataDir);
    if (!record) throw new Error("missing session");
    writeSession(f.dataDir, { ...record, status: "completed" });
    writeSession(f.dataDir, { ...record, status: "completed", updatedAt: "2026-09-01T00:00:00Z" });
    writeSession(f.dataDir, { ...record, status: "running" });
    await f.service.settleBackgroundSpawns();
    const rows = runTaskTransaction(taskStore, f.dataDir, (tx) =>
      tx.listJournal("test", "1", { after: 0, limit: 20 }),
    );
    expect(rows).toMatchObject([
      { kind: "session_joined", sessionId: record.id, details: { reason: "spawn" } },
      { kind: "session_left", sessionId: record.id, details: { status: "completed" } },
      { kind: "session_joined", sessionId: record.id, details: { reason: "reopened" } },
    ]);
  });

  it("A0 a spawn after the placeholder write marks the record and writes no ledger", async () => {
    const f = fixture();
    const [first, second] = await markedPair(f);
    expect(first).toMatchObject({ taskId: "1", taskDataVersion: 1 });
    expect(second).toMatchObject({ taskId: "1", taskDataVersion: 1 });
    expect(existsSync(join(f.dataDir, "sessions", first.id, "todo.jsonl"))).toBe(false);
  });

  it.each([false, true])(
    "5068256045 retains exactly one committed departure through busy completion and restart (archived=%s)",
    async (archived) => {
      const f = fixture();
      const [record] = await markedPair(f);
      writeSession(f.dataDir, { ...record, status: "stopped", agentLaunchId: "wd1734-lock" });
      const [item] = (await f.service.mutateTodo(record.id, add("finish"), actor(record.id))).items;
      await f.service.mutateTodo(
        record.id,
        { action: "complete", itemId: item?.id ?? "", reason: "done" },
        actor(record.id),
      );
      await f.service.writeSnapshot(record.id, snapshot("final", true));
      await f.service.settleBackgroundSpawns();
      const readEdges = () =>
        runTaskTransaction(taskStore, f.dataDir, (tx) =>
          tx
            .listJournal("test", "1", { after: 0, limit: 20 })
            .filter((entry) => entry.sessionId === record.id && entry.kind === "session_left"),
        );
      expect(readEdges()).toHaveLength(0);
      const competing = new DatabaseSync(join(f.dataDir, "tasks.sqlite"));
      let restarted: SessionService;
      const tick = async (service: SessionService) => {
        const monitor = service as unknown as {
          runAttentionMonitor(baseline: boolean): Promise<void>;
        };
        await monitor.runAttentionMonitor(false);
        await service.settleBackgroundSpawns();
      };
      competing.exec("BEGIN IMMEDIATE");
      try {
        await f.service.complete(record.id, { skipPrCheck: true }, { retainInList: true });
        expect(readSession(f.dataDir, record.id)?.status).toBe("completed");
        await f.service.settleBackgroundSpawns();
        f.service.dispose();
        if (archived) expect(archiveSessions(f.dataDir, [record]).archivedIds).toEqual([record.id]);
        restarted = new SessionService(join(f.dir, "spur.yaml"), undefined, {
          deferBackgroundLoops: true,
        });
        services.push(restarted);
        await tick(restarted);
        const read = archived ? readArchivedSession : readSession;
        expect(read(f.dataDir, record.id)?.status).toBe("completed");
      } finally {
        competing.exec("ROLLBACK");
        competing.close();
      }
      expect(readEdges()).toHaveLength(0);
      await tick(restarted);
      expect(readEdges()).toMatchObject([{ details: { status: "completed" } }]);
      await tick(restarted);
      expect(readEdges()).toMatchObject([{ details: { status: "completed" } }]);
    },
  );

  it("A1 a snapshot of one marked session reads through the other's session routes", async () => {
    const f = fixture();
    const [s1, s2] = await markedPair(f);
    const written = await f.service.writeSnapshot(s1.id, snapshot("v1"));
    expect(written).toMatchObject({ version: 1, sessionId: s1.id, taskId: "1" });
    await f.service.writeSnapshot(s2.id, snapshot("v2"));
    await f.service.writeSnapshot(s1.id, snapshot("v3"));

    expect(
      (await f.service.readSnapshots(s2.id, { order: "asc" })).map((meta) => meta.version),
    ).toEqual([1, 2, 3]);
    expect(
      (await f.service.readSnapshots(s2.id, { order: "asc", before: 3 })).map(
        (meta) => meta.sessionId,
      ),
    ).toEqual([s1.id, s2.id]);
    const latest = await f.service.readSnapshot(s2.id, "latest", { includeDone: false });
    expect(latest).toMatchObject({ version: 3, sessionId: s1.id, content: "v3" });
    const first = await f.service.readSnapshot(s2.id, 1, { includeDone: false });
    expect(first).toMatchObject({ sessionId: s1.id, content: "v1" });
    expect(readdirNames(join(f.dataDir, "sessions", s1.id, "snapshots"))).toEqual([
      "1.json",
      "3.json",
    ]);
  });

  it("A1c includeDone returns the requested session's own completed items", async () => {
    const f = fixture();
    const [s1, s2] = await markedPair(f);
    const item = (await f.service.mutateTodo(s1.id, add("one"), actor(s1.id))).items[0];
    await f.service.mutateTodo(
      s1.id,
      { action: "complete", itemId: item?.id ?? "", reason: "done" },
      actor(s1.id),
    );
    await f.service.writeSnapshot(s1.id, snapshot("v1"));
    const asS2 = await f.service.readSnapshot(s2.id, "latest", { includeDone: true });
    expect(asS2.done).toEqual([]);
    const asS1 = await f.service.readSnapshot(s1.id, "latest", { includeDone: true });
    expect(asS1.done?.map((done) => done.text)).toEqual(["one"]);
  });

  it("A2 one ledger, per-session items: s1 completes its work, s2 keeps its own gate", async () => {
    const f = fixture();
    const [s1, s2] = await markedPair(f);
    for (const id of [s1.id, s2.id]) {
      writeSession(f.dataDir, {
        ...(readSession(f.dataDir, id) as SessionRecord),
        status: "running",
        agentLaunchId: `l-${id}`,
      });
    }
    const one = (await f.service.mutateTodo(s1.id, add("one"), actor(s1.id))).items[0];
    await f.service.mutateTodo(
      s1.id,
      { action: "complete", itemId: one?.id ?? "", reason: "done" },
      actor(s1.id),
    );
    await f.service.mutateTodo(s2.id, add("two"), actor(s2.id));

    expect((await f.service.readTodo(s1.id)).items.map((item) => item.text)).toEqual(["one"]);
    expect((await f.service.readTodo(s2.id)).items.map((item) => item.text)).toEqual(["two"]);
    expect(existsSync(join(f.dataDir, "tasks", "test", "1", "todo.jsonl"))).toBe(true);
    expect(existsSync(join(f.dataDir, "sessions", s1.id, "todo.jsonl"))).toBe(false);

    // s2 cannot resolve s1's item.
    await expect(
      f.service.mutateTodo(
        s2.id,
        { action: "cancel", itemId: one?.id ?? "", reason: "x" },
        actor(s2.id),
      ),
    ).rejects.toBeInstanceOf(TodoTransitionConflictError);

    const completed = (id: string) =>
      f.service.writeTaskStatus(id, {
        state: "completed",
        revision: readSession(f.dataDir, id)?.taskStatusRevision ?? 0,
        agentLaunchId: `l-${id}`,
      });
    await f.service.writeSnapshot(s1.id, snapshot("final", true));
    await expect(completed(s1.id)).resolves.toBeDefined();
    await expect(completed(s2.id)).rejects.toMatchObject({ code: "todo_open_work" });
  });

  it("A2b a session with no items of its own is empty whatever its sibling wrote", async () => {
    const f = fixture();
    const [s1, s2] = await markedPair(f);
    for (const id of [s1.id, s2.id]) {
      writeSession(f.dataDir, {
        ...(readSession(f.dataDir, id) as SessionRecord),
        status: "running",
        agentLaunchId: `l-${id}`,
      });
    }
    await f.service.mutateTodo(s1.id, add("one"), actor(s1.id));
    await expect(
      f.service.writeTaskStatus(s2.id, {
        state: "completed",
        revision: readSession(f.dataDir, s2.id)?.taskStatusRevision ?? 0,
        agentLaunchId: `l-${s2.id}`,
      }),
    ).rejects.toMatchObject({ code: "todo_ledger_empty" });
  });

  it("A2c a session's snapshot does not satisfy its sibling's final gate", async () => {
    const f = fixture();
    const [s1, s2] = await markedPair(f);
    const internals = f.service as unknown as {
      resolveProjectForSession(): unknown;
      snapshotGateBlocks(
        session: SessionRecord,
        todoRevision: string,
        require: "final" | "any",
        actor: undefined,
      ): boolean;
    };
    vi.spyOn(internals, "resolveProjectForSession").mockReturnValue({
      snapshots: { requireFinal: true },
    });
    const revisions = new Map<string, string>();
    for (const id of [s1.id, s2.id]) {
      const item = (await f.service.mutateTodo(id, add(`work ${id}`), actor(id))).items[0];
      const done = await f.service.mutateTodo(
        id,
        { action: "complete", itemId: item?.id ?? "", reason: "d" },
        actor(id),
      );
      revisions.set(id, done.revision);
    }
    await f.service.writeSnapshot(s1.id, { content: "final", final: true });
    const blocks = (id: string) =>
      internals.snapshotGateBlocks(
        readSession(f.dataDir, id) as SessionRecord,
        revisions.get(id) ?? "",
        "final",
        undefined,
      );
    // s2's final gate never sees s1's snapshot, and s2's ToDo events did not stale s1's.
    expect(blocks(s2.id)).toBe(true);
    expect(blocks(s1.id)).toBe(false);
  });

  it("A2d a complete invalid ledger line never blocks a spawn, and fails a marked member's reads", async () => {
    const f = fixture();
    const [s1] = await markedPair(f);
    writeSession(f.dataDir, {
      ...(readSession(f.dataDir, s1.id) as SessionRecord),
      todoLedgerVersion: 1,
    });
    mkdirSync(join(f.dataDir, "tasks", "test", "1"), { recursive: true });
    writeFileSync(join(f.dataDir, "tasks", "test", "1", "todo.jsonl"), "garbage\n");
    await expect(f.service.spawn({ ...request, taskId: "1" })).rejects.toThrow("boom");
    expect(listSessions(f.dataDir)).toHaveLength(3);
    const failure: unknown = await f.service.readTodo(s1.id).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(TodoLedgerCorruptError);
    expect((failure as Error).message).toContain("Task test/1 ToDo ledger");
    expect((failure as TodoLedgerCorruptError).sessionId).toBe(s1.id);
  });

  it("A3 task memory lives on the task and older desk cells stay readable", async () => {
    const f = fixture();
    const [s1, s2] = await markedPair(f);
    const legacyWorkspace = (readSession(f.dataDir, s1.id) as SessionRecord).workspaceId ?? s1.id;
    mkdirSync(join(f.dataDir, "memory", "task", legacyWorkspace), { recursive: true });
    writeFileSync(join(f.dataDir, "memory", "task", legacyWorkspace, "old.md"), "from desk");

    await f.service.setSharedMemory(s1.id, "task", "k", { body: "task body" });
    expect(readFileSync(join(f.dataDir, "tasks", "test", "1", "memory", "k.md"), "utf8")).toBe(
      "task body",
    );
    expect((await f.service.getSharedMemory(s2.id, "task", "k")).entry.body).toBe("task body");
    expect((await f.service.getSharedMemory(s2.id, "task", "old")).entry.body).toBe("from desk");
    expect((await f.service.listSharedMemory(s2.id, "task")).keys).toEqual(["k", "old"]);

    // A3b remove deletes the task cell only; the older cell with the same key shows again.
    await f.service.setSharedMemory(s1.id, "task", "old", { body: "task wins" });
    expect((await f.service.getSharedMemory(s2.id, "task", "old")).entry.body).toBe("task wins");
    await f.service.removeSharedMemory(s1.id, "task", "old");
    expect((await f.service.getSharedMemory(s2.id, "task", "old")).entry.body).toBe("from desk");
    expect(existsSync(join(f.dataDir, "memory", "task", legacyWorkspace, "old.md"))).toBe(true);
    await expect(f.service.removeSharedMemory(s1.id, "task", "old")).rejects.toThrow(
      "Shared memory key not found",
    );
  });

  it("A8 an unmarked record with a task id reads and writes its own session paths", async () => {
    const f = fixture();
    const old = f.legacy("test-old1", { taskId: "1", workspaceId: "test-old1" });
    writeSession(f.dataDir, old);
    await f.service.writeSnapshot(old.id, snapshot("legacy v1"));
    await f.service.mutateTodo(old.id, add("legacy item"), actor(old.id));
    await f.service.setSharedMemory(old.id, "task", "k", { body: "desk cell" });

    expect(
      readFileSync(join(f.dataDir, "sessions", old.id, "snapshots", "1.json"), "utf8"),
    ).toContain("legacy v1");
    expect(existsSync(join(f.dataDir, "sessions", old.id, "todo.jsonl"))).toBe(true);
    expect(existsSync(join(f.dataDir, "memory", "task", old.id, "k.md"))).toBe(true);
    expect(existsSync(join(f.dataDir, "tasks"))).toBe(false);
    expect(await f.service.readSnapshots(old.id, { order: "asc" })).toHaveLength(1);
    expect((await f.service.readTodo(old.id)).items).toHaveLength(1);
  });

  it("A8b a failed foreground spawn's errored record keeps the marker", async () => {
    const f = fixture();
    failAfterPlaceholder(f.service);
    await expect(f.service.spawn(request)).rejects.toThrow("boom");
    const [errored] = listSessions(f.dataDir);
    expect(errored).toMatchObject({
      status: "errored",
      taskId: "1",
      taskDataVersion: 1,
      todoLedgerVersion: 1,
    });
  });

  it("A8c a failed background spawn's failed record keeps the marker", async () => {
    const f = fixture();
    vi.spyOn(f.service as unknown as { logUserInput(): void }, "logUserInput").mockImplementation(
      () => {
        throw new Error("boom");
      },
    );
    await expect(f.service.spawnFromRequest(request, "background")).rejects.toThrow("boom");
    const [failed] = listSessions(f.dataDir);
    expect(failed).toMatchObject({
      status: "errored",
      taskId: "1",
      taskDataVersion: 1,
      todoLedgerVersion: 1,
    });
  });

  it("A8d the task views merge a pre-task desk bound to the same task", async () => {
    const f = fixture();
    const [s1] = await markedPair(f);
    const old = f.legacy("test-old1", {
      taskId: "1",
      workspaceId: "test-old1",
    });
    writeSession(f.dataDir, old);
    runTaskTransaction(taskStore, f.dataDir, (tx) => {
      tx.db
        .prepare(
          "INSERT INTO task_bindings (project_id, binding_key, task_id, created_at) VALUES (?, ?, ?, ?)",
        )
        .run("test", "desk:test-old1", "1", new Date().toISOString());
    });
    await f.service.mutateTodo(old.id, add("legacy"), actor(old.id));
    await f.service.writeSnapshot(old.id, snapshot("legacy v1"));
    const updated = readSession(f.dataDir, old.id);
    if (!updated) throw new Error("missing legacy session");
    writeSession(f.dataDir, { ...updated, status: "completed" });
    archiveSessions(f.dataDir, [old]);
    await f.service.writeSnapshot(s1.id, snapshot("task v1"));
    const view = await f.service.listTaskSnapshots("test", "1", 50);
    expect(view.snapshots.map((meta) => [meta.source, meta.sessionId])).toEqual([
      ["task", s1.id],
      ["session", old.id],
    ]);
    expect(await f.service.readSnapshots(s1.id, { order: "asc" })).toMatchObject([
      { sessionId: s1.id, taskId: "1" },
    ]);
    expect(await f.service.listTaskSnapshots("test", "1", 1)).toMatchObject({
      snapshots: [{ source: "task" }],
      truncated: true,
    });
    expect(await f.service.readTaskTodo("test", "1")).toMatchObject({
      sources: [{ sessionId: old.id, kind: "session" }],
      items: [{ sessionId: old.id, text: "legacy" }],
    });
    writeFileSync(
      join(f.dataDir, "sessions-archive", old.project, old.id, "snapshots", "1.json"),
      "{}",
    );
    expect(await f.service.listTaskSnapshots("test", "1", 50)).toMatchObject({
      snapshots: [{ source: "task" }],
      truncated: false,
    });
  });

  it("A5b records departure when preparation fails before the placeholder write", async () => {
    const f = fixture();
    vi.spyOn(
      f.service as unknown as { storeAttachments(): unknown },
      "storeAttachments",
    ).mockImplementation(() => {
      throw new Error("attachment setup failed");
    });
    await expect(f.service.spawnFromRequest(request, "background")).rejects.toThrow(
      "attachment setup failed",
    );
    await f.service.settleBackgroundSpawns();
    expect(listSessions(f.dataDir)).toEqual([]);
    const rows = runTaskTransaction(taskStore, f.dataDir, (tx) =>
      tx.listJournal("test", "1", { after: 0, limit: 10 }),
    );
    expect(rows).toMatchObject([
      { seq: 1, kind: "session_joined", details: { reason: "spawn" } },
      { seq: 2, kind: "session_left", details: { status: "spawn_failed" } },
    ]);
    expect(rows[0]?.sessionId).toBe(rows[1]?.sessionId);
  });
});

function readdirNames(dir: string): string[] {
  return (readdirSync(dir) as string[]).sort();
}
