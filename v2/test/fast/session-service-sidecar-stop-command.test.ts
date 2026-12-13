import {
  resetSessionServiceHarness,
  disposeSessionServiceHarness,
  baseConfig,
  loadConfigMock,
  loadSessionServiceModule,
  createSessionStore,
  runningSession,
  mockClaudeJsonlState,
  logSpurEventMock,
  sidecarTmuxAliveMock,
  tmuxPaneDeadMock,
  findProjectConfigPathInDirectoryMock,
  loadProjectConfigMock,
  getSidecarTmuxPresenceMock,
  getTmuxPanePresenceMock,
  isHostPortFreeMock,
  getTmuxSessionActivityMock,
  isProcessRunningInTmuxMock,
  killTmuxSessionMock,
  createTmuxSidecarSessionMock,
  workspaceExistsMock,
  snapshotProcessesMock,
  snapshotListenersMock,
  reserveNextSessionIdMock,
} from "../helpers/session-service-harness.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import type * as reapModule from "../../src/sidecars/reap.js";
import type { ProjectConfig, SessionRecord, SidecarProcessIdentity } from "../../src/types.js";

const { runScriptProcessMock } = vi.hoisted(() => ({ runScriptProcessMock: vi.fn() }));
vi.mock("../../src/event-sources/script-process.js", () => ({
  runScriptProcess: runScriptProcessMock,
}));

const INHERITED_DAEMON_KEYS = [
  "SPUR_SESSION_TOOL_DIR",
  "SPUR_SLOT_COMMAND",
  "SPUR_TODO_COMMAND",
  "SPUR_SNAPSHOT_COMMAND",
  "SPUR_STATUS_COMMAND",
  "SPUR_AGENT_STATE_COMMAND",
  "SPUR_SIDECAR_DEPTH",
];

const OK = { status: "ok", stdout: "", durationMs: 5, stderrTail: "" } as const;

beforeEach(async () => {
  await resetSessionServiceHarness(() => []);
  mockClaudeJsonlState("waiting");
  runScriptProcessMock.mockReset().mockResolvedValue(OK);
  // A daemon started from a Spur session or sidecar carries these in its own env.
  for (const key of INHERITED_DAEMON_KEYS) vi.stubEnv(key, "/daemon/value");
});

afterEach(async () => {
  await disposeSessionServiceHarness();
  vi.unstubAllEnvs();
});

interface Internals {
  runDashboardCacheTick(): Promise<void>;
  resolveProjectForSession(session: SessionRecord): ProjectConfig | undefined;
  executeSidecarReapPlan(
    plan: {
      reap: { ownerId: string; sidecarName: string; tmuxName: string; reason: string }[];
      warn: never[];
      keep: never[];
    },
    context: Map<
      string,
      { identity: SidecarProcessIdentity | undefined; workspaceRuntime: undefined }
    >,
  ): Promise<void>;
  workspaceRetainsResources(session: SessionRecord): Promise<boolean>;
  teardownSessionSidecars(session: SessionRecord): Promise<void>;
  reapSidecarEntryLocked(entry: { ownerId: string }, ...rest: unknown[]): Promise<void>;
  collectAndExecuteSidecarReapPass(...args: unknown[]): Promise<unknown>;
  runSidecarReaper(): Promise<void>;
  pollAttentionStates(baseline: boolean): Promise<void>;
  attentionStates: Map<string, string>;
}

// Far from any live process start time, so no real pid can match it.
const IDENTITY: SidecarProcessIdentity = { pid: 100, pgid: 100, starttime: 987_654_321 };
const PORTS = { web: { WEB_PORT: 4401 } };

function eventsNamed(name: string): {
  level?: string;
  sessionId?: string;
  projectId?: string;
  details?: Record<string, unknown>;
}[] {
  return logSpurEventMock.mock.calls
    .map(([, entry]) => entry)
    .filter((entry) => entry.event === name);
}

function eventNames(): string[] {
  return logSpurEventMock.mock.calls.map(([, entry]) => entry.event);
}

function firstCallOrder(mock: { mock: { invocationCallOrder: number[] } }): number {
  return mock.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY;
}

function stopEnv(): Record<string, string> {
  return (runScriptProcessMock.mock.calls[0]?.[0] as { env: Record<string, string> }).env;
}

