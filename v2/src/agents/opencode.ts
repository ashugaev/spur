import { execFile, spawn } from "node:child_process";
import { statSync } from "node:fs";
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { shellEscape } from "./shell-escape.js";
import { createConcurrencyGate } from "../concurrency-gate.js";
import type { RestoreOperationContext } from "../session-lifecycle.js";
import { resolveTempDir } from "../temp-dir.js";
import type { AgentLaunchPlan, AgentResumePlan } from "./types.js";
import type { ProviderReasoningEffort, SidecarMcpBinding, TranscriptEntry } from "../types.js";
import type { ProviderTokenUsageSample } from "../token-usage.js";
import {
  agentExecutableCommand,
  missingAgentExecutableMessage,
  resolveAgentExecutable,
} from "./executable.js";

const execFileAsync = promisify(execFile);

const OPENCODE_SESSION_LIST_TIMEOUT_MS = 20_000;
const OPENCODE_EXPORT_TIMEOUT_MS = 30_000;
const OPENCODE_HEARTBEAT_INTERVAL_MS = 5_000;
const OPENCODE_HEARTBEAT_TIMEOUT_MS = 60_000;
const OPENCODE_HEARTBEAT_FILE = "opencode-heartbeat.json";

// Runs inside OpenCode's backend Worker, not its independently responsive TUI.
// Async tools and provider waits leave this clock running; a blocked event loop does not.
export async function ensureOpenCodeHeartbeatPlugin(sessionToolDir: string): Promise<string> {
  const pluginPath = join(sessionToolDir, "opencode-heartbeat.mjs");
  await mkdir(sessionToolDir, { recursive: true });
  await writeFile(
    pluginPath,
    `import { writeFileSync, renameSync } from "node:fs";
export const SpurHeartbeat = async () => {
  const agentLaunchId = process.env.SPUR_AGENT_LAUNCH_ID;
  if (!agentLaunchId) return {};
  const path = new URL("./${OPENCODE_HEARTBEAT_FILE}", import.meta.url);
  const temporary = new URL("./${OPENCODE_HEARTBEAT_FILE}." + process.pid + ".tmp", import.meta.url);
  let reportedWriteError = false;
  const beat = () => {
    try {
      writeFileSync(temporary, JSON.stringify({ agentLaunchId, updatedAt: Date.now() }));
      renameSync(temporary, path);
    } catch (error) {
      if (!reportedWriteError) {
        console.error("Spur heartbeat storage unavailable; retrying", error);
        reportedWriteError = true;
      }
    }
  };
  const timer = setInterval(beat, ${OPENCODE_HEARTBEAT_INTERVAL_MS});
  timer.unref();
  beat();
  return {};
};
`,
  );
  return pluginPath;
}

export async function openCodeHeartbeatExpired(
  sessionToolDir: string,
  agentLaunchId: string | undefined,
  now = Date.now(),
): Promise<boolean> {
  if (!agentLaunchId) return false;
  try {
    const value: unknown = JSON.parse(
      await readFile(join(sessionToolDir, OPENCODE_HEARTBEAT_FILE), "utf8"),
    );
    return (
      isRecord(value) &&
      value["agentLaunchId"] === agentLaunchId &&
      typeof value["updatedAt"] === "number" &&
      Number.isFinite(value["updatedAt"]) &&
      value["updatedAt"] > 0 &&
      now - value["updatedAt"] > OPENCODE_HEARTBEAT_TIMEOUT_MS
    );
  } catch {
    return false;
  }
}

// A cwd that is no longer a directory (session worktree removed) is dropped:
// spawn would fail with ENOENT, and the CLI's output does not depend on it.
function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

// `opencode` truncates its own stdout at 128 KB when stdout is a pipe: it exits
// before the pipe drains, so a piped `export` of any session with real history
// yields invalid JSON. Capturing into a file is the only shape that returns the
// whole document, so every JSON read of the CLI goes through here.
export async function readOpenCodeJson(
  args: string[],
  options: { cwd?: string; timeoutMs: number },
): Promise<string> {
  const directory = await mkdtemp(join(resolveTempDir(), "spur-opencode-"));
  const outputPath = join(directory, "out.json");
  try {
    const handle = await open(outputPath, "w");
    try {
      await new Promise<void>((resolve, reject) => {
        const child = spawn(opencodeCommand(), args, {
          ...(options.cwd && isDirectory(options.cwd) ? { cwd: options.cwd } : {}),
          stdio: ["ignore", handle.fd, "ignore"],
        });
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error(`opencode ${args.join(" ")} timed out after ${options.timeoutMs}ms`));
        }, options.timeoutMs);
        child.once("error", (error) => {
          clearTimeout(timer);
          reject(error);
        });
        child.once("close", (code) => {
          clearTimeout(timer);
          if (code === 0) resolve();
          else reject(new Error(`opencode ${args.join(" ")} exited with code ${code}`));
        });
      });
    } finally {
      await handle.close();
    }
    return await readFile(outputPath, "utf8");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

interface OpenCodePlanOptions {
  model?: string;
  sessionId?: string;
  configContent?: string;
}

export const MIN_OPENCODE_VERSION = "1.18.18";
const OPENCODE_RESTRICT_WRITES_PERMISSION = {
  edit: "deny",
  bash: {
    "*": "allow",
    "git commit*": "deny",
    "git push*": "deny",
  },
} as const;
export const OPENCODE_RESTRICT_WRITES_CONFIG = JSON.stringify({
  permission: OPENCODE_RESTRICT_WRITES_PERMISSION,
});

