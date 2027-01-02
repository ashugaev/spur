import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as agentProcesses from "../../src/agent-processes.js";
import * as codexAgent from "../../src/agents/codex.js";
import { AuthAccounts } from "../../src/auth-accounts.js";
import { AuthLease } from "../../src/auth-lease.js";
import {
  AuthProxy,
  PrivateAuthorizationNotSubmittedError,
  type AuthRegistration,
} from "../../src/auth-proxy.js";
import * as hostMemory from "../../src/host-memory.js";
import {
  archiveSessions,
  listSessions,
  observeSessionWrites,
  publishTaskDispatchSession,
  readArchivedSession,
  readSession,
  sessionFilePath,
  writeSession,
} from "../../src/metadata.js";
import * as preflight from "../../src/preflight.js";
import * as runtimeTmux from "../../src/runtime-tmux.js";
import { IdempotencyKeyConflictError, SessionService } from "../../src/session-service.js";
import { parseSessionSummaryQuery } from "../../src/session-summary.js";
import {
  claimUnusedTaskLaunch,
  TaskAuthority,
  taskGrantDirectory,
  taskTokenVerifier,
} from "../../src/task-authority.js";
import { boundQueueReferences, TaskDispatcher } from "../../src/task-dispatcher.js";
import {
  ackTaskDispatchPublication,
  insertTaskDispatchPublication,
  ownedPrelaunchOccurrence,
  queueAttempt,
  taskDispatchPublication,
  updateTaskDispatchAuthorization,
  type TaskDispatchPublication,
} from "../../src/task-queue-store.js";
import * as taskStore from "../../src/task-store.js";
import { runTaskTransaction, TaskError } from "../../src/tasks.js";
import type * as MetadataModule from "../../src/metadata.js";
import type { SessionRecord, SpawnSessionRequest } from "../../src/types.js";
import { withWorkspaceGitLock } from "../../src/workspace.js";

// ESM spies cannot replace these exports. The mocks pass through unless a test overrides them.
vi.mock("../../src/metadata.js", async (importOriginal) => {
  const actual = await importOriginal<typeof MetadataModule>();
  return {
    ...actual,
    listSessions: vi.fn(actual.listSessions),
    writeSession: vi.fn(actual.writeSession),
  };
});

