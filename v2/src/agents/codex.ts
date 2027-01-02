import { isUtf8 } from "node:buffer";
import { createHash, type Hash } from "node:crypto";
import {
  accessSync,
  constants,
  createReadStream,
  existsSync,
  fstatSync,
  lstatSync,
  opendirSync,
  readSync,
  realpathSync,
  type Stats,
} from "node:fs";
import {
  access,
  cp,
  lstat,
  mkdir,
  open,
  opendir,
  readFile,
  realpath,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { createInterface } from "node:readline";
import { crc32 } from "node:zlib";
import { shellEscape } from "./shell-escape.js";
import { resolveWorktreePathCandidates } from "./worktree-path.js";
import type { AgentLaunchPlan, AgentResumePlan } from "./types.js";
import {
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS,
  type ProviderReasoningEffort,
  type TranscriptEntry,
  type SidecarMcpBinding,
} from "../types.js";
import {
  CODEX_ORIGINAL_PIXELS,
  CODEX_PREPARED_IMAGE_BYTES,
  CODEX_PREPARED_PIXELS,
  codexOriginalResize,
  matchesCodexOriginalResize,
  type CodexImageSize,
} from "./codex-startup-resize.js";
import { codexStartupJpegSize, matchesCodexStartupCodec } from "./codex-startup-jpeg.js";
import { CODEX_PREPARED_WEBP_BYTES, codexStartupWebpSize } from "./codex-startup-webp.js";
import { MAX_RETAINED_CONVERSATION_ENTRIES } from "../claude-jsonl-state.js";
import { createConcurrencyGate } from "../concurrency-gate.js";
import { SCAN_CHUNK_BYTES, scanJsonlLines } from "../jsonl-scan.js";
import { hashHistoryTail, PREFIX_VERIFY_BYTES } from "../agent-history-delta.js";
import { detectCodexRateLimit, type RateLimitDetection } from "../rate-limit-detect.js";
import { agentExecutableCommand } from "./executable.js";
import type { ProviderTokenUsageSample } from "../token-usage.js";

const CODEX_SESSIONS_DIR = join(homedir(), ".codex", "sessions");
const MAX_SESSION_SCAN_DEPTH = 4;
const SESSION_INDEX_TTL_MS = 30_000;
const CODEX_HOOKS_FILE = "hooks.json";
const CODEX_HOOK_COMMAND = "$SPUR_AGENT_STATE_COMMAND";
export const CODEX_HOME_DIR = "codex-home";
// Everything `codex resume <thread>` needs; the rest of codex-home is regenerated on reopen.
export const CODEX_RESUME_KEEP = [`${CODEX_HOME_DIR}/sessions`] as const;
const CODEX_RESTRICT_WRITES_MATCHER = "apply_patch";
const CODEX_RESTRICT_WRITES_DENY_COMMAND =
  "echo 'restrictWrites: file edits are disabled for this session' >&2; exit 2";

interface IndexedSessionFile {
  path: string;
  mtimeMs: number;
  threadId: string | null;
}

interface SessionIndexCache {
  expiresAt: number;
  byCwd: Map<string, IndexedSessionFile>;
}

let sessionIndexCache: SessionIndexCache | null = null;

export function codexCommand(): string {
  return agentExecutableCommand("codex");
}

interface CodexSessionLine {
  cwd?: string;
  payload?: {
    cwd?: string;
    id?: string;
    phase?: string;
    role?: string;
    source?: unknown;
    thread_source?: string;
    type?: string;
  };
  source?: unknown;
  threadId?: string;
  type?: string;
}

interface HookCommandDefinition {
  type: "command";
  command: string;
}

interface HookMatcherGroup {
  matcher?: string;
  hooks: HookCommandDefinition[];
}

interface CodexHooksDocument {
  hooks: {
    SessionStart: HookMatcherGroup[];
    UserPromptSubmit: HookMatcherGroup[];
    PreToolUse: HookMatcherGroup[];
    PostToolUse: HookMatcherGroup[];
    Stop: HookMatcherGroup[];
  };
}

function sessionMetaCwd(line: CodexSessionLine): string | null {
  if (line.type !== "session_meta") {
    return null;
  }
  if (typeof line.cwd === "string" && line.cwd) {
    return line.cwd;
  }
  if (typeof line.payload?.cwd === "string" && line.payload.cwd) {
    return line.payload.cwd;
  }
  return null;
}

function isExplicitSubagentSessionMeta(line: unknown): boolean {
  if (!isRecord(line) || line["type"] !== "session_meta") {
    return false;
  }
  const payload = isRecord(line["payload"]) ? line["payload"] : undefined;
  const source = payload?.["source"] ?? line["source"];
  return (
    payload?.["thread_source"] === "subagent" || (isRecord(source) && isRecord(source["subagent"]))
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asHookMatcherGroup(value: unknown): HookMatcherGroup | null {
  if (!isRecord(value)) {
    return null;
  }
  const hooksValue = value["hooks"];
  if (!Array.isArray(hooksValue)) {
    return null;
  }
  const hooks = hooksValue.filter((entry): entry is HookCommandDefinition => {
    if (!isRecord(entry)) {
      return false;
    }
    return entry["type"] === "command" && typeof entry["command"] === "string";
  });
  if (hooks.length !== hooksValue.length) {
    return null;
  }
  const matcher = typeof value["matcher"] === "string" ? value["matcher"] : undefined;
  return {
    ...(matcher ? { matcher } : {}),
    hooks,
  };
}

function parseHookGroups(value: unknown): HookMatcherGroup[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .map((entry) => asHookMatcherGroup(entry))
    .filter((entry): entry is HookMatcherGroup => Boolean(entry));
}

function cloneHookGroups(groups: HookMatcherGroup[]): HookMatcherGroup[] {
  return groups.map((group) => ({
    ...(group.matcher ? { matcher: group.matcher } : {}),
    hooks: [...group.hooks],
  }));
}

function ensureHookMatcherGroup(
  groups: HookMatcherGroup[],
  hasGroup: (group: HookMatcherGroup) => boolean,
  insert: HookMatcherGroup,
  position: "start" | "end" = "end",
): HookMatcherGroup[] {
  const updated = cloneHookGroups(groups);
  if (updated.some(hasGroup)) {
    return updated;
  }
  if (position === "start") {
    updated.unshift(insert);
  } else {
    updated.push(insert);
  }
  return updated;
}

function ensureHookEventGroup(groups: HookMatcherGroup[]): HookMatcherGroup[] {
  return ensureHookMatcherGroup(
    groups,
    (group) => group.hooks.some((hook) => hook.command === CODEX_HOOK_COMMAND),
    { hooks: [{ type: "command", command: CODEX_HOOK_COMMAND }] },
  );
}

function ensureRestrictWritesPreToolUse(groups: HookMatcherGroup[]): HookMatcherGroup[] {
  return ensureHookMatcherGroup(
    groups,
    (group) =>
      group.matcher === CODEX_RESTRICT_WRITES_MATCHER &&
      group.hooks.some((hook) => hook.command === CODEX_RESTRICT_WRITES_DENY_COMMAND),
    {
      matcher: CODEX_RESTRICT_WRITES_MATCHER,
      hooks: [{ type: "command", command: CODEX_RESTRICT_WRITES_DENY_COMMAND }],
    },
    "start",
  );
}

function parseCodexHooksDocument(content: string): CodexHooksDocument {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return {
      hooks: {
        SessionStart: ensureHookEventGroup([]),
        UserPromptSubmit: ensureHookEventGroup([]),
        PreToolUse: ensureHookEventGroup([]),
        PostToolUse: ensureHookEventGroup([]),
        Stop: ensureHookEventGroup([]),
      },
    };
  }
  const root = isRecord(parsed) ? parsed : {};
  const hooksRecord = isRecord(root["hooks"]) ? root["hooks"] : {};
  return {
    hooks: {
      SessionStart: ensureHookEventGroup(parseHookGroups(hooksRecord["SessionStart"])),
      UserPromptSubmit: ensureHookEventGroup(parseHookGroups(hooksRecord["UserPromptSubmit"])),
      PreToolUse: ensureHookEventGroup(parseHookGroups(hooksRecord["PreToolUse"])),
      PostToolUse: ensureHookEventGroup(parseHookGroups(hooksRecord["PostToolUse"])),
      Stop: ensureHookEventGroup(parseHookGroups(hooksRecord["Stop"])),
    },
  };
}

function sessionResumeId(line: CodexSessionLine): string | null {
  if (typeof line.threadId === "string" && line.threadId) {
    return line.threadId;
  }
  if (line.type === "session_meta" && typeof line.payload?.id === "string" && line.payload.id) {
    return line.payload.id;
  }
  return null;
}

interface CodexStartupDiscovery {
  directories: Map<string, { observed: Stats; entries: Set<string> }>;
  remainingEntries: number;
  expired: () => boolean;
  rejectSymlinks?: true;
}

export async function collectJsonlFiles(
  dir: string,
  depth = 0,
  requireComplete = false,
  startup?: CodexStartupDiscovery,
): Promise<string[]> {
  if (depth > MAX_SESSION_SCAN_DEPTH) {
    if (requireComplete) throw new Error("Incomplete rollout directory scan");
    return [];
  }

  let entries: string[];
  try {
    if (startup) {
      const observed = await lstat(dir);
      if (!observed.isDirectory()) throw new Error("Changed rollout directory");
      entries = [];
      for await (const entry of await opendir(dir)) {
        if (--startup.remainingEntries < 0 || startup.expired())
          throw new Error("Startup rollout inventory bound exceeded");
        entries.push(entry.name);
      }
      startup.directories.set(dir, { observed, entries: new Set(entries) });
    } else {
      entries = await readdir(dir);
    }
  } catch (error) {
    if (requireComplete) throw error;
    return [];
  }

  const files: string[] = [];
  for (const entry of entries) {
    if (startup?.expired()) throw new Error("Startup rollout inventory timed out");
    const filePath = join(dir, entry);
    if (entry.endsWith(".jsonl")) {
      files.push(filePath);
      continue;
    }
    try {
      const stat = await lstat(filePath);
      if (startup?.rejectSymlinks && stat.isSymbolicLink())
        throw new Error("Symbolic link in private rollout inventory");
      if (stat.isDirectory()) {
        files.push(...(await collectJsonlFiles(filePath, depth + 1, requireComplete, startup)));
      }
    } catch (error) {
      if (requireComplete) throw error;
      // Ignore inaccessible entries.
    }
  }
  return files;
}

function strictSessionMeta(line: unknown): { cwd: string; threadId: string } | null | undefined {
  if (!isRecord(line)) return null;
  if (line["type"] !== "session_meta") return undefined;
  const payload = line["payload"];
  if (payload !== undefined && !isRecord(payload)) return null;
  const ids = [line["threadId"], isRecord(payload) ? payload["id"] : undefined].filter(
    (value) => value !== undefined,
  );
  const cwds = [line["cwd"], isRecord(payload) ? payload["cwd"] : undefined].filter(
    (value) => value !== undefined,
  );
  const threadId = ids[0];
  const cwd = cwds[0];
  if (
    typeof threadId !== "string" ||
    !threadId.trim() ||
    typeof cwd !== "string" ||
    !cwd.trim() ||
    ids.some((value) => value !== threadId) ||
    cwds.some((value) => value !== cwd)
  )
    return null;
  if (
    line["thread_source"] === "subagent" ||
    (isRecord(payload) && payload["thread_source"] === "subagent")
  )
    return null;
  for (const source of [line["source"], isRecord(payload) ? payload["source"] : undefined]) {
    if (source === "subagent" || (isRecord(source) && source["subagent"] !== undefined))
      return null;
  }
  return { cwd, threadId };
}

async function* readRolloutLines(
  filePath: string,
  start: number,
  range?: {
    handle: FileHandle;
    end: number;
    maxLineBytes?: number;
    onBytes?: (bytes: Buffer) => void;
  },
): AsyncGenerator<string> {
  if (range) {
    let position = start;
    let parts: Buffer[] = [];
    let lineBytes = 0;
    while (position < range.end) {
      const chunk = Buffer.alloc(Math.min(SCAN_CHUNK_BYTES, range.end - position));
      const { bytesRead } = await range.handle.read(chunk, 0, chunk.length, position);
      if (bytesRead === 0) throw new Error("Incomplete original rollout read");
      position += bytesRead;
      const read = chunk.subarray(0, bytesRead);
      for (let offset = 0; offset < read.length; ) {
        const newline = read.indexOf(10, offset);
        const end = newline === -1 ? read.length : newline;
        const part = read.subarray(offset, end);
        lineBytes += part.length;
        if (range.maxLineBytes !== undefined && lineBytes > range.maxLineBytes)
          throw new Error("Oversize startup rollout line");
        range.onBytes?.(read.subarray(offset, newline === -1 ? end : end + 1));
        if (newline === -1) {
          parts.push(part);
          break;
        }
        if (parts.length) parts.push(part);
        const bytes = parts.length ? Buffer.concat(parts, lineBytes) : part;
        if (range.onBytes && !isUtf8(bytes)) throw new Error("Invalid startup rollout encoding");
        yield bytes.toString("utf8");
        parts = [];
        lineBytes = 0;
        offset = newline + 1;
      }
    }
    if (lineBytes) throw new Error("Incomplete original rollout line");
    return;
  }
  const input = createReadStream(filePath, { encoding: "utf-8", start });
  let failure: Error | undefined;
  // Keep listeners through destroy: stream errors can arrive after iteration ends.
  input.on("error", (error: Error) => {
    failure = error;
    reader.close();
  });
  const reader = createInterface({ input, crlfDelay: Infinity });
  reader.on("error", (error: Error) => {
    failure = error;
    reader.close();
  });
  try {
    for await (const line of reader) {
      if (failure) throw failure;
      yield line;
    }
    if (failure) throw failure;
  } finally {
    reader.close();
    input.destroy();
  }
}

async function readSessionMeta(
  filePath: string,
  originalRange?: { handle: FileHandle; end: number },
): Promise<{ cwd: string; threadId: string | null; isSubagent: boolean } | null> {
  try {
    let linesRead = 0;
    let threadId: string | null = null;
    let originalCwd: string | null = null;
    for await (const line of readRolloutLines(filePath, 0, originalRange)) {
      if (!originalRange && linesRead >= 10) {
        break;
      }
      linesRead += 1;
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const raw: unknown = JSON.parse(trimmed);
        const parsed = raw as CodexSessionLine;
        if (originalRange) {
          const meta = strictSessionMeta(raw);
          if (meta === null) return null;
          if (meta === undefined) continue;
          if (
            (threadId !== null && threadId !== meta.threadId) ||
            (originalCwd !== null && originalCwd !== meta.cwd)
          )
            return null;
          threadId = meta.threadId;
          originalCwd = meta.cwd;
          continue;
        }
        if (isExplicitSubagentSessionMeta(parsed)) {
          continue;
        }
        const cwd = sessionMetaCwd(parsed);
        const resumeId = sessionResumeId(parsed);
        if (resumeId && !threadId) {
          threadId = resumeId;
        }
        if (cwd) {
          const source = parsed.payload?.source;
          const subagent = isRecord(source) ? source["subagent"] : undefined;
          const threadSpawn = isRecord(subagent) ? subagent["thread_spawn"] : undefined;
          return {
            cwd,
            threadId,
            isSubagent:
              isRecord(threadSpawn) && typeof threadSpawn["parent_thread_id"] === "string",
          };
        }
      } catch {
        if (originalRange) return null;
        // Ignore malformed lines and keep scanning the file header.
      }
    }
    if (originalRange && originalCwd && threadId)
      return { cwd: originalCwd, threadId, isSubagent: false };
  } catch {
    return null;
  }
  return null;
}

async function loadSessionIndexForRoot(
  sessionRootDir: string,
): Promise<Map<string, IndexedSessionFile>> {
  const now = Date.now();
  if (
    sessionRootDir === CODEX_SESSIONS_DIR &&
    sessionIndexCache &&
    sessionIndexCache.expiresAt > now
  ) {
    return sessionIndexCache.byCwd;
  }

  const files = await collectJsonlFiles(sessionRootDir);
  const byCwd = new Map<string, IndexedSessionFile>();

  for (const filePath of files) {
    const meta = await readSessionMeta(filePath);
    if (!meta || meta.isSubagent) {
      continue;
    }
    try {
      const fileStat = await stat(filePath);
      const existing = byCwd.get(meta.cwd);
      if (!existing || fileStat.mtimeMs > existing.mtimeMs) {
        byCwd.set(meta.cwd, {
          path: filePath,
          mtimeMs: fileStat.mtimeMs,
          threadId: meta.threadId,
        });
      }
    } catch {
      // Ignore unreadable files.
    }
  }

  if (sessionRootDir === CODEX_SESSIONS_DIR) {
    sessionIndexCache = {
      expiresAt: now + SESSION_INDEX_TTL_MS,
      byCwd,
    };
  }
  return byCwd;
}

function resolveSessionRootDirs(options?: {
  sessionRootDir?: string;
  sessionRootDirs?: string[];
}): string[] {
  const roots = [
    ...(options?.sessionRootDirs ?? []),
    ...(options?.sessionRootDir ? [options.sessionRootDir] : []),
    CODEX_SESSIONS_DIR,
  ];
  return [...new Set(roots.filter(Boolean))];
}

async function readThreadId(filePath: string): Promise<string | null> {
  try {
    const input = createReadStream(filePath, { encoding: "utf-8" });
    const reader = createInterface({ input, crlfDelay: Infinity });
    for await (const line of reader) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as CodexSessionLine;
        const resumeId = sessionResumeId(parsed);
        if (resumeId) {
          return resumeId;
        }
      } catch {
        // Ignore malformed lines.
      }
    }
  } catch {
    return null;
  }
  return null;
}

