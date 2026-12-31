import { execFileSync, spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, realpathSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadInstanceConnectionConfigReadOnly } from "./config.js";
import {
  deploySwitchStatePath,
  readDeploySwitchState,
  writeDeploySwitchState,
  type HostChangedFailureKind,
} from "./deploy-switch-state.js";
import { logSpurEvent, type SpurLogEntry } from "./event-log.js";
import { findExecutableOnPath } from "./agents/executable.js";
import { isActive, resolveSystemdScope, runNpmInit } from "./host-install.js";
import { spurInstallLockPath } from "./install-lock.js";
import { writeStdout } from "./io.js";
import { getReleases, isReleaseVersion } from "./releases-cache.js";
import {
  DEFAULT_DECISION_CONFIG,
  evaluate,
  initialDecisionState,
  type DecisionConfig,
} from "./update-decision.js";
import {
  makeTargets,
  probe,
  probeDaemonIdentity,
  probeMcpIdentity,
  requiredServices,
  resolveMcpPort,
  readWebPort,
  readWebUnitOptions,
  resolveDaemonPort,
  SERVICE_UNITS,
  unitMainPidWith,
  unitStateWith,
  type PollSample,
  type ProbeResult,
  type ProbeTarget,
  type ServiceId,
  type UnitState,
} from "./update-health.js";
import { appendUpdateLedgerLine, updateLedgerPath } from "./update-ledger.js";
import {
  defaultRollbackStatePath,
  isMonitorLive,
  readState,
  writeState,
  type MonitorRef,
  type RollbackState,
  type UpdateInProgress,
  type UpdateFailure,
} from "./update-state.js";
import { getVersion, resolvePackageVersion } from "./version.js";
import { computeBuildId } from "./build-identity.js";

const MONITOR_UNIT = "spur-update-monitor.service";
const PACKAGE_SPEC = "@shugaev/spur";
const VERIFY_ATTEMPTS = 5;
const VERIFY_INTERVAL_MS = 3_000;
const NPM_READINESS_TIMEOUT_MS = 300_000;
const NPM_READINESS_INTERVAL_MS = 1_000;

export interface RunUpdateOptions {
  configPath?: string;
  version?: string;
  force?: boolean;
}

export interface UpdateDeps {
  now(): number;
  sleep(ms: number): Promise<void>;
  probe(target: ProbeTarget): Promise<ProbeResult>;
  unitState(unit: string): Promise<UnitState>;
  installVersion(target: string): void;
  reinit(): void;
  currentVersion: string;
  readInstalledVersion(): string;
  readState(): RollbackState;
  writeState(state: RollbackState): void;
  readWebPort(): number;
  readDaemonPort(): number;
  readMcpPort(): number;
  requiredServices(): ServiceId[];
  launch(): MonitorRef;
  stopMonitor(ref: MonitorRef): void;
  pidAlive(pid: number): boolean;
  unitActive(unit: string): boolean;
  log(message: string): void;
  logEvent(event: string, entry: Omit<SpurLogEntry, "timestamp" | "event">): void;
  recordDeployFailure(failure: ManualRollbackFailure): void;
  acquireUpdateLock(): () => void;
}

export interface ManualRollbackFailure {
  version: string;
  startedAt: string;
  failureKind: HostChangedFailureKind;
}

// A rollback under `spur update` runs in a separate process and used to leave
// nothing behind: the UI showed a host quietly running the old version with no
// explanation, exactly the position an auto-rollback left the operator in. The
// record feeds the popover notice, the ledger line keeps the version off the
// auto path. `initiator: "manual"` is load-bearing — the tick's disarm reads it
// and must never take `autoUpdate` down for an update the operator asked for.
export function recordManualRollback(dataDir: string, failure: ManualRollbackFailure): void {
  const statePath = deploySwitchStatePath(dataDir);
  // A helper blocked on the same flock still owns its `running` record; do not
  // overwrite an install that is about to continue.
  if (readDeploySwitchState(statePath)?.phase === "running") return;
  const at = new Date().toISOString();
  writeDeploySwitchState(statePath, {
    phase: "failed",
    version: failure.version,
    pid: process.pid,
    startedAt: failure.startedAt,
    finishedAt: at,
    // Reuses the existing "no exit code observed" sentinel; no helper ran.
    exitCode: -1,
    initiator: "manual",
    failureKind: failure.failureKind,
  });
  appendUpdateLedgerLine(updateLedgerPath(dataDir), {
    kind: "blocked",
    version: failure.version,
    failureKind: failure.failureKind,
    at,
  });
}