export function buildOpenCodeConfig(
  mcpBindings: SidecarMcpBinding[] | undefined,
  restrictWrites: boolean | undefined,
  reasoning?: { model: string; reasoningEffort: ProviderReasoningEffort; variantNames: string[] },
  heartbeatPluginPath?: string,
): string | undefined {
  const config: Record<string, unknown> = {};
  if (heartbeatPluginPath) config["plugin"] = [pathToFileURL(heartbeatPluginPath).href];
  if (mcpBindings?.length) {
    config["mcp"] = Object.fromEntries(
      mcpBindings.map((binding) => [
        binding.server,
        { type: "remote", url: binding.url, enabled: true },
      ]),
    );
  }
  if (restrictWrites) {
    config["permission"] = OPENCODE_RESTRICT_WRITES_PERMISSION;
  }
  if (reasoning) {
    const separator = reasoning.model.indexOf("/");
    const providerId = reasoning.model.slice(0, separator);
    const modelId = reasoning.model.slice(separator + 1);
    const selection = { model: reasoning.model, variant: reasoning.reasoningEffort };
    config["agent"] = { build: selection, plan: selection };
    config["provider"] = {
      [providerId]: {
        models: {
          [modelId]: {
            variants: Object.fromEntries(
              reasoning.variantNames
                .filter((name) => name !== reasoning.reasoningEffort)
                .map((name) => [name, { disabled: true }]),
            ),
          },
        },
      },
    };
  }
  return Object.keys(config).length > 0 ? JSON.stringify(config) : undefined;
}

export function opencodeCommand(): string {
  return agentExecutableCommand("opencode");
}

export function openCodeComposerFocused(pane: { lines: string[]; x: number; y: number }): boolean {
  const { lines, x, y } = pane;
  const picker = / {2,}Select model {2,}esc(?: {2,}|$)/.exec(lines[y - 2] ?? "");
  if (picker) {
    const start = picker.index + picker[0].indexOf("Select model");
    const end = picker.index + picker[0].indexOf("esc");
    if (
      x >= start &&
      x < end &&
      lines.slice(y + 1).some((line) => /^View all providers\s+ctrl\+a\b/.test(line.slice(start)))
    )
      return false;
  }
  const edge = lines[y]?.match(/^( *)┃/)?.[1]?.length;
  if (edge === undefined || x < edge + 3) return false;
  let bottom = y + 1;
  while (lines[bottom]?.[edge] === "┃") bottom += 1;
  const border = /^( *)╹▀+(?= |$)/.exec(lines[bottom] ?? "");
  if (!border || border[1]?.length !== edge || x >= border[0].length) return false;
  const width = border[0].length;
  const footer = lines[bottom + 1]?.slice(0, width) ?? "";
  const commandsColumn = /(?:(?<=agents)|\b)ctrl\+p\s*$/.exec(footer)?.index;
  const commandsVisible =
    /\bcommands\b/.test(footer) ||
    (commandsColumn !== undefined &&
      /^commands(?:\s|$)/.test(lines[bottom + 2]?.slice(commandsColumn, width) ?? ""));
  // A picker can leave the original border and footer visible. Its search
  // cursor must not match the input rows above the composer model row.
  return bottom >= y + 2 && commandsVisible;
}

function modelArg(model?: string): string {
  return model ? ` --model ${shellEscape(model)}` : "";
}

function launchCommand(binary: string, args: string, options?: OpenCodePlanOptions): string {
  const prefix = options?.configContent
    ? `OPENCODE_CONFIG_CONTENT=${shellEscape(options.configContent)} `
    : "";
  return `${prefix}${shellEscape(binary)} ${args}${modelArg(options?.model)}`;
}

export function buildOpenCodePlan(prompt: string, options?: OpenCodePlanOptions): AgentLaunchPlan {
  return {
    launchCommand: launchCommand(
      opencodeCommand(),
      `--auto --prompt ${shellEscape(prompt)}`,
      options,
    ),
    initialMessage: "",
    initialMessageDeliveredOnLaunch: true,
    readyMarkers: ["commands"],
  };
}

export function isSupportedOpenCodeVersion(version: string): boolean {
  const match = version
    .trim()
    .replace(/^v/, "")
    .match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) return false;
  const actual = match.slice(1).map(Number);
  const minimum = MIN_OPENCODE_VERSION.split(".").map(Number);
  for (let index = 0; index < minimum.length; index += 1) {
    if ((actual[index] ?? 0) > (minimum[index] ?? 0)) return true;
    if ((actual[index] ?? 0) < (minimum[index] ?? 0)) return false;
  }
  return true;
}

export async function assertOpenCodeCompatibility(): Promise<void> {
  if (!resolveAgentExecutable("opencode").path) {
    throw new Error(missingAgentExecutableMessage("opencode"));
  }
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(opencodeCommand(), ["--version"], {
      encoding: "utf8",
      timeout: 5_000,
      killSignal: "SIGKILL",
    }));
  } catch (error) {
    throw new Error(`OpenCode ${MIN_OPENCODE_VERSION}+ is required`, { cause: error });
  }
  if (!isSupportedOpenCodeVersion(stdout)) {
    throw new Error(
      `OpenCode ${MIN_OPENCODE_VERSION}+ is required; found ${stdout.trim() || "unknown"}`,
    );
  }
}