const directories: string[] = [];
const services: SessionService[] = [];
afterEach(() => {
  for (const service of services.splice(0)) service.dispose();
  vi.restoreAllMocks();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

let clock = Date.parse("2026-01-01T00:00:00.000Z");

type RecoveryInternals = {
  durableSpawnIds: Map<string, object>;
  protectDurableSpawns(records?: readonly SessionRecord[]): void;
  recoverDurableSpawns(): Promise<void>;
  recoverDurableRuntime(record: SessionRecord): Promise<void>;
  publishTaskDispatch(publication: TaskDispatchPublication): Promise<void>;
  publishTaskDispatchOnce(publication: TaskDispatchPublication, dataDir: string): Promise<void>;
  assertTaskDispatchRuntimeOwner(record: SessionRecord): void;
  observeDurableRuntime(
    record: SessionRecord,
  ): Promise<{ state: "absent" | "unknown"; reason?: string }>;
  prepareOriginalTaskLaunch(
    record: SessionRecord,
  ): { access?: { onLaunchFailure(): void }; issue(): void } | undefined;
  cleanupSessionServices(record: SessionRecord): Promise<void>;
  lookupPanePidQuietly(name: string): Promise<runtimeTmux.TmuxPanePidLookup>;
  lookupSessionPanePidsQuietly(name: string): Promise<runtimeTmux.TmuxSessionPanesLookup>;
  restoreWithPaneLock(sessionId: string): Promise<unknown>;
  withWorkspaceLifecycleLocks<T>(sessionId: string, run: () => Promise<T>): Promise<T>;
  ensureSessionReadyForSend(record: SessionRecord): Promise<unknown>;
  readRuntimeSnapshot(record: SessionRecord): Promise<{
    runtimeAlive: boolean;
    processAlive: boolean;
    probeUnresponsive: boolean;
  }>;
  killAgentPaneAndConfirmExit(record: SessionRecord): Promise<void>;
  assertNoHeldCloseoutTake(sessionId: string): void;
  prepareRecoveredSpawn(record: SessionRecord): Promise<unknown>;
  startBackgroundSpawn(prepared: unknown): Promise<unknown>;
  startMcpSidecars(record: SessionRecord): Promise<unknown>;
  authLeaseFor(url: string): AuthLease;
  prepareSessionTools(sessionId: string): string;
  prepareSessionAuthorization(sessionId: string): Promise<AuthRegistration | undefined>;
  resumePublishedJoinedAuthorization(prepared: {
    sessionId: string;
    placeholder: SessionRecord;
    request: SpawnSessionRequest;
  }): Promise<AuthRegistration | undefined>;
  writeSpawnRecord(record: SessionRecord): SessionRecord;
  holdBudgetLimitedLaunch(record: SessionRecord): SessionRecord | undefined;
  tokenBudgetActivationError(record: SessionRecord): Error | undefined;
};

function fixture(projects: string[] = ["test"]) {
  vi.spyOn(hostMemory, "readHostMemory").mockReturnValue({
    totalBytes: 64_000_000_000,
    availableBytes: 32_000_000_000,
    swapTotalBytes: 8_000_000_000,
    swapFreeBytes: 8_000_000_000,
  });
  vi.spyOn(hostMemory, "readCgroupMemorySnapshot").mockReturnValue(null);
  vi.spyOn(hostMemory, "readCgroupPressure").mockReturnValue(null);
  const dir = mkdtempSync(join(tmpdir(), "spur-task-binding-"));
  directories.push(dir);
  const dataDir = join(dir, "data");
  const configPath = join(dir, "spur.yaml");
  writeFileSync(
    configPath,
    JSON.stringify({
      dataDir,
      worktreeDir: join(dir, "worktrees"),
      projects: Object.fromEntries(projects.map((id) => [id, { path: dir }])),
    }),
  );
  const fresh = (options: { deferBackgroundLoops: boolean } = { deferBackgroundLoops: true }) => {
    const service = new SessionService(configPath, undefined, options);
    services.push(service);
    return service;
  };
  const legacy = (
    id: string,
    overrides: Partial<SessionRecord> = {},
    project = "test",
  ): SessionRecord => {
    clock += 1000;
    const at = new Date(clock).toISOString();
    return {
      id,
      project,
      agent: "claude",
      prompt: `prompt of ${id}`,
      branch: "main",
      worktree: false,
      worktreePath: dir,
      tmuxSession: id,
      launchCommand: "claude",
      status: "completed",
      createdAt: at,
      updatedAt: at,
      ...overrides,
    };
  };
  const raw = (project: string, id: string) =>
    JSON.parse(readFileSync(sessionFilePath(dataDir, project, id), "utf8")) as SessionRecord;
  const tasks = (project = "test") =>
    taskStore.TaskStore.exists(dataDir)
      ? runTaskTransaction(taskStore, dataDir, (tx) => tx.list(project, { limit: 1000 }))
      : [];
  const seedTasks = (count: number, project = "test") => {
    mkdirSync(dataDir, { recursive: true });
    return runTaskTransaction(taskStore, dataDir, (tx) => {
      for (let n = 0; n < count; n += 1) {
        tx.create(
          project,
          {
            title: `seed ${n}`,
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
        );
      }
    });
  };
  const holdLock = () => {
    if (!taskStore.TaskStore.exists(dataDir)) new taskStore.TaskStore(dataDir).close();
    const lock = new DatabaseSync(join(dataDir, "tasks.sqlite"));
    lock.exec("PRAGMA busy_timeout = 0");
    lock.exec("BEGIN IMMEDIATE");
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      lock.exec("ROLLBACK");
      lock.close();
    };
  };
  const listing = () =>
    (readdirSync(dataDir, { recursive: true }) as string[])
      .filter((name) => !name.startsWith("tasks.sqlite"))
      .sort();
  return { dir, dataDir, fresh, legacy, raw, tasks, seedTasks, holdLock, listing };
}

async function dispatchProducerFixture(
  state: "prepared" | "owned",
  sessionId: string | null,
  visibility: "private" | "public" = "public",
) {
  const f = fixture();
  const service = f.fresh();
  const internal = service as unknown as RecoveryInternals;
  f.seedTasks(1);
  writeFileSync(
    join(f.dataDir, "task-principals.json"),
    JSON.stringify({
      principals: [
        {
          id: "owner",
          projects: { test: "project-operator" },
          verifier: taskTokenVerifier("fixture-task-dispatch-operator-key-000001"),
        },
      ],
    }),
    { mode: 0o600 },
  );
  const authority = new TaskAuthority(
    () => f.dataDir,
    (id) => service.taskGrantSession(id),
  );
  await service.initializeTaskDispatch(authority);
  const runId = "7bdb96c1-7346-47b5-ae35-587c9266ef7f";
  const request = {
    project: "test",
    taskId: "1",
    agent: "claude",
    prompt: "fixture dispatch",
  } satisfies SpawnSessionRequest;
  const current = f.legacy("dispatch-stage", {
    taskId: "1",
    worktree: true,
    worktreePath: join(service.config.worktreeDir, "test", "dispatch-stage"),
    taskDispatchReceipt: {
      runId,
      project: "test",
      taskId: "1",
      sessionId: "dispatch-stage",
      plan: { kind: "fresh", observed: null, homeId: "dispatch-stage", branch: "main" },
    },
    triggerBirthKey: `task-dispatch:${runId}`,
    triggerBirthRequest: request,
    status: "spawning",
    launchCommand: "",
    spawnIntent: {
      version: 1,
      phase: "queued",
      request,
      defaultBranch: "main",
      preflightBatchId: "fixture",
      startupAttachments: [],
      launchSelection: {},
      submission: { state: "pending" },
    },
    spawnReceipt: { version: 1, acceptedAt: new Date(clock).toISOString() },
  });
  const publication: TaskDispatchPublication = {
    runId,
    project: current.project,
    taskId: "1",
    sessionId: current.id,
    fresh: true,
    envelope: JSON.stringify(current),
  };
  runTaskTransaction(taskStore, f.dataDir, (tx) => {
    const agent = tx.putAgent(
      "test",
      "agent",
      0,
      {
        name: "Worker",
        runtime: "claude",
        prompt: request.prompt,
        readOnly: false,
        maxCopies: 1,
        onDone: [],
      },
      current.createdAt,
    );
    if (agent.status !== "ok") throw new Error("Missing test agent definition");
    tx.insertRun({
      projectId: "test",
      taskId: "1",
      runId,
      agentId: "agent",
      agentRevision: 1,
      sessionId,
      fromStatus: "backlog",
      onDoneTo: null,
      requestKey: null,
      createdAt: current.createdAt,
      onDoneConsumedAt: null,
    });
    tx.db
      .prepare(
        `INSERT INTO task_queue_occurrences
      (project_id, task_id, phase, generation, rule_id, edge, status_generation, due_at, root, state)
      VALUES ('test', '1', 'live', 1, 'rule', 'create:0', 0, 0, 'root', 'taken')`,
      )
      .run();
    tx.db
      .prepare(
        `INSERT INTO task_queue_attempts
      (run_id, occurrence_id, project_id, task_id, epoch, rule_id, root, task_status,
        agent_id, owner, request, state, session_id)
      VALUES (?, 1, 'test', '1', 1, 'rule', 'root', 'backlog', 'agent', 'owner', ?, ?, ?)`,
      )
      .run(runId, JSON.stringify({ agent: agent.agent, prompt: request.prompt }), state, sessionId);
    if (state === "owned") {
      tx.db
        .prepare(
          `INSERT INTO task_bindings (project_id, binding_key, task_id, created_at)
           VALUES ('test', ?, '1', ?)`,
        )
        .run(`worktree:${current.id}`, current.createdAt);
      if (visibility === "private") insertTaskDispatchPublication(tx, publication);
    }
  });
  if (state === "owned" && visibility === "public")
    publishTaskDispatchSession(f.dataDir, current, () => undefined);
  const attempt = () => runTaskTransaction(taskStore, f.dataDir, (tx) => queueAttempt(tx, runId));
  const outbox = () =>
    runTaskTransaction(taskStore, f.dataDir, (tx) => taskDispatchPublication(tx, runId));
  return { ...f, internal, current, service, runId, authority, attempt, outbox, publication };
}

it.each(["unconsumed", "consumed", "unknown", "stale"] as const)(
  "reconciles a %s task launch without reissuing authority to an unproven replacement",
  async (variant) => {
    const f = await dispatchProducerFixture("owned", "dispatch-stage");
    const launch = "a".repeat(32);
    const intent = f.current.spawnIntent;
    if (!intent) throw new Error("Missing test spawn intent");
    const record: SessionRecord = {
      ...f.current,
      worktree: true,
      launchCommand: "claude",
      agentLaunchId: launch,
      spawnIntent: { ...intent, phase: "launching" },
    };
    writeSession(f.dataDir, record);
    const first = f.internal.prepareOriginalTaskLaunch(record);
    expect(f.attempt()?.originalLaunch).toBeNull();
    if (!first) throw new Error("Missing test launch");
    first.issue();
    expect(f.attempt()).toMatchObject({ originalLaunch: launch, grantLaunch: launch });
    if (variant !== "consumed") {
      const fileLaunch = variant === "stale" ? "c".repeat(32) : launch;
      writeFileSync(join(taskGrantDirectory(f.dataDir), `${f.runId}.${fileLaunch}`), "", {
        mode: 0o600,
      });
    }
    await f.service.initializeTaskDispatch(f.authority);
    const reclaimed = variant === "unconsumed" || variant === "unknown";
    expect(f.attempt()?.originalLaunch).toBe(reclaimed ? null : launch);
    vi.spyOn(f.internal, "observeDurableRuntime").mockResolvedValue(
      variant === "unknown"
        ? { state: "unknown", reason: "probe unavailable" }
        : { state: "absent" },
    );
    const prepare = vi.spyOn(f.internal, "prepareRecoveredSpawn").mockResolvedValue(undefined);
    const start = vi.spyOn(f.internal, "startBackgroundSpawn").mockResolvedValue(undefined);
    if (variant !== "unconsumed") {
      await expect(f.internal.recoverDurableRuntime(record)).rejects.toThrow();
      expect(prepare).not.toHaveBeenCalled();
      expect(start).not.toHaveBeenCalled();
      return;
    }
    await f.internal.recoverDurableRuntime(record);
    expect(start).toHaveBeenCalledOnce();
    expect(f.raw("test", record.id)).toMatchObject({
      status: "spawning",
      spawnIntent: { phase: "workspace_ready" },
    });
    const retry = f.internal.prepareOriginalTaskLaunch({
      ...record,
      agentLaunchId: "b".repeat(32),
    });
    if (!retry) throw new Error("Missing retry launch");
    retry.issue();
    expect(f.attempt()).toMatchObject({
      originalLaunch: "b".repeat(32),
      grantLaunch: "b".repeat(32),
    });
  },
);

it("keeps the original worker grant after rejected restore and handoff", async () => {
  const f = await dispatchProducerFixture("owned", "dispatch-stage");
  const launch = "a".repeat(32);
  const verifier = "b".repeat(64);
  const running: SessionRecord = {
    ...f.current,
    status: "running",
    agentLaunchId: launch,
    launchCommand: "claude",
  };
  mkdirSync(running.worktreePath, { recursive: true });
  writeSession(f.dataDir, running);
  runTaskTransaction(taskStore, f.dataDir, (tx) =>
    tx.db
      .prepare(
        `UPDATE task_queue_attempts SET original_launch = ?, grant_launch = ?, grant_verifier = ?
         WHERE run_id = ?`,
      )
      .run(launch, launch, verifier, f.runId),
  );
  vi.spyOn(f.internal, "restoreWithPaneLock").mockRejectedValue(new Error("restore rejected"));
  await expect(f.service.restore(running.id)).rejects.toThrow("restore rejected");
  vi.spyOn(f.internal, "assertNoHeldCloseoutTake")
    .mockImplementationOnce(() => undefined)
    .mockImplementationOnce(() => {
      throw new Error("closeout take landed before handoff");
    });
  await expect(
    f.service.handoff(
      running.id,
      { agent: "claude" },
      { todoActor: { kind: "human", origin: "cli" } },
    ),
  ).rejects.toThrow("closeout take landed before handoff");
  expect(f.attempt()).toMatchObject({
    originalLaunch: launch,
    grantLaunch: launch,
    grantVerifier: verifier,
  });
});

it.each(["before scrub", "after scrub"] as const)(
  "keeps daemon-owned unused launch proof across restart %s while SQLite is busy",
  async (crash) => {
    const f = await dispatchProducerFixture("owned", "dispatch-stage");
    const launch = "a".repeat(32);
    const intent = f.current.spawnIntent;
    if (!intent) throw new Error("Missing test spawn intent");
    const current: SessionRecord = {
      ...f.current,
      worktree: true,
      agentLaunchId: launch,
      launchCommand: "claude",
      spawnIntent: { ...intent, phase: "launching" },
    };
    writeSession(f.dataDir, current);
    const prepared = f.internal.prepareOriginalTaskLaunch(current);
    if (!prepared?.access) throw new Error("Missing test launch access");
    prepared.issue();
    const file = join(taskGrantDirectory(f.dataDir), `${f.runId}.${launch}`);
    const marker = `${file}.unused`;
    writeFileSync(file, "private fixture data", { mode: 0o600 });
    const restarted = f.fresh();
    const recovery = restarted as unknown as RecoveryInternals;
    const release = f.holdLock();
    try {
      if (crash === "before scrub") {
        expect(claimUnusedTaskLaunch(f.dataDir, f.runId, launch)).toBe(true);
        expect(readFileSync(marker, "utf8")).toBe("private fixture data");
      } else {
        prepared.access.onLaunchFailure();
        expect(readFileSync(marker, "utf8")).toBe("");
      }
      expect(existsSync(file)).toBe(false);
      await restarted.initializeTaskDispatch(f.authority);
      expect(readFileSync(marker, "utf8")).toBe("");
      expect(statSync(marker).mode & 0o777).toBe(0o600);
    } finally {
      release();
    }
    expect(f.attempt()).toMatchObject({ originalLaunch: launch, grantLaunch: launch });
    if (crash === "after scrub") {
      const originalConfig = restarted.config;
      restarted.applyConfig(
        { ...originalConfig, dataDir: join(f.dir, "other-data") },
        restarted.getRegistryPaths(),
      );
      await recovery.recoverDurableSpawns();
      expect(existsSync(marker)).toBe(true);
      expect(f.attempt()?.originalLaunch).toBe(launch);
      restarted.applyConfig(originalConfig, restarted.getRegistryPaths());
    }
    vi.spyOn(recovery, "observeDurableRuntime").mockResolvedValue({ state: "absent" });
    vi.spyOn(recovery, "prepareRecoveredSpawn").mockResolvedValue(undefined);
    const start = vi.spyOn(recovery, "startBackgroundSpawn").mockResolvedValue(undefined);
    await recovery.recoverDurableSpawns();
    expect(start).toHaveBeenCalledOnce();
    expect(f.attempt()).toMatchObject({ originalLaunch: null, grantLaunch: null });
    expect(existsSync(marker)).toBe(false);
  },
);

it.each(["database busy", "marker unavailable"] as const)(
  "persists pause after confirmed pane exit with %s",
  async (failure) => {
    const f = await dispatchProducerFixture("owned", "dispatch-stage");
    const { spawnIntent: _intent, ...base } = f.current;
    const launch = "a".repeat(32);
    const current: SessionRecord = {
      ...base,
      status: "running",
      agentLaunchId: launch,
      launchCommand: "claude",
    };
    writeSession(f.dataDir, current);
    const prepared = f.internal.prepareOriginalTaskLaunch(current);
    if (!prepared) throw new Error("Missing test launch");
    prepared.issue();
    const directory = taskGrantDirectory(f.dataDir);
    const marker = join(directory, `${f.runId}.${launch}.retired`);
    if (failure === "marker unavailable") {
      rmSync(directory, { recursive: true });
      writeFileSync(directory, "");
    }
    vi.spyOn(runtimeTmux, "killTmuxSession").mockResolvedValue(undefined);
    vi.spyOn(agentProcesses, "capturePaneAgentProcesses").mockResolvedValue({
      status: "ok",
      processes: [],
    });
    vi.spyOn(agentProcesses, "terminateAgentProcesses").mockResolvedValue({ status: "clear" });
    vi.spyOn(f.internal, "lookupPanePidQuietly").mockResolvedValue({
      status: "ok",
      panePid: null,
      paneDead: false,
    });
    vi.spyOn(f.internal, "lookupSessionPanePidsQuietly").mockResolvedValue({
      status: "ok",
      panePids: [],
    });
    const cleanup = vi.spyOn(f.internal, "cleanupSessionServices").mockImplementation(async () => {
      expect(f.raw("test", current.id).status).toBe("running");
      expect(f.service.taskGrantSession(current.id)).toBeNull();
      expect(existsSync(marker)).toBe(failure === "database busy");
      if (failure === "database busy") {
        const restarted = f.fresh();
        await restarted.initializeTaskDispatch(f.authority);
        expect(restarted.taskGrantSession(current.id)).toBeNull();
      }
    });
    const release = f.holdLock();
    try {
      await expect(f.service.pause(current.id)).resolves.toMatchObject({ status: "stopped" });
      expect(cleanup).toHaveBeenCalledOnce();
      expect(f.raw("test", current.id).status).toBe("stopped");
    } finally {
      release();
    }
    expect(f.attempt()).toMatchObject({ originalLaunch: launch, grantLaunch: launch });
    if (failure === "marker unavailable") rmSync(directory);
    await f.internal.recoverDurableSpawns();
    expect(f.attempt()).toMatchObject({
      originalLaunch: launch,
      grantLaunch: null,
      grantVerifier: null,
    });
    expect(existsSync(marker)).toBe(false);
  },
);

it.each(["mismatched", "unreadable", "owned"] as const)(
  "protects a published session while checking its %s dispatcher ownership for runtime",
  async (variant) => {
    const f = await dispatchProducerFixture(
      "owned",
      variant === "mismatched" ? "other-session" : "dispatch-stage",
    );
    const recovered = { placeholder: f.current };
    const prepare = vi.spyOn(f.internal, "prepareRecoveredSpawn");
    if (variant === "owned") prepare.mockResolvedValue(recovered);
    const start = vi.spyOn(f.internal, "startBackgroundSpawn").mockResolvedValue(undefined);
    const owner = vi.spyOn(f.internal, "assertTaskDispatchRuntimeOwner");
    const release = variant === "unreadable" ? f.holdLock() : undefined;
    try {
      f.internal.protectDurableSpawns([f.current]);
      expect(f.internal.durableSpawnIds.has(f.current.id)).toBe(true);
      await f.internal.recoverDurableSpawns();
      if (variant === "owned") {
        expect(prepare).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ id: f.current.id }),
        );
        expect(start).toHaveBeenCalledExactlyOnceWith(recovered);
      } else {
        expect(start).not.toHaveBeenCalled();
        expect(f.internal.durableSpawnIds.has(f.current.id)).toBe(true);
        expect(owner).toHaveBeenCalled();
        expect(f.raw("test", f.current.id).status).toBe("spawning");
      }
    } finally {
      release?.();
      await f.service.settleBackgroundSpawns();
    }
  },
  15_000,
);

