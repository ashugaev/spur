import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { AuthorizationCooldownError } from "./auth-accounts.js";
import { isDefaultInstanceConfigPath, loadConfig, loadInstanceConfigReadOnly } from "./config.js";
import { resolveSystemdScope } from "./host-install.js";
import { sendErrorOutcome, withSendOutcome } from "./send-outcome.js";
import { SPUR_SIDECAR_NAME_ENV } from "./sidecar-runtime.js";
import {
  type ConnectProjectConfigRequest,
  type DisconnectProjectConfigRequest,
  type ProjectConfigMutationResponse,
  type ProjectListEntry,
  SPUR_DAEMON_API_VERSION,
  type PreflightRequest,
  type PreflightResponse,
  type RuntimeInfo,
  type GithubPrCheckUnavailablePayload,
  type OpenPrActionRequiredPayload,
  type SessionNotRestorablePayload,
  type AccountCooldownPayload,
  type SessionRateLimitedPayload,
  type SidecarPortConflictPayload,
} from "./types.js";

const DAEMON_STOP_ATTEMPTS = 20;
const DAEMON_STOP_RETRY_DELAY_MS = 100;
const DAEMON_START_ATTEMPTS = 160;
const DAEMON_START_RETRY_DELAY_MS = 250;
const EXTERNAL_DAEMON_RESTART_ATTEMPTS = 20;
const PROBE_DEADLINE_MS = 10_000;
// Shutting down daemon: slow /info is expected, so poll fast instead of waiting 10s.
const STOP_PROBE_DEADLINE_MS = 1_000;
const READ_DEADLINE_MS = 120_000;
const MUTATION_DEADLINE_MS = 1_800_000;
const LIVENESS_INTERVAL_MS = 60_000;
const WATCHDOG_ABORT_REASON = "daemon-unresponsive";

export class DaemonRequestError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly payload: unknown,
  ) {
    super(message);
    this.name = "DaemonRequestError";
  }
}

function parseJsonText(text: string): unknown {
  if (!text) {
    return {};
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error("Failed to parse daemon JSON response");
  }
}

export function createBaseUrl(configPath?: string): { baseUrl: string; configPath: string } {
  const config = loadConfig(configPath);
  return {
    baseUrl: `http://${config.server.host}:${config.server.port}`,
    configPath: config.configPath,
  };
}

async function fetchJson(
  baseUrl: string,
  path: string,
  init?: RequestInit,
): Promise<{ response: Response; payload: unknown }> {
  const response = await fetch(`${baseUrl}${path}`, init);
  const text = await response.text();
  const payload = parseJsonText(text);
  return { response, payload };
}

async function fetchBytes(
  baseUrl: string,
  path: string,
  init?: RequestInit,
): Promise<{ response: Response; payload: unknown }> {
  const response = await fetch(`${baseUrl}${path}`, init);
  if (!response.ok) return { response, payload: parseJsonText(await response.text()) };
  return { response, payload: Buffer.from(await response.arrayBuffer()) };
}

function deadlineController(ms: number): { controller: AbortController; clear: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  timer.unref();
  return { controller, clear: () => clearTimeout(timer) };
}

function unresponsiveDaemonError(baseUrl: string): Error {
  return new Error(
    `Spur daemon at ${baseUrl} did not answer GET /info within ${PROBE_DEADLINE_MS / 1000}s; the process holds the port but is not responding.`,
  );
}

async function requestJson<T>(baseUrl: string, path: string, init?: RequestInit): Promise<T> {
  return requestWith<T>(fetchJson, baseUrl, path, init);
}

