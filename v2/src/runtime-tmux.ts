import { execFile, spawn } from "node:child_process";
import type { RestoreOperationContext } from "./session-lifecycle.js";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { agentInterruptKeys, agentPastePlacement, agentSendMode } from "./agents/index.js";
import { claudeStartupDialog } from "./agents/claude.js";
import type { ClaudeLaunchRegistration } from "./agents/types.js";
import { readClaudeLaunchRegistration } from "./claude-session-status.js";
import { cursorShowsReadyPrompt, cursorShowsWorkspaceTrustPrompt } from "./cursor-state.js";
import { shellEscape } from "./agents/shell-escape.js";
import { NPM_PIN_SANITIZE_ENV_KEYS } from "./npm-prefix.js";
import { killProcessTree } from "./process-tree.js";
import { resolveTempDir } from "./temp-dir.js";
import { TASK_ACCESS_ENV } from "./task-authority.js";
import type { AgentName } from "./types.js";

// ── Session survival across daemon restarts ──
// The systemd unit uses KillMode=process, so a daemon restart only stops the
// daemon's node process — this is the actual guarantee that tmux and agents
// survive a restart. `SPUR_TMUX_SYSTEMD_SCOPE=auto` additionally launches new
// tmux sessions through `systemd-run --user --scope` as a best-effort escape
// from spur-daemon.service's cgroup, but that only engages when a per-user
// systemd manager is reachable for the service user (loginctl enable-linger +
// XDG_RUNTIME_DIR/DBUS_SESSION_BUS_ADDRESS). Without linger provisioned,
// `systemd-run --user` fails and `auto` mode falls back to direct tmux inside
// the daemon cgroup, relying solely on KillMode=process.
// After restart, the daemon re-discovers living sessions through
// applyConfig() → resumeSessionDelivery().
// See deploy/spur-daemon.service for the unit template.

const execFileAsync = promisify(execFile);
const TMUX_CONFIG_PATH = fileURLToPath(new URL("../tmux.conf", import.meta.url));
let activeTmuxSocketName: string | null = null;
const SENSITIVE_TMUX_CLOSE_WAIT_MS = 1_000;
const SENSITIVE_TMUX_CLEANUP_ATTEMPTS = 3;

export class TmuxProbeUnknownError extends Error {
  constructor(diagnostic: string) {
    super(diagnostic);
    this.name = "TmuxProbeUnknownError";
  }
}

function probeDiagnostic(probe: string, error: unknown): string {
  return `${probe} failed: ${error instanceof Error ? error.message : String(error)}`;
}

// ── Shared short-TTL runtime-probe cache ──
// With ~183 sessions, the dashboard-cache tick (every 2s in session-service.ts,
// DASHBOARD_CACHE_INTERVAL_MS) and the attention monitor (every 5s) each fork
// up to 5 tmux/ps subprocesses per session through readRuntimeSnapshot. That
// serializes hundreds of forks per tick through one tmux server on the HTTP
// process and starves it. These module-level caches make the fleet-wide
// existence check, the process table, and the cheap per-session display
// probes cost O(1) forks per TTL window instead of O(sessions) — any caller
// (background tick or on-demand HTTP enrich) within the same ~2s window reuses
// the same result. The TTL matches DASHBOARD_CACHE_INTERVAL_MS so state never
// goes stale beyond what the dashboard cache already tolerates.
const RUNTIME_PROBE_CACHE_TTL_MS = 2_000;

interface ProbeCacheEntry<T> {
  promise: Promise<T>;
  expiresAt: number;
}

// Dedups concurrent callers within the same TTL window onto one in-flight
// fetch. A dashboard-cache tick fires every session's probe via
// `Promise.all` near-simultaneously, so caching only the *resolved* value
// would still let every one of ~183 concurrent callers race past an empty
// cache and each fork their own subprocess before the first one resolves.
// Caching the promise itself (set before the first `await`) closes that gap.
//
// Per-key caches (e.g. capturePaneCache, keyed by session×lines) would
// otherwise grow unbounded on a long-running daemon — every distinct key
// ever probed stays resident forever. Sweep expired entries on every access
// so each cache self-bounds to only the keys actually live within the TTL.
// The single-key fleet caches (one entry each) pay a trivial sweep cost.
//
// The TTL runs from fetch SETTLE: an in-flight entry never expires, so a
// slow fork (up to TMUX_COMMAND_TIMEOUT_MS) is joined by every later caller
// instead of being swept and re-forked alongside itself. Every fetch carries
// a deadline signal, so every entry settles.
//
// A rejected fetch is evicted immediately rather than cached for the rest of
// the TTL: a transient tmux/ps failure must not be replayed as "still
// failing" to every caller in the window (e.g. a rate-limit pane scan would
// silently miss a banner for up to 2s). Callers whose fetch always resolves
// (the fleet snapshots swallow their own errors into safe empty defaults)
// are unaffected; only a fetch that actually throws hits this path. Eviction
// removes only the rejected fetch's own entry, never a newer one a fresh
// read put in its place.
function memoizedProbe<T>(
  cache: Map<string, ProbeCacheEntry<T>>,
  key: string,
  fetch: () => Promise<T>,
): Promise<T> {
  const now = Date.now();
  for (const [staleKey, entry] of cache) {
    if (entry.expiresAt <= now) {
      cache.delete(staleKey);
    }
  }
  const cached = cache.get(key);
  if (cached) {
    return cached.promise;
  }
  const entry: ProbeCacheEntry<T> = {
    promise: fetch().then(
      (value) => {
        entry.expiresAt = Date.now() + RUNTIME_PROBE_CACHE_TTL_MS;
        return value;
      },
      (error: unknown) => {
        if (cache.get(key) === entry) cache.delete(key);
        throw error;
      },
    ),
    expiresAt: Number.POSITIVE_INFINITY,
  };
  cache.set(key, entry);
  return entry.promise;
}

interface FleetSessionSnapshot {
  diagnostic?: string;
  names: Set<string>;
  activity: Map<string, Date | null>;
  readable: boolean;
  // Timeout detail; every unreadable snapshot carries a diagnostic.
  unresponsive: boolean;
}

const fleetSessionCache = new Map<string, ProbeCacheEntry<FleetSessionSnapshot>>();
const FLEET_SESSION_CACHE_KEY = "sessions";

function cleanTmuxRejection(error: unknown): string | null {
  if (typeof error !== "object" || error === null) return null;
  if (
    !("code" in error) ||
    error.code !== 1 ||
    !("killed" in error) ||
    error.killed !== false ||
    !("signal" in error) ||
    error.signal !== null ||
    !("stdout" in error) ||
    error.stdout !== "" ||
    !("stderr" in error) ||
    typeof error.stderr !== "string"
  )
    return null;
  return error.stderr.replace(/\r?\n$/, "");
}

function absentTmuxSocket(error: unknown): string | undefined {
  const rejection = cleanTmuxRejection(error);
  if (rejection === null || /[\r\n\u2028\u2029]/.test(rejection)) return undefined;
  const match =
    /^(?:no server running on (.+)|error connecting to (.+) \(No such file or directory\))$/.exec(
      rejection,
    );
  return match?.[1] ?? match?.[2];
}

function isKnownAbsentTmuxServer(error: unknown): boolean {
  const socket = absentTmuxSocket(error);
  return socket !== undefined && !/\s/.test(socket);
}

async function expectedTmuxSocket(
  name: string | null,
  tmuxEnv: string | undefined,
  tmuxTmpDir: string | undefined,
): Promise<string | undefined> {
  const inherited = name === null ? tmuxEnv?.split(",")[0] : undefined;
  if (inherited) return inherited;

  const uid = process.getuid?.();
  if (uid === undefined) return undefined;
  // -L overrides the inherited socket. tmux resolves TMUX_TMPDIR and
  // falls back to /tmp when that directory cannot be resolved.
  for (const root of [tmuxTmpDir, "/tmp"]) {
    if (!root) continue;
    try {
      return (await realpath(root)) + "/tmux-" + uid + "/" + (name ?? "default");
    } catch {
      // Try the default socket directory.
    }
  }
  return undefined;
}

function didTmuxSpawnFail(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT" &&
    "syscall" in error &&
    error.syscall === "spawn tmux" &&
    "path" in error &&
    error.path === "tmux" &&
    "stdout" in error &&
    error.stdout === "" &&
    "stderr" in error &&
    error.stderr === "" &&
    (!("killed" in error) || error.killed === false) &&
    (!("signal" in error) || error.signal === null)
  );
}

// Fleet-wide session existence AND activity in ONE fork instead of one
// `has-session` plus one `display-message` per session.
// `tmuxSessionExists`/`getTmuxSessionActivity` reroute through this cached
// snapshot so the dashboard-cache tick, the attention monitor, and on-demand
// HTTP enrich all share the same ~2s fleet-wide read.
//
// Activity is `#{window_activity}` (max across the session's windows), never
// `#{session_activity}`. Measured on tmux 3.4: session_activity is a pure
// client-attach clock — it jumps to now the moment anything runs
// `attach-session` (the web terminal, `spur attach`, a user's own tmux) and
// never moves for pane output, even with a client attached, so a busy detached
// agent reported its creation time forever. window_activity is the pane-output
// clock and every read-only probe here (list-windows, list-panes -a,
// capture-pane, display-message) leaves it alone.
//
// window_activity is NOT attach-proof on its own, though: attaching resizes the
// window, and a real agent TUI repaints on SIGWINCH, which is genuine output.
// So this is the FALLBACK activity source only. Callers must prefer the agent's
// own structured artifact (session-service.ts resolveAgentActivityAt), which is
// the only signal that is identical whether or not a browser is attached.
//
// `list-windows -a` also enumerates every live session (a tmux session always
// has at least one window), so it replaces list-sessions for existence too.
function getFleetSessionSnapshot(): Promise<FleetSessionSnapshot> {
  return memoizedProbe(fleetSessionCache, FLEET_SESSION_CACHE_KEY, async () => {
    const names = new Set<string>();
    const activity = new Map<string, Date | null>();
    let readable = true;
    let unresponsive = false;
    let diagnostic: string | undefined;
    try {
      const out = await tmuxRead("list-windows", "-a", "-F", "#{session_name} #{window_activity}");
      for (const line of out.trim().split("\n")) {
        const [sessionName, activitySeconds, extra] = line.trim().split(/\s+/);
        if (!sessionName) {
          continue;
        }
        if (!/^\d+$/.test(activitySeconds ?? "") || extra !== undefined) {
          throw new Error("malformed list-windows output");
        }
        names.add(sessionName);
        const seconds = Number.parseInt(activitySeconds ?? "", 10);
        const windowActivityAt = Number.isNaN(seconds) ? null : new Date(seconds * 1000);
        const previous = activity.get(sessionName) ?? null;
        activity.set(
          sessionName,
          windowActivityAt && (!previous || windowActivityAt.getTime() > previous.getTime())
            ? windowActivityAt
            : previous,
        );
      }
    } catch (error) {
      if (!isKnownAbsentTmuxServer(error)) {
        readable = false;
        unresponsive = isProbeTimeoutKill(error);
        diagnostic = probeDiagnostic("tmux list-windows", error);
      }
    }
    return { names, activity, readable, unresponsive, ...(diagnostic ? { diagnostic } : {}) };
  });
}

export async function listTmuxSessionNames(): Promise<Set<string>> {
  return (await getFleetSessionSnapshot()).names;
}

// Busts the fleet-wide cache and forces exactly one fresh fork, populating
// the single shared entry for every plain (non-fresh) tmuxSessionExists /
// sidecarTmuxAlive call made right after — those reuse this one fetch
// instead of each forcing their own. For a caller that needs one genuinely
// fresh read shared across a whole batch of liveness checks (e.g. scanning
// N foreign reservations for staleness), never N independent `{fresh:
// true}` calls, which would each discard the previous call's still-fresh
// entry and re-fork.
export async function readFreshTmuxFleetNames(): Promise<ReadonlySet<string> | null> {
  fleetSessionCache.delete(FLEET_SESSION_CACHE_KEY);
  const { names, readable } = await getFleetSessionSnapshot();
  return readable ? names : null;
}

export async function refreshTmuxFleetSnapshot(): Promise<void> {
  await readFreshTmuxFleetNames();
}

// `fresh` busts the shared fleet-existence cache before reading, forcing one
// independent fork instead of reusing whatever the last ~2s tick saw. Only
// for rare imperative callers that need a genuine re-sample (e.g. a retry
// after a delay meant to rule out a transient glitch) — the periodic fleet
// scans never pass it.
export async function tmuxSessionExists(
  sessionName: string,
  options?: { fresh?: boolean },
): Promise<boolean> {
  const result = await getTmuxSessionPresence(sessionName, options);
  if (result.diagnostic) throw new TmuxProbeUnknownError(result.diagnostic);
  return result.present;
}

