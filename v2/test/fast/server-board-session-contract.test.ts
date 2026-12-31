import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as AgentProcesses from "../../src/agent-processes.js";
import { publishTaskDispatchSession, readSession, writeSession } from "../../src/metadata.js";
import type * as ProcessTree from "../../src/process-tree.js";
import type * as RuntimeTmux from "../../src/runtime-tmux.js";
import { startServer } from "../../src/server.js";
import { SessionService } from "../../src/session-service.js";
import { SessionTaskBinder } from "../../src/session-tasks.js";
import type * as Playwright from "../../src/sidecars/playwright.js";
import {
  insertTaskDispatchPublication,
  TASK_DISPATCH_BIRTH_PREFIX,
} from "../../src/task-queue-store.js";
import { TaskStore } from "../../src/task-store.js";
import type {
  SessionRecord,
  SessionTransitionsResponse,
  TaskDispatchReceipt,
} from "../../src/types.js";
import { startOnFreePort } from "../helpers/common.js";

vi.mock("../../src/runtime-tmux.js", async (importOriginal) => ({
  ...(await importOriginal<typeof RuntimeTmux>()),
  listTmuxSessionNames: async () => new Set<string>(),
  getTmuxSessionPresence: async () => ({ present: false, unresponsive: false }),
  readTmuxServerPid: async () => ({ status: "absent" }),
  killTmuxSession: async () => false,
}));

vi.mock("../../src/sidecars/playwright.js", async (importOriginal) => ({
  ...(await importOriginal<typeof Playwright>()),
  sweepLeakedPlaywright: async () => 0,
}));

vi.mock("../../src/agent-processes.js", async (importOriginal) => ({
  ...(await importOriginal<typeof AgentProcesses>()),
  listDetachedSessionOwners: async () => ({ status: "ok", sessionIds: [] }),
}));

vi.mock("../../src/process-tree.js", async (importOriginal) => ({
  ...(await importOriginal<typeof ProcessTree>()),
  snapshotProcesses: async () => ({ status: "ok", processes: [] }),
}));

const links = [
  { label: "board-worker", url: "https://github.com/example/project/issues/17" },
  { label: "pr", url: "https://github.com/example/project/pull/42" },
];
const isoUtc = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/;
const openServers = new Set<Awaited<ReturnType<typeof startServer>>>();
const fixtureRoots: string[] = [];

beforeEach(() => {
  // Metadata and HTTP reads drive observation. No periodic runtime work should race the fixture.
  vi.spyOn(SessionService.prototype, "startBackgroundLoops").mockImplementation(() => {});
});

afterEach(async () => {
  try {
    await Promise.all([...openServers].map((server) => server.stop()));
  } finally {
    openServers.clear();
    vi.restoreAllMocks();
    await Promise.all(
      fixtureRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
    );
  }
});

async function newFixtureRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "spur-board-contract-"));
  fixtureRoots.push(root);
  return root;
}

