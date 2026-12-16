import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as ChildProcess from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as HostInstall from "../../src/host-install.js";
import type * as ReleasesCache from "../../src/releases-cache.js";

const { getReleasesMock, runNpmInitMock } = vi.hoisted(() => ({
  getReleasesMock: vi.fn(),
  runNpmInitMock: vi.fn(),
}));

const execFileSyncCalls: { file: string; args: string[] }[] = [];
const spawnCalls: { file: string; args: string[] }[] = [];
let systemdRunAvailable = true;
let spawnUnrefCount = 0;

vi.mock("../../src/releases-cache.js", async () => {
  const actual = await vi.importActual<typeof ReleasesCache>("../../src/releases-cache.js");
  return { ...actual, getReleases: getReleasesMock };
});

vi.mock("../../src/host-install.js", async () => {
  const actual = await vi.importActual<typeof HostInstall>("../../src/host-install.js");
  return { ...actual, runNpmInit: runNpmInitMock };
});

vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof ChildProcess>("node:child_process");
  return {
    ...actual,
    execFileSync: (file: string, args: string[]) => {
      execFileSyncCalls.push({ file, args: [...args] });
      if (file === "systemd-run" && !systemdRunAvailable) {
        throw new Error("systemd-run: command not found");
      }
      return "";
    },
    spawn: (file: string, args: string[]) => {
      spawnCalls.push({ file, args: [...args] });
      return {
        pid: 4321,
        unref: () => {
          spawnUnrefCount += 1;
        },
      };
    },
  };
});

import {
  createRealUpdateDeps,
  reinitUnits,
  resolveInstallPrefix,
  runUpdate,
  runUpdateMonitor,
  type UpdateDeps,
} from "../../src/update.js";
import type { SpurLogEntry } from "../../src/event-log.js";
import type { ProbeResult, ProbeTarget } from "../../src/update-health.js";
import type { RollbackState } from "../../src/update-state.js";

const EMPTY_STATE: RollbackState = { version: 1, lastKnownGood: null, inProgress: null };

// Reinit fixtures install units below their fake HOME, independently of the runner.
beforeEach(() => vi.stubEnv("XDG_CONFIG_HOME", undefined));
afterEach(() => vi.unstubAllEnvs());

type LoggedEvent = Omit<SpurLogEntry, "timestamp">;

interface RunFake {
  deps: UpdateDeps;
  events: string[];
  loggedEvents: LoggedEvent[];
  installLog: string[];
  lockCounts: { acquired: number; released: number };
  state: () => RollbackState;
}

function buildRunFake(opts: {
  initialState: RollbackState;
  probe?: (target: ProbeTarget) => ProbeResult;
  currentVersion?: string;
  pidAlive?: boolean;
}): RunFake {
  let state = opts.initialState;
  const events: string[] = [];
  const loggedEvents: LoggedEvent[] = [];
  const installLog: string[] = [];
  const lockCounts = { acquired: 0, released: 0 };
  const current = opts.currentVersion ?? "0.1.5";
  const deps: UpdateDeps = {
    now: () => 1_700_000_000_000,
    sleep: () => Promise.resolve(),
    probe: (target) => Promise.resolve(opts.probe?.(target) ?? { ok: true }),
    unitState: () => Promise.resolve("active"),
    installVersion: (target) => {
      installLog.push(target);
      events.push(`install:${target}`);
    },
    reinit: () => {
      events.push("reinit");
    },
    currentVersion: current,
    readInstalledVersion: () => current,
    readState: () => state,
    writeState: (next) => {
      state = next;
      events.push(`write:${next.inProgress?.phase ?? "cleared"}`);
    },
    readWebPort: () => 4311,
    readDaemonPort: () => 4310,
    readMcpPort: () => 4311,
    requiredServices: () => ["daemon", "web", "mcp"],
    launch: () => {
      events.push("launch");
      return { kind: "process", pid: 7 };
    },
    stopMonitor: () => {
      events.push("stop");
    },
    pidAlive: () => opts.pidAlive ?? false,
    unitActive: () => false,
    log: () => undefined,
    logEvent: (event, entry) => {
      loggedEvents.push({ event, ...entry });
      events.push(`event:${event}`);
    },
    recordDeployFailure: (failure) => {
      events.push(`deploy-failure:${failure.version}:${failure.failureKind}`);
    },
    acquireUpdateLock: () => {
      lockCounts.acquired += 1;
      return () => {
        lockCounts.released += 1;
      };
    },
  };
  return { deps, events, loggedEvents, installLog, lockCounts, state: () => state };
}