export function buildOpenCodeResumePlan(
  sessionId: string,
  binary = opencodeCommand(),
  options?: OpenCodePlanOptions,
): AgentResumePlan {
  return {
    launchCommand: launchCommand(binary, `--auto --session ${shellEscape(sessionId)}`, options),
    readyMarkers: ["commands"],
  };
}

interface OpenCodeSession {
  id?: unknown;
  directory?: unknown;
  updated?: unknown;
  time?: { updated?: unknown };
}

// `session list --format json` reports `updated` at the top level; `export`
// nests it under `time`. Accept both so the newest session wins either way.
function sessionUpdatedAt(session: OpenCodeSession): number {
  const raw = session.time?.updated ?? session.updated;
  const value = Number(raw ?? 0);
  return Number.isFinite(value) ? value : 0;
}

export interface OpenCodeSessionBaseline {
  worktreePath: string;
  sessionIds: Set<string>;
}

const launchIdentityTails = new Map<string, Promise<void>>();

export async function withOpenCodeLaunchIdentityLock<T>(
  worktreePath: string,
  task: () => Promise<T>,
  operation?: RestoreOperationContext,
): Promise<T> {
  const previous = launchIdentityTails.get(worktreePath) ?? Promise.resolve();
  let release: () => void = () => {};
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  launchIdentityTails.set(worktreePath, tail);
  try {
    await (operation?.wait(previous) ?? previous);
    operation?.assertActive();
    return await task();
  } finally {
    release();
    void tail.then(() => {
      if (launchIdentityTails.get(worktreePath) === tail) {
        launchIdentityTails.delete(worktreePath);
      }
    });
  }
}

function parseSessionList(value: unknown, worktreePath: string): string | null {
  if (!Array.isArray(value)) return null;
  const sessions = value
    .filter((entry): entry is OpenCodeSession => typeof entry === "object" && entry !== null)
    .filter(
      (entry) =>
        typeof entry.id === "string" &&
        entry.id.startsWith("ses_") &&
        entry.directory === worktreePath,
    )
    .sort((left, right) => sessionUpdatedAt(right) - sessionUpdatedAt(left));
  return typeof sessions[0]?.id === "string" ? sessions[0].id : null;
}

export function parseOpenCodeSessionListOutput(stdout: string): unknown {
  const trimmed = stdout.trim();
  return trimmed ? (JSON.parse(trimmed) as unknown) : [];
}

export async function findOpenCodeSessionId(worktreePath: string): Promise<string | null> {
  try {
    const stdout = await readOpenCodeJson(["session", "list", "--format", "json"], {
      cwd: worktreePath,
      timeoutMs: OPENCODE_SESSION_LIST_TIMEOUT_MS,
    });
    return parseSessionList(parseOpenCodeSessionListOutput(stdout), worktreePath);
  } catch {
    return null;
  }
}

async function listOpenCodeSessionIds(worktreePath: string): Promise<Set<string>> {
  const stdout = await readOpenCodeJson(["session", "list", "--format", "json"], {
    cwd: worktreePath,
    timeoutMs: OPENCODE_SESSION_LIST_TIMEOUT_MS,
  });
  const value = parseOpenCodeSessionListOutput(stdout);
  if (!Array.isArray(value)) throw new Error("OpenCode returned an invalid session list");
  const sessionIds = new Set<string>();
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const id = entry["id"];
    if (typeof id === "string" && id.startsWith("ses_") && entry["directory"] === worktreePath) {
      sessionIds.add(id);
    }
  }
  return sessionIds;
}

export async function captureOpenCodeSessionBaseline(
  worktreePath: string,
): Promise<OpenCodeSessionBaseline> {
  return { worktreePath, sessionIds: await listOpenCodeSessionIds(worktreePath) };
}

export function diffOpenCodeSessionIds(
  baseline: OpenCodeSessionBaseline,
  current: Set<string>,
): string | null {
  const created = [...current].filter((id) => !baseline.sessionIds.has(id));
  if (created.length > 1) {
    throw new Error(
      `OpenCode created ${created.length} sessions in ${baseline.worktreePath}; refusing ambiguous identity`,
    );
  }
  return created[0] ?? null;
}

export async function resolveNewOpenCodeSessionId(
  baseline: OpenCodeSessionBaseline,
): Promise<string | null> {
  const current = await listOpenCodeSessionIds(baseline.worktreePath);
  return diffOpenCodeSessionIds(baseline, current);
}

export async function buildOpenCodeRestorePlan(
  _worktreePath: string,
  prompt: string,
  options?: { model?: string; sessionId?: string; configContent?: string },
): Promise<AgentLaunchPlan | null> {
  const sessionId = options?.sessionId;
  if (!sessionId) return null;
  return {
    ...buildOpenCodeResumePlan(sessionId, opencodeCommand(), options),
    initialMessage: prompt,
  };
}

function textFromParts(parts: unknown): string {
  if (!Array.isArray(parts)) return "";
  return parts
    .filter(
      (part): part is { type: "text"; text: string } =>
        typeof part === "object" &&
        part !== null &&
        (part as Record<string, unknown>)["type"] === "text" &&
        typeof (part as Record<string, unknown>)["text"] === "string",
    )
    .map((part) => part.text)
    .join("\n");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function openCodeMessages(value: unknown): Record<string, unknown>[] {
  if (typeof value !== "object" || value === null) return [];
  const messages = (value as Record<string, unknown>)["messages"];
  return Array.isArray(messages) ? messages.filter(isRecord) : [];
}

function messageInfo(message: Record<string, unknown>): Record<string, unknown> | null {
  const info = message["info"];
  return isRecord(info) ? info : null;
}

export function parseOpenCodeExport(value: unknown): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  for (const message of openCodeMessages(value)) {
    const role = messageInfo(message)?.["role"];
    if (role !== "user" && role !== "assistant") continue;
    const text = textFromParts(message["parts"]);
    if (text) entries.push({ kind: "message", role, text });
  }
  return entries;
}