it("keeps a committed fresh home private while publication is busy, then publishes once", async () => {
  const f = await dispatchProducerFixture("owned", "dispatch-stage", "private");
  const start = vi.spyOn(f.internal, "startBackgroundSpawn").mockResolvedValue(undefined);
  expect(readSession(f.dataDir, f.current.id)).toBeNull();
  expect(listSessions(f.dataDir)).toEqual([]);
  expect(f.attempt()).toMatchObject({ state: "owned", sessionId: f.current.id });
  await expect(
    f.service.spawnFromRequest(
      { project: "test", taskId: "1", overrides: { worktree: true } },
      "background",
    ),
  ).rejects.toMatchObject({ payload: { code: "task_worktree_conflict" } });
  const observed = vi.fn();
  const unsubscribe = observeSessionWrites(f.dataDir, observed);
  const release = f.holdLock();
  try {
    await expect(f.internal.publishTaskDispatch(f.publication)).rejects.toMatchObject({
      payload: { code: "task_store_busy" },
    });
    expect(observed).not.toHaveBeenCalled();
    expect(readSession(f.dataDir, f.current.id)).toBeNull();
  } finally {
    release();
  }
  try {
    await Promise.all([
      f.internal.publishTaskDispatch(f.publication),
      f.internal.publishTaskDispatch(f.publication),
    ]);
    expect(observed).toHaveBeenCalledOnce();
    expect(start).toHaveBeenCalledOnce();
    expect(readSession(f.dataDir, f.current.id)?.taskDispatchReceipt).toEqual(
      f.current.taskDispatchReceipt,
    );
    expect(f.outbox()).toBeNull();
  } finally {
    unsubscribe();
  }
});

it("leaves daemon startup and ordinary spawn recovery independent of a held private publication", async () => {
  const f = await dispatchProducerFixture("owned", "dispatch-stage", "private");
  const restarted = f.fresh();
  const recovery = restarted as unknown as RecoveryInternals;
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const publisher = vi.spyOn(recovery, "publishTaskDispatchOnce").mockReturnValue(held);
  try {
    await restarted.initializeTaskDispatch(f.authority);
    expect(publisher).toHaveBeenCalledOnce();
    expect(readSession(f.dataDir, f.current.id)).toBeNull();
    const {
      taskDispatchReceipt: _receipt,
      triggerBirthKey: _birth,
      triggerBirthRequest: _request,
      ...record
    } = f.current;
    const legacy = { ...record, id: "ordinary-spawn", tmuxSession: "ordinary-spawn" };
    writeSession(f.dataDir, legacy);
    recovery.protectDurableSpawns([legacy]);
    const recovered = { placeholder: legacy };
    vi.spyOn(recovery, "prepareRecoveredSpawn").mockResolvedValue(recovered);
    const start = vi.spyOn(recovery, "startBackgroundSpawn").mockResolvedValue(undefined);
    await recovery.recoverDurableSpawns();
    expect(start).toHaveBeenCalledExactlyOnceWith(recovered);
    expect(publisher).toHaveBeenCalledOnce();
  } finally {
    release();
    await restarted.settleBackgroundSpawns();
  }
});

function activateFixtureDispatch(dataDir: string, currentEpoch = true) {
  const policy = {
    order: "priority" as const,
    revision: 1,
    savedAt: clock,
    rules: [
      {
        id: "rule",
        agents: ["agent"],
        statuses: ["backlog"],
        trigger: { kind: "create" as const },
      },
    ],
  };
  return runTaskTransaction(taskStore, dataDir, (tx) => {
    const definition = tx.getAgent("test", "agent");
    if (!definition) throw new Error("Expected agent definition");
    tx.db
      .prepare(
        "UPDATE task_queue_projects SET epoch = ?, policy = ?, activation = ? WHERE project_id = 'test'",
      )
      .run(
        currentEpoch ? 1 : 2,
        JSON.stringify(policy),
        JSON.stringify({
          id: "preview",
          revision: 1,
          references: boundQueueReferences(tx, "test", policy),
          owner: "owner",
          epoch: currentEpoch ? 1 : 2,
          activatedAt: clock,
        }),
      );
    tx.db
      .prepare(
        `INSERT INTO task_queue_tasks (project_id, task_id, enrolled, verified_generation)
           VALUES ('test', '1', 1, 0)
           ON CONFLICT (project_id, task_id) DO UPDATE SET enrolled = 1, verified_generation = status_generation`,
      )
      .run();
    return definition;
  });
}

it.each([true, false])(
  "commits the dispatcher birth atomically when epoch is current=%s",
  async (currentEpoch) => {
    const f = await dispatchProducerFixture("prepared", null, "private");
    const attempt = f.attempt();
    if (!attempt) throw new Error("Expected prepared attempt");
    const agent = activateFixtureDispatch(f.dataDir, currentEpoch);
    const publisher = vi
      .spyOn(f.internal, "publishTaskDispatch")
      .mockRejectedValue(new Error("fixture stops before metadata publication"));
    const projectConfig = f.service.config.projects["test"];
    if (!projectConfig) throw new Error("Missing fixture project");
    execFileSync("git", ["init", "-b", "main"], { cwd: f.dir, stdio: "ignore" });
    projectConfig.branchNaming = { regex: "^feature/[a-z-]+$" };
    projectConfig.preflight = { prompt: "Choose a branch" };
    const preflightRun = vi
      .spyOn(preflight, "runSpawnPreflight")
      .mockResolvedValue({ branch: "feature/pinned" });
    const prepareAuth = vi
      .spyOn(f.internal, "prepareSessionAuthorization")
      .mockResolvedValue(undefined);
    const watched = vi.fn();
    const unsubscribe = observeSessionWrites(f.dataDir, watched);
    try {
      await expect(
        f.service.launchTaskDispatch({ ...attempt }, agent, agent.prompt),
      ).resolves.toMatchObject({
        status: currentEpoch ? "owned" : "rejected",
      });
      expect(watched).not.toHaveBeenCalled();
      expect(preflightRun).toHaveBeenCalledOnce();
      expect(prepareAuth).toHaveBeenCalledOnce();
      expect(listSessions(f.dataDir)).toEqual([]);
      if (!currentEpoch) {
        expect(f.outbox()).toBeNull();
        expect(f.attempt()?.state).toBe("prepared");
        expect(publisher).not.toHaveBeenCalled();
        expect(taskStore.TaskStore.readWorktreeHomeRows(f.dataDir)).toEqual([]);
        return;
      }
      const outbox = f.outbox();
      if (!outbox) throw new Error("Expected private publication");
      expect(publisher).toHaveBeenCalledExactlyOnceWith(outbox);
      expect(JSON.parse(outbox.envelope)).toMatchObject({
        branch: "feature/pinned",
        taskDispatchReceipt: { plan: { kind: "fresh", branch: "feature/pinned" } },
      });
      expect(f.attempt()).toMatchObject({ state: "owned", sessionId: outbox.sessionId });
      expect(taskStore.TaskStore.readWorktreeHomeRows(f.dataDir)).toMatchObject([
        { taskId: "1", homeId: outbox.sessionId, pendingPublication: true },
      ]);
      runTaskTransaction(taskStore, f.dataDir, (tx) => {
        expect(tx.getRun("test", f.runId)?.sessionId).toBe(outbox.sessionId);
        expect(tx.listJournal("test", "1", { after: 0, limit: 10 })).toMatchObject([
          { kind: "session_joined", sessionId: outbox.sessionId },
        ]);
      });
    } finally {
      unsubscribe();
    }
  },
);

it.each(["terminal", "archived"] as const)(
  "acknowledges a %s exact receipt without republishing after a busy acknowledgement",
  async (outcome) => {
    const f = await dispatchProducerFixture("owned", "dispatch-stage", "private");
    const start = vi.spyOn(f.internal, "startBackgroundSpawn").mockResolvedValue(undefined);
    let release: (() => void) | undefined;
    const observed = vi.fn(() => {
      release ??= f.holdLock();
    });
    const unsubscribe = observeSessionWrites(f.dataDir, observed);
    try {
      await expect(f.internal.publishTaskDispatch(f.publication)).rejects.toMatchObject({
        payload: { code: "task_store_busy" },
      });
      expect(observed).toHaveBeenCalledOnce();
      expect(start).not.toHaveBeenCalled();
    } finally {
      release?.();
      unsubscribe();
    }
    const live = readSession(f.dataDir, f.current.id);
    if (!live) throw new Error("Expected exact live receipt");
    const { spawnIntent: _intent, ...record } = live;
    const completed = { ...record, status: "completed" as const };
    writeSession(f.dataDir, completed);
    if (outcome === "archived") {
      expect(archiveSessions(f.dataDir, [completed]).archivedIds).toEqual([completed.id]);
    }
    const wroteAgain = vi.fn();
    const unwatch = observeSessionWrites(f.dataDir, wroteAgain);
    try {
      await f.internal.publishTaskDispatch(f.publication);
      expect(wroteAgain).not.toHaveBeenCalled();
      expect(start).not.toHaveBeenCalled();
      expect(f.outbox()).toBeNull();
      const stored = (outcome === "archived" ? readArchivedSession : readSession)(
        f.dataDir,
        live.id,
      );
      expect(stored).toMatchObject({
        status: "completed",
        taskDispatchReceipt: live.taskDispatchReceipt,
      });
    } finally {
      unwatch();
    }
  },
);

function createJoinedCheckout(f: Pick<ReturnType<typeof fixture>, "dir" | "dataDir" | "legacy">) {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: f.dir, stdio: "ignore" });
  git("init", "-b", "main");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.test",
    "commit",
    "--allow-empty",
    "-m",
    "init",
  );
  const homeId = "dispatch-home";
  const worktreePath = join(f.dir, "joined-checkout");
  git("worktree", "add", "-b", "joined", worktreePath);
  const home = f.legacy(homeId, {
    taskId: "1",
    worktree: true,
    worktreePath,
    branch: "joined",
  });
  writeSession(f.dataDir, home);
  return { home, homeId, worktreePath };
}

async function joinedDispatchFixture(agent: SessionRecord["agent"] = "claude") {
  const f = await dispatchProducerFixture("owned", "dispatch-stage", "private");
  const { home, homeId, worktreePath } = createJoinedCheckout(f);
  const stats = statSync(worktreePath, { bigint: true });
  const receipt = f.current.taskDispatchReceipt;
  const intent = f.current.spawnIntent;
  if (!receipt || !intent) throw new Error("Missing fixture receipt");
  const candidate: SessionRecord = {
    ...f.current,
    agent,
    spawnIntent: { ...intent, request: { ...intent.request, agent } },
    worktreePath,
    branch: home.branch,
    taskDispatchReceipt: {
      ...receipt,
      plan: {
        kind: "join",
        observed: homeId,
        homeId,
        workspacePath: worktreePath,
        checkoutIdentity: `${stats.dev}:${stats.ino}`,
        branch: home.branch,
      },
    },
  };
  const publication = { ...f.publication, fresh: false, envelope: JSON.stringify(candidate) };
  runTaskTransaction(taskStore, f.dataDir, (tx) => {
    ackTaskDispatchPublication(tx, f.publication);
    tx.db
      .prepare(
        "UPDATE task_bindings SET binding_key = ? WHERE project_id = 'test' AND task_id = '1'",
      )
      .run(`worktree:${homeId}`);
    insertTaskDispatchPublication(tx, publication);
  });
  return { ...f, homeId, worktreePath, candidate, publication };
}