// Combined presence+unresponsiveness read off ONE fleet-snapshot fetch.
// Deliberately not two separate readers (one for `present`, a second for
// `unresponsive`): two top-level calls can land on two different fetches (a
// fresh read or an expiry between them evicts the first), so the fields could
// describe two different instants. Reading the snapshot once and deriving
// both fields from it has no such gap.
export async function getTmuxSessionPresence(
  sessionName: string,
  options?: { fresh?: boolean; alongside?: string },
): Promise<{
  present: boolean;
  alongsidePresent?: boolean;
  unresponsive: boolean;
  diagnostic?: string;
}> {
  if (options?.fresh) {
    fleetSessionCache.delete(FLEET_SESSION_CACHE_KEY);
  }
  const snapshot = await getFleetSessionSnapshot();
  return {
    present: snapshot.names.has(sessionName),
    ...(options?.alongside === undefined
      ? {}
      : { alongsidePresent: snapshot.names.has(options.alongside) }),
    // unresponsive is only ever set true alongside readable:false in the
    // snapshot's own catch block, never otherwise — no `!snapshot.readable`
    // guard needed here.
    unresponsive: snapshot.unresponsive,
    ...(snapshot.diagnostic ? { diagnostic: snapshot.diagnostic } : {}),
  };
}

export async function getTmuxSessionActivity(sessionName: string): Promise<Date | null> {
  const { activity } = await getFleetSessionSnapshot();
  return activity.get(sessionName) ?? null;
}

interface FleetPaneEntry {
  // The session's currently displayed pane (active window's active pane) —
  // what `=name:` with no window/pane index resolves to, i.e. what
  // tmuxPaneDead/getTmuxPanePid targeted per-session before batching.
  activePaneDead: boolean;
  // Exit status of a dead active pane; null when alive or killed by a signal.
  activePaneDeadStatus: number | null;
  activePanePid: number | null;
  // Every pane's tty across the whole session (what `=name` with no window
  // targeted before batching) — isProcessRunningInTmux needs all of them
  // since the agent process can be in any pane/window of the session.
  allTtys: string[];
  // Every pane's pid across the whole session — the pane-child fallback in
  // isProcessRunningInTmux uses these to recognize a wrapper-exec'd agent by
  // parentage (ppid is a pane pid) when name matching misses (issue #806).
  allPanePids: number[];
  // allPanePids minus panes tmux reports dead (remain-on-exit): a dead pane's
  // pid can be recycled, so only these may root ownership capture.
  livePanePids: number[];
}

// `readable: false` means the `list-panes` fork itself failed, so the empty
// map is "could not look" rather than "no panes exist". Callers that only need
// pane state can keep reading `panes` and treat both the same; a caller
// deciding something about a pane's ABSENCE must check `readable` first (see
// lookupTmuxPanePid).
interface FleetPaneSnapshot {
  diagnostic?: string;
  readable: boolean;
  // Same meaning as FleetSessionSnapshot.unresponsive: only true when
  // `readable` is false because the `list-panes` fork was killed by its own
  // timeout, never for an ordinary probe failure.
  unresponsive: boolean;
  panes: Map<string, FleetPaneEntry>;
}

const fleetPaneCache = new Map<string, ProbeCacheEntry<FleetPaneSnapshot>>();
const FLEET_PANE_CACHE_KEY = "panes";

// Fleet-wide pane state in ONE fork (`list-panes -a`) instead of one
// `list-panes`/`display-message #{pane_dead}` per session. tmuxPaneDead,
// getTmuxPanePid, and isProcessRunningInTmux's tty lookup all reroute through
// this cached snapshot.
function getFleetPaneSnapshot(): Promise<FleetPaneSnapshot> {
  return memoizedProbe(fleetPaneCache, FLEET_PANE_CACHE_KEY, async () => {
    const panes = new Map<string, FleetPaneEntry>();
    let readable = true;
    let unresponsive = false;
    let diagnostic: string | undefined;
    try {
      const out = await tmuxRead(
        "list-panes",
        "-a",
        "-F",
        "#{session_name} #{window_active} #{pane_active} #{pane_dead} #{pane_pid} #{pane_tty} #{pane_dead_status}",
      );
      for (const line of out.trim().split("\n")) {
        const [
          sessionName,
          windowActive,
          paneActive,
          paneDead,
          panePid,
          paneTty,
          deadStatus,
          extra,
        ] = line.trim().split(/\s+/);
        if (!sessionName) {
          continue;
        }
        if (
          ![windowActive, paneActive, paneDead].every((value) => value === "0" || value === "1") ||
          !/^[1-9]\d*$/.test(panePid ?? "") ||
          !paneTty ||
          (deadStatus !== undefined && (paneDead !== "1" || !/^\d+$/.test(deadStatus))) ||
          extra !== undefined
        ) {
          throw new Error("malformed list-panes output");
        }
        const entry = panes.get(sessionName) ?? {
          activePaneDead: true,
          activePaneDeadStatus: null,
          activePanePid: null,
          allTtys: [],
          allPanePids: [],
          livePanePids: [],
        };
        if (paneTty) {
          entry.allTtys.push(paneTty);
        }
        const parsedPanePid = Number.parseInt(panePid ?? "", 10);
        const panePidValue =
          Number.isFinite(parsedPanePid) && parsedPanePid > 0 ? parsedPanePid : null;
        if (panePidValue !== null) {
          entry.allPanePids.push(panePidValue);
          if (paneDead === "0") {
            entry.livePanePids.push(panePidValue);
          }
        }
        // window_active + pane_active together identify the exact pane a
        // no-window/no-pane target (`=name:`) resolves to.
        if (windowActive === "1" && paneActive === "1") {
          entry.activePaneDead = paneDead === "1";
          entry.activePaneDeadStatus = deadStatus === undefined ? null : Number(deadStatus);
          entry.activePanePid = panePidValue;
        }
        panes.set(sessionName, entry);
      }
    } catch (error) {
      if (!isKnownAbsentTmuxServer(error)) {
        readable = false;
        unresponsive = isProbeTimeoutKill(error);
        diagnostic = probeDiagnostic("tmux list-panes", error);
      }
    }
    return { readable, unresponsive, panes, ...(diagnostic ? { diagnostic } : {}) };
  });
}

// `fresh` busts the shared fleet-pane cache before reading — same rationale
// as tmuxSessionExists's/isProcessRunningInTmux's `fresh`.
export async function tmuxPaneDead(
  sessionName: string,
  options?: { fresh?: boolean },
): Promise<boolean> {
  const result = await getTmuxPanePresence(sessionName, options);
  if (result.diagnostic) throw new TmuxProbeUnknownError(result.diagnostic);
  return result.dead;
}

// Exit status of a dead pane off the shared fleet snapshot; null when the pane
// is alive, was killed by a signal, or is unknown.
export async function tmuxPaneDeadStatus(sessionName: string): Promise<number | null> {
  const snapshot = await getFleetPaneSnapshot();
  return snapshot.panes.get(sessionName)?.activePaneDeadStatus ?? null;
}

// Combined pane-dead+unresponsiveness read off ONE fleet-pane-snapshot fetch —
// same one-read rationale as getTmuxSessionPresence.
export async function getTmuxPanePresence(
  sessionName: string,
  options?: { fresh?: boolean },
): Promise<{ dead: boolean; unresponsive: boolean; diagnostic?: string }> {
  if (options?.fresh) {
    fleetPaneCache.delete(FLEET_PANE_CACHE_KEY);
  }
  const snapshot = await getFleetPaneSnapshot();
  return {
    dead: snapshot.panes.get(sessionName)?.activePaneDead ?? true,
    // unresponsive is only ever set true alongside readable:false in the
    // snapshot's own catch block, never otherwise — no `!snapshot.readable`
    // guard needed here.
    unresponsive: snapshot.unresponsive,
    ...(snapshot.diagnostic ? { diagnostic: snapshot.diagnostic } : {}),
  };
}

const CURSOR_TRUST_CONFIRM_DELAY_MS = 1_000;
const CURSOR_TRUST_CONFIRM_MAX_ATTEMPTS = 3;
const CURSOR_READY_SETTLE_DELAY_MS = 1_000;
const CODEX_READY_SETTLE_DELAY_MS = 500;
const AGENT_READY_TIMEOUT_MS = 120_000;
// A Claude dialog footer seen on consecutive captures spanning this long fails
// readiness: nobody is answering it, and typing into it would pick its default
// option. The span check needs at least two captures, so one sighting never fails.
const CLAUDE_DIALOG_REFUSE_AFTER_MS = 1_500;
// While a dialog is up, the next capture lands when the refusal is due, never
// sooner than this and never later than the normal cadence.
const CLAUDE_DIALOG_POLL_FLOOR_MS = 250;
// Claude registered with no dialog on screen but the ready markers missing this
// long: its terminal output drifted. Registration normally leads the markers by
// well under a second, and startup dialogs never write it. 30s leaves room for a
// slow first render on a loaded host before proceeding on registration alone.
const CLAUDE_MARKER_GRACE_MS = 30_000;
// Before Claude registers, its registration file is re-read at this interval
// inside each capture wait: a local file read, no tmux load. Registration seen
// cuts the wait short and the pane is captured at once.
const CLAUDE_REGISTRATION_POLL_MS = 200;
// Capture cadence for the first CLAUDE_REGISTERED_FAST_WINDOW_MS after Claude
// registers; markers normally follow within it. Past the window the normal
// backoff resumes for the rest of the marker grace.
const CLAUDE_REGISTERED_POLL_MS = 250;
const CLAUDE_REGISTERED_FAST_WINDOW_MS = 3_000;
const AGENT_READY_POLL_INITIAL_MS = 500;
const AGENT_READY_POLL_MAX_MS = 2_000;
const AGENT_READY_POLL_JITTER_MAX_MS = 250;
const AGENT_READY_POLL_BACKOFF_AFTER_MS = 5_000;
// Warn at most once per process lifetime when `auto` mode silently falls back
// to direct tmux, so the log isn't spammed once per session launch.
let warnedSystemdScopeFallback = false;
type SystemdScopeMode = "direct" | "auto" | "required";

function systemdScopeMode(): SystemdScopeMode {
  const value = process.env["SPUR_TMUX_SYSTEMD_SCOPE"]?.trim().toLowerCase();
  if (value === "1") {
    return "required";
  }
  if (value === "auto") {
    return "auto";
  }
  return "direct";
}

export function setTmuxSocketName(socketName: string | undefined): void {
  activeTmuxSocketName = socketName?.trim() || null;
}

export function getTmuxSocketName(): string | null {
  return activeTmuxSocketName;
}

export function withTmuxSocketArgs(args: string[]): string[] {
  return activeTmuxSocketName ? ["-L", activeTmuxSocketName, ...args] : args;
}

// Every tmux() fork is a local, short-lived write command (send-keys,
// load-buffer, paste-buffer, delete-buffer, set-option, respawn-pane,
// kill-session) — never
// `attach-session`/`wait-for` (those stay on execFileSync in cli.ts, outside
// this helper, and block by design). Read probes go through `tmuxRead` below,
// which uses the same 5s limit as a deadline signal. ~250x the measured
// worst-case latency for these commands on a 78-session fleet, so it only
// fires on a genuine hang.
// `runTmuxNewSession` (new-session path) deliberately does NOT go through
// `tmux()` and keeps no timeout — a new session's own launch command is
// allowed to take longer.
const TMUX_COMMAND_TIMEOUT_MS = 5_000;

async function tmux(...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("tmux", withTmuxSocketArgs(args), {
    timeout: TMUX_COMMAND_TIMEOUT_MS,
  });
  return stdout.trimEnd();
}

// Read probes (list-*, capture-pane) use a deadline signal, not execFile's
// `timeout`: on expiry `timeout` destroys stdout before SIGTERM and still
// resolves when the child exits 0, handing back truncated or empty output as
// success (#1194). The signal always rejects instead. Writes keep `tmux()`'s
// `timeout`: aborting a completed write reads as a failure and triggers a resend.
async function tmuxRead(...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("tmux", withTmuxSocketArgs(args), {
    signal: AbortSignal.timeout(TMUX_COMMAND_TIMEOUT_MS),
  });
  return stdout.trimEnd();
}

export type TmuxServerPid =
  | { status: "running"; pid: number }
  | { status: "absent" }
  | { status: "unavailable" };