export interface OpenCodeStructuredState {
  state: "working" | "waiting" | "needs_input" | "rate_limited" | "error";
  reason: string;
  /** Last message's time.completed, else time.created (epoch ms); absent when it carries neither. */
  activityMs?: number;
}

function errorText(value: unknown): string {
  if (typeof value === "string") return value;
  if (!isRecord(value)) return "";
  return Object.values(value).map(errorText).join(" ");
}

function isRateLimit(value: unknown): boolean {
  if (isRecord(value)) {
    const status = value["status"] ?? value["statusCode"];
    if (status === 429) return true;
  }
  return /(?:rate[ _-]?limit|too many requests|\b429\b)/i.test(errorText(value));
}

// NamedError literals that opencode assigns to a user-initiated abort (ESC /
// interrupt), never to a genuine provider or config failure. Sourced from the
// opencode-ai 1.18.30 binary: `Ho(s){return s.role==="assistant"&&s.error?.name
// ==="MessageAbortedError"}`. One-line addition if opencode adds another abort
// discriminator.
const OPENCODE_ABORTED_ERROR_NAMES = new Set(["MessageAbortedError"]);

function isAbortedError(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const name = value["name"];
  return typeof name === "string" && OPENCODE_ABORTED_ERROR_NAMES.has(name);
}

function messageActivityMs(record: Record<string, unknown>): number | undefined {
  const time = record["time"];
  if (!isRecord(time)) return undefined;
  const completed = time["completed"];
  if (typeof completed === "number") return completed;
  const created = time["created"];
  return typeof created === "number" ? created : undefined;
}

export function parseOpenCodeState(value: unknown): OpenCodeStructuredState | null {
  const messages = openCodeMessages(value);
  if (messages.length === 0) return null;
  const last = messages.at(-1);
  const record = last ? messageInfo(last) : null;
  if (!record) return null;
  const state = classifyOpenCodeMessage(record);
  const activityMs = messageActivityMs(record);
  return state && activityMs !== undefined ? { ...state, activityMs } : state;
}

function classifyOpenCodeMessage(record: Record<string, unknown>): OpenCodeStructuredState | null {
  if (record["role"] === "user") {
    return { state: "working", reason: "last role=user" };
  }
  if (record["role"] !== "assistant") return null;
  if (record["error"] !== undefined && record["error"] !== null) {
    if (isRateLimit(record["error"])) {
      return { state: "rate_limited", reason: "assistant rate limit" };
    }
    if (isAbortedError(record["error"])) {
      return { state: "waiting", reason: "assistant aborted" };
    }
    return { state: "error", reason: "assistant error" };
  }
  const time = record["time"];
  if (
    typeof time === "object" &&
    time !== null &&
    typeof (time as Record<string, unknown>)["completed"] === "number"
  ) {
    // A step that ended in tool calls is complete, but the turn is not: the
    // agent runs the tools and writes the next step.
    if (record["finish"] === "tool-calls") {
      return { state: "working", reason: "assistant step ended in tool calls" };
    }
    return { state: "waiting", reason: "assistant completed" };
  }
  return { state: "working", reason: "assistant incomplete" };
}

export function parseOpenCodeTokenUsage(value: unknown): ProviderTokenUsageSample | undefined {
  if (!isRecord(value)) return undefined;
  const rootInfo = isRecord(value["info"]) ? value["info"] : value;
  const rootId = rootInfo["id"];
  if (typeof rootId !== "string" || !rootId) return undefined;
  const seen = new Set<string>();
  let firstAssistantId: string | undefined;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadInputTokens = 0;
  let cacheWriteInputTokens = 0;
  let reasoningOutputTokens = 0;
  for (const message of openCodeMessages(value)) {
    const info = messageInfo(message);
    if (info?.["role"] !== "assistant") continue;
    const id = info["id"];
    if (typeof id !== "string" || !id || seen.has(id)) continue;
    const tokens = info["tokens"];
    if (!isRecord(tokens)) return undefined;
    const input = tokens["input"];
    const output = tokens["output"];
    const reasoning = tokens["reasoning"];
    const cache = tokens["cache"];
    if (
      !Number.isSafeInteger(input) ||
      (input as number) < 0 ||
      !Number.isSafeInteger(output) ||
      (output as number) < 0 ||
      !Number.isSafeInteger(reasoning) ||
      (reasoning as number) < 0 ||
      !isRecord(cache) ||
      !Number.isSafeInteger(cache["read"]) ||
      (cache["read"] as number) < 0 ||
      !Number.isSafeInteger(cache["write"]) ||
      (cache["write"] as number) < 0
    )
      return undefined;
    const messageInput = (input as number) + (cache["read"] as number) + (cache["write"] as number);
    const messageOutput = (output as number) + (reasoning as number);
    const computedTotal = messageInput + messageOutput;
    if (
      tokens["total"] !== undefined &&
      (!Number.isSafeInteger(tokens["total"]) || tokens["total"] !== computedTotal)
    )
      return undefined;
    seen.add(id);
    firstAssistantId ??= id;
    inputTokens += messageInput;
    outputTokens += messageOutput;
    cacheReadInputTokens += cache["read"] as number;
    cacheWriteInputTokens += cache["write"] as number;
    reasoningOutputTokens += reasoning as number;
  }
  if (!firstAssistantId) return undefined;
  return {
    provider: "opencode",
    generationId: `opencode:${rootId}:${firstAssistantId}`,
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    cacheReadInputTokens,
    cacheWriteInputTokens,
    reasoningOutputTokens,
  };
}

