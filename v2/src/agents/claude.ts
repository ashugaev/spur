import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  access,
  readdir,
  stat,
  mkdir,
  readFile,
  realpath,
  writeFile,
  mkdtemp,
  rename,
  rm,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, join, sep } from "node:path";
import { shellEscape } from "./shell-escape.js";
import { SNAPSHOT_HOOK_TOOL_NAME, SNAPSHOT_HOOK_TURN_FILE } from "../snapshots.js";
import { resolveWorktreePathCandidates } from "./worktree-path.js";
import type { AgentLaunchPlan, AgentResumePlan, ClaudeLaunchRegistration } from "./types.js";
import { detectClaudeUsageLimitMenu } from "../rate-limit-detect.js";
import type { AgentModel } from "./models.js";
import type { ProviderReasoningEffort } from "../types.js";
import { withTimeout } from "../promise-timeout.js";
import { CLAUDE_OAUTH_OVERRIDE_ENV, type NativeClaudeConfig } from "../native-claude-config.js";
import { agentExecutableCommand, executablePathCandidates } from "./executable.js";

export function claudeCommand(): string {
  return agentExecutableCommand("claude");
}

// Spur's default model for the Claude agent, applied when a spawn resolves to
// claude without an explicit or configured model.
export const DEFAULT_CLAUDE_MODEL = "sonnet";

// Claude's selectable models. This catalog and its default live with the agent,
// not in the generic models registry. listClaudeModels flags DEFAULT_CLAUDE_MODEL
// at call time so the picker badge tracks the spawn default from one source.
const CLAUDE_MODELS: AgentModel[] = [
  { id: "opus", label: "Opus" },
  { id: "sonnet", label: "Sonnet" },
  { id: "haiku", label: "Haiku" },
  { id: "fable", label: "Fable" },
];

export function listClaudeModels(): AgentModel[] {
  return CLAUDE_MODELS.map((model) =>
    model.id === DEFAULT_CLAUDE_MODEL ? { ...model, isDefault: true } : model,
  );
}

export interface ClaudeModelCapability {
  value: string;
  resolvedModel?: string;
  displayName: string;
  supportsEffort: boolean;
  supportedEffortLevels: string[];
}

const CLAUDE_CAPABILITY_TTL_MS = 5 * 60 * 1000;
const CLAUDE_CAPABILITY_TIMEOUT_MS = 20_000;
const CLAUDE_CAPABILITY_LOOKUP_TIMEOUT_MS = 100;

interface ClaudeCapabilityCacheEntry {
  models: ClaudeModelCapability[];
  expiresAt: number;
}

interface ClaudeExecutable {
  path: string;
  identity: string;
  workspaceSensitive: boolean;
}

interface ClaudeCapabilitySnapshot {
  executable: ClaudeExecutable;
  cached?: ClaudeCapabilityCacheEntry;
  refresh?: Promise<ClaudeCapabilityCacheEntry>;
}

interface ClaudeCapabilityCache {
  current?: ClaudeCapabilitySnapshot;
  verification?: Promise<ClaudeCapabilitySnapshot>;
}

const capabilityCaches = new Map<string, ClaudeCapabilityCache>();

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseClaudeModelCapabilities(value: unknown): ClaudeModelCapability[] {
  if (!Array.isArray(value)) throw new Error("Claude model capabilities unavailable");
  const models = value.map((row: unknown) => {
    if (
      !isObject(row) ||
      typeof row["value"] !== "string" ||
      !row["value"] ||
      typeof row["displayName"] !== "string" ||
      (row["supportsEffort"] !== undefined && typeof row["supportsEffort"] !== "boolean") ||
      (row["resolvedModel"] !== undefined && typeof row["resolvedModel"] !== "string") ||
      (row["supportsEffort"] &&
        (!Array.isArray(row["supportedEffortLevels"]) ||
          !row["supportedEffortLevels"].every((level: unknown) => typeof level === "string")))
    )
      throw new Error("Malformed Claude model capabilities");
    return {
      value: row["value"],
      displayName: row["displayName"],
      supportsEffort: row["supportsEffort"] === true,
      ...(typeof row["resolvedModel"] === "string" ? { resolvedModel: row["resolvedModel"] } : {}),
      supportedEffortLevels: row["supportsEffort"]
        ? (row["supportedEffortLevels"] as string[])
        : [],
    };
  });
  if (!value.some((row: unknown) => isObject(row) && typeof row["supportsEffort"] === "boolean"))
    throw new Error("Claude model capabilities unavailable");
  return models;
}