export async function findCodexSessionId(
  worktreePath: string,
  options?: { sessionRootDir?: string; sessionRootDirs?: string[] },
): Promise<string | null> {
  const candidates = await resolveWorktreePathCandidates(worktreePath);
  for (const sessionRootDir of resolveSessionRootDirs(options)) {
    const sessionIndex = await loadSessionIndexForRoot(sessionRootDir);
    let bestMatch: IndexedSessionFile | null = null;
    for (const candidate of candidates) {
      const match = sessionIndex.get(candidate);
      if (match && (!bestMatch || match.mtimeMs > bestMatch.mtimeMs)) {
        bestMatch = match;
      }
    }
    if (!bestMatch) {
      continue;
    }
    return bestMatch.threadId ?? readThreadId(bestMatch.path);
  }
  return null;
}

interface LatestRolloutFile {
  filePath: string;
  mtimeMs: number;
}

// Walking the global sessions dir costs ~100 ms per call, so its newest file is
// cached process-wide; only that file's mtime is re-read per call.
let globalLatestRollout: { expiresAt: number; filePath: string | null } | null = null;
let globalRolloutWalk: Promise<LatestRolloutFile | null> | null = null;

async function newestRolloutFile(dir: string): Promise<LatestRolloutFile | null> {
  let bestMatch: LatestRolloutFile | null = null;
  const files = await collectJsonlFiles(dir).catch(() => []);
  for (const filePath of files) {
    try {
      const fileStat = await stat(filePath);
      if (!bestMatch || fileStat.mtimeMs > bestMatch.mtimeMs) {
        bestMatch = { filePath, mtimeMs: fileStat.mtimeMs };
      }
    } catch {
      // Ignore inaccessible files.
    }
  }
  return bestMatch;
}

// Concurrent callers on an expired cache share one walk.
function walkGlobalRolloutDir(): Promise<LatestRolloutFile | null> {
  globalRolloutWalk ??= (async () => {
    const expiresAt = Date.now() + SESSION_INDEX_TTL_MS;
    try {
      const best = await newestRolloutFile(CODEX_SESSIONS_DIR);
      globalLatestRollout = { expiresAt, filePath: best?.filePath ?? null };
      return best;
    } finally {
      globalRolloutWalk = null;
    }
  })();
  return globalRolloutWalk;
}

async function globalLatestRolloutFile(): Promise<LatestRolloutFile | null> {
  const cached = globalLatestRollout;
  if (!cached || cached.expiresAt <= Date.now()) return walkGlobalRolloutDir();
  if (!cached.filePath) return null;
  try {
    return { filePath: cached.filePath, mtimeMs: (await stat(cached.filePath)).mtimeMs };
  } catch {
    if (globalLatestRollout === cached) globalLatestRollout = null;
    return walkGlobalRolloutDir();
  }
}

export async function findLatestCodexSessionFile(options?: {
  sessionRootDir?: string;
  sessionRootDirs?: string[];
}): Promise<string | null> {
  let bestMatch: LatestRolloutFile | null = null;
  for (const sessionRootDir of resolveSessionRootDirs(options)) {
    const candidate =
      sessionRootDir === CODEX_SESSIONS_DIR
        ? await globalLatestRolloutFile()
        : await newestRolloutFile(sessionRootDir);
    if (candidate && (!bestMatch || candidate.mtimeMs > bestMatch.mtimeMs)) {
      bestMatch = candidate;
    }
  }
  return bestMatch?.filePath ?? null;
}

function withCodexHome(command: string, codexHomePath: string | undefined): string {
  if (!codexHomePath) {
    return command;
  }
  return `CODEX_HOME=${shellEscape(codexHomePath)} ${command}`;
}

function appendCodexArgs(command: string, codexArgs: string[] | undefined): string {
  if (!codexArgs || codexArgs.length === 0) {
    return command;
  }
  return `${command} ${codexArgs.map((arg) => shellEscape(arg)).join(" ")}`;
}

const CODEX_PROVIDER_OVERRIDE = /^\s*(model_provider|profile)\s*=/;

export function codexArgsSelectProvider(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (
      arg === "--oss" ||
      arg.startsWith("--local-provider") ||
      arg === "--profile" ||
      arg.startsWith("--profile=") ||
      arg.startsWith("-p")
    ) {
      return true;
    }
    let value: string | undefined;
    if (arg === "-c" || arg === "--config") {
      value = args[i + 1];
    } else if (arg.startsWith("--config=")) {
      value = arg.slice("--config=".length);
    } else if (arg.startsWith("-c")) {
      value = arg.startsWith("-c=") ? arg.slice(3) : arg.slice(2);
    }
    if (value !== undefined && CODEX_PROVIDER_OVERRIDE.test(value)) {
      return true;
    }
  }
  return false;
}

function appendCodexReasoningEffort(
  command: string,
  reasoningEffort: ProviderReasoningEffort | undefined,
): string {
  return reasoningEffort
    ? `${command} -c ${shellEscape(`model_reasoning_effort="${reasoningEffort}"`)}`
    : command;
}

function appendCodexImages(command: string, imagePaths: string[] | undefined): string {
  if (!imagePaths || imagePaths.length === 0) {
    return command;
  }
  return `${command} ${imagePaths.map((path) => `--image ${shellEscape(path)}`).join(" ")}`;
}

function appendCodexModel(command: string, model: string | undefined): string {
  if (!model) {
    return command;
  }
  return `${command} --model ${shellEscape(model)}`;
}

// Codex TUI offers a model switch on rate limit; the blocking prompt stalls a Spur session.
// Placed before user codexArgs so a user `-c notice.hide_rate_limit_model_nudge=...` wins.
const CODEX_HIDE_RATE_LIMIT_MODEL_NUDGE = `-c ${shellEscape("notice.hide_rate_limit_model_nudge=true")}`;

function codexLaunchFlags(restrictWrites?: boolean): string {
  if (restrictWrites) {
    return `--enable hooks --sandbox read-only --ask-for-approval never --dangerously-bypass-hook-trust ${CODEX_HIDE_RATE_LIMIT_MODEL_NUDGE}`;
  }
  return `--enable hooks --dangerously-bypass-approvals-and-sandbox --dangerously-bypass-hook-trust ${CODEX_HIDE_RATE_LIMIT_MODEL_NUDGE}`;
}

export function buildCodexPlan(
  prompt: string,
  options?: {
    codexHomePath?: string;
    codexArgs?: string[];
    reasoningEffort?: ProviderReasoningEffort;
    startupImagePaths?: string[];
    restrictWrites?: boolean;
    model?: string;
  },
): AgentLaunchPlan {
  const command = withCodexHome(
    appendCodexImages(
      appendCodexModel(
        appendCodexReasoningEffort(
          appendCodexArgs(
            `${codexCommand()} ${codexLaunchFlags(options?.restrictWrites)}`,
            options?.codexArgs,
          ),
          options?.reasoningEffort,
        ),
        options?.model,
      ),
      options?.startupImagePaths,
    ),
    options?.codexHomePath,
  );
  if (options?.startupImagePaths?.length) {
    return {
      launchCommand: prompt.trim() ? `${command} -- ${shellEscape(prompt)}` : command,
      initialMessage: "",
      readyMarkers: ["OpenAI Codex", "›"],
    };
  }
  return {
    launchCommand: command,
    initialMessage: prompt,
    readyMarkers: ["OpenAI Codex", "›"],
  };
}

export function buildCodexResumePlan(
  threadId: string,
  binary = codexCommand(),
  options?: {
    codexHomePath?: string;
    codexArgs?: string[];
    reasoningEffort?: ProviderReasoningEffort;
    model?: string;
    restrictWrites?: boolean;
  },
): AgentResumePlan {
  return {
    launchCommand: withCodexHome(
      appendCodexModel(
        appendCodexReasoningEffort(
          appendCodexArgs(
            `${shellEscape(binary)} resume ${codexLaunchFlags(options?.restrictWrites)} ${shellEscape(threadId)}`,
            options?.codexArgs,
          ),
          options?.reasoningEffort,
        ),
        options?.model,
      ),
      options?.codexHomePath,
    ),
    readyMarkers: ["›"],
  };
}

export async function buildCodexRestorePlan(
  worktreePath: string,
  prompt: string,
  options?: {
    codexHomePath?: string;
    codexArgs?: string[];
    reasoningEffort?: ProviderReasoningEffort;
    restrictWrites?: boolean;
  },
): Promise<AgentLaunchPlan | null> {
  const sessionRootDir = options?.codexHomePath
    ? join(options.codexHomePath, "sessions")
    : undefined;
  const threadId = await findCodexSessionId(
    worktreePath,
    sessionRootDir ? { sessionRootDirs: [sessionRootDir, CODEX_SESSIONS_DIR] } : undefined,
  );
  if (!threadId) {
    return null;
  }

  return {
    ...buildCodexResumePlan(threadId, codexCommand(), options),
    initialMessage: prompt,
  };
}

export function codexHookHomePath(sessionToolDir: string): string {
  return join(sessionToolDir, CODEX_HOME_DIR);
}

// JSON.stringify yields a valid TOML basic-string for filesystem paths.
export function appendCodexTrustedProjects(
  configText: string,
  trustedProjects: readonly string[],
): string {
  if (trustedProjects.length === 0) {
    return configText;
  }
  let result = configText;
  for (const projectPath of trustedProjects) {
    const header = `[projects.${JSON.stringify(projectPath)}]`;
    if (result.includes(header)) {
      continue;
    }
    const trimmed = result.trimEnd();
    const separator = trimmed ? "\n\n" : "";
    result = `${trimmed}${separator}${header}\ntrust_level = "trusted"\n`;
  }
  return result;
}

// Remove an inherited [mcp_servers.<server>] table (header through the line
// before the next "[" table header or EOF). Parse-aware so adjacent tables stay
// intact. Only strips this exact table, never partial matches like
// [mcp_servers.<server>_x].
function stripCodexMcpTable(configText: string, server: string): string {
  const header = `[mcp_servers.${server}]`;
  const lines = configText.split("\n");
  const result: string[] = [];
  let inTable = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === header) {
      inTable = true;
      continue;
    }
    if (inTable) {
      if (trimmed.startsWith("[")) {
        inTable = false;
      } else {
        continue;
      }
    }
    result.push(line);
  }
  return result.join("\n");
}

function withCodexMcpServer(configText: string, binding: SidecarMcpBinding): string {
  const stripped = stripCodexMcpTable(configText, binding.server);
  const trimmed = stripped.trimEnd();
  const separator = trimmed ? "\n\n" : "";
  const table = `[mcp_servers.${binding.server}]\nurl = "${binding.url}"\n`;
  return `${trimmed}${separator}${table}`;
}

export async function readCodexUserConfig(): Promise<string> {
  return readFile(join(homedir(), ".codex", "config.toml"), "utf8").catch(() => "");
}

function codexTopLevelLines(configText: string): string[] {
  const lines: string[] = [];
  for (const line of configText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    if (trimmed.startsWith("[")) {
      break;
    }
    lines.push(line);
  }
  return lines;
}

export function codexUsesCustomProvider(configText: string): boolean {
  const providerPattern = /^\s*model_provider\s*=\s*(?:"([^"]*)"|'([^']*)')/;
  return codexTopLevelLines(configText).some((line) => {
    if (/^\s*profile\s*=/.test(line)) {
      return true;
    }
    const match = providerPattern.exec(line);
    return match !== null && (match[1] ?? match[2]) !== "openai";
  });
}

export async function buildEphemeralCodexConfig(
  trustedProjects: readonly string[],
  mcpBindings: readonly SidecarMcpBinding[] = [],
  mcpExclude: readonly string[] = [],
): Promise<string> {
  const baseConfig = await readCodexUserConfig();
  const withTrust = appendCodexTrustedProjects(baseConfig, trustedProjects);
  // Exclude first so a project can suppress the host server and still receive
  // Spur's managed sidecar binding under the same name.
  const withExclusions = mcpExclude.reduce(
    (text, server) => stripCodexMcpTable(text, server),
    withTrust,
  );
  return mcpBindings.reduce((text, binding) => withCodexMcpServer(text, binding), withExclusions);
}

function withSuppressUnstableFeaturesWarning(configText: string): string {
  const keyPattern = /^\s*suppress_unstable_features_warning\s*=/;
  if (codexTopLevelLines(configText).some((line) => keyPattern.test(line))) {
    return configText;
  }

  const line = "suppress_unstable_features_warning = true";
  const trimmed = configText.trimEnd();
  return trimmed ? `${line}\n\n${trimmed}\n` : `${line}\n`;
}

export async function linkCodexAuth(codexHome: string): Promise<void> {
  for (const filename of ["auth.json", ".credentials.json"]) {
    const source = join(homedir(), ".codex", filename);
    if (!existsSync(source)) {
      continue;
    }
    const target = join(codexHome, filename);
    await rm(target, { force: true });
    await symlink(source, target);
  }
}

export async function copyCodexAgentDefinitions(codexHome: string): Promise<void> {
  const userAgentsDir = join(homedir(), ".codex", "agents");
  if (!existsSync(userAgentsDir)) return;
  await cp(userAgentsDir, join(codexHome, "agents"), { recursive: true, force: true });
}

const MANAGED_CODEX_HOME_MODE = 0o700;

async function ensurePrivateCodexHome(codexDir: string): Promise<void> {
  await mkdir(codexDir, { recursive: true, mode: MANAGED_CODEX_HOME_MODE });
  const home = await open(
    codexDir,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    const current = await home.stat();
    const uid = process.geteuid?.();
    if (uid === undefined || current.uid !== uid) {
      throw new Error("Cannot verify managed Codex home ownership");
    }
    if ((current.mode & 0o7777) !== MANAGED_CODEX_HOME_MODE) {
      await home.chmod(MANAGED_CODEX_HOME_MODE);
    }
    const verified = await home.stat();
    if ((verified.mode & 0o7777) !== MANAGED_CODEX_HOME_MODE) {
      throw new Error("Managed Codex home permissions must be 0700");
    }
    const named = await lstat(codexDir);
    if (!named.isDirectory() || named.dev !== verified.dev || named.ino !== verified.ino) {
      throw new Error("Managed Codex home changed during setup");
    }
  } finally {
    await home.close();
  }
}

