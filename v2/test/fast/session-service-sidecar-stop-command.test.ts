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
  killTmuxSessionMock,
  createTmuxSidecarSessionMock,
  workspaceExistsMock,
  snapshotProcessesMock,
  snapshotListenersMock,
  reserveNextSessionIdMock,
} from "../helpers/session-service-harness.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as reapModule from "../../src/sidecars/reap.js";
import type { ProjectConfig, SessionRecord, SidecarProcessIdentity } from "../../src/types.js";

const { runScriptProcessMock } = vi.hoisted(() => ({ runScriptProcessMock: vi.fn() }));
vi.mock("../../src/event-sources/script-process.js", () => ({
  runScriptProcess: runScriptProcessMock,
}));

const OK = { status: "ok", stdout: "", durationMs: 5, stderrTail: "" } as const;

beforeEach(async () => {
  await resetSessionServiceHarness(() => []);
  mockClaudeJsonlState("waiting");
  runScriptProcessMock.mockReset().mockResolvedValue(OK);
  // A daemon started from a Spur session inherits these; the test asserts Spur adds none.
  vi.stubEnv("SPUR_SLOT_COMMAND", undefined);
  vi.stubEnv("SPUR_SIDECAR_DEPTH", undefined);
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
  } = {},
) {
  const stopCommand = "stopCommand" in options ? options.stopCommand : "compose-down";
  const config = baseConfig();
  loadConfigMock.mockReturnValue({
    ...config,
    projects: {
      api: {
        ...config.projects.api,
        sidecars: {
          web: {
            command: "run-web",
            autoStart: false,
            ...(stopCommand ? { stopCommand } : {}),
            env: { WEB_MODE: "dev" },
            ports: { http: { env: "WEB_PORT", start: 4400, end: 4409 } },
          },
        },
      },
    },
  });
  const owner = runningSession({
    id: "api-1",
    sidecarNames: ["web"],
    sidecarProcs: { web: IDENTITY },
    sidecarPorts: PORTS,
    ...options.owner,
  });
  const members = (options.members ?? []).map((member) =>
    runningSession({ id: "api-2", deskId: "api-1", sidecarNames: ["web"], ...member }),
  );
  const sessions = createSessionStore(owner, ...members);
  workspaceExistsMock.mockReturnValue(true);
  sidecarTmuxAliveMock.mockResolvedValue(true);
  tmuxPaneDeadMock.mockResolvedValue(true);
  createTmuxSidecarSessionMock.mockImplementation(async () => {
    tmuxPaneDeadMock.mockResolvedValue(false);
  });
  snapshotProcessesMock.mockResolvedValue({ ok: false, byPid: new Map(), byPgid: new Map() });
  snapshotListenersMock.mockResolvedValue({ ok: false });
  const reap = await import("../../src/sidecars/reap.js");
  vi.spyOn(reap as typeof reapModule, "readProcessStarttime").mockResolvedValue(IDENTITY.starttime);
  const { SessionService } = await loadSessionServiceModule();
  const service = new SessionService("/tmp/spur.yaml", "2026-03-18T10:00:00.000Z", {
    deferBackgroundLoops: true,
  });
  const internals = service as unknown as Internals;
  const reap1 = (ownerId = "api-1") =>
    internals.executeSidecarReapPlan(
      {
        reap: [{ ownerId, sidecarName: "web", tmuxName: `${ownerId}--web`, reason: "idle_ttl" }],
        warn: [],
        keep: [],
      },
      new Map([[`${ownerId}--web`, { identity: IDENTITY, workspaceRuntime: undefined }]]),
    );
  return { service, sessions, internals, owner, reap1 };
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
    expect(env).not.toHaveProperty("SPUR_SIDECAR_DEPTH");
    expect(env).not.toHaveProperty("SPUR_SLOT_COMMAND");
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
});