async function probeClaudeModelCapabilities(
  executable: ClaudeExecutable,
  command: string,
  path: string,
  verifiedCwd?: string,
): Promise<{ models: ClaudeModelCapability[]; unchanged: boolean }> {
  const cwd = verifiedCwd ?? (await createClaudeProbeCwd());
  try {
    const models = await new Promise<ClaudeModelCapability[]>((resolve, reject) => {
      const child = spawn(
        executable.path,
        [
          "-p",
          "--input-format",
          "stream-json",
          "--output-format",
          "stream-json",
          "--verbose",
          "--no-session-persistence",
          "--setting-sources",
          "",
          "--settings",
          '{"disableAllHooks":true}',
          "--strict-mcp-config",
          "--mcp-config",
          '{"mcpServers":{}}',
          "--tools",
          "",
        ],
        {
          cwd,
          stdio: ["pipe", "pipe", "pipe"],
          env: {
            ...process.env,
            PATH: path,
            DISABLE_AUTO_UPDATE: "1",
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          },
        },
      );
      let buffer = "";
      let outputBytes = 0;
      let settled = false;
      let result: ClaudeModelCapability[] | undefined;
      let failure: Error | undefined;
      const finish = (error?: Error, models?: ClaudeModelCapability[]) => {
        if (settled) return;
        settled = true;
        failure = error;
        result = models;
        clearTimeout(deadline);
        child.stdin.destroy();
        child.kill("SIGKILL");
        child.stdout.destroy();
        child.stderr.destroy();
      };
      const deadline = setTimeout(
        () => finish(new Error("Claude model capabilities timed out")),
        CLAUDE_CAPABILITY_TIMEOUT_MS,
      );
      child.on("error", (error) => finish(error));
      child.on("close", () => {
        clearTimeout(deadline);
        if (result) resolve(result);
        else reject(failure ?? new Error("Claude model capabilities unavailable"));
      });
      child.stdin.on("error", (error) => finish(error));
      child.stderr.on("data", (chunk: Buffer) => {
        outputBytes += chunk.length;
        if (outputBytes > 1024 * 1024)
          finish(new Error("Claude model capability output exceeded limit"));
      });
      child.stdout.on("data", (chunk: Buffer) => {
        if (settled) return;
        outputBytes += chunk.length;
        if (outputBytes > 1024 * 1024) {
          finish(new Error("Claude model capability output exceeded limit"));
          return;
        }
        buffer += chunk.toString("utf8");
        let newline: number;
        while ((newline = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (!line.trim()) continue;
          let envelope: unknown;
          try {
            envelope = JSON.parse(line);
          } catch {
            finish(new Error("Malformed Claude initialize response"));
            return;
          }
          if (!isObject(envelope) || envelope["type"] !== "control_response") continue;
          const response = envelope["response"];
          if (!isObject(response) || response["request_id"] !== "spur-model-caps") continue;
          const payload = response["response"];
          try {
            if (response["subtype"] !== "success" || !isObject(payload))
              throw new Error("Claude initialize failed");
            finish(undefined, parseClaudeModelCapabilities(payload["models"]));
          } catch (error) {
            finish(error instanceof Error ? error : new Error(String(error)));
          }
          return;
        }
      });
      child.stdin.write(
        JSON.stringify({
          type: "control_request",
          request_id: "spur-model-caps",
          request: { subtype: "initialize", hooks: {} },
        }) + "\n",
      );
    });
    const current = await identifyClaudeExecutable(command, path, () => cwd);
    return { models, unchanged: current?.identity === executable.identity };
  } finally {
    await removeClaudeProbeCwd(cwd);
  }
}

async function readClaudeCapabilityCache(
  path: string,
  identity: string,
): Promise<ClaudeCapabilityCacheEntry | undefined> {
  try {
    const value: unknown = JSON.parse(await readFile(path, "utf-8"));
    if (!isObject(value) || value["identity"] !== identity) return undefined;
    const expiresAt = value["expiresAt"];
    if (typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) || expiresAt <= 0)
      return undefined;
    return { expiresAt, models: parseClaudeModelCapabilities(value["models"]) };
  } catch {
    return undefined;
  }
}