export async function ensureCodexHooksConfig(
  sessionToolDir: string,
  trustedProjects: readonly string[] = [],
  options?: {
    restrictWrites?: boolean;
    mcpBindings?: SidecarMcpBinding[];
    mcpExclude?: string[];
    modelsCacheHome?: string;
    managedAuth?: boolean;
  },
): Promise<string> {
  const codexDir = codexHookHomePath(sessionToolDir);
  const hooksPath = join(codexDir, CODEX_HOOKS_FILE);
  if (options?.managedAuth) {
    await ensurePrivateCodexHome(codexDir);
  } else {
    await mkdir(codexDir, { recursive: true });
  }
  const existingContent = await readFile(hooksPath, "utf8").catch(() => "");
  const next = parseCodexHooksDocument(existingContent);
  if (options?.restrictWrites) {
    next.hooks.PreToolUse = ensureRestrictWritesPreToolUse(next.hooks.PreToolUse);
  }
  const sessionConfigPath = join(codexDir, "config.toml");
  const baseConfig = await buildEphemeralCodexConfig(
    trustedProjects,
    options?.mcpBindings ?? [],
    options?.mcpExclude ?? [],
  );
  const finalConfig = withSuppressUnstableFeaturesWarning(baseConfig);
  await writeFile(sessionConfigPath, finalConfig, "utf8");
  if (options?.managedAuth) {
    await Promise.all(
      ["auth.json", ".credentials.json"].map((name) => rm(join(codexDir, name), { force: true })),
    );
  } else {
    await linkCodexAuth(codexDir);
  }
  if (options?.modelsCacheHome) {
    await cp(
      join(options.modelsCacheHome, "models_cache.json"),
      join(codexDir, "models_cache.json"),
      {
        force: true,
      },
    ).catch((error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
      throw error;
    });
  }
  await copyCodexAgentDefinitions(codexDir);
  await writeFile(hooksPath, JSON.stringify(next, null, 2) + "\n", "utf8");
  return codexDir;
}

export type RolloutBaseline = Map<string, number>;

export function isCodexSubmitAckOffset(offset: number): boolean {
  return Number.isSafeInteger(offset) && offset > 0;
}

export async function captureCodexRolloutBaseline(sessionsDir: string): Promise<RolloutBaseline> {
  const baseline: RolloutBaseline = new Map();
  let files: string[];
  try {
    files = await collectJsonlFiles(sessionsDir);
  } catch {
    return baseline;
  }
  for (const filePath of files) {
    try {
      const fileStat = await stat(filePath);
      baseline.set(filePath, fileStat.size);
    } catch {
      // Ignore inaccessible files.
    }
  }
  return baseline;
}

interface RolloutResponseItemPayload {
  type?: string;
  role?: string;
  content?: Array<{ type?: string; text?: string }>;
}

interface RolloutEventMsgPayload {
  type?: string;
  message?: string;
  turn_id?: string;
  turnId?: string;
}

interface CodexSubmitAckScope {
  nativeSessionId: string;
  worktreePath: string;
}

function extractUserTextFromLine(line: string, strict?: CodexSubmitAckScope): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (error) {
    if (strict) throw error;
    return null;
  }
  if (!isRecord(parsed)) {
    if (strict) throw new Error("Malformed original rollout record");
    return null;
  }
  return extractUserText(parsed, strict);
}

function extractUserText(
  parsed: Record<string, unknown>,
  strict?: CodexSubmitAckScope,
): string | null {
  if (strict) {
    const meta = strictSessionMeta(parsed);
    if (
      meta === null ||
      (meta !== undefined &&
        (meta.threadId !== strict.nativeSessionId || meta.cwd !== strict.worktreePath))
    )
      throw new Error("Conflicting original rollout metadata");
  }
  const type = parsed["type"];
  const payload = parsed["payload"];
  if (!isRecord(payload)) {
    return null;
  }

  if (type === "response_item") {
    const p = payload as unknown as RolloutResponseItemPayload;
    if (strict && p.type === "message" && p.role === "user" && !Array.isArray(p.content))
      throw new Error("Malformed original rollout user content");
    if (p.type === "message" && p.role === "user" && Array.isArray(p.content)) {
      if (
        strict &&
        p.content.some((c) => isRecord(c) && c.type === "input_text" && typeof c.text !== "string")
      )
        throw new Error("Malformed original rollout user text");
      const texts = p.content
        .filter(
          (c): c is { type: string; text: string } =>
            isRecord(c) && c.type === "input_text" && typeof c.text === "string",
        )
        .map((c) => c.text);
      return texts.length > 0 ? texts.join("") : null;
    }
  }

  if (type === "event_msg") {
    const p = payload as unknown as RolloutEventMsgPayload;
    if (strict && p.type === "user_message" && typeof p.message !== "string")
      throw new Error("Malformed original rollout user message");
    if (p.type === "user_message" && typeof p.message === "string") {
      return p.message;
    }
  }

  return null;
}

function extractAssistantText(parsed: Record<string, unknown>): string | null {
  const type = parsed["type"];
  const payload = parsed["payload"];
  if (!isRecord(payload)) {
    return null;
  }

  if (type === "response_item") {
    const p = payload as unknown as RolloutResponseItemPayload;
    if (p.type === "message" && p.role === "assistant" && Array.isArray(p.content)) {
      const texts = p.content
        .filter(
          (c): c is { type: string; text: string } =>
            isRecord(c) && c.type === "output_text" && typeof c.text === "string",
        )
        .map((c) => c.text);
      return texts.length > 0 ? texts.join("") : null;
    }
  }

  return null;
}