function taskAuthorization(baseUrl: string, path: string): string | undefined {
  const token = process.env["SPUR_TASK_ACCESS_TOKEN"];
  if (!token || !/^\/tasks(?:\/|\?|$)/.test(path)) return undefined;
  const url = new URL(`${baseUrl}${path}`);
  if (!/^\/tasks(?:\/|$)/.test(url.pathname)) return undefined;
  if (!["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)) {
    throw new Error("Task credentials require a loopback daemon; check --config");
  }
  if (!/^[a-zA-Z0-9_.-]{32,249}$/.test(token)) {
    throw new Error("Invalid SPUR_TASK_ACCESS_TOKEN");
  }
  return `Bearer ${token}`;
}

async function requestWith<T>(
  read: typeof fetchJson,
  baseUrl: string,
  path: string,
  init?: RequestInit,
): Promise<T> {
  const authorization = taskAuthorization(baseUrl, path);
  const method = init?.method ?? "GET";
  const mutation = method !== "GET";
  const sending = mutation && /\/send$/.test(path);
  const startedAt = Date.now();
  const request = deadlineController(mutation ? MUTATION_DEADLINE_MS : READ_DEADLINE_MS);
  const watchdogController = new AbortController();
  const watchdog = setInterval(() => {
    void probeDaemonWithin(baseUrl, PROBE_DEADLINE_MS, watchdogController.signal).then((probe) => {
      if (probe !== "cancelled" && probe.state === "unresponsive") {
        request.controller.abort(WATCHDOG_ABORT_REASON);
      }
    });
  }, LIVENESS_INTERVAL_MS);
  watchdog.unref();
  const withOrigin: RequestInit = {
    ...init,
    ...(authorization ? { redirect: "error" } : {}),
    signal: request.controller.signal,
    headers: {
      ...(init?.headers ?? {}),
      ...(authorization ? { authorization } : {}),
      "x-spur-origin": "cli",
      ...(process.env["SPUR_SESSION"]
        ? { "x-spur-caller-session": process.env["SPUR_SESSION"] }
        : {}),
    },
  };
  let result: { response: Response; payload: unknown };
  try {
    result = await read(baseUrl, path, withOrigin);
  } catch (error) {
    if (!request.controller.signal.aborted)
      throw sending ? withSendOutcome(error, { kind: "unknown" }) : error;
    const elapsed = Math.round((Date.now() - startedAt) / 1000);
    const retryNote = mutation
      ? " The daemon may still apply this request; check its state before retrying."
      : "";
    const failure = new Error(
      request.controller.signal.reason === WATCHDOG_ABORT_REASON
        ? `Spur daemon at ${baseUrl} stopped answering /info after ${elapsed}s waiting on ${method} ${path}.${retryNote}`
        : `Spur daemon at ${baseUrl} did not answer ${method} ${path} within ${elapsed}s.${retryNote}`,
      { cause: error },
    );
    throw sending ? withSendOutcome(failure, { kind: "unknown" }) : failure;
  } finally {
    request.clear();
    clearInterval(watchdog);
    watchdogController.abort();
  }
  const { response, payload } = result;
  if (!response.ok) {
    const sendOutcome =
      sendErrorOutcome(payload) ??
      (sending && response.status >= 500 ? { kind: "unknown" as const } : undefined);
    const quotaBlocked = isQuotaBlockedPayload(payload);
    const message =
      sendOutcome && quotaBlocked
        ? payload.error
        : formatDaemonError(response.status, payload, path);
    const failure =
      quotaBlocked && payload.code === "account_cooldown"
        ? new AuthorizationCooldownError(message)
        : new DaemonRequestError(message, response.status, payload);
    throw sendOutcome ? withSendOutcome(failure, sendOutcome) : failure;
  }

  return payload as T;
}

function isSidecarPortConflictPayload(payload: unknown): payload is SidecarPortConflictPayload {
  if (!payload || typeof payload !== "object") return false;
  const record = payload as Partial<SidecarPortConflictPayload>;
  return (
    record.code === "sidecar_port_busy" &&
    typeof record.sidecarName === "string" &&
    Array.isArray(record.candidates)
  );
}

function isOpenPrActionRequiredPayload(payload: unknown): payload is OpenPrActionRequiredPayload {
  if (!payload || typeof payload !== "object") return false;
  const record = payload as Partial<OpenPrActionRequiredPayload>;
  const pr = record.pr;
  if (!pr || typeof pr !== "object") return false;
  const prRecord = pr as Partial<OpenPrActionRequiredPayload["pr"]>;
  return (
    record.code === "open_pr_action_required" &&
    typeof record.sessionId === "string" &&
    typeof prRecord.number === "number" &&
    typeof prRecord.title === "string" &&
    typeof prRecord.url === "string"
  );
}

function isGithubPrCheckUnavailablePayload(
  payload: unknown,
): payload is GithubPrCheckUnavailablePayload {
  if (!payload || typeof payload !== "object") return false;
  const record = payload as Partial<GithubPrCheckUnavailablePayload>;
  return record.code === "github_pr_check_unavailable" && typeof record.sessionId === "string";
}

function isSessionNotRestorablePayload(payload: unknown): payload is SessionNotRestorablePayload {
  if (!payload || typeof payload !== "object") return false;
  const record = payload as Partial<SessionNotRestorablePayload>;
  return (
    record.code === "session_not_restorable" &&
    typeof record.sessionId === "string" &&
    typeof record.reason === "string" &&
    Array.isArray(record.availableActions)
  );
}

function isQuotaBlockedPayload(
  payload: unknown,
): payload is AccountCooldownPayload | SessionRateLimitedPayload {
  if (!payload || typeof payload !== "object") return false;
  const record = payload as Partial<AccountCooldownPayload | SessionRateLimitedPayload>;
  return (
    (record.code === "account_cooldown" || record.code === "session_rate_limited") &&
    typeof record.error === "string"
  );
}

function openPrActionCommand(path: string, sessionId: string): string | null {
  const action = path.match(/^\/sessions\/[^/]+\/(complete|kill)$/)?.[1];
  if (!action) return null;
  return `spur ${action} ${sessionId}`;
}

function formatDaemonError(status: number, payload: unknown, path: string): string {
  if (isSidecarPortConflictPayload(payload)) {
    const ports = payload.candidates
      .map((candidate) => `${candidate.portId}:${candidate.port}`)
      .join(", ");
    return `Sidecar ${payload.sidecarName} port busy (${ports}). Retry with --clear-port <port>.`;
  }
  if (isOpenPrActionRequiredPayload(payload)) {
    const command = openPrActionCommand(path, payload.sessionId);
    const retry = command
      ? `Retry \`${command} --pr-action leave_open\` to keep it open or \`${command} --pr-action close\` to close it.`
      : "Retry with --pr-action leave_open to keep it open or --pr-action close to close it.";
    return `Open pull request action required for ${payload.sessionId}: ${payload.pr.url}. ${retry}`;
  }
  if (isGithubPrCheckUnavailablePayload(payload)) {
    const command = openPrActionCommand(path, payload.sessionId);
    const retry = command
      ? `Retry \`${command} --skip-pr-check\` to skip it.`
      : "Retry with --skip-pr-check to skip it.";
    const cause = payload.rateLimited
      ? "GitHub rate limit"
      : "commonly gh missing, unauthenticated, or unreachable";
    return `GitHub PR check unavailable for ${payload.sessionId}: ${cause}. ${retry}`;
  }
  if (isSessionNotRestorablePayload(payload)) {
    const hints = payload.availableActions.map((action) =>
      action === "force_kill"
        ? `\`spur kill ${payload.sessionId} --force\` to discard it`
        : `\`spur respawn ${payload.sessionId}\` to start a fresh session`,
    );
    return `${payload.reason}. Try ${hints.join(" or ")}.`;
  }
  if (isQuotaBlockedPayload(payload)) {
    return payload.code === "account_cooldown"
      ? `${payload.error}. Retry with --force-quota or spur auth clear-limit <accountId>.`
      : `${payload.error}. Retry with --force-quota.`;
  }
  if (typeof payload === "object" && payload !== null && "error" in payload) {
    const error = payload.error;
    if (
      typeof error === "object" &&
      error !== null &&
      "message" in error &&
      typeof error.message === "string"
    ) {
      return error.message;
    }
    return String(payload.error);
  }
  return `Request failed with status ${status}`;
}

export type DaemonProbe =
  | { state: "ready"; info: RuntimeInfo }
  | { state: "incompatible"; pid?: number }
  | { state: "starting" }
  | { state: "unreachable" }
  | { state: "unresponsive" };

// Deliberately loose: this pid is used to stop daemons of ANY older build, so
// it must not require fields (e.g. version) that predate-this-build daemons
// never emit.
export function readDaemonPid(payload: unknown): number | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const runtime = payload as { ok?: unknown; pid?: unknown };
  return runtime.ok === true && typeof runtime.pid === "number" ? runtime.pid : undefined;
}