async function writeClaudeCapabilityCache(
  dir: string,
  path: string,
  entry: ClaudeCapabilityCacheEntry & { identity: string },
): Promise<void> {
  const temporary = `${path}.tmp.${randomUUID()}`;
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(temporary, JSON.stringify(entry), { mode: 0o600 });
    await rename(temporary, path);
  } catch {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

async function identifyClaudeExecutable(
  command: string,
  path: string,
  cwd: () => string | Promise<string>,
): Promise<ClaudeExecutable | undefined> {
  const candidates = isAbsolute(command)
    ? [command]
    : basename(command) === command
      ? executablePathCandidates(command, path)
      : [];
  let workspaceSensitive = false;
  for (const item of candidates) {
    const relative = !item || !isAbsolute(item);
    const candidate = relative ? `${await cwd()}${sep}${item ?? command}` : item;
    workspaceSensitive ||= relative;
    try {
      const target = await realpath(candidate);
      const [file] = await Promise.all([
        stat(target, { bigint: true }),
        access(candidate, constants.X_OK),
      ]);
      if (!file.isFile()) continue;
      if (relative) return undefined;
      return {
        path: candidate,
        workspaceSensitive,
        identity: JSON.stringify([
          candidate,
          target,
          ...[file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].map(String),
        ]),
      };
    } catch (error) {
      if (
        !isObject(error) ||
        (error["code"] !== "ENOENT" && error["code"] !== "ENOTDIR" && error["code"] !== "EACCES")
      )
        return undefined;
    }
  }
  return undefined;
}

async function verifyClaudeCapabilityCache(
  cache: ClaudeCapabilityCache,
  command: string,
  executablePath: string,
  dir: string | undefined,
): Promise<ClaudeCapabilitySnapshot> {
  let lookupCwd: string | undefined;
  try {
    // Relative PATH entries can be checked in a clean directory. Only an
    // absolute winner is eligible for a probe or a cached result.
    const executable = await identifyClaudeExecutable(
      command,
      executablePath,
      async () => (lookupCwd ??= await createClaudeProbeCwd()),
    );
    if (cache.current?.executable.identity !== executable?.identity) delete cache.current;
    if (!executable) throw new Error("Claude executable unavailable for model discovery");

    const path =
      dir && join(dir, `${createHash("sha256").update(executable.identity).digest("hex")}.json`);
    const snapshot = cache.current ?? { executable };
    if (!cache.current) {
      const cached = path ? await readClaudeCapabilityCache(path, executable.identity) : undefined;
      if (cached) snapshot.cached = cached;
      cache.current = snapshot;
    }

    if ((!snapshot.cached || snapshot.cached.expiresAt <= Date.now()) && !snapshot.refresh) {
      const verifiedCwd = lookupCwd;
      lookupCwd = undefined;
      snapshot.refresh = probeClaudeModelCapabilities(
        executable,
        command,
        executablePath,
        verifiedCwd,
      )
        .then(async ({ models, unchanged }) => {
          if (cache.current !== snapshot || !unchanged) {
            if (cache.current === snapshot) delete cache.current;
            throw new Error("Claude executable changed during model discovery");
          }
          const entry = { models, expiresAt: Date.now() + CLAUDE_CAPABILITY_TTL_MS };
          snapshot.cached = entry;
          if (dir && path) {
            await writeClaudeCapabilityCache(dir, path, {
              ...entry,
              identity: executable.identity,
            });
          }
          return entry;
        })
        .finally(() => delete snapshot.refresh);
      void snapshot.refresh.catch(() => {});
    }
    return snapshot;
  } finally {
    if (lookupCwd) await removeClaudeProbeCwd(lookupCwd);
  }
}

function createClaudeProbeCwd(): Promise<string> {
  return mkdtemp(join(tmpdir(), "spur-claude-models-"));
}

function removeClaudeProbeCwd(cwd: string): Promise<void> {
  return rm(cwd, { recursive: true, force: true }).catch(() => {});
}

export async function discoverClaudeModelCapabilities(options?: {
  dataDir?: string;
  waitForProbe?: boolean;
  workspacePath?: string;
}): Promise<(ClaudeCapabilityCacheEntry & { fresh: boolean }) | undefined> {
  const command = claudeCommand();
  const executablePath = process.env["PATH"] ?? "/usr/bin:/bin";
  const key = JSON.stringify([options?.dataDir, command, executablePath]);
  const dir = options?.dataDir ? join(options.dataDir, "claude-model-capabilities") : undefined;
  let cache = capabilityCaches.get(key);
  if (!cache) {
    cache = {};
    capabilityCaches.set(key, cache);
  }
  const state = cache;
  if (!state.verification) {
    state.verification = verifyClaudeCapabilityCache(state, command, executablePath, dir).finally(
      () => delete state.verification,
    );
    void state.verification.catch(() => {});
  }
  if (options?.waitForProbe === false) {
    if (!dir && !state.current?.cached) return undefined;
    // Verification hydrates disk cache and starts refresh without waiting for the child.
    const workspacePath = options.workspacePath;
    return withTimeout(
      state.verification.then(async (snapshot) => {
        if (!snapshot.cached) return undefined;
        if (snapshot.executable.workspaceSensitive) {
          if (!workspacePath || !isAbsolute(workspacePath)) return undefined;
          const workspaceExecutable = await identifyClaudeExecutable(
            command,
            executablePath,
            () => workspacePath,
          );
          if (workspaceExecutable?.identity !== snapshot.executable.identity) return undefined;
        }
        const cached = snapshot.cached;
        if (snapshot !== state.current) return undefined;
        return { ...cached, fresh: cached.expiresAt > Date.now() };
      }),
      CLAUDE_CAPABILITY_LOOKUP_TIMEOUT_MS,
      "Claude capability cache lookup timed out",
    ).catch(() => undefined);
  }
  const { cached, refresh } = await state.verification;
  if (cached) return { ...cached, fresh: cached.expiresAt > Date.now() };
  return refresh ? { ...(await refresh), fresh: true } : undefined;
}

const RESTRICT_WRITES_DENY_COMMAND =
  "echo 'restrictWrites: file edits are disabled for this session' >&2; exit 2";

export async function ensureClaudeSettings(
  sessionToolDir: string,
  options: { restrictWrites: boolean },
): Promise<string> {
  const settingsDir = join(sessionToolDir, "claude");
  const settingsPath = join(settingsDir, "settings.json");
  const snapshotHook = {
    hooks: [
      { type: "command", command: shellEscape(join(sessionToolDir, SNAPSHOT_HOOK_TOOL_NAME)) },
    ],
  };
  await mkdir(settingsDir, { recursive: true });
  await writeFile(
    settingsPath,
    JSON.stringify(
      {
        hooks: {
          ...(options.restrictWrites
            ? {
                PreToolUse: [
                  {
                    matcher: "Write|Edit|MultiEdit|NotebookEdit",
                    hooks: [{ type: "command", command: RESTRICT_WRITES_DENY_COMMAND }],
                  },
                ],
              }
            : {}),
          UserPromptSubmit: [snapshotHook],
          PostToolUse: [snapshotHook],
          Stop: [snapshotHook],
        },
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
  // A new Claude process starts a work turn, whatever turn the previous process died in.
  await writeFile(
    join(sessionToolDir, SNAPSHOT_HOOK_TURN_FILE),
    JSON.stringify({ reminder: false, worked: false }),
    "utf8",
  );
  return settingsPath;
}

function toClaudeProjectPath(worktreePath: string): string {
  return worktreePath.replaceAll("\\", "/").replaceAll(":", "").replace(/[/.]/g, "-");
}

async function findLatestSessionFileForProjectDir(projectDir: string): Promise<string | null> {
  let entries: string[];
  try {
    entries = await readdir(projectDir);
  } catch {
    return null;
  }

  const files = await Promise.all(
    entries
      .filter((entry) => entry.endsWith(".jsonl") && !entry.startsWith("agent-"))
      .map(async (entry) => {
        const filePath = join(projectDir, entry);
        try {
          const fileStat = await stat(filePath);
          return { path: filePath, mtimeMs: fileStat.mtimeMs };
        } catch {
          return { path: filePath, mtimeMs: 0 };
        }
      }),
  );
  files.sort((left, right) => right.mtimeMs - left.mtimeMs);
  return files[0]?.path ?? null;
}

export async function findLatestSessionFile(
  worktreePath: string,
  configDir = join(homedir(), ".claude"),
): Promise<string | null> {
  for (const candidate of await resolveWorktreePathCandidates(worktreePath)) {
    const sessionFile = await findLatestSessionFileForProjectDir(
      join(configDir, "projects", toClaudeProjectPath(candidate)),
    );
    if (sessionFile) {
      return sessionFile;
    }
  }
  return null;
}

/**
 * Path claude writes for a pinned native session id (from
 * `claude --session-id <uuid>`) launched in `worktreePath`. The file appears
 * only once claude persists the session, so this is the expected path, not a
 * claim that it exists.
 */
export function sessionFilePathForId(
  worktreePath: string,
  sessionId: string,
  configDir = join(homedir(), ".claude"),
): string {
  return join(configDir, "projects", toClaudeProjectPath(worktreePath), `${sessionId}.jsonl`);
}

/**
 * Resolve the transcript file for a pinned native session id (from
 * `claude --session-id <uuid>`). Returns the `<uuid>.jsonl` path under the
 * first matching project dir, or null when it does not exist yet. This is how
 * two sessions sharing one worktree stay bound to their own transcript instead
 * of guessing by newest mtime.
 */
export async function sessionFileForId(
  worktreePath: string,
  sessionId: string,
  configDir?: string,
): Promise<string | null> {
  for (const candidate of await resolveWorktreePathCandidates(worktreePath)) {
    const filePath = sessionFilePathForId(candidate, sessionId, configDir);
    try {
      await stat(filePath);
      return filePath;
    } catch {
      continue;
    }
  }
  return null;
}

async function findLatestSessionId(
  worktreePath: string,
  configDir?: string,
): Promise<string | null> {
  const sessionFile = await findLatestSessionFile(worktreePath, configDir);
  return sessionFile ? basename(sessionFile, ".jsonl") : null;
}

export async function findClaudeSessionId(
  worktreePath: string,
  configDir?: string,
): Promise<string | null> {
  return findLatestSessionId(worktreePath, configDir);
}

interface ClaudePlanOptions {
  settingsPath?: string;
  planMode?: boolean;
  mcpConfigPath?: string;
  restrictWrites?: boolean;
  model?: string;
  claudeConfigDir?: string;
  nativeClaude?: NativeClaudeConfig;
  sessionId?: string;
  reasoningEffort?: ProviderReasoningEffort;
}

const NATIVE_CLAUDE_ENV_START = "command env -u CLAUDE_CONFIG_DIR ";
const NATIVE_CLAUDE_ENV_PREFIX = `${NATIVE_CLAUDE_ENV_START}${CLAUDE_OAUTH_OVERRIDE_ENV.map((key) => `-u ${key}`).join(" ")} `;

/** Strip only Spur's native Claude wrapper before parsing the stored agent binary. */
export function stripNativeClaudeEnvPrefix(command: string): string {
  return command.startsWith(NATIVE_CLAUDE_ENV_PREFIX)
    ? command.slice(NATIVE_CLAUDE_ENV_PREFIX.length)
    : command;
}

function readNativeClaudeQuotedWord(command: string): { value: string; rest: string } | undefined {
  // shellEscape writes a single-quoted word and rejoins each literal quote
  // with an escaped quote between two quoted chunks.
  const [word, escaped] = /^'((?:[^']|'\\'')*)' /.exec(command) ?? [];
  if (word === undefined || escaped === undefined) return undefined;
  return { value: escaped.replaceAll("'\\''", "'"), rest: command.slice(word.length) };
}

/** Recover only the config pinned by Spur's generated native Claude command. */
export function nativeClaudeConfigFromLaunchCommand(
  command: string,
): NativeClaudeConfig | "malformed" | undefined {
  if (!command.startsWith(NATIVE_CLAUDE_ENV_START)) return undefined;
  const prefix = `${NATIVE_CLAUDE_ENV_PREFIX}HOME=`;
  if (!command.startsWith(prefix)) return "malformed";

  const home = readNativeClaudeQuotedWord(command.slice(prefix.length));
  if (!home || !isAbsolute(home.value) || home.value.includes("\0")) return "malformed";

  const configPrefix = "CLAUDE_CONFIG_DIR=";
  const hasConfig = home.rest.startsWith(configPrefix);
  const config = hasConfig
    ? readNativeClaudeQuotedWord(home.rest.slice(configPrefix.length))
    : undefined;
  if (hasConfig && (!config || !isAbsolute(config.value) || config.value.includes("\0"))) {
    return "malformed";
  }

  const binary = readNativeClaudeQuotedWord(config?.rest ?? home.rest);
  if (!binary?.value || !/^(?:--dangerously-skip-permissions(?: |$)|--resume )/.test(binary.rest)) {
    return "malformed";
  }
  return { homeDir: home.value, ...(config ? { configDir: config.value } : {}) };
}

function withClaudeConfigDir(command: string, options?: ClaudePlanOptions): string {
  if (options?.claudeConfigDir) {
    return `CLAUDE_CONFIG_DIR=${shellEscape(options.claudeConfigDir)} ${command}`;
  }
  if (options?.nativeClaude) {
    const { homeDir, configDir } = options.nativeClaude;
    const config = configDir ? `CLAUDE_CONFIG_DIR=${shellEscape(configDir)} ` : "";
    return `${NATIVE_CLAUDE_ENV_PREFIX}HOME=${shellEscape(homeDir)} ${config}${command}`;
  }
  return command;
}

function nativeClaudeConfigDir(options?: ClaudePlanOptions): string | undefined {
  const native = options?.claudeConfigDir ? undefined : options?.nativeClaude;
  return native?.configDir ?? (native ? join(native.homeDir, ".claude") : undefined);
}

// The sessions dir the launched claude writes its registration into: the
// CLAUDE_CONFIG_DIR on the launch command, else the daemon's own (copied into
// the pane env), else ~/.claude. Empty values count as unset.
function claudeRegistrationFor(
  sessionId: string,
  options?: ClaudePlanOptions,
): ClaudeLaunchRegistration {
  const configDir =
    options?.claudeConfigDir ||
    nativeClaudeConfigDir(options) ||
    process.env["CLAUDE_CONFIG_DIR"] ||
    join(homedir(), ".claude");
  return { sessionsDir: join(configDir, "sessions"), sessionId };
}

const CLAUDE_STARTUP_DIALOG_FOOTER = "Enter to confirm · Esc to";

const CLAUDE_STARTUP_DIALOG_NAMES: ReadonlyArray<readonly [string, string]> = [
  ["Bypass Permissions mode", "bypass permissions warning"],
  ["Quick safety check", "workspace trust dialog"],
  ["Do you want to use this API key", "custom API key prompt"],
  ["Resume this conversation?", "resume usage prompt"],
  ["Resume from summary", "resume summary prompt"],
];

/**
 * Name of the Claude dialog blocking the composer in a pane capture, or null.
 * A dialog is live only when its footer sits in the last 3 non-empty lines, so
 * a dismissed dialog left in scrollback above a ready REPL does not count.
 */
export function claudeStartupDialog(capture: string): string | null {
  if (detectClaudeUsageLimitMenu(capture)) {
    return "usage limit menu";
  }
  const lines = capture
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (!lines.slice(-3).some((line) => line.startsWith(CLAUDE_STARTUP_DIALOG_FOOTER))) {
    return null;
  }
  const bottom = lines.slice(-20).join("\n");
  for (const [needle, name] of CLAUDE_STARTUP_DIALOG_NAMES) {
    if (bottom.includes(needle)) {
      return name;
    }
  }
  return "startup dialog";
}

const CLAUDE_RESTRICT_WRITES_TOOLS = ["Edit", "Write", "MultiEdit", "NotebookEdit"] as const;

function claudeRestrictWritesArgs(restrictWrites?: boolean): string {
  if (!restrictWrites) {
    return "";
  }
  return CLAUDE_RESTRICT_WRITES_TOOLS.map((tool) => ` --disallowed-tools ${tool}`).join("");
}

function claudeMcpConfigArg(options?: ClaudePlanOptions): string {
  return options?.mcpConfigPath
    ? ` --mcp-config ${shellEscape(options.mcpConfigPath)} --strict-mcp-config`
    : "";
}

export function buildClaudePlan(prompt: string, options?: ClaudePlanOptions): AgentLaunchPlan {
  const settingsArg = options?.settingsPath
    ? ` --settings ${shellEscape(options.settingsPath)}`
    : "";
  const planModeArg = options?.planMode ? " --permission-mode plan" : "";
  const mcpConfigArg = claudeMcpConfigArg(options);
  const restrictWritesArg = claudeRestrictWritesArgs(options?.restrictWrites);
  const modelArg = options?.model ? ` --model ${shellEscape(options.model)}` : "";
  const sessionIdArg = options?.sessionId ? ` --session-id ${shellEscape(options.sessionId)}` : "";
  const reasoningEffortArg = options?.reasoningEffort ? ` --effort ${options.reasoningEffort}` : "";
  const binary = claudeCommand();
  const executable =
    options?.nativeClaude && !options.claudeConfigDir ? shellEscape(binary) : binary;
  return {
    launchCommand: withClaudeConfigDir(
      `${executable} --dangerously-skip-permissions${planModeArg}${restrictWritesArg}${settingsArg}${mcpConfigArg}${modelArg}${sessionIdArg}${reasoningEffortArg}`,
      options,
    ),
    initialMessage: prompt,
    readyMarkers: ["Claude Code", "❯"],
    ...(options?.sessionId
      ? { claudeRegistration: claudeRegistrationFor(options.sessionId, options) }
      : {}),
  };
}

export function buildClaudeResumePlan(
  sessionId: string,
  binary = claudeCommand(),
  options?: ClaudePlanOptions,
): AgentResumePlan {
  const settingsArg = options?.settingsPath
    ? ` --settings ${shellEscape(options.settingsPath)}`
    : "";
  const planModeArg = options?.planMode ? " --permission-mode plan" : "";
  const mcpConfigArg = claudeMcpConfigArg(options);
  const restrictWritesArg = claudeRestrictWritesArgs(options?.restrictWrites);
  const reasoningEffortArg = options?.reasoningEffort ? ` --effort ${options.reasoningEffort}` : "";
  return {
    launchCommand: withClaudeConfigDir(
      `${shellEscape(binary)} --resume ${shellEscape(sessionId)} --dangerously-skip-permissions${planModeArg}${restrictWritesArg}${settingsArg}${mcpConfigArg}${reasoningEffortArg}`,
      options,
    ),
    readyMarkers: ["❯"],
    claudeRegistration: claudeRegistrationFor(sessionId, options),
  };
}

export async function buildClaudeRestorePlan(
  worktreePath: string,
  prompt: string,
  options?: ClaudePlanOptions,
): Promise<AgentLaunchPlan | null> {
  // Prefer resuming the pinned native session id when its transcript exists,
  // so a restored session rebinds to its own transcript. Fall back to the
  // newest-mtime scan for legacy sessions with no pinned id.
  const configDir = nativeClaudeConfigDir(options);
  const sessionId = options?.sessionId
    ? (await sessionFileForId(worktreePath, options.sessionId, configDir))
      ? options.sessionId
      : null
    : await findLatestSessionId(worktreePath, configDir);
  if (!sessionId) {
    return null;
  }

  return {
    ...buildClaudeResumePlan(sessionId, claudeCommand(), options),
    initialMessage: prompt,
  };
}