const UPDATE_LOCK_WAIT_SECONDS = 5;

export function acquireUpdateLock(
  home = homedir(),
  waitSeconds = UPDATE_LOCK_WAIT_SECONDS,
): () => void {
  const lockPath = spurInstallLockPath(home);
  mkdirSync(dirname(lockPath), { recursive: true });
  const fd = openSync(lockPath, "w");
  try {
    // `flock` locks the open file description, which the child shares through
    // the inherited fd, so the lock outlives the child and is released only
    // when this process closes its own descriptor.
    execFileSync("flock", ["--wait", String(waitSeconds), "3"], {
      stdio: ["ignore", "ignore", "ignore", fd],
    });
  } catch (error) {
    closeSync(fd);
    throw new Error("another Spur update is already running", { cause: error });
  }
  return () => closeSync(fd);
}

function readInstalledVersion(cliEntrypoint: string): string {
  const pkgPath = join(dirname(realpathSync(cliEntrypoint)), "..", "package.json");
  let parsed: { version?: unknown };
  try {
    parsed = JSON.parse(readFileSync(pkgPath, "utf-8")) as { version?: unknown };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`unable to read installed package version at ${pkgPath}: ${message}`, {
      cause: error,
    });
  }
  if (typeof parsed.version !== "string") {
    throw new Error(`installed package.json is missing a version string at ${pkgPath}`);
  }
  return resolvePackageVersion(parsed.version, new URL("../", pathToFileURL(pkgPath)));
}

function realLaunch(cliEntrypoint: string, configPath: string): MonitorRef {
  try {
    execFileSync(
      "systemd-run",
      [
        "--user",
        "--collect",
        `--unit=${MONITOR_UNIT.replace(/\.service$/, "")}`,
        process.execPath,
        cliEntrypoint,
        "--config",
        configPath,
        "update-monitor",
      ],
      { stdio: "ignore" },
    );
    return { kind: "systemd", unit: MONITOR_UNIT };
  } catch {
    const logPath = join(homedir(), ".spur", "logs", "update-monitor.log");
    mkdirSync(dirname(logPath), { recursive: true });
    const fd = openSync(logPath, "a");
    const child = spawn(
      process.execPath,
      [cliEntrypoint, "--config", configPath, "update-monitor"],
      {
        detached: true,
        stdio: ["ignore", fd, fd],
      },
    );
    child.unref();
    if (child.pid === undefined) {
      throw new Error("failed to spawn detached update monitor");
    }
    return { kind: "process", pid: child.pid };
  }
}

function realStopMonitor(ref: MonitorRef): void {
  // Best-effort teardown of a superseded monitor; a missing unit or process is
  // exactly the outcome we want, so failures are ignored.
  if (ref.kind === "systemd") {
    try {
      execFileSync("systemctl", ["--user", "stop", ref.unit], { stdio: "ignore" });
    } catch {
      /* already gone */
    }
    return;
  }
  try {
    process.kill(ref.pid, "SIGTERM");
  } catch {
    /* already gone */
  }
}

function realPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return typeof error === "object" && error !== null && "code" in error
      ? (error as { code?: unknown }).code === "EPERM"
      : false;
  }
}

// Derive the npm prefix from the location the running spur package occupies, so
// `npm install -g` lands the new version in the SAME place instead of npm's
// configured/default prefix (on prod that is `/usr`, unwritable by the daemon
// user -> EACCES). Returns null when the entrypoint is not inside an
// `@shugaev/spur` install (source checkout / dev), where the bare install is the
// correct default.
export function resolveInstallPrefix(entrypoint: string): string | null {
  const marker = `/lib/node_modules/${PACKAGE_SPEC}/`;
  let resolved: string;
  try {
    resolved = realpathSync(entrypoint);
  } catch {
    resolved = entrypoint;
  }
  const index = resolved.indexOf(marker);
  return index === -1 ? null : resolved.slice(0, index);
}