async function startFixture(root: string) {
  const path = join(root, "repo");
  const dataDir = join(root, "data");
  const configPath = join(root, "config.yaml");
  await mkdir(path, { recursive: true });
  const { server, port } = await startOnFreePort(
    (_port, config) => startServer(config, { info: () => {}, warn: () => {} }),
    async (port) => {
      await writeFile(
        configPath,
        JSON.stringify({
          server: { host: "127.0.0.1", port },
          tmux: { socketName: basename(root) },
          dataDir,
          worktreeDir: join(root, "worktrees"),
          projects: { demo: { path } },
        }),
      );
      return configPath;
    },
  );
  openServers.add(server);
  return {
    dataDir,
    async registerQueued(record: SessionRecord) {
      const runtime = server as unknown as {
        registerDurableSpawn(record: SessionRecord): void;
        refreshDashboardCacheEntry(record: SessionRecord): Promise<void>;
      };
      runtime.registerDurableSpawn(record);
      await runtime.refreshDashboardCacheEntry(record);
    },
    request: (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${port}${path}`, init),
    write(id: string, status: SessionRecord["status"], overrides?: Partial<SessionRecord>) {
      const at = new Date().toISOString();
      writeSession(dataDir, {
        id,
        project: "demo",
        agent: "claude",
        prompt: "Board contract fixture",
        branch: "feature/board-fixture",
        worktree: false,
        worktreePath: path,
        tmuxSession: id,
        launchCommand: "",
        status,
        createdAt: at,
        updatedAt: at,
        slots: { links },
        ...overrides,
      });
    },
    async stop() {
      await server.stop();
      openServers.delete(server);
    },
  };
}

async function json<T = unknown>(response: Response, status = 200): Promise<T> {
  const body: unknown = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(status);
  return body as T;
}

async function preparePrivateDispatch(
  dataDir: string,
  record: SessionRecord & { taskDispatchReceipt: TaskDispatchReceipt },
): Promise<() => void> {
  const { runId, project, taskId, sessionId, plan } = record.taskDispatchReceipt;
  const agentId = "worker";
  const binder = new SessionTaskBinder(
    () => dataDir,
    () => {},
  );
  await binder.ready();
  const store = new TaskStore(dataDir);
  try {
    store.transaction((tx) => {
      const agent = tx.getAgent(project, agentId);
      if (!agent) throw new Error("Missing dispatch fixture agent");
      tx.insertRun({
        projectId: project,
        runId,
        taskId,
        agentId,
        agentRevision: agent.revision,
        sessionId: null,
        fromStatus: "backlog",
        onDoneTo: null,
        requestKey: null,
        createdAt: record.createdAt,
        onDoneConsumedAt: null,
      });
      const occurrence = tx.db
        .prepare(
          `INSERT INTO task_queue_occurrences
           (project_id, task_id, phase, generation, rule_id, edge, status_generation, due_at, root, state)
           VALUES (?, ?, 'live', 1, 'fixture', 'create:0', 0, 0, 'fixture-root', 'taken')`,
        )
        .run(project, taskId);
      tx.db
        .prepare(
          `INSERT INTO task_queue_attempts
           (run_id, occurrence_id, project_id, task_id, epoch, rule_id, root, task_status,
            agent_id, owner, request, state)
           VALUES (?, ?, ?, ?, 1, 'fixture', 'fixture-root', 'backlog', ?, 'owner', ?, 'prepared')`,
        )
        .run(
          runId,
          occurrence.lastInsertRowid,
          project,
          taskId,
          agentId,
          JSON.stringify({ agent, prompt: record.prompt }),
        );
    });
  } finally {
    store.close();
  }
  return () =>
    binder.dispatchTransaction((tx) => {
      binder.bindExistingPlaceholder(tx, record, taskId, {
        observed: plan.observed,
        home: plan.homeId,
      });
      expect(tx.setRunSession(project, runId, sessionId)).toBe(true);
      tx.db
        .prepare("UPDATE task_queue_attempts SET state = 'owned', session_id = ? WHERE run_id = ?")
        .run(sessionId, runId);
      insertTaskDispatchPublication(tx, {
        runId,
        project,
        taskId,
        sessionId,
        fresh: plan.kind === "fresh",
        envelope: JSON.stringify(record),
      });
    });
}

describe("Board HTTP session contract", () => {
  it("preserves the snapshot and distinguishes terminal details from missing IDs", async () => {
    const fixture = await startFixture(await newFixtureRoot());
    fixture.write("demo-parked", "stopped", { stopReason: "stale_timeout" });
    fixture.write("demo-done", "completed", { terminalSlotsCaptured: true });
    fixture.write("demo-killed", "killed", { terminalSlotsCaptured: true });

    const response = await fixture.request("/sessions");
    const snapshot = await json(response);
    const info = await json<{ lifecycleInstanceId: string }>(await fixture.request("/info"));
    expect(response.headers.get("x-spur-lifecycle-instance-id")).toEqual(expect.any(String));
    expect(response.headers.get("x-spur-lifecycle-instance-id")).toBe(info.lifecycleInstanceId);
    const parked = {
      id: "demo-parked",
      project: "demo",
      branch: "feature/board-fixture",
      status: "stopped",
      state: "stale",
      stopReason: "stale_timeout",
      lastActivityAt: expect.stringMatching(isoUtc),
      slots: { links },
    };
    expect(snapshot).toMatchObject([parked]);
    expect(await json(await fixture.request("/sessions/demo-parked"))).toMatchObject(parked);
    for (const [id, status] of [
      ["demo-done", "completed"],
      ["demo-killed", "killed"],
    ]) {
      expect(await json(await fixture.request(`/sessions/${id}`))).toMatchObject({
        id,
        project: "demo",
        status,
        slots: { links },
      });
    }
    expect(await json(await fixture.request("/sessions/demo-missing"), 404)).toMatchObject({
      error: expect.any(String),
    });
  });

  it("pages exclusive durable cursors with event-time links and rejects a foreign cursor", async () => {
    const root = await newFixtureRoot();
    let fixture = await startFixture(root);
    const poll = (since?: string, limit = 1000) => {
      const query = new URLSearchParams({ kinds: "status,state", limit: String(limit) });
      if (since !== undefined) query.set("since", since);
      return fixture.request(`/sessions/transitions?${query}`);
    };
    const initial = await json<SessionTransitionsResponse>(await poll());
    expect(initial).toMatchObject({ entries: [], hasMore: false });
    expect(initial.nextCursor).toEqual(expect.any(String));
    fixture.write("demo-edge", "stopped");
    fixture.write("demo-edge", "killed", { terminalSlotsCaptured: true });

    const first = await json<SessionTransitionsResponse>(await poll(initial.nextCursor, 1));
    expect(first.entries).toHaveLength(1);
    expect(first.hasMore).toBe(true);
    const envelope = {
      cursor: expect.stringMatching(/.+/),
      sessionId: "demo-edge",
      project: "demo",
      at: expect.stringMatching(isoUtc),
      links,
    };
    expect(first.entries[0]).toMatchObject({
      ...envelope,
      kind: "status",
      from: null,
      to: "stopped",
    });
    const next = await json<SessionTransitionsResponse>(await poll(first.nextCursor));
    expect(next.hasMore).toBe(false);
    expect(next.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ...envelope, kind: "status", from: "stopped", to: "killed" }),
        expect.objectContaining({ ...envelope, kind: "state", from: "stopped", to: "killed" }),
      ]),
    );
    const cursors = [...first.entries, ...next.entries].map((entry) => entry.cursor);
    expect(new Set(cursors).size).toBe(cursors.length);

    const edited = [{ label: "board-worker", url: "https://github.com/example/project/issues/18" }];
    fixture.write("demo-edge", "killed", { slots: { links: edited }, terminalSlotsCaptured: true });
    expect(await json(await fixture.request("/sessions/demo-edge"))).toMatchObject({
      slots: { links: edited },
    });
    await fixture.stop();
    fixture = await startFixture(root);
    expect(await json(await poll(initial.nextCursor, 1))).toEqual(first);
    expect(await json(await poll(next.nextCursor))).toEqual({
      entries: [],
      nextCursor: next.nextCursor,
      hasMore: false,
    });

    await fixture.stop();
    fixture = await startFixture(await newFixtureRoot());
    expect(await json(await poll(next.nextCursor), 400)).toMatchObject({
      error: "Invalid or foreign transitions cursor",
    });
  });

  it("queues a bare doorbell on a spawning placeholder and refuses missing and terminal targets", async () => {
    const fixture = await startFixture(await newFixtureRoot());
    fixture.write("demo-spawning", "spawning");
    fixture.write("demo-done", "completed");
    const message = "Please take the turn (N17-1)";
    const send = (id: string) =>
      fixture.request(`/sessions/${id}/send`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message }),
      });

    expect(readSession(fixture.dataDir, "demo-spawning")?.status).toBe("spawning");
    await json(await send("demo-spawning"));
    const queued = { id: "demo-spawning", queuedMessages: { messages: [message] } };
    expect(readSession(fixture.dataDir, "demo-spawning")).toMatchObject(queued);
    expect(await json(await fixture.request("/sessions/demo-spawning"))).toMatchObject(queued);
    expect(await json(await fixture.request("/sessions"))).toMatchObject([queued]);
    expect(await json(await send("spur-board-doctor-probe"), 404)).toMatchObject({
      error: expect.stringMatching(/^Session not found/),
    });
    expect(await json(await send("demo-done"), 409)).toMatchObject({ error: expect.any(String) });
    expect(readSession(fixture.dataDir, "demo-done")).not.toHaveProperty("queuedMessages");
  });

  it("keeps a private dispatch invisible and preserves published Session operations during store contention", async () => {
    const root = await newFixtureRoot();
    const fixture = await startFixture(root);
    const requestBody = (method: "POST" | "PUT", body: object): RequestInit => ({
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const { task } = await json<{ task: { id: string } }>(
      await fixture.request("/tasks", requestBody("POST", { project: "demo", title: "Dispatch" })),
      201,
    );
    await json(
      await fixture.request(
        "/tasks/demo/agents/worker",
        requestBody("PUT", {
          expectedRevision: 0,
          name: "Worker",
          runtime: "claude",
          prompt: "Work on dispatch",
        }),
      ),
      201,
    );
    const id = "demo-dispatch";
    const control = "demo-ordinary";
    const missing = "demo-missing";
    const runId = "0a3f552b-d42e-4fe5-9415-0188375897e4";
    const at = new Date().toISOString();
    const request = {
      project: "demo",
      taskId: task.id,
      agent: "claude",
      prompt: "Work on dispatch",
    } as const;
    const candidate: SessionRecord & { taskDispatchReceipt: TaskDispatchReceipt } = {
      ...request,
      id,
      workspaceId: id,
      triggerBirthKey: `${TASK_DISPATCH_BIRTH_PREFIX}${runId}`,
      triggerBirthRequest: request,
      taskDispatchReceipt: {
        runId,
        project: "demo",
        taskId: task.id,
        sessionId: id,
        plan: { kind: "fresh", observed: null, homeId: id, branch: id },
      },
      spawnReceipt: { version: 1, acceptedAt: at },
      spawnIntent: {
        version: 1,
        phase: "queued",
        request,
        defaultBranch: "main",
        preflightBatchId: "fixture-batch",
        startupAttachments: [],
        launchSelection: {},
        submission: { state: "pending" },
      },
      branch: id,
      worktree: true,
      worktreePath: join(root, "worktrees", "demo", id),
      tmuxSession: id,
      launchCommand: "",
      status: "spawning",
      createdAt: at,
      updatedAt: at,
    };
    const callSession = (id: string, suffix = "", body?: object) =>
      fixture.request(`/sessions/${id}${suffix}`, body && requestBody("POST", body));
    const operations = [
      ["", undefined],
      ["/send", { message: "Queued operator input" }],
      ["/restore", {}],
      ["/handoff", { agent: "claude" }],
    ] as const;
    const assertPrivate = async () => {
      expect(readSession(fixture.dataDir, id)).toBeNull();
      for (const [suffix, body] of operations) {
        const baseline = await json<{ error: string }>(
          await callSession(missing, suffix, body),
          404,
        );
        expect(await json(await callSession(id, suffix, body), 404)).toEqual({
          ...baseline,
          error: baseline.error.replace(missing, id),
        });
      }
      expect(await json(await callSession(id, "/logs"))).toEqual([]);
      expect(await json(await fixture.request("/sessions?includeCompleted=1"))).toEqual([]);
      expect(await json(await fixture.request("/sessions?view=dashboard"))).toEqual([]);
    };
    const accept = await preparePrivateDispatch(fixture.dataDir, candidate);
    await assertPrivate();
    accept();
    await assertPrivate();

    const published = publishTaskDispatchSession(fixture.dataDir, candidate, () => {});
    expect(published.kind).toBe("created");
    await fixture.registerQueued(published.record);
    const {
      taskDispatchReceipt: _receipt,
      triggerBirthKey: _key,
      triggerBirthRequest: _birth,
      ...ordinary
    } = candidate;
    const ordinaryQueued = {
      ...ordinary,
      id: control,
      tmuxSession: control,
      workspaceId: control,
      branch: control,
      worktreePath: join(root, "worktrees", "demo", control),
    };
    fixture.write(control, "spawning", ordinaryQueued);
    await fixture.registerQueued(ordinaryQueued);
    const lock = new DatabaseSync(join(fixture.dataDir, "tasks.sqlite"));
    try {
      lock.exec("BEGIN IMMEDIATE");
      expect(await json(await fixture.request("/tasks?project=demo"), 503)).toMatchObject({
        code: "task_store_busy",
      });
      expect(await json(await callSession(id))).toMatchObject({
        id,
        project: "demo",
        taskId: task.id,
        status: "spawning",
      });
      for (const suffix of ["", "?view=dashboard"]) {
        const rows = await json<{ id: string }[]>(await fixture.request(`/sessions${suffix}`));
        expect(rows.filter((row) => row.id === id)).toEqual([
          expect.objectContaining({ id, project: "demo", taskId: task.id, status: "spawning" }),
        ]);
        expect(rows.find((row) => row.id === id)).not.toHaveProperty("taskDispatchReceipt");
      }
      expect(await json(await callSession(id))).not.toHaveProperty("taskDispatchReceipt");
      const message = "Queued operator input";
      for (const target of [control, id]) {
        expect(await json(await callSession(target, "/send", { message }))).toMatchObject({
          id: target,
          status: "spawning",
          queuedMessages: { messages: [message] },
        });
        expect(
          await json(await callSession(target, "/restore", { restart: true }), 409),
        ).toMatchObject({
          code: "session_not_restorable",
          reason: `Session ${target} is not running`,
        });
        expect(await json(await callSession(target, "/handoff", { agent: "claude" }), 500)).toEqual(
          { error: `Session ${target} has no reusable workspace for handoff` },
        );
      }
      const normalRestore = await json<{ reason: string; availableActions: string[] }>(
        await callSession(control, "/restore", {}),
        409,
      );
      expect(await json(await callSession(id, "/restore", {}), 409)).toMatchObject({
        code: "session_not_restorable",
        reason: normalRestore.reason.replace(control, id),
        availableActions: normalRestore.availableActions,
      });
      expect(readSession(fixture.dataDir, id)).toMatchObject({
        taskDispatchReceipt: candidate.taskDispatchReceipt,
        queuedMessages: { messages: [message] },
      });
    } finally {
      lock.close();
    }
  });
});