// Every export is a subprocess that queries the one multi-gigabyte SQLite DB
// all opencode sessions share, so its cost scales with fleet size, not with the
// caller. Callers that cannot tolerate stale data — the launch wait and the
// submit-ack scan both poll for a *new* message — cannot be served from a
// cache, so the ceiling that bounds them lives here, on the single funnel every
// call site passes through. Measured before this gate: a 15-session fleet ran a
// mean of 4 and a peak of 17 concurrent exports, 3.7 GB resident at the peak.
// The limit sits at that mean; over it, callers queue rather than fan out.
export const OPENCODE_EXPORT_MAX_CONCURRENCY = 4;
const openCodeExportGate = createConcurrencyGate(OPENCODE_EXPORT_MAX_CONCURRENCY);

// `cwd` is the session's working directory: opencode bootstraps an instance
// (config, project, plugins) for the directory it runs in, so an export run
// from the daemon's own cwd would bootstrap against the wrong tree.
export async function exportOpenCodeSession(sessionId: string, cwd: string): Promise<unknown> {
  return openCodeExportGate.run(async () => {
    const stdout = await readOpenCodeJson(["export", sessionId], {
      cwd,
      timeoutMs: OPENCODE_EXPORT_TIMEOUT_MS,
    });
    return JSON.parse(stdout) as unknown;
  });
}

export async function deleteOpenCodeSession(sessionId: string): Promise<void> {
  await readOpenCodeJson(["session", "delete", sessionId], {
    timeoutMs: OPENCODE_EXPORT_TIMEOUT_MS,
  });
}

/** A user message's position in the session: creation time, id as tiebreak. */
export interface OpenCodeUserMessageMark {
  createdMs: number;
  id: string;
}

/**
 * The session's newest user message at send time, null when it had none.
 * O(1) whatever the session's length, so it can be persisted.
 */
export interface OpenCodeSubmitBaseline {
  sessionId: string;
  after: OpenCodeUserMessageMark | null;
}

function isAfterMark(
  mark: OpenCodeUserMessageMark,
  watermark: OpenCodeUserMessageMark | null,
): boolean {
  if (!watermark) return true;
  return (
    mark.createdMs > watermark.createdMs ||
    (mark.createdMs === watermark.createdMs && mark.id > watermark.id)
  );
}

function newerMark(
  a: OpenCodeUserMessageMark | null,
  b: OpenCodeUserMessageMark,
): OpenCodeUserMessageMark {
  return a && !isAfterMark(b, a) ? a : b;
}

// OpenCode rewrites what it persists: a prompt that opens with a slash command
// is stored expanded, so the delivered text never equals the text Spur sent.
// Delivery is confirmed by a user message newer than the send's watermark,
// never by matching text. Export form: messages without a numeric
// `info.time.created` carry no position and never count.
export function parseOpenCodeLatestUserMessage(value: unknown): OpenCodeUserMessageMark | null {
  let latest: OpenCodeUserMessageMark | null = null;
  for (const message of openCodeMessages(value)) {
    const info = messageInfo(message);
    const id = info?.["id"];
    const time = info?.["time"];
    const createdMs = isRecord(time) ? time["created"] : undefined;
    if (info?.["role"] === "user" && typeof id === "string" && typeof createdMs === "number") {
      latest = newerMark(latest, { createdMs, id });
    }
  }
  return latest;
}

export function hasOpenCodeUserMessageAfter(
  baseline: OpenCodeSubmitBaseline,
  latest: OpenCodeUserMessageMark | null,
): boolean {
  return latest !== null && isAfterMark(latest, baseline.after);
}

export function openCodeDatabasePath(env: NodeJS.ProcessEnv = process.env): string {
  const dataHome = env["XDG_DATA_HOME"] || join(homedir(), ".local", "share");
  return join(dataHome, "opencode", "opencode.db");
}

// One indexed query (message_session_time_created_id_idx) against opencode's
// own SQLite store: ~1ms where `opencode export` costs 2-4s per call, so the
// submit-ack scan can poll without a subprocess per tick. The schema is
// opencode-internal, so a read that fails — missing DB, renamed table or
// column — answers from the CLI export instead. `node:sqlite` loads lazily:
// Node 22 prints an ExperimentalWarning on import, which must not reach every
// CLI run that merely loads this module.
export async function readOpenCodeLatestUserMessageFromDatabase(
  sessionId: string,
  databasePath: string = openCodeDatabasePath(),
): Promise<OpenCodeUserMessageMark | null> {
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const row = database
      .prepare(
        `SELECT id, time_created AS createdMs FROM message
         WHERE session_id = ? AND json_extract(data, '$.role') = 'user'
         ORDER BY time_created DESC, id DESC LIMIT 1`,
      )
      .get(sessionId);
    if (!row) return null;
    const { id, createdMs } = row;
    if (typeof id !== "string" || typeof createdMs !== "number") {
      throw new Error(`Unexpected opencode message row for ${sessionId}`);
    }
    return { createdMs, id };
  } finally {
    database.close();
  }
}