export function isCompatibleRuntimeInfo(payload: unknown): payload is RuntimeInfo {
  if (!payload || typeof payload !== "object") return false;
  const runtime = payload as { ok?: unknown; apiVersion?: unknown; pid?: unknown };
  return (
    runtime.ok === true &&
    runtime.apiVersion === SPUR_DAEMON_API_VERSION &&
    typeof runtime.pid === "number"
  );
}

function incompatibleProbe(pid: number | undefined): DaemonProbe {
  return pid === undefined ? { state: "incompatible" } : { state: "incompatible", pid };
}

export async function probeDaemon(baseUrl: string): Promise<DaemonProbe> {
  return probeDaemonWithin(baseUrl, PROBE_DEADLINE_MS);
}

async function probeDaemonWithin(baseUrl: string, deadlineMs: number): Promise<DaemonProbe>;
async function probeDaemonWithin(
  baseUrl: string,
  deadlineMs: number,
  parent: AbortSignal,
): Promise<DaemonProbe | "cancelled">;
async function probeDaemonWithin(
  baseUrl: string,
  deadlineMs: number,
  parent?: AbortSignal,
): Promise<DaemonProbe | "cancelled"> {
  const deadline = deadlineController(deadlineMs);
  const signal = parent
    ? AbortSignal.any([deadline.controller.signal, parent])
    : deadline.controller.signal;
  try {
    const response = await fetch(`${baseUrl}/info`, { signal });
    const text = await response.text();
    let payload: unknown = {};
    try {
      payload = parseJsonText(text);
    } catch {
      payload = {};
    }
    if (response.status === 503) {
      return { state: "starting" };
    }
    if (!response.ok) {
      return { state: "unreachable" };
    }
    if (!isCompatibleRuntimeInfo(payload)) {
      return incompatibleProbe(readDaemonPid(payload));
    }

    return { state: "ready", info: payload };
  } catch {
    if (parent?.aborted) return "cancelled";
    return deadline.controller.signal.aborted
      ? { state: "unresponsive" }
      : { state: "unreachable" };
  } finally {
    deadline.clear();
  }
}