async function fixture(
  options: {
    stopCommand?: string | undefined;
    members?: Partial<SessionRecord>[];
    owner?: Partial<SessionRecord>;
    // Separate workspaces (no desk relation) with the same sidecar.
    others?: Partial<SessionRecord>[];
    config?: Record<string, unknown>;
    // Adds a second sidecar "plain" without stopCommand to every workspace.
    plainSidecar?: boolean;
    // Takes the stopCommand from the session's own worktree spur.yaml, not the daemon config.
    worktreeConfigOnly?: boolean;
  } = {},
) {
  const stopCommand = "stopCommand" in options ? options.stopCommand : "compose-down";
  const names = options.plainSidecar ? ["web", "plain"] : ["web"];
  const procs = Object.fromEntries(names.map((name) => [name, IDENTITY]));
  const config = baseConfig();
  const webSidecar = {
    command: "run-web",
    autoStart: false,
    ...(stopCommand ? { stopCommand } : {}),
    env: { WEB_MODE: "dev" },
    ports: { http: { env: "WEB_PORT", start: 4400, end: 4409 } },
  };
  const { stopCommand: _worktreeOnly, ...webWithoutStop } = webSidecar;
  const sidecarsFor = (web: typeof webSidecar | typeof webWithoutStop) => ({
    web,
    ...(options.plainSidecar ? { plain: { command: "run-plain", autoStart: false } } : {}),
  });
  if (options.worktreeConfigOnly) {
    findProjectConfigPathInDirectoryMock.mockReturnValue("/tmp/spur-worktrees/api/api-1/spur.yaml");
    loadProjectConfigMock.mockReturnValue({
      projects: { api: { ...config.projects.api, sidecars: sidecarsFor(webSidecar) } },
    });
  }
  loadConfigMock.mockReturnValue({
    ...config,
    ...options.config,
    projects: {
      api: {
        ...config.projects.api,
        sidecars: sidecarsFor(options.worktreeConfigOnly ? webWithoutStop : webSidecar),
      },
    },
  });
  const owner = runningSession({
    id: "api-1",
    sidecarNames: names,
    sidecarProcs: procs,
    sidecarPorts: PORTS,
    ...options.owner,
  });
  const members = (options.members ?? []).map((member) =>
    runningSession({ id: "api-2", deskId: "api-1", sidecarNames: ["web"], ...member }),
  );
  const others = (options.others ?? []).map((other) =>
    runningSession({
      id: "api-3",
      sidecarNames: names,
      sidecarProcs: procs,
      sidecarPorts: PORTS,
      ...other,
    }),
  );
  const sessions = createSessionStore(owner, ...members, ...others);
  workspaceExistsMock.mockReturnValue(true);
  sidecarTmuxAliveMock.mockResolvedValue(true);
  tmuxPaneDeadMock.mockResolvedValue(true);
  createTmuxSidecarSessionMock.mockImplementation(async () => {
    tmuxPaneDeadMock.mockResolvedValue(false);
  });
  snapshotProcessesMock.mockResolvedValue({ ok: false, byPid: new Map(), byPgid: new Map() });
  snapshotListenersMock.mockResolvedValue({ ok: false });
  const reapActual = await import("../../src/sidecars/reap.js");
  vi.spyOn(reapActual as typeof reapModule, "readProcessStarttime").mockResolvedValue(
    IDENTITY.starttime,
  );
  const { SessionService } = await loadSessionServiceModule();
  const service = new SessionService("/tmp/spur.yaml", "2026-03-18T10:00:00.000Z", {
    deferBackgroundLoops: true,
  });
  const internals = service as unknown as Internals;
  const reapSpecs = (...specs: [ownerId: string, sidecarName: string][]) =>
    internals.executeSidecarReapPlan(
      {
        reap: specs.map(([ownerId, sidecarName]) => ({
          ownerId,
          sidecarName,
          tmuxName: `${ownerId}--${sidecarName}`,
          reason: "idle_ttl",
        })),
        warn: [],
        keep: [],
      },
      new Map(
        specs.map(([ownerId, sidecarName]) => [
          `${ownerId}--${sidecarName}`,
          { identity: IDENTITY, workspaceRuntime: undefined },
        ]),
      ),
    );
  const reap = (...ownerIds: string[]) =>
    reapSpecs(...ownerIds.map((id): [string, string] => [id, "web"]));
  // A stopCommand workspace's chain runs off the pass: wait for it too.
  const reap1 = async () => {
    await reap("api-1");
    await service.settleBackgroundSpawns();
  };
  return { service, sessions, internals, owner, reap, reap1, reapSpecs };
}