// Pid of the tmux server on the configured socket. "absent" only for the
// known no-server shape (isKnownAbsentTmuxServer); any other failure or a
// non-integer reply is "unavailable" so callers never read it as "no server".
export async function readTmuxServerPid(): Promise<TmuxServerPid> {
  let stdout: string;
  try {
    stdout = await tmuxRead("display-message", "-p", "#{pid}");
  } catch (error) {
    return isKnownAbsentTmuxServer(error) ? { status: "absent" } : { status: "unavailable" };
  }
  const pid = /^\d+$/.test(stdout) ? Number.parseInt(stdout, 10) : 0;
  return pid > 0 ? { status: "running", pid } : { status: "unavailable" };
}

// Restore mutations wait for close, including after cancellation, before their
// caller may release a pane or sidecar lock.
async function runRestoreCommand(
  file: string,
  args: string[],
  operation: RestoreOperationContext,
): Promise<void> {
  operation.assertActive();
  await new Promise<void>((resolve, reject) => {
    const child = spawn(file, args, { detached: true, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-8_192);
    });
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let failure: unknown;
    const kill = (signal: NodeJS.Signals): void => {
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, signal);
          return;
        } catch {
          // The group may already have exited; still signal the owned child.
        }
      }
      child.kill(signal);
    };
    const abort = (): void => {
      kill("SIGTERM");
      killTimer = setTimeout(() => kill("SIGKILL"), 1_000);
      killTimer.unref();
    };
    operation.signal.addEventListener("abort", abort, { once: true });
    child.once("error", (error) => {
      failure = error;
    });
    child.once("close", (code) => {
      if (killTimer) clearTimeout(killTimer);
      operation.signal.removeEventListener("abort", abort);
      try {
        operation.assertActive();
        if (failure instanceof Error) throw failure;
        if (code !== 0)
          throw Object.assign(new Error(`${file} exited with code ${code}`), { stderr });
        resolve();
      } catch (error) {
        reject(error);
      }
    });
    if (operation.signal.aborted) abort();
  });
}

async function mutateTmux(
  operation: RestoreOperationContext | undefined,
  ...args: string[]
): Promise<void> {
  if (operation) await runRestoreCommand("tmux", withTmuxSocketArgs(args), operation);
  else await tmux(...args);
}

export type SensitiveTmuxOperation =
  | "load-buffer"
  | "paste-buffer"
  | "submit-key"
  | "submit-key-rejected"
  | "scrub-buffer"
  | "delete-buffer"
  | "prove-buffer-absent";

export class SensitiveTmuxTransportError extends Error {
  readonly code: string;
  readonly operation: SensitiveTmuxOperation;
  readonly sessionName: string;

  constructor(args: { code: string; operation: SensitiveTmuxOperation; sessionName: string }) {
    super(
      `Sensitive tmux transport failed during ${args.operation} for session "${args.sessionName}" (${args.code})`,
    );
    this.name = "SensitiveTmuxTransportError";
    this.code = args.code;
    this.operation = args.operation;
    this.sessionName = args.sessionName;
  }
}

export function isSensitiveSubmitUnknown(error: unknown): boolean {
  return error instanceof SensitiveTmuxTransportError && error.operation === "submit-key";
}

export function isSensitiveSubmitRejected(error: unknown): error is SensitiveTmuxTransportError {
  return error instanceof SensitiveTmuxTransportError && error.operation === "submit-key-rejected";
}

export class SensitiveTmuxCleanupError extends Error {
  readonly operation: SensitiveTmuxOperation;
  readonly sessionName: string;
  readonly primaryCode: string;
  readonly cleanupCode: string;

  constructor(args: {
    operation: SensitiveTmuxOperation;
    sessionName: string;
    primaryCode: string;
    cleanupCode: string;
  }) {
    super(
      `Sensitive tmux cleanup failed during ${args.operation} for session "${args.sessionName}" (${args.cleanupCode}; primary ${args.primaryCode})`,
    );
    this.name = "SensitiveTmuxCleanupError";
    this.operation = args.operation;
    this.sessionName = args.sessionName;
    this.primaryCode = args.primaryCode;
    this.cleanupCode = args.cleanupCode;
  }
}

/**
 * A verified send pasted text and the pane's bottom rows never changed, so the
 * paste went nowhere visible (an open dialog swallowed it). Enter was not sent.
 */
export class PasteNotInComposerError extends Error {
  readonly sessionName: string;
  readonly fingerprint: string;
  readonly signalAtMiss: boolean;

  constructor(args: { sessionName: string; fingerprint: string; signalAtMiss: boolean }) {
    super(`Pasted text did not reach the agent composer in ${args.sessionName}; Enter not sent`);
    this.name = "PasteNotInComposerError";
    this.sessionName = args.sessionName;
    this.fingerprint = args.fingerprint;
    this.signalAtMiss = args.signalAtMiss;
  }
}

// A probe deadline is either execFile's `timeout` (tmux writes: SIGTERM,
// `killed: true`, `signal: "SIGTERM"` on the rejected error) or a deadline
// `AbortSignal.timeout` (tmux reads, ps: AbortError with cause TimeoutError).
// Both are distinct from an external SIGTERM (`killed: false`), a maxBuffer
// overrun (`killed` undefined), and a plain non-zero exit (`killed: false`).
// This is the only ambiguous failure: the probe fork (tmux or ps) MIGHT still
// be alive, so callers must not treat it the same as a confirmed-absent tmux
// server or process.
function isProbeTimeoutKill(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const killed = "killed" in error ? error.killed : undefined;
  const signal = "signal" in error ? error.signal : undefined;
  if (killed === true && signal === "SIGTERM") {
    return true;
  }
  const cause = "cause" in error ? error.cause : undefined;
  return (
    "name" in error &&
    error.name === "AbortError" &&
    typeof cause === "object" &&
    cause !== null &&
    "name" in cause &&
    cause.name === "TimeoutError"
  );
}

function isSystemdRunUnavailable(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const code = "code" in error ? error.code : undefined;
  if (code === "ENOENT") {
    return true;
  }
  const message = error instanceof Error ? error.message : "";
  const stderr = "stderr" in error && typeof error.stderr === "string" ? error.stderr : "";
  const detail = `${message}\n${stderr}`.toLowerCase();
  return (
    detail.includes("failed to connect to bus") ||
    detail.includes("system has not been booted with systemd")
  );
}

// Best-effort out-of-cgroup escape for new tmux sessions. `direct` mode always
// launches tmux inline (inside the daemon cgroup). `auto`/`required` mode
// first tries `systemd-run --user --scope` so the session lives outside
// spur-daemon.service's cgroup; `auto` falls back to direct tmux (with a
// one-time stderr warning) when no per-user systemd manager is available for
// the service user, while `required` propagates the failure. Either way,
// KillMode=process on the daemon unit remains the actual guarantee that a
// daemon restart does not stop the session.
async function runTmuxNewSession(
  args: string[],
  operation?: RestoreOperationContext,
  beforeLaunch?: () => void,
): Promise<void> {
  const run = (file: string, commandArgs: string[]): Promise<unknown> =>
    operation ? runRestoreCommand(file, commandArgs, operation) : execFileAsync(file, commandArgs);
  const mode = systemdScopeMode();
  if (mode === "direct") {
    operation?.assertActive();
    beforeLaunch?.();
    await run("tmux", args);
    return;
  }
  const scopedArgs = ["--user", "--scope", "--quiet", "--collect", "tmux", ...args];
  operation?.assertActive();
  beforeLaunch?.();
  try {
    await run("systemd-run", scopedArgs);
    return;
  } catch (error) {
    operation?.assertActive();
    if (mode === "auto" && isSystemdRunUnavailable(error)) {
      if (!warnedSystemdScopeFallback) {
        warnedSystemdScopeFallback = true;
        process.stderr.write(
          "spur: systemd-run --user is unavailable (no per-user systemd manager for the " +
            "service user — needs `loginctl enable-linger` plus XDG_RUNTIME_DIR/" +
            "DBUS_SESSION_BUS_ADDRESS); falling back to direct tmux inside the daemon " +
            "cgroup. Session survival across daemon restarts now relies solely on " +
            "KillMode=process.\n",
        );
      }
    } else {
      throw error;
    }
  }
  operation?.assertActive();
  beforeLaunch?.();
  await run("tmux", args);
}

// Claude Code identity markers. The spur daemon (or whatever shell spawned
// it) is frequently itself running inside a Claude Code session — e.g. a
// Spur/shepherd agent that starts an isolated dev daemon as a sidecar to
// test a fix. If these leak into a brand-new tmux pane's env, the `claude`
// process launched there inherits a stale session identity: it sees
// CLAUDE_CODE_CHILD_SESSION=1 and a foreign CLAUDE_CODE_SESSION_ID and
// treats itself as a *child* of that unrelated ancestor session instead of
// a fresh top-level interactive session. That breaks Spur's transcript
// resolution two ways at once: no `<our-session-id>.jsonl` is ever created
// under the new worktree's project dir (so `sessionFileForId` finds
// nothing), and Claude Code never writes a `~/.claude/sessions/<pid>.json`
// status file for it either (that registry is for top-level sessions),
// starving `readClaudeSessionStatus` too. Every new tmux session must start
// with a clean identity regardless of what the daemon process inherited.
const CLAUDE_IDENTITY_ENV_KEYS = new Set([
  "CLAUDECODE",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
]);

// Keys tmux itself sets in every pane. tmux discards a `-e` value for these
// (probed on tmux 3.4), so exporting them from the launcher would change the
// pane's $SHELL, $TERM and cwd-derived PWD instead of reproducing today's env.
const TMUX_MANAGED_ENV_KEYS = new Set([
  "SHELL",
  "TERM",
  "TERM_PROGRAM",
  "TERM_PROGRAM_VERSION",
  "TMUX",
  "TMUX_PANE",
  "PWD",
]);

const SH_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

// The env a new pane receives: the daemon's non-empty process.env overlaid by
// the per-call env. Values reach the pane through an env file (see
// writePaneEnvFile), except the explicit non-secret launch identity recorded
// at creation. Other values never reach tmux/systemd-run argv, which local
// users can read from /proc. Keys sh cannot export (an inherited `BASH_FUNC_x%%`) are
// skipped: failing the spawn on one would break every launch. A NUL byte
// cannot be exported or passed on argv; fail fast, naming only the key.
function buildPaneEnv(env?: Record<string, string>): Record<string, string> {
  const mergedEnv = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].length > 0,
      ),
    ),
    ...(env ?? {}),
  };
  const paneEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(mergedEnv)) {
    if (
      CLAUDE_IDENTITY_ENV_KEYS.has(key) ||
      TMUX_MANAGED_ENV_KEYS.has(key) ||
      key === TASK_ACCESS_ENV ||
      !SH_IDENTIFIER.test(key)
    ) {
      continue;
    }
    if (value.includes("\0")) {
      throw new Error(`Pane env value for ${key} contains a NUL byte`);
    }
    paneEnv[key] = value;
  }
  return paneEnv;
}

// Test-only: buildPaneEnv is otherwise only reachable through
// createTmuxSession/createTmuxCommandSession, which fork real tmux.
export const _buildPaneEnvForTests = buildPaneEnv;

// Owner-only sh launcher: unlinks itself first, exports the env, then execs
// the pane command. `command export` because a readonly name (PPID) makes a
// bare `export` exit a POSIX-mode shell. Unique name + wx, so nothing ever
// reuses or rewrites the path; chmod makes the mode umask-proof.
function writePaneEnvFile(
  dir: string,
  paneEnv: Record<string, string>,
  privateName?: string,
): string {
  mkdirSync(dir, { recursive: true });
  const envFile = join(dir, privateName ?? `${PANE_ENV_FILE_PREFIX}${randomUUID()}`);
  const lines = [
    privateName ? `rm -- ${shellEscape(envFile)} || exit 1` : `rm -f -- ${shellEscape(envFile)}`,
    `unset ${TASK_ACCESS_ENV}`,
    ...Object.entries(paneEnv).map(([key, value]) => `command export ${key}=${shellEscape(value)}`),
    'exec "$@"',
  ];
  try {
    writeFileSync(envFile, `${lines.join("\n")}\n`, { encoding: "utf-8", mode: 0o600, flag: "wx" });
    chmodSync(envFile, 0o600);
  } catch (error) {
    rmSync(envFile, { force: true });
    throw error;
  }
  return envFile;
}

function paneEnvLauncher(envFile: string): string {
  return `exec sh ${shellEscape(envFile)}`;
}

function exactSessionTarget(sessionName: string): string {
  return `=${sessionName}`;
}

function exactPaneTarget(sessionName: string): string {
  return `=${sessionName}:`;
}