function daemonPidFromProbe(probe: DaemonProbe): number | undefined {
  if (probe.state === "ready") {
    return probe.info.pid;
  }
  if (probe.state === "incompatible") {
    return probe.pid;
  }
  return undefined;
}

async function waitUntilDaemonPidChanges(baseUrl: string, pid: number): Promise<boolean> {
  for (let attempt = 0; attempt < DAEMON_STOP_ATTEMPTS; attempt += 1) {
    await sleep(DAEMON_STOP_RETRY_DELAY_MS);
    const probe = await probeDaemonWithin(baseUrl, STOP_PROBE_DEADLINE_MS);
    if (probe.state === "unreachable") {
      return true;
    }
    const currentPid = daemonPidFromProbe(probe);
    if (typeof currentPid === "number" && currentPid !== pid) {
      return true;
    }
  }

  return false;
}

async function waitForStableDaemonProbe(baseUrl: string): Promise<DaemonProbe> {
  let probe = await probeDaemon(baseUrl);
  if (probe.state === "unresponsive") throw unresponsiveDaemonError(baseUrl);
  if (probe.state !== "starting") {
    return probe;
  }

  const deadline = waitDeadline(DAEMON_START_ATTEMPTS);
  for (let attempt = 0; attempt < DAEMON_START_ATTEMPTS && Date.now() < deadline; attempt += 1) {
    await sleep(DAEMON_START_RETRY_DELAY_MS);
    probe = await probeDaemon(baseUrl);
    if (probe.state !== "starting" && probe.state !== "unresponsive") {
      return probe;
    }
  }

  throw startingTimeoutError(baseUrl);
}

function startingTimeoutError(baseUrl: string): Error {
  return new Error(`Timed out waiting for daemon at ${baseUrl} to finish starting`);
}

function isMissingProcessError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ESRCH"
  );
}

async function stopDaemonPid(baseUrl: string, pid: number): Promise<boolean> {
  try {
    process.kill(pid, "SIGTERM");
  } catch (error) {
    if (isMissingProcessError(error)) {
      return true;
    }
    throw error;
  }

  return waitUntilDaemonPidChanges(baseUrl, pid);
}