const joinedAuthorization = (sessionId: string): AuthRegistration => ({
  sessionId,
  provider: "claude",
  mode: "auto",
  accountId: null,
  effectiveAccountId: "fixture-account",
  generation: 1,
  endpoint: "http://127.0.0.1:1",
  token: "fixture-routing-key",
});

const hostedLeaseUrl = "http://127.0.0.1:4320";

function mockHostedLease(service: SessionService, fetchImpl: typeof fetch): AuthLease {
  service.config.authRotation.leaseUrl = hostedLeaseUrl;
  const lease = new AuthLease(
    hostedLeaseUrl,
    service.config.dataDir,
    service.config.configPath,
    fetchImpl,
  );
  vi.spyOn(service as unknown as RecoveryInternals, "authLeaseFor").mockReturnValue(lease);
  return lease;
}

function joinedQueue(service: SessionService, authority: TaskAuthority) {
  return new TaskDispatcher(
    {
      getDataDir: () => service.config.dataDir,
      hasProject: (project) => service.hasProject(project),
    },
    authority,
    {
      lifecycle: (attempt) => service.taskDispatchLifecycle(attempt),
      availability: () => null,
      activeTask: () => false,
      activeAgentRoots: () => new Set(),
      withAgent: (_project, _agent, run) => run(),
      prompt: () => "fixture dispatch",
      launch: async () => {
        throw new Error("Fixture drives the accepted publication directly");
      },
      error: (error) => {
        throw error;
      },
    },
  );
}

it.each(["proven", "ambiguous"] as const)(
  "retries a private local registration setup failure only with pre-submission proof (%s)",
  async (outcome) => {
    const f = await joinedDispatchFixture();
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const deadline = now + 5_000;
    const registration = joinedAuthorization(f.candidate.id);
    vi.spyOn(AuthAccounts.prototype, "read").mockReturnValue({
      schema: 1,
      accounts: [
        {
          id: registration.effectiveAccountId,
          provider: "claude",
          createdAt: new Date(now).toISOString(),
        },
      ],
      pools: {
        claude: {
          defaultAccountId: registration.effectiveAccountId,
          defaultGeneration: 1,
          autoRotate: false,
        },
      },
    });
    vi.spyOn(AuthProxy.prototype, "getState").mockResolvedValue({
      accounts: [{ id: registration.effectiveAccountId, provider: "claude", status: "ready" }],
      sessions: [],
    });
    const failure = "Authorization helper setup failed";
    const register = vi
      .spyOn(AuthProxy.prototype, "registerPrivateSession")
      .mockRejectedValueOnce(
        outcome === "proven"
          ? new PrivateAuthorizationNotSubmittedError(failure)
          : new Error(failure),
      )
      .mockResolvedValueOnce(registration);
    const readback = vi.spyOn(AuthProxy.prototype, "readPrivateSessionRegistration");
    const start = vi.spyOn(f.internal, "startBackgroundSpawn").mockResolvedValue(undefined);
    const pending = f.internal.publishTaskDispatch(f.publication);
    if (outcome === "proven") await pending;
    else await expect(pending).rejects.toThrow(failure);
    const checkpoint = f.outbox();
    if (!checkpoint) throw new Error("Expected retained private publication");
    if (outcome === "proven") expect(checkpoint).toEqual(f.publication);
    else
      expect(checkpoint.authorization).toEqual({
        kind: "binding",
        route: { provider: "claude", accountId: null },
      });
    expect(f.attempt()).toMatchObject({
      state: "owned",
      sessionId: f.candidate.id,
      occurrenceId: 1,
    });
    await expect(f.service.get(f.candidate.id)).rejects.toThrow("Session not found");
    expect(start).not.toHaveBeenCalled();
    expect(register).toHaveBeenCalledOnce();

    f.service.dispose();
    const restarted = f.fresh();
    const recovery = restarted as unknown as RecoveryInternals;
    const recoveredStart = vi.spyOn(recovery, "startBackgroundSpawn").mockResolvedValue(undefined);
    await restarted.initializeTaskDispatch(f.authority);
    clock.mockReturnValue(deadline - 1);
    await recovery.publishTaskDispatch(checkpoint);
    expect(register).toHaveBeenCalledOnce();
    const expectedHold =
      outcome === "proven"
        ? { reason: "rate_limit", nextAt: deadline }
        : { reason: "launch_unresolved" };
    expect(
      (await joinedQueue(restarted, f.authority).list("test", new URLSearchParams())).rows,
    ).toMatchObject([{ taskId: "1", state: "waiting_for_agent", ...expectedHold }]);

    clock.mockReturnValue(deadline);
    await recovery.publishTaskDispatch(checkpoint);
    if (outcome === "ambiguous") {
      expect(readback).toHaveBeenCalledWith(f.candidate.id);
      expect(register).toHaveBeenCalledOnce();
      expect(f.outbox()).toEqual(checkpoint);
      expect(readSession(f.dataDir, f.candidate.id)).toBeNull();
      expect(recoveredStart).not.toHaveBeenCalled();
      return;
    }
    expect(readback).not.toHaveBeenCalled();
    expect(register).toHaveBeenCalledTimes(2);
    expect(register.mock.calls[1]).toEqual(register.mock.calls[0]);
    expect(f.outbox()).toBeNull();
    expect(f.attempt()).toMatchObject({
      runId: f.runId,
      state: "owned",
      sessionId: f.candidate.id,
      occurrenceId: 1,
    });
    const { endpoint: _endpoint, token: _token, ...summary } = registration;
    expect(readSession(f.dataDir, f.candidate.id)?.auth).toEqual(summary);
    expect(recoveredStart).toHaveBeenCalledOnce();
  },
);