async function openCodexRollout(
  sessionsDir: string,
  filePath: string,
): Promise<{ handle: FileHandle; observed: Stats } | null> {
  if (
    (await realpath(sessionsDir)) !== resolve(sessionsDir) ||
    (await realpath(filePath)) !== resolve(filePath)
  )
    return null;
  const handle = await open(
    filePath,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  let regular = false;
  try {
    const observed = await handle.stat();
    if (!observed.isFile()) return null;
    regular = true;
    return { handle, observed };
  } finally {
    if (!regular) await handle.close().catch(() => {});
  }
}

async function openOwnedCodexRollout(
  sessionsDir: string,
  filePath: string,
  offset: number,
  scope: CodexSubmitAckScope,
): Promise<{ handle: FileHandle; observed: Stats } | null> {
  if (!scope.nativeSessionId || !isCodexSubmitAckOffset(offset)) return null;
  const rollout = await openCodexRollout(sessionsDir, filePath);
  if (!rollout) return null;
  const { handle, observed } = rollout;
  let owned = false;
  try {
    if (observed.size < offset) return null;
    const boundary = Buffer.alloc(1);
    await handle.read(boundary, 0, 1, offset - 1);
    if (boundary[0] !== 10) return null;
    const ending = Buffer.alloc(1);
    await handle.read(ending, 0, 1, observed.size - 1);
    if (ending[0] !== 10) return null;
    const meta = await readSessionMeta(filePath, { handle, end: offset });
    if (
      !meta ||
      meta.threadId !== scope.nativeSessionId ||
      meta.isSubagent ||
      meta.cwd !== scope.worktreePath
    )
      return null;
    owned = true;
    return rollout;
  } finally {
    if (!owned) await handle.close().catch(() => {});
  }
}

async function codexRolloutUnchanged(
  filePath: string,
  handle: FileHandle,
  observed: Stats,
): Promise<boolean> {
  const current = await lstat(filePath);
  const held = await handle.stat();
  return sameCodexRolloutStat(current, observed) && sameCodexRolloutStat(held, observed);
}

function sameCodexRolloutFile(current: Stats, observed: Stats): boolean {
  return (
    current.dev === observed.dev && current.ino === observed.ino && current.mode === observed.mode
  );
}

function sameCodexRolloutStat(current: Stats, observed: Stats): boolean {
  return (
    sameCodexRolloutFile(current, observed) &&
    current.size === observed.size &&
    current.mtimeMs === observed.mtimeMs &&
    current.ctimeMs === observed.ctimeMs
  );
}

function codexStartupInventoryUnchanged(
  directories: CodexStartupDiscovery["directories"],
  files: ReadonlyMap<string, Stats>,
  except?: string,
): boolean {
  // Check entries as well as stats even on filesystems with coarse timestamps.
  for (const [dir, { observed, entries }] of directories) {
    if (!sameCodexRolloutStat(lstatSync(dir), observed)) return false;
    const current = opendirSync(dir);
    try {
      const remaining = new Set(entries);
      for (let entry = current.readSync(); entry; entry = current.readSync()) {
        if (!remaining.delete(entry.name)) return false;
      }
      if (remaining.size) return false;
    } finally {
      current.closeSync();
    }
  }
  for (const [file, observed] of files) {
    if (file !== except && !sameCodexRolloutStat(lstatSync(file), observed)) return false;
  }
  return true;
}

export async function capturePrivateCodexLaunchInventory(
  sessionsDir: string,
  signal?: AbortSignal,
): Promise<{
  sessionsDir: string;
  priorRollouts: ReadonlySet<string>;
  revalidate(): boolean;
} | null> {
  const home = resolve(dirname(sessionsDir));
  const homeAccess = constants.R_OK | constants.W_OK | constants.X_OK;
  const deadline = performance.now() + CODEX_STARTUP_IMAGE_DEADLINE_MS;
  const expired = () => signal?.aborted === true || performance.now() >= deadline;
  const discovery: CodexStartupDiscovery = {
    directories: new Map(),
    remainingEntries: CODEX_STARTUP_ROLLOUT_ENTRIES,
    expired,
    rejectSymlinks: true,
  };
  const files = new Map<string, Stats>();
  // Hook setup may create the private home after preflight, but sessions must stay absent.
  const existingHomeParent = () => {
    let path = home;
    for (;;) {
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (stat) return stat.isDirectory() && realpathSync(path) === path ? { path, stat } : null;
      const parent = dirname(path);
      if (parent === path) return null;
      path = parent;
    }
  };
  try {
    const anchor = existingHomeParent();
    if (!anchor) return null;
    await access(anchor.path, homeAccess);
    const rootStat = lstatSync(sessionsDir, { throwIfNoEntry: false });
    if (rootStat) {
      if (!rootStat.isDirectory() || (await realpath(sessionsDir)) !== resolve(sessionsDir))
        return null;
      await access(sessionsDir, homeAccess);
      for (const path of await collectJsonlFiles(sessionsDir, 0, true, discovery)) {
        if (expired()) return null;
        const rollout = await openCodexRollout(sessionsDir, path);
        if (!rollout) return null;
        const lines = readCodexStartupRolloutLines(path, rollout, expired);
        try {
          if (
            !(await readCodexStartupHeader(lines)) ||
            !(await codexRolloutUnchanged(path, rollout.handle, rollout.observed))
          )
            return null;
          files.set(path, rollout.observed);
        } finally {
          await lines.return(undefined);
          await rollout.handle.close();
        }
      }
    }
    const revalidate = (): boolean => {
      try {
        const parent = existingHomeParent();
        if (
          signal?.aborted ||
          !parent ||
          realpathSync(anchor.path) !== anchor.path ||
          !sameCodexRolloutFile(lstatSync(anchor.path), anchor.stat)
        )
          return false;
        accessSync(parent.path, homeAccess);
        const root = lstatSync(sessionsDir, { throwIfNoEntry: false });
        if (!rootStat) return !root;
        return (
          root !== undefined &&
          sameCodexRolloutStat(root, rootStat) &&
          codexStartupInventoryUnchanged(discovery.directories, files)
        );
      } catch {
        return false;
      }
    };
    if (expired() || !revalidate()) return null;
    return { sessionsDir, priorRollouts: new Set(files.keys()), revalidate };
  } catch {
    return null;
  }
}

function hashCodexRolloutPrefix(fd: number, extent: number, expired: () => boolean): string | null {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(64 * 1024);
  for (let offset = 0; offset < extent; ) {
    if (expired()) return null;
    const read = readSync(fd, buffer, 0, Math.min(buffer.length, extent - offset), offset);
    if (!read) return null;
    hash.update(buffer.subarray(0, read));
    offset += read;
  }
  return expired() ? null : hash.digest("hex");
}

interface CodexStartupReceipt extends CodexSubmitAckScope {
  offsets: Record<string, number>;
  uncertainAt: string;
  message: string;
  images: readonly { path: string; bytes: Buffer; identity?: string }[];
  attemptIdentity?: string;
  boundary?: "input_received";
}

function parseStartupRolloutLine(line: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(line);
  if (!isRecord(parsed)) throw new Error("Malformed startup rollout record");
  return parsed;
}

function rolloutTimestamp(value: unknown): number {
  return typeof value === "string" ? Date.parse(value) : NaN;
}

function isCodexStartupPrelude(content: unknown[], cwd: string): boolean {
  if (content.length !== 1 && content.length !== 2) return false;
  const context = content.at(-1);
  if (!isRecord(context) || context["type"] !== "input_text" || typeof context["text"] !== "string")
    return false;
  const lines = context["text"].trimEnd().split("\n");
  const fields = lines.slice(1, -1).map((line) => line.trim());
  if (
    lines[0] !== "<environment_context>" ||
    lines.at(-1) !== "</environment_context>" ||
    fields.some((line) => line === "<environment_context>" || line === "</environment_context>") ||
    fields.filter((line) => line.startsWith("<cwd>")).join("\n") !== `<cwd>${cwd}</cwd>`
  )
    return false;
  if (content.length === 1) return true;
  const instructions = content[0];
  return (
    isRecord(instructions) &&
    instructions["type"] === "input_text" &&
    typeof instructions["text"] === "string" &&
    instructions["text"].startsWith(`# AGENTS.md instructions for ${cwd}\n\n`)
  );
}

const CODEX_STARTUP_PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");
const CODEX_STARTUP_IMAGE_EDGE = 2048;
const CODEX_STARTUP_ROLLOUT_BYTES = 128 * 1024 * 1024;
const CODEX_STARTUP_LINE_BYTES = 69 * 1024 * 1024;
const CODEX_STARTUP_IMAGES_BYTES = 50 * 1024 * 1024;
const CODEX_STARTUP_RESIZE_PIXELS = 2 * (CODEX_ORIGINAL_PIXELS + CODEX_PREPARED_PIXELS);
const CODEX_STARTUP_IMAGE_DEADLINE_MS = 30_000;
const CODEX_STARTUP_ROLLOUT_ENTRIES = 512;
const CODEX_RESIZE_RETRY_MS = 30_000;

function readCodexStartupRolloutLines(
  path: string,
  rollout: { handle: FileHandle; observed: Stats },
  expired: () => boolean,
  onBytes?: (bytes: Buffer) => void,
): AsyncGenerator<string> {
  return readRolloutLines(path, 0, {
    handle: rollout.handle,
    end: Math.min(rollout.observed.size, CODEX_STARTUP_ROLLOUT_BYTES),
    maxLineBytes: CODEX_STARTUP_LINE_BYTES,
    onBytes: (bytes) => {
      if (expired()) throw new Error("Startup rollout read timed out");
      onBytes?.(bytes);
    },
  });
}

async function readCodexStartupHeader(lines: AsyncGenerator<string>) {
  const first = await lines.next();
  if (first.done) return null;
  const header = parseStartupRolloutLine(first.value);
  if (isExplicitSubagentSessionMeta(header)) return { kind: "subagent" as const };
  const meta = strictSessionMeta(header);
  return meta ? { kind: "session" as const, header, meta } : null;
}

export interface CodexStartupProgress {
  key: string;
  nextOrdinal: number;
  retryAt: number;
}

type CodexStartupOutcome =
  | { kind: "confirmed" | "unverified" }
  | { kind: "partial" | "interrupted" | "mismatch" | "deferred"; progress: CodexStartupProgress };

interface CodexStartupPass {
  outcome: CodexStartupOutcome;
  revalidate(): boolean;
  close(): Promise<void>;
}

interface CodexStillGifFrame {
  left: number;
  top: number;
  width: number;
  height: number;
  palette: { offset: number; entries: number };
  transparency?: { index: number; packedOffset: number };
}

function stillGifFrame(gif: Buffer, size: CodexImageSize): CodexStillGifFrame | null {
  if (gif.length < 14 || gif.readUInt16LE(6) !== size.width || gif.readUInt16LE(8) !== size.height)
    return null;
  // Walk container framing, leaving LZW decoding to Sharp.
  const paletteEntries = (flags: number) => (flags & 0x80 ? 2 ** ((flags & 7) + 1) : 0);
  const global = { offset: 13, entries: paletteEntries(gif.readUInt8(10)) };
  let offset = global.offset + global.entries * 3;
  let frame: CodexStillGifFrame | null = null;
  let gceSeen = false;
  let transparency: CodexStillGifFrame["transparency"];
  while (offset < gif.length) {
    const block = gif.readUInt8(offset++);
    if (block === 0x3b) return offset === gif.length ? frame : null;
    if (block === 0x2c) {
      if (frame || offset + 9 >= gif.length) return null;
      const left = gif.readUInt16LE(offset);
      const top = gif.readUInt16LE(offset + 2);
      const width = gif.readUInt16LE(offset + 4);
      const height = gif.readUInt16LE(offset + 6);
      const localEntries = paletteEntries(gif.readUInt8(offset + 8));
      offset += 9;
      const palette = localEntries ? { offset, entries: localEntries } : global;
      offset += localEntries * 3;
      if (
        !width ||
        !height ||
        left + width > size.width ||
        top + height > size.height ||
        !palette.entries ||
        offset + 1 >= gif.length ||
        (transparency !== undefined && transparency.index >= palette.entries)
      )
        return null;
      const codeSize = gif.readUInt8(offset++);
      if (codeSize < 2 || codeSize > 8 || gif.readUInt8(offset) === 0) return null;
      frame = { left, top, width, height, palette, ...(transparency && { transparency }) };
    } else if (block === 0x21) {
      if (offset >= gif.length) return null;
      const label = gif.readUInt8(offset++);
      if (label === 0xf9) {
        if (
          gceSeen ||
          frame ||
          offset + 6 > gif.length ||
          gif.readUInt8(offset) !== 4 ||
          gif.readUInt8(offset + 5) !== 0
        )
          return null;
        gceSeen = true;
        const packedOffset = offset + 1;
        const packed = gif.readUInt8(packedOffset);
        if (packed & 0xf0) return null; // Reserved bits or a disposal method above three.
        if (packed & 1) transparency = { index: gif.readUInt8(offset + 4), packedOffset };
        offset += 6;
        continue;
      }
      // Comment and application blocks cannot consume a GCE. Plain text can.
      if (
        label !== 0xfe &&
        !(label === 0xff && offset < gif.length && gif.readUInt8(offset) === 11)
      )
        return null;
    } else {
      return null;
    }
    while (offset < gif.length) {
      const subBlock = gif.readUInt8(offset++);
      if (subBlock === 0) break;
      offset += subBlock;
    }
  }
  return null;
}

function codexStartupPngSize(png: Buffer, source = false): CodexImageSize | null {
  if (
    png.length < 45 ||
    !png.subarray(0, 8).equals(CODEX_STARTUP_PNG_SIGNATURE) ||
    png.readUInt32BE(8) !== 13 ||
    png.toString("latin1", 12, 16) !== "IHDR" ||
    crc32(png.subarray(12, 29)) !== png.readUInt32BE(29) ||
    png[24] !== 8 ||
    (png[25] !== 6 && !(source && png[25] === 2)) ||
    png.readUIntBE(26, 3) !== 0
  )
    return null;
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  if (!width || !height) return null;

  // Codex's RGBA encoder emits only IHDR, consecutive IDATs, and IEND.
  // Reject APNG and color metadata before asking the decoder for a raster.
  let dataBytes = 0;
  let seenIdat = false;
  let seenDensity = false;
  for (let offset = 33; offset + 12 <= png.length; ) {
    const length = png.readUInt32BE(offset);
    const chunk = offset + 4;
    const type = png.toString("latin1", chunk, chunk + 4);
    const checksum = chunk + 4 + length;
    offset = checksum + 4;
    if (offset > png.length || crc32(png.subarray(chunk, checksum)) !== png.readUInt32BE(checksum))
      return null;
    if (type === "IEND" && length === 0 && offset === png.length && dataBytes > 0)
      return { width, height };
    if (type === "IDAT") {
      seenIdat = true;
      dataBytes += length;
    } else if (
      type === "pHYs" &&
      source &&
      !seenIdat &&
      !seenDensity &&
      length === 9 &&
      png.readUInt8(checksum - 1) <= 1
    ) {
      seenDensity = true;
    } else {
      return null;
    }
  }
  return null;
}

async function matchesCodexStartupGif(
  bytes: Buffer,
  png: Buffer,
  size: CodexImageSize,
  expired: () => boolean,
): Promise<boolean> {
  const frame = stillGifFrame(bytes, size);
  if (!frame) return false;
  // Mark palette indices and disable transparency so Sharp cannot erase hidden
  // RGB or substitute an unmarked pixel for a malformed palette reference.
  const indexed = Buffer.from(bytes);
  if (frame.transparency) {
    const { packedOffset } = frame.transparency;
    indexed[packedOffset] = indexed.readUInt8(packedOffset) & ~1;
  }
  for (let index = 0; index < frame.palette.entries; index++) {
    const offset = frame.palette.offset + index * 3;
    indexed[offset] = index;
    indexed[offset + 1] = 0xa5;
    indexed[offset + 2] = 0x5a;
  }
  const { default: sharp } = await import("sharp");
  if (expired()) return false;
  const options = { failOn: "warning", limitInputPixels: CODEX_STARTUP_IMAGE_EDGE ** 2 } as const;
  const original = sharp(indexed, options);
  const prepared = sharp(png, options);
  const gifMeta = await original.metadata();
  if (
    expired() ||
    gifMeta.format !== "gif" ||
    gifMeta.pages !== 1 ||
    gifMeta.hasProfile ||
    gifMeta.width !== size.width ||
    gifMeta.height !== size.height ||
    gifMeta.depth !== "uchar"
  )
    return false;
  const indices = await original.ensureAlpha().raw({ depth: "uchar" }).toBuffer();
  if (expired()) return false;
  const pixels = await prepared.raw({ depth: "uchar" }).toBuffer();
  if (
    expired() ||
    indices.length !== size.width * size.height * 4 ||
    pixels.length !== indices.length
  )
    return false;
  for (let y = 0; y < size.height; y++) {
    for (let x = 0; x < size.width; x++) {
      const offset = (y * size.width + x) * 4;
      if (
        x < frame.left ||
        x >= frame.left + frame.width ||
        y < frame.top ||
        y >= frame.top + frame.height
      ) {
        if (pixels.readUInt32LE(offset) !== 0) return false;
        continue;
      }
      const index = indices.readUInt8(offset);
      if (
        index >= frame.palette.entries ||
        indices.readUInt8(offset + 1) !== 0xa5 ||
        indices.readUInt8(offset + 2) !== 0x5a ||
        indices.readUInt8(offset + 3) !== 255
      )
        return false;
      const color = frame.palette.offset + index * 3;
      if (
        pixels.readUIntLE(offset, 3) !== bytes.readUIntLE(color, 3) ||
        pixels.readUInt8(offset + 3) !== (index === frame.transparency?.index ? 0 : 255)
      )
        return false;
    }
  }
  return true;
}

type CodexStartupImageEvidence = { url: string; detail: unknown };
type CodexStartupImageProjection =
  | { kind: "gif"; source: Buffer; encoded: string; target: CodexImageSize }
  | {
      kind: "png" | "jpeg" | "webp";
      source: Buffer;
      encoded: string;
      original: CodexImageSize;
      target: CodexImageSize;
    };

async function matchesCodexStartupImages(
  evidence: CodexStartupImageEvidence[],
  images: CodexStartupReceipt["images"],
  key: string,
  progress: CodexStartupProgress | undefined,
  deadline: number,
  signal?: AbortSignal,
): Promise<CodexStartupOutcome> {
  const expired = () => signal?.aborted || performance.now() >= deadline;
  const previous = progress?.key === key ? progress : undefined;
  const cursor = previous?.nextOrdinal ?? 0;
  const retry = () => performance.now() + CODEX_RESIZE_RETRY_MS;
  const interrupted = (nextOrdinal: number): CodexStartupOutcome => ({
    kind: "interrupted",
    progress: { key, nextOrdinal, retryAt: nextOrdinal === cursor ? retry() : 0 },
  });
  const mismatch = (): CodexStartupOutcome => ({
    kind: "mismatch",
    progress: { key, nextOrdinal: 0, retryAt: retry() },
  });
  let aggregate = 0;
  const preparedEvidence: {
    entry: CodexStartupImageEvidence;
    mime: string;
    offset: number;
    length: number;
  }[] = [];
  for (const entry of evidence) {
    // Bound the payload before running a full match or allocating decoded bytes.
    const header = /^data:(image\/[a-z0-9.+-]{1,64});base64,/.exec(entry.url);
    const mime = header?.[1];
    if (!header || !mime) return mismatch();
    const encodedLength = entry.url.length - header[0].length;
    const padding = entry.url.endsWith("==") ? 2 : entry.url.endsWith("=") ? 1 : 0;
    const length = (encodedLength / 4) * 3 - padding;
    aggregate += length;
    if (
      !encodedLength ||
      encodedLength % 4 ||
      length > (mime === "image/webp" ? CODEX_PREPARED_WEBP_BYTES : CODEX_PREPARED_IMAGE_BYTES) ||
      aggregate > CODEX_STARTUP_IMAGES_BYTES
    )
      return mismatch();
    preparedEvidence.push({ entry, mime, offset: header[0].length, length });
  }
  const projections: (CodexStartupImageProjection | null)[] = [];
  for (const [index, image] of images.entries()) {
    if (expired()) return interrupted(cursor);
    const preparedImage = preparedEvidence[index];
    if (!preparedImage) return mismatch();
    const { entry, mime, offset, length } = preparedImage;
    const encoded = entry.url.slice(offset);
    if (length === image.bytes.length && encoded === image.bytes.toString("base64")) {
      projections.push(null);
      continue;
    }
    const isGif = /^GIF8[79]a$/.test(image.bytes.toString("latin1", 0, 6));
    if (
      isGif
        ? mime !== "image/png" || length > MAX_ATTACHMENT_BYTES
        : (mime !== "image/png" && mime !== "image/jpeg" && mime !== "image/webp") ||
          entry.detail !== "original"
    )
      return mismatch();
    const preparedBytes = Buffer.from(encoded, "base64");
    if (preparedBytes.length !== length || preparedBytes.toString("base64") !== encoded)
      return mismatch();
    const prepared =
      mime === "image/jpeg"
        ? codexStartupJpegSize(preparedBytes, CODEX_PREPARED_PIXELS)
        : mime === "image/webp"
          ? codexStartupWebpSize(preparedBytes, CODEX_PREPARED_PIXELS, true)
          : codexStartupPngSize(preparedBytes);
    if (!prepared) return mismatch();
    if (isGif) {
      if (Math.max(prepared.width, prepared.height) > CODEX_STARTUP_IMAGE_EDGE) return mismatch();
      projections.push({ kind: "gif", source: image.bytes, encoded, target: prepared });
      continue;
    }
    const original =
      mime === "image/jpeg"
        ? codexStartupJpegSize(image.bytes, CODEX_ORIGINAL_PIXELS)
        : mime === "image/webp"
          ? codexStartupWebpSize(image.bytes, CODEX_ORIGINAL_PIXELS, false)
          : codexStartupPngSize(image.bytes, true);
    const target = original && codexOriginalResize(original);
    if (
      !original ||
      !target ||
      target.width !== prepared.width ||
      target.height !== prepared.height
    )
      return mismatch();
    projections.push({
      kind: mime === "image/jpeg" ? "jpeg" : mime === "image/webp" ? "webp" : "png",
      source: image.bytes,
      encoded,
      original,
      target,
    });
  }
  if (previous && performance.now() < previous.retryAt)
    return { kind: "deferred", progress: previous };
  let resizePixels = 0;
  for (let nextOrdinal = cursor; nextOrdinal < projections.length; nextOrdinal++) {
    if (expired()) return interrupted(nextOrdinal);
    const projection = projections[nextOrdinal];
    if (!projection) continue;
    const { source, target } = projection;
    const original = projection.kind === "gif" ? target : projection.original;
    resizePixels += original.width * original.height + target.width * target.height;
    if (resizePixels > CODEX_STARTUP_RESIZE_PIXELS)
      return { kind: "partial", progress: { key, nextOrdinal, retryAt: 0 } };
    const prepared = Buffer.from(projection.encoded, "base64");
    let matched: boolean;
    try {
      matched =
        projection.kind === "gif"
          ? await matchesCodexStartupGif(source, prepared, target, expired)
          : projection.kind === "png"
            ? await matchesCodexOriginalResize(source, prepared, original, target, deadline, signal)
            : await matchesCodexStartupCodec(
                projection.kind,
                source,
                prepared,
                original,
                target,
                deadline,
                signal,
              );
    } catch {
      matched = false;
    }
    if (expired()) return interrupted(nextOrdinal);
    if (!matched) return mismatch();
  }
  return { kind: "confirmed" };
}

function codexStartupInput(
  content: unknown[],
  receipt: CodexStartupReceipt,
): CodexStartupImageEvidence[] | null {
  const imageParts = receipt.images.length * 3;
  const imageOnly =
    receipt.boundary === "input_received" &&
    receipt.message === "" &&
    content.length === imageParts;
  if (!imageOnly) {
    const prompt = content.at(-1);
    if (
      content.length !== imageParts + 1 ||
      !isRecord(prompt) ||
      prompt["type"] !== "input_text" ||
      prompt["text"] !== receipt.message
    )
      return null;
  }
  const evidence: CodexStartupImageEvidence[] = [];
  for (const [index, { path }] of receipt.images.entries()) {
    const [opening, image, closing] = content.slice(index * 3, index * 3 + 3);
    if (
      !isRecord(opening) ||
      opening["type"] !== "input_text" ||
      opening["text"] !== `<image name=[Image #${index + 1}] path="${path}">` ||
      !isRecord(image) ||
      image["type"] !== "input_image" ||
      typeof image["image_url"] !== "string" ||
      !isRecord(closing) ||
      closing["type"] !== "input_text" ||
      closing["text"] !== "</image>"
    )
      return null;
    evidence.push({ url: image["image_url"], detail: image["detail"] });
  }
  return evidence;
}

function codexStartupTurnId(...sources: Record<string, unknown>[]): string | null | undefined {
  let id: string | undefined;
  for (const source of sources) {
    for (const key of ["turn_id", "turnId"]) {
      if (!Object.hasOwn(source, key)) continue;
      const value = source[key];
      if (typeof value !== "string" || !value.trim() || (id !== undefined && id !== value))
        return null;
      id = value;
    }
  }
  return id;
}

function matchesCodexStartupCompanion(
  payload: Record<string, unknown>,
  receipt: CodexStartupReceipt,
  turnId: string,
): boolean {
  const paths = receipt.images.map(({ path }) => path);
  const matchesPaths = (values: unknown) =>
    Array.isArray(values) &&
    values.length === paths.length &&
    paths.every((path, index) => values[index] === path);
  if (payload["type"] === "user_message") {
    return (
      payload["message"] === receipt.message &&
      (payload["local_images"] === undefined || matchesPaths(payload["local_images"])) &&
      [
        "images",
        "image_details",
        "file_ids",
        "file_id_details",
        "image_order",
        "audio",
        "audio_references",
        "audio_order",
        "local_audio",
      ].every((key) => {
        const extra = payload[key];
        return extra === undefined || (Array.isArray(extra) && extra.length === 0);
      })
    );
  }
  const item = payload["item"];
  if (
    payload["thread_id"] !== receipt.nativeSessionId ||
    payload["turn_id"] !== turnId ||
    !isRecord(item) ||
    !Array.isArray(item["content"]) ||
    item["content"].length !== paths.length + 1
  )
    return false;
  const attachments: unknown[] = [];
  let matchedText = false;
  for (const input of item["content"]) {
    if (!isRecord(input)) return false;
    if (input["type"] === "local_image") {
      attachments.push(input["path"]);
    } else if (!matchedText && input["type"] === "text" && input["text"] === receipt.message) {
      matchedText = true;
    } else {
      return false;
    }
  }
  return matchedText && matchesPaths(attachments);
}

interface CodexStartupStop {
  id: string | undefined;
  fragments: { hookRunId: string; text: string }[];
  external: boolean;
}

function decodeCodexStopXml(value: string): string {
  return value.replace(/&(amp|lt|gt|quot);/g, (entity) => {
    switch (entity) {
      case "&amp;":
        return "&";
      case "&lt;":
        return "<";
      case "&gt;":
        return ">";
      default:
        return '"';
    }
  });
}

function codexStartupStop(
  content: unknown[],
  id: unknown,
  hookPath: string,
): CodexStartupStop | null {
  if (
    !content.length ||
    (id !== undefined &&
      (typeof id !== "string" || !id.trim() || Buffer.byteLength(id) > 1024 || /\p{Cc}/u.test(id)))
  )
    return null;
  const fragments: CodexStartupStop["fragments"] = [];
  let totalBytes = 0;
  let external = false;
  for (const entry of content) {
    if (!isRecord(entry) || entry["type"] !== "input_text" || typeof entry["text"] !== "string")
      return null;
    totalBytes += Buffer.byteLength(entry["text"]);
    if (totalBytes > 64 * 1024) return null;
    const wrapper =
      /^<hook_prompt hook_run_id="stop:([0-9]{1,16}):((?:[^"<>&]|&(?:amp|lt|gt|quot);)+)">((?:[^<>&]|&(?:amp|lt|gt);)+)<\/hook_prompt>$/.exec(
        entry["text"],
      );
    const [, order, escapedSource, escapedText] = wrapper ?? [];
    if (
      wrapper?.[0] !== entry["text"] ||
      order === undefined ||
      escapedSource === undefined ||
      escapedText === undefined ||
      !Number.isSafeInteger(Number(order)) ||
      String(Number(order)) !== order
    )
      return null;
    const source = decodeCodexStopXml(escapedSource);
    const text = decodeCodexStopXml(escapedText);
    if (
      !source.trim() ||
      Buffer.byteLength(source) > 4096 ||
      /\p{Cc}/u.test(source) ||
      /\p{Cc}/u.test(text.replace(/[\t\n\r]/g, ""))
    )
      return null;
    external ||= source !== hookPath;
    fragments.push({ hookRunId: `stop:${order}:${source}`, text });
  }
  if (external && !id) return null;
  return { id, fragments, external };
}