function monitoringState(pid: number): RollbackState {
  return {
    version: 1,
    lastKnownGood: { version: "0.1.5", healthyAt: "2026-07-12T00:00:00.000Z" },
    inProgress: {
      fromVersion: "0.1.5",
      toVersion: "0.2.0",
      monitor: { kind: "process", pid },
      startedAt: "2026-07-12T00:00:00.000Z",
      phase: "monitoring",
    },
  };
}

describe("runUpdate", () => {
  beforeEach(() => {
    process.env["SPUR_UPDATE_FORCE"] = "1";
    execFileSyncCalls.length = 0;
    spawnCalls.length = 0;
    spawnUnrefCount = 0;
    systemdRunAvailable = true;
    getReleasesMock.mockReset();
    getReleasesMock.mockResolvedValue({
      entries: [{ tag: "0.2.0", publishedAt: "2026-07-12T00:00:00.000Z" }],
      stale: false,
      error: null,
    });
  });

  afterEach(() => {
    delete process.env["SPUR_UPDATE_FORCE"];
    vi.restoreAllMocks();
  });

  it("refuses on an unhealthy preflight and leaves state untouched", async () => {
    const fake = buildRunFake({
      initialState: EMPTY_STATE,
      probe: () => ({ ok: false, reason: "http-error" }),
    });
    await expect(runUpdate("/tmp/cli.js", {}, fake.deps)).rejects.toThrow("preflight");
    expect(fake.events).toEqual([]);
    expect(fake.installLog).toEqual([]);
    expect(fake.lockCounts).toEqual({ acquired: 1, released: 1 });
  });

  it("proceeds under --force on an unhealthy host but does not overwrite lastKnownGood", async () => {
    const initial: RollbackState = {
      version: 1,
      lastKnownGood: { version: "0.1.0", healthyAt: "2026-01-01T00:00:00.000Z" },
      inProgress: null,
    };
    const fake = buildRunFake({
      initialState: initial,
      probe: () => ({ ok: false, reason: "http-error" }),
    });
    await runUpdate("/tmp/cli.js", { force: true }, fake.deps);
    expect(fake.installLog).toEqual(["latest"]);
    expect(fake.events).toContain("launch");
    expect(fake.state().lastKnownGood).toEqual({
      version: "0.1.0",
      healthyAt: "2026-01-01T00:00:00.000Z",
    });
    expect(fake.state().inProgress?.phase).toBe("monitoring");
  });

  it("logs cli.update.started before installing", async () => {
    const fake = buildRunFake({ initialState: EMPTY_STATE });
    await runUpdate("/tmp/cli.js", { force: true }, fake.deps);
    expect(fake.loggedEvents).toEqual([
      {
        event: "cli.update.started",
        level: "info",
        details: { from: "0.1.5", to: "latest", force: true },
      },
    ]);
    expect(fake.events.indexOf("event:cli.update.started")).toBeLessThan(
      fake.events.indexOf("install:latest"),
    );
  });

  it("on a healthy host records the anchor, installs, then launches the monitor in order", async () => {
    const fake = buildRunFake({ initialState: EMPTY_STATE });
    await runUpdate("/tmp/cli.js", {}, fake.deps);
    expect(fake.events).toEqual([
      "write:installing",
      "event:cli.update.started",
      "install:latest",
      "reinit",
      "launch",
      "write:monitoring",
    ]);
    expect(fake.state().lastKnownGood).toEqual({
      version: "0.1.5",
      healthyAt: expect.any(String),
    });
    expect(fake.state().inProgress?.monitor).toEqual({ kind: "process", pid: 7 });
    expect(fake.lockCounts).toEqual({ acquired: 1, released: 1 });
  });

  it("refuses when a live in-progress monitor exists", async () => {
    const fake = buildRunFake({ initialState: monitoringState(9), pidAlive: true });
    await expect(runUpdate("/tmp/cli.js", {}, fake.deps)).rejects.toThrow("already running");
    expect(fake.installLog).toEqual([]);
    expect(fake.lockCounts).toEqual({ acquired: 1, released: 1 });
  });

  it.each(["install", "reinit"] as const)(
    "records a terminal %s failure under the lease without claiming health",
    async (stage) => {
      const fake = buildRunFake({ initialState: EMPTY_STATE });
      let installed = "0.1.5";
      fake.deps.readInstalledVersion = () => installed;
      const failure = Object.assign(new Error(`${stage} failed`), { status: 1 });
      fake.deps.installVersion = () => {
        if (stage === "install") throw failure;
        installed = "0.2.0";
      };
      fake.deps.reinit = () => {
        throw failure;
      };
      const write = fake.deps.writeState;
      let anchor: RollbackState["lastKnownGood"] = null;
      fake.deps.writeState = (state) => {
        expect(fake.lockCounts).toEqual({ acquired: 1, released: 0 });
        if (state.inProgress?.phase === "installing") anchor = state.lastKnownGood;
        write(state);
      };

      await expect(runUpdate("/tmp/cli.js", { version: "0.2.0" }, fake.deps)).rejects.toBe(failure);
      expect(fake.state()).toMatchObject({
        lastKnownGood: { version: "0.1.5" },
        inProgress: null,
        lastFailure: {
          fromVersion: "0.1.5",
          toVersion: "0.2.0",
          stage,
          installedVersion: installed,
          exitCode: 1,
          startedAt: expect.any(String),
          finishedAt: expect.any(String),
        },
      });
      expect(fake.events).not.toContain("launch");
      expect(fake.state().lastKnownGood).toBe(anchor);
      expect(fake.events.some((event) => event.startsWith("deploy-failure:"))).toBe(false);
      expect(fake.lockCounts).toEqual({ acquired: 1, released: 1 });
      const terminal = fake.state();
      // Late health and a detached monitor cannot commit a failed attempt.
      await runUpdateMonitor("/tmp/cli.js", fake.deps);
      expect(fake.state()).toBe(terminal);

      // A later explicit request still passes the existing preflight gate.
      fake.deps.probe = async () => ({ ok: false, reason: "http-error" });
      await expect(runUpdate("/tmp/cli.js", {}, fake.deps)).rejects.toThrow("preflight");
      expect(fake.state()).toBe(terminal);
      fake.deps.probe = async () => ({ ok: true });
      fake.deps.installVersion = () => {};
      fake.deps.reinit = () => {};
      fake.deps.writeState = (state) => {
        if (state.inProgress?.phase === "installing") expect(state.lastFailure).toBeUndefined();
        write(state);
      };
      await runUpdate("/tmp/cli.js", {}, fake.deps);
      expect(fake.state().inProgress?.phase).toBe("monitoring");
      expect(fake.state().lastKnownGood?.version).toBe("0.1.5");
    },
  );

  it("records unknown installed version when failed installation metadata is unreadable", async () => {
    const fake = buildRunFake({ initialState: EMPTY_STATE });
    fake.deps.installVersion = () => {
      throw new Error("install failed");
    };
    fake.deps.readInstalledVersion = () => {
      throw new Error("missing package");
    };
    await expect(runUpdate("/tmp/cli.js", {}, fake.deps)).rejects.toThrow("install failed");
    expect(fake.state().lastFailure).toMatchObject({ installedVersion: null, exitCode: null });
  });

  it("surfaces terminal-record write errors and still releases the settled installer lease", async () => {
    const fake = buildRunFake({ initialState: EMPTY_STATE });
    fake.deps.reinit = () => {
      throw new Error("reinit failed");
    };
    const write = fake.deps.writeState;
    fake.deps.writeState = (state) => {
      if (state.lastFailure) throw new Error("state disk unavailable");
      write(state);
    };
    await expect(runUpdate("/tmp/cli.js", {}, fake.deps)).rejects.toThrow("state disk unavailable");
    expect(fake.lockCounts).toEqual({ acquired: 1, released: 1 });
    expect(fake.events).not.toContain("launch");
  });

  it.each(["launch", "monitoring-write", "log"] as const)(
    "does not terminalize an accepted monitor when %s throws",
    async (boundary) => {
      const fake = buildRunFake({ initialState: EMPTY_STATE });
      const failure = new Error(`${boundary} failed`);
      let accepted = false;
      const monitor = { kind: "process" as const, pid: 7 };
      fake.deps.launch = () => {
        accepted = true;
        if (boundary === "launch") throw failure;
        return monitor;
      };
      const write = fake.deps.writeState;
      fake.deps.writeState = (state) => {
        expect(state.lastFailure).toBeUndefined();
        if (boundary === "monitoring-write" && state.inProgress?.phase === "monitoring") {
          throw failure;
        }
        write(state);
      };
      fake.deps.log = () => {
        if (boundary === "log") throw failure;
      };
      await expect(runUpdate("/tmp/cli.js", {}, fake.deps)).rejects.toBe(failure);
      expect(accepted).toBe(true);
      expect(fake.state().lastFailure).toBeUndefined();
      expect(fake.state().inProgress?.phase).toBe(boundary === "log" ? "monitoring" : "installing");
      if (boundary === "log") expect(fake.state().inProgress?.monitor).toBe(monitor);
      expect(fake.lockCounts).toEqual({ acquired: 1, released: 1 });
    },
  );

  it("supersedes a dead in-progress monitor without --force", async () => {
    const fake = buildRunFake({ initialState: monitoringState(9), pidAlive: false });
    await runUpdate("/tmp/cli.js", {}, fake.deps);
    expect(fake.events).not.toContain("stop");
    expect(fake.events).toContain("launch");
  });

  it("supersedes a live monitor under --force by stopping it first", async () => {
    const fake = buildRunFake({ initialState: monitoringState(9), pidAlive: true });
    await runUpdate("/tmp/cli.js", { force: true }, fake.deps);
    expect(fake.events).toContain("stop");
    expect(fake.events).toContain("launch");
  });

  it("rejects a pinned version that is not in the registry", async () => {
    getReleasesMock.mockResolvedValue({
      entries: [{ tag: "0.2.0", publishedAt: "2026-07-12T00:00:00.000Z" }],
      stale: false,
      error: null,
    });
    const fake = buildRunFake({ initialState: EMPTY_STATE });
    await expect(runUpdate("/tmp/cli.js", { version: "9.9.9" }, fake.deps)).rejects.toThrow(
      "not in registry",
    );
    expect(fake.events).toEqual([]);
  });

  it("accepts a pinned version that is in the registry", async () => {
    const fake = buildRunFake({ initialState: EMPTY_STATE });
    await runUpdate("/tmp/cli.js", { version: "0.2.0" }, fake.deps);
    expect(fake.installLog).toEqual(["0.2.0"]);
  });
});