async function readOpenCodeLatestUserMessage(
  sessionId: string,
  cwd: string,
): Promise<OpenCodeUserMessageMark | null> {
  try {
    return await readOpenCodeLatestUserMessageFromDatabase(sessionId);
  } catch {
    return parseOpenCodeLatestUserMessage(await exportOpenCodeSession(sessionId, cwd));
  }
}

export async function captureOpenCodeSubmitBaseline(
  sessionId: string | undefined,
  cwd: string,
): Promise<OpenCodeSubmitBaseline | null> {
  if (!sessionId) return null;
  try {
    return { sessionId, after: await readOpenCodeLatestUserMessage(sessionId, cwd) };
  } catch {
    return null;
  }
}

export async function scanOpenCodeForNewUserMessage(
  baseline: OpenCodeSubmitBaseline,
  cwd: string,
): Promise<boolean> {
  try {
    const latest = await readOpenCodeLatestUserMessage(baseline.sessionId, cwd);
    return hasOpenCodeUserMessageAfter(baseline, latest);
  } catch {
    return false;
  }
}

const normalizeTypedText = (value: string) =>
  value.replace(/\r\n?/g, "\n").replace(/\s+/g, " ").trim();

// User messages newer than the watermark, with their joined text parts.
export async function readOpenCodeUserTextsAfterFromDatabase(
  baseline: OpenCodeSubmitBaseline,
  databasePath: string = openCodeDatabasePath(),
): Promise<string[]> {
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const after = baseline.after;
    const rows = database
      .prepare(
        `SELECT m.id AS messageId, json_extract(p.data, '$.text') AS text
         FROM message m JOIN part p ON p.message_id = m.id
         WHERE m.session_id = ? AND json_extract(m.data, '$.role') = 'user'
           AND json_extract(p.data, '$.type') = 'text'
           AND (m.time_created > ? OR (m.time_created = ? AND m.id > ?))
         ORDER BY m.time_created, m.id, p.id`,
      )
      .all(baseline.sessionId, after?.createdMs ?? -1, after?.createdMs ?? -1, after?.id ?? "");
    const texts = new Map<unknown, string>();
    for (const row of rows) {
      const text = row["text"];
      if (typeof text !== "string") continue;
      const prior = texts.get(row["messageId"]);
      texts.set(row["messageId"], prior === undefined ? text : `${prior}\n${text}`);
    }
    return [...texts.values()];
  } finally {
    database.close();
  }
}

// Export form of readOpenCodeUserTextsAfterFromDatabase.
export function parseOpenCodeUserTextsAfter(
  value: unknown,
  after: OpenCodeUserMessageMark | null,
): string[] {
  const texts: string[] = [];
  for (const message of openCodeMessages(value)) {
    const info = messageInfo(message);
    const id = info?.["id"];
    const time = info?.["time"];
    const createdMs = isRecord(time) ? time["created"] : undefined;
    if (info?.["role"] !== "user" || typeof id !== "string" || typeof createdMs !== "number") {
      continue;
    }
    if (isAfterMark({ createdMs, id }, after)) texts.push(textFromParts(message["parts"]));
  }
  return texts;
}

// The ack of one typed text: a slash command is stored expanded, so any user
// message past the watermark acks it; any other text must appear in one, or
// the user's own direct input would ack a message opencode never got.
export async function scanOpenCodeForTypedMessage(
  baseline: OpenCodeSubmitBaseline,
  typed: string,
  cwd: string,
  options?: { exact: true },
): Promise<boolean> {
  if (!options?.exact && typed.trimStart().startsWith("/")) {
    return scanOpenCodeForNewUserMessage(baseline, cwd);
  }
  const target = normalizeTypedText(typed);
  try {
    let texts: string[];
    try {
      texts = await readOpenCodeUserTextsAfterFromDatabase(baseline);
    } catch {
      texts = parseOpenCodeUserTextsAfter(
        await exportOpenCodeSession(baseline.sessionId, cwd),
        baseline.after,
      );
    }
    if (options?.exact) {
      const normalizeLineEndings = (value: string) => value.replace(/\r\n?/g, "\n").trim();
      return texts.some((text) => normalizeLineEndings(text) === normalizeLineEndings(typed));
    }
    return texts.some((text) => normalizeTypedText(text).includes(target));
  } catch {
    return false;
  }
}

// The scan reads opencode.db, but falls back to `opencode export` (2-4s per
// call on a loaded host) when the DB is unreadable, so the launch check keeps
// the same budget as identity binding rather than a few polls' worth.
const OPENCODE_LAUNCH_MESSAGE_WAIT_MS = 60_000;

export async function waitForOpenCodeLaunchMessage(
  sessionId: string,
  cwd: string,
  timeoutMs = OPENCODE_LAUNCH_MESSAGE_WAIT_MS,
): Promise<boolean> {
  const baseline: OpenCodeSubmitBaseline = { sessionId, after: null };
  const deadline = Date.now() + timeoutMs;
  do {
    if (await scanOpenCodeForNewUserMessage(baseline, cwd)) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  } while (Date.now() <= deadline);
  return false;
}