async function stopIncompatibleDaemon(baseUrl: string, pid?: number): Promise<void> {
  if (typeof pid !== "number") return;
  const stopped = await stopDaemonPid(baseUrl, pid);
  if (!stopped) {
    throw new Error(`Timed out waiting for incompatible daemon at ${baseUrl} to stop`);
  }
}

function hasManagedDefaultDaemonUnit(configPath: string): boolean {
  if (!isDefaultInstanceConfigPath(configPath)) return false;
  return resolveSystemdScope(homedir()).kind !== "missing";
}

function managedDaemonError(configPath: string): Error {
  return new Error(
    `Spur daemon at ${configPath} is unreachable and spur-daemon.service owns this instance; restart it with systemctl instead of forking a detached daemon.`,
  );
}

function managedIncompatibleDaemonError(baseUrl: string): Error {
  return new Error(
    `Spur daemon at ${baseUrl} reports an API version this CLI does not support and spur-daemon.service owns this instance; install a matching Spur build, then restart it with systemctl.`,
  );
}

function managedTimeoutError(probe: DaemonProbe, baseUrl: string, configPath: string): Error {
  switch (probe.state) {
    case "starting":
      return startingTimeoutError(baseUrl);
    case "incompatible":
      return managedIncompatibleDaemonError(baseUrl);
    case "unresponsive":
      return unresponsiveDaemonError(baseUrl);
    case "ready":
    case "unreachable":
      return managedDaemonError(configPath);
  }
}

function spawnDaemon(
  cliEntrypoint: string,
  configPath: string,
  reason: "autostart" | "restart",
): void {
  // SPUR_DISABLE_AUTOSTART blocks CLI auto-spawn so the daemon is only ever
  // started by an external manager (e.g. systemd on the prod VM). Without
  // this guard, a CLI invocation during a restart window can fork a daemon
  // outside the service cgroup, win the :4310 bind race, and put
  // spur-daemon.service into an EADDRINUSE crash loop. This guard applies to
  // both reasons, unconditionally.
  if (process.env.SPUR_DISABLE_AUTOSTART === "1") {
    throw new Error(
      "Spur daemon is unreachable and SPUR_DISABLE_AUTOSTART=1; this managed instance must come back through the repo deploy or service restart flow.",
    );
  }
  if (hasManagedDefaultDaemonUnit(configPath)) {
    if (reason === "autostart") return;
    throw managedDaemonError(configPath);
  }
  if (reason === "autostart") {
    const sessionId = process.env.SPUR_SESSION?.trim() ?? "";
    const sidecarName = process.env[SPUR_SIDECAR_NAME_ENV]?.trim() ?? "";
    if (sessionId !== "" || sidecarName !== "") {
      throw new Error(
        `Spur daemon at ${configPath} is unreachable and this is a Spur session context (SPUR_SESSION=${sessionId || sidecarName}); a session pane must not fork a daemon. Start it from a host shell: \`systemctl --user restart spur-daemon\` (npm install) or \`spur daemon start\`.`,
      );
    }
  }
  const env = process.env["SPUR_TASK_ACCESS_TOKEN"] === undefined ? undefined : { ...process.env };
  if (env) delete env["SPUR_TASK_ACCESS_TOKEN"];
  const child = spawn(
    process.execPath,
    [cliEntrypoint, "--config", configPath, "daemon", "start"],
    {
      detached: true,
      stdio: "ignore",
      ...(env ? { env } : {}),
    },
  );
  child.unref();
}

// Wall-clock cap for a wait loop: its attempts plus one probe deadline, so probes that
// hang cannot stretch it to attempts x probe deadline.
function waitDeadline(attempts: number): number {
  return Date.now() + attempts * DAEMON_START_RETRY_DELAY_MS + PROBE_DEADLINE_MS;
}

// Startup can block the daemon's event loop for a long time, so an unresponsive probe
// keeps polling until the cap; `unresponsive` reports that the last probe still hung.
async function waitForReadyDaemon(
  baseUrl: string,
  attempts: number,
): Promise<{ runtime?: RuntimeInfo; unresponsive: boolean }> {
  const deadline = waitDeadline(attempts);
  let unresponsive = false;
  for (let attempt = 0; attempt < attempts && Date.now() < deadline; attempt += 1) {
    await sleep(DAEMON_START_RETRY_DELAY_MS);
    const probe = await probeDaemon(baseUrl);
    if (probe.state === "ready") {
      return { runtime: probe.info, unresponsive: false };
    }
    unresponsive = probe.state === "unresponsive";
  }

  return { unresponsive };
}