describe("resolveInstallPrefix", () => {
  it("derives the prefix from an @shugaev/spur node_modules entrypoint", () => {
    expect(
      resolveInstallPrefix("/home/alek/.local/lib/node_modules/@shugaev/spur/dist/cli.js"),
    ).toBe("/home/alek/.local");
  });

  it("returns null for a source-checkout entrypoint outside the install layout", () => {
    expect(resolveInstallPrefix("/home/alek/spur/v2/dist/cli.js")).toBeNull();
  });
});

describe("createRealUpdateDeps installVersion", () => {
  beforeEach(() => {
    execFileSyncCalls.length = 0;
  });

  it("pins --prefix to the derived install prefix", () => {
    const deps = createRealUpdateDeps(
      "/home/alek/.local/lib/node_modules/@shugaev/spur/dist/cli.js",
      "/tmp/state.json",
    );
    deps.installVersion("0.2.0");
    const call = execFileSyncCalls.find((entry) => entry.file === "npm");
    expect(call?.args).toEqual([
      "install",
      "-g",
      "--prefix",
      "/home/alek/.local",
      "@shugaev/spur@0.2.0",
    ]);
  });

  it("omits --prefix for a source-checkout entrypoint", () => {
    const deps = createRealUpdateDeps("/home/alek/spur/v2/dist/cli.js", "/tmp/state.json");
    deps.installVersion("0.2.0");
    const call = execFileSyncCalls.find((entry) => entry.file === "npm");
    expect(call?.args).toEqual(["install", "-g", "@shugaev/spur@0.2.0"]);
  });

  it("acquires the same filesystem lock used by install-and-restart", () => {
    const deps = createRealUpdateDeps("/home/alek/spur/v2/dist/cli.js", "/tmp/state.json");
    const release = deps.acquireUpdateLock();
    const call = execFileSyncCalls.find((entry) => entry.file === "flock");
    expect(call?.args).toEqual(["--wait", "5", "3"]);
    release();
  });
});