// Every other agent classifies from an incremental file read; opencode has no
// per-session file to stat — all sessions share one multi-gigabyte SQLite DB —
// so the state comes from that DB's last message row (readOpenCodeStateFromDatabase),
// with `opencode export` — a subprocess that queries that DB and serializes the
// whole transcript — only when the DB is unreadable. Left ungated, the 2s dashboard tick
// spawned one per live opencode session faster than they finished: a
// 15-session fleet sampled at mean 4 and peak 17 concurrent exports, 3.7 GB
// resident at the peak, with 40% of the daemon's own CPU in system time.
//
// So the derived state is cached — the two-field result, never the transcript
// that produced it — and concurrent callers share one in-flight export. A
// session's state is at most OPENCODE_STATE_TTL_MS staler than the export it
// came from, which was already seconds old by the time it returned.
// The TTL alone only paces the exports, it never stops them: a 5s TTL polled by
// a 2s tick means every expiry is met by a waiting caller, so each live opencode
// session costs a steady export every 5s forever. The lever is the NUMBER of
// spawns, and the signal is the pane's own output clock — an export that
// re-derives the state of a pane that has printed nothing since the last export
// cannot return anything new. So a cached state is served past the TTL while the
// caller's tmux activity timestamp proves the pane has been silent, up to
// OPENCODE_STATE_MAX_AGE_MS, which self-heals a state change that produced no
// pane output at all.
const OPENCODE_STATE_TTL_MS = 5_000;
const OPENCODE_STATE_MAX_AGE_MS = 600_000;
// tmux `window_activity` has ONE-SECOND resolution. A pane painting 0.4s after
// an export starts reports the same whole second the export already recorded, so
// `activityAtMs <= cached.activityAtMs` would hold and the transition would hide
// until the ceiling. The gate is therefore only trusted when the export started
// more than this margin after the pane's last recorded output second.
const ACTIVITY_SETTLED_MS = 3_000;
type OpenCodeStateEntry = {
  at: number;
  result: OpenCodeStructuredRead;
  /** Activity timestamp observed when this entry's export STARTED. */
  activityAtMs: number | null;
  startedAtMs: number;
};
const openCodeStateCache = new Map<string, OpenCodeStateEntry>();
const openCodeStateInFlight = new Map<string, Promise<OpenCodeStructuredRead>>();

export interface OpenCodeStructuredRead {
  state: OpenCodeStructuredState | null;
  tokenUsage?: ProviderTokenUsageSample;
}
// Bumped per pane write (invalidateOpenCodeState); a read that spans a bump is not cached.
const openCodeStateGeneration = new Map<string, number>();

/** Drops every session's cached state and the export gate's counters. Test seam. */
export function resetOpenCodeExportState(): void {
  openCodeStateCache.clear();
  openCodeStateInFlight.clear();
  openCodeStateGeneration.clear();
  // The gate's counters are module state too. A slot still held when a test
  // ends shifts the peak concurrency every later test observes, so clear them
  // here as well — resuming queued waiters rather than dropping them, so a
  // caller left mid-acquire cannot hang.
  openCodeExportGate.reset();
}

function shouldServeCachedOpenCodeState(
  cached: OpenCodeStateEntry,
  now: number,
  activityAtMs: number | null,
): boolean {
  const age = now - cached.at;
  // Floor: unchanged TTL, no signal consulted.
  if (age < OPENCODE_STATE_TTL_MS) return true;
  // Ceiling: self-heal a state change that left no trace in the pane.
  if (age >= OPENCODE_STATE_MAX_AGE_MS) return false;
  // A failed export is cached as null and classified as "working" by the
  // caller. Pinning that for the ceiling would hold a wrong LIVE state, not a
  // stale one, so it always retries on the TTL.
  if (cached.result.state === null) return false;
  // Unknown activity falls back to TTL-only behaviour.
  if (activityAtMs === null || cached.activityAtMs === null) return false;
  return (
    activityAtMs <= cached.activityAtMs && cached.startedAtMs - activityAtMs > ACTIVITY_SETTLED_MS
  );
}

// Native opencode.db keeps message identity in the `id` column; `data` omits
// it. An id embedded in `data` wins.
function openCodeMessageInfoFromRow(row: Record<string, unknown>, sessionId: string): unknown {
  const id = row["id"];
  const data = row["data"];
  if (typeof id !== "string" || typeof data !== "string") {
    throw new Error(`Unexpected opencode message row for ${sessionId}`);
  }
  const info = JSON.parse(data) as unknown;
  return isRecord(info) && typeof info["id"] !== "string" ? { ...info, id } : info;
}

// Same store and fallback contract as readOpenCodeLatestUserMessageFromDatabase.
// The state depends on the session's last message alone, so one indexed row
// replaces a whole-transcript export; its `data` is the export's `info`, so the
// export parser classifies both.
export async function readOpenCodeStateFromDatabase(
  sessionId: string,
  databasePath: string = openCodeDatabasePath(),
): Promise<OpenCodeStructuredState | null> {
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const row = database
      .prepare(
        "SELECT id, data FROM message WHERE session_id = ? ORDER BY time_created DESC, id DESC LIMIT 1",
      )
      .get(sessionId);
    if (!row) return parseOpenCodeState({ messages: [] });
    return parseOpenCodeState({
      messages: [{ info: openCodeMessageInfoFromRow(row, sessionId) }],
    });
  } finally {
    database.close();
  }
}