it("keeps a timed-out hosted POST private and never replays or revokes it after restart", async () => {
  const f = await joinedDispatchFixture("codex");
  vi.spyOn(codexAgent, "readCodexUserConfig").mockResolvedValue("");
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let releaseLender!: () => void;
  const olderLenderPost = new Promise<void>((resolve) => {
    releaseLender = resolve;
  });
  const lateBinding = vi.fn();
  const fetchMock = vi.fn<typeof fetch>().mockImplementationOnce(async () => {
    void olderLenderPost.then(lateBinding);
    enter();
    await held;
    throw new Error("Original POST response lost");
  });
  const lease = mockHostedLease(f.service, fetchMock);
  fetchMock.mockImplementation(async (_url, init) =>
    init?.method === "DELETE"
      ? new Response(null, { status: 404 })
      : Response.json({
          ...joinedAuthorization(lease.leaseIdFor(f.candidate.id)),
          provider: "codex",
        }),
  );
  const start = vi.spyOn(f.internal, "startBackgroundSpawn").mockResolvedValue(undefined);
  const pending = f.internal.publishTaskDispatch(f.publication);
  void pending.catch(() => {});
  try {
    await Promise.race([entered, pending]);
    const checkpoint = f.outbox();
    if (!checkpoint) throw new Error("Expected pending private publication");
    expect(checkpoint.authorization).toMatchObject({
      kind: "binding",
      route: {
        provider: "codex",
        accountId: null,
        lease: { url: hostedLeaseUrl, id: lease.leaseIdFor(f.candidate.id) },
      },
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(f.internal.publishTaskDispatch(checkpoint)).toBe(pending);
    await expect(f.service.get(f.candidate.id)).rejects.toThrow("Session not found");
    expect(listSessions(f.dataDir).map(({ id }) => id)).not.toContain(f.candidate.id);
    expect(
      (await joinedQueue(f.service, f.authority).list("test", new URLSearchParams())).rows,
    ).toMatchObject([{ taskId: "1", state: "waiting_for_agent", reason: "launch_pending" }]);

    release();
    await expect(pending).rejects.toThrow("Original POST response lost");
    f.service.dispose();
    const restarted = f.fresh();
    const recovery = restarted as unknown as RecoveryInternals;
    mockHostedLease(restarted, fetchMock);
    const recoveredStart = vi.spyOn(recovery, "startBackgroundSpawn").mockResolvedValue(undefined);
    await restarted.initializeTaskDispatch(f.authority);
    await recovery.publishTaskDispatch(checkpoint);
    expect(f.outbox()).toEqual(checkpoint);
    expect(
      (await joinedQueue(restarted, f.authority).list("test", new URLSearchParams())).rows,
    ).toMatchObject([{ taskId: "1", state: "waiting_for_agent", reason: "launch_unresolved" }]);

    renameSync(f.worktreePath, join(f.dir, "moved-checkout"));
    mkdirSync(f.worktreePath);
    await recovery.publishTaskDispatch(checkpoint);
    expect(f.outbox()?.authorization).toMatchObject({
      kind: "retiring",
      binding: checkpoint.authorization,
    });
    expect(f.attempt()?.state).toBe("owned");
    expect(readSession(f.dataDir, f.candidate.id)).toBeNull();
    expect(start).not.toHaveBeenCalled();
    expect(recoveredStart).not.toHaveBeenCalled();
    expect(lateBinding).not.toHaveBeenCalled();

    releaseLender();
    await olderLenderPost;
    const retiring = f.outbox();
    if (!retiring) throw new Error("Expected retained retirement debt");
    await recovery.publishTaskDispatch(retiring);
    expect(lateBinding).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(["POST"]);
    expect(f.outbox()).toEqual(retiring);
    expect(readSession(f.dataDir, f.candidate.id)).toBeNull();
  } finally {
    release();
    releaseLender();
    await Promise.allSettled([pending, olderLenderPost]);
  }
});

it.each([
  { response: "structured cooldown", status: 409, waitMs: 60_000, body: null },
  {
    response: "legacy no-account refusal",
    status: 409,
    waitMs: 5_000,
    body: { error: "No ready codex account to lease" },
  },
  {
    response: "capacity refusal",
    status: 409,
    waitMs: 5_000,
    body: { error: "At most 32 authorization leases" },
  },
  {
    response: "owner-readiness refusal",
    status: 400,
    waitMs: 5_000,
    body: { error: "Lease owner not running" },
  },
])(
  "holds private hosted $response through restart and publishes after its deadline",
  async ({ status, waitMs, body }) => {
    const f = await joinedDispatchFixture("codex");
    vi.spyOn(codexAgent, "readCodexUserConfig").mockResolvedValue("");
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const deadline = now + waitMs;
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      Response.json(
        body ?? {
          code: "account_cooldown",
          provider: "codex",
          cooldownUntil: new Date(deadline).toISOString(),
          error: "Cooling down",
        },
        { status },
      ),
    );
    const lease = mockHostedLease(f.service, fetchMock);
    const start = vi.spyOn(f.internal, "startBackgroundSpawn").mockResolvedValue(undefined);
    await f.internal.publishTaskDispatch(f.publication);
    expect(f.outbox()).toEqual(f.publication);
    expect(readSession(f.dataDir, f.candidate.id)).toBeNull();
    expect(start).not.toHaveBeenCalled();

    f.service.dispose();
    const restarted = f.fresh();
    const recovery = restarted as unknown as RecoveryInternals;
    mockHostedLease(restarted, fetchMock);
    const recoveredStart = vi.spyOn(recovery, "startBackgroundSpawn").mockResolvedValue(undefined);
    await restarted.initializeTaskDispatch(f.authority);
    await recovery.publishTaskDispatch(f.publication);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(
      (await joinedQueue(restarted, f.authority).list("test", new URLSearchParams())).rows,
    ).toMatchObject([
      { taskId: "1", state: "waiting_for_agent", reason: "rate_limit", nextAt: deadline },
    ]);

    const returned: AuthRegistration = {
      ...joinedAuthorization(lease.leaseIdFor(f.candidate.id)),
      provider: "codex",
    };
    fetchMock.mockResolvedValueOnce(Response.json(returned));
    clock.mockReturnValue(deadline - 1);
    await recovery.publishTaskDispatch(f.publication);
    expect(fetchMock).toHaveBeenCalledOnce();
    clock.mockReturnValue(deadline);
    await recovery.publishTaskDispatch(f.publication);
    expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(["POST", "POST"]);
    expect(fetchMock.mock.calls[1]?.[1]?.body).toBe(fetchMock.mock.calls[0]?.[1]?.body);
    expect(f.outbox()).toBeNull();
    expect(f.attempt()).toMatchObject({
      runId: f.runId,
      state: "owned",
      sessionId: f.candidate.id,
      originalLaunch: null,
      occurrenceId: 1,
    });
    const { endpoint: _endpoint, token: _token, ...summary } = returned;
    expect(readSession(f.dataDir, f.candidate.id)?.auth).toEqual({
      ...summary,
      sessionId: f.candidate.id,
      leaseUrl: hostedLeaseUrl,
    });
    expect(recoveredStart).toHaveBeenCalledOnce();
  },
);

it.each([
  { response: "structured cooldown", busy: false },
  { response: "structured cooldown", busy: true },
  { response: "capacity refusal", busy: false },
])(
  "rebinds published joined startup after $response (SQLite busy=$busy)",
  async ({ response, busy }) => {
    const f = await joinedDispatchFixture("codex");
    const { spawnIntent } = f.candidate;
    if (!spawnIntent) throw new Error("Missing fixture spawn intent");
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const deadline = now + (response === "capacity refusal" ? 5_000 : 60_000);
    let release: (() => void) | undefined;
    const fetchMock = vi.fn<typeof fetch>().mockImplementationOnce(async () => {
      if (busy) release = f.holdLock();
      return Response.json(
        response === "capacity refusal"
          ? { error: "At most 32 authorization leases" }
          : {
              code: "account_cooldown",
              provider: "codex",
              cooldownUntil: new Date(deadline).toISOString(),
              error: "Cooling down",
            },
        { status: 409 },
      );
    });
    const lease = mockHostedLease(f.service, fetchMock);
    const returned: AuthRegistration = {
      ...joinedAuthorization(lease.leaseIdFor(f.candidate.id)),
      provider: "codex",
    };
    const { endpoint: _endpoint, token: _token, ...summary } = returned;
    const auth = { ...summary, sessionId: f.candidate.id, leaseUrl: hostedLeaseUrl };
    publishTaskDispatchSession(f.dataDir, { ...f.candidate, auth }, () => undefined);
    writeSession(f.dataDir, {
      ...f.candidate,
      auth,
      spawnIntent: { ...spawnIntent, phase: "workspace_ready" },
    });
    runTaskTransaction(taskStore, f.dataDir, (tx) => ackTaskDispatchPublication(tx, f.publication));
    f.internal.protectDurableSpawns();
    const launch = vi.spyOn(runtimeTmux, "createTmuxSession").mockResolvedValue(undefined);
    const events = bindEvents(f.service);
    const nativeBoundary = vi.spyOn(f.internal, "startMcpSidecars").mockImplementation(async () => {
      f.service.dispose();
      throw new Error("Stop before native launch");
    });

    try {
      await f.internal.recoverDurableSpawns();
      await f.service.settleBackgroundSpawns();
    } finally {
      release?.();
    }
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(nativeBoundary).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
    expect(events.mock.calls.map(([event]) => event)).not.toContain("session.spawn.retrying");
    expect(readSession(f.dataDir, f.candidate.id)).toMatchObject({
      status: "spawning",
      spawnIntent: { phase: "workspace_ready" },
      auth,
    });
    expect(f.attempt()).toMatchObject({
      state: "owned",
      sessionId: f.candidate.id,
      originalLaunch: null,
      occurrenceId: 1,
    });
    const beforeReconciliation = runTaskTransaction(taskStore, f.dataDir, (tx) =>
      ownedPrelaunchOccurrence(tx, f.runId, f.candidate.id),
    );
    expect(beforeReconciliation?.retryAfter).toBe(busy ? null : deadline);

    clock.mockReturnValue(deadline - 1);
    await f.internal.recoverDurableSpawns();
    await f.service.settleBackgroundSpawns();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(nativeBoundary).not.toHaveBeenCalled();
    expect(
      (await joinedQueue(f.service, f.authority).list("test", new URLSearchParams())).rows,
    ).toMatchObject([
      { taskId: "1", state: "waiting_for_agent", reason: "rate_limit", nextAt: deadline },
    ]);

    fetchMock.mockResolvedValueOnce(Response.json(returned));
    clock.mockReturnValue(deadline);
    await f.internal.recoverDurableSpawns();
    await f.service.settleBackgroundSpawns();
    expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(["POST", "POST"]);
    expect(fetchMock.mock.calls[1]?.[1]?.body).toBe(fetchMock.mock.calls[0]?.[1]?.body);
    expect(nativeBoundary).toHaveBeenCalledOnce();
    expect(launch).not.toHaveBeenCalled();
    expect(readSession(f.dataDir, f.candidate.id)?.auth).toEqual(auth);
    expect(f.attempt()).toMatchObject({
      runId: f.runId,
      state: "owned",
      sessionId: f.candidate.id,
      originalLaunch: null,
      occurrenceId: 1,
    });
  },
);

it("retires a late hosted success on a replaced checkout only after exact lease deletion", async () => {
  const f = await joinedDispatchFixture("codex");
  vi.spyOn(codexAgent, "readCodexUserConfig").mockResolvedValue("");
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const fetchMock = vi.fn<typeof fetch>();
  const lease = mockHostedLease(f.service, fetchMock);
  const leaseId = lease.leaseIdFor(f.candidate.id);
  const redirected = Response.json({ released: leaseId });
  Object.defineProperty(redirected, "redirected", { value: true });
  const wrongLeaseId = `${leaseId.slice(0, -1)}${leaseId.endsWith("0") ? "1" : "0"}`;
  fetchMock
    .mockImplementationOnce(async () => {
      enter();
      await held;
      return Response.json({ ...joinedAuthorization(leaseId), provider: "codex" });
    })
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(redirected)
    .mockResolvedValueOnce(Response.json({ released: wrongLeaseId }))
    .mockResolvedValueOnce(Response.json({ released: leaseId }));
  const start = vi.spyOn(f.internal, "startBackgroundSpawn").mockResolvedValue(undefined);
  const pending = f.internal.publishTaskDispatch(f.publication);
  try {
    await Promise.race([entered, pending]);
    renameSync(f.worktreePath, join(f.dir, "moved-checkout"));
    mkdirSync(f.worktreePath);
  } finally {
    release();
    await pending;
  }
  const retiring = f.outbox();
  if (!retiring) throw new Error("Expected managed retirement checkpoint");
  expect(retiring.authorization).toMatchObject({
    kind: "retiring",
    binding: { kind: "managed", route: { lease: { url: hostedLeaseUrl, id: leaseId } } },
  });
  expect(fetchMock).toHaveBeenCalledOnce();
  await expect(f.internal.publishTaskDispatch(retiring)).rejects.toThrow(
    "release failed: HTTP 503",
  );
  expect(f.outbox()).toEqual(retiring);
  expect(f.attempt()?.state).toBe("owned");

  for (const reason of ["release followed a redirect", "release returned an invalid receipt"]) {
    await expect(f.internal.publishTaskDispatch(retiring)).rejects.toThrow(reason);
    expect(f.outbox()).toEqual(retiring);
    expect(readSession(f.dataDir, f.candidate.id)).toBeNull();
    expect(f.attempt()?.state).toBe("owned");
  }

  await f.internal.publishTaskDispatch(retiring);
  await f.internal.publishTaskDispatch(retiring);
  const endpoint = `${hostedLeaseUrl}/auth-leases`;
  expect(fetchMock.mock.calls.map(([url, init]) => [init?.method, String(url)])).toEqual([
    ["POST", endpoint],
    ["DELETE", `${endpoint}/${leaseId}`],
    ["DELETE", `${endpoint}/${leaseId}`],
    ["DELETE", `${endpoint}/${leaseId}`],
    ["DELETE", `${endpoint}/${leaseId}`],
  ]);
  expect(fetchMock.mock.calls.slice(1).map(([, init]) => init?.redirect)).toEqual([
    "error",
    "error",
    "error",
    "error",
  ]);
  expect(f.outbox()).toBeNull();
  expect(f.attempt()).toMatchObject({ state: "finished", sessionId: f.candidate.id });
  expect(readSession(f.dataDir, f.candidate.id)).toBeNull();
  expect(start).not.toHaveBeenCalled();
  runTaskTransaction(taskStore, f.dataDir, (tx) => {
    expect(tx.listJournal("test", "1", { after: 0, limit: 10 })).toMatchObject([
      { kind: "session_left", sessionId: f.candidate.id },
    ]);
  });
});

it("acknowledges an exact already-published managed receipt without consulting its lender", async () => {
  const f = await joinedDispatchFixture("codex");
  const fetchMock = vi.fn<typeof fetch>().mockRejectedValue(new Error("Lender unavailable"));
  const lease = mockHostedLease(f.service, fetchMock);
  const route = {
    provider: "codex" as const,
    accountId: null,
    lease: {
      url: hostedLeaseUrl,
      id: lease.leaseIdFor(f.candidate.id),
      ownerDir: lease.ownerDir(),
    },
  };
  const { endpoint: _endpoint, token: _token, ...summary } = joinedAuthorization(f.candidate.id);
  const auth = { ...summary, provider: route.provider, leaseUrl: hostedLeaseUrl };
  const managed = runTaskTransaction(taskStore, f.dataDir, (tx) => {
    const pending = updateTaskDispatchAuthorization(tx, f.publication, { kind: "binding", route });
    if (!pending) throw new Error("Expected owned authorization checkpoint");
    return updateTaskDispatchAuthorization(tx, pending, { kind: "managed", route, auth });
  });
  if (!managed) throw new Error("Expected owned managed checkpoint");
  publishTaskDispatchSession(f.dataDir, { ...f.candidate, auth }, () => undefined);
  const start = vi.spyOn(f.internal, "startBackgroundSpawn").mockResolvedValue(undefined);
  const observed = vi.fn();
  const unwatch = observeSessionWrites(f.dataDir, observed);
  try {
    await f.internal.publishTaskDispatch(managed);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(observed).not.toHaveBeenCalled();
    expect(f.outbox()).toBeNull();
    expect(readSession(f.dataDir, f.candidate.id)?.auth).toEqual(auth);
    expect(start).toHaveBeenCalledOnce();
  } finally {
    unwatch();
  }
});

it.each(["restore", "implicit relaunch"] as const)(
  "uses ordinary %s for a direct joined Session while the lender is unavailable",
  async (activation) => {
    const f = await joinedDispatchFixture("codex");
    const { spawnIntent: _intent, ...candidate } = f.candidate;
    const stopped: SessionRecord = {
      ...candidate,
      status: "stopped",
      stopReason: "manual_pause",
    };
    publishTaskDispatchSession(f.dataDir, f.candidate, () => undefined);
    writeSession(f.dataDir, stopped);
    runTaskTransaction(taskStore, f.dataDir, (tx) => ackTaskDispatchPublication(tx, f.publication));
    const leaseUrl = "http://127.0.0.1:1";
    f.service.config.authRotation.leaseUrl = leaseUrl;
    const lease = new AuthLease(leaseUrl, f.dataDir, f.service.config.configPath);
    vi.spyOn(f.internal, "authLeaseFor").mockReturnValue(lease);
    const lender = vi
      .spyOn(lease, "register")
      .mockRejectedValue(new Error("Original lender unavailable"));
    const local = vi
      .spyOn(AuthProxy.prototype, "registerSession")
      .mockRejectedValue(new Error("Local provider unavailable"));
    const nativeBoundary = vi
      .spyOn(f.internal, "startMcpSidecars")
      .mockRejectedValue(new Error("Stop before native launch"));
    vi.spyOn(f.internal, "readRuntimeSnapshot").mockResolvedValue({
      runtimeAlive: false,
      processAlive: false,
      probeUnresponsive: false,
    });
    vi.spyOn(f.internal, "killAgentPaneAndConfirmExit").mockResolvedValue(undefined);
    const restoring =
      activation === "restore"
        ? f.service.restore(stopped.id)
        : f.internal.withWorkspaceLifecycleLocks(stopped.id, () =>
            f.internal.ensureSessionReadyForSend(stopped),
          );
    await expect(restoring).rejects.toThrow("Stop before native launch");
    expect(nativeBoundary).toHaveBeenCalledOnce();
    expect(local).not.toHaveBeenCalled();
    expect(lender).not.toHaveBeenCalled();
  },
);

it("reacquires published managed launch authorization from the saved lender", async () => {
  const f = await joinedDispatchFixture("codex");
  const { spawnIntent } = f.candidate;
  if (!spawnIntent) throw new Error("Missing fixture spawn intent");
  const original = "http://127.0.0.1:4320";
  const { endpoint: _endpoint, token: _token, ...auth } = joinedAuthorization(f.candidate.id);
  const record: SessionRecord = {
    ...f.candidate,
    spawnIntent: { ...spawnIntent, phase: "workspace_ready" },
    auth: { ...auth, provider: "codex", leaseUrl: original },
  };
  publishTaskDispatchSession(f.dataDir, f.candidate, () => undefined);
  writeSession(f.dataDir, record);
  runTaskTransaction(taskStore, f.dataDir, (tx) => ackTaskDispatchPublication(tx, f.publication));
  const lease = new AuthLease(original, f.dataDir, f.service.config.configPath);
  const register = vi
    .spyOn(lease, "register")
    .mockRejectedValueOnce(new Error("Original lender unavailable"));
  const lender = vi.spyOn(f.internal, "authLeaseFor").mockReturnValue(lease);
  const local = vi.spyOn(AuthProxy.prototype, "registerSession");
  f.service.config.authRotation.leaseUrl = "http://127.0.0.1:4321";
  const prepared = { sessionId: record.id, placeholder: record, request: spawnIntent.request };
  await expect(f.internal.resumePublishedJoinedAuthorization(prepared)).rejects.toThrow(
    "Original lender unavailable",
  );
  expect(lender).toHaveBeenCalledExactlyOnceWith(original);
  expect(register).toHaveBeenCalledOnce();
  expect(local).not.toHaveBeenCalled();
  expect(readSession(f.dataDir, record.id)?.auth).toEqual(record.auth);
});

it.each([1, 2])(
  "keeps a rotated joined authorization at generation %s when startup advances the checkpoint",
  async (generation) => {
    const f = await joinedDispatchFixture();
    publishTaskDispatchSession(f.dataDir, f.candidate, () => undefined);
    const { endpoint: _endpoint, token: _token, ...auth } = joinedAuthorization(f.candidate.id);
    const switched = { ...auth, generation, effectiveAccountId: "other-fixture-account" };
    writeSession(f.dataDir, { ...f.candidate, auth: switched });
    expect(f.internal.writeSpawnRecord({ ...f.candidate, auth })).toMatchObject({ auth: switched });
    expect(readSession(f.dataDir, f.candidate.id)?.auth).toEqual(switched);
  },
);

it("holds a missing unpublished join and retires it once when the checkout is replaced", async () => {
  const f = await joinedDispatchFixture();
  const start = vi.spyOn(f.internal, "startBackgroundSpawn").mockResolvedValue(undefined);
  renameSync(f.worktreePath, join(f.dir, "moved-checkout"));
  await expect(f.internal.publishTaskDispatch(f.publication)).rejects.toThrow("ENOENT");
  expect(f.outbox()).toEqual(f.publication);
  expect(f.attempt()?.state).toBe("owned");
  expect(readSession(f.dataDir, f.candidate.id)).toBeNull();

  mkdirSync(f.worktreePath);
  runTaskTransaction(taskStore, f.dataDir, (tx) => {
    tx.db.prepare("UPDATE task_bindings SET binding_key = 'worktree:replacement-home'").run();
  });
  await f.internal.publishTaskDispatch(f.publication);
  await f.internal.publishTaskDispatch(f.publication);
  expect(f.outbox()).toBeNull();
  expect(f.attempt()).toMatchObject({ state: "finished", sessionId: f.candidate.id });
  expect(readSession(f.dataDir, f.candidate.id)).toBeNull();
  expect(readArchivedSession(f.dataDir, f.candidate.id)).toBeNull();
  expect(start).not.toHaveBeenCalled();
  expect(taskStore.TaskStore.readWorktreeHomeRows(f.dataDir)).toMatchObject([
    { homeId: "replacement-home" },
  ]);
  runTaskTransaction(taskStore, f.dataDir, (tx) => {
    expect(tx.db.prepare("SELECT state FROM task_queue_occurrences WHERE id = 1").get()).toEqual({
      state: "retired",
    });
    expect(tx.getRun("test", f.runId)?.sessionId).toBe(f.candidate.id);
    expect(tx.listJournal("test", "1", { after: 0, limit: 10 })).toMatchObject([
      { kind: "session_left", sessionId: f.candidate.id },
    ]);
  });
});

it("holds a detached unpublished join on its original checkout", async () => {
  const f = await joinedDispatchFixture();
  execFileSync("git", ["switch", "--detach"], { cwd: f.worktreePath, stdio: "ignore" });
  await expect(f.internal.publishTaskDispatch(f.publication)).rejects.toThrow(
    "Cannot verify the accepted task dispatch branch and repository",
  );
  expect(f.outbox()).toEqual(f.publication);
  expect(f.attempt()?.state).toBe("owned");
  expect(readSession(f.dataDir, f.candidate.id)).toBeNull();
});

it("acknowledges an exact published join receipt after checkout replacement", async () => {
  const f = await joinedDispatchFixture();
  const start = vi.spyOn(f.internal, "startBackgroundSpawn").mockResolvedValue(undefined);
  publishTaskDispatchSession(f.dataDir, f.candidate, () => undefined);
  renameSync(f.worktreePath, join(f.dir, "moved-checkout"));
  mkdirSync(f.worktreePath);
  await expect(f.internal.publishTaskDispatch(f.publication)).rejects.toThrow(
    "Task dispatch joined checkout was replaced",
  );
  expect(f.outbox()).toBeNull();
  expect(f.attempt()?.state).toBe("owned");
  expect(readSession(f.dataDir, f.candidate.id)?.taskDispatchReceipt).toEqual(
    f.candidate.taskDispatchReceipt,
  );
  expect(start).not.toHaveBeenCalled();
});

it("renames a legacy checkout without TaskStore and then retires its unpublished join", async () => {
  const f = await joinedDispatchFixture();
  const readOutbox = vi
    .spyOn(taskStore.TaskStore, "readDispatchPublications")
    .mockImplementation(() => {
      throw new Error("Unreadable TaskStore");
    });
  const request = { project: "test", cwdRoot: f.worktreePath };
  const release = f.holdLock();
  try {
    await expect(
      f.service.renameBranch(f.homeId, { ...request, name: "renamed" }),
    ).resolves.toMatchObject({ branch: "renamed" });
    expect(readOutbox).not.toHaveBeenCalled();
    await expect(f.internal.publishTaskDispatch(f.publication)).rejects.toMatchObject({
      payload: { code: "task_store_busy" },
    });
  } finally {
    release();
    readOutbox.mockRestore();
  }
  expect(f.outbox()).toEqual(f.publication);
  const restarted = f.fresh();
  const recovery = restarted as unknown as RecoveryInternals;
  const start = vi.spyOn(recovery, "startBackgroundSpawn").mockResolvedValue(undefined);
  await restarted.initializeTaskDispatch(f.authority);
  await restarted.settleBackgroundSpawns();
  expect(f.outbox()).toBeNull();
  expect(f.attempt()?.state).toBe("finished");
  expect(readSession(f.dataDir, f.candidate.id)).toBeNull();
  expect(readSession(f.dataDir, f.homeId)?.branch).toBe("renamed");
  expect(taskStore.TaskStore.readWorktreeHomeRows(f.dataDir)).toMatchObject([{ homeId: f.homeId }]);
  expect(start).not.toHaveBeenCalled();
});

it("keeps an already published spawning join protected by legacy branch rename", async () => {
  const f = await joinedDispatchFixture();
  publishTaskDispatchSession(f.dataDir, f.candidate, () => undefined);
  const request = { project: "test", cwdRoot: f.worktreePath, name: "renamed" };
  await expect(f.service.renameBranch(f.homeId, request)).rejects.toMatchObject({
    statusCode: 409,
    message: "Another workspace reserves this checkout",
  });
  expect(readSession(f.dataDir, f.homeId)?.branch).toBe("joined");
  expect(f.outbox()).toEqual(f.publication);
});

it("restarts an acknowledged join only on its original checkout", async () => {
  const f = await joinedDispatchFixture();
  const { candidate, homeId, publication, worktreePath } = f;
  publishTaskDispatchSession(f.dataDir, candidate, () => undefined);
  await withWorkspaceGitLock(f.dir, async () => {
    await expect(f.internal.publishTaskDispatch(publication)).rejects.toThrow(
      "Workspace Git metadata is busy",
    );
    expect(f.outbox()).toBeNull();
  });
  expect(f.outbox()).toBeNull();
  const missing = join(f.dir, "moved-checkout");
  renameSync(worktreePath, missing);
  const restarted = f.fresh();
  const recovery = restarted as unknown as RecoveryInternals;
  const start = vi.spyOn(recovery, "startBackgroundSpawn").mockResolvedValue(undefined);
  const recoveryEvents = bindEvents(restarted);
  await restarted.initializeTaskDispatch(f.authority);
  await restarted.settleBackgroundSpawns();
  recovery.protectDurableSpawns();
  await recovery.recoverDurableSpawns();
  expect(start).not.toHaveBeenCalled();
  expect(readSession(f.dataDir, f.current.id)?.taskDispatchReceipt).toEqual(
    candidate.taskDispatchReceipt,
  );
  expect(f.attempt()).toMatchObject({ state: "owned", sessionId: f.current.id });
  expect(taskStore.TaskStore.readWorktreeHomeRows(f.dataDir)).toMatchObject([{ homeId }]);
  renameSync(missing, worktreePath);
  await recovery.recoverDurableSpawns();
  expect(
    start,
    JSON.stringify(
      recoveryEvents.mock.calls.filter(([event]) => event === "task.queue.publication_held"),
    ),
  ).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ sessionId: f.current.id, reuseWorkspacePath: worktreePath }),
  );
});