export interface StopDaemonResult {
  baseUrl: string;
  pid?: number;
  stopped: boolean;
}

export interface RestartDaemonResult {
  baseUrl: string;
  previousPid?: number;
  restarted: boolean;
  runtime?: RuntimeInfo;
}

export async function stopDaemonIfRunning(
  configPath?: string,
  expectedPid?: number,
): Promise<StopDaemonResult> {
  const { baseUrl } = createBaseUrl(configPath);
  const probe = await waitForStableDaemonProbe(baseUrl);
  const pid = daemonPidFromProbe(probe);
  if (expectedPid !== undefined && pid !== expectedPid) {
    throw new Error("Daemon identity changed before restart; no signal sent");
  }
  if (typeof pid !== "number") {
    return { baseUrl, stopped: false };
  }

  const stopped = await stopDaemonPid(baseUrl, pid);
  if (!stopped) {
    throw new Error(`Timed out waiting for daemon at ${baseUrl} to stop`);
  }
  return { baseUrl, pid, stopped: true };
}

export async function restartDaemonIfRunning(
  cliEntrypoint: string,
  configPath?: string,
  expectedPid?: number,
): Promise<RestartDaemonResult> {
  const { baseUrl, configPath: resolvedConfigPath } = createBaseUrl(configPath);
  const stopped = await stopDaemonIfRunning(configPath, expectedPid);
  if (!stopped.stopped || typeof stopped.pid !== "number") {
    return { baseUrl, restarted: false };
  }

  // Give an external service manager (e.g. systemd) a short chance to restart the daemon,
  // then fall back to spawning the daemon directly so CLI calls do not sit idle for 40s.
  const external = await waitForReadyDaemon(baseUrl, EXTERNAL_DAEMON_RESTART_ATTEMPTS);
  let runtime = external.runtime;
  if (!runtime) {
    // A daemon that held the port but never answered must not be forked over.
    if (external.unresponsive) throw unresponsiveDaemonError(baseUrl);
    spawnDaemon(cliEntrypoint, resolvedConfigPath, "restart");
    runtime = (await waitForReadyDaemon(baseUrl, DAEMON_START_ATTEMPTS)).runtime;
  }
  if (!runtime) {
    throw new Error(`Timed out waiting for daemon restart at ${baseUrl}`);
  }

  return {
    baseUrl,
    previousPid: stopped.pid,
    restarted: true,
    runtime,
  };
}

export async function ensureServer(cliEntrypoint: string, configPath?: string): Promise<string> {
  const { baseUrl, configPath: resolvedConfigPath } = createBaseUrl(configPath);
  let probe = await probeDaemon(baseUrl);
  if (probe.state === "ready") {
    return baseUrl;
  }
  let unresponsiveRecovery = probe.state === "unresponsive";
  let handledIncompatible = false;
  if (probe.state === "incompatible") {
    await stopIncompatibleDaemon(baseUrl, probe.pid);
    handledIncompatible = true;
    probe = await probeDaemon(baseUrl);
    unresponsiveRecovery = probe.state === "unresponsive";
  }
  if (probe.state === "unreachable") {
    spawnDaemon(cliEntrypoint, resolvedConfigPath, "autostart");
  }

  const managed = hasManagedDefaultDaemonUnit(resolvedConfigPath);
  const deadline = waitDeadline(DAEMON_START_ATTEMPTS);
  for (let attempt = 0; attempt < DAEMON_START_ATTEMPTS && Date.now() < deadline; attempt += 1) {
    await sleep(DAEMON_START_RETRY_DELAY_MS);
    probe = await probeDaemon(baseUrl);
    if (probe.state === "ready") {
      return baseUrl;
    }
    if (probe.state === "incompatible") {
      // A managed unit restarts the same build, so a second stop cannot help.
      if (managed && handledIncompatible) throw managedIncompatibleDaemonError(baseUrl);
      await stopIncompatibleDaemon(baseUrl, probe.pid);
      handledIncompatible = true;
      probe = await probeDaemon(baseUrl);
      if (probe.state === "ready") return baseUrl;
      if (probe.state === "unresponsive") unresponsiveRecovery = true;
      if (probe.state === "unreachable") {
        spawnDaemon(cliEntrypoint, resolvedConfigPath, "autostart");
      }
    }
  }

  if (managed) throw managedTimeoutError(probe, baseUrl, resolvedConfigPath);
  if (unresponsiveRecovery) throw unresponsiveDaemonError(baseUrl);
  throw new Error(`Timed out waiting for daemon at ${baseUrl}`);
}

