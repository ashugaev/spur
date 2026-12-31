import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as processTreeModule from "../../src/process-tree.js";
import type { AgentName, SessionRecord } from "../../src/types.js";

interface FakeProc {
  pid: number;
  ppid: number;
  rssKb: number;
  elapsedSeconds: number;
  args: string;
  argv?: string[];
  env?: Record<string, string>;
  // Kernel session id; undefined reads as an unreadable /proc stat.
  sid?: number | undefined;
  foreground?: boolean;
}

let fakeTable: FakeProc[] = [];
let envReadable = true;
let deadPids = new Set<number>();
// terminateAgentProcesses tests: force every queried pid alive regardless of
// deadPids, simulating a process that received every signal and never died.
let forceAllAlive = false;
// Simulates snapshotProcessLiveness's own fail-safe contract: "unavailable"
// must never read as "found nobody, so treat every pid as dead".
let snapshotUnavailable = false;
// Simulates snapshotProcesses failing (a wedged or unforkable `ps`) for the
// pre-kill capture, which must refuse rather than report an empty capture.
let processSnapshotUnavailable = false;
// pid -> /proc starttime token. A pid absent here reads as null identity
// ("this platform cannot verify"), which is the macOS/no-procfs degrade path.
let identities = new Map<number, string>();

function toEntries(): processTreeModule.ProcessSnapshotEntry[] {
  return fakeTable.map(({ pid, ppid, rssKb, elapsedSeconds, args }) => ({
    pid,
    ppid,
    rssKb,
    elapsedSeconds,
    args,
  }));
}

const listProcessesMock = vi.fn(async () => toEntries());
const snapshotProcessesMock = vi.fn(async () =>
  processSnapshotUnavailable
    ? ({ status: "unavailable" } as const)
    : ({ status: "ok", processes: toEntries() } as const),
);
const readProcessIdentityMock = vi.fn(async (pid: number) => identities.get(pid) ?? null);
const listSessionMemberPidsMock = vi.fn(async (sid: number) =>
  fakeTable.filter((proc) => proc.sid === sid).map((proc) => proc.pid),
);
const readProcessStatMock = vi.fn(async (pid: number) => {
  const proc = fakeTable.find((proc) => proc.pid === pid);
  const sid = proc?.sid;
  const identity = identities.get(pid);
  return sid === undefined || identity === undefined
    ? null
    : { sid, identity, live: !deadPids.has(pid), foreground: proc?.foreground ?? true };
});
const readProcessCommandMock = vi.fn(
  async (pid: number) => fakeTable.find((proc) => proc.pid === pid)?.argv ?? [],
);
// Real /proc reads on the fake pids used below (10/11/20/21/70/etc.) would hit
// live kernel-thread pids on this host — the vi.mock spread only passes an
// UNNAMED export through to the real implementation, so this must be named
// explicitly. Default resolves null (unreadable cwd), overridden per test.
let cwdByPid = new Map<number, string>();
const readProcessCwdMock = vi.fn(async (pid: number) => cwdByPid.get(pid) ?? null);
const readProcessEnvValueMock = vi.fn(async (pid: number, key: string) => {
  if (!envReadable) return { status: "unreadable" as const };
  const proc = fakeTable.find((entry) => entry.pid === pid);
  if (!proc) return { status: "unreadable" as const };
  return { status: "ok" as const, value: proc.env?.[key] };
});
const readProcessEnvValuesMock = vi.fn(async (pid: number, keys: readonly string[]) => {
  if (!envReadable) return { status: "unreadable" as const };
  const proc = fakeTable.find((entry) => entry.pid === pid);
  if (!proc) return { status: "unreadable" as const };
  const values: Record<string, string> = {};
  for (const key of keys) {
    const value = proc.env?.[key];
    if (value !== undefined) values[key] = value;
  }
  return { status: "ok" as const, values };
});
const canReadProcessEnvMock = vi.fn(async () => envReadable);
const snapshotProcessLivenessMock = vi.fn(async () => {
  if (snapshotUnavailable) {
    return { status: "unavailable" as const };
  }
  const alivePids: ReadonlySet<number> = {
    has: (pid: number) => forceAllAlive || !deadPids.has(pid),
  } as ReadonlySet<number>;
  return { status: "ok" as const, alivePids };
});
const signalPidMock = vi.fn((pid: number) => {
  deadPids.add(pid);
});

vi.mock("../../src/process-tree.js", async (importOriginal) => {
  const actual = await importOriginal<typeof processTreeModule>();
  return {
    ...actual,
    listProcesses: listProcessesMock,
    readProcessCommand: readProcessCommandMock,
    snapshotProcesses: snapshotProcessesMock,
    readProcessEnvValue: readProcessEnvValueMock,
    readProcessEnvValues: readProcessEnvValuesMock,
    readProcessIdentity: readProcessIdentityMock,
    listSessionMemberPids: listSessionMemberPidsMock,
    readProcessStat: readProcessStatMock,
    readProcessCwd: readProcessCwdMock,
    canReadProcessEnv: canReadProcessEnvMock,
    snapshotProcessLiveness: snapshotProcessLivenessMock,
    signalPid: signalPidMock,
  };
});

const listSessionsMock = vi.fn<(dataDir: string) => SessionRecord[]>(() => []);
vi.mock("../../src/metadata.js", () => ({
  listSessions: listSessionsMock,
}));

const agentProcessMatchersMock = vi.fn((agent: AgentName) => {
  if (agent === "cursor") return ["cursor-agent", "agent"];
  return [agent];
});
vi.mock("../../src/agents/index.js", () => ({
  agentProcessMatchers: agentProcessMatchersMock,
}));

let resolveRegisteredDataDirsResult: string[] = [];
const resolveRegisteredDataDirsMock = vi.fn(() => resolveRegisteredDataDirsResult);
vi.mock("../../src/registry.js", () => ({
  resolveRegisteredDataDirs: resolveRegisteredDataDirsMock,
}));

const {
  captureAgentProcessesForLaunch,
  capturePaneAgentProcesses,
  checkAgentProcessOwnership,
  findForeignAgentProcessesForSession,
  listDetachedSessionOwners,
  scanUnownedAgentProcesses,
  terminateAgentProcesses,
  terminateDetachedSessionProcesses,
  verifyPaneAgentLaunch,
} = await import("../../src/agent-processes.js");