describe("sidecar stopCommand", () => {
  it("a: stop runs stopCommand before the pane kill", async () => {
    const { service } = await fixture();

    await service.stopSidecar("api-1", "web");

    expect(runScriptProcessMock).toHaveBeenCalledTimes(1);
    expect(runScriptProcessMock.mock.calls[0]?.[0]).toMatchObject({
      command: ["sh", "-lc", "compose-down"],
      cwd: "/tmp/spur-worktrees/api/api-1",
      timeoutMs: 30000,
      env: {
        WEB_PORT: "4401",
        WEB_MODE: "dev",
        SPUR_SIDECAR_NAME: "web",
        SPUR_SESSION: "api-1",
        SPUR_PROJECT: "api",
      },
    });
    const env = stopEnv();
    expect(env).toHaveProperty("SPUR_REAL_HOME");
    expect(env).toHaveProperty("SPUR_PROJECT_CONFIG_PATH");
    expect(env["SPUR_SESSION_WORK_DIR"]).toMatch(/\/\.spur-work$/);
    for (const key of INHERITED_DAEMON_KEYS) expect(env).not.toHaveProperty(key);
    expect(firstCallOrder(runScriptProcessMock)).toBeLessThan(firstCallOrder(killTmuxSessionMock));
  });

  it("b: stop of a dead pane with a recorded identity still runs stopCommand", async () => {
    const { service } = await fixture();
    sidecarTmuxAliveMock.mockResolvedValue(false);

    await service.stopSidecar("api-1", "web");

    expect(runScriptProcessMock).toHaveBeenCalledTimes(1);
  });

  it("c: a failed stopCommand logs warn and the kill still runs", async () => {
    const { service } = await fixture();
    runScriptProcessMock.mockResolvedValue({
      status: "failed",
      reason: "timeout",
      exitCode: null,
      signal: "SIGKILL",
      durationMs: 30000,
      stderrTail: "x",
    });

    await service.stopSidecar("api-1", "web");

    expect(killTmuxSessionMock).toHaveBeenCalled();
    const events = eventsNamed("session.sidecar.stop_command");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      level: "warn",
      details: { sidecarName: "web", status: "failed", reason: "timeout" },
    });
  });

  it("d: an ok stopCommand logs one info event", async () => {
    const { service } = await fixture();

    await service.stopSidecar("api-1", "web");

    const events = eventsNamed("session.sidecar.stop_command");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      level: "info",
      sessionId: "api-1",
      projectId: "api",
      details: { sidecarName: "web", status: "ok" },
    });
  });

  it("e: reap runs stopCommand before the kill and before the reaped event", async () => {
    const { internals, reap1 } = await fixture();
    vi.spyOn(internals, "workspaceRetainsResources").mockResolvedValue(false);

    await reap1();

    expect(runScriptProcessMock).toHaveBeenCalledTimes(1);
    expect(firstCallOrder(runScriptProcessMock)).toBeLessThan(firstCallOrder(killTmuxSessionMock));
    const names = eventNames();
    expect(names.indexOf("session.sidecar.stop_command")).toBeLessThan(
      names.indexOf("session.sidecar.reaped"),
    );
  });

  it("e2: reap of an exited pane with a recorded identity still runs stopCommand", async () => {
    const { internals, reap1 } = await fixture();
    vi.spyOn(internals, "workspaceRetainsResources").mockResolvedValue(false);
    sidecarTmuxAliveMock.mockResolvedValue(false);

    await reap1();

    expect(runScriptProcessMock).toHaveBeenCalledTimes(1);
    expect(eventNames()).toContain("session.sidecar.reaped");
  });

  it("f: session teardown runs stopCommand before signalling", async () => {
    const { internals, owner } = await fixture();

    await internals.teardownSessionSidecars(owner);

    expect(runScriptProcessMock).toHaveBeenCalledTimes(1);
    expect(firstCallOrder(runScriptProcessMock)).toBeLessThan(firstCallOrder(killTmuxSessionMock));
  });

  it("g: teardown takes ports from the session argument when the disk record released them", async () => {
    const { internals, owner, sessions } = await fixture();
    const { sidecarPorts: _released, ...released } = owner;
    sessions.set("api-1", released);

    await internals.teardownSessionSidecars({ ...released, sidecarPorts: PORTS });

    expect(stopEnv()["WEB_PORT"]).toBe("4401");
  });

  it("h: a retained desk-shared sidecar skips stopCommand on teardown", async () => {
    const { internals, owner } = await fixture({ members: [{ status: "running" }] });

    await internals.teardownSessionSidecars(owner);

    expect(runScriptProcessMock).not.toHaveBeenCalled();
  });

  describe("i: a sidecar without stopCommand behaves as on main", () => {
    const sidecarEvents = (): string[] =>
      eventNames().filter((name) => name.startsWith("session.sidecar."));

    it("stop", async () => {
      const { service } = await fixture({ stopCommand: undefined });
      await service.stopSidecar("api-1", "web");
      expect(sidecarEvents()).toEqual(["session.sidecar.stopped"]);
      expect(runScriptProcessMock).not.toHaveBeenCalled();
    });

    it("reap", async () => {
      const { internals, reap1 } = await fixture({ stopCommand: undefined });
      vi.spyOn(internals, "workspaceRetainsResources").mockResolvedValue(false);
      await reap1();
      expect(sidecarEvents()).toEqual(["session.sidecar.reaped"]);
      expect(runScriptProcessMock).not.toHaveBeenCalled();
    });

    it("teardown", async () => {
      const { internals, owner } = await fixture({ stopCommand: undefined });
      await internals.teardownSessionSidecars(owner);
      expect(killTmuxSessionMock).toHaveBeenCalled();
      expect(sidecarEvents()).toEqual([]);
      expect(runScriptProcessMock).not.toHaveBeenCalled();
    });
  });

  it("j: a never-started sidecar skips stopCommand on stop and teardown", async () => {
    const { service, internals, owner } = await fixture({
      owner: { sidecarProcs: {}, sidecarPorts: {} },
    });
    sidecarTmuxAliveMock.mockResolvedValue(false);

    await service.stopSidecar("api-1", "web");
    await internals.teardownSessionSidecars(owner);

    expect(runScriptProcessMock).not.toHaveBeenCalled();
  });

  it("j2: a live pane without identity or ports still runs stopCommand", async () => {
    const { service, internals, owner } = await fixture({
      owner: { sidecarProcs: {}, sidecarPorts: {} },
    });
    sidecarTmuxAliveMock.mockResolvedValue(true);

    await service.stopSidecar("api-1", "web");
    expect(runScriptProcessMock).toHaveBeenCalledTimes(1);

    await internals.teardownSessionSidecars(owner);
    expect(runScriptProcessMock).toHaveBeenCalledTimes(2);
  });

  it("two stops run stopCommand twice", async () => {
    const { service } = await fixture();

    await service.stopSidecar("api-1", "web");
    await service.stopSidecar("api-1", "web");

    expect(runScriptProcessMock).toHaveBeenCalledTimes(2);
  });

  it("a missing owner worktree skips the command, logs why, and still kills", async () => {
    const { service } = await fixture();
    workspaceExistsMock.mockReturnValue(false);

    await service.stopSidecar("api-1", "web");

    expect(runScriptProcessMock).not.toHaveBeenCalled();
    expect(killTmuxSessionMock).toHaveBeenCalled();
    const events = eventsNamed("session.sidecar.stop_command");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      level: "warn",
      details: { sidecarName: "web", status: "skipped", reason: "worktree_missing" },
    });
  });

  it("a thrown spawn setup logs warn and the kill still runs", async () => {
    const { service } = await fixture({ owner: { sidecarProcs: { web: IDENTITY } } });
    runScriptProcessMock.mockRejectedValue(new Error("boom"));

    await service.stopSidecar("api-1", "web");

    expect(killTmuxSessionMock).toHaveBeenCalled();
    expect(eventsNamed("session.sidecar.stop_command")[0]).toMatchObject({
      level: "warn",
      details: { status: "failed", reason: "spawn" },
    });
  });

  it("k: handoff runs stopCommand with the source's reserved port", async () => {
    const { service } = await fixture({
      owner: { agent: "codex", launchCommand: "codex", worktree: true },
    });
    reserveNextSessionIdMock.mockResolvedValue("api-2");

    await service.handoff("api-1", { agent: "cursor" });

    expect(runScriptProcessMock).toHaveBeenCalled();
    expect(stopEnv()["WEB_PORT"]).toBe("4401");
  });

  it("the event carries no stderr tail", async () => {
    const { service } = await fixture();
    runScriptProcessMock.mockResolvedValue({
      status: "failed",
      reason: "exit",
      exitCode: 3,
      signal: null,
      durationMs: 5,
      stderrTail: "TOKEN=hunter2",
    });

    await service.stopSidecar("api-1", "web");

    const event = eventsNamed("session.sidecar.stop_command")[0];
    expect(event?.details).toMatchObject({ status: "failed", reason: "exit", exitCode: 3 });
    expect(JSON.stringify(logSpurEventMock.mock.calls)).not.toContain("hunter2");
    expect(event?.details).not.toHaveProperty("stderrTail");
  });

  describe("F1: a started sidecar whose pid capture failed is still reaped", () => {
    const planFor = (internals: Internals) =>
      internals.executeSidecarReapPlan(
        {
          reap: [
            { ownerId: "api-1", sidecarName: "web", tmuxName: "api-1--web", reason: "idle_ttl" },
          ],
          warn: [],
          keep: [],
        },
        new Map([["api-1--web", { identity: undefined, workspaceRuntime: undefined }]]),
      );

    it("reap of a dead pane whose reserved port is still bound runs stopCommand", async () => {
      const { service, internals } = await fixture({ owner: { sidecarProcs: {} } });
      vi.spyOn(internals, "workspaceRetainsResources").mockResolvedValue(false);
      sidecarTmuxAliveMock.mockResolvedValue(false);
      isHostPortFreeMock.mockResolvedValue(false);

      await planFor(internals);
      await service.settleBackgroundSpawns();

      expect(runScriptProcessMock).toHaveBeenCalledTimes(1);
      expect(eventNames()).toContain("session.sidecar.reaped");
    });

    it("after the command freed the port the next reap pass does not run it again", async () => {
      const { service, internals } = await fixture({ owner: { sidecarProcs: {} } });
      vi.spyOn(internals, "workspaceRetainsResources").mockResolvedValue(false);
      sidecarTmuxAliveMock.mockResolvedValue(false);
      isHostPortFreeMock.mockResolvedValue(false);
      runScriptProcessMock.mockImplementation(async () => {
        isHostPortFreeMock.mockResolvedValue(true);
        return OK;
      });

      await planFor(internals);
      await service.settleBackgroundSpawns();
      await planFor(internals);
      await service.settleBackgroundSpawns();

      expect(runScriptProcessMock).toHaveBeenCalledTimes(1);
      expect(eventNames().filter((name) => name === "session.sidecar.reaped")).toHaveLength(1);
    });

    // A bound port counts only while this owner still holds its reservation. Whoever
    // binds an owned port (the leaked stack or an unrelated process) is not told apart.
    const ownershipRows: [
      string,
      { others?: Partial<SessionRecord>[] },
      SessionRecord["sidecarPorts"] | undefined,
      boolean,
    ][] = [
      ["owned and bound (leftover or unrelated listener)", {}, undefined, true],
      ["also reserved by a live sibling workspace", { others: [{}] }, undefined, false],
      ["no reservation of its own", {}, {}, false],
    ];
    it.each(ownershipRows)("B: %s", async (_label, extra, ports, hookRuns) => {
      const { service, internals, sessions } = await fixture({
        owner: { sidecarProcs: {}, ...(ports ? { sidecarPorts: ports } : {}) },
        ...extra,
      });
      vi.spyOn(internals, "workspaceRetainsResources").mockResolvedValue(false);
      sidecarTmuxAliveMock.mockImplementation(async (id: string) => id !== "api-1");
      isHostPortFreeMock.mockResolvedValue(false);

      await planFor(internals);
      await service.settleBackgroundSpawns();

      expect(runScriptProcessMock).toHaveBeenCalledTimes(hookRuns ? 1 : 0);
      const { candidates } = await (
        internals as unknown as {
          collectSidecarReapCandidates(
            names: Set<string>,
            sessions: SessionRecord[],
            snapshot: unknown,
          ): Promise<{ candidates: { ownerId: string; hasRecordedIdentity: boolean }[] }>;
        }
      ).collectSidecarReapCandidates(
        new Set(["api-3--web"]),
        [sessions.get("api-1") as SessionRecord],
        {
          ok: false,
          byPid: new Map(),
          byPgid: new Map(),
        },
      );
      expect(candidates.find((c) => c.ownerId === "api-1")?.hasRecordedIdentity).toBe(
        hookRuns || false,
      );
    });

    it("B: a restart does not run the hook for a port a live sibling also reserves", async () => {
      const { service } = await fixture({
        owner: { sidecarProcs: {} },
        others: [{}],
      });
      getSidecarTmuxPresenceMock.mockResolvedValue({ present: false, unresponsive: false });
      sidecarTmuxAliveMock.mockImplementation(async (id: string) => id !== "api-1");
      isHostPortFreeMock.mockResolvedValue(false);
      const started = service.startSidecar("api-1", "web").then(
        () => undefined,
        () => undefined,
      );
      await vi.advanceTimersByTimeAsync(30_000);
      await started;

      expect(runScriptProcessMock).not.toHaveBeenCalled();
    });

    it("a dead pane with a reserved port that is free is not a reap candidate", async () => {
      const { internals } = await fixture({ owner: { sidecarProcs: {} } });
      vi.spyOn(internals, "workspaceRetainsResources").mockResolvedValue(false);
      sidecarTmuxAliveMock.mockResolvedValue(false);

      await planFor(internals);

      expect(runScriptProcessMock).not.toHaveBeenCalled();
      expect(eventNames()).not.toContain("session.sidecar.reaped");
    });

    it("without stopCommand the same entry is skipped as on main", async () => {
      const { internals } = await fixture({ stopCommand: undefined, owner: { sidecarProcs: {} } });
      vi.spyOn(internals, "workspaceRetainsResources").mockResolvedValue(false);
      sidecarTmuxAliveMock.mockResolvedValue(false);

      await planFor(internals);

      expect(runScriptProcessMock).not.toHaveBeenCalled();
      expect(eventNames()).not.toContain("session.sidecar.reaped");
    });

    it.each([
      ["with stopCommand and a bound port", "compose-down", false, true],
      ["with stopCommand and a free port", "compose-down", true, false],
      ["without stopCommand and a bound port", undefined, false, false],
    ])(
      "the reap policy sees a started pane %s",
      async (_label, stopCommand, portFree, expected) => {
        isHostPortFreeMock.mockResolvedValue(portFree);
        const { internals, sessions } = await fixture({ stopCommand, owner: { sidecarProcs: {} } });
        const { candidates } = await (
          internals as unknown as {
            collectSidecarReapCandidates(
              names: Set<string>,
              sessions: SessionRecord[],
              snapshot: unknown,
            ): Promise<{ candidates: { hasRecordedIdentity: boolean }[] }>;
          }
        ).collectSidecarReapCandidates(new Set(), [sessions.get("api-1") as SessionRecord], {
          ok: false,
          byPid: new Map(),
          byPgid: new Map(),
        });

        expect(candidates[0]?.hasRecordedIdentity).toBe(expected);
      },
    );
  });

  it("F4: teardown runs every stopCommand before signalling any pane", async () => {
    const { internals, owner } = await fixture({
      plainSidecar: true,
      owner: { sidecarNames: ["plain", "web"] },
    });

    await internals.teardownSessionSidecars({ ...owner, sidecarNames: ["plain", "web"] });

    expect(runScriptProcessMock).toHaveBeenCalledTimes(1);
    expect(killTmuxSessionMock.mock.calls.map(([name]) => name)).toEqual(
      expect.arrayContaining(["api-1--plain", "api-1--web"]),
    );
    expect(firstCallOrder(runScriptProcessMock)).toBeLessThan(firstCallOrder(killTmuxSessionMock));
  });

  describe("F6: start-time reaps of a started sidecar's old instance", () => {
    const start = async (service: Awaited<ReturnType<typeof fixture>>["service"]) => {
      const started = service.startSidecar("api-1", "web").then(
        () => undefined,
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(30_000);
      await started;
    };

    it("a dead pane runs stopCommand before the restart reap", async () => {
      const { service } = await fixture();
      getSidecarTmuxPresenceMock.mockResolvedValue({ present: true, unresponsive: false });
      getTmuxPanePresenceMock.mockResolvedValue({ dead: true, unresponsive: false });

      await start(service);

      expect(runScriptProcessMock).toHaveBeenCalledTimes(1);
      expect(firstCallOrder(runScriptProcessMock)).toBeLessThan(
        firstCallOrder(killTmuxSessionMock),
      );
    });

    it("a vanished tmux session with a recorded identity runs stopCommand", async () => {
      const { service } = await fixture();
      getSidecarTmuxPresenceMock.mockResolvedValue({ present: false, unresponsive: false });

      await start(service);

      expect(runScriptProcessMock).toHaveBeenCalledTimes(1);
    });

    it("a cold start after a clean stop (port reserved but free) does not run it", async () => {
      const { service } = await fixture({ owner: { sidecarProcs: {} } });
      getSidecarTmuxPresenceMock.mockResolvedValue({ present: false, unresponsive: false });

      await start(service);

      expect(runScriptProcessMock).not.toHaveBeenCalled();
    });

    it("a cold start with the reserved port still bound runs it", async () => {
      const { service } = await fixture({ owner: { sidecarProcs: {} } });
      getSidecarTmuxPresenceMock.mockResolvedValue({ present: false, unresponsive: false });
      isHostPortFreeMock.mockResolvedValue(false);

      await start(service);

      expect(runScriptProcessMock).toHaveBeenCalledTimes(1);
    });

    it("a first start with no identity and no port does not run it", async () => {
      const { service } = await fixture({ owner: { sidecarProcs: {}, sidecarPorts: {} } });
      getSidecarTmuxPresenceMock.mockResolvedValue({ present: false, unresponsive: false });

      await start(service);

      expect(runScriptProcessMock).not.toHaveBeenCalled();
    });
  });

  describe("pane exit during the command is silent", () => {
    const exits = (): number => eventsNamed("session.sidecar.exited").length;
    const tickDuringCommand = (internals: Internals): void => {
      runScriptProcessMock.mockImplementation(async () => {
        await internals.runDashboardCacheTick();
        return OK;
      });
    };

    it("p: stop", async () => {
      const { service, internals } = await fixture();
      tickDuringCommand(internals);
      await service.stopSidecar("api-1", "web");
      expect(runScriptProcessMock).toHaveBeenCalled();
      expect(exits()).toBe(0);
    });

    it("q: reap", async () => {
      const { internals, reap1 } = await fixture();
      vi.spyOn(internals, "workspaceRetainsResources").mockResolvedValue(false);
      tickDuringCommand(internals);
      await reap1();
      expect(runScriptProcessMock).toHaveBeenCalled();
      expect(exits()).toBe(0);
    });

    it("r: teardown", async () => {
      const { internals, owner } = await fixture();
      tickDuringCommand(internals);
      await internals.teardownSessionSidecars(owner);
      expect(runScriptProcessMock).toHaveBeenCalled();
      expect(exits()).toBe(0);
    });
  });

  describe("a slow stopCommand stays local to its workspace", () => {
    // Holds the stopCommand of the workspace whose worktree path contains `cwdPart`.
    function holdStopCommand(cwdPart: string): () => void {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      runScriptProcessMock.mockImplementation(async (request: { cwd: string }) => {
        if (request.cwd.includes(cwdPart)) await gate;
        return OK;
      });
      return release;
    }
    const killed = (): unknown[] => killTmuxSessionMock.mock.calls.map(([name]) => name);
    // Real I/O ticks plus fake-clock advances: the reap path reads real files and sleeps on the fake clock.
    const flush = async (): Promise<void> => {
      for (let i = 0; i < 20; i += 1) {
        await stat(tmpdir());
        await vi.advanceTimersByTimeAsync(1000);
      }
    };

    it("l: the pass does not wait for workspace A's stopCommand and B reaps meanwhile", async () => {
      const { service, internals, reap } = await fixture({ others: [{}] });
      vi.spyOn(internals, "workspaceRetainsResources").mockResolvedValue(false);
      const release = holdStopCommand("api-1");

      await reap("api-1", "api-3");
      await flush();

      expect(killed()).toContain("api-3--web");
      expect(killed()).not.toContain("api-1--web");
      release();
      await service.settleBackgroundSpawns();
      expect(killed()).toContain("api-1--web");
    });

    it("l3: a workspace whose chain is still running is skipped; others still reap", async () => {
      const { service, internals, reap } = await fixture({ others: [{}] });
      vi.spyOn(internals, "workspaceRetainsResources").mockResolvedValue(false);
      const release = holdStopCommand("api-1");
      await reap("api-1");
      await flush();

      await reap("api-1", "api-3");
      await flush();

      expect(killed()).toContain("api-3--web");
      expect(
        runScriptProcessMock.mock.calls.filter(([request]) => request.cwd.includes("api-1")),
      ).toHaveLength(1);
      // The running chain keeps its block: the skipped second pass must not release it.
      const endpoints = service as unknown as {
        sidecarEndpointKey(ownerId: string, name: string): string;
        sidecarEndpoints: Map<string, { blocked?: boolean }>;
      };
      expect(
        endpoints.sidecarEndpoints.get(endpoints.sidecarEndpointKey("api-1", "web"))?.blocked,
      ).toBe(true);
      release();
      await service.settleBackgroundSpawns();
      expect(
        (service as unknown as { reapChainsInFlight: Set<string> }).reapChainsInFlight.size,
      ).toBe(0);
    });

    it("m: an API call on another workspace completes while A's stopCommand runs", async () => {
      const { service, internals, reap } = await fixture({ others: [{}] });
      vi.spyOn(internals, "workspaceRetainsResources").mockResolvedValue(false);
      const release = holdStopCommand("api-1");
      await reap("api-1");
      await flush();

      await service.stopSidecar("api-3", "web");

      expect(killed()).toContain("api-3--web");
      expect(killed()).not.toContain("api-1--web");
      release();
      await service.settleBackgroundSpawns();
    });

    it("n: a held stopCommand does not block boot: its reap chain is detached", async () => {
      const { service, internals, reap } = await fixture();
      vi.spyOn(internals, "workspaceRetainsResources").mockResolvedValue(false);
      const release = holdStopCommand("api-1");
      const pass = vi
        .spyOn(internals, "collectAndExecuteSidecarReapPass")
        .mockImplementation(() => reap("api-1"));

      await service.reconcileStoppedSessions();

      expect(pass).toHaveBeenCalledTimes(1);
      expect(runScriptProcessMock).toHaveBeenCalledTimes(1);
      expect(killed()).not.toContain("api-1--web");
      release();
      await service.settleBackgroundSpawns();
      expect(killed()).toContain("api-1--web");
    });

    it("n3: boot awaits the reap pass inline even when a sidecar has a stopCommand", async () => {
      const { service, internals } = await fixture();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let reached!: () => void;
      const passReached = new Promise<void>((resolve) => {
        reached = resolve;
      });
      const pass = vi
        .spyOn(internals, "collectAndExecuteSidecarReapPass")
        .mockImplementation(() => {
          reached();
          return gate;
        });
      let booted = false;

      const reconciled = service.reconcileStoppedSessions().then(() => {
        booted = true;
      });
      await passReached;
      for (let i = 0; i < 20; i += 1) await stat(tmpdir());

      expect(pass).toHaveBeenCalledTimes(1);
      expect(booted).toBe(false);
      release();
      await reconciled;
      expect(booted).toBe(true);
    });

    it("l2: a plain entry of a stopCommand workspace does not hold other workspaces", async () => {
      const { service, internals, reapSpecs } = await fixture({
        plainSidecar: true,
        others: [{}, { id: "api-4" }],
      });
      vi.spyOn(internals, "workspaceRetainsResources").mockResolvedValue(false);
      const release = holdStopCommand("api-1");

      await reapSpecs(["api-3", "plain"], ["api-1", "web"], ["api-1", "plain"], ["api-4", "plain"]);
      await flush();

      expect(killed()).toContain("api-3--plain");
      expect(killed()).toContain("api-4--plain");
      expect(killed()).not.toContain("api-1--plain");
      release();
      await service.settleBackgroundSpawns();
      expect(killed()).toContain("api-1--plain");
    });

    it("o: the attention poll does not wait for a stale park's stopCommand", async () => {
      const { service, internals } = await fixture({
        config: { staleAfterMinutes: 60 },
        owner: { updatedAt: "2026-03-18T09:00:00.000Z" },
      });
      tmuxPaneDeadMock.mockResolvedValue(false);
      getTmuxSessionActivityMock.mockResolvedValue(new Date("2026-03-18T09:00:00.000Z"));
      mockClaudeJsonlState("waiting", { lastMtimeMs: Date.parse("2026-03-18T09:00:00.000Z") });
      let agentPaneKilled = false;
      killTmuxSessionMock.mockImplementation(async (name: string) => {
        if (name === "api-1") agentPaneKilled = true;
      });
      isProcessRunningInTmuxMock.mockImplementation(async () => !agentPaneKilled);
      const release = holdStopCommand("api-1");
      const park = vi.spyOn(
        internals as unknown as { parkStaleSession(): Promise<void> },
        "parkStaleSession",
      );
      const spied = [
        "notifyAttention",
        "maybeNudgeForgottenReply",
        "scheduleTodoNudge",
        "checkPrForSession",
      ].map((name) => vi.spyOn(internals as unknown as Record<string, () => unknown>, name));
      internals.attentionStates.set("api-1", "needs_input:r1");

      await internals.pollAttentionStates(false);
      await flush();
      expect(park).toHaveBeenCalledTimes(1);
      expect(runScriptProcessMock).toHaveBeenCalledTimes(1);
      const callsAfterFirst = spied.map((spy) => spy.mock.calls.length);

      await internals.pollAttentionStates(false);

      expect(park).toHaveBeenCalledTimes(1);
      expect(spied.map((spy) => spy.mock.calls.length)).toEqual(callsAfterFirst);
      expect(internals.attentionStates.get("api-1")).toBe("needs_input:r1");
      release();
      await service.settleBackgroundSpawns();
    });

    describe("a sidecar without stopCommand keeps main's order and timing", () => {
      it("parks a stale session inside the same poll call", async () => {
        const { internals, sessions } = await fixture({
          stopCommand: undefined,
          config: { staleAfterMinutes: 60 },
          owner: { updatedAt: "2026-03-18T09:00:00.000Z" },
        });
        tmuxPaneDeadMock.mockResolvedValue(false);
        getTmuxSessionActivityMock.mockResolvedValue(new Date("2026-03-18T09:00:00.000Z"));
        mockClaudeJsonlState("waiting", { lastMtimeMs: Date.parse("2026-03-18T09:00:00.000Z") });
        let agentPaneKilled = false;
        killTmuxSessionMock.mockImplementation(async (name: string) => {
          if (name === "api-1") agentPaneKilled = true;
        });
        isProcessRunningInTmuxMock.mockImplementation(async () => !agentPaneKilled);

        await internals.pollAttentionStates(false);

        expect(sessions.get("api-1")).toMatchObject({
          status: "stopped",
          stopReason: "stale_timeout",
        });
      });

      it("reaps entries serially in plan order", async () => {
        const { internals, reap } = await fixture({ stopCommand: undefined, others: [{}] });
        vi.spyOn(internals, "workspaceRetainsResources").mockResolvedValue(false);
        const order: string[] = [];
        const original = internals.reapSidecarEntryLocked.bind(internals);
        vi.spyOn(internals, "reapSidecarEntryLocked").mockImplementation(async (entry, ...rest) => {
          order.push(`start ${entry.ownerId}`);
          await original(entry, ...rest);
          order.push(`end ${entry.ownerId}`);
        });

        await reap("api-1", "api-3");

        expect(order).toEqual(["start api-1", "end api-1", "start api-3", "end api-3"]);
      });

      it("awaits the boot reap pass inside reconcileStoppedSessions", async () => {
        const { service, internals, reap } = await fixture({ stopCommand: undefined });
        vi.spyOn(internals, "workspaceRetainsResources").mockResolvedValue(false);
        vi.spyOn(internals, "collectAndExecuteSidecarReapPass").mockImplementation(() =>
          reap("api-1"),
        );

        await service.reconcileStoppedSessions();

        expect(killed()).toContain("api-1--web");
      });
    });

    it.each([
      ["explicit stop", "stop", true],
      ["start-time restart", "restart", true],
      ["session teardown", "teardown", false],
    ] as const)(
      "A: a hook held by %s leaves its workspace to the next reap pass",
      async (_label, holder, reapsLater) => {
        const { service, internals, owner, reapSpecs } = await fixture({
          plainSidecar: true,
          others: [{}],
        });
        vi.spyOn(internals, "workspaceRetainsResources").mockResolvedValue(false);
        getSidecarTmuxPresenceMock.mockResolvedValue({ present: true, unresponsive: false });
        getTmuxPanePresenceMock.mockResolvedValue({ dead: true, unresponsive: false });
        const release = holdStopCommand("api-1");
        const held =
          holder === "stop"
            ? service.stopSidecar("api-1", "web")
            : holder === "restart"
              ? service.startSidecar("api-1", "web")
              : internals.teardownSessionSidecars(owner);
        const settledHolder = held.then(
          () => undefined,
          () => undefined,
        );
        await flush();
        expect(runScriptProcessMock).toHaveBeenCalledTimes(1);

        // Returns at once: nothing queues behind the held hook's lock.
        await reapSpecs(["api-1", "plain"], ["api-3", "plain"]);
        await flush();

        expect(killed()).toContain("api-3--plain");
        expect(killed()).not.toContain("api-1--plain");
        release();
        await flush();
        await settledHolder;
        if (reapsLater) {
          await reapSpecs(["api-1", "plain"]);
          await service.settleBackgroundSpawns();
          expect(killed()).toContain("api-1--plain");
        }
      },
    );

    // While the restart hook runs, or while the re-entry queues for the port lock after
    // it, another workspace changes the record. The re-entry starts from the record as
    // the acquired lock sees it, and aborts when the owner is gone.
    it.each([
      ["another workspace reclaims the restarting sidecar's port during the hook", "own", false],
      ["another workspace reclaims a sibling sidecar's port during the hook", "sibling", false],
      [
        "another workspace reclaims a sibling sidecar's port while the re-entry queues",
        "sibling",
        true,
      ],
      ["the owner record vanishes while the re-entry queues", "vanish", true],
    ] as const)("D: %s", async (_label, reclaimed, whileQueued) => {
      const { service, sessions } = await fixture({
        plainSidecar: true,
        others: [{ sidecarPorts: { web: { WEB_PORT: 4402 } } }],
        // The sibling row has no web port yet, so the re-entry must write a fresh
        // reservation: that write is where a stale record would resurrect plain's port.
        owner: {
          sidecarPorts:
            reclaimed === "own" ? { web: { WEB_PORT: 4401 } } : { plain: { PLAIN_PORT: 4410 } },
        },
      });
      getSidecarTmuxPresenceMock.mockResolvedValue({ present: false, unresponsive: false });
      let atLaunch: SessionRecord["sidecarPorts"] | undefined;
      let launchedWebPort: string | undefined;
      createTmuxSidecarSessionMock.mockImplementation(
        async (input: { env?: Record<string, string> }) => {
          atLaunch = sessions.get("api-1")?.sidecarPorts;
          launchedWebPort = input.env?.["WEB_PORT"];
          tmuxPaneDeadMock.mockResolvedValue(false);
        },
      );
      const release = holdStopCommand("api-1");
      const started = service.startSidecar("api-1", "web").then(
        () => undefined,
        () => undefined,
      );
      await flush();
      expect(runScriptProcessMock).toHaveBeenCalledTimes(1);

      const reclaim = service as unknown as {
        releaseSidecarPortFromSession(id: string, sidecar: string, port: number): void;
        withSidecarPortLock<T>(task: () => Promise<T>): Promise<T>;
      };
      const change = (): void => {
        if (reclaimed === "own") {
          reclaim.releaseSidecarPortFromSession("api-1", "web", 4401);
          const other = sessions.get("api-3") as SessionRecord;
          sessions.set("api-3", { ...other, sidecarPorts: { web: { WEB_PORT: 4401 } } });
        } else if (reclaimed === "sibling") {
          reclaim.releaseSidecarPortFromSession("api-1", "plain", 4410);
        } else {
          sessions.delete("api-1");
        }
      };
      if (whileQueued) {
        // Hold the daemon-wide port lock past the hook: the re-entry queues behind it.
        let freePortLock!: () => void;
        const portLockGate = new Promise<void>((resolve) => {
          freePortLock = resolve;
        });
        const portLockHeld = reclaim.withSidecarPortLock(() => portLockGate);
        release();
        await flush();
        change();
        freePortLock();
        await portLockHeld;
      } else {
        change();
        release();
      }
      await flush();
      await started;

      if (reclaimed === "vanish") {
        expect(createTmuxSidecarSessionMock).not.toHaveBeenCalled();
        expect(sessions.get("api-1")).toBeUndefined();
        return;
      }
      expect(createTmuxSidecarSessionMock).toHaveBeenCalled();
      if (reclaimed === "own") {
        expect(launchedWebPort).not.toBe("4401");
      } else {
        expect(atLaunch).not.toHaveProperty("plain");
      }
    });

    it.each([
      ["a vanished tmux session", { present: false }, { dead: false }],
      ["a dead pane", { present: true }, { dead: true }],
    ] as const)(
      "C: a held restart hook (%s) in workspace A does not block a start in B",
      async (_label, presence, pane) => {
        // B reserves a different port, so its start meets no cross-workspace conflict.
        const { service } = await fixture({
          others: [{ sidecarPorts: { web: { WEB_PORT: 4402 } } }],
        });
        getSidecarTmuxPresenceMock.mockResolvedValue({ ...presence, unresponsive: false });
        getTmuxPanePresenceMock.mockResolvedValue({ ...pane, unresponsive: false });
        const release = holdStopCommand("api-1");
        const startA = service.startSidecar("api-1", "web").then(
          () => undefined,
          () => undefined,
        );
        await flush();
        expect(runScriptProcessMock).toHaveBeenCalledTimes(1);
        let startedB = false;

        const startB = service.startSidecar("api-3", "web").then(
          () => {
            startedB = true;
          },
          () => {
            startedB = true;
          },
        );
        await flush();

        expect(startedB).toBe(true);
        expect(createTmuxSidecarSessionMock.mock.calls.length).toBeGreaterThanOrEqual(1);
        release();
        await flush();
        await Promise.all([startA, startB]);
      },
    );

    describe("a throwing attention stop", () => {
      async function stalePoll() {
        const setup = await fixture({
          config: { staleAfterMinutes: 60 },
          owner: { updatedAt: "2026-03-18T09:00:00.000Z" },
        });
        tmuxPaneDeadMock.mockResolvedValue(false);
        getTmuxSessionActivityMock.mockResolvedValue(new Date("2026-03-18T09:00:00.000Z"));
        mockClaudeJsonlState("waiting", { lastMtimeMs: Date.parse("2026-03-18T09:00:00.000Z") });
        return setup;
      }
      const failures = () => eventsNamed("session.attention_monitor.session_failed");

      it("logs the monitor's session_failed event with the project", async () => {
        const { service, internals } = await stalePoll();
        vi.spyOn(
          internals as unknown as { parkStaleSession(): Promise<void> },
          "parkStaleSession",
        ).mockRejectedValue(new Error("park boom"));

        await internals.pollAttentionStates(false);
        await service.settleBackgroundSpawns();

        expect(failures()).toHaveLength(1);
        expect(failures()[0]).toMatchObject({
          level: "warn",
          sessionId: "api-1",
          projectId: "api",
        });
        expect(eventNames()).not.toContain("session.attention.stop_failed");
      });

      it("skips a not-found error for a deleted session silently", async () => {
        const { service, internals, sessions } = await stalePoll();
        const { SessionResourceNotFoundError } = await import("../../src/session-service.js");
        vi.spyOn(
          internals as unknown as { parkStaleSession(): Promise<void> },
          "parkStaleSession",
        ).mockImplementation(async () => {
          sessions.delete("api-1");
          throw new SessionResourceNotFoundError("Session not found: api-1");
        });

        await internals.pollAttentionStates(false);
        await service.settleBackgroundSpawns();

        expect(failures()).toHaveLength(0);
      });
    });

    it("s: a throwing stopCommand chain is logged and the other workspace still reaps", async () => {
      const { service, internals, reap } = await fixture({ others: [{}] });
      vi.spyOn(internals, "workspaceRetainsResources").mockResolvedValue(false);
      const original = internals.reapSidecarEntryLocked.bind(internals);
      vi.spyOn(internals, "reapSidecarEntryLocked").mockImplementation((entry, ...rest) =>
        entry.ownerId === "api-1"
          ? Promise.reject(new Error("group A failed"))
          : original(entry, ...rest),
      );

      await reap("api-1", "api-3");
      await service.settleBackgroundSpawns();

      expect(killed()).toContain("api-3--web");
      expect(eventsNamed("session.sidecar_reaper.failed")).toHaveLength(1);
    });

    it("s2: without stopCommand a throwing entry still rejects the pass", async () => {
      const { internals, reap } = await fixture({ stopCommand: undefined, others: [{}] });
      vi.spyOn(internals, "workspaceRetainsResources").mockResolvedValue(false);
      vi.spyOn(internals, "reapSidecarEntryLocked").mockRejectedValue(new Error("entry failed"));

      await expect(reap("api-1", "api-3")).rejects.toThrow("entry failed");
    });
  });
});
