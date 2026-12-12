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
  tmuxPaneDeadStatusMock,
  killTmuxSessionMock,
  killTmuxSessionTreeMock,
  createTmuxSidecarSessionMock,
  getTmuxPanePidMock,
  getSidecarTmuxPresenceMock,
  getTmuxPanePresenceMock,
  workspaceExistsMock,
  snapshotProcessesMock,
  snapshotListenersMock,
} from "../helpers/session-service-harness.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as reapModule from "../../src/sidecars/reap.js";
import type { ProjectConfig, SessionRecord, SidecarProcessIdentity } from "../../src/types.js";

beforeEach(async () => {
  await resetSessionServiceHarness(() => []);
  mockClaudeJsonlState("waiting");
});

afterEach(disposeSessionServiceHarness);

interface Internals {
  runDashboardCacheTick(): Promise<void>;
  sidecarViews(session: SessionRecord, project: ProjectConfig | undefined): Promise<unknown>;
  resolveProjectForSession(session: SessionRecord): ProjectConfig | undefined;
  shedOneMemorySidecar(
    candidates: SessionRecord[],
    liveTmux: Set<string>,
  ): Promise<{ attempted: boolean }>;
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
const RELAUNCHED: SidecarProcessIdentity = { pid: 200, pgid: 200, starttime: 987_654_322 };

function exits(): {
  sessionId?: string;
  projectId?: string;
  level?: string;
  message?: string;
  details?: { sidecarName?: string; tmuxSession?: string; exitStatus?: number | null };
}[] {
  return logSpurEventMock.mock.calls
    .map(([, entry]) => entry)
    .filter((entry) => entry.event === "session.sidecar.exited");
}

async function fixture(
  options: {
    sidecars?: string[];
    members?: Partial<SessionRecord>[];
    owner?: Partial<SessionRecord>;
  } = {},
) {
  const names = options.sidecars ?? ["web"];
  const config = baseConfig();
  loadConfigMock.mockReturnValue({
    ...config,
    projects: {
      api: {
        ...config.projects.api,
        sidecars: Object.fromEntries(
          names.map((name) => [name, { command: `run-${name}`, autoStart: false }]),
        ),
      },
    },
  });
  const owner = runningSession({
    id: "api-1",
    sidecarNames: names,
    sidecarProcs: Object.fromEntries(names.map((name) => [name, IDENTITY])),
    ...options.owner,
  });
  const members = (options.members ?? []).map((member) =>
    runningSession({ id: "api-2", deskId: "api-1", sidecarNames: names, ...member }),
  );
  const sessions = createSessionStore(owner, ...members);
  workspaceExistsMock.mockReturnValue(true);
  sidecarTmuxAliveMock.mockResolvedValue(true);
  tmuxPaneDeadMock.mockResolvedValue(true);
  // A relaunch brings the pane back alive.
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
  const tick = (): Promise<void> => internals.runDashboardCacheTick();
  // Runs one dashboard tick from inside a mocked kill, then restores the mock to a no-op.
  const tickInside = (mock: typeof killTmuxSessionMock): void => {
    mock.mockImplementation(async () => {
      mock.mockImplementation(async () => undefined);
      await tick();
    });
  };
  return { service, sessions, internals, tick, tickInside, owner };
}

describe("late sidecar exit event", () => {
  it("logs one exit for a sidecar without a URL on unattended ticks", async () => {
    const { tick } = await fixture();

    await tick();
    await tick();
    await tick();

    expect(exits()).toHaveLength(1);
    expect(exits()[0]).toMatchObject({
      level: "info",
      sessionId: "api-1",
      projectId: "api",
      message: "Sidecar web exited",
      details: { sidecarName: "web", tmuxSession: "api-1--web", exitStatus: null },
    });
  });

  it("logs an exit for a pane never seen alive", async () => {
    const { tick } = await fixture();
    tmuxPaneDeadMock.mockResolvedValue(true);

    await tick();

    expect(exits()).toHaveLength(1);
  });

  it("logs each sidecar of one session", async () => {
    const { tick } = await fixture({ sidecars: ["web", "worker"] });

    await tick();

    expect(exits().map((entry) => [entry.level, entry.details?.sidecarName])).toEqual(
      expect.arrayContaining([
        ["info", "web"],
        ["info", "worker"],
      ]),
    );
    expect(exits()).toHaveLength(2);
  });

  it("logs the next death after a restart", async () => {
    const { tick, sessions, owner } = await fixture();
    await tick();
    expect(exits()).toHaveLength(1);

    sessions.set("api-1", { ...owner, sidecarProcs: { web: RELAUNCHED } });
    tmuxPaneDeadMock.mockResolvedValue(false);
    await tick();
    expect(exits()).toHaveLength(1);

    tmuxPaneDeadMock.mockResolvedValue(true);
    await tick();
    expect(exits()).toHaveLength(2);
  });

  it("records the exit status", async () => {
    const { tick } = await fixture();
    tmuxPaneDeadStatusMock.mockResolvedValue(3);

    await tick();

    expect(exits()[0]).toMatchObject({
      message: "Sidecar web exited with status 3",
      details: { sidecarName: "web", exitStatus: 3 },
    });
  });

  it("stays silent while stopping", async () => {
    const { service, tickInside } = await fixture();
    tickInside(killTmuxSessionMock);

    await service.stopSidecar("api-1", "web");

    expect(killTmuxSessionMock).toHaveBeenCalled();
    expect(exits()).toHaveLength(0);
  });

  it("stays silent while reaping", async () => {
    const { internals, tickInside } = await fixture();
    vi.spyOn(internals, "workspaceRetainsResources").mockResolvedValue(false);
    tickInside(killTmuxSessionMock);

    await internals.executeSidecarReapPlan(
      {
        reap: [{ ownerId: "api-1", sidecarName: "web", tmuxName: "api-1--web", reason: "idle" }],
        warn: [],
        keep: [],
      },
      new Map([["api-1--web", { identity: IDENTITY, workspaceRuntime: undefined }]]),
    );

    expect(killTmuxSessionMock).toHaveBeenCalled();
    expect(exits()).toHaveLength(0);
  });

  it("stays silent while shedding memory", async () => {
    const { internals, owner, tickInside } = await fixture();
    vi.spyOn(
      internals as unknown as { memoryShedSidecarTarget(): Promise<string | null> },
      "memoryShedSidecarTarget",
    ).mockResolvedValue("api-1--web");
    tickInside(killTmuxSessionTreeMock);

    const result = await internals.shedOneMemorySidecar([owner], new Set(["api-1--web"]));

    expect(result.attempted).toBe(true);
    expect(killTmuxSessionTreeMock).toHaveBeenCalled();
    expect(exits()).toHaveLength(0);
  });

  it("stays silent on session end", async () => {
    const { internals, owner, tickInside } = await fixture();
    tickInside(killTmuxSessionMock);

    await internals.teardownSessionSidecars(owner);

    expect(killTmuxSessionMock).toHaveBeenCalled();
    expect(exits()).toHaveLength(0);
  });

  it("stays silent for a startup-window death", async () => {
    const { service, internals, sessions } = await fixture({ owner: { sidecarProcs: {} } });
    sidecarTmuxAliveMock.mockResolvedValue(false);
    // The launch records this identity before the startup window opens.
    getTmuxPanePidMock.mockResolvedValue(IDENTITY.pid);
    let launched = false;
    let ticked = false;
    createTmuxSidecarSessionMock.mockImplementation(async () => {
      launched = true;
    });
    sidecarTmuxAliveMock.mockImplementation(async () => launched);
    tmuxPaneDeadMock.mockImplementation(async () => {
      if (launched && !ticked) {
        ticked = true;
        // The dashboard tick waits on the start's lifecycle lock; observe the sidecar directly.
        const viewer = sessions.get("api-1") as SessionRecord;
        await internals.sidecarViews(viewer, internals.resolveProjectForSession(viewer));
      }
      return launched;
    });

    const started = service.startSidecar("api-1", "web").then(
      () => undefined,
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(30_000);

    expect(await started).toBeInstanceOf(Error);

    expect(ticked).toBe(true);
    expect(exits()).toHaveLength(0);
  });

  it("ignores terminal viewers and replaced identities", async () => {
    const { internals, sessions, owner } = await fixture({ members: [{ status: "completed" }] });
    const view = (id: string): Promise<unknown> => {
      const viewer = sessions.get(id) as SessionRecord;
      return internals.sidecarViews(viewer, internals.resolveProjectForSession(viewer));
    };

    // A completed desk member still shows the live anchor's sidecar.
    await view("api-2");
    expect(exits()).toHaveLength(0);

    sidecarTmuxAliveMock.mockImplementation(async () => {
      sessions.set("api-1", { ...owner, sidecarProcs: { web: RELAUNCHED } });
      return true;
    });
    await view("api-1");

    expect(exits()).toHaveLength(0);
  });

  it("logs an exit a start finds before any tick", async () => {
    const { service } = await fixture();

    await service.startSidecar("api-1", "web");

    expect(exits()).toHaveLength(1);
    expect(createTmuxSidecarSessionMock).toHaveBeenCalledTimes(1);
  });

  it("logs a start-found exit under the session that called start", async () => {
    const { service } = await fixture({ owner: { status: "completed" }, members: [{}] });

    await service.startSidecar("api-2", "web");

    expect(exits().map((entry) => entry.sessionId)).toEqual(["api-2"]);
  });

  it("logs a start-found exit for every live desk member showing the sidecar", async () => {
    const { service } = await fixture({
      members: [{ id: "api-2" }, { id: "api-3" }, { id: "api-4", sidecarNames: [] }],
    });

    await service.startSidecar("api-2", "web");

    expect(exits().map((entry) => entry.sessionId)).toEqual(
      expect.arrayContaining(["api-1", "api-2", "api-3"]),
    );
    expect(exits()).toHaveLength(3);
  });

  it("keeps exit detection armed after an unreadable start probe", async () => {
    const { service, tick } = await fixture();
    getTmuxPanePresenceMock.mockResolvedValueOnce({ dead: false, unresponsive: true });

    await expect(service.startSidecar("api-1", "web")).rejects.toThrow("unreadable");
    await tick();

    expect(exits()).toHaveLength(1);
  });

  it("keeps exit detection armed after an unreadable presence probe", async () => {
    const { service, tick } = await fixture();
    getSidecarTmuxPresenceMock.mockResolvedValueOnce({ present: false, unresponsive: true });

    await expect(service.startSidecar("api-1", "web")).rejects.toThrow("unreadable");
    await tick();

    expect(exits()).toHaveLength(1);
  });

  it("start does not repeat an exit a tick logged", async () => {
    const { service, tick } = await fixture();
    await tick();
    expect(exits()).toHaveLength(1);

    await service.startSidecar("api-1", "web");

    expect(exits()).toHaveLength(1);
  });

  it("each live desk member logs one row", async () => {
    const { tick } = await fixture({ members: [{}] });

    await tick();
    await tick();

    expect(exits().map((entry) => entry.sessionId)).toEqual(
      expect.arrayContaining(["api-1", "api-2"]),
    );
    expect(exits()).toHaveLength(2);
  });

  it("logs for a terminal anchor through a live sibling", async () => {
    const { tick } = await fixture({ owner: { status: "completed" }, members: [{}] });

    await tick();

    expect(exits().map((entry) => entry.sessionId)).toEqual(["api-2"]);
  });

  it("logs once when two overlapping views wait on a late exit status", async () => {
    const { internals, sessions } = await fixture();
    const releases: (() => void)[] = [];
    tmuxPaneDeadStatusMock.mockImplementation(
      () =>
        new Promise<number | null>((resolve) => {
          releases.push(() => resolve(null));
        }),
    );
    const viewer = sessions.get("api-1") as SessionRecord;
    const views = [
      internals.sidecarViews(viewer, internals.resolveProjectForSession(viewer)),
      internals.sidecarViews(viewer, internals.resolveProjectForSession(viewer)),
    ];
    for (let i = 0; i < 500 && releases.length < 2; i += 1) await Promise.resolve();
    expect(releases).toHaveLength(2);

    for (const release of releases) release();
    await Promise.all(views);

    expect(exits()).toHaveLength(1);
  });
});