it("releases a budget-limited dispatch before any pane exists and records its departure once", async () => {
  const f = await dispatchProducerFixture("owned", "dispatch-stage");
  vi.spyOn(f.internal, "tokenBudgetActivationError").mockReturnValue(new Error("quota exhausted"));
  expect(f.internal.holdBudgetLimitedLaunch(f.current)?.status).toBe("budget_limited");
  runTaskTransaction(taskStore, f.dataDir, (tx) => {
    expect(
      tx.db.prepare("SELECT state FROM task_queue_attempts WHERE run_id = ?").get(f.runId)?.state,
    ).toBe("finished");
    expect(tx.listJournal("test", "1", { after: 0, limit: 10 })).toMatchObject([
      { kind: "session_left", sessionId: f.current.id, details: { status: "spawn_failed" } },
    ]);
  });
});

const request: SpawnSessionRequest = {
  project: "test",
  prompt: "ship it",
  overrides: { worktree: false },
};

function failAfterPlaceholder(service: SessionService): void {
  vi.spyOn(
    service as unknown as { prepareSessionTools(): string },
    "prepareSessionTools",
  ).mockImplementation(() => {
    throw new Error("boom");
  });
}

function bindEvents(service: SessionService) {
  return vi.spyOn(
    service as unknown as { logEvent(event: string, entry: Record<string, unknown>): void },
    "logEvent",
  );
}