// Reinstall the user systemd units, preserving the live web port / external
// exposure / Tailscale bind the operator deployed instead of resetting the
// units to loopback:5555. Shared by `spur update`'s reinit dep and the
// `spur reinit` CLI command so every migration path (CLI update, UI/deploy
// switch, install-and-restart.sh) converges on the same unit-reinstall logic.
export function reinitUnits(cliEntrypoint: string, configPath?: string): void {
  const scope = resolveSystemdScope(homedir());
  const { webPort, exposeWeb, tailscale } = readWebUnitOptions(scope);
  runNpmInit(cliEntrypoint, {
    webPort: String(webPort),
    exposeWeb,
    // `update <older-version>` swaps the package first, so the script run here
    // may predate `--install-tailscale` and treat `--tailscale` as install.
    // Send it only when the binary is present: nothing to install, no sudo.
    tailscale: tailscale && findExecutableOnPath("tailscale") !== null ? "keep" : "off",
    ...(configPath !== undefined ? { configPath } : {}),
  });
}

export function createRealUpdateDeps(
  cliEntrypoint: string,
  statePath: string = defaultRollbackStatePath(),
  configPath?: string,
  readinessSignal?: AbortSignal,
): UpdateDeps {
  const scope = resolveSystemdScope(homedir());
  const installPrefix = resolveInstallPrefix(cliEntrypoint);
  // The CLI has no daemon call and no config path of its own. An absent or
  // invalid instance config yields no dataDir, so the events are dropped and
  // `spur update` still runs — a default at the boundary, not in the flow.
  const instanceConfig = loadInstanceConnectionConfigReadOnly(configPath);
  if (instanceConfig.status === "invalid")
    throw new Error(`Selected update instance configuration: ${instanceConfig.error}`);
  const dataDir = instanceConfig.status === "ok" ? instanceConfig.config.dataDir : null;
  return {
    now: () => Date.now(),
    sleep: (ms) => delay(ms),
    probe: async (target) =>
      target.id === "daemon"
        ? probeDaemonIdentity(target, {
            version: readInstalledVersion(cliEntrypoint),
            pid: await unitMainPidWith(scope, SERVICE_UNITS.daemon, readinessSignal),
            ...(instanceConfig.status === "ok"
              ? { buildId: computeBuildId(), configPath: instanceConfig.config.configPath }
              : {}),
          })
        : target.id === "mcp" || target.id === "tunnel"
          ? probeMcpIdentity(
              target,
              scope,
              instanceConfig.status === "ok" ? instanceConfig.config.configPath : configPath,
              readinessSignal,
            )
          : probe(target, readinessSignal !== undefined),
    unitState: (unit) => unitStateWith(scope, unit, readinessSignal),
    installVersion: (target) => {
      const args = ["install", "-g"];
      if (installPrefix) {
        args.push("--prefix", installPrefix);
      }
      args.push(`${PACKAGE_SPEC}@${target}`);
      execFileSync("npm", args, { stdio: "inherit" });
    },
    reinit: () => {
      // Match install-and-restart.sh: pin the npm prefix for the reinit chain
      // (npm-init.sh requires `npm config get prefix == ~/.local`) so `spur
      // update` also succeeds when the ambient npm prefix diverges from the
      // install location, not just the daemon deploy/switch path.
      if (installPrefix) {
        process.env["npm_config_prefix"] = installPrefix;
      }
      reinitUnits(
        cliEntrypoint,
        instanceConfig.status === "ok" ? instanceConfig.config.configPath : configPath,
      );
    },
    currentVersion: getVersion(),
    readInstalledVersion: () => readInstalledVersion(cliEntrypoint),
    readState: () => readState(statePath),
    writeState: (state) => writeState(statePath, state),
    readWebPort: () => readWebPort(scope),
    readDaemonPort: () =>
      instanceConfig.status === "ok" ? instanceConfig.config.server.port : resolveDaemonPort(),
    readMcpPort: () =>
      instanceConfig.status === "ok" ? instanceConfig.config.mcp.port : resolveMcpPort(configPath),
    requiredServices: () => requiredServices(scope),
    launch: () => {
      if (instanceConfig.status !== "ok")
        throw new Error("Update monitor requires a valid selected instance");
      return realLaunch(cliEntrypoint, instanceConfig.config.configPath);
    },
    stopMonitor: (ref) => realStopMonitor(ref),
    pidAlive: (pid) => realPidAlive(pid),
    unitActive: (unit) => isActive(scope.ctl, unit),
    log: (message) => writeStdout(`${message}\n`),
    logEvent: (event, entry) => {
      if (!dataDir) return;
      logSpurEvent(dataDir, { event, ...entry });
    },
    recordDeployFailure: (failure) => {
      if (!dataDir) return;
      recordManualRollback(dataDir, failure);
    },
    acquireUpdateLock: () => acquireUpdateLock(),
  };
}