describe("createRealUpdateDeps launch", () => {
  const originalHome = process.env["HOME"];

  beforeEach(() => {
    execFileSyncCalls.length = 0;
    spawnCalls.length = 0;
    spawnUnrefCount = 0;
    systemdRunAvailable = true;
  });

  afterEach(() => {
    if (originalHome === undefined) delete process.env["HOME"];
    else process.env["HOME"] = originalHome;
  });

  it("launches via systemd-run when it is available", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "spur-update-launch-"));
    const selectedConfig = join(stateDir, "instance.yaml");
    await writeFile(selectedConfig, "server:\n  port: 43218\n");
    const deps = createRealUpdateDeps("/tmp/cli.js", join(stateDir, "state.json"), selectedConfig);
    const ref = deps.launch();
    expect(ref).toEqual({ kind: "systemd", unit: "spur-update-monitor.service" });
    expect(execFileSyncCalls.some((call) => call.file === "systemd-run")).toBe(true);
    expect(execFileSyncCalls.find((call) => call.file === "systemd-run")?.args).toEqual(
      expect.arrayContaining(["--config", selectedConfig]),
    );
    expect(spawnCalls).toEqual([]);
  });

  it("retains selected update identity without daemon-only source secrets and rejects malformed fields", async () => {
    const dir = await mkdtemp(join(tmpdir(), "spur-update-secret-"));
    const selectedConfig = join(dir, "instance.yaml");
    await writeFile(
      selectedConfig,
      `server:\n  port: 43218\nmcp:\n  port: 43220\nprojects:\n  test:\n    path: ${dir}\n    sources:\n      telegram:\n        type: telegram\n        token: \${P2_DAEMON_ONLY_TOKEN}\n        allowedUsers: [123]\n`,
    );
    expect(process.env["P2_DAEMON_ONLY_TOKEN"]).toBeUndefined();
    const deps = createRealUpdateDeps("/tmp/cli.js", join(dir, "state.json"), selectedConfig);
    expect(deps.readDaemonPort()).toBe(43218);
    expect(deps.readMcpPort()).toBe(43220);
    deps.launch();
    expect(execFileSyncCalls.find((call) => call.file === "systemd-run")?.args).toEqual(
      expect.arrayContaining(["--config", selectedConfig]),
    );
    await writeFile(selectedConfig, "mcp:\n  port: wrong\n");
    expect(() =>
      createRealUpdateDeps("/tmp/cli.js", join(dir, "state.json"), selectedConfig),
    ).toThrow("mcp.port");
  });

  it("falls back to a detached, unref'd spawn when systemd-run is absent", async () => {
    systemdRunAvailable = false;
    const home = await mkdtemp(join(tmpdir(), "spur-update-home-"));
    process.env["HOME"] = home;
    const selectedConfig = join(home, "instance.yaml");
    await writeFile(selectedConfig, "server:\n  port: 43218\n");
    const deps = createRealUpdateDeps("/tmp/cli.js", join(home, "state.json"), selectedConfig);
    const ref = deps.launch();
    expect(ref).toEqual({ kind: "process", pid: 4321 });
    expect(spawnUnrefCount).toBe(1);
    const monitorSpawn = spawnCalls.find((call) => call.args.includes("update-monitor"));
    expect(monitorSpawn).toBeDefined();
    expect(monitorSpawn?.args).toEqual(expect.arrayContaining(["--config", selectedConfig]));
  });
});