function matchesCodexStartupStop(stop: CodexStartupStop, item: Record<string, unknown>): boolean {
  const fragments = item["fragments"];
  return (
    stop.id !== undefined &&
    item["id"] === stop.id &&
    Array.isArray(fragments) &&
    fragments.length === stop.fragments.length &&
    stop.fragments.every(({ hookRunId, text }, index) => {
      const fragment: unknown = fragments[index];
      return isRecord(fragment) && fragment["hookRunId"] === hookRunId && fragment["text"] === text;
    })
  );
}

async function firstCodexTurnReceivedStartup(
  lines: AsyncIterator<string>,
  header: Record<string, unknown>,
  receipt: CodexStartupReceipt,
  hookPath: string,
  signal?: AbortSignal,
): Promise<CodexStartupImageEvidence[] | false> {
  const attemptAt = rolloutTimestamp(receipt.uncertainAt);
  const metadataAt = rolloutTimestamp(header["timestamp"]);
  const metadata = header["payload"];
  const createdAt = rolloutTimestamp(isRecord(metadata) ? metadata["timestamp"] : undefined);
  if (!(attemptAt <= createdAt && createdAt <= metadataAt)) return false;
  let turnId: string | undefined;
  let preludeSeen = false;
  let stage: "awaitingInput" | "input" | "companion" | "stop" = "awaitingInput";
  let observedAt = metadataAt;
  let images: CodexStartupImageEvidence[] | null = null;
  let pendingStop: CodexStartupStop | null = null;
  const stopIds = new Set<string>();
  for (let next = await lines.next(); !next.done; next = await lines.next()) {
    if (signal?.aborted) return false;
    const record = parseStartupRolloutLine(next.value);
    const payload = record["payload"];
    if (!isRecord(payload) || record["type"] === "session_meta") return false;
    const timestamp = rolloutTimestamp(record["timestamp"]);
    const event = record["type"] === "event_msg" ? payload["type"] : undefined;
    const item = payload["item"];
    if (event === "turn_aborted" || (event === "item_completed" && !isRecord(item))) return false;
    const companion =
      event === "user_message" ||
      (event === "item_completed" && isRecord(item) && item["type"] === "UserMessage");
    const typedStop =
      event === "item_completed" && isRecord(item) && item["type"] === "HookPrompt" ? item : null;
    const user = record["type"] === "response_item" && payload["role"] === "user";
    let id = codexStartupTurnId(record, payload);
    const metadataField = "internal_chat_message_metadata_passthrough";
    if (record["type"] === "response_item" && Object.hasOwn(payload, metadataField)) {
      const metadata = payload[metadataField];
      if (!isRecord(metadata)) return false;
      const nested = codexStartupTurnId(metadata);
      if (
        nested === null ||
        (nested !== undefined && (nested !== turnId || (id !== undefined && id !== nested)))
      )
        return false;
      if (nested !== undefined) id = nested;
    }
    if (
      !user &&
      !companion &&
      !typedStop &&
      event !== "task_started" &&
      event !== "task_complete"
    ) {
      if (pendingStop?.external && id !== undefined && id !== turnId) return false;
      continue;
    }
    if (!(timestamp >= observedAt)) return false;
    observedAt = timestamp;
    if (id === null) return false;
    if (event === "task_started") {
      if (turnId || !id) return false;
      turnId = id;
      continue;
    }
    if (id !== undefined && id !== turnId) return false;
    if (event === "task_complete")
      return id !== undefined && images !== null && !pendingStop?.external ? images : false;
    if (typedStop) {
      if (
        !pendingStop ||
        !turnId ||
        id !== turnId ||
        payload["turn_id"] !== turnId ||
        payload["thread_id"] !== receipt.nativeSessionId ||
        !matchesCodexStartupStop(pendingStop, typedStop)
      )
        return false;
      pendingStop = null;
      continue;
    }
    if (companion) {
      if (stage !== "input" || !turnId || !matchesCodexStartupCompanion(payload, receipt, turnId))
        return false;
      stage = "companion";
      continue;
    }
    const content: unknown = payload["content"];
    if (payload["type"] !== "message" || !Array.isArray(content)) return false;
    if (stage !== "awaitingInput") {
      if (pendingStop?.external) return false;
      pendingStop = codexStartupStop(content, payload["id"], hookPath);
      if (!pendingStop) return false;
      if (pendingStop.id !== undefined) {
        if (stopIds.has(pendingStop.id)) return false;
        stopIds.add(pendingStop.id);
      }
      stage = "stop";
    } else if (!preludeSeen && isCodexStartupPrelude(content, receipt.worktreePath)) {
      preludeSeen = true;
    } else {
      if (!turnId) return false;
      images = codexStartupInput(content, receipt);
      if (!images) return false;
      if (receipt.boundary === "input_received") return images;
      stage = "input";
    }
  }
  return false;
}

export async function scanCodexStartupReceipt(
  sessionsDir: string,
  receipt: CodexStartupReceipt,
  signal?: AbortSignal,
  progress?: CodexStartupProgress,
): Promise<CodexStartupPass | null> {
  if (
    signal?.aborted ||
    !receipt.images.length ||
    receipt.images.length > MAX_ATTACHMENTS ||
    receipt.images.some(({ bytes }) => bytes.length > MAX_ATTACHMENT_BYTES)
  )
    return null;
  const hookPath = join(dirname(sessionsDir), CODEX_HOOKS_FILE);
  const deadline = performance.now() + CODEX_STARTUP_IMAGE_DEADLINE_MS;
  const expired = () => signal?.aborted === true || performance.now() >= deadline;
  const discovery: CodexStartupDiscovery = {
    directories: new Map(),
    remainingEntries: CODEX_STARTUP_ROLLOUT_ENTRIES,
    expired,
  };
  const snapshots = new Map<string, Stats>();
  let target: { path: string; handle: FileHandle; observed: Stats } | undefined;
  const close = async () => {
    await target?.handle.close().catch(() => {});
    discovery.directories.clear();
    snapshots.clear();
  };
  let retained = false;
  try {
    const canonicalRoot = resolve(sessionsDir);
    const rootStat = await lstat(sessionsDir);
    if (!rootStat.isDirectory() || (await realpath(sessionsDir)) !== canonicalRoot) return null;
    let match:
      | { images: CodexStartupImageEvidence[] | false; key: string; extent: number; digest: string }
      | undefined;
    for (const filePath of await collectJsonlFiles(sessionsDir, 0, true, discovery)) {
      if (expired()) return null;
      const rollout = await openCodexRollout(sessionsDir, filePath);
      if (!rollout) return null;
      const { handle, observed } = rollout;
      snapshots.set(filePath, observed);
      const prefix = createHash("sha256");
      let extent = 0;
      const lines = readCodexStartupRolloutLines(filePath, rollout, expired, (bytes) => {
        prefix.update(bytes);
        extent += bytes.length;
      });
      try {
        const first = await readCodexStartupHeader(lines);
        if (!first) return null;
        if (first.kind === "subagent") continue;
        const { header, meta } = first;
        if (meta.threadId !== receipt.nativeSessionId) continue;
        if (match || meta.cwd !== receipt.worktreePath || Object.hasOwn(receipt.offsets, filePath))
          return null;
        target = { path: filePath, handle, observed };
        const images = await firstCodexTurnReceivedStartup(
          lines,
          header,
          receipt,
          hookPath,
          signal,
        );
        const digest = prefix.digest("hex");
        const key = createHash("sha256")
          .update(
            JSON.stringify([
              "codex-startup-receipt",
              canonicalRoot,
              rootStat.dev,
              rootStat.ino,
              filePath,
              observed.dev,
              observed.ino,
              extent,
              digest,
              receipt.nativeSessionId,
              receipt.worktreePath,
              receipt.uncertainAt,
              receipt.attemptIdentity,
              receipt.boundary ?? "task_complete",
              receipt.message,
              Object.keys(receipt.offsets)
                .sort()
                .map((path) => [path, receipt.offsets[path]]),
              receipt.images.map(({ path, bytes, identity }) => [
                path,
                identity,
                bytes.length,
                createHash("sha256").update(bytes).digest("hex"),
              ]),
            ]),
          )
          .digest("hex");
        match = { images, key, extent, digest };
      } finally {
        await lines.return(undefined);
        if (target?.handle !== handle) await handle.close().catch(() => {});
      }
    }
    const outcome: CodexStartupOutcome = match?.images
      ? await matchesCodexStartupImages(
          match.images,
          receipt.images,
          match.key,
          progress,
          deadline,
          signal,
        )
      : { kind: "unverified" };
    if (signal?.aborted) return null;
    let lastTargetStat = target?.observed;
    const inventoryUnchanged = () =>
      realpathSync(sessionsDir) === canonicalRoot &&
      sameCodexRolloutStat(lstatSync(sessionsDir), rootStat) &&
      codexStartupInventoryUnchanged(discovery.directories, snapshots, target?.path);
    function revalidate(): boolean {
      try {
        if (signal?.aborted || !inventoryUnchanged()) return false;
        if (!target || !lastTargetStat) return true;
        const {
          path,
          handle: { fd },
        } = target;
        const allowsAppend = receipt.boundary === "input_received" && outcome.kind === "confirmed";
        const follows = (prior: Stats, next: Stats) =>
          sameCodexRolloutStat(next, prior) ||
          (allowsAppend &&
            next.isFile() &&
            sameCodexRolloutFile(next, prior) &&
            next.size > prior.size);
        const sample = (prior: Stats): Stats | null => {
          const held = fstatSync(fd);
          const pathname = lstatSync(path);
          return follows(prior, held) && follows(held, pathname) ? pathname : null;
        };
        let observed = sample(lastTargetStat);
        if (!observed) return false;
        if (sameCodexRolloutStat(observed, lastTargetStat)) return true;
        if (!match) return false;
        // Retry once if only append growth races the bounded descriptor read.
        for (let attempt = 0; attempt < 2; attempt++) {
          if (
            hashCodexRolloutPrefix(fd, match.extent, expired) !== match.digest ||
            !inventoryUnchanged() ||
            expired()
          )
            return false;
          const latest = sample(observed);
          if (!latest) return false;
          if (sameCodexRolloutStat(latest, observed)) {
            lastTargetStat = latest;
            return true;
          }
          observed = latest;
        }
        return false;
      } catch {
        return false;
      }
    }
    retained = true;
    return { outcome, revalidate, close };
  } catch {
    return null;
  } finally {
    if (!retained) await close();
  }
}

export async function hasCodexStartupReceipt(
  sessionsDir: string,
  receipt: CodexStartupReceipt,
  signal?: AbortSignal,
): Promise<boolean> {
  const pass = await scanCodexStartupReceipt(sessionsDir, receipt, signal);
  if (!pass) return false;
  try {
    return pass.outcome.kind === "confirmed" && pass.revalidate();
  } finally {
    await pass.close();
  }
}

export async function hasOwnedCodexSubmitAckBaseline(
  sessionsDir: string,
  offsets: Record<string, number>,
  scope: CodexSubmitAckScope,
): Promise<boolean> {
  for (const filePath of await collectJsonlFiles(sessionsDir)) {
    try {
      const rollout = await openOwnedCodexRollout(
        sessionsDir,
        filePath,
        offsets[filePath] ?? 0,
        scope,
      );
      if (!rollout) continue;
      try {
        if (await codexRolloutUnchanged(filePath, rollout.handle, rollout.observed)) return true;
      } finally {
        await rollout.handle.close().catch(() => {});
      }
    } catch {
      // A missing or unreadable rollout cannot prove ownership.
    }
  }
  return false;
}

export async function scanCodexRolloutForMessage(
  sessionsDir: string,
  messageText: string,
  baseline: RolloutBaseline,
  strict?: CodexSubmitAckScope,
): Promise<{ found: boolean; lastScannedFile: string | null; qualifiedNoMatch?: true }> {
  let files: string[];
  try {
    files = await collectJsonlFiles(sessionsDir);
  } catch {
    return { found: false, lastScannedFile: null };
  }
  let lastScannedFile: string | null = null;
  let qualifiedNoMatch = false;
  const trimmedTarget = messageText.trim();
  for (const filePath of files) {
    lastScannedFile = filePath;
    const offset = baseline.get(filePath) ?? 0;
    let original: FileHandle | undefined;
    try {
      const owned = strict
        ? await openOwnedCodexRollout(sessionsDir, filePath, offset, strict)
        : null;
      if (strict && !owned) continue;
      original = owned?.handle;
      const observed = owned?.observed;
      let found = false;
      if (!observed || observed.size > offset) {
        for await (const rawLine of readRolloutLines(
          filePath,
          offset,
          original && observed ? { handle: original, end: observed.size } : undefined,
        )) {
          const trimmedLine = rawLine.trim();
          if (!trimmedLine) continue;
          const extracted = extractUserTextFromLine(trimmedLine, strict);
          if (
            extracted !== null &&
            (strict ? extracted === messageText : extracted.trim() === trimmedTarget)
          ) {
            found = true;
            if (!strict) break;
          }
        }
      }
      if (strict && !found && baseline.size === 1 && files.length === 1) {
        const currentFiles = await collectJsonlFiles(sessionsDir, 0, true);
        if (currentFiles.length !== 1 || !currentFiles.every((file) => baseline.has(file)))
          continue;
      }
      if (owned && !(await codexRolloutUnchanged(filePath, owned.handle, owned.observed))) continue;
      if (strict && baseline.size === 1 && files.length === 1) qualifiedNoMatch = true;
      if (found) return { found: true, lastScannedFile: filePath };
    } catch {
      // Ignore unreadable files.
    } finally {
      await original?.close().catch(() => {
        // Already closed or inaccessible.
      });
    }
  }
  return {
    found: false,
    lastScannedFile,
    ...(qualifiedNoMatch ? { qualifiedNoMatch: true as const } : {}),
  };
}