async function readOpenCodeStructuredStateFromDatabase(
  sessionId: string,
  databasePath: string = openCodeDatabasePath(),
): Promise<OpenCodeStructuredRead> {
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const rows = database
      .prepare("SELECT id, data FROM message WHERE session_id = ? ORDER BY time_created, id")
      .all(sessionId);
    const messages = rows.map((row) => ({ info: openCodeMessageInfoFromRow(row, sessionId) }));
    const value = { id: sessionId, messages };
    const tokenUsage = parseOpenCodeTokenUsage(value);
    return {
      state: parseOpenCodeState(value),
      ...(tokenUsage ? { tokenUsage } : {}),
    };
  } finally {
    database.close();
  }
}

export async function readOpenCodeStructuredState(
  sessionId: string | undefined,
  cwd: string,
  activityAtMs?: number | null,
  force = false,
): Promise<OpenCodeStructuredRead> {
  if (!sessionId) return { state: null };

  const now = Date.now();
  const observedActivityAtMs = activityAtMs ?? null;
  const cached = openCodeStateCache.get(sessionId);
  if (!force && cached && shouldServeCachedOpenCodeState(cached, now, observedActivityAtMs)) {
    return cached.result;
  }
  const inFlight = openCodeStateInFlight.get(sessionId);
  if (inFlight) {
    if (!force) return inFlight;
    await inFlight;
  }

  const pending = (async (): Promise<OpenCodeStructuredRead> => {
    try {
      return await readOpenCodeStructuredStateFromDatabase(sessionId);
    } catch {
      try {
        const exported = await exportOpenCodeSession(sessionId, cwd);
        const tokenUsage = parseOpenCodeTokenUsage(exported);
        return {
          state: parseOpenCodeState(exported),
          ...(tokenUsage ? { tokenUsage } : {}),
        };
      } catch {
        return { state: null };
      }
    }
  })();
  openCodeStateInFlight.set(sessionId, pending);
  const startedAtMs = now;
  const generation = openCodeStateGeneration.get(sessionId) ?? 0;
  try {
    const result = await pending;
    // A pane write since this read started (invalidateOpenCodeState) makes
    // its answer pre-write: return it to this caller, never cache it.
    if ((openCodeStateGeneration.get(sessionId) ?? 0) !== generation) {
      return result;
    }
    openCodeStateCache.set(sessionId, {
      at: Date.now(),
      result,
      activityAtMs: observedActivityAtMs,
      startedAtMs,
    });
    // Expired entries are evicted here rather than on a timer: the map only
    // grows when a session is classified, so this is the one place it can. The
    // bound is the max age, not the TTL — a TTL-bound sweep destroys the very
    // entry the activity gate needs to consult, and one continuously-painting
    // pane's completions would wipe every silent session's entry.
    for (const [id, entry] of openCodeStateCache) {
      if (Date.now() - entry.at >= OPENCODE_STATE_MAX_AGE_MS) {
        openCodeStateCache.delete(id);
      }
    }
    return result;
  } finally {
    if (openCodeStateInFlight.get(sessionId) === pending) {
      openCodeStateInFlight.delete(sessionId);
    }
  }
}

// A message just typed into the session's pane: every cached or in-flight
// state predates it, and a cached "waiting" would let a queued message type
// straight into the turn the write started.
export function invalidateOpenCodeState(sessionId: string): void {
  openCodeStateCache.delete(sessionId);
  openCodeStateInFlight.delete(sessionId);
  openCodeStateGeneration.set(sessionId, (openCodeStateGeneration.get(sessionId) ?? 0) + 1);
}

// Same store and fallback contract as readOpenCodeLatestUserMessageFromDatabase:
// the agent page polls the conversation every few seconds, and a per-poll
// `opencode export` piles up behind the export gate. Only text parts are
// selected; rows are shaped like the export so one parser serves both paths.
export async function readOpenCodeConversationFromDatabase(
  sessionId: string,
  databasePath: string = openCodeDatabasePath(),
): Promise<TranscriptEntry[]> {
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const rows = database
      .prepare(
        `SELECT m.id AS messageId, json_extract(m.data, '$.role') AS role, json_extract(p.data, '$.text') AS text
         FROM message m JOIN part p ON p.message_id = m.id
         WHERE m.session_id = ? AND json_extract(p.data, '$.type') = 'text'
         ORDER BY m.time_created, m.id, p.id`,
      )
      .all(sessionId);
    const messages = new Map<unknown, { info: { role: unknown }; parts: unknown[] }>();
    for (const row of rows) {
      let message = messages.get(row["messageId"]);
      if (!message) {
        message = { info: { role: row["role"] }, parts: [] };
        messages.set(row["messageId"], message);
      }
      message.parts.push({ type: "text", text: row["text"] });
    }
    return parseOpenCodeExport({ messages: [...messages.values()] });
  } finally {
    database.close();
  }
}

export async function readOpenCodeState(
  sessionId: string | undefined,
  cwd: string,
  activityAtMs?: number | null,
): Promise<OpenCodeStructuredState | null> {
  return (await readOpenCodeStructuredState(sessionId, cwd, activityAtMs)).state;
}

export async function readOpenCodeConversation(
  sessionId: string | undefined,
  cwd: string,
): Promise<TranscriptEntry[] | null> {
  if (!sessionId) return null;
  try {
    return await readOpenCodeConversationFromDatabase(sessionId);
  } catch {
    try {
      return parseOpenCodeExport(await exportOpenCodeSession(sessionId, cwd));
    } catch {
      return null;
    }
  }
}