// TTL-cached, in-flight-promise-memoized like the other fleet/per-session
// probes: capture-pane can't be batched fleet-wide (there's no `-a` form that
// returns per-session pane *text*), so it's the last per-session fork left in
// the classify/enrich path. Within a TTL window, the 2s dashboard tick, the
// 5s attention monitor, the viewed page's own enrich poll, and desk-sibling
// lookups all share one capture per (session, lines) pair instead of forking
// one each. Keyed by lines too since callers request different tail lengths
// (classify's default 200, attention's 15-line notice tail, sidecar's 40).
const capturePaneCache = new Map<string, ProbeCacheEntry<string>>();

// `fresh` evicts this (session, lines) cache entry before reading, forcing
// one independent fork. Needed by imperative pollers (waitForTmuxReady) that
// expect every iteration to see genuinely current pane text, not whatever
// the last ~2s tick captured.
export function captureTmuxPane(
  sessionName: string,
  lines = 200,
  options?: { fresh?: boolean },
): Promise<string | null> {
  const key = `${sessionName}:${lines}`;
  if (options?.fresh) {
    capturePaneCache.delete(key);
  }
  // The fetch throws on a real capture failure (rather than swallowing it
  // into "") so memoizedProbe's evict-on-reject never caches a transient
  // failure as a stable empty result for the rest of the TTL window. The
  // catch here yields `null` — "could not look" — kept distinct from `""`,
  // a real capture that saw a blank pane. Every caller must treat `null` as
  // no observation; use `captureTmuxPaneOrEmpty` below for display-only
  // callers that are fine collapsing the distinction.
  return memoizedProbe(capturePaneCache, key, () => {
    const target = exactPaneTarget(sessionName);
    return tmuxRead("capture-pane", "-t", target, "-p", "-J", "-S", `-${lines}`);
  }).catch(() => null);
}

export async function captureTmuxPaneWithCursor(
  sessionName: string,
  options?: { styled?: boolean },
): Promise<{ lines: string[]; x: number; y: number } | null> {
  const target = exactPaneTarget(sessionName);
  try {
    // Cursor coordinates are relative to visible, physical rows, without scrollback.
    const [position = "", ...lines] = (
      await tmuxRead(
        "display-message",
        "-t",
        target,
        "-p",
        "#{cursor_x} #{cursor_y} #{cursor_flag} #{pane_in_mode}",
        ";",
        "capture-pane",
        "-t",
        target,
        "-p",
        ...(options?.styled ? ["-e"] : []),
      )
    ).split("\n");
    const match = position.match(/^(\d+) (\d+) 1 0$/);
    if (!match) return null;
    const x = Number(match[1]);
    const y = Number(match[2]);
    return y < lines.length ? { lines, x, y } : null;
  } catch {
    return null;
  }
}

// Display-only convenience: collapses "could not look" into "", the same
// value a blank pane would produce. Never feed this into a rate-limit or
// menu detector — those must see `null` to skip taking an observation.
export async function captureTmuxPaneOrEmpty(
  sessionName: string,
  lines = 200,
  options?: { fresh?: boolean },
): Promise<string> {
  return (await captureTmuxPane(sessionName, lines, options)) ?? "";
}

// Test-only introspection: capturePaneCache is keyed per (session, lines), so
// it's the one probe cache that can accumulate a distinct entry per session
// ever captured on a long-running daemon. Exposes its size so a test can
// assert memoizedProbe's expired-entry sweep keeps it bounded rather than
// growing forever.
export function _capturePaneCacheSizeForTests(): number {
  return capturePaneCache.size;
}

// Pid of the session's pane process (the shell hosting the agent). Used to
// bind ambiguous agent status files to the process actually in this pane.
// `fresh` busts the shared fleet-pane cache before reading — same rationale
// as tmuxPaneDead's `fresh`: a reap's signal target must be the CURRENT pane
// pid, never one from a stale TTL window.
export async function getTmuxPanePid(
  sessionName: string,
  options?: { fresh?: boolean },
): Promise<number | null> {
  if (options?.fresh) {
    fleetPaneCache.delete(FLEET_PANE_CACHE_KEY);
  }
  const { panes } = await getFleetPaneSnapshot();
  return panes.get(sessionName)?.activePanePid ?? null;
}

export type TmuxPanePidLookup =
  | { status: "ok"; panePid: number | null; paneDead: boolean }
  | { status: "unavailable" };

// Same read as getTmuxPanePid, but keeps "tmux could not be read" apart from
// "this session has no pane". getTmuxPanePid collapses both into null, which
// is fine for a caller that only wants a signal target — but a caller reasoning
// about a pane's ABSENCE cannot use it: with a failed `list-panes` every
// session looks pane-less, and the duplicate-agent guard would then treat a
// session's own live agent as unowned (see assertNoForeignAgentForSession).
//
// "ok" with `panePid: null` is a real answer: tmux replied and this session has
// no active pane pid.
export async function lookupTmuxPanePid(
  sessionName: string,
  options?: { fresh?: boolean },
): Promise<TmuxPanePidLookup> {
  if (options?.fresh) {
    fleetPaneCache.delete(FLEET_PANE_CACHE_KEY);
  }
  const { readable, panes } = await getFleetPaneSnapshot();
  if (!readable) {
    return { status: "unavailable" };
  }
  const pane = panes.get(sessionName);
  return {
    status: "ok",
    panePid: pane?.activePanePid ?? null,
    paneDead: pane?.activePaneDead ?? false,
  };
}

export type TmuxSessionPanesLookup =
  | { status: "ok"; panePids: readonly number[] }
  | { status: "unavailable" };

// Every live pane pid of the session (all windows). Ownership capture and the
// foreign-agent guard use this instead of the active pane so an agent left in
// a non-active pane stays owned. Dead (remain-on-exit) panes are left out: a
// dead pane's pid can be recycled by an unrelated process, whose descendants
// must never be captured, signalled, or excluded as this session's own. "ok"
// with `panePids: []` means tmux replied and the session has no live pane.
export async function lookupTmuxSessionPanePids(
  sessionName: string,
  options?: { fresh?: boolean },
): Promise<TmuxSessionPanesLookup> {
  if (options?.fresh) {
    fleetPaneCache.delete(FLEET_PANE_CACHE_KEY);
  }
  const { readable, panes } = await getFleetPaneSnapshot();
  if (!readable) {
    return { status: "unavailable" };
  }
  return { status: "ok", panePids: panes.get(sessionName)?.livePanePids ?? [] };
}

interface PsRow {
  pid: number;
  ppid: number;
  pgid: number;
  tpgid: number;
  tty: string;
  rssKb: number;
  args: string;
}

interface PsSnapshot {
  rows: PsRow[];
  diagnostic?: string;
  // True only when the `ps` fork hit its deadline signal, never for a
  // nonzero exit, a maxBuffer overrun, or a malformed or empty table. `rows`
  // is empty whenever this is true.
  unresponsive: boolean;
}

// Shared, TTL-cached `ps` snapshot: the full process table is identical for
// every session in a tick, so this is one fork per TTL window instead of one
// per session. Carries rss so getFleetSessionRssBytes (headroom reporting)
// reuses this exact fork instead of adding a second one.
const psSnapshotCache = new Map<string, ProbeCacheEntry<PsSnapshot>>();
const PS_SNAPSHOT_CACHE_KEY = "ps";
// execFile's default maxBuffer (1 MiB) truncates a large process table
// instead of erroring; the catch below would then treat the truncation the
// same as a genuine ps failure and return []. That makes the only caller,
// isProcessRunningInTmux, misclassify every live agent in the fleet as dead —
// a worse outcome than a missed reap — so this is sized well above any
// observed process table, not just the current one.
const PS_MAX_BUFFER_BYTES = 10 * 1024 * 1024;
const PS_COMMAND = "ps";
const PS_ARGUMENTS = ["-eo", "pid,ppid,pgid,tpgid,tty,rss,args"];
const MALFORMED_PROCESS_TABLE = "malformed process table output";

export function isHistoricalPsProbeDiagnostic(diagnostic: string): boolean {
  return (
    diagnostic === probeDiagnostic(PS_COMMAND, MALFORMED_PROCESS_TABLE) ||
    diagnostic ===
      probeDiagnostic(PS_COMMAND, `Command failed: ${PS_COMMAND} ${PS_ARGUMENTS.join(" ")}\n`)
  );
}

function getPsSnapshot(): Promise<PsSnapshot> {
  return memoizedProbe(psSnapshotCache, PS_SNAPSHOT_CACHE_KEY, async () => {
    try {
      const { stdout: psOut } = await execFileAsync(PS_COMMAND, PS_ARGUMENTS, {
        signal: AbortSignal.timeout(5_000),
        maxBuffer: PS_MAX_BUFFER_BYTES,
      });
      const lines = psOut.split("\n");
      const rows = lines
        .map((line, index) => {
          const cols = line.trimStart().split(/\s+/);
          if (
            !line.trim() ||
            /^\s*PID\s+PPID\s+PGID\s+TPGID\s+(?:TTY|TT)\s+RSS\s+(?:COMMAND|ARGS)\s*$/.test(line)
          ) {
            return null;
          }
          if (cols.length < 7 || !cols.slice(0, 4).every((col) => /^-?\d+$/.test(col))) {
            const shape = cols
              .slice(0, 6)
              .map((col) => (/^-?\d+$/.test(col) ? "N" : "T"))
              .join(" ");
            throw new Error(
              `${MALFORMED_PROCESS_TABLE} (line ${index + 1}/${lines.length}, ${cols.length} columns, shape ${shape}, ${psOut.length} bytes, ${psOut.endsWith("\n") ? "trailing newline" : "no trailing newline"})`,
            );
          }
          const pid = Number.parseInt(cols[0] ?? "", 10);
          const ppid = Number.parseInt(cols[1] ?? "", 10);
          const pgid = Number.parseInt(cols[2] ?? "", 10);
          const tpgid = Number.parseInt(cols[3] ?? "", 10);
          const tty = cols[4] ?? "";
          const rssKb = Number.parseInt(cols[5] ?? "", 10);
          const args = cols.slice(6).join(" ");
          return {
            pid: Number.isFinite(pid) ? pid : -1,
            ppid: Number.isFinite(ppid) ? ppid : -1,
            pgid: Number.isFinite(pgid) ? pgid : -1,
            tpgid: Number.isFinite(tpgid) ? tpgid : -1,
            tty,
            rssKb: Number.isFinite(rssKb) ? rssKb : 0,
            args,
          };
        })
        .filter((row): row is PsRow => row !== null);
      if (rows.length === 0) {
        // `ps -e` always lists at least itself: zero rows is a cut or empty read.
        throw new Error(`${MALFORMED_PROCESS_TABLE} (no data rows, ${psOut.length} bytes)`);
      }
      return { rows, unresponsive: false };
    } catch (error) {
      return {
        rows: [],
        unresponsive: isProbeTimeoutKill(error),
        diagnostic: probeDiagnostic(PS_COMMAND, error),
      };
    }
  });
}