function session(
  overrides: Partial<SessionRecord> & Pick<SessionRecord, "id" | "status">,
): SessionRecord {
  return {
    project: "api",
    agent: "claude",
    prompt: "hello",
    branch: "api-1",
    worktree: true,
    worktreePath: "/tmp/spur-worktrees/api/api-1",
    tmuxSession: overrides.id,
    launchCommand: "claude --dangerously-skip-permissions",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

beforeEach(() => {
  fakeTable = [];
  envReadable = true;
  deadPids = new Set();
  forceAllAlive = false;
  snapshotUnavailable = false;
  processSnapshotUnavailable = false;
  identities = new Map();
  cwdByPid = new Map();
  resolveRegisteredDataDirsResult = [];
  listProcessesMock.mockClear();
  snapshotProcessesMock.mockClear();
  readProcessIdentityMock.mockClear();
  listSessionMemberPidsMock.mockClear();
  readProcessStatMock.mockClear();
  readProcessCommandMock.mockClear();
  readProcessCwdMock.mockClear();
  readProcessEnvValueMock.mockClear();
  readProcessEnvValuesMock.mockClear();
  canReadProcessEnvMock.mockClear();
  snapshotProcessLivenessMock.mockClear();
  signalPidMock.mockClear();
  resolveRegisteredDataDirsMock.mockClear();
  listSessionsMock.mockReset().mockReturnValue([]);
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("capturePaneAgentProcesses", () => {
  it("returns an empty capture when the session has no panes", async () => {
    expect(
      await capturePaneAgentProcesses({
        sessionId: "api-1",
        panePids: [],
        processMatchers: ["claude"],
      }),
    ).toEqual({
      status: "ok",
      processes: [],
    });
  });

  it("reports unavailable when the process table cannot be read, never an empty capture", async () => {
    // An empty capture would make terminateAgentProcesses report "clear",
    // letting a failOnSurvivors:true caller relaunch over a possibly-live
    // agent — the duplicate this module exists to prevent. The capture must
    // stay distinguishable from "the pane had no agent processes".
    processSnapshotUnavailable = true;
    expect(
      await capturePaneAgentProcesses({
        sessionId: "api-1",
        panePids: [1],
        processMatchers: ["claude"],
      }),
    ).toEqual({
      status: "unavailable",
    });
  });

  it("retries once before giving up on an unavailable process table", async () => {
    processSnapshotUnavailable = true;
    snapshotProcessesMock.mockImplementationOnce(async () => {
      processSnapshotUnavailable = false;
      return { status: "unavailable" } as const;
    });
    fakeTable = [
      { pid: 1, ppid: 0, rssKb: 1, elapsedSeconds: 1, args: "-zsh" },
      { pid: 2, ppid: 1, rssKb: 1, elapsedSeconds: 1, args: "/usr/bin/claude" },
    ];
    const capture = await capturePaneAgentProcesses({
      sessionId: "api-1",
      panePids: [1],
      processMatchers: ["claude"],
    });
    expect(snapshotProcessesMock).toHaveBeenCalledTimes(2);
    expect(capture).toEqual({ status: "ok", processes: [{ pid: 2, identity: null }] });
  });

  it("records each captured pid's identity so a recycled pid can be told apart later", async () => {
    identities = new Map([[2, "starttime-2"]]);
    fakeTable = [
      { pid: 1, ppid: 0, rssKb: 1, elapsedSeconds: 1, args: "-zsh" },
      { pid: 2, ppid: 1, rssKb: 1, elapsedSeconds: 1, args: "/usr/bin/claude" },
    ];
    const capture = await capturePaneAgentProcesses({
      sessionId: "api-1",
      panePids: [1],
      processMatchers: ["claude"],
    });
    expect(capture).toEqual({ status: "ok", processes: [{ pid: 2, identity: "starttime-2" }] });
  });

  it("captures agents under every pane pid of the session", async () => {
    fakeTable = [
      { pid: 1, ppid: 0, rssKb: 1, elapsedSeconds: 1, args: "-zsh" },
      { pid: 2, ppid: 1, rssKb: 1, elapsedSeconds: 1, args: "/usr/bin/claude" },
      { pid: 10, ppid: 0, rssKb: 1, elapsedSeconds: 1, args: "-zsh" },
      { pid: 11, ppid: 10, rssKb: 1, elapsedSeconds: 1, args: "/usr/bin/claude" },
      { pid: 20, ppid: 999, rssKb: 1, elapsedSeconds: 1, args: "/usr/bin/claude" },
    ];
    const capture = await capturePaneAgentProcesses({
      sessionId: "api-1",
      panePids: [1, 10],
      processMatchers: ["claude"],
    });
    expect(capture.status).toBe("ok");
    if (capture.status !== "ok") throw new Error("unreachable");
    expect(capture.processes.map((ref) => ref.pid)).toEqual([2, 11]);
  });

  it("captures only pane descendants whose args match", async () => {
    fakeTable = [
      { pid: 1, ppid: 0, rssKb: 100, elapsedSeconds: 1, args: "-zsh" },
      {
        pid: 2,
        ppid: 1,
        rssKb: 200,
        elapsedSeconds: 1,
        args: "/usr/bin/claude --dangerously-skip-permissions",
      },
      { pid: 3, ppid: 0, rssKb: 300, elapsedSeconds: 1, args: "/usr/bin/claude --other" },
    ];
    const capture = await capturePaneAgentProcesses({
      sessionId: "api-1",
      panePids: [1],
      processMatchers: ["claude"],
    });
    expect(capture.status).toBe("ok");
    if (capture.status !== "ok") throw new Error("unreachable");
    expect(capture.processes.map((ref) => ref.pid)).toEqual([2]);
    expect(listSessionMemberPidsMock).not.toHaveBeenCalled();
  });

  describe("pane kernel session members", () => {
    const row = (pid: number, ppid: number, args: string, sid?: number): FakeProc => ({
      pid,
      ppid,
      rssKb: 1,
      elapsedSeconds: 1,
      args,
      sid,
      env: { SPUR_SESSION: "api-1", SPUR_AGENT_LAUNCH_ID: "launch-1" },
    });
    const pane = (): Parameters<typeof capturePaneAgentProcesses>[0] => ({
      sessionId: "api-1",
      agentLaunchId: "launch-1",
      panePids: [100],
      processMatchers: ["codex"],
    });
    const capturedPids = async (
      input: Parameters<typeof capturePaneAgentProcesses>[0],
    ): Promise<number[]> => {
      const capture = await capturePaneAgentProcesses(input);
      if (capture.status !== "ok") throw new Error("unreachable");
      return capture.processes.map((ref) => ref.pid);
    };

    it("T1 captures a re-parented native binary and its non-matching MCP child", async () => {
      identities = new Map([
        [100, "s100"],
        [901, "s901"],
        [902, "s902"],
      ]);
      fakeTable = [
        row(100, 1, "-zsh", 100),
        row(901, 900, "/opt/codex/native/codex", 100),
        row(902, 901, "npm exec @playwright/mcp", 100),
      ];
      const capture = await capturePaneAgentProcesses(pane());
      expect(capture).toEqual({
        status: "ok",
        processes: [
          { pid: 901, identity: "s901" },
          { pid: 902, identity: "s902" },
        ],
      });
    });

    it("T2 ignores a matching process from another session that is not a pane descendant", async () => {
      identities = new Map([
        [100, "s100"],
        [50, "s50"],
      ]);
      fakeTable = [row(100, 1, "-zsh", 100), row(51, 1, "codex", 50), row(52, 1, "codex")];
      expect(await capturedPids(pane())).toEqual([]);
    });

    it("T3 never captures the daemon pid or the pane leader", async () => {
      identities = new Map([
        [100, "s100"],
        [process.pid, "daemon"],
      ]);
      fakeTable = [row(100, 1, "-zsh", 100), row(process.pid, 1, "node spur", 100)];
      expect(await capturedPids(pane())).toEqual([]);
    });

    it("T4 reads nothing for a session with no panes", async () => {
      expect(
        await capturePaneAgentProcesses({
          sessionId: "api-1",
          agentLaunchId: "launch-1",
          panePids: [],
          processMatchers: ["x"],
        }),
      ).toEqual({ status: "ok", processes: [] });
      expect(listSessionMemberPidsMock).not.toHaveBeenCalled();
      expect(readProcessStatMock).not.toHaveBeenCalled();
    });

    it("T6 terminateAgentProcesses signals the re-parented members", async () => {
      identities = new Map([
        [100, "s100"],
        [901, "s901"],
        [902, "s902"],
      ]);
      fakeTable = [
        row(100, 1, "-zsh", 100),
        row(901, 900, "codex", 100),
        row(902, 901, "npm exec @playwright/mcp", 100),
      ];
      const capture = await capturePaneAgentProcesses(pane());
      if (capture.status !== "ok") throw new Error("unreachable");
      await terminateAgentProcesses(capture.processes, {
        hupGraceMs: 5,
        termGraceMs: 5,
        killGraceMs: 5,
      });
      expect(signalPidMock).toHaveBeenCalledWith(901, "SIGHUP");
      expect(signalPidMock).toHaveBeenCalledWith(902, "SIGHUP");
    });

    it("T7 drops a member whose stat is unreadable", async () => {
      identities = new Map([
        [100, "s100"],
        [902, "s902"],
      ]);
      fakeTable = [
        row(100, 1, "-zsh", 100),
        row(901, 1, "codex-helper", 100),
        row(902, 1, "npm exec @playwright/mcp", 100),
      ];
      expect(await capturedPids(pane())).toEqual([902]);
    });

    it("T8 skips the session pass when the pane pid is not a session leader", async () => {
      identities = new Map([
        [100, "s100"],
        [901, "s901"],
      ]);
      fakeTable = [row(100, 1, "-zsh", 7), row(901, 1, "codex", 100)];
      expect(await capturedPids(pane())).toEqual([]);
      expect(listSessionMemberPidsMock).not.toHaveBeenCalled();
    });

    it("T9 equals the descendant pass when the member listing is empty", async () => {
      identities = new Map([[100, "s100"]]);
      fakeTable = [row(100, 1, "-zsh", 100), row(101, 100, "codex")];
      listSessionMemberPidsMock.mockResolvedValueOnce([]);
      expect(await capturePaneAgentProcesses(pane())).toEqual({
        status: "ok",
        processes: [{ pid: 101, identity: null }],
      });
    });

    it("T11 runs the session pass for every pane pid it is given", async () => {
      identities = new Map([
        [100, "s100"],
        [200, "s200"],
        [901, "s901"],
        [902, "s902"],
      ]);
      fakeTable = [
        row(100, 1, "-zsh", 100),
        row(901, 1, "native-mcp-helper", 100),
        row(200, 1, "-zsh", 200),
        row(902, 1, "native-mcp-helper", 200),
      ];
      expect(await capturedPids({ ...pane(), panePids: [100, 200] })).toEqual([901, 902]);
      expect(listSessionMemberPidsMock.mock.calls).toEqual([[100], [200]]);
    });

    const captureAndTerminate = async (input = pane()): Promise<number[]> => {
      const capture = await capturePaneAgentProcesses(input);
      if (capture.status !== "ok") throw new Error("expected readable capture");
      await terminateAgentProcesses(capture.processes, {
        hupGraceMs: 0,
        termGraceMs: 0,
        killGraceMs: 0,
      });
      return capture.processes.map((ref) => ref.pid);
    };

    const ownedOrphan = (): FakeProc => {
      identities = new Map([
        [100, "recycled-leader"],
        [901, "helper-generation"],
      ]);
      const helper = row(901, 1, "native-mcp-helper", 100);
      fakeTable = [row(100, 1, "-zsh", 100), helper];
      return helper;
    };

    it("retains an owned helper when its leader exits during enumeration", async () => {
      ownedOrphan();
      listSessionMemberPidsMock.mockImplementationOnce(async () => {
        identities.delete(100);
        fakeTable = fakeTable.filter((proc) => proc.pid !== 100);
        return [901];
      });
      expect(await captureAndTerminate()).toEqual([901]);
      expect(signalPidMock).toHaveBeenCalledExactlyOnceWith(901, "SIGHUP");
    });

    it("does not add duplicate SID refs or reread matched descendants", async () => {
      ownedOrphan();
      fakeTable.push({ ...row(101, 100, "codex", 100), env: {} });
      identities.set(101, "baseline");
      listSessionMemberPidsMock.mockResolvedValueOnce([100, 101, 901, 901, process.pid]);
      expect(await captureAndTerminate()).toEqual([101, 901]);
      expect(readProcessEnvValuesMock.mock.calls).toEqual([
        [901, ["SPUR_SESSION", "SPUR_AGENT_LAUNCH_ID", "SPUR_SESSION_TOOL_DIR"]],
      ]);
      expect(signalPidMock.mock.calls).toEqual([
        [901, "SIGHUP"],
        [101, "SIGHUP"],
      ]);
    });

    it.each([
      ["foreign session", "SPUR_SESSION", "peer"],
      ["overridden session", "SPUR_SESSION", "configured-override"],
      ["new launch", "SPUR_AGENT_LAUNCH_ID", "launch-2"],
      ["absent session", "SPUR_SESSION", undefined],
      ["absent launch", "SPUR_AGENT_LAUNCH_ID", undefined],
    ])(
      "rejects a recycled leader's member with %s through termination",
      async (_label, key, value) => {
        const helper = ownedOrphan();
        if (value === undefined) delete helper.env?.[key];
        else if (helper.env) helper.env[key] = value;
        // Baseline matched descendants remain eligible without markers.
        fakeTable.push({ ...row(101, 100, "codex", 100), env: {} });
        identities.set(101, "baseline");
        expect(await captureAndTerminate()).toEqual([101]);
        expect(signalPidMock).toHaveBeenCalledExactlyOnceWith(101, "SIGHUP");
        expect(signalPidMock).not.toHaveBeenCalledWith(901, expect.anything());
      },
    );

    it("rejects an unreadable environ through termination", async () => {
      ownedOrphan();
      readProcessEnvValuesMock.mockResolvedValueOnce({ status: "unreadable" });
      expect(await captureAndTerminate()).toEqual([]);
      expect(signalPidMock).not.toHaveBeenCalled();
    });

    it.each([undefined, ""])(
      "keeps baseline capture without expected launch token %s",
      async (agentLaunchId) => {
        ownedOrphan();
        fakeTable.push(row(101, 100, "codex", 100));
        expect(await captureAndTerminate({ ...pane(), agentLaunchId })).toEqual([101]);
        expect(readProcessEnvValuesMock).not.toHaveBeenCalled();
        expect(signalPidMock).not.toHaveBeenCalledWith(901, expect.anything());
      },
    );

    it.each(["identity", "sid", "unreadable stat"])(
      "rejects marker read changing %s before signaling",
      async (mutation) => {
        const helper = ownedOrphan();
        readProcessEnvValuesMock.mockImplementationOnce(async () => {
          if (mutation === "identity") identities.set(901, "replacement");
          else if (mutation === "sid") helper.sid = 200;
          else identities.delete(901);
          return { status: "ok", values: { ...helper.env } } as const;
        });
        expect(await captureAndTerminate()).toEqual([]);
        expect(signalPidMock).not.toHaveBeenCalled();
      },
    );

    it("drops an attested helper whose generation changes after capture", async () => {
      ownedOrphan();
      const capture = await capturePaneAgentProcesses(pane());
      expect(capture).toEqual({
        status: "ok",
        processes: [{ pid: 901, identity: "helper-generation" }],
      });
      if (capture.status !== "ok") throw new Error("expected readable capture");
      identities.set(901, "replacement");
      expect(await terminateAgentProcesses(capture.processes)).toEqual({ status: "clear" });
      expect(signalPidMock).not.toHaveBeenCalled();
    });
  });
});

describe("terminateAgentProcesses", () => {
  it.each(["liveness", "identity"] as const)(
    "cancellation during %s validation prevents signalling",
    async (boundary) => {
      const controller = new AbortController();
      let release!: () => void;
      let started!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const reached = new Promise<void>((resolve) => {
        started = resolve;
      });
      if (boundary === "liveness") {
        snapshotProcessLivenessMock.mockImplementationOnce(async () => {
          started();
          await held;
          return { status: "ok", alivePids: new Set([7]) };
        });
      }
      const pass = terminateAgentProcesses([{ pid: 7, identity: "start-7" }], {
        signal: controller.signal,
        readIdentity: async () => {
          started();
          await held;
          return "start-7";
        },
      });
      const rejected = expect(pass).rejects.toMatchObject({ name: "AbortError" });
      try {
        await reached;
        controller.abort();
        release();
        await rejected;
        expect(signalPidMock).not.toHaveBeenCalled();
      } finally {
        release();
        await rejected;
      }
    },
  );

  it("cancellation interrupts grace and prevents later escalation", async () => {
    forceAllAlive = true;
    const controller = new AbortController();
    let sleeping!: () => void;
    const graceStarted = new Promise<void>((resolve) => {
      sleeping = resolve;
    });
    const onTimer = vi
      .spyOn(controller.signal, "addEventListener")
      .mockImplementation((...args) => {
        EventTarget.prototype.addEventListener.call(controller.signal, ...args);
        if (args[0] === "abort") sleeping();
      });
    const pass = terminateAgentProcesses([{ pid: 7, identity: null }], {
      hupGraceMs: 60_000,
      signal: controller.signal,
    });
    const rejected = expect(pass).rejects.toMatchObject({ name: "AbortError" });
    try {
      await graceStarted;
      controller.abort();
      await rejected;
      expect(signalPidMock.mock.calls).toEqual([[7, "SIGHUP"]]);
    } finally {
      controller.abort();
      await rejected;
      onTimer.mockRestore();
    }
  });

  it("returns clear when nothing is alive", async () => {
    deadPids.add(5);
    const outcome = await terminateAgentProcesses([{ pid: 5, identity: null }]);
    expect(outcome).toEqual({ status: "clear" });
  });

  it("stops escalating as soon as SIGHUP clears the pid", async () => {
    const outcome = await terminateAgentProcesses([{ pid: 7, identity: null }], {
      hupGraceMs: 5,
      termGraceMs: 5,
      killGraceMs: 5,
    });
    expect(signalPidMock).toHaveBeenCalledWith(7, "SIGHUP");
    expect(signalPidMock).not.toHaveBeenCalledWith(7, "SIGTERM");
    expect(outcome.status).toBe("clear");
  });

  it("reports survivors when the pid never dies", async () => {
    forceAllAlive = true;
    const outcome = await terminateAgentProcesses([{ pid: 9, identity: null }], {
      hupGraceMs: 5,
      termGraceMs: 5,
      killGraceMs: 5,
    });
    expect(outcome).toEqual({ status: "survivors", pids: [9] });
    expect(signalPidMock).toHaveBeenCalledWith(9, "SIGHUP");
    expect(signalPidMock).toHaveBeenCalledWith(9, "SIGTERM");
    expect(signalPidMock).toHaveBeenCalledWith(9, "SIGKILL");
  });

  it("treats an unavailable liveness snapshot as still alive, not clear — the fail-safe this guard depends on", async () => {
    // If a snapshot failure (fork pressure: EAGAIN/EMFILE) ever collapsed
    // into "found nobody, so everyone is dead", a live agent would read as
    // a clean "clear" and a failOnSurvivors:true caller would launch a real
    // duplicate over it — exactly the bug this whole guard exists to close.
    snapshotUnavailable = true;
    const outcome = await terminateAgentProcesses([{ pid: 99, identity: null }], {
      hupGraceMs: 5,
      termGraceMs: 5,
      killGraceMs: 5,
    });
    expect(outcome).toEqual({ status: "survivors", pids: [99] });
  });

  it("never signals a pid whose identity changed after capture, and never counts it a survivor", async () => {
    // The pane is killed before escalation starts, so a captured pid can be
    // recycled inside the ~6s signal window. Signalling it would hit an
    // unrelated process; counting it a survivor would block the relaunch
    // forever on a process that is not ours.
    forceAllAlive = true;
    identities = new Map([[11, "recycled"]]);
    const outcome = await terminateAgentProcesses([{ pid: 11, identity: "original" }], {
      hupGraceMs: 5,
      termGraceMs: 5,
      killGraceMs: 5,
    });
    expect(outcome).toEqual({ status: "clear" });
    expect(signalPidMock).not.toHaveBeenCalled();
  });

  it("still signals a pid whose identity is unchanged", async () => {
    forceAllAlive = true;
    identities = new Map([[12, "same"]]);
    const outcome = await terminateAgentProcesses([{ pid: 12, identity: "same" }], {
      hupGraceMs: 5,
      termGraceMs: 5,
      killGraceMs: 5,
    });
    expect(outcome).toEqual({ status: "survivors", pids: [12] });
    expect(signalPidMock).toHaveBeenCalledWith(12, "SIGKILL");
  });

  it("treats a null captured identity as unverifiable and keeps escalating — the no-procfs degrade path", async () => {
    forceAllAlive = true;
    identities = new Map();
    const outcome = await terminateAgentProcesses([{ pid: 13, identity: null }], {
      hupGraceMs: 5,
      termGraceMs: 5,
      killGraceMs: 5,
    });
    expect(outcome).toEqual({ status: "survivors", pids: [13] });
    expect(signalPidMock).toHaveBeenCalledWith(13, "SIGKILL");
  });
});

describe("verifyPaneAgentLaunch", () => {
  const launch = {
    sessionId: "api-1",
    agentLaunchId: "launch-a",
    sessionToolDir: "/tools/api-1",
    panePid: 30,
    paneIdentity: "start-30",
    cwd: "/workspace",
    processMatchers: ["codex"],
  };

  beforeEach(() => {
    processSnapshotUnavailable = true;
    fakeTable = [
      { pid: 30, ppid: 1, sid: 30, rssKb: 1, elapsedSeconds: 1, args: "sh", argv: ["sh"] },
      {
        pid: 31,
        ppid: 30,
        sid: 30,
        rssKb: 1,
        elapsedSeconds: 1,
        args: "/bin/codex",
        argv: ["/bin/codex"],
        env: {
          SPUR_SESSION: launch.sessionId,
          SPUR_AGENT_LAUNCH_ID: launch.agentLaunchId,
          SPUR_SESSION_TOOL_DIR: launch.sessionToolDir,
        },
      },
    ];
    identities = new Map([
      [30, "start-30"],
      [31, "start-31"],
    ]);
    cwdByPid.set(31, launch.cwd);
  });

  it.each(
    [["/bin/codex"], ["/bin/node", "/bin/codex"], ["/bin/sh", "/bin/codex"]].map((argv) => ({
      argv,
    })),
  )("verifies foreground agent $argv without a fleet snapshot", async ({ argv }) => {
    const candidate = fakeTable[1];
    if (!candidate) throw new Error("Missing foreground agent fixture");
    candidate.argv = argv;
    expect(await verifyPaneAgentLaunch(launch)).toBe(true);
    expect(snapshotProcessesMock).not.toHaveBeenCalled();
  });

  it.each([
    "background",
    "shell command",
    "reused pid",
    "wrong generation",
    "wrong cwd",
    "wrong launch",
  ])("does not verify %s", async (evidence) => {
    const candidate = fakeTable[1];
    if (!candidate) throw new Error("Missing foreground agent fixture");
    if (evidence === "background") candidate.foreground = false;
    if (evidence === "shell command") candidate.argv = ["/bin/sh", "-c", "/bin/codex"];
    if (evidence === "reused pid") {
      readProcessCommandMock.mockImplementationOnce(async () => ["sh"]);
      readProcessCommandMock.mockImplementationOnce(async () => {
        identities.set(candidate.pid, "replacement");
        return ["/bin/codex"];
      });
    }
    if (evidence === "wrong generation") identities.set(30, "replacement");
    if (evidence === "wrong cwd") cwdByPid.set(31, "/other");
    if (evidence === "wrong launch")
      candidate.env = { ...candidate.env, SPUR_AGENT_LAUNCH_ID: "other" };
    expect(await verifyPaneAgentLaunch(launch)).toBe(false);
  });
});

describe("captureAgentProcessesForLaunch", () => {
  describe("durable spawn capture completeness", () => {
    it("does not prove absence with empty matchers", async () => {
      expect(
        await captureAgentProcessesForLaunch({
          sessionId: "api-1",
          agentLaunchId: "launch-a",
          processMatchers: [],
          recovery: true,
        }),
      ).toEqual({ status: "ok", processes: [], complete: false });
    });

    it("requires readable environment and generation for each relevant live candidate", async () => {
      fakeTable = [{ pid: 30, ppid: 1, rssKb: 1, elapsedSeconds: 1, args: "claude" }];
      identities.set(30, "start-30");
      readProcessEnvValuesMock.mockResolvedValueOnce({ status: "unreadable" });
      expect(
        await captureAgentProcessesForLaunch({
          sessionId: "api-1",
          agentLaunchId: "launch-a",
          processMatchers: ["claude"],
          recovery: true,
        }),
      ).toEqual({ status: "ok", processes: [], complete: false });
    });

    it("proves absence only with complete nonmatching candidate evidence", async () => {
      fakeTable = [
        {
          pid: 30,
          ppid: 1,
          rssKb: 1,
          elapsedSeconds: 1,
          args: "claude",
          env: { SPUR_SESSION: "other" },
        },
      ];
      identities.set(30, "start-30");
      expect(
        await captureAgentProcessesForLaunch({
          sessionId: "api-1",
          agentLaunchId: "launch-a",
          processMatchers: ["claude"],
          recovery: true,
        }),
      ).toEqual({ status: "ok", processes: [], complete: true });
      identities.delete(30);
      expect(
        await captureAgentProcessesForLaunch({
          sessionId: "api-1",
          agentLaunchId: "launch-a",
          processMatchers: ["claude"],
          recovery: true,
        }),
      ).toEqual({ status: "ok", processes: [], complete: false });
    });

    it("accepts an unreadable candidate only after a fresh snapshot proves it gone", async () => {
      identities.set(30, "start-30");
      snapshotProcessesMock.mockResolvedValueOnce({
        status: "ok",
        processes: [{ pid: 30, ppid: 1, rssKb: 1, elapsedSeconds: 1, args: "claude" }],
      });
      expect(
        await captureAgentProcessesForLaunch({
          sessionId: "api-1",
          agentLaunchId: "launch-a",
          processMatchers: ["claude"],
          recovery: true,
        }),
      ).toEqual({ status: "ok", processes: [], complete: true });
    });

    it("does not turn an unavailable process snapshot into absence", async () => {
      processSnapshotUnavailable = true;
      expect(
        await captureAgentProcessesForLaunch({
          sessionId: "api-1",
          agentLaunchId: "launch-a",
          processMatchers: ["claude"],
          recovery: true,
        }),
      ).toEqual({ status: "unavailable" });
    });
  });

  it("captures only the exact session launch and preserves pid identity", async () => {
    identities.set(30, "start-30");
    fakeTable = [
      {
        pid: 30,
        ppid: 1,
        rssKb: 1,
        elapsedSeconds: 1,
        args: "claude",
        env: { SPUR_SESSION: "api-1", SPUR_AGENT_LAUNCH_ID: "launch-a" },
      },
      {
        pid: 31,
        ppid: 1,
        rssKb: 1,
        elapsedSeconds: 1,
        args: "claude",
        env: { SPUR_SESSION: "api-1", SPUR_AGENT_LAUNCH_ID: "launch-b" },
      },
      {
        pid: 32,
        ppid: 1,
        rssKb: 1,
        elapsedSeconds: 1,
        args: "claude",
        env: { SPUR_SESSION: "other-1", SPUR_AGENT_LAUNCH_ID: "launch-a" },
      },
    ];

    await expect(
      captureAgentProcessesForLaunch({
        sessionId: "api-1",
        agentLaunchId: "launch-a",
        processMatchers: ["claude"],
      }),
    ).resolves.toEqual({ status: "ok", processes: [{ pid: 30, identity: "start-30" }] });
  });

  it("fails closed when the process table is unavailable", async () => {
    processSnapshotUnavailable = true;

    await expect(
      captureAgentProcessesForLaunch({
        sessionId: "api-1",
        agentLaunchId: "launch-a",
        processMatchers: ["claude"],
      }),
    ).resolves.toEqual({ status: "unavailable" });
  });
});

describe("findForeignAgentProcessesForSession", () => {
  it("requires ownership proof for an unreadable matching agent", async () => {
    const row = (pid: number, args = "claude", env?: Record<string, string>) => ({
      pid,
      ppid: 1,
      rssKb: 1,
      elapsedSeconds: 1,
      args,
      ...(env ? { env } : {}),
    });
    fakeTable = [
      row(10),
      row(11, "claude", { SPUR_SESSION: "api-2" }),
      row(12, "claude"),
      row(13, "bash"),
    ];
    const args = { sessionId: "api-1", processMatchers: ["claude"], excludePanePids: [] };
    readProcessEnvValueMock.mockResolvedValueOnce({ status: "unreadable" });
    expect(await findForeignAgentProcessesForSession(args)).toEqual({ status: "ok", pids: [] });
    readProcessEnvValueMock.mockClear();
    readProcessEnvValueMock.mockResolvedValueOnce({ status: "unreadable" });
    expect(
      await findForeignAgentProcessesForSession({ ...args, requireOwnershipProof: true }),
    ).toEqual({ status: "unavailable" });
    expect(readProcessEnvValueMock).not.toHaveBeenCalledWith(13, "SPUR_SESSION");
    fakeTable = fakeTable.filter(({ pid }) => pid !== 10);
    expect(
      await findForeignAgentProcessesForSession({ ...args, requireOwnershipProof: true }),
    ).toEqual({ status: "ok", pids: [] });
    processSnapshotUnavailable = true;
    expect(
      await findForeignAgentProcessesForSession({ ...args, requireOwnershipProof: true }),
    ).toEqual({ status: "unavailable" });
  });

  it("resamples all candidates after unreadable ownership", async () => {
    const old = { pid: 10, ppid: 1, rssKb: 1, elapsedSeconds: 1, args: "claude" };
    const replacement = { ...old, pid: 11, env: { SPUR_SESSION: "api-1" } };
    fakeTable = [old];
    readProcessEnvValueMock.mockImplementationOnce(async () => {
      deadPids.add(old.pid);
      fakeTable = [replacement];
      return { status: "unreadable" };
    });
    const args = {
      sessionId: "api-1",
      processMatchers: ["claude"],
      excludePanePids: [],
      requireOwnershipProof: true,
    } satisfies Parameters<typeof findForeignAgentProcessesForSession>[0];
    expect(await findForeignAgentProcessesForSession(args)).toEqual({ status: "unavailable" });
    expect(snapshotProcessLivenessMock).not.toHaveBeenCalled();
    expect(await findForeignAgentProcessesForSession(args)).toEqual({ status: "ok", pids: [11] });
    fakeTable = [];
    expect(await findForeignAgentProcessesForSession(args)).toEqual({ status: "ok", pids: [] });
    expect(snapshotProcessesMock).toHaveBeenCalledTimes(3);
  });

  it("is unavailable when the process environment cannot be read", async () => {
    envReadable = false;
    const scan = await findForeignAgentProcessesForSession({
      sessionId: "api-1",
      processMatchers: ["claude"],
      excludePanePids: [],
    });
    expect(scan).toEqual({ status: "unavailable" });
  });

  it("excludes the calling pane's own descendants", async () => {
    fakeTable = [
      {
        pid: 1,
        ppid: 0,
        rssKb: 1,
        elapsedSeconds: 1,
        args: "claude",
        env: { SPUR_SESSION: "api-1" },
      },
      {
        pid: 2,
        ppid: 999,
        rssKb: 1,
        elapsedSeconds: 1,
        args: "claude",
        env: { SPUR_SESSION: "api-1" },
      },
    ];
    const scan = await findForeignAgentProcessesForSession({
      sessionId: "api-1",
      processMatchers: ["claude"],
      excludePanePids: [1],
    });
    expect(scan).toEqual({ status: "ok", pids: [2] });
  });

  it("excludes descendants of every pane of the session", async () => {
    const row = (pid: number, ppid: number) => ({
      pid,
      ppid,
      rssKb: 1,
      elapsedSeconds: 1,
      args: "claude",
      env: { SPUR_SESSION: "api-1" },
    });
    fakeTable = [
      { pid: 1, ppid: 0, rssKb: 1, elapsedSeconds: 1, args: "-zsh" },
      row(2, 1),
      { pid: 10, ppid: 0, rssKb: 1, elapsedSeconds: 1, args: "-zsh" },
      row(11, 10),
      row(20, 999),
    ];
    const scan = await findForeignAgentProcessesForSession({
      sessionId: "api-1",
      processMatchers: ["claude"],
      excludePanePids: [1, 10],
    });
    expect(scan).toEqual({ status: "ok", pids: [20] });
  });

  it("resolves a ppid cycle between two candidates to exactly one survivor, never zero", async () => {
    // A genuine OS ppid chain cannot cycle, but the collapse step must stay
    // bounded against a synthetic/adversarial table anyway: two candidates
    // whose ppid fields point at each other would otherwise each "cover"
    // the other and both get filtered out, silently reporting no live
    // process at all instead of refusing the launch over a real one.
    fakeTable = [
      {
        pid: 30,
        ppid: 31,
        rssKb: 1,
        elapsedSeconds: 1,
        args: "claude",
        env: { SPUR_SESSION: "api-1" },
      },
      {
        pid: 31,
        ppid: 30,
        rssKb: 1,
        elapsedSeconds: 1,
        args: "claude",
        env: { SPUR_SESSION: "api-1" },
      },
    ];
    const scan = await findForeignAgentProcessesForSession({
      sessionId: "api-1",
      processMatchers: ["claude"],
      excludePanePids: [],
    });
    expect(scan.status).toBe("ok");
    if (scan.status !== "ok") throw new Error("unreachable");
    expect(scan.pids).toHaveLength(1);
  });
});

describe("scanUnownedAgentProcesses / checkAgentProcessOwnership", () => {
  it("collapses a nested agent onto its outer ancestor — not a duplicate", async () => {
    listSessionsMock.mockReturnValue([session({ id: "api-1", status: "running" })]);
    fakeTable = [
      {
        pid: 10,
        ppid: 1,
        rssKb: 1,
        elapsedSeconds: 1,
        args: "claude",
        env: { SPUR_SESSION: "api-1" },
      },
      // Nested claude launched by the outer one (e.g. via the Bash tool).
      {
        pid: 11,
        ppid: 10,
        rssKb: 1,
        elapsedSeconds: 1,
        args: "claude",
        env: { SPUR_SESSION: "api-1" },
      },
    ];
    const scan = await scanUnownedAgentProcesses("/data");
    expect(scan).toEqual({ status: "ok", processes: [] });
  });

  it("collapses cursor's bare 'agent' process descending from the session's agent — not a duplicate", async () => {
    listSessionsMock.mockReturnValue([
      session({ id: "cursor-1", status: "running", agent: "cursor" }),
    ]);
    fakeTable = [
      {
        pid: 20,
        ppid: 1,
        rssKb: 1,
        elapsedSeconds: 1,
        args: "cursor-agent",
        env: { SPUR_SESSION: "cursor-1" },
      },
      {
        pid: 21,
        ppid: 20,
        rssKb: 1,
        elapsedSeconds: 1,
        args: "/opt/foo/agent",
        env: { SPUR_SESSION: "cursor-1" },
      },
    ];
    const scan = await scanUnownedAgentProcesses("/data");
    expect(scan).toEqual({ status: "ok", processes: [] });
  });

  it("flags two unrelated processes carrying the same session id as duplicate_for_session", async () => {
    listSessionsMock.mockReturnValue([session({ id: "api-1", status: "running" })]);
    fakeTable = [
      {
        pid: 30,
        ppid: 1,
        rssKb: 1,
        elapsedSeconds: 1,
        args: "claude",
        env: { SPUR_SESSION: "api-1" },
      },
      {
        pid: 31,
        ppid: 1,
        rssKb: 1,
        elapsedSeconds: 1,
        args: "claude",
        env: { SPUR_SESSION: "api-1" },
      },
    ];
    const scan = await scanUnownedAgentProcesses("/data");
    expect(scan.status).toBe("ok");
    if (scan.status !== "ok") throw new Error("unreachable");
    expect(scan.processes.map((proc) => proc.reason)).toEqual([
      "duplicate_for_session",
      "duplicate_for_session",
    ]);
    expect(scan.processes.map((proc) => proc.pid).sort()).toEqual([30, 31]);
  });

  it("does not flag two sessions sharing a worktree — different session ids never trigger", async () => {
    listSessionsMock.mockReturnValue([
      session({ id: "desk-a", status: "running", worktreePath: "/tmp/spur-worktrees/api/desk-a" }),
      session({
        id: "desk-b",
        status: "running",
        worktreePath: "/tmp/spur-worktrees/api/desk-a",
        workspaceId: "desk-a",
      }),
    ]);
    fakeTable = [
      {
        pid: 40,
        ppid: 1,
        rssKb: 1,
        elapsedSeconds: 1,
        args: "claude",
        env: { SPUR_SESSION: "desk-a" },
      },
      {
        pid: 41,
        ppid: 1,
        rssKb: 1,
        elapsedSeconds: 1,
        args: "claude",
        env: { SPUR_SESSION: "desk-b" },
      },
    ];
    const scan = await scanUnownedAgentProcesses("/data");
    expect(scan).toEqual({ status: "ok", processes: [] });
  });

  it("flags a live process under a completed record as terminal_record", async () => {
    listSessionsMock.mockReturnValue([session({ id: "api-1", status: "completed" })]);
    fakeTable = [
      {
        pid: 50,
        ppid: 1,
        rssKb: 1,
        elapsedSeconds: 1,
        args: "claude",
        env: { SPUR_SESSION: "api-1" },
      },
    ];
    const scan = await scanUnownedAgentProcesses("/data");
    expect(scan.status).toBe("ok");
    if (scan.status !== "ok") throw new Error("unreachable");
    expect(scan.processes).toEqual([
      {
        pid: 50,
        rssKb: 1,
        elapsedSeconds: 1,
        sessionId: "api-1",
        agent: "claude",
        worktreePath: "/tmp/spur-worktrees/api/api-1",
        reason: "terminal_record",
      },
    ]);
  });

  it.each(["stopped", "paused", "spawning", "errored"] as const)(
    "does not flag a live process under a %s record",
    async (status) => {
      listSessionsMock.mockReturnValue([session({ id: "api-1", status })]);
      fakeTable = [
        {
          pid: 60,
          ppid: 1,
          rssKb: 1,
          elapsedSeconds: 1,
          args: "claude",
          env: { SPUR_SESSION: "api-1" },
        },
      ];
      const scan = await scanUnownedAgentProcesses("/data");
      expect(scan).toEqual({ status: "ok", processes: [] });
    },
  );

  it("reports 'unavailable' -> checkAgentProcessOwnership 'cannot determine', ok:true, severity info", async () => {
    envReadable = false;
    const scan = await scanUnownedAgentProcesses("/data");
    expect(scan).toEqual({ status: "unavailable" });
    const check = await checkAgentProcessOwnership("/data");
    expect(check).toEqual({
      id: "agent-process-ownership",
      ok: true,
      severity: "info",
      detail: "cannot determine agent process ownership on this platform",
    });
  });

  it("includes pid, agent, rss and age in a seeded finding's detail string", async () => {
    listSessionsMock.mockReturnValue([session({ id: "api-1", status: "completed" })]);
    fakeTable = [
      {
        pid: 70,
        ppid: 1,
        rssKb: 204_800,
        elapsedSeconds: 125,
        args: "claude",
        env: { SPUR_SESSION: "api-1" },
      },
    ];
    const check = await checkAgentProcessOwnership("/data");
    expect(check.ok).toBe(false);
    expect(check.severity).toBe("warn");
    expect(check.detail).toContain("pid 70");
    expect(check.detail).toContain("agent claude");
    expect(check.detail).toContain("rss 200.0MB");
    expect(check.detail).toContain("age 2m");
  });

  it("unknown_session carries the inferred agent and the mocked cwd as worktreePath", async () => {
    listSessionsMock.mockReturnValue([session({ id: "api-1", status: "running" })]);
    cwdByPid = new Map([[80, "/tmp/spur-runtime-abc/v2"]]);
    fakeTable = [
      {
        pid: 80,
        ppid: 1,
        rssKb: 1,
        elapsedSeconds: 1,
        args: "claude",
        env: { SPUR_SESSION: "gone-session" },
      },
    ];
    const scan = await scanUnownedAgentProcesses("/data");
    expect(scan.status).toBe("ok");
    if (scan.status !== "ok") throw new Error("unreachable");
    expect(scan.processes).toEqual([
      {
        pid: 80,
        rssKb: 1,
        elapsedSeconds: 1,
        sessionId: "gone-session",
        agent: "claude",
        worktreePath: "/tmp/spur-runtime-abc/v2",
        reason: "unknown_session",
      },
    ]);
    expect(readProcessCwdMock).toHaveBeenCalledWith(80);
  });

  it("an unresolvable cwd yields worktreePath '' and stays unknown_session", async () => {
    listSessionsMock.mockReturnValue([session({ id: "api-1", status: "running" })]);
    fakeTable = [
      {
        pid: 81,
        ppid: 1,
        rssKb: 1,
        elapsedSeconds: 1,
        args: "claude",
        env: { SPUR_SESSION: "gone-session-2" },
      },
    ];
    const scan = await scanUnownedAgentProcesses("/data");
    expect(scan.status).toBe("ok");
    if (scan.status !== "ok") throw new Error("unreachable");
    expect(scan.processes).toEqual([
      {
        pid: 81,
        rssKb: 1,
        elapsedSeconds: 1,
        sessionId: "gone-session-2",
        agent: "claude",
        worktreePath: "",
        reason: "unknown_session",
      },
    ]);
  });

  it("an ambiguous matcher (two agents match the same args) yields agent: null", async () => {
    listSessionsMock.mockReturnValue([
      session({ id: "claude-sess", status: "running", agent: "claude" }),
      session({ id: "cursor-sess", status: "running", agent: "cursor" }),
    ]);
    fakeTable = [
      {
        pid: 82,
        ppid: 1,
        rssKb: 1,
        elapsedSeconds: 1,
        // Bare "agent" matches cursor's matcher AND claude's matcher (both
        // resolve to the literal "agent" set below).
        args: "agent",
        env: { SPUR_SESSION: "gone-session-3" },
      },
    ];
    agentProcessMatchersMock.mockImplementationOnce((agent: AgentName) =>
      agent === "cursor" ? ["cursor-agent", "agent"] : ["agent"],
    );
    const scan = await scanUnownedAgentProcesses("/data");
    expect(scan.status).toBe("ok");
    if (scan.status !== "ok") throw new Error("unreachable");
    expect(scan.processes[0]?.agent).toBeNull();
    expect(scan.processes[0]?.reason).toBe("unknown_session");
  });

  it("emits foreign_instance when the record-less session id resolves in a foreign dataDir", async () => {
    listSessionsMock.mockImplementation((dir: string) => {
      if (dir === "/data") return [];
      if (dir === "/foreign-data") {
        return [
          session({
            id: "foreign-session",
            status: "running",
            agent: "codex",
            worktreePath: "/tmp/foreign-worktree",
          }),
        ];
      }
      return [];
    });
    fakeTable = [
      {
        pid: 90,
        ppid: 1,
        rssKb: 1,
        elapsedSeconds: 1,
        args: "codex",
        env: { SPUR_SESSION: "foreign-session" },
      },
    ];
    // scanUnownedAgentProcesses needs a non-empty matcherSet of its own —
    // seed it via a dummy own-dataDir session so the codex matcher compiles.
    listSessionsMock.mockImplementationOnce((dir: string) => {
      if (dir === "/data") return [session({ id: "other", status: "running", agent: "codex" })];
      return [];
    });
    const scan = await scanUnownedAgentProcesses("/data", {
      resolveForeignDataDirs: () => ["/foreign-data"],
    });
    expect(scan.status).toBe("ok");
    if (scan.status !== "ok") throw new Error("unreachable");
    expect(scan.processes).toEqual([
      {
        pid: 90,
        rssKb: 1,
        elapsedSeconds: 1,
        sessionId: "foreign-session",
        agent: "codex",
        worktreePath: "/tmp/foreign-worktree",
        reason: "foreign_instance",
      },
    ]);
  });

  it("a TERMINAL foreign record (completed/killed) stays unknown_session at warn, never foreign_instance", async () => {
    listSessionsMock.mockImplementationOnce((dir: string) => {
      if (dir === "/data") return [session({ id: "other", status: "running", agent: "codex" })];
      return [];
    });
    listSessionsMock.mockImplementation((dir: string) => {
      if (dir === "/data") return [];
      if (dir === "/foreign-data") {
        return [
          session({
            id: "foreign-session-terminal",
            status: "completed",
            agent: "codex",
            worktreePath: "/tmp/foreign-worktree",
          }),
        ];
      }
      return [];
    });
    fakeTable = [
      {
        pid: 93,
        ppid: 1,
        rssKb: 1,
        elapsedSeconds: 1,
        args: "codex",
        env: { SPUR_SESSION: "foreign-session-terminal" },
      },
    ];
    const scan = await scanUnownedAgentProcesses("/data", {
      resolveForeignDataDirs: () => ["/foreign-data"],
    });
    expect(scan.status).toBe("ok");
    if (scan.status !== "ok") throw new Error("unreachable");
    expect(scan.processes).toHaveLength(1);
    expect(scan.processes[0]?.reason).toBe("unknown_session");
  });

  it.each([
    ["non-terminal-first", ["/foreign-nonterminal", "/foreign-terminal"]],
    ["terminal-first", ["/foreign-terminal", "/foreign-nonterminal"]],
  ] as const)(
    "a terminal foreign record wins over a non-terminal one for the same sessionId, regardless of iteration order (%s)",
    async (_label, foreignDirOrder) => {
      listSessionsMock.mockImplementationOnce((dir: string) => {
        if (dir === "/data") return [session({ id: "other", status: "running", agent: "codex" })];
        return [];
      });
      listSessionsMock.mockImplementation((dir: string) => {
        if (dir === "/data") return [];
        if (dir === "/foreign-nonterminal") {
          return [
            session({
              id: "foreign-session-collision",
              status: "running",
              agent: "cursor",
              worktreePath: "/tmp/foreign-worktree-nonterminal",
            }),
          ];
        }
        if (dir === "/foreign-terminal") {
          return [
            session({
              id: "foreign-session-collision",
              status: "killed",
              agent: "codex",
              worktreePath: "/tmp/foreign-worktree-terminal",
            }),
          ];
        }
        return [];
      });
      fakeTable = [
        {
          pid: 96,
          ppid: 1,
          rssKb: 1,
          elapsedSeconds: 1,
          args: "codex",
          env: { SPUR_SESSION: "foreign-session-collision" },
        },
      ];
      const scan = await scanUnownedAgentProcesses("/data", {
        resolveForeignDataDirs: () => foreignDirOrder,
      });
      expect(scan.status).toBe("ok");
      if (scan.status !== "ok") throw new Error("unreachable");
      expect(scan.processes).toHaveLength(1);
      expect(scan.processes[0]?.reason).toBe("unknown_session");
    },
  );

  it("a foreign-only scan renders ok:true, severity:info via checkAgentProcessOwnership", async () => {
    resolveRegisteredDataDirsResult = ["/foreign-data"];
    listSessionsMock.mockImplementation((dir: string) => {
      if (dir === "/data") return [session({ id: "other", status: "running", agent: "codex" })];
      if (dir === "/foreign-data") {
        return [
          session({
            id: "foreign-session",
            status: "running",
            agent: "codex",
            worktreePath: "/tmp/foreign-worktree",
          }),
        ];
      }
      return [];
    });
    fakeTable = [
      {
        pid: 91,
        ppid: 1,
        rssKb: 1,
        elapsedSeconds: 1,
        args: "codex",
        env: { SPUR_SESSION: "foreign-session" },
      },
    ];
    const check = await checkAgentProcessOwnership("/data");
    expect(check).toEqual({
      id: "agent-process-ownership",
      ok: true,
      severity: "info",
      detail: "1 live agent process(es) belong to another registered instance (foreign_instance)",
    });
  });

  it("falls back to unknown_session at warn when the foreign dataDir cannot resolve the session id", async () => {
    resolveRegisteredDataDirsResult = ["/foreign-data"];
    listSessionsMock.mockImplementation((dir: string) => {
      if (dir === "/data") return [session({ id: "other", status: "running", agent: "codex" })];
      if (dir === "/foreign-data") return [];
      return [];
    });
    fakeTable = [
      {
        pid: 92,
        ppid: 1,
        rssKb: 1,
        elapsedSeconds: 1,
        args: "codex",
        env: { SPUR_SESSION: "unresolvable-session" },
      },
    ];
    const check = await checkAgentProcessOwnership("/data");
    expect(check.ok).toBe(false);
    expect(check.severity).toBe("warn");
    expect(check.detail).toContain("unresolvable-session");
    expect(check.detail).toContain("unknown_session");
  });

  it("never resolves foreign dataDirs when every process is record-owned (lazy gate)", async () => {
    listSessionsMock.mockReturnValue([session({ id: "api-1", status: "running" })]);
    fakeTable = [
      {
        pid: 94,
        ppid: 1,
        rssKb: 1,
        elapsedSeconds: 1,
        args: "claude",
        env: { SPUR_SESSION: "api-1" },
      },
    ];
    const check = await checkAgentProcessOwnership("/data");
    expect(check.ok).toBe(true);
    expect(resolveRegisteredDataDirsMock).toHaveBeenCalledTimes(0);
  });

  it("resolves foreign dataDirs at most once when a record-less process exists", async () => {
    listSessionsMock.mockReturnValue([session({ id: "api-1", status: "running" })]);
    fakeTable = [
      {
        pid: 95,
        ppid: 1,
        rssKb: 1,
        elapsedSeconds: 1,
        args: "claude",
        env: { SPUR_SESSION: "gone-session-lazy" },
      },
    ];
    const check = await checkAgentProcessOwnership("/data");
    expect(check.ok).toBe(false);
    expect(resolveRegisteredDataDirsMock.mock.calls.length).toBeLessThanOrEqual(1);
  });
});

// Only the explicit self/ancestor controls should put the runner in the table.
const adoptiveParentPid = process.pid + 1;
const tmuxPid = process.pid + 2;
const detachedPid = process.pid + 3;
const secondDetachedPid = process.pid + 4;
const thirdDetachedPid = process.pid + 5;

describe("terminateDetachedSessionProcesses", () => {
  const TOOL_DIR = "/data/session-tools/api-1";
  const markers = (launch: string, toolDir = TOOL_DIR, session = "api-1") => ({
    SPUR_SESSION: session,
    SPUR_SESSION_TOOL_DIR: toolDir,
    SPUR_AGENT_LAUNCH_ID: launch,
  });
  const proc = (pid: number, ppid: number, env: Record<string, string>): FakeProc => ({
    pid,
    ppid,
    rssKb: 1,
    elapsedSeconds: 1,
    args: `detached-${pid}`,
    env,
    sid: pid,
  });
  const setTable = (rows: FakeProc[]) => {
    fakeTable = rows;
    identities = new Map(rows.map((row) => [row.pid, `start-${row.pid}`]));
  };
  const sweep = (tmuxServerPid: number | null = tmuxPid) =>
    terminateDetachedSessionProcesses(
      { sessionId: "api-1", sessionToolDir: TOOL_DIR, tmuxServerPid },
      { hupGraceMs: 0, termGraceMs: 0, killGraceMs: 0 },
    );
  const signalled = () => signalPidMock.mock.calls.map(([pid]) => pid).sort((a, b) => a - b);

  it.each(["identity-before", "markers", "identity-after"] as const)(
    "cancellation after held %s prevents detached termination",
    async (boundary) => {
      setTable([proc(detachedPid, adoptiveParentPid, markers("L1"))]);
      const identity = `start-${detachedPid}`;
      const controller = new AbortController();
      let release!: () => void;
      let started!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const reached = new Promise<void>((resolve) => {
        started = resolve;
      });
      if (boundary === "markers") {
        readProcessEnvValuesMock.mockImplementationOnce(async () => {
          started();
          await held;
          return { status: "ok", values: markers("L1") };
        });
      } else {
        if (boundary === "identity-after") readProcessIdentityMock.mockResolvedValueOnce(identity);
        readProcessIdentityMock.mockImplementationOnce(async () => {
          started();
          await held;
          return identity;
        });
      }
      const pass = terminateDetachedSessionProcesses(
        { sessionId: "api-1", sessionToolDir: TOOL_DIR, tmuxServerPid: null },
        { signal: controller.signal },
      );
      const rejected = expect(pass).rejects.toMatchObject({ name: "AbortError" });
      try {
        await reached;
        controller.abort();
        release();
        await rejected;
        expect(signalPidMock).not.toHaveBeenCalled();
      } finally {
        release();
        await rejected;
      }
    },
  );

  it("signals a subreaper-adopted daemon and its child, any launch generation", async () => {
    setTable([
      proc(detachedPid, adoptiveParentPid, markers("L1")),
      proc(secondDetachedPid, detachedPid, markers("L1")),
      proc(thirdDetachedPid, adoptiveParentPid, markers("L0")),
    ]);
    expect(await sweep()).toEqual({ status: "clear", matched: 3 });
    expect(signalled()).toEqual([detachedPid, secondDetachedPid, thirdDetachedPid]);
  });

  it("with agentLaunchId signals only that exact launch", async () => {
    setTable([
      proc(detachedPid, adoptiveParentPid, markers("L1")),
      proc(secondDetachedPid, adoptiveParentPid, markers("L2")),
    ]);
    expect(
      await terminateDetachedSessionProcesses(
        {
          sessionId: "api-1",
          sessionToolDir: TOOL_DIR,
          tmuxServerPid: tmuxPid,
          agentLaunchId: "L1",
        },
        { hupGraceMs: 0, termGraceMs: 0, killGraceMs: 0 },
      ),
    ).toEqual({ status: "clear", matched: 1 });
    expect(signalled()).toEqual([detachedPid]);
  });

  it.each([
    ["sidecar with empty launch id", markers("")],
    ["other instance tool dir", markers("L1", "/other/session-tools/api-1")],
    ["other session id", markers("L1", TOOL_DIR, "api-2")],
    ["no markers", {}],
  ])("does not signal %s", async (_label, env) => {
    setTable([
      proc(detachedPid, adoptiveParentPid, env),
      proc(secondDetachedPid, adoptiveParentPid, markers("L1")),
    ]);
    await sweep();
    expect(signalled()).toEqual([secondDetachedPid]);
  });

  it("does not signal a row whose identity changes between reads", async () => {
    setTable([
      proc(detachedPid, adoptiveParentPid, markers("L1")),
      proc(secondDetachedPid, adoptiveParentPid, markers("L1")),
    ]);
    // The sweep's second identity read of the first process sees a different token. The
    // termination re-check uses its own reader, so only the sweep's after-read
    // can reject the row.
    let identityReads = 0;
    readProcessIdentityMock.mockImplementation(async (pid: number) =>
      pid === detachedPid && ++identityReads === 2 ? "replacement" : (identities.get(pid) ?? null),
    );
    try {
      await terminateDetachedSessionProcesses(
        { sessionId: "api-1", sessionToolDir: TOOL_DIR, tmuxServerPid: tmuxPid },
        {
          hupGraceMs: 0,
          termGraceMs: 0,
          killGraceMs: 0,
          readIdentity: async (pid) => identities.get(pid) ?? null,
        },
      );
    } finally {
      readProcessIdentityMock.mockImplementation(
        async (pid: number) => identities.get(pid) ?? null,
      );
    }
    expect(signalled()).toEqual([secondDetachedPid]);
  });

  it("returns unavailable without signalling when env is unreadable", async () => {
    setTable([proc(detachedPid, adoptiveParentPid, markers("L1"))]);
    envReadable = false;
    expect(await sweep()).toEqual({ status: "unavailable" });
    expect(signalPidMock).not.toHaveBeenCalled();
  });

  it("returns unavailable without signalling when the process table is unavailable", async () => {
    setTable([proc(detachedPid, adoptiveParentPid, markers("L1"))]);
    processSnapshotUnavailable = true;
    expect(await sweep()).toEqual({ status: "unavailable" });
    expect(signalPidMock).not.toHaveBeenCalled();
  });

  it("returns unavailable when this process carries the session id", async () => {
    setTable([proc(detachedPid, adoptiveParentPid, markers("L1"))]);
    vi.stubEnv("SPUR_SESSION", "api-1");
    try {
      expect(await sweep()).toEqual({ status: "unavailable" });
    } finally {
      vi.unstubAllEnvs();
    }
    expect(signalPidMock).not.toHaveBeenCalled();
  });

  it("never signals this process or its ancestors", async () => {
    const ancestorPid = process.pid + 10;
    const parentPid = ancestorPid + 1;
    setTable([
      proc(ancestorPid, 1, markers("L1")),
      proc(parentPid, ancestorPid, markers("L1")),
      proc(process.pid, parentPid, markers("L1")),
      proc(detachedPid, adoptiveParentPid, markers("L1")),
    ]);
    await sweep();
    expect(signalled()).toEqual([detachedPid]);
  });

  it("never signals the tmux server, even carrying all markers", async () => {
    setTable([
      proc(tmuxPid, adoptiveParentPid, markers("L1")),
      proc(detachedPid, adoptiveParentPid, markers("L1")),
    ]);
    await sweep(tmuxPid);
    expect(signalled()).toEqual([detachedPid]);
  });

  it("signals every marked row when no tmux server exists", async () => {
    setTable([
      proc(tmuxPid, adoptiveParentPid, markers("L1")),
      proc(detachedPid, adoptiveParentPid, markers("L1")),
    ]);
    await sweep(null);
    expect(signalled()).toEqual([tmuxPid, detachedPid]);
  });

  it("reads each candidate environ once", async () => {
    setTable([
      proc(detachedPid, adoptiveParentPid, markers("L1")),
      proc(secondDetachedPid, adoptiveParentPid, {}),
      proc(thirdDetachedPid, detachedPid, {}),
    ]);
    await sweep();
    expect(readProcessEnvValuesMock.mock.calls.map(([pid]) => pid)).toEqual([
      detachedPid,
      secondDetachedPid,
      thirdDetachedPid,
    ]);
    expect(readProcessEnvValueMock).not.toHaveBeenCalled();
  });

  it("reports how many pids it matched", async () => {
    setTable([
      proc(detachedPid, adoptiveParentPid, markers("L1")),
      proc(secondDetachedPid, adoptiveParentPid, markers("L1")),
    ]);
    expect(await sweep()).toEqual({ status: "clear", matched: 2 });
    setTable([proc(detachedPid, adoptiveParentPid, markers(""))]);
    expect(await sweep()).toEqual({ status: "clear", matched: 0 });
  });
});

describe("listDetachedSessionOwners", () => {
  const rows = (...specs: [number, number, Record<string, string>][]): FakeProc[] =>
    specs.map(([pid, ppid, env]) => ({
      pid,
      ppid,
      rssKb: 1,
      elapsedSeconds: 1,
      args: `detached-${pid}`,
      env,
      sid: pid,
    }));
  const owned = (id: string, launch = "L1") => ({
    SPUR_SESSION: id,
    SPUR_SESSION_TOOL_DIR: `/data/session-tools/${id}`,
    SPUR_AGENT_LAUNCH_ID: launch,
  });
  const list = (tmuxServerPid: number | null = null) =>
    listDetachedSessionOwners({
      toolDirFor: (id) => `/data/session-tools/${id}`,
      tmuxServerPid,
    });

  it("cancellation after a held marker read stops serial discovery", async () => {
    fakeTable = rows(
      [detachedPid, adoptiveParentPid, owned("a")],
      [secondDetachedPid, adoptiveParentPid, owned("b")],
    );
    const controller = new AbortController();
    let release!: () => void;
    let started!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reached = new Promise<void>((resolve) => {
      started = resolve;
    });
    readProcessEnvValuesMock.mockImplementationOnce(async () => {
      started();
      await held;
      return { status: "ok", values: owned("a") };
    });
    const pass = listDetachedSessionOwners({
      toolDirFor: (id) => `/data/session-tools/${id}`,
      tmuxServerPid: null,
      signal: controller.signal,
    });
    const rejected = expect(pass).rejects.toMatchObject({ name: "AbortError" });
    try {
      await reached;
      controller.abort();
      release();
      await rejected;
      expect(readProcessEnvValuesMock.mock.calls.map(([pid]) => pid)).toEqual([detachedPid]);
    } finally {
      release();
      await rejected;
    }
  });

  it("lists owners under this tool dir root once, excluding controls", async () => {
    fakeTable = rows(
      [detachedPid, adoptiveParentPid, owned("a")],
      [secondDetachedPid, detachedPid, owned("a")],
      [thirdDetachedPid, adoptiveParentPid, owned("b", "")],
      [
        thirdDetachedPid + 1,
        adoptiveParentPid,
        { ...owned("c"), SPUR_SESSION_TOOL_DIR: "/other/session-tools/c" },
      ],
      [thirdDetachedPid + 2, adoptiveParentPid, { SPUR_AGENT_LAUNCH_ID: "L1" }],
      [thirdDetachedPid + 3, adoptiveParentPid, {}],
    );
    expect(await list()).toEqual({ status: "ok", sessionIds: ["a"] });
  });

  it("does not list an owner whose only marked pid is an ancestor or the tmux server", async () => {
    const ancestorPid = process.pid + 10;
    fakeTable = rows(
      [ancestorPid, 1, owned("anc")],
      [process.pid, ancestorPid, {}],
      [tmuxPid, adoptiveParentPid, owned("tmux")],
    );
    expect(await list(tmuxPid)).toEqual({ status: "ok", sessionIds: [] });
  });

  it("is unavailable when env or the process table is unreadable", async () => {
    fakeTable = rows([detachedPid, adoptiveParentPid, owned("a")]);
    envReadable = false;
    expect(await list()).toEqual({ status: "unavailable" });
    envReadable = true;
    processSnapshotUnavailable = true;
    expect(await list()).toEqual({ status: "unavailable" });
  });
});