function bindFailures(spy: ReturnType<typeof bindEvents>) {
  return spy.mock.calls.filter(([event]) => event === "session.task.bind_failed");
}

describe("spawn binding", () => {
  it("S1 a foreground spawn failing after its placeholder keeps the task on the errored record", async () => {
    const f = fixture();
    const service = f.fresh();
    failAfterPlaceholder(service);
    await expect(
      service.spawnFromRequest({ ...request, idempotencyKey: "k" }, "foreground"),
    ).rejects.toThrow("boom");
    const [created] = listSessions(f.dataDir);
    expect(created).toMatchObject({ status: "errored" });
    expect(f.raw("test", created?.id as string).taskId).toBe("1");
    expect(f.tasks()[0]?.title).toBe("ship it");
    await expect(
      service.spawnFromRequest({ ...request, idempotencyKey: "k" }, "foreground"),
    ).resolves.toMatchObject({ id: created?.id, replayed: true });
    expect(f.tasks()).toHaveLength(1);
  });

  it("S2 a background spawn failing after its placeholder keeps the task on the failed record", async () => {
    const f = fixture();
    const service = f.fresh();
    vi.spyOn(service as unknown as { logUserInput(): void }, "logUserInput").mockImplementation(
      () => {
        throw new Error("boom");
      },
    );
    await expect(service.spawnFromRequest(request, "background")).rejects.toThrow("boom");
    const [created] = listSessions(f.dataDir);
    expect(created).toMatchObject({ status: "errored" });
    expect(f.raw("test", created?.id as string).taskId).toBe("1");
    expect(f.tasks()).toHaveLength(1);
  });

  it("S2b a busy store rejects a background spawn before any record write and the retry binds once", async () => {
    const f = fixture();
    const service = f.fresh();
    const release = f.holdLock();
    const before = f.listing();
    const failure: unknown = await service
      .spawnFromRequest({ ...request, idempotencyKey: "k" }, "background")
      .catch((error: unknown) => error);
    release();
    expect(failure).toBeInstanceOf(TaskError);
    expect((failure as TaskError).statusCode).toBe(503);
    // Pre-placeholder spawn state (counters, preflight batch, log dir) may exist; no record,
    // ledger or workspace state may.
    expect(f.listing().filter((name) => /^sessions\/test\/|^workspaces|todo/.test(name))).toEqual(
      before.filter((name) => /^sessions\/test\/|^workspaces|todo/.test(name)),
    );
    expect(listSessions(f.dataDir)).toHaveLength(0);

    vi.spyOn(service as unknown as { logUserInput(): void }, "logUserInput").mockImplementation(
      () => {
        throw new Error("boom");
      },
    );
    await expect(
      service.spawnFromRequest({ ...request, idempotencyKey: "k" }, "background"),
    ).rejects.toThrow("boom");
    expect(listSessions(f.dataDir)).toHaveLength(1);
    expect(f.tasks()).toHaveLength(1);
  });

  it("S2e a busy store on a background spawn revokes the managed authorization and frees the preflight batch", async () => {
    const f = fixture();
    const service = f.fresh();
    const internals = service as unknown as {
      prepareSessionAuthorization(): Promise<unknown>;
      revokeManagedAuthorization(sessionId: string, registration: unknown): Promise<void>;
    };
    vi.spyOn(internals, "prepareSessionAuthorization").mockResolvedValueOnce({
      endpoint: "http://127.0.0.1:1",
      token: "t",
    });
    const revoke = vi.spyOn(internals, "revokeManagedAuthorization").mockResolvedValue();
    const { preflightBatchId } = await service.createPreflightBatch("test");
    const release = f.holdLock();
    const failure: unknown = await service
      .spawnFromRequest({ ...request, preflightBatchId }, "background")
      .catch((error: unknown) => error);
    release();
    expect(failure).toBeInstanceOf(TaskError);
    expect(revoke).toHaveBeenCalledTimes(1);

    vi.spyOn(service as unknown as { logUserInput(): void }, "logUserInput").mockImplementation(
      () => {
        throw new Error("boom");
      },
    );
    await expect(
      service.spawnFromRequest({ ...request, preflightBatchId }, "background"),
    ).rejects.toThrow("boom");
  });

  it("S2f a busy store on a foreground spawn frees the preflight batch for a retry", async () => {
    const f = fixture();
    const service = f.fresh();
    const { preflightBatchId } = await service.createPreflightBatch("test");
    const release = f.holdLock();
    const failure: unknown = await service
      .spawnFromRequest({ ...request, preflightBatchId }, "foreground")
      .catch((error: unknown) => error);
    release();
    expect(failure).toBeInstanceOf(TaskError);

    failAfterPlaceholder(service);
    await expect(
      service.spawnFromRequest({ ...request, preflightBatchId }, "foreground"),
    ).rejects.toThrow("boom");
  });

  it("S2c a backlog take conflict binds nothing", async () => {
    const f = fixture();
    const service = f.fresh();
    await expect(
      service.spawnFromRequest(
        { ...request, backlogUrl: "https://example.com/backlog/1" },
        "background",
      ),
    ).rejects.toThrow();
    expect(f.tasks()).toHaveLength(0);
    expect(listSessions(f.dataDir)).toHaveLength(0);
  });

  it("S2d an invalid startup attachment binds nothing, foreground and background", async () => {
    const f = fixture();
    const service = f.fresh();
    for (const delivery of ["foreground", "background"] as const) {
      await expect(
        service.spawnFromRequest(
          { ...request, attachments: [{ name: "a.txt", data: "not base64!" }] },
          delivery,
        ),
      ).rejects.toThrow("Attachment data must be non-empty valid base64");
    }
    expect(f.tasks()).toHaveLength(0);
    expect(listSessions(f.dataDir)).toHaveLength(0);
  });

  it("S3 a desk sibling joins the bound task; a legacy desk gets one task seeded from its anchor", async () => {
    const f = fixture();
    const service = f.fresh();
    failAfterPlaceholder(service);
    writeSession(f.dataDir, f.legacy("test-aaaa", { originalTaskPrompt: "anchor task" }));
    await expect(
      service.spawn({ ...request, prompt: "sibling prompt", reuseWorkspaceSessionId: "test-aaaa" }),
    ).rejects.toThrow("boom");
    expect(f.tasks()).toHaveLength(1);
    expect(f.tasks()[0]?.title).toBe("anchor task");
    const sibling = listSessions(f.dataDir).find((record) => record.id !== "test-aaaa");
    expect(sibling?.taskId).toBe("1");
    expect((await service.get("test-aaaa")).taskId).toBe("1");

    await expect(
      service.spawn({ ...request, reuseWorkspaceSessionId: "test-aaaa" }),
    ).rejects.toThrow("boom");
    expect(f.tasks()).toHaveLength(1);
    expect(
      listSessions(f.dataDir)
        .filter((record) => record.id !== "test-aaaa")
        .map((record) => record.taskId),
    ).toEqual(["1", "1"]);
  });

  it("S4 an unknown taskId is a 404 and taskId with reuse a 400, before any record", async () => {
    const f = fixture();
    const service = f.fresh();
    failAfterPlaceholder(service);
    for (const delivery of ["foreground", "background"] as const) {
      const unknown: unknown = await service
        .spawnFromRequest({ ...request, taskId: "999" }, delivery)
        .catch((error: unknown) => error);
      expect(unknown).toBeInstanceOf(TaskError);
      expect((unknown as TaskError).statusCode).toBe(404);
      expect((unknown as TaskError).payload).toMatchObject({
        code: "task_not_found",
        project: "test",
        taskId: "999",
      });
      const invalid: unknown = await service
        .spawnFromRequest({ ...request, taskId: 5 as unknown as string }, delivery)
        .catch((error: unknown) => error);
      expect((invalid as TaskError).statusCode).toBe(400);
      const combined: unknown = await service
        .spawnFromRequest(
          { ...request, taskId: "1", reuseWorkspaceSessionId: "test-aaaa" },
          delivery,
        )
        .catch((error: unknown) => error);
      expect((combined as TaskError).statusCode).toBe(400);
    }
    expect(listSessions(f.dataDir)).toHaveLength(0);
    expect(f.tasks()).toHaveLength(0);
  });

  it("S4b a spawn naming an existing task joins it without changing the task", async () => {
    const f = fixture();
    f.seedTasks(1);
    const before = f.tasks()[0];
    const service = f.fresh();
    failAfterPlaceholder(service);
    await expect(service.spawn({ ...request, taskId: "1" })).rejects.toThrow("boom");
    expect(listSessions(f.dataDir)[0]?.taskId).toBe("1");
    expect(f.tasks()).toEqual([before]);
  });

  it("S5 respawn carries the source task, also for a legacy source", async () => {
    const f = fixture();
    const service = f.fresh();
    const { resolveRespawnRequest } = await import("../../src/session-service.js");
    expect(resolveRespawnRequest({ ...f.legacy("test-aaaa"), taskId: "4" }).taskId).toBe("4");
    expect(resolveRespawnRequest(f.legacy("test-aaaa")).taskId).toBeUndefined();

    writeSession(f.dataDir, f.legacy("test-bbbb", { status: "errored", error: "x" }));
    const spawn = vi.spyOn(service, "spawn").mockRejectedValue(new Error("stop"));
    await expect(service.respawn("test-bbbb")).rejects.toThrow("stop");
    expect(spawn.mock.calls[0]?.[0].taskId).toBe("1");
    expect(f.tasks()).toHaveLength(1);
    expect(f.raw("test", "test-bbbb").taskId).toBeUndefined();
  });

  it("S7 a replay with a different taskId is an idempotency conflict", async () => {
    const f = fixture();
    const service = f.fresh();
    failAfterPlaceholder(service);
    await expect(
      service.spawnFromRequest({ ...request, idempotencyKey: "k" }, "foreground"),
    ).rejects.toThrow("boom");
    await expect(
      service.spawnFromRequest({ ...request, idempotencyKey: "k", taskId: "1" }, "foreground"),
    ).rejects.toBeInstanceOf(IdempotencyKeyConflictError);
  });
});