export interface CodexRolloutStateRecord {
  state: "working" | "waiting" | "needs_input" | "error";
  timestamp: string;
  timestampMs: number;
  filePath: string;
  reason:
    | "task_started"
    | "function_call"
    | "custom_tool_call"
    | "task_complete"
    | "turn_aborted"
    | "thread_settings_applied"
    | "input_required"
    | "request_user_input";
  turnId?: string;
  callId?: string;
  providerRefused?: true;
  precedingState?: { state: CodexRolloutStateRecord["state"]; timestampMs: number };
}

export interface CodexRolloutReadResult {
  rollout: CodexRolloutStateRecord | null;
  rateLimit: RateLimitDetection | null;
  /** Semantic limit-key occurrence counts across every root rollout file. */
  rateLimitOrdinals?: Record<string, number>;
  rateLimitObservedAtMs?: number;
  /** Timestamp of the newest parseable rollout line of any kind. */
  lastProgressMs?: number;
  threadId?: string;
  isSubagent?: boolean;
  model?: string;
  tokenUsage?: ProviderTokenUsageSample;
  tokenUsages?: ProviderTokenUsageSample[];
}

interface CodexRolloutCandidate {
  result: CodexRolloutReadResult;
  mtimeMs: number;
}

interface CodexRolloutFileFingerprint {
  ino: number;
  mtimeMs: number;
  size: number;
}

type CodexRolloutStateLine = Omit<CodexRolloutStateRecord, "filePath">;

// Everything a result needs, folded line by line in file order. A fold held by
// a reader entry is never mutated: an append clones it first.
interface CodexRolloutFold {
  meta?: { generationId: string; threadId: string; isSubagent: boolean; replayBeforeMs?: number };
  // Every output call_id in the file, never pruned: a later call may reuse one.
  matchedCallIds: Set<string>;
  // State records since the newest anchor (non-TSA, no callId). Nothing older
  // can reach the result, so the tail stays one turn long.
  stateTail: CodexRolloutStateLine[];
  rateLimit: RateLimitDetection | null;
  rateLimitCounts: Record<string, number>;
  activeRateLimitKey?: string;
  rateLimitObservedAtMs?: number;
  quotaDigest: Hash;
  hardLimitTurnId?: string;
  lastProgressMs?: number;
  model?: string;
  token: {
    previous?: CodexTokenUsageSnapshot;
    accumulated?: CodexTokenUsageSnapshot;
    observedAtMs?: number;
    overflowed: boolean;
  };
}

interface CodexJsonlCursor<F> extends CodexRolloutFileFingerprint {
  // Bytes folded so far; can trail `size` when the file ends mid-line.
  offset: number;
  prefixHash: string;
  // Hash of the PREFIX_VERIFY_BYTES before `offset`, to detect an in-place rewrite.
  tailHash: string;
  tail: Buffer;
  fold: F;
}

interface CodexRolloutFileEntry extends CodexJsonlCursor<CodexRolloutFold> {
  candidate: CodexRolloutCandidate | null;
}

export interface CodexRolloutReaderState {
  files: Map<string, CodexRolloutFileEntry>;
}

// Rollouts reach 100+ MB and every session's reader is cold at daemon boot.
export const CODEX_ROLLOUT_READ_MAX_CONCURRENCY = 4;
const codexRolloutReadGate = createConcurrencyGate(CODEX_ROLLOUT_READ_MAX_CONCURRENCY);
const codexRolloutReaderQueues = new WeakMap<CodexRolloutReaderState, Promise<void>>();

function readRolloutString(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function codexRolloutStateRecord(
  state: CodexRolloutStateRecord["state"],
  timestamp: string,
  timestampMs: number,
  reason: CodexRolloutStateRecord["reason"],
  turnId?: string,
  callId?: string,
): Omit<CodexRolloutStateRecord, "filePath"> {
  return {
    state,
    timestamp,
    timestampMs,
    reason,
    ...(turnId ? { turnId } : {}),
    ...(callId ? { callId } : {}),
  };
}

function extractCodexTurnContextModel(parsed: Record<string, unknown>): string | undefined {
  if (parsed["type"] !== "turn_context") {
    return undefined;
  }
  const payload = parsed["payload"];
  if (!isRecord(payload)) {
    return undefined;
  }
  return readRolloutString(payload["model"]);
}

function extractCodexRolloutStateLine(
  parsed: Record<string, unknown>,
): Omit<CodexRolloutStateRecord, "filePath"> | null {
  const timestamp = typeof parsed["timestamp"] === "string" ? parsed["timestamp"] : null;
  if (!timestamp) {
    return null;
  }
  const timestampMs = Date.parse(timestamp);
  if (!Number.isFinite(timestampMs)) {
    return null;
  }
  const type = parsed["type"];
  const payload = parsed["payload"];
  if (!isRecord(payload)) {
    return null;
  }

  if (type === "event_msg") {
    const payloadType = payload["type"];
    if (payloadType === "task_started") {
      const turnId = readRolloutString(payload["turn_id"]) ?? readRolloutString(payload["turnId"]);
      return codexRolloutStateRecord("working", timestamp, timestampMs, "task_started", turnId);
    }
    if (payloadType === "task_complete") {
      const turnId = readRolloutString(payload["turn_id"]) ?? readRolloutString(payload["turnId"]);
      const error = payload["error"];
      const message = isRecord(error) ? error["message"] : undefined;
      const refusal =
        isRecord(error) &&
        (error["codex_error_info"] === "cyber_policy" ||
          (typeof message === "string" &&
            /^This content can['’]t be shown\.\s+We take extra care with some cybersecurity requests\b/.test(
              message.trimStart(),
            )));
      return {
        ...codexRolloutStateRecord(
          refusal ? "error" : "waiting",
          timestamp,
          timestampMs,
          "task_complete",
          turnId,
        ),
        ...(refusal ? { providerRefused: true as const } : {}),
      };
    }
    if (payloadType === "turn_aborted" && payload["reason"] === "interrupted") {
      const turnId = readRolloutString(payload["turn_id"]) ?? readRolloutString(payload["turnId"]);
      return codexRolloutStateRecord("waiting", timestamp, timestampMs, "turn_aborted", turnId);
    }
    // This event also occurs inside active turns. The caller may treat it as
    // resume-ready only when it crosses the recorded restore generation.
    if (payloadType === "thread_settings_applied") {
      return codexRolloutStateRecord("working", timestamp, timestampMs, "thread_settings_applied");
    }
    if (payloadType === "input_required") {
      const turnId = readRolloutString(payload["turn_id"]) ?? readRolloutString(payload["turnId"]);
      return codexRolloutStateRecord(
        "needs_input",
        timestamp,
        timestampMs,
        "input_required",
        turnId,
      );
    }
  }

  const payloadType = payload["type"];
  const payloadName = payload["name"];
  if (
    type === "response_item" &&
    (payloadType === "function_call" || payloadType === "custom_tool_call") &&
    payloadName === "request_user_input"
  ) {
    const turnId = readRolloutString(parsed["turn_id"]) ?? readRolloutString(payload["turn_id"]);
    return codexRolloutStateRecord(
      "needs_input",
      timestamp,
      timestampMs,
      "request_user_input",
      turnId,
    );
  }
  if (
    type === "response_item" &&
    (payloadType === "function_call" || payloadType === "custom_tool_call")
  ) {
    const turnId = readRolloutString(parsed["turn_id"]) ?? readRolloutString(payload["turn_id"]);
    const callId = readRolloutString(payload["call_id"]);
    return codexRolloutStateRecord("working", timestamp, timestampMs, payloadType, turnId, callId);
  }

  return null;
}

function updateCodexRolloutState(
  current: CodexRolloutStateRecord | null,
  state: Omit<CodexRolloutStateRecord, "filePath"> | null,
  filePath: string,
): CodexRolloutStateRecord | null {
  if (!state) return current;
  if (!current) return { ...state, filePath };
  if (
    current.reason !== "thread_settings_applied" ||
    current.precedingState ||
    state.reason === "thread_settings_applied"
  )
    return current;
  return {
    ...current,
    state: state.state,
    precedingState: { state: state.state, timestampMs: state.timestampMs },
  };
}

function readMatchedToolCallId(parsed: Record<string, unknown>): string | undefined {
  if (parsed["type"] !== "response_item") return undefined;
  const payload = parsed["payload"];
  if (!isRecord(payload)) return undefined;
  const payloadType = payload["type"];
  if (payloadType !== "function_call_output" && payloadType !== "custom_tool_call_output") {
    return undefined;
  }
  return readRolloutString(payload["call_id"]);
}

function extractCodexRateLimitsLine(parsed: Record<string, unknown>): unknown {
  if (parsed["type"] !== "event_msg") {
    return null;
  }
  const payload = parsed["payload"];
  if (!isRecord(payload) || payload["type"] !== "token_count") {
    return null;
  }
  return payload["rate_limits"];
}

interface CodexTokenUsageSnapshot {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheReadInputTokens?: number;
  cacheWriteInputTokens?: number;
  reasoningOutputTokens?: number;
}

interface CodexTokenUsageEvent {
  total: CodexTokenUsageSnapshot;
  last?: CodexTokenUsageSnapshot;
  observedAtMs: number;
}

function extractCodexTokenUsageLine(
  parsed: Record<string, unknown>,
): CodexTokenUsageEvent | undefined {
  if (parsed["type"] !== "event_msg") return undefined;
  const payload = parsed["payload"];
  if (!isRecord(payload) || payload["type"] !== "token_count") return undefined;
  const info = payload["info"];
  if (!isRecord(info)) return undefined;
  const timestamp = parsed["timestamp"];
  const observedAtMs = typeof timestamp === "string" ? Date.parse(timestamp) : NaN;
  const total = readCodexTokenUsageSnapshot(info["total_token_usage"]);
  if (!total || !Number.isFinite(observedAtMs)) return undefined;
  const last = readCodexTokenUsageSnapshot(info["last_token_usage"]);
  return { total, ...(last ? { last } : {}), observedAtMs };
}

function readCodexTokenUsageSnapshot(value: unknown): CodexTokenUsageSnapshot | null {
  if (!isRecord(value)) return null;
  const inputTokens = readTokenUsageNumber(value, ["input_tokens", "prompt_tokens"]);
  const outputTokens = readTokenUsageNumber(value, ["output_tokens", "completion_tokens"]);
  const totalTokens = readTokenUsageNumber(value, ["total_tokens"]);
  const cacheReadInputTokens = readTokenUsageNumber(value, [
    "cached_input_tokens",
    "cache_read_input_tokens",
    "cached_tokens",
  ]);
  const cacheWriteInputTokens = readTokenUsageNumber(value, [
    "cache_write_input_tokens",
    "cache_creation_input_tokens",
  ]);
  const reasoningOutputTokens = readTokenUsageNumber(value, [
    "reasoning_output_tokens",
    "reasoning_tokens",
  ]);
  if (
    inputTokens === null ||
    inputTokens === undefined ||
    outputTokens === null ||
    outputTokens === undefined ||
    totalTokens === null ||
    totalTokens === undefined ||
    cacheReadInputTokens === null ||
    cacheWriteInputTokens === null ||
    reasoningOutputTokens === null ||
    totalTokens !== inputTokens + outputTokens ||
    (cacheReadInputTokens ?? 0) + (cacheWriteInputTokens ?? 0) > inputTokens ||
    (reasoningOutputTokens !== undefined && reasoningOutputTokens > outputTokens)
  ) {
    return null;
  }
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(cacheReadInputTokens !== undefined ? { cacheReadInputTokens } : {}),
    ...(cacheWriteInputTokens !== undefined ? { cacheWriteInputTokens } : {}),
    ...(reasoningOutputTokens !== undefined ? { reasoningOutputTokens } : {}),
  };
}

function readTokenUsageNumber(
  record: Record<string, unknown>,
  keys: readonly string[],
): number | null | undefined {
  let result: number | undefined;
  for (const key of keys) {
    const value = record[key];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      return null;
    }
    if (result !== undefined && result !== value) {
      return null;
    }
    result = value;
  }
  return result;
}

const CODEX_OPTIONAL_USAGE_COMPONENTS = [
  "cacheReadInputTokens",
  "cacheWriteInputTokens",
  "reasoningOutputTokens",
] as const;

function codexUsageReset(
  current: CodexTokenUsageSnapshot,
  previous: CodexTokenUsageSnapshot,
): boolean {
  if (
    current.inputTokens < previous.inputTokens ||
    current.outputTokens < previous.outputTokens ||
    current.totalTokens < previous.totalTokens
  ) {
    return true;
  }
  return CODEX_OPTIONAL_USAGE_COMPONENTS.some(
    (component) =>
      current[component] !== undefined &&
      previous[component] !== undefined &&
      current[component] < previous[component],
  );
}

function subtractCodexUsage(
  current: CodexTokenUsageSnapshot,
  previous?: CodexTokenUsageSnapshot,
): CodexTokenUsageSnapshot {
  return {
    inputTokens: current.inputTokens - (previous?.inputTokens ?? 0),
    outputTokens: current.outputTokens - (previous?.outputTokens ?? 0),
    totalTokens: current.totalTokens - (previous?.totalTokens ?? 0),
    ...Object.fromEntries(
      CODEX_OPTIONAL_USAGE_COMPONENTS.flatMap((component) => {
        const value = current[component];
        const prior = previous?.[component];
        return value !== undefined && (previous === undefined || prior !== undefined)
          ? [[component, value - (prior ?? 0)]]
          : [];
      }),
    ),
  };
}

function addCodexUsage(
  accumulated: CodexTokenUsageSnapshot | undefined,
  delta: CodexTokenUsageSnapshot,
): CodexTokenUsageSnapshot | undefined {
  const inputTokens = (accumulated?.inputTokens ?? 0) + delta.inputTokens;
  const outputTokens = (accumulated?.outputTokens ?? 0) + delta.outputTokens;
  const totalTokens = (accumulated?.totalTokens ?? 0) + delta.totalTokens;
  if (![inputTokens, outputTokens, totalTokens].every(Number.isSafeInteger)) return undefined;
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...Object.fromEntries(
      CODEX_OPTIONAL_USAGE_COMPONENTS.flatMap((component) => {
        if (
          delta[component] === undefined ||
          (accumulated && accumulated[component] === undefined)
        ) {
          return [];
        }
        const value = (accumulated?.[component] ?? 0) + delta[component];
        return Number.isSafeInteger(value) ? [[component, value]] : [];
      }),
    ),
  };
}

function foldCodexTokenUsage(fold: CodexRolloutFold, parsed: Record<string, unknown>): void {
  const token = fold.token;
  if (token.overflowed) return;
  const event = extractCodexTokenUsageLine(parsed);
  if (!event) return;
  const reset = token.previous !== undefined && codexUsageReset(event.total, token.previous);
  const delta = reset ? event.last : subtractCodexUsage(event.total, token.previous);
  token.previous = event.total;
  if (event.observedAtMs < (fold.meta?.replayBeforeMs ?? -Infinity) || !delta) return;
  const accumulated = addCodexUsage(token.accumulated, delta);
  if (!accumulated) {
    token.overflowed = true;
    return;
  }
  token.accumulated = accumulated;
  token.observedAtMs = event.observedAtMs;
}