// Reporting-only RSS roll-up per session (headroom reporting — never on the
// admission path). Reuses the two existing TTL-cached fleet snapshots (pane
// map + ps table) instead of forking, so this costs zero extra forks
// regardless of fleet size. A pane snapshot key is either a bare session id
// (the agent's own tmux session) or `${sessionId}--${sidecarName}` /
// `${sessionId}--svc--${serviceId}` (sidecarTmuxSession /
// startMcpSidecars' service naming) — attribute every key to the id before
// its first "--". Shared project sidecars retain the workspace anchor in
// their tmux name after that anchor becomes terminal; callers can map that
// anchor to one live workspace member so the RSS remains visible exactly once.
export async function getFleetSessionRssBytes(
  liveSessionByWorkspaceId: ReadonlyMap<string, string> = new Map(),
): Promise<Map<string, number>> {
  const [{ panes }, { rows: psRows }] = await Promise.all([
    getFleetPaneSnapshot(),
    getPsSnapshot(),
  ]);
  const rssKbByTty = new Map<string, number>();
  for (const row of psRows) {
    if (!row.tty) continue;
    rssKbByTty.set(row.tty, (rssKbByTty.get(row.tty) ?? 0) + row.rssKb);
  }
  const rssKbBySessionId = new Map<string, number>();
  for (const [sessionName, entry] of panes) {
    const tmuxOwnerId = sessionName.includes("--")
      ? (sessionName.split("--")[0] ?? sessionName)
      : sessionName;
    const sessionId = liveSessionByWorkspaceId.get(tmuxOwnerId) ?? tmuxOwnerId;
    let rssKb = 0;
    for (const tty of entry.allTtys) {
      rssKb += rssKbByTty.get(tty.replace(/^\/dev\//, "")) ?? 0;
    }
    rssKbBySessionId.set(sessionId, (rssKbBySessionId.get(sessionId) ?? 0) + rssKb);
  }
  const rssBytesBySessionId = new Map<string, number>();
  for (const [sessionId, rssKb] of rssKbBySessionId) {
    rssBytesBySessionId.set(sessionId, rssKb * 1024);
  }
  return rssBytesBySessionId;
}

// Typed result of a single pane/ps fetch, so a caller that needs to know
// WHICH pass answered ALIVE (session-service's probeAgentProcess, issue #871
// P2) can read it off one snapshot instead of issuing a second, separately
// memoized call: a second top-level call can land on a later fetch (a fresh
// read or an expiry in between evicts the first), comparing two different
// instants.
export interface TmuxProcessMatch {
  alive: boolean;
  matchedByName: boolean;
  diagnostic?: string;
  // True when a probe fork (`list-panes -a` or `ps`) was killed by its own
  // timeout: alive:false is then not evidence of death. Callers must not kill
  // on it.
  unresponsive: boolean;
}

// `fresh` busts the shared fleet-pane and ps-snapshot caches before reading —
// same rationale as tmuxSessionExists's `fresh`: a session created after the
// last fleet-pane snapshot is invisible to it until the cache naturally
// expires, which would wrongly fail a post-create recovery/restore check.
// Walks the parent chain from pid; true when it reaches one of the pane pids
// (the pane pid itself counts). Bounded against a ps snapshot cycle.
function descendsFromPane(
  pid: number,
  panePids: ReadonlySet<number>,
  ppidByPid: ReadonlyMap<number, number>,
): boolean {
  let current: number | undefined = pid;
  for (let depth = 0; current !== undefined && current > 1 && depth < 64; depth += 1) {
    if (panePids.has(current)) return true;
    current = ppidByPid.get(current);
  }
  return false;
}

export async function probeTmuxProcessMatch(
  sessionName: string,
  processMatchers: string[],
  options?: { fresh?: boolean; paneChildFallback?: boolean },
): Promise<TmuxProcessMatch> {
  if (options?.fresh) {
    fleetPaneCache.delete(FLEET_PANE_CACHE_KEY);
    psSnapshotCache.delete(PS_SNAPSHOT_CACHE_KEY);
  }
  let unresponsive = false;
  try {
    const snapshot = await getFleetPaneSnapshot();
    unresponsive = snapshot.unresponsive;
    const { panes } = snapshot;
    if (snapshot.diagnostic) {
      return { alive: false, matchedByName: false, unresponsive, diagnostic: snapshot.diagnostic };
    }
    const entry = panes.get(sessionName);
    const ttys = entry?.allTtys ?? [];
    if (ttys.length === 0) {
      // This list-panes fork is independent of the caller's own pane read, so a
      // timeout kill here empties `panes` without the caller's flag knowing.
      return { alive: false, matchedByName: false, unresponsive };
    }
    const ttySet = new Set(ttys.map((tty) => tty.replace(/^\/dev\//, "")));
    const processRes = processMatchers
      .filter((matcher) => matcher.trim().length > 0)
      .map(
        (matcher) =>
          new RegExp(`(?:^|/)${matcher.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\s|$)`),
      );
    if (processRes.length === 0) {
      return { alive: false, matchedByName: false, unresponsive };
    }
    const { rows, unresponsive: psUnresponsive, diagnostic } = await getPsSnapshot();
    unresponsive = unresponsive || psUnresponsive;
    if (diagnostic) {
      return { alive: false, matchedByName: false, unresponsive, diagnostic };
    }
    // tpgid on the row whose pid IS a pane pid is that tty's foreground
    // process group, shared by every process attached to the tty.
    const allPanePids = entry?.allPanePids ?? [];
    const panePids = new Set(allPanePids);
    const fgPgidByTty = new Map<string, number>();
    for (const row of rows) {
      if (panePids.has(row.pid) && ttySet.has(row.tty)) {
        fgPgidByTty.set(row.tty, row.tpgid);
      }
    }
    const ppidByPid = new Map(rows.map((row) => [row.pid, row.ppid]));
    let hasBackgroundAgent = false;
    for (const row of rows) {
      if (!ttySet.has(row.tty) || !processRes.some((processRe) => processRe.test(row.args))) {
        continue;
      }
      // Require the pane's own shell. When the wrapper dies, the
      // orphaned binary keeps the job's process group, and the tty's
      // foreground group stays that job until the shell takes the terminal
      // back. Reparented to init or a subreaper, it no longer descends from
      // the pane pid and must not keep the session live or uncertain.
      if (panePids.size > 0 && !descendsFromPane(row.pid, panePids, ppidByPid)) {
        continue;
      }
      // An owned agent may hand the foreground to a child temporarily.
      // It is neither confirmed exited nor ready for input. Keep scanning
      // for a foreground named match on this session's other ttys.
      const fgPgid = fgPgidByTty.get(row.tty);
      if (fgPgid !== undefined && fgPgid > 0 && row.pgid !== fgPgid) {
        hasBackgroundAgent = true;
        continue;
      }
      return { alive: true, matchedByName: true, unresponsive };
    }
    if (hasBackgroundAgent) {
      return {
        alive: false,
        matchedByName: false,
        unresponsive,
        diagnostic: "Agent process is outside the pane's foreground process group.",
      };
    }
    // Pane-child fallback (issue #806, hardened against #857 P1): a
    // SPUR_*_BIN wrapper that exec's a binary whose filename is not one of
    // the agent's canonical process names never matches pass 1 above. Only
    // reached when the caller has determined the launch binary is foreign to
    // the agent (session-service's agentProcessAlive). "Any direct child of
    // the pane shell" was too wide: after the agent exits, a persistent shell
    // helper it (or the shell) spawned — gitstatusd, a `sleep 300 &` job —
    // is still a direct child and kept the session reading ALIVE forever.
    // The gate is instead the tty's current foreground process group: a live
    // agent (or its wrapper) is the pane's foreground job, a leftover
    // background helper is not. fgPgid per tty is read off the row whose pid
    // IS a pane pid — tpgid there is the tty's controlling-terminal foreground
    // pgid, shared by every process attached to that tty.
    if (options?.paneChildFallback && allPanePids.length > 0) {
      for (const row of rows) {
        if (!ttySet.has(row.tty) || panePids.has(row.pid)) {
          continue;
        }
        const fgPgid = fgPgidByTty.get(row.tty);
        // Fail CLOSED on an unresolvable foreground group. Reaching this needs
        // either the pane pid's own row absent from this ps snapshot, or an
        // unparseable tpgid (getPsSnapshot normalizes it to -1). Row-absent
        // means the tty's controlling process is gone — and the kernel then
        // dissociates that tty from every surviving session member, so their
        // tty reads `?` and they never pass the ttySet guard above. A live
        // agent therefore cannot be one of these rows. Admitting one on
        // parentage alone re-admits the leftover-helper class this gate
        // exists to exclude (#806 -> #857 P1), and a false ALIVE here
        // send-keys the user's prose into a shell prompt. Excludes THIS ROW
        // only; other rows and the session's other ttys still evaluate.
        if (fgPgid === undefined || fgPgid <= 0) {
          continue;
        }
        if (row.pgid === fgPgid) {
          return { alive: true, matchedByName: false, unresponsive };
        }
      }
    }
    return { alive: false, matchedByName: false, unresponsive };
  } catch (error) {
    return {
      alive: false,
      matchedByName: false,
      unresponsive,
      diagnostic: probeDiagnostic("tmux process", error),
    };
  }
}

// Boolean compatibility reader; unknown cannot become confirmed absence.
export async function isProcessRunningInTmux(
  sessionName: string,
  processMatchers: string[],
  options?: { fresh?: boolean; paneChildFallback?: boolean },
): Promise<boolean> {
  const result = await probeTmuxProcessMatch(sessionName, processMatchers, options);
  if (result.diagnostic) throw new TmuxProbeUnknownError(result.diagnostic);
  return result.alive;
}

// Fleet snapshots (existence+activity, panes, ps) are TTL-cached for periodic
// scans, but a tmux create/kill is a real mutation the next read must see
// immediately — otherwise a just-created session/sidecar reads as absent, or
// a just-killed/paused one reads as still alive, for up to the ~2s TTL.
// Create/kill are rare (not per-tick), so busting these three single-key
// caches here doesn't touch the per-tick fork savings the fleet batching
// exists for.
function invalidateFleetProbeCaches(): void {
  fleetSessionCache.clear();
  fleetPaneCache.clear();
  psSnapshotCache.clear();
}

export const AGENT_LAUNCH_SCRIPT_NAME = "agent-launch.sh";
const PANE_ENV_FILE_PREFIX = ".spur-pane-env.";

export async function createTmuxSession(input: {
  sessionName: string;
  cwd: string;
  launchCommand: string;
  /** Session tool dir; holds the launch script, removed with the session. */
  launchScriptDir: string;
  env?: Record<string, string>;
  taskAccess?: {
    token: string | undefined;
    directory: string;
    filename: string;
    onLaunchFailure: () => void;
  };
  operation?: RestoreOperationContext;
  beforeLaunch?: () => void;
}): Promise<void> {
  input.operation?.assertActive();
  const paneEnv = buildPaneEnv({ DISABLE_AUTO_UPDATE: "true", ...input.env });
  const scriptPath = writeAgentLaunchScript(input.launchScriptDir, input.launchCommand);
  // Env file lives in the session tool dir, so it goes away with the session
  // if the pane never starts; the pane deletes it on start otherwise.
  const access = input.taskAccess;
  if (access?.token) paneEnv[TASK_ACCESS_ENV] = access.token;
  const envFile = writePaneEnvFile(
    access?.directory ?? input.launchScriptDir,
    paneEnv,
    access?.filename,
  );
  try {
    const launchId = input.env?.["SPUR_AGENT_LAUNCH_ID"];
    await runTmuxNewSession(
      [
        ...withTmuxSocketArgs([]),
        "-f",
        TMUX_CONFIG_PATH,
        "new-session",
        "-d",
        "-s",
        input.sessionName,
        "-c",
        input.cwd,
        buildAgentPaneShellCommand(scriptPath, envFile),
        ...(launchId
          ? [
              ";",
              "set-option",
              "-p",
              "-t",
              exactPaneTarget(input.sessionName),
              "@spur_launch_id",
              launchId,
              ";",
              "set-option",
              "-p",
              "-t",
              exactPaneTarget(input.sessionName),
              "-F",
              "@spur_launch_pid",
              "#{pane_pid}",
            ]
          : []),
      ],
      input.operation,
      input.beforeLaunch,
    );
  } catch (error) {
    try {
      if (access) access.onLaunchFailure();
      else rmSync(envFile, { force: true });
    } catch {
      // Preserve the launch/authorization failure when local cleanup also fails.
    }
    throw error;
  }
  invalidateFleetProbeCaches();
}

// The launch lives in a file, not on the tmux command line: tmux refuses a
// new-session command past about 16KB, and opencode carries the whole task
// prompt in its launch. Owner-only: the launch can carry env assignments
// with credentials. A relaunch replaces the script with a fresh 0600 inode
// (exclusive-create temp, then rename), never rewrites the old one in place:
// an open handle or hard link to the previous file never sees the new launch.
function writeAgentLaunchScript(dir: string, launchCommand: string): string {
  mkdirSync(dir, { recursive: true });
  const scriptPath = join(dir, AGENT_LAUNCH_SCRIPT_NAME);
  const tempPath = join(dir, `.${AGENT_LAUNCH_SCRIPT_NAME}.${randomUUID()}.tmp`);
  try {
    writeFileSync(tempPath, `${launchCommand}\n`, { encoding: "utf-8", mode: 0o600, flag: "wx" });
    chmodSync(tempPath, 0o600);
    renameSync(tempPath, scriptPath);
  } catch (error) {
    rmSync(tempPath, { force: true });
    throw error;
  }
  return scriptPath;
}

// The agent pane runs the launch as its shell's own command, never as
// keystrokes typed into a shell that may not be reading yet: an rc-file
// prompt (oh-my-zsh's "update? [Y/n]") ate the first typed character, so
// codex started as `ODEX_HOME=...` on the default home and Spur never saw
// its rollout. The login+interactive shell keeps the user's rc environment
// (PATH, nvm, exported keys) exactly as a typed launch had. Pane env sets
// DISABLE_AUTO_UPDATE=true: suppresses the omz update prompt. Other rc
// prompts still wait visibly in the pane, show in ready-timeout tail. Sourcing the
// script keeps the agent a direct child of the pane shell, and the pane
// drops to the same login shell when the agent exits.
// The env file launcher runs first, so the env lands before any rc file, as
// tmux `-e` did. "$SHELL" is expanded by tmux's default-shell before the
// launcher runs, so the shell choice is unchanged.
export function buildAgentPaneShellCommand(scriptPath: string, envFile: string): string {
  // tmux sets SHELL in every pane's environment to the shell it starts.
  const shell = '"$SHELL"';
  return `${paneEnvLauncher(envFile)} ${shell} -lic ${shellEscape(`. ${shellEscape(scriptPath)}; exec ${shell} -l`)}`;
}

// Non-agent panes (sidecars, project services, the Claude OAuth login pane)
// go through `createTmuxCommandSession`, never `createTmuxSession` (the
// agent pane) — so this sanitize must never move there: agent sessions keep
// receiving the npm prefix/globalconfig pin, non-agent panes lose it so a
// pane that sources `~/.nvm/nvm.sh` doesn't trip nvm's own incompatibility
// guards. `env -u` (not stripping the keys out of `input.env`/`buildPaneEnv`)
// because `buildPaneEnv` merges the daemon's whole `process.env` — which can
// itself carry the pin (`update.ts`'s in-process reinit pin,
// `install-and-restart.sh`'s exported one) — ahead of any per-call `env`, and
// the tmux global env can carry it too; the env file launcher can only export
// a variable, never unset one already in the pane's environment. `env -u`
// runs after the launcher's exports, so it strips the pin from both.
export function buildCommandSessionShellCommand(launchCommand: string): string {
  const unsetFlags = NPM_PIN_SANITIZE_ENV_KEYS.flatMap((key) => ["-u", key]);
  // Wrap in `sh -lc` without `exec` so shell builtins (cd, set, export, ...)
  // in the project's sidecar command work. With `exec`, sh tries to exec the
  // first token as a binary and a builtin-led command like `cd front && ...`
  // dies instantly with "exec: cd: not found".
  return `env ${unsetFlags.join(" ")} sh -lc ${shellEscape(launchCommand)}`;
}

// The env a non-agent command pane ends up with: buildPaneEnv minus the keys
// buildCommandSessionShellCommand strips with `env -u`.
export function buildCommandSessionEnv(env?: Record<string, string>): Record<string, string> {
  const stripped: ReadonlySet<string> = new Set(NPM_PIN_SANITIZE_ENV_KEYS);
  return Object.fromEntries(
    Object.entries(buildPaneEnv(env)).filter(([key]) => !stripped.has(key)),
  );
}

export async function createTmuxCommandSession(input: {
  sessionName: string;
  cwd: string;
  launchCommand: string;
  env?: Record<string, string>;
  // Fires once `new-session` has created the detached session, before the
  // pane-option and respawn steps that can still throw (both carry tmux()'s
  // timeout, `new-session` does not). Lets a caller tell "nothing was ever
  // created" from "created, then a later step failed" on one rejected
  // promise — the ownership question a cleanup path must answer before it
  // kills by tmux name.
  onCreated?: () => void;
  operation?: RestoreOperationContext;
}): Promise<void> {
  input.operation?.assertActive();
  const paneTarget = exactPaneTarget(input.sessionName);
  const shellCommand = buildCommandSessionShellCommand(input.launchCommand);
  const paneEnv = buildPaneEnv(input.env);

  // Two-step launch so `remain-on-exit on` is set BEFORE the user command
  // runs. If we pass the shell-command directly to `new-session`, a command
  // that crashes on first line (bad PATH, missing binary, exec-on-builtin)
  // tears the pane down before the pane option can land — making the failure
  // invisible. `remain-on-exit` is a pane option, so set it with `-p` on the
  // pane we are about to respawn.
  await runTmuxNewSession(
    [
      ...withTmuxSocketArgs([]),
      "-f",
      TMUX_CONFIG_PATH,
      "new-session",
      "-d",
      "-s",
      input.sessionName,
      "-c",
      input.cwd,
    ],
    input.operation,
  );
  // The detached session now exists; bust the fleet caches so a just-created
  // session is immediately visible to tmuxSessionExists/pane probes.
  invalidateFleetProbeCaches();
  // After the cache bust, so a throwing callback can never leave the fleet
  // caches holding a snapshot taken before this session existed.
  input.onCreated?.();
  input.operation?.assertActive();
  const control = (...args: string[]): Promise<void> => mutateTmux(input.operation, ...args);
  await control("set-option", "-p", "-t", paneTarget, "remain-on-exit", "on");
  input.operation?.assertActive();
  // The env file is written last, right before the respawn that consumes it,
  // so no earlier step that can throw leaves a secret file behind. The
  // transient default shell from new-session runs without the file's env and
  // is killed by `respawn-pane -k`.
  const envFile = writePaneEnvFile(resolveTempDir(), paneEnv);
  try {
    await control(
      "respawn-pane",
      "-k",
      "-t",
      paneTarget,
      `${paneEnvLauncher(envFile)} ${shellCommand}`,
    );
  } catch (error) {
    rmSync(envFile, { force: true });
    throw error;
  }
}

type WriteMessageInput = (write: () => Promise<void>) => Promise<void>;

async function pasteLiteral(
  sessionName: string,
  payload: string,
  bracketed = false,
  operation?: RestoreOperationContext,
  writeMessageInput?: WriteMessageInput,
): Promise<void> {
  operation?.assertActive();
  const target = exactPaneTarget(sessionName);
  const bufferName = `spur-${randomUUID()}`;
  const tempPath = join(resolveTempDir(), `spur-${randomUUID()}.txt`);
  writeFileSync(tempPath, payload, { encoding: "utf-8", mode: 0o600 });
  try {
    await mutateTmux(operation, "load-buffer", "-b", bufferName, tempPath);
    const args = ["paste-buffer", "-b", bufferName, "-t", target, "-d"];
    if (bracketed) {
      args.splice(1, 0, "-p");
    }
    const write = () => mutateTmux(operation, ...args);
    if (writeMessageInput) await writeMessageInput(write);
    else await write();
  } finally {
    try {
      unlinkSync(tempPath);
    } catch {
      // Ignore cleanup failures.
    }
    try {
      await tmux("delete-buffer", "-b", bufferName);
    } catch {
      // Ignore cleanup failures.
    }
  }
}

async function sendLiteral(
  sessionName: string,
  message: string,
  operation?: RestoreOperationContext,
  writeMessageInput?: WriteMessageInput,
): Promise<void> {
  const target = exactPaneTarget(sessionName);
  if (message.includes("\n") || message.length > 200) {
    // Multiline and single-line over 200 chars both paste bracketed (-p): a pane
    // that enabled bracketed paste gets one paste event, so an embedded newline
    // never submits a partial turn; tmux sends plain text to panes that did not
    // enable it.
    await pasteLiteral(sessionName, message, true, operation, writeMessageInput);
    return;
  }

  const write = () => mutateTmux(operation, "send-keys", "-t", target, "-l", message);
  if (writeMessageInput) await writeMessageInput(write);
  else await write();
}

const DEFAULT_SUBMIT_DELAY_MS = 300;

function sensitiveErrorCode(error: unknown, fallback: string): string {
  if (typeof error === "object" && error !== null) {
    const code = "code" in error ? error.code : undefined;
    if (typeof code === "string" && code.length > 0) {
      return code;
    }
  }
  return fallback;
}

function makeSensitiveTransportError(
  sessionName: string,
  operation: SensitiveTmuxOperation,
  code: string,
): SensitiveTmuxTransportError {
  return new SensitiveTmuxTransportError({ sessionName, operation, code });
}

async function runTmuxWithStdin(
  args: string[],
  input: string,
  context: { sessionName: string; operation: SensitiveTmuxOperation },
): Promise<void> {
  const child = spawn("tmux", withTmuxSocketArgs(args), { stdio: ["pipe", "ignore", "pipe"] });
  const primaryError: { value: SensitiveTmuxTransportError | null } = { value: null };
  child.stderr.on("data", () => {});
  const recordError = (code: string) => {
    primaryError.value ??= makeSensitiveTransportError(
      context.sessionName,
      context.operation,
      code,
    );
  };
  const closePromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve) => {
      child.once("close", (code, signal) => resolve({ code, signal }));
    },
  );
  child.once("error", (error: unknown) => {
    recordError(sensitiveErrorCode(error, "sensitive_tmux_child_error"));
  });
  child.stdin.once("error", (error: unknown) => {
    recordError(sensitiveErrorCode(error, "sensitive_tmux_stdin_failed"));
    child.stdin.destroy();
  });

  try {
    child.stdin.end(input, "utf8");
  } catch (error) {
    recordError(sensitiveErrorCode(error, "sensitive_tmux_stdin_failed"));
    try {
      child.stdin.end();
    } catch {
      // Ignore close failures; the child close barrier is authoritative.
    }
    child.stdin.destroy();
  }

  const closeState = { closed: false };
  const closeObserver = closePromise.then((closeResult) => {
    closeState.closed = true;
    return closeResult;
  });
  await Promise.race([closeObserver, sleep(SENSITIVE_TMUX_CLOSE_WAIT_MS)]);
  const signalableChild = child as { pid: unknown; kill(signal: NodeJS.Signals): boolean };
  if (!closeState.closed && typeof signalableChild.pid === "number") {
    signalableChild.kill("SIGTERM");
    await Promise.race([closeObserver, sleep(SENSITIVE_TMUX_CLOSE_WAIT_MS)]);
  }
  if (!closeState.closed && typeof signalableChild.pid === "number") {
    signalableChild.kill("SIGKILL");
  }
  const result = await closeObserver;

  if (primaryError.value !== null) {
    throw primaryError.value;
  }
  if (result.signal) {
    throw makeSensitiveTransportError(
      context.sessionName,
      context.operation,
      `signal_${result.signal}`,
    );
  }
  if (result.code !== 0) {
    throw makeSensitiveTransportError(
      context.sessionName,
      context.operation,
      `exit_${result.code ?? "unknown"}`,
    );
  }
}

async function sensitiveBufferAbsent(bufferName: string): Promise<boolean> {
  try {
    const output = await tmuxRead("list-buffers", "-F", "#{buffer_name}");
    return !output.split("\n").some((line) => line.trim() === bufferName);
  } catch {
    return false;
  }
}

async function cleanupSensitiveTmuxBuffer(
  sessionName: string,
  bufferName: string,
  primaryError: SensitiveTmuxTransportError,
): Promise<void> {
  let lastCleanupError: SensitiveTmuxTransportError | null = null;
  for (let attempt = 0; attempt < SENSITIVE_TMUX_CLEANUP_ATTEMPTS; attempt++) {
    try {
      await runTmuxWithStdin(["load-buffer", "-b", bufferName, "-"], "", {
        sessionName,
        operation: "scrub-buffer",
      });
    } catch {
      // Delete/absence proof decides whether cleanup succeeded.
    }
    try {
      await tmux("delete-buffer", "-b", bufferName);
    } catch (error) {
      lastCleanupError = makeSensitiveTransportError(
        sessionName,
        "delete-buffer",
        sensitiveErrorCode(error, "sensitive_tmux_delete_failed"),
      );
    }
    if (await sensitiveBufferAbsent(bufferName)) {
      return;
    }
  }
  const cleanupError =
    lastCleanupError ??
    makeSensitiveTransportError(sessionName, "scrub-buffer", "sensitive_tmux_cleanup_not_started");
  throw new SensitiveTmuxCleanupError({
    sessionName,
    operation: cleanupError.operation,
    primaryCode: primaryError.code,
    cleanupCode: cleanupError.code,
  });
}

export async function sendSensitiveMessageToTmux(
  sessionName: string,
  message: string,
  options: { agent: AgentName },
): Promise<void> {
  const target = exactPaneTarget(sessionName);
  const useBracketedPaste =
    agentSendMode(options.agent) === "bracketed_paste" &&
    !process.env["SPUR_SKIP_CODEX_SUBMIT_ACK"];
  const bufferName = `spur-sensitive-${randomUUID()}`;

  await tmux("send-keys", "-t", target, "-X", "cancel").catch(() => {});
  await tmux("send-keys", "-t", target, "C-u");
  try {
    await runTmuxWithStdin(["load-buffer", "-b", bufferName, "-"], message, {
      sessionName,
      operation: "load-buffer",
    });
    const args = ["paste-buffer", "-b", bufferName, "-t", target, "-d"];
    // Multiline always bracketed, as in sendLiteral: a newline never submits early.
    if (useBracketedPaste || message.includes("\n")) {
      args.splice(1, 0, "-p");
    }
    try {
      await tmux(...args);
    } catch (error) {
      const primaryError = makeSensitiveTransportError(
        sessionName,
        "paste-buffer",
        sensitiveErrorCode(error, "sensitive_tmux_paste_failed"),
      );
      await cleanupSensitiveTmuxBuffer(sessionName, bufferName, primaryError);
      throw primaryError;
    }
    if (!useBracketedPaste) {
      await sleep(DEFAULT_SUBMIT_DELAY_MS);
    }
    const socketName = activeTmuxSocketName;
    const tmuxEnv = process.env["TMUX"];
    const tmuxTmpDir = process.env["TMUX_TMPDIR"];
    try {
      await tmux("send-keys", "-t", target, "Enter");
    } catch (error) {
      // The server can process Enter before the tmux client fails to reply.
      const absentSocket = absentTmuxSocket(error);
      throw makeSensitiveTransportError(
        sessionName,
        didTmuxSpawnFail(error) ||
          (absentSocket !== undefined &&
            (!/\s/.test(absentSocket) ||
              absentSocket === (await expectedTmuxSocket(socketName, tmuxEnv, tmuxTmpDir)))) ||
          cleanTmuxRejection(error) === `can't find session: ${sessionName}`
          ? "submit-key-rejected"
          : "submit-key",
        sensitiveErrorCode(error, "sensitive_tmux_submit_failed"),
      );
    }
  } catch (error) {
    if (error instanceof SensitiveTmuxTransportError && error.operation === "load-buffer") {
      await cleanupSensitiveTmuxBuffer(sessionName, bufferName, error);
    }
    throw error;
  }
}

const INTERRUPT_KEY_GAP_MS = 200;
const INTERRUPT_SETTLE_MS = 500;

async function cancelCopyMode(target: string, operation?: RestoreOperationContext): Promise<void> {
  try {
    await mutateTmux(operation, "send-keys", "-t", target, "-X", "cancel");
  } catch (error) {
    const detail =
      error !== null &&
      typeof error === "object" &&
      "stderr" in error &&
      typeof error.stderr === "string"
        ? error.stderr
        : error instanceof Error
          ? error.message
          : "";
    if (!detail.includes("not in a mode")) throw error;
  }
}

/**
 * Sends the agent's interrupt key sequence and waits for the turn to settle.
 * Returns false when the agent has no interrupt key, so nothing was sent.
 */
export async function sendInterruptKeysToTmux(
  sessionName: string,
  agent: AgentName,
  onInterrupt?: () => void,
): Promise<boolean> {
  const keys = agentInterruptKeys(agent);
  if (keys.length === 0) {
    return false;
  }
  const target = exactPaneTarget(sessionName);
  await cancelCopyMode(target);
  onInterrupt?.();
  for (const [index, key] of keys.entries()) {
    if (index > 0) {
      await sleep(INTERRUPT_KEY_GAP_MS);
    }
    await tmux("send-keys", "-t", target, key);
  }
  await sleep(INTERRUPT_SETTLE_MS);
  return true;
}

const PLACEMENT_POLL_INTERVAL_MS = 100;
const PLACEMENT_POLL_ATTEMPTS = 10;
const PLACEMENT_TAIL_ROWS = 8;
const PLACEMENT_NEEDLE_CHARS = 32;

// TUIs wrap and indent the composer text themselves, so compare with all
// whitespace and the box-drawing border removed.
function stripPaneText(text: string): string {
  return text.replace(/[\s│]/gu, "");
}

function paneTailRows(screen: string): string[] {
  return screen
    .split("\n")
    .filter((row) => row.trim() !== "")
    .slice(-PLACEMENT_TAIL_ROWS);
}

function paneTailText(screen: string): string {
  return stripPaneText(paneTailRows(screen).join(""));
}

export function paneTailFingerprint(screen: string): string {
  return createHash("sha256").update(paneTailText(screen)).digest("hex");
}

function tailShowsPayloadText(tail: string, payload: string): boolean {
  return tail.includes(stripPaneText(payload).slice(-PLACEMENT_NEEDLE_CHARS));
}

function tailShowsPaste(tail: string, payload: string, placeholder: RegExp): boolean {
  return tailShowsPayloadText(tail, payload) || placeholder.test(tail);
}

async function waitMs(ms: number, operation: RestoreOperationContext | undefined): Promise<void> {
  const pending = sleep(ms);
  if (operation) await operation.wait(pending);
  else await pending;
}

// Throws PasteNotInComposerError only when the pane's bottom rows stay
// byte-identical to `before` (taken after C-u) for every poll: a paste that
// reaches the composer always alters them. Rows that change without showing
// the text or a placeholder are a shape Spur cannot read; those send Enter as
// before. A failed capture sends Enter too.
async function assertPasteLanded(
  sessionName: string,
  payload: string,
  placeholder: RegExp,
  before: string,
  operation: RestoreOperationContext | undefined,
): Promise<void> {
  const beforeTail = paneTailText(before);
  let sawChange = false;
  let lastScreen = before;
  for (let poll = 0; poll < PLACEMENT_POLL_ATTEMPTS; poll += 1) {
    await waitMs(PLACEMENT_POLL_INTERVAL_MS, operation);
    const after = await captureTmuxPane(sessionName, 0, { fresh: true });
    if (after === null) return;
    lastScreen = after;
    const tail = paneTailText(after);
    if (tail === beforeTail) continue;
    if (tailShowsPaste(tail, payload, placeholder)) return;
    sawChange = true;
  }
  if (sawChange) return;
  throw new PasteNotInComposerError({
    sessionName,
    fingerprint: paneTailFingerprint(lastScreen),
    signalAtMiss: tailShowsPaste(paneTailText(lastScreen), payload, placeholder),
  });
}

export type MissedPasteState = "unchanged" | "landed" | "collapsed" | "changed";

/**
 * Re-reads the pane after a missed paste; `fingerprint` is the current bottom
 * rows. "unchanged": rows still match the miss fingerprint. "landed": the step
 * text is newly in the bottom rows (a late render), so only Enter is missing.
 * "collapsed": only a paste placeholder is newly there; it may be the step or
 * an operator draft, so neither Enter nor a re-paste is safe.
 * "changed": anything else. Null when the capture failed.
 */
export async function inspectMissedPaste(
  sessionName: string,
  agent: AgentName,
  payload: string,
  fingerprint: string,
  signalAtMiss: boolean,
): Promise<{ state: MissedPasteState; fingerprint: string } | null> {
  const screen = await captureTmuxPane(sessionName, 0, { fresh: true });
  if (screen === null) return null;
  const current = paneTailFingerprint(screen);
  if (current === fingerprint) return { state: "unchanged", fingerprint: current };
  const placement = agentPastePlacement(agent);
  if (placement === undefined || signalAtMiss) return { state: "changed", fingerprint: current };
  const tail = paneTailText(screen);
  if (tailShowsPayloadText(tail, payload)) return { state: "landed", fingerprint: current };
  if (placement.placeholder.test(tail)) return { state: "collapsed", fingerprint: current };
  return { state: "changed", fingerprint: current };
}

export async function sendMessageToTmux(
  sessionName: string,
  message: string,
  options?: {
    agent?: AgentName;
    interrupt?: false;
    operation?: RestoreOperationContext;
    /** Wrap the first command that can put message text into the pane. */
    writeMessageInput?: WriteMessageInput;
    // Pipeline steps only: look at the pane after the paste and send no Enter
    // when the text did not reach the composer.
    verifyPlacement?: true;
  },
): Promise<void> {
  const target = exactPaneTarget(sessionName);
  const useBracketedPaste =
    options?.agent !== undefined &&
    agentSendMode(options.agent) === "bracketed_paste" &&
    !process.env["SPUR_SKIP_CODEX_SUBMIT_ACK"];
  const operation = options?.operation;
  const placeholder =
    options?.verifyPlacement && options.agent !== undefined
      ? agentPastePlacement(options.agent)?.placeholder
      : undefined;
  await cancelCopyMode(target, operation);
  await mutateTmux(operation, "send-keys", "-t", target, "C-u");
  let before: string | null = null;
  if (placeholder !== undefined) {
    // Let the C-u side effects render before the baseline capture.
    await waitMs(PLACEMENT_POLL_INTERVAL_MS, operation);
    before = await captureTmuxPane(sessionName, 0, { fresh: true });
  }
  if (useBracketedPaste) {
    // Codex TUI enables bracketed paste and handles it as a distinct paste event.
    // The bash-based fake Codex runtime used in tests does not, so keep those
    // runs on plain tmux input to avoid losing the first resumed prompt send.
    // Submit with a real Enter key so delivery does not depend on newline characters
    // inside the pasted payload or on Codex's paste-burst heuristics.
    await pasteLiteral(sessionName, message, true, operation, options.writeMessageInput);
    if (placeholder !== undefined && before !== null) {
      await assertPasteLanded(sessionName, message, placeholder, before, operation);
    }
    await mutateTmux(operation, "send-keys", "-t", target, "Enter");
    return;
  }
  await sendLiteral(sessionName, message, operation, options?.writeMessageInput);
  await waitMs(DEFAULT_SUBMIT_DELAY_MS, operation);
  if (placeholder !== undefined && before !== null) {
    await assertPasteLanded(sessionName, message, placeholder, before, operation);
  }
  await mutateTmux(operation, "send-keys", "-t", target, "Enter");
}

export async function sendSubmitKeyToTmux(
  sessionName: string,
  operation?: RestoreOperationContext,
): Promise<void> {
  const target = exactPaneTarget(sessionName);
  await mutateTmux(operation, "send-keys", "-t", target, "Enter");
}

/**
 * Select an AskUserQuestion menu option in a claude TUI by keystroke. Claude's
 * interactive menus map digit keys 1-9 directly to the first nine options and
 * require arrow-key navigation beyond that — sending the option text via
 * `/send` would type it into the menu and corrupt the prompt instead of
 * selecting an option.
 */
export async function sendMenuSelectionKeys(
  sessionName: string,
  optionIndex: number,
): Promise<void> {
  const target = exactPaneTarget(sessionName);
  if (optionIndex <= 8) {
    await tmux("send-keys", "-t", target, String(optionIndex + 1));
    return;
  }
  for (let i = 0; i < optionIndex; i++) {
    await tmux("send-keys", "-t", target, "Down");
  }
  await tmux("send-keys", "-t", target, "Enter");
}

function tmuxReadyPollJitterMs(sessionName: string): number {
  let hash = 0;
  for (const char of sessionName) {
    hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  }
  return hash % AGENT_READY_POLL_JITTER_MAX_MS;
}

export class PromptReadyTimeoutError extends Error {
  readonly elapsedMs: number;

  constructor(args: { sessionName: string; elapsedMs: number; detail: string }) {
    super(
      `Timed out waiting for tmux session "${args.sessionName}" to reach the agent prompt${args.detail}`,
    );
    this.name = "PromptReadyTimeoutError";
    this.elapsedMs = args.elapsedMs;
  }
}

function readinessCaptureFailure(sessionName: string): string {
  return `tmux capture-pane failed while waiting for session "${sessionName}" readiness`;
}

function claudeDialogFailure(sessionName: string, screen: string): string {
  return `Claude ${screen} blocks the prompt in tmux session "${sessionName}"; answer it in the terminal or fix the Claude config, then retry`;
}

// Retained launch errors store the message without the exception type.
export function isReadinessFailure(agent: AgentName, sessionName: string, error: string): boolean {
  if (error === readinessCaptureFailure(sessionName)) return true;
  const screen = /^Claude ([a-zA-Z ]+) blocks the prompt /.exec(error)?.[1];
  if (agent !== "claude" || !screen) return false;
  const message = claudeDialogFailure(sessionName, screen);
  return error === message || error.startsWith(`${message}\nLast pane output:\n`);
}

// Claude sits on a startup dialog (bypass, trust, API key, resume, usage
// limit). Not a PromptReadyTimeoutError: callers that continue after that one
// (restore with a live agent) must not type into a dialog.
export class ClaudeStartupDialogError extends Error {
  readonly screen: string;

  constructor(args: { sessionName: string; screen: string; capture: string }) {
    const detail = args.capture.trim()
      ? `\nLast pane output:\n${args.capture.trimEnd().split("\n").slice(-40).join("\n")}`
      : "";
    super(claudeDialogFailure(args.sessionName, args.screen) + detail);
    this.name = "ClaudeStartupDialogError";
    this.screen = args.screen;
  }
}

export async function waitForTmuxReady(
  sessionName: string,
  readyMarkers: string[],
  timeoutMs = AGENT_READY_TIMEOUT_MS,
  options?: {
    agent?: AgentName;
    operation?: RestoreOperationContext;
    claudeRegistration?: ClaudeLaunchRegistration;
    readOnly?: boolean;
  },
): Promise<void> {
  const wait = <T>(promise: Promise<T>): Promise<T> => options?.operation?.wait(promise) ?? promise;
  options?.operation?.assertActive();
  if (readyMarkers.length === 0) {
    await wait(sleep(1_500));
    return;
  }

  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  let lastCapture = "";
  let lastCursorTrustConfirmAt = 0;
  let cursorTrustConfirmAttempts = 0;
  let claudeDialog: string | null = null;
  let claudeDialogSinceMs = 0;
  let claudeRegistrationMissing = false;
  let claudePanePid: number | null = null;
  let claudeRegistered = false;
  let claudeRegisteredAtMs: number | null = null;
  let claudeMarkerGraceSinceMs: number | null = null;
  let pollDelayMs = AGENT_READY_POLL_INITIAL_MS;
  const pollJitterMs = tmuxReadyPollJitterMs(sessionName);
  while (Date.now() < deadline) {
    // fresh: this loop expects genuinely current pane text for readiness and
    // Cursor trust-confirm retries. Back off to reduce pressure on the shared
    // tmux server when several agents start concurrently, with per-session
    // jitter so batch spawns don't stay phase-aligned.
    options?.operation?.assertActive();
    const capture = await wait(captureTmuxPane(sessionName, 200, { fresh: true }));
    if (capture === null) {
      throw new TmuxProbeUnknownError(readinessCaptureFailure(sessionName));
    }
    const paneChanged = capture !== lastCapture;
    lastCapture = capture;
    if (paneChanged) {
      pollDelayMs = AGENT_READY_POLL_INITIAL_MS;
    }
    if (options?.agent === "cursor" && cursorShowsReadyPrompt(capture)) {
      // Cursor can draw its input box before the box takes keystrokes: a
      // launch prompt pasted at first sight of it was lost (live, 1 in 10
      // spawns), leaving an empty composer. Same settle as after a trust
      // confirm.
      await wait(sleep(CURSOR_READY_SETTLE_DELAY_MS));
      return;
    }
    if (options?.agent === "claude") {
      const dialog = claudeStartupDialog(capture);
      if (dialog !== null && dialog !== claudeDialog) {
        claudeDialogSinceMs = Date.now();
      }
      claudeDialog = dialog;
      if (dialog !== null && Date.now() - claudeDialogSinceMs >= CLAUDE_DIALOG_REFUSE_AFTER_MS) {
        throw new ClaudeStartupDialogError({ sessionName, screen: dialog, capture });
      }
    }
    const markersShown = readyMarkers.every((marker) => capture.includes(marker));
    if (options?.agent === "claude" && options.claudeRegistration) {
      if (claudeDialog === null) {
        // Markers alone are not enough: Claude draws them before its REPL takes
        // input. Its own sessions/<pid>.json appears once the REPL is up.
        claudePanePid ??= await wait(getTmuxPanePid(sessionName, { fresh: true }));
        claudeRegistered ||= await wait(
          readClaudeLaunchRegistration(options.claudeRegistration, claudePanePid),
        );
        if (claudeRegistered && markersShown) return;
        if (markersShown) claudeRegistrationMissing = true;
        if (claudeRegistered) {
          claudeMarkerGraceSinceMs ??= Date.now();
          if (Date.now() - claudeMarkerGraceSinceMs >= CLAUDE_MARKER_GRACE_MS) {
            process.stderr.write(
              `spur: Claude registered in tmux session "${sessionName}" but its ready markers ` +
                `(${readyMarkers.join(", ")}) never appeared; proceeding on registration alone. ` +
                `Claude's terminal output may have changed.\n`,
            );
            return;
          }
        }
      } else {
        claudeMarkerGraceSinceMs = null;
      }
    } else if (claudeDialog === null && markersShown) {
      if (options?.agent === "codex") {
        // Codex can print its prompt before the next stdin read is ready.
        await wait(sleep(CODEX_READY_SETTLE_DELAY_MS));
      }
      return;
    }
    if (
      options?.agent === "cursor" &&
      !options.readOnly &&
      cursorShowsWorkspaceTrustPrompt(capture) &&
      cursorTrustConfirmAttempts < CURSOR_TRUST_CONFIRM_MAX_ATTEMPTS &&
      Date.now() - lastCursorTrustConfirmAt >= CURSOR_TRUST_CONFIRM_DELAY_MS
    ) {
      cursorTrustConfirmAttempts += 1;
      lastCursorTrustConfirmAt = Date.now();
      options.operation?.assertActive();
      await sendSubmitKeyToTmux(sessionName, options.operation);
      options.operation?.assertActive();
      pollDelayMs = AGENT_READY_POLL_INITIAL_MS;
      await wait(sleep(AGENT_READY_POLL_INITIAL_MS));
      continue;
    }
    const pendingClaudeRegistration =
      options?.agent === "claude" && claudeDialog === null && !claudeRegistered
        ? options.claudeRegistration
        : undefined;
    if (pendingClaudeRegistration) {
      // Same capture cadence as before registration; only the file is read
      // between captures, so registration ends the wait within one slice.
      const captureDelayMs = pollDelayMs + pollJitterMs;
      for (
        let waitedMs = 0;
        waitedMs < captureDelayMs && !claudeRegistered;
        waitedMs += CLAUDE_REGISTRATION_POLL_MS
      ) {
        await wait(sleep(Math.min(CLAUDE_REGISTRATION_POLL_MS, captureDelayMs - waitedMs)));
        claudeRegistered = await wait(
          readClaudeLaunchRegistration(pendingClaudeRegistration, claudePanePid),
        );
      }
      if (claudeRegistered) continue;
    } else if (
      claudeRegistered &&
      Date.now() - (claudeRegisteredAtMs ??= Date.now()) < CLAUDE_REGISTERED_FAST_WINDOW_MS
    ) {
      await wait(sleep(CLAUDE_REGISTERED_POLL_MS));
      continue;
    } else {
      const captureDelayMs = pollDelayMs + pollJitterMs;
      const dialogRefuseInMs = CLAUDE_DIALOG_REFUSE_AFTER_MS - (Date.now() - claudeDialogSinceMs);
      await wait(
        sleep(
          claudeDialog === null
            ? captureDelayMs
            : Math.min(captureDelayMs, Math.max(dialogRefuseInMs, CLAUDE_DIALOG_POLL_FLOOR_MS)),
        ),
      );
    }
    if (Date.now() - startedAt >= AGENT_READY_POLL_BACKOFF_AFTER_MS) {
      pollDelayMs = Math.min(pollDelayMs * 2, AGENT_READY_POLL_MAX_MS);
    }
  }

  if (claudeDialog !== null) {
    throw new ClaudeStartupDialogError({ sessionName, screen: claudeDialog, capture: lastCapture });
  }
  const registrationDetail =
    claudeRegistrationMissing && options?.claudeRegistration
      ? `\nClaude session registration not seen in ${options.claudeRegistration.sessionsDir} for session ${options.claudeRegistration.sessionId}`
      : "";
  const detail =
    registrationDetail +
    (lastCapture.trim()
      ? `\nLast pane output:\n${lastCapture.trimEnd().split("\n").slice(-40).join("\n")}`
      : "");
  throw new PromptReadyTimeoutError({ sessionName, elapsedMs: Date.now() - startedAt, detail });
}

export async function killTmuxSession(
  sessionName: string,
  operation?: RestoreOperationContext,
): Promise<void> {
  const target = exactSessionTarget(sessionName);
  operation?.assertActive();
  try {
    await mutateTmux(operation, "kill-session", "-t", target);
  } catch {
    operation?.assertActive();
    // Best effort only.
  } finally {
    invalidateFleetProbeCaches();
  }
}

export interface TmuxLaunchBinding {
  readonly sessionName: string;
  readonly sessionId: string;
  readonly paneId: string;
  readonly agentLaunchId: string;
  readonly panePid: number;
  readonly creationPid: number;
  readonly dead: boolean;
}

function validTmuxLaunchBinding(binding: TmuxLaunchBinding): boolean {
  return (
    binding.sessionName.length > 0 &&
    binding.sessionName.length <= 256 &&
    !/[\r\n|]/.test(binding.sessionName) &&
    /^\$\d+$/.test(binding.sessionId) &&
    /^%\d+$/.test(binding.paneId) &&
    /^[A-Za-z0-9_-]{1,128}$/.test(binding.agentLaunchId) &&
    Number.isSafeInteger(binding.panePid) &&
    binding.panePid > 0 &&
    binding.creationPid === binding.panePid &&
    typeof binding.dead === "boolean"
  );
}

export async function readTmuxLaunchBinding(
  sessionName: string,
  agentLaunchId: string,
): Promise<TmuxLaunchBinding | null> {
  try {
    const output = await tmuxRead(
      "display-message",
      "-p",
      "-t",
      exactPaneTarget(sessionName),
      "#{session_name}|#{session_id}|#{pane_id}|#{pane_pid}|#{@spur_launch_id}|#{@spur_launch_pid}|#{pane_dead}",
    );
    if (output.length > 1_024) return null;
    const fields = output.split("|");
    if (
      fields.length !== 7 ||
      fields[0] !== sessionName ||
      fields[4] !== agentLaunchId ||
      !/^\d+$/.test(fields[3] ?? "") ||
      !/^\d+$/.test(fields[5] ?? "") ||
      (fields[6] !== "0" && fields[6] !== "1")
    )
      return null;
    const binding: TmuxLaunchBinding = {
      sessionName,
      sessionId: fields[1] ?? "",
      paneId: fields[2] ?? "",
      agentLaunchId,
      panePid: Number(fields[3]),
      creationPid: Number(fields[5]),
      dead: fields[6] === "1",
    };
    return validTmuxLaunchBinding(binding) ? binding : null;
  } catch {
    return null;
  }
}

export async function killBoundTmuxLaunch(binding: TmuxLaunchBinding): Promise<boolean> {
  if (!validTmuxLaunchBinding(binding)) return false;
  const checks = [
    `#{==:#{session_id},${binding.sessionId}}`,
    `#{==:#{pane_id},${binding.paneId}}`,
    `#{==:#{@spur_launch_id},${binding.agentLaunchId}}`,
    `#{==:#{@spur_launch_pid},${binding.creationPid}}`,
    `#{==:#{pane_pid},${binding.panePid}}`,
    `#{==:#{pane_dead},${binding.dead ? 1 : 0}}`,
    "#{==:#{session_windows},1}",
    "#{==:#{window_panes},1}",
    "#{==:#{window_linked_sessions},1}",
  ];
  const predicate = checks.reduce((left, right) => `#{&&:${left},${right}}`);
  try {
    const output = await tmuxRead(
      "if-shell",
      "-F",
      "-t",
      binding.paneId,
      predicate,
      `display-message -p GUARDED ; kill-session -t '${binding.sessionId}' ; list-sessions -F 'SESSION:#{session_id}'`,
      "display-message -p REFUSED",
    );
    if (output.length > 65_536 || !/^GUARDED(?:\nSESSION:\$\d+)*$/.test(output)) return false;
    return !output.split("\n").includes(`SESSION:${binding.sessionId}`);
  } catch {
    return false;
  } finally {
    invalidateFleetProbeCaches();
  }
}

export async function killTmuxSessionTree(sessionName: string): Promise<boolean> {
  const panePid = await getTmuxPanePid(sessionName);
  if (panePid !== null) await killProcessTree(panePid);
  await killTmuxSession(sessionName);
  fleetSessionCache.delete(FLEET_SESSION_CACHE_KEY);
  const snapshot = await getFleetSessionSnapshot();
  return snapshot.readable && !snapshot.names.has(sessionName);
}

export function sidecarTmuxSession(sessionId: string, sidecarName: string): string {
  return `${sessionId}--${sidecarName}`;
}

export async function createTmuxSidecarSession(input: {
  sessionId: string;
  sidecarName: string;
  cwd: string;
  command: string;
  env?: Record<string, string>;
  // Required, not optional: every sidecar start must be able to tell an
  // uncreated launch from a half-created one before it reaps by name.
  onCreated: () => void;
  operation?: RestoreOperationContext;
}): Promise<void> {
  await createTmuxCommandSession({
    sessionName: sidecarTmuxSession(input.sessionId, input.sidecarName),
    cwd: input.cwd,
    launchCommand: input.command,
    onCreated: input.onCreated,
    ...(input.operation ? { operation: input.operation } : {}),
    ...(input.env ? { env: input.env } : {}),
  });
}

export async function sidecarTmuxAlive(sessionId: string, sidecarName: string): Promise<boolean> {
  return tmuxSessionExists(sidecarTmuxSession(sessionId, sidecarName));
}

// Presence + unresponsiveness for a sidecar's tmux name off ONE read, for
// callers that must tell "confirmed absent" from "could not read" before
// acting destructively. Imperative starts can request an independent read.
export async function getSidecarTmuxPresence(
  sessionId: string,
  sidecarName: string,
  options?: { fresh?: boolean },
): Promise<{ present: boolean; unresponsive: boolean; diagnostic?: string }> {
  return getTmuxSessionPresence(sidecarTmuxSession(sessionId, sidecarName), options);
}
