import { Buffer } from "node:buffer";
import { join } from "node:path";

// Bounded, allowlisted startup evidence for the isolated-daemon sidecar
// (spur#1579). Nothing raw is published: pane text is reduced to fixed
// tokens, names and event fields pass an allowlist or become "<other>", and
// the whole string is capped. All IO is injected so the logic stays pure.

export const EVIDENCE_MAX_BYTES = 4096;
export const EVIDENCE_DEADLINE_MS = 10_000;
const PANE_TOKEN_LIMIT = 24;
const LISTING_LIMIT = 20;
const OWNER_RECORD_MAX_BYTES = 4096;
const EVENT_TAIL_MAX_BYTES = 65_536;
const TRUNCATED_MARKER = "\n[evidence truncated]";

// Fixed literals from scripts/spur-isolated-daemon.sh, scripts/spur-sidecar-common.sh,
// v2/bin/isolated-daemon-owner.mjs, v2/src/isolated-daemon-owner.ts and pnpm/tsc output.
const PANE_PHASE_LITERALS: ReadonlyArray<readonly [string, string]> = [
  ["Isolated daemon starting on port", "isolated-daemon-starting"],
  ["does not satisfy the required range", "node-version-mismatch"],
  ["missing node version pin", "node-pin-missing"],
  ["cannot verify against engines.node", "node-check-error"],
  ["broken checkout", "node-engines-unreadable"],
  ["must be test or off", "telegram-mode-invalid"],
  ["No free port in", "no-free-port"],
  ["timed out waiting up to", "workspace-deps-lock-timeout"],
  ["Lockfile is up to date", "pnpm-lockfile-up-to-date"],
  ["Progress: resolved", "pnpm-install-progress"],
  ["bash ../scripts/build-auth-proxy.sh", "v2-build-started"],
  ["error TS", "tsc-error"],
  ["failed to load. If node_modules is a stale symlink", "cli-load-failed"],
  ["Telegram NOT_CONNECTED/owner-busy", "telegram-owner-busy"],
  ["Isolated owner socket pathname exceeds", "owner-socket-path-too-long"],
  ["Unavailable owner identity", "owner-identity-unavailable"],
  ["Daemon did not spawn", "daemon-did-not-spawn"],
  ["Daemon identity unavailable", "daemon-identity-unavailable"],
  ["Daemon exited before readiness", "daemon-exited-before-readiness"],
  ["Daemon readiness unconfirmed", "daemon-readiness-unconfirmed"],
  ["Foreign isolated ready snapshot", "foreign-ready-snapshot"],
];
const PANE_CODE_PATTERN = /\b(?:E[A-Z]{2,19}|ERR_[A-Z0-9_]{1,60})\b/g;
const PANE_EXIT_PATTERN = /Pane is dead \((status|signal) (\d{1,3})\b/g;
const LISTING_NAME = /^[A-Za-z0-9._-]{1,64}$/;
const EVENT_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const EVENT_LEVELS = new Set(["debug", "info", "warn", "error"]);

export function extractPaneTokens(pane: string): string[] {
  const tokens: string[] = [];
  const add = (token: string): void => {
    if (!tokens.includes(token)) tokens.push(token);
  };
  for (const line of pane.split("\n")) {
    for (const [literal, token] of PANE_PHASE_LITERALS) if (line.includes(literal)) add(token);
    for (const match of line.matchAll(PANE_CODE_PATTERN)) add(match[0]);
    for (const match of line.matchAll(PANE_EXIT_PATTERN)) add(`pane-dead-${match[1]}-${match[2]}`);
  }
  return tokens.slice(-PANE_TOKEN_LIMIT);
}

export function boundListing(names: readonly string[] | null): string {
  if (names === null) return "absent";
  const allowed = names.filter((name) => LISTING_NAME.test(name)).sort();
  const others = names.length - allowed.length;
  const parts = allowed.slice(0, LISTING_LIMIT);
  if (allowed.length > LISTING_LIMIT) parts.push(`+${allowed.length - LISTING_LIMIT} more`);
  if (others > 0) parts.push(`<other>x${others}`);
  return `${parts.join(", ") || "none"} (total ${names.length})`;
}

export type OwnerSlot = "absent" | "unreadable" | "null" | "set";

export function ownerSlot(text: string | null): OwnerSlot {
  if (text === null) return "absent";
  try {
    const record = JSON.parse(text) as { daemon?: unknown };
    return record.daemon ? "set" : "null";
  } catch {
    return "unreadable";
  }
}

// Event name(level) pairs from the tail of an events.jsonl. A partial first
// line is dropped when the tail was cut. Fields outside the allowlist become
// "<other>"; with an include filter only allowlisted names are kept.
export function formatEventTail(
  tail: { text: string; truncated: boolean } | null,
  maxEntries: number,
  include?: (event: string) => boolean,
): string {
  if (tail === null) return "absent";
  const entries = tail.text
    .split("\n")
    .slice(tail.truncated ? 1 : 0)
    .flatMap((line) => {
      let entry: { event?: unknown; level?: unknown };
      try {
        entry = JSON.parse(line) as { event?: unknown; level?: unknown };
      } catch {
        return [];
      }
      const name =
        typeof entry.event === "string" && EVENT_NAME.test(entry.event) ? entry.event : null;
      if (include && (name === null || !include(name))) return [];
      const level =
        typeof entry.level === "string" && EVENT_LEVELS.has(entry.level) ? entry.level : "<other>";
      return [`${name ?? "<other>"}(${level})`];
    });
  return entries.slice(-maxEntries).join(", ") || "none";
}

export function capEvidence(text: string, maxBytes = EVIDENCE_MAX_BYTES): string {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  const budget = maxBytes - Buffer.byteLength(TRUNCATED_MARKER);
  let kept = Buffer.from(text).subarray(0, budget).toString("utf8");
  // A cut inside a multi-byte character decodes to U+FFFD; drop it.
  while (Buffer.byteLength(kept) > budget || kept.endsWith("�")) kept = kept.slice(0, -1);
  return `${kept}${TRUNCATED_MARKER}`;
}

// Runs work under one AbortController. The deadline aborts the signal handed
// to work (and so its child processes) and resolves the fallback; the timer
// is cleared and the signal aborted on every exit path.
export async function withEvidenceDeadline<T>(
  work: (signal: AbortSignal) => Promise<T>,
  options: { deadlineMs: number; onTimeout: T; onError: T },
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<T>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(options.onTimeout);
    }, options.deadlineMs);
  });
  try {
    return await Promise.race([work(controller.signal).catch(() => options.onError), timedOut]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

export interface StartupEvidenceIo {
  /** tmux on the test socket; must honor signal and return null on any failure. */
  tmux(args: string[], signal: AbortSignal): Promise<string | null>;
  listDir(path: string): Promise<string[] | null>;
  exists(path: string): boolean;
  readHead(path: string, maxBytes: number): Promise<string | null>;
  readTail(path: string, maxBytes: number): Promise<{ text: string; truncated: boolean } | null>;
}

export interface StartupEvidenceTarget {
  sessionId: string;
  toolDir: string;
  isolatedDaemonTmpDir: string;
  sessionEventLogPath: string;
}

const EVIDENCE_HEADER = "isolated-daemon startup evidence (spur#1579)";

async function describeIsolatedDaemonStartup(
  io: StartupEvidenceIo,
  target: StartupEvidenceTarget,
  signal: AbortSignal,
): Promise<string> {
  const sidecarTmux = `${target.sessionId}--isolated-daemon`;
  const sessionLive = (await io.tmux(["has-session", "-t", sidecarTmux], signal)) !== null;
  signal.throwIfAborted();
  const wrapper = io.exists(join(target.toolDir, "spur-isolated"));
  const depsLock = io.exists(join(target.toolDir, "workspace-deps.lock"));
  const tmpEntries = await io.listDir(target.isolatedDaemonTmpDir);
  signal.throwIfAborted();
  const configDirs = (tmpEntries ?? []).filter((name) => name.startsWith("spur-isolated-daemon."));
  const configDir =
    configDirs.length === 1 && LISTING_NAME.test(configDirs[0] ?? "")
      ? join(target.isolatedDaemonTmpDir, configDirs[0] ?? "")
      : null;
  const configEntries = configDir ? await io.listDir(configDir) : null;
  signal.throwIfAborted();
  const dataEntries = configDir ? await io.listDir(join(configDir, "data")) : null;
  signal.throwIfAborted();
  const owner =
    configDir && configEntries?.includes("owner.json")
      ? ownerSlot(await io.readHead(join(configDir, "owner.json"), OWNER_RECORD_MAX_BYTES))
      : "absent";
  signal.throwIfAborted();
  const childEvents = configDir
    ? formatEventTail(
        await io.readTail(join(configDir, "data", "events.jsonl"), EVENT_TAIL_MAX_BYTES),
        15,
      )
    : "absent";
  signal.throwIfAborted();
  const sidecarEvents = formatEventTail(
    await io.readTail(target.sessionEventLogPath, EVENT_TAIL_MAX_BYTES),
    10,
    (event) => event.includes("sidecar"),
  );
  signal.throwIfAborted();
  const pane = await io.tmux(["capture-pane", "-t", sidecarTmux, "-p", "-J", "-S", "-60"], signal);
  signal.throwIfAborted();
  const paneTokens = pane === null ? "unavailable" : extractPaneTokens(pane).join(", ") || "none";
  const phase = !sessionLive
    ? "sidecar tmux session absent"
    : configDirs.length === 0
      ? "no CONFIG_DIR: before mktemp (node check), or script exited and its EXIT trap removed CONFIG_DIR and wrapper (see pane tokens)"
      : configDir === null
        ? `ambiguous: ${configDirs.length} CONFIG_DIRs`
        : !wrapper
          ? "before spur-isolated wrapper (owner preflight, stale-dir prune)"
          : !depsLock
            ? "wrapper written, workspace deps check not entered"
            : !configEntries?.includes("project.yaml")
              ? "workspace deps, v2 build check, CLI load or instance config"
              : owner === "absent"
                ? "project config, telegram lock or owner start"
                : owner !== "set"
                  ? `owner record present, child daemon not ready (owner daemon slot ${owner})`
                  : "child ready recorded, isolated-env.sh absent";
  return [
    EVIDENCE_HEADER,
    `furthest marker (inference): ${phase}`,
    `sidecar tmux session: ${sessionLive}; spur-isolated wrapper: ${wrapper}`,
    `workspace deps lock: ${depsLock}`,
    `CONFIG_DIR entries: ${boundListing(configEntries)}`,
    `CONFIG_DIR data/: ${boundListing(dataEntries)}`,
    `owner daemon slot: ${owner}`,
    `child daemon events (last 15): ${childEvents}`,
    `session sidecar events (last 10): ${sidecarEvents}`,
    `sidecar pane tokens: ${paneTokens}`,
  ].join("\n");
}

export async function collectIsolatedStartupEvidence(
  io: StartupEvidenceIo,
  target: StartupEvidenceTarget,
  deadlineMs = EVIDENCE_DEADLINE_MS,
): Promise<string> {
  return capEvidence(
    await withEvidenceDeadline((signal) => describeIsolatedDaemonStartup(io, target, signal), {
      deadlineMs,
      onTimeout: `${EVIDENCE_HEADER}\nevidence collection timed out`,
      onError: `${EVIDENCE_HEADER}\nevidence unavailable`,
    }),
  );
}