describe("read backfill", () => {
  it("S6 get() binds one desk; list() binds nothing and shows taskId once bound", async () => {
    const f = fixture();
    const service = f.fresh();
    writeSession(f.dataDir, f.legacy("test-aaaa"));
    writeSession(f.dataDir, f.legacy("test-bbbb", { workspaceId: "test-aaaa" }));
    writeSession(f.dataDir, f.legacy("test-cccc"));
    const unbound = await service.list({ includeCompleted: true });
    expect(unbound).toHaveLength(3);
    expect(unbound.map((row) => row.taskId)).toEqual([undefined, undefined, undefined]);
    await service.list({ includeCompleted: true, view: "dashboard" });
    expect(f.tasks()).toHaveLength(0);
    expect((await service.get("test-bbbb")).taskId).toBe("1");
    expect(f.tasks()).toHaveLength(1);
    const listed = await service.list({ includeCompleted: true });
    expect(listed.map((row) => [row.id, row.taskId])).toEqual(
      expect.arrayContaining([
        ["test-aaaa", undefined],
        ["test-bbbb", "1"],
        ["test-cccc", undefined],
      ]),
    );
    expect(f.raw("test", "test-cccc").taskId).toBeUndefined();
  });

  it("S8 listSummary binds nothing and adds no taskId to the rows", async () => {
    const f = fixture();
    const service = f.fresh();
    writeSession(f.dataDir, f.legacy("test-aaaa"));
    const page = await service.listSummary(
      parseSessionSummaryQuery(new URLSearchParams({ scope: "all" })),
      [],
      new AbortController().signal,
    );
    expect(page.sessions).toHaveLength(1);
    expect(f.raw("test", "test-aaaa").taskId).toBeUndefined();
    expect(JSON.stringify(page)).not.toContain("taskId");
    expect(f.tasks()).toHaveLength(0);
  });
});

describe("startup sweep", () => {
  function legacyDesks(f: ReturnType<typeof fixture>, count: number, project = "test") {
    for (let n = 0; n < count; n += 1) {
      writeSession(f.dataDir, f.legacy(`${project}-${String(n).padStart(4, "0")}`, {}, project));
    }
  }
  const bindSpy = (service: SessionService) =>
    vi.spyOn(
      (
        service as unknown as {
          taskBinder: { bindRecords(...args: unknown[]): unknown };
        }
      ).taskBinder,
      "bindRecords",
    );

  it("K0 neither the constructor nor startBackgroundLoops starts a sweep", async () => {
    const f = fixture();
    legacyDesks(f, 3);
    const service = f.fresh({ deferBackgroundLoops: false });
    service.startBackgroundLoops();
    await service.settleBackgroundSpawns();
    expect(f.tasks()).toHaveLength(0);
    expect(f.raw("test", "test-0000").taskId).toBeUndefined();
  });

  it("K1 binds in batches of 50 desks per project", async () => {
    const f = fixture(["test", "x"]);
    legacyDesks(f, 120);
    legacyDesks(f, 3, "x");
    const service = f.fresh();
    const spy = bindSpy(service);
    service.startTaskBindingSweep();
    await service.settleBackgroundSpawns();
    expect(f.tasks()).toHaveLength(120);
    expect(f.tasks("x")).toHaveLength(3);
    expect(listSessions(f.dataDir).every((record) => record.taskId)).toBe(true);
    expect(
      spy.mock.calls.map((call) => (call[0] as unknown[]).length).sort((a, b) => a - b),
    ).toEqual([3, 20, 50, 50]);
    expect(spy.mock.calls.every((call) => call[1] === "startup")).toBe(true);
  });

  it("K5 the start is not blocked: nothing is written before the call returns", async () => {
    const f = fixture();
    legacyDesks(f, 120);
    const service = f.fresh();
    service.startTaskBindingSweep();
    expect(f.tasks()).toHaveLength(0);
    await service.settleBackgroundSpawns();
    expect(f.tasks()).toHaveLength(120);
  });

  it("K2 a dispose after the first chunk stops the run; a new service finishes without duplicates", async () => {
    const f = fixture();
    legacyDesks(f, 120);
    const first = f.fresh();
    const spy = bindSpy(first);
    const original = spy.getMockImplementation();
    spy.mockImplementation(function (this: unknown, ...args: unknown[]) {
      const result = (original ?? Reflect.get(Object.getPrototypeOf(this), "bindRecords")).apply(
        this,
        args,
      );
      first.dispose();
      return result;
    });
    first.startTaskBindingSweep();
    await first.settleBackgroundSpawns();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(listSessions(f.dataDir).filter((record) => record.taskId)).toHaveLength(50);

    const second = f.fresh();
    second.startTaskBindingSweep();
    await second.settleBackgroundSpawns();
    expect(f.tasks()).toHaveLength(120);
    expect(listSessions(f.dataDir).every((record) => record.taskId)).toBe(true);

    for (const record of listSessions(f.dataDir)) {
      const { taskId: _dropped, ...rest } = record;
      writeSession(f.dataDir, rest);
    }
    const third = f.fresh();
    third.startTaskBindingSweep();
    await third.settleBackgroundSpawns();
    expect(f.tasks()).toHaveLength(120);
  });

  it("K3 reads and a reuse spawn between chunks create one task per desk", async () => {
    const f = fixture();
    legacyDesks(f, 120);
    writeSession(f.dataDir, f.legacy("test-sib0", { workspaceId: "test-0100" }));
    const service = f.fresh();
    failAfterPlaceholder(service);
    const spy = bindSpy(service);
    const original = spy.getMockImplementation();
    let injected = false;
    spy.mockImplementation(function (this: unknown, ...args: unknown[]) {
      const result = (original ?? Reflect.get(Object.getPrototypeOf(this), "bindRecords")).apply(
        this,
        args,
      );
      if (!injected) {
        injected = true;
        void service.get("test-sib0");
        void service.spawn({ ...request, reuseWorkspaceSessionId: "test-0110" }).catch(() => {});
      }
      return result;
    });
    service.startTaskBindingSweep();
    await service.settleBackgroundSpawns();
    await vi.waitFor(() =>
      expect(listSessions(f.dataDir).every((record) => record.taskId)).toBe(true),
    );
    const taskIds = new Map<string, Set<string>>();
    for (const record of listSessions(f.dataDir)) {
      const desk = record.workspaceId ?? record.id;
      taskIds.set(desk, (taskIds.get(desk) ?? new Set()).add(record.taskId as string));
    }
    expect([...taskIds.values()].every((ids) => ids.size === 1)).toBe(true);
    expect(f.tasks()).toHaveLength(120);
  });

  it("K4 a busy store logs one startup failure and ends the run; the next start binds", async () => {
    const f = fixture();
    legacyDesks(f, 120);
    const service = f.fresh();
    const events = bindEvents(service);
    const spy = bindSpy(service);
    const release = f.holdLock();
    service.startTaskBindingSweep();
    await service.settleBackgroundSpawns();
    expect(bindFailures(events)).toHaveLength(1);
    expect(bindFailures(events)[0]?.[1]).toMatchObject({ details: { trigger: "startup" } });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(listSessions(f.dataDir).some((record) => record.taskId)).toBe(false);
    release();

    const next = f.fresh();
    const nextEvents = bindEvents(next);
    next.startTaskBindingSweep();
    await next.settleBackgroundSpawns();
    expect(listSessions(f.dataDir).every((record) => record.taskId)).toBe(true);
    expect(bindFailures(nextEvents)).toHaveLength(0);
  });

  it("K4b a failing project logs once per start and does not block the others", async () => {
    const f = fixture(["test", "x"]);
    legacyDesks(f, 3, "x");
    legacyDesks(f, 3);
    f.seedTasks(0);
    runTaskTransaction(taskStore, f.dataDir, (tx) =>
      tx.db
        .prepare(
          "INSERT INTO tasks (project_id, id, revision, title) VALUES ('x', '999999999999999', 1, 'top')",
        )
        .run(),
    );
    for (let start = 0; start < 2; start += 1) {
      const service = f.fresh();
      const events = bindEvents(service);
      service.startTaskBindingSweep();
      await service.settleBackgroundSpawns();
      expect(bindFailures(events)).toHaveLength(1);
      expect(bindFailures(events)[0]?.[1]).toMatchObject({ projectId: "x" });
    }
    expect(listSessions(f.dataDir, ["test"]).every((record) => record.taskId)).toBe(true);
    expect(listSessions(f.dataDir, ["x"]).some((record) => record.taskId)).toBe(false);
  });

  it("K8 an unexpected sweep rejection is logged once and the run settles", async () => {
    const f = fixture();
    legacyDesks(f, 2);
    const service = f.fresh();
    const events = bindEvents(service);
    vi.mocked(listSessions).mockImplementationOnce(() => {
      throw new Error("list exploded");
    });
    service.startTaskBindingSweep();
    await service.settleBackgroundSpawns();
    expect(bindFailures(events)).toHaveLength(1);
    expect(bindFailures(events)[0]?.[1]).toMatchObject({
      details: { trigger: "startup", error: "list exploded" },
    });
  });

  it("K6 the sweep takes no admission reservation", async () => {
    const f = fixture();
    legacyDesks(f, 60);
    const service = f.fresh();
    const reserve = vi.spyOn(
      service as unknown as { tryReserveSpawnAdmission(): unknown },
      "tryReserveSpawnAdmission",
    );
    service.startTaskBindingSweep();
    await service.settleBackgroundSpawns();
    expect(reserve).not.toHaveBeenCalled();
  });

  it("K7 a dataDir rebind stops the run: nothing is written to the old directory after chunk 1", async () => {
    const f = fixture();
    legacyDesks(f, 120);
    const service = f.fresh();
    const spy = bindSpy(service);
    const original = spy.getMockImplementation();
    spy.mockImplementation(function (this: unknown, ...args: unknown[]) {
      const result = (original ?? Reflect.get(Object.getPrototypeOf(this), "bindRecords")).apply(
        this,
        args,
      );
      const config = (service as unknown as { config: { dataDir: string } }).config;
      (service as unknown as { config: unknown }).config = {
        ...config,
        dataDir: join(f.dir, "other-data"),
      };
      return result;
    });
    service.startTaskBindingSweep();
    await service.settleBackgroundSpawns();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(listSessions(f.dataDir).filter((record) => record.taskId)).toHaveLength(50);
  });
});

describe("session env", () => {
  it("S9 SPUR_TASK is always set, the bound id or empty, and agent env cannot override it", async () => {
    const { _sessionEnvBaseForTests } = await import("../../src/session-service.js");
    const args = {
      agent: "claude" as const,
      projectId: "test",
      sessionId: "test-aaaa",
      artifactsSessionId: "test-aaaa",
      dataDir: join(tmpdir(), "spur-task-env-unused"),
      repoPath: "/tmp/repo",
      symlinks: [],
      extraEnv: { SPUR_TASK: "9" },
    };
    expect(_sessionEnvBaseForTests({ ...args, taskId: "7" })["SPUR_TASK"]).toBe("7");
    expect(_sessionEnvBaseForTests(args)["SPUR_TASK"]).toBe("");
  });
});