describe("reinitUnits", () => {
  const originalHome = process.env["HOME"];
  const originalPath = process.env["PATH"];

  beforeEach(() => {
    runNpmInitMock.mockReset();
  });

  afterEach(() => {
    if (originalHome === undefined) delete process.env["HOME"];
    else process.env["HOME"] = originalHome;
    if (originalPath === undefined) delete process.env["PATH"];
    else process.env["PATH"] = originalPath;
  });

  it.each(["home", "xdg"] as const)(
    "preserves the deployed web port and external exposure with %s config",
    async (location) => {
      const home = await mkdtemp(join(tmpdir(), "spur-update-reinit-"));
      const configHome = join(home, location === "xdg" ? "custom-config" : ".config");
      if (location === "xdg") vi.stubEnv("XDG_CONFIG_HOME", configHome);
      const unitDir = join(configHome, "systemd", "user");
      await mkdir(unitDir, { recursive: true });
      await writeFile(
        join(unitDir, "spur-daemon.service"),
        "[Service]\nExecStart=/usr/bin/node cli.js\n",
        "utf-8",
      );
      await writeFile(
        join(unitDir, "spur-web.service"),
        "[Service]\nEnvironment=PORT=6200\nEnvironment=WEB_HOST=0.0.0.0\n",
        "utf-8",
      );
      process.env["HOME"] = home;

      reinitUnits("/tmp/cli.js");

      expect(runNpmInitMock).toHaveBeenCalledWith("/tmp/cli.js", {
        webPort: "6200",
        exposeWeb: true,
        tailscale: "off",
      });
    },
  );

  it("defaults to loopback:5555 when the web unit carries no overrides", async () => {
    const home = await mkdtemp(join(tmpdir(), "spur-update-reinit-"));
    const unitDir = join(home, ".config", "systemd", "user");
    await mkdir(unitDir, { recursive: true });
    await writeFile(
      join(unitDir, "spur-daemon.service"),
      "[Service]\nExecStart=/usr/bin/node cli.js\n",
      "utf-8",
    );
    await writeFile(
      join(unitDir, "spur-web.service"),
      "[Service]\nExecStart=/usr/bin/node server.js\n",
      "utf-8",
    );
    process.env["HOME"] = home;

    reinitUnits("/tmp/cli.js");

    expect(runNpmInitMock).toHaveBeenCalledWith("/tmp/cli.js", {
      webPort: "5555",
      exposeWeb: false,
      tailscale: "off",
    });
  });

  async function writeBoundHome(): Promise<string> {
    const home = await mkdtemp(join(tmpdir(), "spur-update-reinit-"));
    const unitDir = join(home, ".config", "systemd", "user");
    await mkdir(unitDir, { recursive: true });
    await writeFile(
      join(unitDir, "spur-daemon.service"),
      "[Service]\nExecStart=/usr/bin/node cli.js\n",
      "utf-8",
    );
    await writeFile(
      join(unitDir, "spur-web.service"),
      "[Service]\nEnvironment=PORT=4311\nEnvironment=WEB_HOST=127.0.0.1,100.64.0.1\n",
      "utf-8",
    );
    return home;
  }

  it("passes off for a live bind when the tailscale binary is gone, never an install", async () => {
    process.env["HOME"] = await writeBoundHome();
    process.env["PATH"] = await mkdtemp(join(tmpdir(), "spur-update-empty-path-"));

    reinitUnits("/tmp/cli.js");

    expect(runNpmInitMock).toHaveBeenCalledWith("/tmp/cli.js", {
      webPort: "4311",
      exposeWeb: false,
      tailscale: "off",
    });
  });

  it("sends the legacy --tailscale (keep), never the install flag, for a live bind with the binary", async () => {
    const bin = await mkdtemp(join(tmpdir(), "spur-update-bin-"));
    await writeFile(join(bin, "tailscale"), "#!/bin/sh\n", "utf-8");
    await chmod(join(bin, "tailscale"), 0o755);
    process.env["HOME"] = await writeBoundHome();
    process.env["PATH"] = bin;

    reinitUnits("/tmp/cli.js");

    expect(runNpmInitMock).toHaveBeenCalledWith("/tmp/cli.js", {
      webPort: "4311",
      exposeWeb: false,
      tailscale: "keep",
    });
  });
});