function newCodexRolloutFold(): CodexRolloutFold {
  return {
    matchedCallIds: new Set(),
    stateTail: [],
    rateLimit: null,
    rateLimitCounts: {},
    quotaDigest: createHash("sha256"),
    token: { overflowed: false },
  };
}

function cloneCodexRolloutFold(fold: CodexRolloutFold): CodexRolloutFold {
  return {
    ...fold,
    matchedCallIds: new Set(fold.matchedCallIds),
    stateTail: fold.stateTail.slice(),
    rateLimitCounts: { ...fold.rateLimitCounts },
    quotaDigest: fold.quotaDigest.copy(),
    token: { ...fold.token },
  };
}

function foldCodexSessionMeta(fold: CodexRolloutFold, parsed: Record<string, unknown>): void {
  if (fold.meta || parsed["type"] !== "session_meta") return;
  const payload = parsed["payload"];
  if (!isRecord(payload) || typeof payload["id"] !== "string" || !payload["id"]) return;
  const source = payload["source"];
  const subagent = isRecord(source) ? source["subagent"] : undefined;
  const threadSpawn = isRecord(subagent) ? subagent["thread_spawn"] : undefined;
  const isSubagent = isRecord(threadSpawn) && typeof threadSpawn["parent_thread_id"] === "string";
  const timestamp =
    typeof payload["timestamp"] === "string" ? payload["timestamp"] : parsed["timestamp"];
  const timestampMs = typeof timestamp === "string" ? Date.parse(timestamp) : NaN;
  fold.meta = {
    generationId: `codex:${payload["id"]}`,
    threadId: payload["id"],
    isSubagent,
    ...(isSubagent && Number.isFinite(timestampMs) ? { replayBeforeMs: timestampMs } : {}),
  };
}

function observeCodexRateLimit(fold: CodexRolloutFold, rawLine: string): void {
  fold.quotaDigest.update(`${Buffer.byteLength(rawLine, "utf8")}:`);
  fold.quotaDigest.update(rawLine, "utf8");
  fold.rateLimitObservedAtMs = Math.max(Date.now(), fold.rateLimitObservedAtMs ?? -Infinity);
}

function codexLimitTimestamp(parsed: Record<string, unknown>): number | null {
  const raw = parsed["timestamp"];
  if (typeof raw !== "string") return null;
  const timestamp = Date.parse(raw);
  return Number.isFinite(timestamp) ? timestamp : null;
}

function codexLimitKey(parts: readonly unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function countCodexLimit(fold: CodexRolloutFold, key: string): void {
  fold.rateLimitCounts[key] = (fold.rateLimitCounts[key] ?? 0) + 1;
  fold.activeRateLimitKey = key;
}

function codexQuotaLimitKey(
  parsed: Record<string, unknown>,
  rateLimits: Record<string, unknown>,
  detection: RateLimitDetection,
): string {
  const reachedType = rateLimits["rate_limit_reached_type"];
  const credits = rateLimits["credits"];
  const primary = rateLimits["primary"];
  const secondary = rateLimits["secondary"];
  const window = (value: unknown): readonly unknown[] | null =>
    isRecord(value) && typeof value["used_percent"] === "number" && value["used_percent"] >= 100
      ? [value["used_percent"], value["resets_at"] ?? null]
      : null;
  // Fixed tuple order projects only fields that identify this limit. Unrelated
  // rollout metadata and object-key reordering during resume heal are ignored.
  return codexLimitKey([
    "quota",
    detection.reason,
    typeof reachedType === "string" ? reachedType : null,
    window(primary),
    window(secondary),
    isRecord(credits) && credits["has_credits"] === false ? false : null,
    codexLimitTimestamp(parsed),
  ]);
}

function foldCodexRolloutLine(
  fold: CodexRolloutFold,
  parsed: Record<string, unknown>,
  rawLine: string,
): void {
  foldCodexSessionMeta(fold, parsed);
  const matchedCallId = readMatchedToolCallId(parsed);
  if (matchedCallId) fold.matchedCallIds.add(matchedCallId);
  const state = extractCodexRolloutStateLine(parsed);
  if (state) {
    if (state.reason !== "thread_settings_applied" && !state.callId) fold.stateTail = [state];
    else fold.stateTail.push(state);
  }
  if (state?.reason === "task_started") {
    if (fold.hardLimitTurnId !== undefined && state.turnId !== fold.hardLimitTurnId) {
      delete fold.hardLimitTurnId;
      fold.rateLimit = { limited: false, reason: "" };
      delete fold.activeRateLimitKey;
      observeCodexRateLimit(fold, rawLine);
    }
  } else if (state?.reason === "task_complete") {
    const payload = parsed["payload"];
    const error = isRecord(payload) ? payload["error"] : undefined;
    if (isRecord(error) && error["codex_error_info"] === "usage_limit_exceeded") {
      fold.hardLimitTurnId = state.turnId ?? "";
      fold.rateLimit = { limited: true, reason: "codex usage_limit_exceeded" };
      countCodexLimit(fold, codexLimitKey(["usage_limit_exceeded", codexLimitTimestamp(parsed)]));
      observeCodexRateLimit(fold, rawLine);
    } else if (error === null || error === undefined) {
      delete fold.hardLimitTurnId;
      fold.rateLimit = { limited: false, reason: "" };
      delete fold.activeRateLimitKey;
      observeCodexRateLimit(fold, rawLine);
    }
  }
  const rateLimits = extractCodexRateLimitsLine(parsed);
  const detection = detectCodexRateLimit(rateLimits);
  if (detection && fold.hardLimitTurnId === undefined) {
    fold.rateLimit = detection;
    if (detection.limited && isRecord(rateLimits))
      countCodexLimit(fold, codexQuotaLimitKey(parsed, rateLimits, detection));
    else delete fold.activeRateLimitKey;
    observeCodexRateLimit(fold, rawLine);
  }
  const model = extractCodexTurnContextModel(parsed);
  if (model !== undefined) fold.model = model;
  if (typeof parsed["timestamp"] === "string") {
    const lineMs = Date.parse(parsed["timestamp"]);
    if (Number.isFinite(lineMs)) fold.lastProgressMs = lineMs;
  }
  foldCodexTokenUsage(fold, parsed);
}

function finalizeCodexRolloutFold(
  fold: CodexRolloutFold,
  filePath: string,
  sourcePath: string,
): CodexRolloutReadResult {
  let rollout: CodexRolloutStateRecord | null = null;
  for (let index = fold.stateTail.length - 1; index >= 0; index -= 1) {
    const state = fold.stateTail[index];
    if (!state || (state.callId && fold.matchedCallIds.has(state.callId))) continue;
    rollout = updateCodexRolloutState(rollout, state, filePath);
  }
  const { meta, token } = fold;
  const tokenUsage: ProviderTokenUsageSample | undefined =
    meta && !token.overflowed && token.accumulated && token.observedAtMs !== undefined
      ? {
          provider: "codex",
          generationId: meta.generationId,
          ...token.accumulated,
          observedAtMs: token.observedAtMs,
        }
      : undefined;
  return {
    rollout,
    rateLimit:
      fold.rateLimit?.limited && fold.activeRateLimitKey
        ? {
            ...fold.rateLimit,
            source: {
              filePath: sourcePath,
              key: JSON.stringify([sourcePath, fold.activeRateLimitKey]),
              ordinal: fold.rateLimitCounts[fold.activeRateLimitKey] ?? 0,
            },
          }
        : fold.rateLimit,
    ...(fold.rateLimitObservedAtMs !== undefined
      ? { rateLimitObservedAtMs: fold.rateLimitObservedAtMs }
      : {}),
    ...(fold.lastProgressMs !== undefined ? { lastProgressMs: fold.lastProgressMs } : {}),
    ...(meta ? { threadId: meta.threadId } : {}),
    ...(meta?.isSubagent ? { isSubagent: true } : {}),
    ...(fold.model ? { model: fold.model } : {}),
    ...(tokenUsage ? { tokenUsage } : {}),
  };
}

// Verify raw history without parsing it again; include the old tail in this pass.
async function readCodexRolloutPrefix(
  filePath: string,
  endOffset: number,
): Promise<{ hash: Hash; tailHash: string } | null> {
  let fd: Awaited<ReturnType<typeof open>> | null = null;
  try {
    const hash = createHash("sha256");
    let tail: Buffer = Buffer.alloc(0);
    if (endOffset > 0) {
      fd = await open(filePath, "r");
      let position = 0;
      while (position < endOffset) {
        const length = Math.min(SCAN_CHUNK_BYTES, endOffset - position);
        const buffer = Buffer.alloc(length);
        const { bytesRead } = await fd.read(buffer, 0, length, position);
        if (bytesRead === 0) return null;
        const bytes = buffer.subarray(0, bytesRead);
        hash.update(bytes);
        tail = Buffer.from(
          Buffer.concat([tail, bytes.subarray(-PREFIX_VERIFY_BYTES)]).subarray(
            -PREFIX_VERIFY_BYTES,
          ),
        );
        position += bytesRead;
      }
    }
    return { hash, tailHash: hashHistoryTail(tail) };
  } catch {
    return null;
  } finally {
    await fd?.close();
  }
}

interface CodexLineFolder<F> {
  start: () => F;
  // Copy of a cached fold to append to; the cached one is never mutated.
  resume: (fold: F) => F;
  line: (fold: F, parsed: Record<string, unknown>, rawLine: string) => void;
}

// One gate slot covers prefix verification and the scan, so concurrent opens
// never exceed CODEX_ROLLOUT_READ_MAX_CONCURRENCY. Resumes from `cached` only
// when the verified prefix is unchanged, else folds the whole file. Null: read
// failed. `cursor` is null without a fingerprint.
async function foldCodexJsonlFile<F>(
  filePath: string,
  fingerprint: CodexRolloutFileFingerprint | null,
  cached: CodexJsonlCursor<F> | undefined,
  folder: CodexLineFolder<F>,
): Promise<{ fold: F; cursor: CodexJsonlCursor<F> | null } | null> {
  return codexRolloutReadGate.run(async () => {
    let fold = folder.start();
    let offset = 0;
    let previousTail: Buffer = Buffer.alloc(0);
    let prefixHasher = createHash("sha256");
    if (
      fingerprint &&
      cached &&
      cached.ino === fingerprint.ino &&
      fingerprint.size > cached.size &&
      fingerprint.size >= cached.offset
    ) {
      const verified = await readCodexRolloutPrefix(filePath, cached.offset);
      if (
        verified &&
        verified.tailHash === cached.tailHash &&
        verified.hash.copy().digest("hex") === cached.prefixHash
      ) {
        fold = folder.resume(cached.fold);
        offset = cached.offset;
        previousTail = cached.tail;
        prefixHasher = verified.hash;
      }
    }
    const scan = await scanJsonlLines(
      filePath,
      offset,
      (line) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          return false;
        }
        if (isRecord(parsed)) folder.line(fold, parsed, line);
        return true;
      },
      fingerprint?.size,
      (bytes) => prefixHasher.update(bytes),
    );
    if (!scan) return null;
    if (!fingerprint) return { fold, cursor: null };
    const tail = Buffer.from(
      Buffer.concat([previousTail, scan.tail]).subarray(-PREFIX_VERIFY_BYTES),
    );
    return {
      fold,
      cursor: {
        ...fingerprint,
        offset: offset + scan.consumedBytes,
        prefixHash: prefixHasher.digest("hex"),
        tailHash: hashHistoryTail(tail),
        tail,
        fold,
      },
    };
  });
}

// Null: read failed, entry dropped.
async function readCodexRolloutFile(
  filePath: string,
  sourcePath: string,
  fingerprint: CodexRolloutFileFingerprint | null,
  cached: CodexRolloutFileEntry | undefined,
): Promise<{
  candidate: CodexRolloutCandidate | null;
  fold: CodexRolloutFold;
  entry?: CodexRolloutFileEntry;
} | null> {
  const read = await foldCodexJsonlFile(filePath, fingerprint, cached, {
    start: newCodexRolloutFold,
    resume: cloneCodexRolloutFold,
    line: foldCodexRolloutLine,
  });
  if (!read) return null;
  if (cached?.fold.rateLimitObservedAtMs !== undefined) {
    const oldThreadId = cached.fold.meta?.threadId;
    const newThreadId = read.fold.meta?.threadId;
    const sameIdentity =
      oldThreadId && newThreadId
        ? oldThreadId === newThreadId
        : !oldThreadId && !newThreadId && fingerprint && cached.ino === fingerprint.ino;
    if (
      sameIdentity &&
      cached.fold.quotaDigest.copy().digest("hex") === read.fold.quotaDigest.copy().digest("hex")
    ) {
      read.fold.rateLimitObservedAtMs = cached.fold.rateLimitObservedAtMs;
    }
  }
  const result = finalizeCodexRolloutFold(read.fold, filePath, sourcePath);
  const candidate =
    !result.rollout && !result.rateLimit && !result.model && !result.tokenUsage
      ? null
      : { result, mtimeMs: fingerprint?.mtimeMs ?? 0 };
  return {
    candidate,
    fold: read.fold,
    ...(read.cursor ? { entry: { ...read.cursor, candidate } } : {}),
  };
}

export async function readCodexRolloutState(
  sessionsDir: string,
  reader?: CodexRolloutReaderState,
  rootThreadId?: string,
): Promise<CodexRolloutReadResult> {
  if (!reader) return readCodexRolloutStateSnapshot(sessionsDir, reader, rootThreadId);
  // Serialize collection, stat, and cache publication together. Queued callers
  // see both the preceding scan's cache and any append made while it ran.
  const previous = codexRolloutReaderQueues.get(reader);
  let complete!: () => void;
  const completed = new Promise<void>((resolve) => {
    complete = resolve;
  });
  codexRolloutReaderQueues.set(reader, completed);
  await previous;
  try {
    return await readCodexRolloutStateSnapshot(sessionsDir, reader, rootThreadId);
  } finally {
    complete();
    if (codexRolloutReaderQueues.get(reader) === completed) {
      codexRolloutReaderQueues.delete(reader);
    }
  }
}