export async function getExistingJson<T>(path: string, configPath?: string): Promise<T> {
  const loaded = loadInstanceConfigReadOnly(configPath);
  if (loaded.status !== "ok") {
    throw new Error(loaded.status === "invalid" ? loaded.error : "Instance config not found");
  }
  const baseUrl = `http://${loaded.config.server.host}:${loaded.config.server.port}`;
  const probe = await probeDaemon(baseUrl);
  if (probe.state !== "ready") {
    throw new Error(`Existing daemon is ${probe.state}`);
  }
  return requestJson<T>(baseUrl, path);
}

export async function getJson<T>(
  cliEntrypoint: string,
  path: string,
  configPath?: string,
): Promise<T> {
  const baseUrl = await ensureServer(cliEntrypoint, configPath);
  return requestJson<T>(baseUrl, path);
}

export async function getBytes(
  cliEntrypoint: string,
  path: string,
  configPath?: string,
): Promise<Buffer> {
  const baseUrl = await ensureServer(cliEntrypoint, configPath);
  return requestWith<Buffer>(fetchBytes, baseUrl, path);
}

export async function postJson<T>(
  cliEntrypoint: string,
  path: string,
  body: unknown,
  configPath?: string,
): Promise<T> {
  const baseUrl = await ensureServer(cliEntrypoint, configPath);
  return requestJson<T>(baseUrl, path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

export async function patchJson<T>(
  cliEntrypoint: string,
  path: string,
  body: unknown,
  configPath?: string,
): Promise<T> {
  const baseUrl = await ensureServer(cliEntrypoint, configPath);
  return requestJson<T>(baseUrl, path, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

export async function putJson<T>(
  cliEntrypoint: string,
  path: string,
  body: unknown,
  configPath?: string,
): Promise<T> {
  const baseUrl = await ensureServer(cliEntrypoint, configPath);
  return requestJson<T>(baseUrl, path, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

export async function deleteJson<T>(
  cliEntrypoint: string,
  path: string,
  configPath?: string,
): Promise<T> {
  const baseUrl = await ensureServer(cliEntrypoint, configPath);
  return requestJson<T>(baseUrl, path, { method: "DELETE" });
}

export async function postPreflight(
  cliEntrypoint: string,
  projectId: string,
  body: Omit<PreflightRequest, "project">,
  configPath?: string,
): Promise<PreflightResponse> {
  return postJson<PreflightResponse>(
    cliEntrypoint,
    `/projects/${encodeURIComponent(projectId)}/preflight`,
    body,
    configPath,
  );
}

export function listProjects(
  cliEntrypoint: string,
  configPath?: string,
): Promise<ProjectListEntry[]> {
  return getJson<ProjectListEntry[]>(cliEntrypoint, "/projects", configPath);
}

export function connectProjectConfig(
  cliEntrypoint: string,
  projectConfigPath: string,
  configPath?: string,
): Promise<ProjectConfigMutationResponse> {
  return postJson<ProjectConfigMutationResponse>(
    cliEntrypoint,
    "/projects/connect",
    { configPath: projectConfigPath } satisfies ConnectProjectConfigRequest,
    configPath,
  );
}

export function disconnectProjectConfig(
  cliEntrypoint: string,
  projectConfigPath: string,
  configPath?: string,
): Promise<ProjectConfigMutationResponse> {
  return postJson<ProjectConfigMutationResponse>(
    cliEntrypoint,
    "/projects/disconnect",
    { configPath: projectConfigPath } satisfies DisconnectProjectConfigRequest,
    configPath,
  );
}