describe("createRealUpdateDeps reinit delegation", () => {
  const originalHome = process.env["HOME"];

  beforeEach(() => {
    runNpmInitMock.mockReset();
  });

  afterEach(() => {
    if (originalHome === undefined) delete process.env["HOME"];
    else process.env["HOME"] = originalHome;
  });

  it("routes the reinit dep through the shared reinitUnits function", async () => {
    const home = await mkdtemp(join(tmpdir(), "spur-update-reinit-"));
    const unitDir = join(home, ".config", "systemd", "user");
    await mkdir(unitDir, { recursive: true });
    await writeFile(
      join(unitDir, "spur-daemon.service"),
      "[Service]\nExecStart=/usr/bin/node cli.js\n",
      "utf-8",
    );
    await writeFile(
      join(unitDir, "spur-web.service"),
      "[Service]\nEnvironment=PORT=6200\nEnvironment=WEB_HOST=0.0.0.0\n",
      "utf-8",
    );
    process.env["HOME"] = home;

    const selectedConfig = join(home, "instance.yaml");
    await writeFile(selectedConfig, "server:\n  port: 43218\n");
    const deps = createRealUpdateDeps("/tmp/cli.js", join(home, "state.json"), selectedConfig);
    deps.reinit();

    expect(runNpmInitMock).toHaveBeenCalledOnce();
    expect(runNpmInitMock).toHaveBeenCalledWith("/tmp/cli.js", {
      configPath: selectedConfig,
      webPort: "6200",
      exposeWeb: true,
      tailscale: "off",
    });
  });

  it("pins npm_config_prefix from the derived install prefix before reinit", async () => {
    const originalPrefix = process.env["npm_config_prefix"];
    const home = await mkdtemp(join(tmpdir(), "spur-update-reinit-"));
    const unitDir = join(home, ".config", "systemd", "user");
    await mkdir(unitDir, { recursive: true });
    await writeFile(
      join(unitDir, "spur-daemon.service"),
      "[Service]\nExecStart=/usr/bin/node cli.js\n",
      "utf-8",
    );
    await writeFile(
      join(unitDir, "spur-web.service"),
      "[Service]\nExecStart=/usr/bin/node server.js\n",
      "utf-8",
    );
    process.env["HOME"] = home;
    delete process.env["npm_config_prefix"];

    try {
      const entrypoint = `${home}/.local/lib/node_modules/@shugaev/spur/dist/cli.js`;
      const deps = createRealUpdateDeps(entrypoint, join(home, "state.json"));
      deps.reinit();
      expect(process.env["npm_config_prefix"]).toBe(`${home}/.local`);
    } finally {
      if (originalPrefix === undefined) delete process.env["npm_config_prefix"];
      else process.env["npm_config_prefix"] = originalPrefix;
    }
  });
});