type SamplingDeps = Pick<
  UpdateDeps,
  "readDaemonPort" | "readWebPort" | "readMcpPort" | "probe" | "unitState"
>;

async function buildSample(
  deps: SamplingDeps,
  atMs: number,
  services: readonly ServiceId[],
  observe?: (id: ServiceId, sample: PollSample) => void,
): Promise<PollSample> {
  const targets = makeTargets({
    daemon: deps.readDaemonPort(),
    web: deps.readWebPort(),
    mcp: deps.readMcpPort(),
  });
  const sample: PollSample = { atMs, health: {}, units: {} };
  await Promise.all(
    services.flatMap((id) => [
      deps.probe(targets[id]).then((health) => {
        sample.health[id] = health;
        observe?.(id, sample);
      }),
      deps.unitState(SERVICE_UNITS[id]).then((unit) => {
        sample.units[id] = unit;
        observe?.(id, sample);
      }),
    ]),
  );
  return sample;
}

export async function waitForNpmReadiness(
  services: readonly ServiceId[],
  makeDeps: (signal: AbortSignal) => SamplingDeps & Pick<UpdateDeps, "sleep">,
  timeoutMs = NPM_READINESS_TIMEOUT_MS,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  const controller = new AbortController();
  const remainingTime = () => (controller.signal.aborted ? 0 : deadline - performance.now());
  const deps = makeDeps(controller.signal);
  const observed: Pick<PollSample, "units" | "health"> = { units: {}, health: {} };
  let pending = new Set(services);
  const notReady = (id: ServiceId) =>
    pending.has(id) || observed.units[id] !== "active" || !observed.health[id]?.ok;
  const poll = async (): Promise<boolean> => {
    while (remainingTime() > 0) {
      pending = new Set(services);
      await buildSample(deps, performance.now(), services, (id, sample) => {
        if (remainingTime() <= 0) return;
        const state = sample.units[id];
        const probe = sample.health[id];
        if (state) observed.units[id] = state;
        if (probe) observed.health[id] = probe;
        if (state && probe) pending.delete(id);
      });
      const remaining = remainingTime();
      if (remaining <= 0) break;
      if (!services.some(notReady)) return true;
      await deps.sleep(Math.min(remaining, NPM_READINESS_INTERVAL_MS));
    }
    return false;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), Math.max(0, remainingTime()));
    });
    if (await Promise.race([timeout, poll()])) return;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
  const failures = services.filter(notReady).map((id) => {
    const state = observed.units[id] ?? "unknown";
    const health = observed.health[id];
    const unit = SERVICE_UNITS[id];
    const lastResult = health?.ok ? "ok" : (health?.reason ?? "unknown");
    const readiness = pending.has(id)
      ? `pending${health && !health.ok ? `, last probe=${health.reason}` : ""}`
      : lastResult;
    return `${unit}: ActiveState=${state}, readiness=${readiness}; check: journalctl --user -u ${unit} -n 40 --no-pager`;
  });
  const duration = `${timeoutMs / 1_000}s`;
  throw new Error(
    failures.length
      ? `required units not ready after ${duration}:\n${failures.join("\n")}`
      : `readiness deadline exceeded after ${duration}`,
  );
}

