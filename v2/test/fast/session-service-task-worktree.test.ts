// First import: registers the harness's vi.mock()s before any src module loads.
import {
  captureAgentProcessesForLaunchMock,
  createSessionStore,
  lookupTmuxPanePidMock,
  lookupTmuxSessionPanePidsMock,
  createTmuxSessionMock,
  createWorktreeMock,
  disposeSessionServiceHarness,
  findForeignAgentProcessesForSessionMock,
  getTmuxSessionPresenceMock,
  isolateSessionSlotTool,
  killTmuxSessionMock,
  loadSessionServiceModule,
  logSpurEventMock,
  mockClaudeJsonlState,
  probeWorkspaceMock,
  readArchivedSessionMock,
  readGitWorkspaceRootMock,
  readTmuxServerPidMock,
  withWorkspaceGitLockMock,
  removeWorktreeMock,
  reserveNextSessionIdMock,
  resolveAgentReasoningEffortMock,
  resetSessionServiceHarness,
  runningSession,
  sendMessageToTmuxMock,
  sessionServiceInternals,
  setSessionArtifactUserAddedMock,
  terminateAgentProcessesMock,
  terminateDetachedSessionProcessesMock,
  TEST_DATA_DIR,
  tmuxSessionExistsMock,
  workspaceExistsMock,
} from "../helpers/session-service-harness.js";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sendErrorOutcome } from "../../src/send-outcome.js";
import type * as SessionTasksModule from "../../src/session-tasks.js";
import * as taskStore from "../../src/task-store.js";
import { runTaskTransaction } from "../../src/tasks.js";
import type { DurableSpawnIntent, SessionRecord, SpawnSessionRequest } from "../../src/types.js";

let worktreeRoot = "";

beforeEach(async () => {
  await resetSessionServiceHarness(() => []);
  isolateSessionSlotTool();
  worktreeRoot = mkdtempSync(join(tmpdir(), "spur-task-worktree-"));
});

afterEach(async () => {
  await disposeSessionServiceHarness();
  rmSync(worktreeRoot, { recursive: true, force: true });
});

async function setup() {
  const sessions = createSessionStore();
  let counter = 0;
  reserveNextSessionIdMock.mockImplementation(async () => `api-${++counter}`);
  workspaceExistsMock.mockImplementation(
    (path: unknown) => typeof path === "string" && existsSync(path),
  );
  probeWorkspaceMock.mockImplementation((path: string) => ({
    exists: existsSync(path),
    missing: false,
  }));
  createWorktreeMock.mockImplementation(async ({ sessionId }: { sessionId: string }) => {
    const path = join(worktreeRoot, sessionId);
    mkdirSync(path);
    return path;
  });
  tmuxSessionExistsMock.mockResolvedValue(true);
  mockClaudeJsonlState("waiting");
  const { SessionService } = await loadSessionServiceModule();
  const service = new SessionService("/tmp/spur.yaml", "2026-03-18T10:00:00.000Z", {
    deferBackgroundLoops: true,
  });
  // The harness stubs the binder; these tests need the real task store behind it.
  const real = await vi.importActual<typeof SessionTasksModule>("../../src/session-tasks.js");
  const binder = new real.SessionTaskBinder(
    () => TEST_DATA_DIR,
    (event, entry) => logSpurEventMock(TEST_DATA_DIR, { event, ...entry }),
  );
  await binder.ready();
  Object.assign(service, { taskBinder: binder });
  mkdirSync(TEST_DATA_DIR, { recursive: true });
  const taskId = runTaskTransaction(taskStore, TEST_DATA_DIR, (tx) =>
    tx.create(
      "api",
      {
        title: "task",
        description: "",
        status: "in_progress",
        priority: "normal",
        source: { kind: "manual" },
        links: [],
        assignedAgent: null,
        dependsOn: [],
        paused: false,
      },
      "2026-03-18T10:00:00.000Z",
    ),
  ).id;
  const bindings = () =>
    runTaskTransaction(taskStore, TEST_DATA_DIR, (tx) =>
      (
        tx.db
          .prepare("SELECT binding_key, task_id FROM task_bindings ORDER BY 1")
          .all() as unknown as { binding_key: string; task_id: string }[]
      ).map((row) => `${row.binding_key}=${row.task_id}`),
    );
  const worktreeRows = () => bindings().filter((row) => row.startsWith("worktree:"));
  const spawn = (
    overrides: Partial<SpawnSessionRequest> = {},
    delivery: "foreground" | "background" = "foreground",
  ) => service.spawnFromRequest({ project: "api", prompt: "go", taskId, ...overrides }, delivery);
  const setTaskStatus = (status: string) =>
    runTaskTransaction(taskStore, TEST_DATA_DIR, (tx) =>
      tx.db.prepare("UPDATE tasks SET status = ? WHERE id = ?").run(status, taskId),
    );
  return { sessions, service, binder, taskId, bindings, worktreeRows, spawn, setTaskStatus };
}

function busyError(holder: string) {
  return expect.objectContaining({
    statusCode: 409,
    payload: expect.objectContaining({ code: "task_writer_busy", holder }),
  });
}

function conflictError() {
  return expect.objectContaining({
    statusCode: 409,
    payload: expect.objectContaining({ code: "task_worktree_conflict" }),
  });
}