async function readCodexRolloutStateSnapshot(
  sessionsDir: string,
  reader: CodexRolloutReaderState | undefined,
  rootThreadId: string | undefined,
): Promise<CodexRolloutReadResult> {
  let files: string[];
  try {
    files = await collectJsonlFiles(sessionsDir);
  } catch {
    return { rollout: null, rateLimit: null };
  }
  // The `codex resume` poison-id heal step rewrites every rollout file at ~the
  // same instant, so filesystem mtime stops reflecting content recency. Rank by
  // the newest in-content state timestamp instead (heal preserves those), and
  // keep mtime only as a deterministic tie-breaker.
  const nextFiles = new Map<string, CodexRolloutFileEntry>();
  const observedFolds = new Map<string, CodexRolloutFold>();
  const candidates = await Promise.all(
    files.map(async (filePath) => {
      let fingerprint: CodexRolloutFileFingerprint | null = null;
      try {
        const fileStat = await stat(filePath);
        fingerprint = { ino: fileStat.ino, mtimeMs: fileStat.mtimeMs, size: fileStat.size };
      } catch {
        // Preserve the existing best-effort read below for a stat/read race.
      }
      const cached = reader?.files.get(filePath);
      if (
        fingerprint &&
        cached?.ino === fingerprint.ino &&
        cached.mtimeMs === fingerprint.mtimeMs &&
        cached.size === fingerprint.size
      ) {
        nextFiles.set(filePath, cached);
        observedFolds.set(filePath, cached.fold);
        return cached.candidate;
      }
      const read = await readCodexRolloutFile(
        filePath,
        relative(sessionsDir, filePath),
        fingerprint,
        cached,
      );
      if (!read) return null;
      observedFolds.set(filePath, read.fold);
      if (read.entry) nextFiles.set(filePath, read.entry);
      return read.candidate;
    }),
  );
  if (reader) reader.files = nextFiles;
  const rateLimitOrdinals: Record<string, number> = {};
  for (const [filePath, fold] of observedFolds) {
    const meta = fold.meta;
    if (rootThreadId ? meta?.threadId !== rootThreadId : meta?.isSubagent === true) continue;
    const sourcePath = relative(sessionsDir, filePath);
    // Keep an empty-root boundary so pane-only clears still require a readable source.
    rateLimitOrdinals[sourcePath] = 0;
    for (const [key, count] of Object.entries(fold.rateLimitCounts))
      rateLimitOrdinals[JSON.stringify([sourcePath, key])] = count;
  }
  const existing = candidates.filter(
    (candidate): candidate is CodexRolloutCandidate => candidate !== null,
  );
  if (existing.length === 0) {
    return { rollout: null, rateLimit: null, rateLimitOrdinals };
  }
  // A just-started rollout file can carry a `turn_context` model before it has
  // any state or rate-limit line, so it loses both selections below. Rank the
  // model on its own to keep the live model available from the first turn.
  const rootCandidates = existing.filter((candidate) =>
    rootThreadId
      ? candidate.result.threadId === rootThreadId
      : candidate.result.isSubagent !== true,
  );
  const model = rootCandidates
    .filter((candidate) => candidate.result.model)
    .reduce<CodexRolloutCandidate | null>(
      (left, right) => (left === null || right.mtimeMs > left.mtimeMs ? right : left),
      null,
    )?.result.model;
  const newestTokenUsage = existing
    .filter((candidate) => candidate.result.tokenUsage)
    .reduce<CodexRolloutCandidate | null>((left, right) => {
      if (left === null) return right;
      const leftTs = left.result.tokenUsage?.observedAtMs ?? 0;
      const rightTs = right.result.tokenUsage?.observedAtMs ?? 0;
      return rightTs > leftTs || (rightTs === leftTs && right.mtimeMs > left.mtimeMs)
        ? right
        : left;
    }, null)?.result.tokenUsage;
  const tokenUsages = existing.flatMap((candidate) =>
    candidate.result.tokenUsage ? [candidate.result.tokenUsage] : [],
  );
  const stateful = rootCandidates.filter(
    (candidate) => candidate.result.rollout !== null || candidate.result.rateLimit !== null,
  );
  const withRollout = stateful.filter((candidate) => candidate.result.rollout !== null);
  if (withRollout.length > 0) {
    const best = withRollout.reduce((left, right) => {
      const leftTs = left.result.rollout?.timestampMs ?? 0;
      const rightTs = right.result.rollout?.timestampMs ?? 0;
      if (rightTs !== leftTs) {
        return rightTs > leftTs ? right : left;
      }
      return right.mtimeMs > left.mtimeMs ? right : left;
    });
    const tokenUsage = best.result.tokenUsage ?? newestTokenUsage;
    return {
      ...best.result,
      rateLimitOrdinals,
      ...(model ? { model } : {}),
      ...(tokenUsage ? { tokenUsage } : {}),
      ...(tokenUsages.length > 0 ? { tokenUsages } : {}),
    };
  }
  const newestByMtime = stateful.reduce<CodexRolloutCandidate | null>(
    (left, right) => (left === null || right.mtimeMs > left.mtimeMs ? right : left),
    null,
  );
  return {
    rollout: null,
    rateLimit: newestByMtime?.result.rateLimit ?? null,
    rateLimitOrdinals,
    ...(newestByMtime?.result.rateLimitObservedAtMs !== undefined
      ? { rateLimitObservedAtMs: newestByMtime.result.rateLimitObservedAtMs }
      : {}),
    ...(model ? { model } : {}),
    ...(newestTokenUsage ? { tokenUsage: newestTokenUsage } : {}),
    ...(tokenUsages.length > 0 ? { tokenUsages } : {}),
  };
}

// ── Transcript entries (unified message/tool/question timeline) ──────

interface CodexReasoningSummaryItem {
  type?: string;
  text?: string;
}

function extractCodexReasoningText(summary: unknown): string {
  if (!Array.isArray(summary)) {
    return "";
  }
  return summary
    .filter(
      (item): item is CodexReasoningSummaryItem =>
        isRecord(item) && typeof item["text"] === "string" && item["text"].trim() !== "",
    )
    .map((item) => (item.text as string).trim())
    .join("\n");
}

/** input_required questions carry the same `{header, question}` shape AskUserQuestion does. */
function extractCodexQuestionText(payload: Record<string, unknown>): {
  header: string;
  prompt: string;
} {
  const questionsValue = payload["questions"];
  if (Array.isArray(questionsValue) && questionsValue.length > 0 && isRecord(questionsValue[0])) {
    const first = questionsValue[0];
    return {
      header: typeof first["header"] === "string" ? first["header"] : "",
      prompt: typeof first["question"] === "string" ? first["question"] : "",
    };
  }
  return { header: "", prompt: "" };
}

/**
 * Full transcript in file-line order: user/assistant messages, reasoning summaries,
 * function_call tool invocations (paired with their output by call_id), and
 * request_user_input/input_required prompts. Question option payload shape is
 * unverified in production data, so options are always omitted here.
 */
export async function readCodexTranscriptEntries(
  sessionsDir: string,
  threadId?: string,
): Promise<TranscriptEntry[] | null> {
  const filePath = threadId
    ? await findCodexThreadRolloutFile(sessionsDir, threadId)
    : await findLatestCodexSessionFile({ sessionRootDir: sessionsDir });
  if (!filePath) {
    return null;
  }
  const read = await foldCodexJsonlFile(
    filePath,
    null,
    undefined,
    codexTranscriptFolder(Number.POSITIVE_INFINITY),
  );
  return read?.fold.entries ?? null;
}

// Tool entries are the only ones a later line can change: an output line for
// their call_id fills `output`. Entries are replaced, never mutated, so a
// published window stays valid.
function codexToolEntry(
  name: string,
  callId: string | undefined,
  inputSummary: string | undefined,
  ts: { timestampMs: number } | Record<string, never>,
  output: string | undefined,
): TranscriptEntry {
  return {
    kind: "tool",
    name,
    ...(callId ? { callId } : {}),
    ...(inputSummary ? { inputSummary } : {}),
    ...(output ? { output } : {}),
    ...ts,
  };
}

interface CodexTranscriptFold {
  // MAX_RETAINED_CONVERSATION_ENTRIES, or Infinity for a full read.
  limit: number;
  // Newest entries, oldest first; at most `limit` once a pass finishes.
  entries: TranscriptEntry[];
  // Entries ever produced from this file.
  totalEntries: number;
  // Last non-empty output per call_id; after a pass only ids of retained tool entries.
  outputs: Map<string, string>;
  // call_id -> indexes into `entries` of its tool entries.
  toolOrdinals: Map<string, number[]>;
  // Every call_id that ever had an output, never pruned: a call whose output was
  // pruned from `outputs` cannot be resolved without a full read.
  outputCallIds: Set<string>;
  needsFullRead: boolean;
}

function newCodexTranscriptFold(limit: number): CodexTranscriptFold {
  return {
    limit,
    entries: [],
    totalEntries: 0,
    outputs: new Map(),
    toolOrdinals: new Map(),
    outputCallIds: new Set(),
    needsFullRead: false,
  };
}

function cloneCodexTranscriptFold(fold: CodexTranscriptFold): CodexTranscriptFold {
  return {
    ...fold,
    entries: fold.entries.slice(),
    outputs: new Map(fold.outputs),
    toolOrdinals: new Map(
      [...fold.toolOrdinals].map(([callId, ordinals]) => [callId, [...ordinals]]),
    ),
    outputCallIds: new Set(fold.outputCallIds),
    needsFullRead: false,
  };
}

function trimCodexTranscriptFold(fold: CodexTranscriptFold, keep: number): void {
  const drop = fold.entries.length - keep;
  if (drop <= 0) return;
  fold.entries.splice(0, drop);
  for (const [callId, ordinals] of fold.toolOrdinals) {
    const kept = ordinals.filter((ordinal) => ordinal >= drop).map((ordinal) => ordinal - drop);
    if (kept.length > 0) fold.toolOrdinals.set(callId, kept);
    else fold.toolOrdinals.delete(callId);
  }
}

function appendCodexTranscriptEntry(
  fold: CodexTranscriptFold,
  entry: TranscriptEntry,
  toolCallId?: string,
): void {
  fold.entries.push(entry);
  fold.totalEntries += 1;
  if (toolCallId) {
    const ordinals = fold.toolOrdinals.get(toolCallId) ?? [];
    ordinals.push(fold.entries.length - 1);
    fold.toolOrdinals.set(toolCallId, ordinals);
  }
  // Trim in batches so the per-line cost stays constant.
  if (fold.entries.length > 2 * fold.limit) trimCodexTranscriptFold(fold, fold.limit);
}

function foldCodexTranscriptLine(fold: CodexTranscriptFold, parsed: Record<string, unknown>): void {
  const timestamp = typeof parsed["timestamp"] === "string" ? parsed["timestamp"] : undefined;
  const parsedTimestampMs = timestamp ? Date.parse(timestamp) : NaN;
  const ts: { timestampMs: number } | Record<string, never> = Number.isFinite(parsedTimestampMs)
    ? { timestampMs: parsedTimestampMs }
    : {};

  const type = parsed["type"];

  if (type === "response_item") {
    const userText = extractUserText(parsed);
    if (userText !== null && userText.trim()) {
      appendCodexTranscriptEntry(fold, { kind: "message", role: "user", text: userText, ...ts });
      return;
    }

    const assistantText = extractAssistantText(parsed);
    if (assistantText !== null && assistantText.trim()) {
      appendCodexTranscriptEntry(fold, {
        kind: "message",
        role: "assistant",
        text: assistantText,
        ...ts,
      });
      return;
    }

    const payload = parsed["payload"];
    if (!isRecord(payload)) {
      return;
    }
    const payloadType = payload["type"];

    if (payloadType === "reasoning") {
      const text = extractCodexReasoningText(payload["summary"]);
      if (text) {
        appendCodexTranscriptEntry(fold, { kind: "reasoning", text, ...ts });
      }
      return;
    }

    if (payloadType === "function_call" || payloadType === "custom_tool_call") {
      const name = typeof payload["name"] === "string" ? payload["name"] : "";
      const callId = readRolloutString(payload["call_id"]);
      if (name === "request_user_input") {
        appendCodexTranscriptEntry(fold, { kind: "question", header: "", prompt: "", ...ts });
        return;
      }
      const output = callId ? fold.outputs.get(callId) : undefined;
      if (callId && output === undefined && fold.outputCallIds.has(callId)) {
        fold.needsFullRead = true;
      }
      appendCodexTranscriptEntry(
        fold,
        codexToolEntry(name, callId, readRolloutString(payload["arguments"]), ts, output),
        callId,
      );
      return;
    }

    if (payloadType === "function_call_output" || payloadType === "custom_tool_call_output") {
      const callId = readRolloutString(payload["call_id"]);
      const output = readRolloutString(payload["output"]);
      if (!callId || !output) return;
      fold.outputs.set(callId, output);
      fold.outputCallIds.add(callId);
      for (const ordinal of fold.toolOrdinals.get(callId) ?? []) {
        const entry = fold.entries[ordinal];
        if (entry?.kind !== "tool") continue;
        fold.entries[ordinal] = codexToolEntry(
          entry.name,
          entry.callId,
          entry.inputSummary,
          entry.timestampMs === undefined ? {} : { timestampMs: entry.timestampMs },
          output,
        );
      }
    }
    return;
  }

  if (type === "event_msg") {
    const payload = parsed["payload"];
    if (!isRecord(payload) || payload["type"] !== "input_required") {
      return;
    }
    const { header, prompt } = extractCodexQuestionText(payload);
    appendCodexTranscriptEntry(fold, { kind: "question", header, prompt, ...ts });
  }
}

// Drop what the next append cannot reach: entries past the window and outputs
// of calls no longer retained.
function finishCodexTranscriptPass(fold: CodexTranscriptFold): void {
  trimCodexTranscriptFold(fold, fold.limit);
  for (const callId of fold.outputs.keys()) {
    if (!fold.toolOrdinals.has(callId)) fold.outputs.delete(callId);
  }
}

function codexTranscriptFolder(limit: number): CodexLineFolder<CodexTranscriptFold> {
  return {
    start: () => newCodexTranscriptFold(limit),
    resume: cloneCodexTranscriptFold,
    line: foldCodexTranscriptLine,
  };
}

// A thread's rollout inside one sessions dir; the global dir and other threads' files never match.
async function findCodexThreadRolloutFile(
  sessionsDir: string,
  threadId: string,
): Promise<string | null> {
  let best: LatestRolloutFile | null = null;
  for (const filePath of await collectJsonlFiles(sessionsDir)) {
    try {
      const { mtimeMs } = await stat(filePath);
      if (best && mtimeMs <= best.mtimeMs) continue;
      if ((await readThreadId(filePath)) === threadId) best = { filePath, mtimeMs };
    } catch {
      // Ignore inaccessible files.
    }
  }
  return best?.filePath ?? null;
}

/** Saved provider identity for this exact native thread; null means unverifiable. */
export async function readCodexResumeProvider(
  threadId: string,
  options?: { sessionRootDir?: string; sessionRootDirs?: string[] },
): Promise<string | null> {
  for (const root of resolveSessionRootDirs(options)) {
    const filePath = await findCodexThreadRolloutFile(root, threadId);
    if (!filePath) continue;
    try {
      let linesRead = 0;
      for await (const line of readRolloutLines(filePath, 0)) {
        if (++linesRead > 10) break;
        if (!line.trim()) continue;
        const parsed: unknown = JSON.parse(line);
        if (!isRecord(parsed) || parsed["type"] !== "session_meta") continue;
        const payload = parsed["payload"];
        if (!isRecord(payload) || payload["id"] !== threadId) return null;
        return readRolloutString(payload["model_provider"]) ?? null;
      }
    } catch {
      return null;
    }
    return null;
  }
  return null;
}

export interface CodexConversationReaderState {
  filePath: string;
  cursor: CodexJsonlCursor<CodexTranscriptFold>;
}

/**
 * Newest MAX_RETAINED_CONVERSATION_ENTRIES transcript entries of the latest
 * rollout, equal to the tail of `readCodexTranscriptEntries`. An unchanged file
 * is not read; an append parses only the new bytes; a rewrite, rotation, or
 * a call whose output left the window re-reads the whole file.
 * With threadId, reads only that thread's rollout in sessionsDir; without, the newest rollout
 * across sessionsDir and the global dir.
 */
export async function readCodexConversationTail(
  sessionsDir: string,
  reader: CodexConversationReaderState | undefined,
  threadId?: string,
): Promise<{
  entries: TranscriptEntry[];
  totalEntries: number;
  startIndex: number;
  reader: CodexConversationReaderState;
} | null> {
  const filePath = threadId
    ? await findCodexThreadRolloutFile(sessionsDir, threadId)
    : await findLatestCodexSessionFile({ sessionRootDir: sessionsDir });
  if (!filePath) return null;
  let fingerprint: CodexRolloutFileFingerprint;
  try {
    const fileStat = await stat(filePath);
    fingerprint = { ino: fileStat.ino, mtimeMs: fileStat.mtimeMs, size: fileStat.size };
  } catch {
    return null;
  }
  const cached = reader?.filePath === filePath ? reader.cursor : undefined;
  let cursor = cached;
  if (
    !cursor ||
    cursor.ino !== fingerprint.ino ||
    cursor.mtimeMs !== fingerprint.mtimeMs ||
    cursor.size !== fingerprint.size
  ) {
    const folder = codexTranscriptFolder(MAX_RETAINED_CONVERSATION_ENTRIES);
    let read = await foldCodexJsonlFile(filePath, fingerprint, cached, folder);
    if (read?.fold.needsFullRead) {
      read = await foldCodexJsonlFile(filePath, fingerprint, undefined, folder);
    }
    if (!read?.cursor) return null;
    finishCodexTranscriptPass(read.fold);
    cursor = read.cursor;
  }
  const { entries, totalEntries } = cursor.fold;
  return {
    entries,
    totalEntries,
    startIndex: totalEntries - entries.length,
    reader: { filePath, cursor },
  };
}