// Called only by the npm initializer's dedicated readiness process.
export async function runNpmReadiness(
  cliEntrypoint: string,
  configPath: string,
  units: readonly string[],
  timeoutMs?: number,
): Promise<void> {
  try {
    const services = (Object.keys(SERVICE_UNITS) as ServiceId[]).filter((id) =>
      units.includes(SERVICE_UNITS[id]),
    );
    if (services.length !== units.length) throw new Error("invalid readiness unit list");
    await waitForNpmReadiness(
      services,
      (signal) => createRealUpdateDeps(cliEntrypoint, undefined, configPath, signal),
      timeoutMs,
    );
  } catch (error) {
    // Pending HTTP I/O must not keep the initializer alive after its deadline.
    writeSync(2, `npm-init: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}

function assertNotSourceCheckout(): void {
  if (process.env["SPUR_UPDATE_FORCE"] === "1") return;
  const here = fileURLToPath(new URL(".", import.meta.url));
  if (!here.includes(`/node_modules/${PACKAGE_SPEC}/`)) {
    throw new Error(
      "spur update refuses to run from a source checkout; use the repo deploy flow or set SPUR_UPDATE_FORCE=1",
    );
  }
}

async function resolveTargetVersion(versionArg: string | undefined): Promise<string> {
  const target = versionArg ?? "latest";
  if (target === "latest") return target;
  if (!isReleaseVersion(target)) {
    throw new Error(`invalid version: ${target}`);
  }
  const releases = await getReleases();
  if (!releases.entries.some((entry) => entry.tag === target)) {
    throw new Error(`version not in registry: ${target}`);
  }
  return target;
}

export async function runUpdate(
  cliEntrypoint: string,
  options: RunUpdateOptions,
  deps: UpdateDeps = createRealUpdateDeps(cliEntrypoint, undefined, options.configPath),
): Promise<void> {
  assertNotSourceCheckout();
  const force = options.force === true;
  const target = await resolveTargetVersion(options.version);
  const releaseUpdateLock = deps.acquireUpdateLock();

  try {
    const state = deps.readState();
    if (state.inProgress) {
      const live = isMonitorLive(state.inProgress.monitor, {
        pidAlive: deps.pidAlive,
        unitActive: deps.unitActive,
      });
      if (live && !force) {
        throw new Error("an update monitor is already running; pass --force to supersede it");
      }
      if (live && state.inProgress.monitor) {
        deps.stopMonitor(state.inProgress.monitor);
      }
    }

    const preflight = await buildSample(deps, deps.now(), deps.requiredServices());
    const allHealthy = Object.values(preflight.health).every((result) => result.ok);
    if (!allHealthy && !force) {
      const failing = deps
        .requiredServices()
        .filter((id) => !preflight.health[id]?.ok)
        .join(", ");
      throw new Error(`preflight health check failed for: ${failing}; pass --force to override`);
    }

    const startedAt = new Date(deps.now()).toISOString();
    // Only a fully healthy preflight may (re)record the rollback anchor; a forced
    // update on an unhealthy host keeps the previous known-good version. Also
    // require a real release version: `assertNotSourceCheckout` normally rules
    // out a git-describe-shaped `currentVersion` reaching here, but under
    // SPUR_UPDATE_FORCE=1 it wouldn't be -- and a non-release anchor can never
    // be reinstalled by `installVersion` on rollback, so keep the previous
    // known-good instead of recording one that would break rollback.
    const lastKnownGood =
      allHealthy && isReleaseVersion(deps.currentVersion)
        ? { version: deps.currentVersion, healthyAt: startedAt }
        : state.lastKnownGood;
    const inProgress: UpdateInProgress = {
      fromVersion: deps.currentVersion,
      toVersion: target,
      monitor: null,
      startedAt,
      phase: "installing",
    };
    deps.writeState({ version: 1, lastKnownGood, inProgress });

    deps.logEvent("cli.update.started", {
      level: "info",
      details: { from: deps.currentVersion, to: target, force },
    });
    let stage: UpdateFailure["stage"] = "install";
    try {
      deps.installVersion(target);
      stage = "reinit";
      deps.reinit();
    } catch (error) {
      let installedVersion: string | null = null;
      try {
        const observed = deps.readInstalledVersion();
        if (isReleaseVersion(observed)) installedVersion = observed;
      } catch {
        // A partial install may leave package metadata unreadable.
      }
      const exitCode =
        typeof error === "object" &&
        error !== null &&
        "status" in error &&
        typeof error.status === "number" &&
        Number.isInteger(error.status)
          ? error.status
          : null;
      deps.writeState({
        version: 1,
        lastKnownGood,
        inProgress: null,
        lastFailure: {
          fromVersion: inProgress.fromVersion,
          toVersion: inProgress.toVersion,
          startedAt,
          finishedAt: new Date(deps.now()).toISOString(),
          stage,
          installedVersion,
          exitCode,
        },
      });
      throw error;
    }

    const monitor = deps.launch();
    deps.writeState({
      version: 1,
      lastKnownGood,
      inProgress: { ...inProgress, monitor, phase: "monitoring" },
    });

    deps.log(
      `Update to ${target} installed; monitoring health for rollback. Inspect: ` +
        "journalctl --user -u spur-update-monitor -f  or  ~/.spur/logs/update-monitor.log",
    );
  } finally {
    releaseUpdateLock();
  }
}

async function runRollback(deps: UpdateDeps, reason: string, cfg: DecisionConfig): Promise<void> {
  const releaseUpdateLock = deps.acquireUpdateLock();
  try {
    const state = deps.readState();
    const good = state.lastKnownGood;
    deps.log(`Rolling back: ${reason}`);
    if (state.inProgress) {
      deps.writeState({ ...state, inProgress: { ...state.inProgress, phase: "rolling-back" } });
    }
    // A rollback left no durable trace at all. Every exit below records what
    // it did to the host, classified the same way the deploy-switch helper
    // classifies its own branches.
    const attempted = state.inProgress;
    const recordRollback = (failureKind: HostChangedFailureKind): void => {
      deps.logEvent("cli.update.rolled_back", {
        level: "warn",
        details: {
          from: attempted?.fromVersion,
          to: attempted?.toVersion,
          reason,
          failureKind,
        },
      });
      // Surfaced to the operator exactly like an auto-rollback: same record,
      // same notice, same never-retry rule. Nothing to name without the
      // in-progress entry the monitor is acting on.
      if (!attempted) return;
      deps.recordDeployFailure({
        version: attempted.toVersion,
        startedAt: attempted.startedAt,
        failureKind,
      });
    };
    if (!good) {
      deps.log("No known-good version recorded; clearing update state without reinstalling.");
      recordRollback("install_unhealthy");
      deps.writeState({ ...deps.readState(), inProgress: null });
      return;
    }
    if (good.version === deps.readInstalledVersion()) {
      deps.log(
        `Installed version already matches known-good ${good.version}; nothing to reinstall.`,
      );
      recordRollback("rolled_back");
      deps.writeState({ ...deps.readState(), inProgress: null });
      return;
    }
    try {
      deps.installVersion(good.version);
      deps.reinit();
    } catch (error) {
      // Classify at the point of occurrence, then rethrow. Either the
      // reinstall of the known-good version or the unit reinstall behind it
      // failed (both throw: `execFileSync` in `installVersion`, `runNpmInit`
      // in `reinit`), so the host is not back on a working version. Worst
      // outcome of the five, and the one that must never be silent.
      recordRollback("install_unhealthy");
      throw error;
    }
    await verifyRollback(deps, cfg);
    recordRollback("rolled_back");
    deps.writeState({ ...deps.readState(), inProgress: null });
  } finally {
    releaseUpdateLock();
  }
}

async function verifyRollback(deps: UpdateDeps, cfg: DecisionConfig): Promise<void> {
  for (let attempt = 0; attempt < VERIFY_ATTEMPTS; attempt += 1) {
    await deps.sleep(
      cfg.pollMs > 0 ? Math.min(cfg.pollMs, VERIFY_INTERVAL_MS) : VERIFY_INTERVAL_MS,
    );
    const sample = await buildSample(deps, deps.now(), deps.requiredServices());
    if (Object.values(sample.health).every((result) => result.ok)) {
      deps.log("Rollback verified healthy.");
      return;
    }
  }
  deps.log("Rollback completed but health probes did not fully recover; check services.");
}

export async function runUpdateMonitor(
  cliEntrypoint: string,
  deps: UpdateDeps | undefined = undefined,
  cfg: DecisionConfig = DEFAULT_DECISION_CONFIG,
  configPath?: string,
): Promise<void> {
  deps ??= createRealUpdateDeps(cliEntrypoint, undefined, configPath);
  const state = deps.readState();
  if (!state.inProgress || state.inProgress.phase !== "monitoring") {
    return;
  }

  let decisionState = initialDecisionState(deps.now());
  for (;;) {
    await deps.sleep(cfg.pollMs);
    const sample = await buildSample(deps, deps.now(), deps.requiredServices());
    const { decision, next } = evaluate(decisionState, sample, cfg);
    decisionState = next;

    if (decision.kind === "continue") {
      continue;
    }
    if (decision.kind === "commit") {
      deps.writeState({
        version: 1,
        lastKnownGood: {
          version: deps.readInstalledVersion(),
          healthyAt: new Date(deps.now()).toISOString(),
        },
        inProgress: null,
      });
      deps.log("Update stabilized; recorded new known-good version.");
      return;
    }
    if (decision.kind === "abandon") {
      deps.writeState({ ...deps.readState(), inProgress: null });
      // Not a rollback: this version never stabilized and is still the one
      // running. Logged so the outcome is not silent.
      deps.logEvent("cli.update.abandoned", {
        level: "warn",
        details: { version: state.inProgress.toVersion, reason: "deadline" },
      });
      deps.log("Update did not stabilize before the deadline; leaving it in place, no rollback.");
      return;
    }
    await runRollback(deps, decision.reason, cfg);
    return;
  }
}