describe("explicit task spawn owns one worktree", () => {
  it("creates the home, joins it restricted, and refuses a second writer", async () => {
    const { sessions, service, taskId, worktreeRows, spawn } = await setup();

    const home = await spawn();
    expect(home.id).toBe("api-1");
    expect(createWorktreeMock).toHaveBeenCalledTimes(1);
    expect(worktreeRows()).toEqual([`worktree:api-1=${taskId}`]);

    const reader = await spawn({ restrictWrites: true });
    expect(reader.id).toBe("api-2");
    expect(createWorktreeMock).toHaveBeenCalledTimes(1);
    const homeRecord = sessions.get("api-1");
    const joiner = sessions.get("api-2");
    expect(joiner?.worktreePath).toBe(homeRecord?.worktreePath);
    expect(joiner?.branch).toBe(homeRecord?.branch);
    expect(joiner?.workspaceId).toBe("api-2");
    expect(joiner?.closeoutOwner).toBe(false);
    expect(worktreeRows()).toEqual([`worktree:api-1=${taskId}`]);

    await expect(spawn()).rejects.toEqual(busyError("api-1"));
    await expect(spawn({}, "background")).rejects.toEqual(busyError("api-1"));
    expect([...sessions.keys()].sort()).toEqual(["api-1", "api-2"]);
    service.dispose();
  });

  it.each(["foreground", "background"] as const)(
    "validates Claude effort in the existing task checkout before %s admission",
    async (delivery) => {
      const { sessions, service, spawn } = await setup();
      try {
        const home = await spawn();
        const checkout = sessions.get(home.id)?.worktreePath;
        expect(checkout).toEqual(expect.any(String));
        reserveNextSessionIdMock.mockClear();
        resolveAgentReasoningEffortMock.mockRejectedValueOnce(new Error("unsupported reasoning"));

        await expect(
          spawn({ agent: "claude", reasoningEffort: "high", restrictWrites: true }, delivery),
        ).rejects.toThrow("unsupported reasoning");
        expect(resolveAgentReasoningEffortMock).toHaveBeenCalledWith(
          "claude",
          expect.any(String),
          "high",
          expect.objectContaining({ workspacePath: checkout }),
        );
        expect(reserveNextSessionIdMock).not.toHaveBeenCalled();
      } finally {
        service.dispose();
      }
    },
  );

  it("joins an archived home after it completed, keeping the worktree", async () => {
    const { sessions, service, taskId, worktreeRows, spawn } = await setup();
    const home = await spawn();
    const homePath = sessions.get(home.id)?.worktreePath ?? "";

    tmuxSessionExistsMock.mockResolvedValue(false);
    await service.complete("api-1");
    expect(removeWorktreeMock).not.toHaveBeenCalled();
    expect(existsSync(homePath)).toBe(true);

    const archived = sessions.get("api-1") as SessionRecord;
    sessions.delete("api-1");
    readArchivedSessionMock.mockImplementation((_dir: string, id: string) =>
      id === "api-1" ? archived : null,
    );
    tmuxSessionExistsMock.mockResolvedValue(true);
    const next = await spawn();
    expect(createWorktreeMock).toHaveBeenCalledTimes(1);
    expect(sessions.get(next.id)?.worktreePath).toBe(homePath);
    expect(sessions.get(next.id)?.closeoutOwner).toBe(true);
    expect(worktreeRows()).toEqual([`worktree:api-1=${taskId}`]);
    service.dispose();
  });

  it("joins an archived home on the branch a retained joiner renamed it to", async () => {
    const { sessions, service, spawn } = await setup();
    await spawn();
    await spawn({ restrictWrites: true });
    const archived = sessions.get("api-1") as SessionRecord;
    sessions.delete("api-1");
    readArchivedSessionMock.mockImplementation((_dir: string, id: string) =>
      id === "api-1" ? archived : null,
    );
    sessions.set("api-2", {
      ...(sessions.get("api-2") as SessionRecord),
      branch: "feature/renamed",
    });

    const next = await spawn({ restrictWrites: true });
    expect(sessions.get(next.id)?.branch).toBe("feature/renamed");
    await expect(spawn({ restrictWrites: true, branch: archived.branch })).rejects.toThrow(
      "taskId: branch conflicts with task worktree (feature/renamed)",
    );
    service.dispose();
  });

  it("refuses with task_worktree_conflict when the home checkout vanishes before the bind", async () => {
    const { sessions, service, worktreeRows, spawn } = await setup();
    await spawn();
    const homePath = sessions.get("api-1")?.worktreePath ?? "";
    reserveNextSessionIdMock.mockImplementationOnce(async () => {
      rmSync(homePath, { recursive: true });
      return "api-2";
    });
    await expect(spawn({ restrictWrites: true })).rejects.toEqual(conflictError());
    expect(sessions.has("api-2")).toBe(false);
    expect(worktreeRows()).toHaveLength(1);
    service.dispose();
  });

  it.each(["complete", "kill"] as const)(
    "keeps the worktree when a session joins it while %s waits to remove it",
    async (action) => {
      const { sessions, service, setTaskStatus, spawn } = await setup();
      await spawn();
      const path = sessions.get("api-1")?.worktreePath ?? "";
      setTaskStatus("done");
      let guardRefused = false;
      removeWorktreeMock.mockImplementation(async (_repo: string, _path: string, guard) => {
        sessions.set("api-9", runningSession({ id: "api-9", worktreePath: path, worktree: true }));
        try {
          await guard?.();
        } catch (error) {
          guardRefused = true;
          throw error;
        }
      });
      tmuxSessionExistsMock.mockResolvedValue(false);
      if (action === "complete") await service.complete("api-1");
      else await service.kill("api-1");
      expect(guardRefused).toBe(true);
      expect(removeWorktreeMock).toHaveBeenCalledTimes(1);
      expect(sessions.get("api-1")?.status).toBe(action === "complete" ? "completed" : "killed");
      service.dispose();
    },
  );

  it.each(["complete", "kill"] as const)(
    "keeps the worktree when the task reopens while %s waits to remove it",
    async (action) => {
      const { service, setTaskStatus, spawn } = await setup();
      await spawn();
      setTaskStatus("done");
      let guardRefused = false;
      removeWorktreeMock.mockImplementation(async (_repo: string, _path: string, guard) => {
        setTaskStatus("in_progress");
        try {
          await guard?.();
        } catch (error) {
          guardRefused = true;
          throw error;
        }
      });
      tmuxSessionExistsMock.mockResolvedValue(false);
      if (action === "complete") await service.complete("api-1");
      else await service.kill("api-1");
      expect(guardRefused).toBe(true);
      service.dispose();
    },
  );

  it("refuses a join that binds while teardown is removing the checkout", async () => {
    const { sessions, service, setTaskStatus, spawn } = await setup();
    await spawn();
    setTaskStatus("done");
    const homePath = sessions.get("api-1")?.worktreePath ?? "";
    // One in-test queue stands in for the workspace Git lock removal and the join bind share.
    let tail: Promise<unknown> = Promise.resolve();
    const gitLock = <T>(run: () => Promise<T>): Promise<T> => {
      const next = tail.then(run);
      tail = next.catch(() => undefined);
      return next;
    };
    withWorkspaceGitLockMock.mockImplementation((_repo: string, run: () => Promise<unknown>) =>
      gitLock(run),
    );
    let gitRemoveStarted = (): void => {};
    const started = new Promise<void>((resolve) => (gitRemoveStarted = resolve));
    let finishGitRemove = (): void => {};
    const gate = new Promise<void>((resolve) => (finishGitRemove = resolve));
    removeWorktreeMock.mockImplementation((_repo: string, path: string, guard) =>
      gitLock(async () => {
        await guard?.();
        gitRemoveStarted();
        await gate;
        rmSync(path, { recursive: true });
      }),
    );
    tmuxSessionExistsMock.mockResolvedValue(false);
    const completing = service.complete("api-1");
    await started;

    let settled = false;
    const join = spawn({ restrictWrites: true })
      .catch((error: unknown) => error)
      .finally(() => {
        settled = true;
      });
    for (let i = 0; i < 200; i++) await Promise.resolve();
    expect(settled).toBe(false);
    expect(existsSync(homePath)).toBe(true);

    finishGitRemove();
    await completing;
    expect(await join).toEqual(conflictError());
    expect([...sessions.keys()]).toEqual(["api-1"]);
    service.dispose();
  });

  it("makes reopen wait for a removal in flight, then see the checkout gone", async () => {
    const { sessions, service, spawn } = await setup();
    await spawn();
    const homePath = sessions.get("api-1")?.worktreePath ?? "";
    tmuxSessionExistsMock.mockResolvedValue(false);
    await service.complete("api-1");
    expect(sessions.get("api-1")?.status).toBe("completed");
    expect(existsSync(homePath)).toBe(true);

    let tail: Promise<unknown> = Promise.resolve();
    const gitLock = <T>(run: () => Promise<T>): Promise<T> => {
      const next = tail.then(run);
      tail = next.catch(() => undefined);
      return next;
    };
    withWorkspaceGitLockMock.mockImplementation((_repo: string, run: () => Promise<unknown>) =>
      gitLock(run),
    );
    let removalStarted = (): void => {};
    const started = new Promise<void>((resolve) => (removalStarted = resolve));
    let finishRemoval = (): void => {};
    const gate = new Promise<void>((resolve) => (finishRemoval = resolve));
    const removal = gitLock(async () => {
      removalStarted();
      await gate;
      rmSync(homePath, { recursive: true });
    });
    await started;

    let settled = false;
    const reopening = service
      .reopen("api-1")
      .catch((error: unknown) => error)
      .finally(() => {
        settled = true;
      });
    for (let i = 0; i < 200; i++) await Promise.resolve();
    expect(settled).toBe(false);
    expect(sessions.get("api-1")?.status).toBe("completed");

    finishRemoval();
    await removal;
    expect(await reopening).toMatchObject({
      message: expect.stringContaining("cannot be reopened"),
    });
    expect(sessions.get("api-1")?.status).toBe("completed");
    service.dispose();
  });

  it("refuses a join that waited behind a branch rename of the shared checkout", async () => {
    const { sessions, service, spawn } = await setup();
    await spawn();
    const home = sessions.get("api-1") as SessionRecord;
    readGitWorkspaceRootMock.mockResolvedValue("/repo/checkout");
    const lockId = "\0checkout:/repo/checkout";
    const withLocks = Reflect.get(service, "withSessionLifecycleLocks") as (
      ids: string[],
      task: () => Promise<void>,
    ) => Promise<void>;
    let release = (): void => {};
    let renameHeld = (): void => {};
    const held = new Promise<void>((resolve) => {
      renameHeld = resolve;
    });
    const rename = withLocks.call(service, [lockId], async () => {
      renameHeld();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    await held;
    let settled = false;
    const joinResult = spawn({ restrictWrites: true })
      .catch((error: unknown) => error)
      .finally(() => {
        settled = true;
      });
    for (let i = 0; i < 200; i++) await Promise.resolve();
    expect(settled).toBe(false);
    sessions.set("api-1", { ...home, branch: "feature/renamed" });
    release();
    await rename;
    await expect(joinResult).resolves.toEqual(conflictError());
    expect([...sessions.keys()]).toEqual(["api-1"]);
    service.dispose();
  });

  it("removes the worktree on completion once the task is final", async () => {
    const { sessions, service, setTaskStatus, spawn } = await setup();
    await spawn();
    setTaskStatus("done");
    tmuxSessionExistsMock.mockResolvedValue(false);
    await service.complete("api-1");
    expect(removeWorktreeMock).toHaveBeenCalledTimes(1);
    expect(sessions.get("api-1")?.status).toBe("completed");
    service.dispose();
  });

  it("refuses a branch or worktree override that conflicts with the task worktree", async () => {
    const { sessions, service, spawn } = await setup();
    await spawn();
    await expect(spawn({ restrictWrites: true, branch: "other" })).rejects.toThrow(
      "taskId: branch conflicts with task worktree (api-1)",
    );
    await expect(spawn({ restrictWrites: true, overrides: { worktree: false } })).rejects.toThrow(
      "taskId: overrides.worktree conflicts with task worktree",
    );
    expect([...sessions.keys()]).toEqual(["api-1"]);
    service.dispose();
  });

  it("rebinds the home to a fresh worktree when the old checkout is gone", async () => {
    const { sessions, service, taskId, worktreeRows, spawn } = await setup();
    await spawn();
    sessions.set("api-1", { ...(sessions.get("api-1") as SessionRecord), status: "completed" });
    rmSync(sessions.get("api-1")?.worktreePath ?? "", { recursive: true });

    const next = await spawn();
    expect(createWorktreeMock).toHaveBeenCalledTimes(2);
    expect(next.id).toBe("api-2");
    expect(worktreeRows()).toEqual([`worktree:api-2=${taskId}`]);
    service.dispose();
  });

  it("refuses with task_worktree_conflict while the home is still being created", async () => {
    const { sessions, service, worktreeRows, spawn } = await setup();
    await spawn();
    const home = sessions.get("api-1") as SessionRecord;
    sessions.set("api-1", { ...home, status: "spawning", worktreePath: "" });
    await expect(spawn({ restrictWrites: true })).rejects.toEqual(conflictError());
    await expect(spawn()).rejects.toEqual(conflictError());
    expect(worktreeRows()).toHaveLength(1);
    sessions.set("api-1", { ...home, status: "errored", worktreePath: "" });
    await expect(spawn()).resolves.toMatchObject({ id: "api-2" });
    expect(worktreeRows()[0]).toContain("worktree:api-2=");
    service.dispose();
  });

  it("adopts the task's single desk worktree as home", async () => {
    const { sessions, service, binder, taskId, worktreeRows, spawn } = await setup();
    const desk = join(worktreeRoot, "desk");
    mkdirSync(desk);
    const anchor = runningSession({ id: "api-9", worktreePath: desk });
    sessions.set(anchor.id, anchor);
    binder.bindPlaceholder(anchor, { taskId });

    const reader = await spawn({ restrictWrites: true });
    expect(createWorktreeMock).not.toHaveBeenCalled();
    expect(sessions.get(reader.id)?.worktreePath).toBe(desk);
    expect(worktreeRows()).toEqual([`worktree:api-9=${taskId}`]);
    service.dispose();
  });

  it("refuses an unrestricted adoption onto a running desk writer", async () => {
    const { sessions, service, binder, taskId, worktreeRows, spawn } = await setup();
    const desk = join(worktreeRoot, "desk");
    mkdirSync(desk);
    const anchor = runningSession({ id: "api-9", worktreePath: desk });
    sessions.set(anchor.id, anchor);
    binder.bindPlaceholder(anchor, { taskId });

    await expect(spawn()).rejects.toEqual(busyError("api-9"));
    await expect(spawn({}, "background")).rejects.toEqual(busyError("api-9"));
    expect(worktreeRows()).toEqual([]);
    expect([...sessions.keys()]).toEqual(["api-9"]);

    const reader = await spawn({ restrictWrites: true });
    expect(sessions.get(reader.id)?.worktreePath).toBe(desk);
    expect(worktreeRows()).toEqual([`worktree:api-9=${taskId}`]);
    service.dispose();
  });

  it("creates a new home when the task has two desk worktrees", async () => {
    const { sessions, service, binder, taskId, worktreeRows, spawn } = await setup();
    for (const id of ["api-8", "api-9"]) {
      const path = join(worktreeRoot, id);
      mkdirSync(path);
      const anchor = runningSession({ id, worktreePath: path });
      sessions.set(id, anchor);
      binder.bindPlaceholder(anchor, { taskId });
    }
    const home = await spawn();
    expect(createWorktreeMock).toHaveBeenCalledTimes(1);
    expect(worktreeRows()).toEqual([`worktree:${home.id}=${taskId}`]);
    service.dispose();
  });

  it("leaves requests without a task unchanged and writes no worktree row", async () => {
    const { sessions, service, worktreeRows, spawn } = await setup();
    const { taskId: _taskId, ...plain } = { taskId: "", project: "api", prompt: "go" };
    void _taskId;
    await service.spawnFromRequest(plain, "foreground");
    await service.spawnFromRequest(plain, "foreground");
    expect(createWorktreeMock).toHaveBeenCalledTimes(2);
    expect(worktreeRows()).toEqual([]);
    expect(sessions.size).toBe(2);
    void spawn;
    service.dispose();
  });
});

describe("task worktree holds and writer checks", () => {
  it("keeps the worktree on kill while the task is open and when the status read fails", async () => {
    const { sessions, service, binder, spawn, setTaskStatus } = await setup();
    await spawn();
    tmuxSessionExistsMock.mockResolvedValue(false);
    await service.kill("api-1", { force: true });
    expect(removeWorktreeMock).not.toHaveBeenCalled();

    setTaskStatus("done");
    // The binder's own copy of the store module, which importActual loads separately.
    const binderStore = (binder as unknown as { store(): typeof taskStore }).store();
    const spy = vi.spyOn(binderStore.TaskStore, "readWorktreeHomeRows").mockImplementation(() => {
      throw new Error("status unreadable");
    });
    const second = await spawn();
    tmuxSessionExistsMock.mockResolvedValue(false);
    await service.complete(second.id);
    expect(removeWorktreeMock).not.toHaveBeenCalled();
    expect(
      logSpurEventMock.mock.calls.filter(
        ([, entry]) => entry.event === "session.task.hold_check_failed",
      ),
    ).not.toHaveLength(0);
    spy.mockRestore();
    expect(sessions.get(second.id)?.status).toBe("completed");
    service.dispose();
  });

  it("respawns a completed session on the home checkout without a new worktree", async () => {
    const { sessions, service, worktreeRows, taskId, spawn } = await setup();
    await spawn();
    const homePath = sessions.get("api-1")?.worktreePath;
    tmuxSessionExistsMock.mockResolvedValue(false);
    await service.complete("api-1");
    tmuxSessionExistsMock.mockResolvedValue(true);
    lookupTmuxSessionPanePidsMock.mockResolvedValue({ status: "ok", panePids: [] });

    const successor = await service.respawn("api-1");
    expect(createWorktreeMock).toHaveBeenCalledTimes(1);
    expect(sessions.get(successor.id)?.worktreePath).toBe(homePath);
    expect(worktreeRows()).toEqual([`worktree:api-1=${taskId}`]);
    service.dispose();
  });

  it("rejects unsupported Claude effort in the existing task checkout before respawn teardown", async () => {
    const { sessions, service, spawn } = await setup();
    try {
      const home = await spawn();
      tmuxSessionExistsMock.mockResolvedValue(false);
      await service.complete(home.id);
      tmuxSessionExistsMock.mockResolvedValue(true);
      const checkout = sessions.get(home.id)?.worktreePath;
      expect(checkout).toEqual(expect.any(String));
      killTmuxSessionMock.mockClear();
      reserveNextSessionIdMock.mockClear();
      resolveAgentReasoningEffortMock.mockRejectedValueOnce(new Error("unsupported reasoning"));

      await expect(
        service.respawn(home.id, { agent: "claude", reasoningEffort: "high" }),
      ).rejects.toThrow("unsupported reasoning");
      expect(resolveAgentReasoningEffortMock).toHaveBeenCalledWith(
        "claude",
        expect.any(String),
        "high",
        expect.objectContaining({ workspacePath: checkout }),
      );
      expect(killTmuxSessionMock).not.toHaveBeenCalled();
      expect(reserveNextSessionIdMock).not.toHaveBeenCalled();
    } finally {
      service.dispose();
    }
  });

  it("refuses restore while another session writes the home checkout, allows restricted", async () => {
    const { sessions, service, spawn } = await setup();
    await spawn();
    const home = sessions.get("api-1") as SessionRecord;
    sessions.set("api-1", { ...home, status: "stopped", stopReason: "manual_pause" });
    await spawn();
    await expect(service.restore("api-1")).rejects.toEqual(busyError("api-2"));
    sessions.set("api-1", {
      ...(sessions.get("api-1") as SessionRecord),
      restrictWrites: true,
    });
    // A restricted record passes the writer check; the fixture then fails on its own state.
    const error = await service.restore("api-1").then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).not.toEqual(busyError("api-2"));
    service.dispose();
  });

  it("refuses an unrestricted desk-reuse spawn onto a running home writer", async () => {
    const { service, spawn } = await setup();
    await spawn();
    await expect(
      service.spawn({ project: "api", prompt: "x", reuseWorkspaceSessionId: "api-1" }),
    ).rejects.toEqual(busyError("api-1"));
    await expect(
      service.spawn({
        project: "api",
        prompt: "x",
        reuseWorkspaceSessionId: "api-1",
        restrictWrites: true,
      }),
    ).resolves.toBeDefined();
    service.dispose();
  });

  it("lets two concurrent first spawns create one worktree and refuse the other", async () => {
    const { service, worktreeRows, spawn } = await setup();
    const results = await Promise.allSettled([spawn(), spawn({ restrictWrites: true })]);
    expect(createWorktreeMock).toHaveBeenCalledTimes(1);
    const failed = results.filter((result) => result.status === "rejected");
    expect(failed).toHaveLength(1);
    expect((failed[0] as PromiseRejectedResult).reason).toEqual(conflictError());
    expect(worktreeRows()).toHaveLength(1);
    service.dispose();
  });

  it("rebinds after a first spawn failed before and after the worktree exists", async () => {
    const { sessions, service, worktreeRows, spawn } = await setup();
    createWorktreeMock.mockRejectedValueOnce(new Error("no worktree"));
    await expect(spawn()).rejects.toThrow("no worktree");
    expect(sessions.get("api-1")?.status).toBe("errored");
    const next = await spawn();
    expect(next.id).toBe("api-2");
    expect(worktreeRows()[0]).toContain("worktree:api-2=");
    service.dispose();
  });
});

describe("writer refusal on relaunch and handoff", () => {
  it.each([
    { mode: "queued", queue: true, attachment: false },
    { mode: "immediate", queue: false, attachment: false },
    { mode: "immediate with attachment", queue: false, attachment: true },
  ])(
    "refuses a $mode send that would relaunch a stopped home while another session writes",
    async ({ queue, attachment }) => {
      const { sessions, service, spawn } = await setup();
      await spawn();
      const home = sessions.get("api-1") as SessionRecord;
      sessions.set("api-1", { ...home, status: "stopped", stopReason: "manual_pause" });
      await spawn();
      tmuxSessionExistsMock.mockResolvedValue(false);
      const error = await service
        .send("api-1", {
          message: "resume",
          queue,
          ...(attachment ? { attachments: [{ name: "note.txt", data: "bm90ZQ==" }] } : {}),
        })
        .catch((error: unknown) => error);
      expect(error).toEqual(busyError("api-2"));
      expect(sendErrorOutcome(error)).toEqual(attachment ? { kind: "unknown" } : undefined);
      expect(setSessionArtifactUserAddedMock).toHaveBeenCalledTimes(attachment ? 1 : 0);
      expect(sessions.get("api-1")?.queuedMessages).toEqual(home.queuedMessages);
      expect(sessions.get("api-1")?.status).toBe("stopped");
      service.dispose();
    },
  );

  async function seedUnconfirmedWriter() {
    const fixture = await setup();
    await fixture.spawn();
    const home = fixture.sessions.get("api-1");
    if (!home) throw new Error("Expected task home");
    fixture.sessions.set(home.id, { ...home, status: "stopped", stopReason: "manual_pause" });
    const holder = {
      ...home,
      id: "api-9",
      tmuxSession: "api-9",
      status: "errored",
      handoffSourceId: home.id,
      handoffLaunchUnconfirmed: true,
    } satisfies SessionRecord;
    fixture.sessions.set(holder.id, holder);
    return { ...fixture, home, holder };
  }

  function proveExit() {
    tmuxSessionExistsMock.mockResolvedValue(false);
    lookupTmuxPanePidMock.mockResolvedValue({ status: "ok", panePid: null });
    findForeignAgentProcessesForSessionMock.mockResolvedValue({ status: "ok", pids: [] });
  }

  function endSuccessor(
    service: Awaited<ReturnType<typeof setup>>["service"],
    id: string,
    action: "kill" | "complete",
  ) {
    return action === "kill"
      ? service.kill(id, { force: true, prAction: "leave_open" })
      : service.complete(
          id,
          { prAction: "leave_open", skipRuntimeTeardown: true },
          { todoActor: { kind: "human", origin: "cli" } },
        );
  }

  it.each(["kill", "complete"] as const)(
    "keeps the handoff ownership holds until %s proves successor exit",
    async (action) => {
      const { sessions, service, spawn, home, holder } = await seedUnconfirmedWriter();
      proveExit();
      createTmuxSessionMock.mockClear();
      const refused = async () => {
        await expect(endSuccessor(service, holder.id, action)).rejects.toMatchObject({
          statusCode: 409,
          message: expect.stringContaining(`Inspect successor ${holder.id}`),
        });
        expect(sessions.get(holder.id)).toEqual(holder);
        expect(removeWorktreeMock).not.toHaveBeenCalled();
        await expect(spawn()).rejects.toEqual(busyError(holder.id));
        await expect(service.restore(home.id)).rejects.toThrow(`Inspect successor ${holder.id}`);
        expect(createTmuxSessionMock).not.toHaveBeenCalled();
      };
      try {
        terminateAgentProcessesMock.mockResolvedValueOnce({ status: "survivors", pids: [42] });
        await refused();
        terminateDetachedSessionProcessesMock.mockResolvedValueOnce({
          status: "survivors",
          matched: 1,
          pids: [42],
        });
        await refused();
        terminateDetachedSessionProcessesMock.mockResolvedValueOnce({ status: "unavailable" });
        await refused();
        readTmuxServerPidMock.mockResolvedValueOnce({ status: "unavailable" });
        await refused();
        findForeignAgentProcessesForSessionMock.mockResolvedValueOnce({ status: "unavailable" });
        await refused();
        expect(findForeignAgentProcessesForSessionMock).toHaveBeenCalledWith(
          expect.objectContaining({ sessionId: holder.id, requireOwnershipProof: true }),
        );

        killTmuxSessionMock.mockClear();
        terminateDetachedSessionProcessesMock.mockClear();
        const terminal = action === "kill" ? "killed" : "completed";
        await expect(endSuccessor(service, holder.id, action)).resolves.toMatchObject({
          status: terminal,
        });
        expect(sessions.get(holder.id)).toMatchObject({ status: terminal });
        expect(sessions.get(holder.id)).not.toHaveProperty("handoffLaunchUnconfirmed");
        expect(killTmuxSessionMock).toHaveBeenCalledOnce();
        expect(terminateDetachedSessionProcessesMock).toHaveBeenCalledOnce();
        tmuxSessionExistsMock.mockResolvedValue(true);
        const writer = await spawn();
        expect(sessions.get(writer.id)?.worktreePath).toBe(home.worktreePath);
      } finally {
        service.dispose();
      }
    },
  );

  it.each(["kill", "complete"] as const)(
    "guards spawning handoff successors with persisted launch evidence during %s",
    async (action) => {
      const { sessions, service, spawn, home, holder } = await seedUnconfirmedWriter();
      const { handoffLaunchUnconfirmed: _marker, ...launched } = holder;
      const spawning = { ...launched, status: "spawning", agentLaunchId: "launch-9" } as const;
      const intent: DurableSpawnIntent = {
        version: 1,
        phase: "launching",
        request: { project: "api", prompt: "go" },
        defaultBranch: "main",
        preflightBatchId: "preflight-9",
        startupAttachments: [],
        launchSelection: {},
        submission: { state: "pending" },
      };
      const internals = sessionServiceInternals(service) as ReturnType<
        typeof sessionServiceInternals
      > & {
        spawnsInFlight: Set<string>;
      };
      proveExit();
      killTmuxSessionMock.mockClear();
      terminateDetachedSessionProcessesMock.mockClear();
      try {
        sessions.set(holder.id, spawning);
        for (const owner of [internals.spawnsInFlight, internals.launchesInFlight]) {
          owner.add(holder.id);
          await expect(endSuccessor(service, holder.id, action)).rejects.toThrow(
            `Inspect successor ${holder.id}`,
          );
          expect(sessions.get(holder.id)).toEqual(spawning);
          owner.delete(holder.id);
        }
        const durable = { ...spawning, spawnIntent: intent };
        sessions.set(holder.id, durable);
        await expect(endSuccessor(service, holder.id, action)).rejects.toThrow(
          `Inspect successor ${holder.id}`,
        );
        expect(sessions.get(holder.id)).toEqual(durable);
        expect(killTmuxSessionMock).not.toHaveBeenCalled();
        expect(terminateDetachedSessionProcessesMock).not.toHaveBeenCalled();
        expect(findForeignAgentProcessesForSessionMock).not.toHaveBeenCalled();

        sessions.set(holder.id, spawning);
        lookupTmuxPanePidMock.mockResolvedValueOnce({ status: "unavailable" });
        await expect(endSuccessor(service, holder.id, action)).rejects.toThrow(
          `Inspect successor ${holder.id}`,
        );
        expect(sessions.get(holder.id)).toEqual(spawning);
        await expect(spawn()).rejects.toEqual(busyError(holder.id));
        await expect(service.restore(home.id)).rejects.toThrow(`Inspect successor ${holder.id}`);
        await expect(endSuccessor(service, holder.id, action)).resolves.toMatchObject({
          status: action === "kill" ? "killed" : "completed",
        });
      } finally {
        service.dispose();
      }
    },
  );

  it("inspects interrupted handoff restore while a different task writer is active", async () => {
    const { sessions, service, spawn, home, holder } = await seedUnconfirmedWriter();
    const { handoffLaunchUnconfirmed: _marker, agentLaunchId: _id, ...prelaunch } = holder;
    const interrupted = { ...prelaunch, status: "spawning", launchCommand: "" } as const;
    sessions.delete(holder.id);
    const { id: writerId } = await spawn();
    const writer = sessions.get(writerId);
    sessions.set(holder.id, interrupted);
    const launches = sessionServiceInternals(service).launchesInFlight;
    createTmuxSessionMock.mockClear();
    killTmuxSessionMock.mockClear();
    try {
      getTmuxSessionPresenceMock.mockImplementationOnce(async () => {
        expect(launches.has(holder.id)).toBe(false);
        return { present: true, unresponsive: false };
      });
      await expect(service.restore(holder.id)).rejects.toMatchObject({
        statusCode: 409,
        message: expect.stringContaining("Inspect its runtime"),
      });
      expect(sessions.get(holder.id)).toEqual(interrupted);

      const changed = { ...interrupted, launchCommand: "claude", agentLaunchId: "new-launch" };
      getTmuxSessionPresenceMock.mockImplementationOnce(async () => {
        sessions.set(holder.id, changed);
        return { present: false, unresponsive: false };
      });
      proveExit();
      await expect(service.restore(holder.id)).rejects.toThrow(
        "changed before restore reconciliation",
      );
      expect(sessions.get(holder.id)).toEqual(changed);
      sessions.set(holder.id, interrupted);

      await expect(service.restore(holder.id)).rejects.toMatchObject({
        statusCode: 409,
        payload: {
          code: "session_not_restorable",
          reason: expect.stringContaining(`predecessor ${home.id}`),
        },
      });
      expect(sessions.get(holder.id)?.status).toBe("errored");
      expect(
        logSpurEventMock.mock.calls.filter(([, entry]) => entry.event === "session.spawn.failed"),
      ).toHaveLength(1);
      expect(sessions.get(writerId)).toEqual(writer);
      await expect(service.restore(home.id)).rejects.toEqual(busyError(writerId));
      expect(killTmuxSessionMock).not.toHaveBeenCalled();
      expect(createTmuxSessionMock).not.toHaveBeenCalled();
    } finally {
      service.dispose();
    }
  });

  it("refuses to pause a spawning handoff successor with an active launch", async () => {
    const { sessions, service, spawn, home, holder } = await seedUnconfirmedWriter();
    const { handoffLaunchUnconfirmed: _marker, ...launched } = holder;
    const spawning = { ...launched, status: "spawning", agentLaunchId: "launch-9" } as const;
    sessions.set(holder.id, spawning);
    sessionServiceInternals(service).launchesInFlight.add(holder.id);
    killTmuxSessionMock.mockClear();
    try {
      await expect(service.pause(holder.id)).rejects.toMatchObject({
        statusCode: 409,
        message: expect.stringContaining(`Inspect successor ${holder.id}`),
      });
      expect(sessions.get(holder.id)).toEqual(spawning);
      expect(killTmuxSessionMock).not.toHaveBeenCalled();
      await expect(spawn()).rejects.toEqual(busyError(holder.id));
      await expect(service.restore(home.id)).rejects.toThrow(`Inspect successor ${holder.id}`);
    } finally {
      service.dispose();
    }
  });

  it("retains a spawning handoff writer when reconciliation cannot prove detached exit", async () => {
    const { sessions, service, spawn, home, holder } = await seedUnconfirmedWriter();
    const { handoffLaunchUnconfirmed: _marker, ...launched } = holder;
    const spawning = { ...launched, status: "spawning", agentLaunchId: "launch-9" } as const;
    sessions.set(holder.id, spawning);
    proveExit();
    const reconcile = async () => {
      const result = service.reconcileStoppedSessions();
      await vi.advanceTimersByTimeAsync(250);
      return result;
    };
    try {
      findForeignAgentProcessesForSessionMock.mockResolvedValueOnce({ status: "unavailable" });
      expect((await reconcile()).driftedSessions).toEqual([]);
      expect(sessions.get(holder.id)).toEqual(spawning);
      await expect(spawn()).rejects.toEqual(busyError(holder.id));
      await expect(service.restore(home.id)).rejects.toThrow(`Inspect successor ${holder.id}`);

      const changed = { ...spawning, agentLaunchId: "replacement-9" };
      findForeignAgentProcessesForSessionMock.mockImplementationOnce(async () => {
        sessions.set(holder.id, changed);
        return { status: "ok", pids: [] };
      });
      expect((await reconcile()).driftedSessions).toEqual([]);
      expect(sessions.get(holder.id)).toEqual(changed);

      expect((await reconcile()).driftedSessions).toContainEqual({
        id: holder.id,
        project: holder.project,
      });
      expect(sessions.get(holder.id)).toMatchObject({
        status: "stopped",
        stopReason: "runtime_lost",
      });
    } finally {
      service.dispose();
    }
  });

  it("keeps an unresolved handoff successor as task-home writer after restart", async () => {
    const { sessions, service, binder, taskId, home, holder } = await seedUnconfirmedWriter();
    service.dispose();
    const { SessionService } = await loadSessionServiceModule();
    const restarted = new SessionService("/tmp/spur.yaml", "2026-03-18T10:01:00.000Z", {
      deferBackgroundLoops: true,
    });
    Object.assign(restarted, { taskBinder: binder });
    const request = { project: "api", prompt: "go", taskId };
    sessions.set("api-7", {
      ...home,
      id: "api-7",
      workspaceId: "api-7",
      tmuxSession: "api-7",
      status: "errored",
    });
    const existingIds = [...sessions.keys()];
    createTmuxSessionMock.mockClear();
    try {
      for (const delivery of ["foreground", "background"] as const) {
        await expect(restarted.spawnFromRequest(request, delivery)).rejects.toEqual(
          busyError(holder.id),
        );
        expect([...sessions.keys()]).toEqual(existingIds);
        expect(createTmuxSessionMock).not.toHaveBeenCalled();
      }

      const reader = await restarted.spawnFromRequest(
        { ...request, restrictWrites: true },
        "foreground",
      );
      expect(sessions.get(reader.id)).toMatchObject({
        restrictWrites: true,
        worktreePath: home.worktreePath,
      });
      proveExit();
      await restarted.kill(holder.id, { force: true });
      expect(sessions.get(holder.id)?.status).toBe("killed");
      tmuxSessionExistsMock.mockResolvedValue(true);
      const writer = await restarted.spawnFromRequest(request, "foreground");
      expect(sessions.get(writer.id)?.worktreePath).toBe(home.worktreePath);
      expect(createWorktreeMock).toHaveBeenCalledTimes(1);
    } finally {
      restarted.dispose();
    }
  });

  it("blocks a different task-home writer from restoring while handoff launch is unconfirmed", async () => {
    const { sessions, service, home, holder } = await seedUnconfirmedWriter();
    const peer = {
      ...home,
      id: "api-8",
      workspaceId: "api-8",
      tmuxSession: "api-8",
      status: "stopped",
      stopReason: "manual_pause",
    } satisfies SessionRecord;
    sessions.set(peer.id, peer);
    const existingIds = [...sessions.keys()];
    createTmuxSessionMock.mockClear();
    sendMessageToTmuxMock.mockClear();
    tmuxSessionExistsMock.mockResolvedValue(false);
    try {
      await expect(service.restore(peer.id)).rejects.toEqual(busyError(holder.id));
      await expect(service.send(peer.id, { message: "resume" })).rejects.toEqual(
        busyError(holder.id),
      );
      expect([...sessions.keys()]).toEqual(existingIds);
      expect(sessions.get(peer.id)).toEqual(peer);
      expect(sessions.get(holder.id)).toEqual(holder);
      expect(createTmuxSessionMock).not.toHaveBeenCalled();
      expect(sendMessageToTmuxMock).not.toHaveBeenCalled();
    } finally {
      service.dispose();
    }
  });

  it.each(["predecessor", "unlaunched successor"] as const)(
    "gives an actionable send refusal for the %s before accepting input",
    async (target) => {
      const { sessions, service, home, holder } = await seedUnconfirmedWriter();
      const { agentLaunchId: _launch, handoffLaunchUnconfirmed: _marker, ...unlaunched } = holder;
      const source = sessions.get(home.id);
      const successor: SessionRecord =
        target === "predecessor"
          ? holder
          : { ...unlaunched, status: "stopped", stopReason: "manual_pause", launchCommand: "" };
      sessions.set(holder.id, successor);
      proveExit();
      createTmuxSessionMock.mockClear();
      sendMessageToTmuxMock.mockClear();
      const sessionId = target === "predecessor" ? home.id : holder.id;
      const guidance =
        target === "predecessor"
          ? `Inspect successor ${holder.id}`
          : `Restore or retry handoff from predecessor ${home.id}`;
      try {
        for (const queue of [true, false]) {
          const error = await service
            .send(sessionId, { message: "resume", queue })
            .catch((error: unknown) => error);
          expect(error).toMatchObject({
            statusCode: 409,
            message: expect.stringContaining(guidance),
          });
          if (target === "unlaunched successor") {
            expect(error).toMatchObject({
              payload: {
                code: "session_not_restorable",
                sessionId,
                availableActions: ["force_kill"],
              },
            });
          }
          expect(sendErrorOutcome(error)).toBeUndefined();
          expect(sessions.get(home.id)).toEqual(source);
          expect(sessions.get(holder.id)).toEqual(successor);
          expect(createTmuxSessionMock).not.toHaveBeenCalled();
          expect(sendMessageToTmuxMock).not.toHaveBeenCalled();
        }
      } finally {
        service.dispose();
      }
    },
  );

  it("lets a handoff replace the writer it succeeds", async () => {
    const { sessions, service, spawn } = await setup();
    await spawn();
    const homePath = sessions.get("api-1")?.worktreePath;
    sessions.set("api-1", {
      ...(sessions.get("api-1") as SessionRecord),
      status: "completed",
    });
    await spawn();
    expect(sessions.get("api-2")?.status).toBe("running");
    const result = await service.handoff(
      "api-2",
      { agent: "claude" },
      { todoActor: { kind: "human", origin: "cli" } },
    );
    expect(sessions.get(result.id)?.worktreePath).toBe(homePath);
    service.dispose();
  });
});

describe("home spawn in flight", () => {
  it("refuses every other spawn while the worktree is being created, then removes it on failure", async () => {
    const { sessions, service, worktreeRows, spawn } = await setup();
    let release: (path: string) => void = () => {};
    createWorktreeMock.mockImplementationOnce(
      () => new Promise<string>((resolve) => (release = resolve)),
    );
    createTmuxSessionMock.mockRejectedValueOnce(new Error("tmux boom"));
    // No surviving pane: a failed launch is cleaned up instead of retained as an error.
    tmuxSessionExistsMock.mockResolvedValue(false);
    const first = spawn();
    const settled = first.then(
      () => null,
      (caught: unknown) => caught,
    );
    await vi.waitFor(() => expect(createWorktreeMock).toHaveBeenCalledTimes(1));

    await expect(spawn()).rejects.toEqual(conflictError());
    await expect(spawn({ restrictWrites: true })).rejects.toEqual(conflictError());
    await expect(spawn({}, "background")).rejects.toEqual(conflictError());
    expect(createWorktreeMock).toHaveBeenCalledTimes(1);

    const path = join(worktreeRoot, "api-1");
    mkdirSync(path);
    release(path);
    expect(await settled).toMatchObject({ message: expect.stringContaining("tmux boom") });
    expect(removeWorktreeMock).toHaveBeenCalledTimes(1);
    expect(sessions.get("api-1")?.status).toBe("errored");
    expect(worktreeRows().length).toBeLessThanOrEqual(1);
    service.dispose();
  });

  it("retries a background home spawn on the checkout a joiner kept", async () => {
    const { sessions, service, spawn } = await setup();
    tmuxSessionExistsMock.mockResolvedValue(false);
    lookupTmuxPanePidMock.mockResolvedValue({ status: "ok", panePid: null });
    captureAgentProcessesForLaunchMock.mockResolvedValue({
      status: "ok",
      processes: [],
      complete: true,
    });
    const homePath = join(worktreeRoot, "api-1");
    createTmuxSessionMock
      .mockImplementationOnce(async () => {
        sessions.set(
          "api-9",
          runningSession({
            id: "api-9",
            worktreePath: homePath,
            worktree: true,
            restrictWrites: true,
          }),
        );
        throw new Error("tmux boom");
      })
      .mockImplementationOnce(async () => {
        tmuxSessionExistsMock.mockResolvedValue(true);
      });
    await spawn({}, "background");
    await vi.waitFor(() => expect(createTmuxSessionMock).toHaveBeenCalledTimes(2), {
      timeout: 15_000,
    });
    expect(createWorktreeMock).toHaveBeenCalledTimes(1);
    expect(sessions.get("api-1")?.worktreePath).toBe(homePath);
    service.dispose();
  });

  it("refuses a join between the checkout appearing and the background home spawn finishing it", async () => {
    const { sessions, service, spawn } = await setup();
    let finish: () => void = () => {};
    const gate = new Promise<void>((resolve) => (finish = resolve));
    createWorktreeMock.mockImplementationOnce(async ({ sessionId }: { sessionId: string }) => {
      const path = join(worktreeRoot, sessionId);
      mkdirSync(path);
      // `git worktree add` done; symlink setup still pending.
      await gate;
      return path;
    });
    tmuxSessionExistsMock.mockResolvedValue(true);
    await spawn({}, "background");
    await vi.waitFor(() => expect(createWorktreeMock).toHaveBeenCalledTimes(1));
    expect(existsSync(join(worktreeRoot, "api-1"))).toBe(true);

    await expect(spawn({ restrictWrites: true })).rejects.toEqual(conflictError());
    await expect(spawn({ restrictWrites: true }, "background")).rejects.toEqual(conflictError());
    expect([...sessions.keys()]).toEqual(["api-1"]);
    finish();
    service.dispose();
  });

  it("refuses a join while the home spawn can still fail, then removes the checkout with no joiner", async () => {
    const { sessions, service, spawn } = await setup();
    let fail: (error: Error) => void = () => {};
    createTmuxSessionMock.mockImplementationOnce(
      () => new Promise<void>((_resolve, reject) => (fail = reject)),
    );
    tmuxSessionExistsMock.mockResolvedValue(false);
    const first = spawn();
    const settled = first.then(
      () => null,
      (caught: unknown) => caught,
    );
    await vi.waitFor(() => expect(createTmuxSessionMock).toHaveBeenCalledTimes(1));
    // The launch record carries the checkout path once the prompt rides the launch command.
    const homePath = join(worktreeRoot, "api-1");
    sessions.set("api-1", {
      ...(sessions.get("api-1") as SessionRecord),
      worktreePath: homePath,
      status: "spawning",
    });
    await expect(spawn({ restrictWrites: true })).rejects.toEqual(conflictError());

    fail(new Error("tmux boom"));
    expect(await settled).toBeInstanceOf(Error);
    expect(removeWorktreeMock).toHaveBeenCalledTimes(1);
    service.dispose();
  });
});

describe("symlinked worktreeDir", () => {
  async function symlinked() {
    const ctx = await setup();
    const realDir = join(worktreeRoot, "real");
    mkdirSync(realDir);
    symlinkSync(realDir, join(worktreeRoot, "link"));
    createWorktreeMock.mockImplementation(async ({ sessionId }: { sessionId: string }) => {
      mkdirSync(join(realDir, sessionId));
      return join(worktreeRoot, "link", sessionId);
    });
    return { ...ctx, realPath: (id: string) => join(realpathSync(realDir), id) };
  }

  it("finds a writer recorded under the real path of the home checkout", async () => {
    const { sessions, service, spawn, realPath } = await symlinked();
    await spawn();
    const home = sessions.get("api-1") as SessionRecord;
    expect(home.worktreePath).toBe(join(worktreeRoot, "link", "api-1"));
    sessions.set("api-1", { ...home, status: "completed" });
    sessions.set(
      "api-9",
      runningSession({ id: "api-9", worktreePath: realPath("api-1"), worktree: true }),
    );
    await expect(spawn()).rejects.toEqual(busyError("api-9"));
    service.dispose();
  });

  it("takes the renamed branch from a joiner recorded under the real path", async () => {
    const { sessions, service, spawn, realPath } = await symlinked();
    await spawn();
    const archived = sessions.get("api-1") as SessionRecord;
    sessions.delete("api-1");
    readArchivedSessionMock.mockImplementation((_dir: string, id: string) =>
      id === "api-1" ? archived : null,
    );
    sessions.set(
      "api-9",
      runningSession({
        id: "api-9",
        worktreePath: realPath("api-1"),
        worktree: true,
        restrictWrites: true,
        branch: "feature/renamed",
      }),
    );
    const next = await spawn({ restrictWrites: true });
    expect(sessions.get(next.id)?.branch).toBe("feature/renamed");
    service.dispose();
  });

  it("keeps the home checkout on completion while the task is open", async () => {
    const { sessions, service, spawn } = await symlinked();
    await spawn();
    tmuxSessionExistsMock.mockResolvedValue(false);
    await service.complete("api-1");
    expect(sessions.get("api-1")?.status).toBe("completed");
    expect(removeWorktreeMock).not.toHaveBeenCalled();
    service.dispose();
  });
});

describe("legacy sessions with a corrupt task store", () => {
  async function corrupt() {
    const ctx = await setup();
    const path = join(worktreeRoot, "legacy");
    mkdirSync(path);
    ctx.sessions.set(
      "api-1",
      runningSession({
        id: "api-1",
        worktreePath: path,
        worktree: true,
        agentSessionId: "agent-uuid",
        status: "stopped",
        stopReason: "manual_pause",
      }),
    );
    rmSync(join(TEST_DATA_DIR, "tasks.sqlite"));
    writeFileSync(join(TEST_DATA_DIR, "tasks.sqlite"), "not a database".repeat(400));
    const holdCheckFailures = () =>
      logSpurEventMock.mock.calls.filter(
        ([, entry]) => entry.event === "session.task.hold_check_failed",
      ).length;
    return { ...ctx, holdCheckFailures };
  }

  it("reads, relaunches on send and restores as before", async () => {
    const { sessions, service, holdCheckFailures } = await corrupt();
    await expect(service.get("api-1")).resolves.toMatchObject({ id: "api-1" });

    tmuxSessionExistsMock.mockResolvedValueOnce(false).mockResolvedValueOnce(false);
    tmuxSessionExistsMock.mockResolvedValue(true);
    await expect(service.send("api-1", { message: "resume" })).resolves.toMatchObject({
      status: "running",
    });

    sessions.set("api-1", {
      ...(sessions.get("api-1") as SessionRecord),
      status: "stopped",
      stopReason: "manual_pause",
    });
    tmuxSessionExistsMock.mockResolvedValueOnce(false).mockResolvedValueOnce(false);
    tmuxSessionExistsMock.mockResolvedValue(true);
    await expect(service.restore("api-1")).resolves.toMatchObject({ status: "running" });
    expect(holdCheckFailures()).toBe(1);
    service.dispose();
  });
});

describe("legacy paths with a corrupt task store", () => {
  it("keeps the worktree on completion and logs once", async () => {
    const { sessions, service } = await setup();
    const path = join(worktreeRoot, "legacy");
    mkdirSync(path);
    sessions.set("api-1", runningSession({ id: "api-1", worktreePath: path }));
    rmSync(join(TEST_DATA_DIR, "tasks.sqlite"));
    writeFileSync(join(TEST_DATA_DIR, "tasks.sqlite"), "not a database".repeat(400));
    tmuxSessionExistsMock.mockResolvedValue(false);
    await service.complete("api-1");
    expect(removeWorktreeMock).not.toHaveBeenCalled();
    expect(
      logSpurEventMock.mock.calls.filter(
        ([, entry]) => entry.event === "session.task.hold_check_failed",
      ),
    ).toHaveLength(1);
    service.dispose();
  });
});
