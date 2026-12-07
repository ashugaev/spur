import { readFile, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import {
  buildClaudePlan,
  buildClaudeRestorePlan,
  buildClaudeResumePlan,
  claudeCommand,
  ensureClaudeSettings,
  findClaudeSessionId,
} from "./claude.js";
import { captureClaudeSubmitBaseline, scanClaudeJsonlForMessage } from "./claude-submit-ack.js";
import {
  buildCodexPlan,
  buildCodexRestorePlan,
  buildCodexResumePlan,
  captureCodexRolloutBaseline,
  codexCommand,
  ensureCodexHooksConfig,
  findCodexSessionId,
  readCodexTranscriptEntries,
  scanCodexRolloutForMessage,
} from "./codex.js";
import {
  buildCursorPlan,
  buildCursorRestorePlan,
  buildCursorResumePlan,
  CURSOR_RESTRICT_WRITES_ENV,
  cursorCommand,
  cursorConfigDirForSession,
  ensureCursorRestrictWritesConfig,
  ensureCursorWorkspaceTrust,
  findCursorSessionId,
} from "./cursor.js";
import { ensureCursorTokenUsageHook } from "../cursor-token-usage.js";
import {
  captureCursorSubmitBaseline,
  cursorDeliveryInput,
  markCursorWriteStart,
  persistCursorSubmitBaseline,
  restoreCursorSubmitBaseline,
  scanCursorJsonlForMessage,
} from "./cursor-submit-ack.js";
import {
  buildOpenCodePlan,
  buildOpenCodeConfig,
  buildOpenCodeRestorePlan,
  buildOpenCodeResumePlan,
  assertOpenCodeCompatibility,
  captureOpenCodeSubmitBaseline,
  ensureOpenCodeHeartbeatPlugin,
  findOpenCodeSessionId,
  invalidateOpenCodeState,
  opencodeCommand,
  readOpenCodeConversation,
  scanOpenCodeForTypedMessage,
} from "./opencode.js";
import { agentExecutableCommand, agentProcessNames } from "./executable.js";
import { readClaudeTranscriptEntries } from "../claude-jsonl-state.js";
import { readClaudeSessionStatus } from "../claude-session-status.js";
import { readCursorTranscriptEntries } from "../cursor-jsonl-state.js";
import type {
  AgentName,
  ProviderReasoningEffort,
  TranscriptEntry,
  SidecarMcpBinding,
  SubmitAckBaseline,
} from "../types.js";
import type { AgentLaunchPlan, AgentResumePlan } from "./types.js";

export type { AgentLaunchPlan, AgentResumePlan } from "./types.js";

interface AgentPlanOptions {
  claudeSettingsPath?: string;
  claudeMcpConfigPath?: string;
  claudeConfigDir?: string;
  codexHomePath?: string;
  codexArgs?: string[];
  reasoningEffort?: ProviderReasoningEffort;
  reasoningVariantNames?: string[];
  cursorConfigDir?: string;
  planMode?: boolean;
  restrictWrites?: boolean;
  startupImagePaths?: string[];
  model?: string;
  opencodeConfigContent?: string;
  /** Pinned native session id (claude `--session-id <uuid>`). */
  agentSessionId?: string;
}

interface AgentSessionLookupOptions {
  codexSessionRootDir?: string;
  cursorConfigDir?: string;
}

interface AgentSessionConfig {
  env?: Record<string, string>;
  planOptions?: AgentPlanOptions;
}

export type AgentStateStrategy = "claude_jsonl" | "hook" | "cursor_jsonl" | "opencode";
export type AgentSendMode = "default" | "bracketed_paste";

export interface PastePlacement {
  placeholder(payload: string): RegExp;
  /**
   * The marker's size is unique enough to attribute it to this payload. False
   * when another paste of equal size (an operator draft) renders the same marker.
   */
  placeholderBindsPayload: boolean;
}

// Mirrors codex 0.172 apply_paste: tmux paste-buffer sends LF as CR, codex folds
// CR to LF, drops ESC and CSI sequences and every control character except tab
// and newline (sanitize_user_text), then counts Unicode scalar values.
function codexPasteChars(payload: string): number {
  const chars = [...payload.replaceAll("\n", "\r").replaceAll("\r", "\n")];
  let count = 0;
  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index];
    if (char === undefined) break;
    if (char === "\x1b") {
      if (chars[index + 1] === "[") {
        index += 2;
        while (
          index < chars.length &&
          !((chars[index] ?? "") >= "@" && (chars[index] ?? "") <= "~")
        ) {
          index += 1;
        }
      }
      continue;
    }
    const code = char.codePointAt(0) ?? 0;
    if ((code < 0x20 && char !== "\n" && char !== "\t") || (code >= 0x7f && code <= 0x9f)) continue;
    count += 1;
  }
  return count;
}

// Submit-ack pacing. claude/codex submit reliably, so the ack window is long
// and Enter is resent at most twice as a safety net. Cursor can drop the Enter
// that should submit a queued message, leaving it stuck in the input, so it
// scans in short windows and resends Enter more often to flush it.
const DEFAULT_SUBMIT_ACK_WINDOW_MS = 300_000;
const DEFAULT_SUBMIT_MAX_RESENDS = 2;
const CURSOR_SUBMIT_ACK_WINDOW_MS = 5_000;
const CURSOR_SUBMIT_MAX_RESENDS = 12;
// Pacing for a send typed into an agent known to be idle or just interrupted:
// the user's send/flush, the queued-message drain, the ToDo reminder. An idle
// agent records the submit within seconds, so a miss means a swallowed Enter,
// not a slow agent; short windows resend it fast and bound the lock hold to
// 4 x 5s. The long default windows stay for deliver() into a busy agent,
// which records the message only when its turn ends. Each resent Enter still
// passes the agent's early-resend gate, so a menu or prompt never gets one.
export const INTERACTIVE_SUBMIT_ACK_PACING: SubmitAckPacing = {
  windowMs: 5_000,
  maxResends: 3,
};
// Launch-send pacing for claude. A claude TUI still rendering the pasted launch
// message swallows the submit Enter, and nothing is submitted until another one
// arrives, so the launch send scans in short windows instead of the mid-session
// default. A healthy submit reaches the transcript within ~0.4s, so 5s is a
// wide margin, and the resends land far before the next pipeline step could
// overwrite the composer.
const CLAUDE_LAUNCH_SUBMIT_ACK_WINDOW_MS = 5_000;
const CLAUDE_LAUNCH_SUBMIT_MAX_RESENDS = 2;
// First ack window of a mid-session claude send. The TUI can swallow the submit
// Enter while it renders a multi-line paste, and the 300s default window then
// stalls the message for minutes. One Enter after 5s bounds that stall; the
// remaining resends keep the long window.
const CLAUDE_SUBMIT_FIRST_ACK_WINDOW_MS = 5_000;
// Launch-send pacing for codex, same shape as claude's: a launch send that
// never acked stayed in "spawning" behind the 300s default window. A healthy
// codex launch records the prompt in its rollout ~2.5-4s after the submit,
// so 10s windows leave margin before an Enter resend. The ready markers already
// match codex's startup composer, which ignores Enter before codex <0.156
// finishes startup (25-30s+ with npx MCP servers), so the resends span 100s.
// Codex >=0.156 queues the first Enter and ignores the rest.
const CODEX_LAUNCH_SUBMIT_ACK_WINDOW_MS = 10_000;
const CODEX_LAUNCH_SUBMIT_MAX_RESENDS = 9;

export interface AgentSubmitAckContext {
  message?: string;
  worktreePath: string;
  codexSessionsDir: string;
  /** Pinned native session id, used to bind claude ack scanning by id. */
  agentSessionId?: string;
  /** Send goes to an agent that just launched and has no transcript yet. */
  freshLaunch?: boolean;
  /** Session-private cursor config dir, used to re-resolve a rotated chat id. */
  cursorConfigDir?: string;
  /** Opt-in historical Codex receipt from its original persisted native file. */
  codexAckScope?: "current-native-baseline";
  /** claude: ignore entries older than this in a transcript other than the baseline file. */
  ackNotBeforeMs?: number;
}

export interface SubmitAckScanResult {
  found: boolean;
  lastScannedFile: string | null;
  qualifiedNoMatch?: true;
}

export interface SubmitAckPacing {
  windowMs: number;
  maxResends: number;
  /** Window for the first scan only, when it should be shorter than `windowMs`. */
  firstWindowMs?: number;
}

export interface AgentEarlyResendContext {
  worktreePath: string;
  agentSessionId?: string;
  panePid?: number;
  /** The text being sent is a slash command; a gated agent refuses the resend. */
  slashCommand?: boolean;
}

export interface SubmitAckBinding {
  inputText?: string;
  baseline: SubmitAckBaseline;
  scan(text: string): Promise<SubmitAckScanResult>;
  /** Called once per send right before the pane write; mutates `baseline` in place. Cursor only. */
  markWriteStart?(): Promise<void>;
}

export interface ConversationReadContext {
  worktreePath: string;
  codexSessionsDir?: string;
  agentSessionId?: string;
  cursorConfigDir?: string;
}

interface AgentAdapter {
  command(): string;
  buildLaunchPlan(prompt: string, options?: AgentPlanOptions): AgentLaunchPlan;
  buildRestorePlan(
    worktreePath: string,
    prompt: string,
    options?: AgentPlanOptions,
  ): Promise<AgentLaunchPlan | null>;
  buildResumePlan(
    agentSessionId: string,
    binary: string,
    options?: AgentPlanOptions,
  ): AgentResumePlan;
  findSessionId(worktreePath: string, options?: AgentSessionLookupOptions): Promise<string | null>;
  readConversation(ctx: ConversationReadContext): Promise<TranscriptEntry[] | null>;
  setup(args: {
    worktreePath: string;
    sessionToolDir: string;
    mcpBindings?: SidecarMcpBinding[];
    mcpExclude?: string[];
    restrictWrites?: boolean;
    cursorConfigDir?: string;
    claudeConfigDir?: string;
    modelsCacheHome?: string;
    managedAuth?: boolean;
    model?: string;
    reasoningEffort?: ProviderReasoningEffort;
    reasoningVariantNames?: string[];
  }): Promise<{
    claudeSettingsPath?: string;
    claudeMcpConfigPath?: string;
    codexHomePath?: string;
    opencodeConfigContent?: string;
  }>;
  sessionConfig?(args: {
    dataDir: string;
    sessionId: string;
    restrictWrites?: boolean;
  }): AgentSessionConfig;
  processMatchers(launchCommand: string): string[];
  stateStrategy: AgentStateStrategy;
  sendMode: AgentSendMode;
  /**
   * tmux key names that interrupt a running turn, sent in order. Empty when
   * the agent has no interrupt key safe to send (cursor).
   */
  interruptKeys: readonly string[];
  /**
   * How the TUI renders pasted text, matched against whitespace-stripped pane
   * rows. Set only for agents whose composer was probed live; the placement
   * check of a verified send needs it. `placeholder` matches only the marker
   * the TUI renders for this exact payload, never another paste's marker.
   */
  pastePlacement?: PastePlacement;
  waitsForSubmitAck: boolean;
  submitAckWindowMs: number;
  submitAckMaxResends: number;
  /** Pacing for the launch send only, for an agent that needs its own. */
  launchSubmitAck?: SubmitAckPacing;
  /** First-window override for a mid-session send; needs `earlySubmitResendAllowed`. */
  submitAckFirstWindowMs?: number;
  /**
   * Whether the Enter that ends the first (short) window is safe. False when
   * the agent may be showing a menu that would take the keystroke.
   */
  earlySubmitResendAllowed?(ctx: AgentEarlyResendContext): Promise<boolean>;
  busyQueuedSendAwaitsPrompt: boolean;
  queuedSendPromptGraceMs: number;
  /**
   * Capture a baseline before the message is sent, returning a binding whose
   * `scan` walks only new bytes appended after the send. Returns `null` when
   * no acknowledgment is required (for example, Claude on a fresh session
   * before any JSONL exists). `persisted`, this agent's own earlier
   * baseline, replaces the capture.
   */
  submitAck?(
    ctx: AgentSubmitAckContext,
    persisted?: SubmitAckBaseline,
  ): Promise<SubmitAckBinding | null>;
  /** Drops the agent's own cached state for a session after a pane write. */
  invalidateState?(agentSessionId: string): void;
}

function claudePlanOptions(options?: AgentPlanOptions): {
  settingsPath?: string;
  planMode?: boolean;
  mcpConfigPath?: string;
  restrictWrites?: boolean;
  model?: string;
  claudeConfigDir?: string;
  sessionId?: string;
  reasoningEffort?: ProviderReasoningEffort;
} {
  return {
    ...(options?.claudeSettingsPath ? { settingsPath: options.claudeSettingsPath } : {}),
    ...(options?.planMode ? { planMode: true } : {}),
    ...(options?.claudeMcpConfigPath ? { mcpConfigPath: options.claudeMcpConfigPath } : {}),
    ...(options?.restrictWrites ? { restrictWrites: true } : {}),
    ...(options?.model ? { model: options.model } : {}),
    ...(options?.claudeConfigDir ? { claudeConfigDir: options.claudeConfigDir } : {}),
    ...(options?.agentSessionId ? { sessionId: options.agentSessionId } : {}),
    ...(options?.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
  };
}

function codexPlanOptions(options?: AgentPlanOptions): {
  codexHomePath?: string;
  codexArgs?: string[];
  startupImagePaths?: string[];
  restrictWrites?: boolean;
  model?: string;
  reasoningEffort?: ProviderReasoningEffort;
} {
  return {
    ...(options?.codexHomePath ? { codexHomePath: options.codexHomePath } : {}),
    ...(options?.codexArgs ? { codexArgs: options.codexArgs } : {}),
    ...(options?.startupImagePaths ? { startupImagePaths: options.startupImagePaths } : {}),
    ...(options?.restrictWrites ? { restrictWrites: true } : {}),
    ...(options?.model ? { model: options.model } : {}),
    ...(options?.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
  };
}

function cursorPlanOptions(options?: AgentPlanOptions): {
  cursorConfigDir?: string;
  planMode?: boolean;
  model?: string;
  reasoningEffort?: ProviderReasoningEffort;
} {
  return {
    ...(options?.cursorConfigDir ? { cursorConfigDir: options.cursorConfigDir } : {}),
    ...(options?.planMode ? { planMode: true } : {}),
    ...(options?.model ? { model: options.model } : {}),
    ...(options?.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
  };
}

function openCodePlanOptions(options?: AgentPlanOptions): {
  model?: string;
  sessionId?: string;
  configContent?: string;
} {
  return {
    ...(options?.model ? { model: options.model } : {}),
    ...(options?.agentSessionId ? { sessionId: options.agentSessionId } : {}),
    ...(options?.opencodeConfigContent ? { configContent: options.opencodeConfigContent } : {}),
  };
}

function derivedLaunchBinaryName(agent: AgentName, launchCommand: string): string {
  return basename(extractCommandBinary(launchCommand, agentExecutableCommand(agent)));
}

function defaultProcessMatchers(agent: AgentName, launchCommand: string): string[] {
  const derived = derivedLaunchBinaryName(agent, launchCommand);
  return [...new Set([derived, ...agentProcessNames(agent)])].filter(
    (matcher) => matcher.length > 0,
  );
}

// RESIDUAL 1: a wrapper whose own filename IS the canonical name (a script named
// `claude` on PATH that execs .../versions/2.1.251) leaves this gate CLOSED, so that
// host stays false-DEAD in isProcessRunningInTmux. Accepted: SPUR_<AGENT>_BIN is not
// used as a second gate condition because its common use is pointing at an off-PATH
// binary whose basename IS canonical, and opening the fallback there trades zero gain
// for a possible hang (see RESIDUAL 2).
// RESIDUAL 2: when this gate is open, isProcessRunningInTmux's pane-child fallback
// gates on the tty's foreground process group (tpgid), not "any direct child of the
// pane shell" (#857 P1: that wider rule kept reading ALIVE off a persistent shell
// helper — gitstatusd, a `sleep 300 &` job — left behind after the agent exited).
// Two narrower residuals remain:
//   - A SIGTSTP-suspended agent is not the tty's foreground job (job control hands
//     the foreground back to the shell while it is stopped), so this now reads DEAD
//     even though the agent is alive and resumable: keystrokes still buffer on the
//     tty and the agent consumes them on resume. This matches main's existing
//     behavior for a suspended agent — not a regression introduced by the fgPgid gate.
//   - With job control disabled in the pane shell (`set +m`), a lingering child
//     shares the shell's own process group, so `row.pgid === fgPgid` still matches
//     it and it reads false-ALIVE, same as before.
// Accepted because it is confined to hosts that are otherwise 100% destructively
// false-DEAD today.
// RESIDUAL 3: this gate cannot separate "pass 1 serves this host" from "pass 1 never
// will" from (agent, launchCommand) alone. (a) Pass 2 is reached only after pass 1
// already failed on THIS snapshot (runtime-tmux.ts:822), so "cannot be matched by
// pass 1" already IS the arming condition — no further stateless fact narrows it.
// (b) launchCommand's first token is always agentExecutableCommand(agent)
// (executable.ts:33-36), never a user-authored `exec ...` prefix — the
// `exec $BIN "$@"` shape in issue #871 is wrapper-script CONTENT a plan never
// records as the launch command itself. extractCommandBinary now skips quoted
// assignment prefixes such as OpenCode's restrictWrites OPENCODE_CONFIG_CONTENT
// and returns the real executable there. The residual no longer includes that
// launch shape.
// (c) The remaining real case is a non-exec wrapper (e.g. matchers
// ["codex-wrap.sh","codex"]) whose pass 1 matches for the agent's whole life: the
// gate still arms there, and on such a host RESIDUAL 2's `set +m` shape can read a
// leftover pane-shell child as ALIVE. Rejected: a sticky "pass 1 matched once" latch
// (poisons a session that later hits a genuinely dead-pass-1 host, agent-helpers.test.ts:122)
// and exec-token handling in extractCommandBinary (inert — the canonical name is
// re-appended unconditionally at :260-265, so it changes no matcher set today).
export function agentLaunchUsesForeignBinary(agent: AgentName, launchCommand: string): boolean {
  return !agentProcessNames(agent).includes(derivedLaunchBinaryName(agent, launchCommand));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readJsonFile(path: string): Promise<unknown> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch {
    return undefined;
  }
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function mergeMcpServers(
  target: Record<string, unknown>,
  servers: unknown,
): Record<string, unknown> {
  if (!isPlainObject(servers)) {
    return target;
  }
  for (const [name, value] of Object.entries(servers)) {
    if (isPlainObject(value)) {
      target[name] = value;
    }
  }
  return target;
}

// Merges the same MCP server sources Claude itself loads (user < project <
// local, later wins), so --strict-mcp-config only drops servers Claude
// wouldn't have loaded anyway rather than every host/project MCP server.
//
// settings.json is deliberately NOT a source: Claude 2.1.221 ignores an
// "mcpServers" block there (verified against a scratch CLAUDE_CONFIG_DIR —
// `claude mcp list` lists a probe planted in .claude.json and not the same
// probe in settings.json). Reading it would make Spur START servers Claude
// never loads, which is the opposite of what --strict-mcp-config is for here.
async function readHostClaudeMcpServers(args: {
  worktreePath: string;
  claudeConfigDir?: string;
}): Promise<Record<string, unknown>> {
  const merged: Record<string, unknown> = {};
  // Independent files: read together, merge in precedence order below.
  const [userConfig, projectConfig] = await Promise.all([
    readJsonFile(join(args.claudeConfigDir ?? homedir(), ".claude.json")),
    readJsonFile(join(args.worktreePath, ".mcp.json")),
  ]);
  let localProject: unknown;
  if (isPlainObject(userConfig)) {
    mergeMcpServers(merged, userConfig.mcpServers);
    const projects = userConfig.projects;
    if (isPlainObject(projects)) {
      localProject = projects[args.worktreePath];
    }
  }
  if (isPlainObject(projectConfig)) {
    mergeMcpServers(merged, projectConfig.mcpServers);
  }
  if (isPlainObject(localProject)) {
    mergeMcpServers(merged, localProject.mcpServers);
  }
  return merged;
}

const AGENT_ADAPTERS: Record<AgentName, AgentAdapter> = {
  claude: {
    command: claudeCommand,
    buildLaunchPlan: (prompt, options) => buildClaudePlan(prompt, claudePlanOptions(options)),
    buildRestorePlan: (worktreePath, prompt, options) =>
      buildClaudeRestorePlan(worktreePath, prompt, claudePlanOptions(options)),
    buildResumePlan: (agentSessionId, binary, options) =>
      buildClaudeResumePlan(agentSessionId, binary, claudePlanOptions(options)),
    findSessionId: (worktreePath) => findClaudeSessionId(worktreePath),
    readConversation: (ctx) => readClaudeTranscriptEntries(ctx.worktreePath, ctx.agentSessionId),
    setup: async ({
      worktreePath,
      sessionToolDir,
      mcpBindings,
      mcpExclude,
      restrictWrites,
      claudeConfigDir,
    }) => {
      const result: { claudeSettingsPath?: string; claudeMcpConfigPath?: string } = {};
      result.claudeSettingsPath = await ensureClaudeSettings(sessionToolDir, {
        restrictWrites: restrictWrites ?? false,
      });
      // Either an MCP sidecar to inject or a host server to suppress makes the
      // generated file authoritative (--strict-mcp-config). With neither, stay
      // out of the way and let Claude resolve MCP servers itself.
      if (mcpBindings?.length || mcpExclude?.length) {
        const mcpConfigPath = join(sessionToolDir, "mcp-config.json");
        const hostServers = await readHostClaudeMcpServers({
          worktreePath,
          ...(claudeConfigDir ? { claudeConfigDir } : {}),
        });
        // Exclude first: a project that suppresses the host "playwright" still
        // gets Spur's managed playwright sidecar binding under the same name.
        const excluded = new Set(mcpExclude ?? []);
        const mcpServers = Object.fromEntries(
          Object.entries(hostServers).filter(([name]) => !excluded.has(name)),
        );
        for (const binding of mcpBindings ?? []) {
          mcpServers[binding.server] = { type: "http", url: binding.url };
        }
        const mcpConfig = { mcpServers };
        await writeFile(mcpConfigPath, JSON.stringify(mcpConfig, null, 2) + "\n", "utf8");
        result.claudeMcpConfigPath = mcpConfigPath;
      }
      return result;
    },
    processMatchers: (launchCommand) => defaultProcessMatchers("claude", launchCommand),
    stateStrategy: "claude_jsonl",
    sendMode: "default",
    interruptKeys: ["C-c"],
    // Rendered `[Pasted text #1 +22 lines]`; the count is the payload's newline count.
    pastePlacement: {
      placeholder: (payload) => {
        const newlines = payload.split("\n").length - 1;
        return new RegExp(`\\[Pastedtext#\\d+${newlines > 0 ? `\\+${newlines}lines` : ""}\\]`, "u");
      },
      // Any paste with the same newline count renders the same marker.
      placeholderBindsPayload: false,
    },
    waitsForSubmitAck: true,
    submitAckWindowMs: DEFAULT_SUBMIT_ACK_WINDOW_MS,
    submitAckMaxResends: DEFAULT_SUBMIT_MAX_RESENDS,
    launchSubmitAck: {
      windowMs: CLAUDE_LAUNCH_SUBMIT_ACK_WINDOW_MS,
      maxResends: CLAUDE_LAUNCH_SUBMIT_MAX_RESENDS,
    },
    submitAckFirstWindowMs: CLAUDE_SUBMIT_FIRST_ACK_WINDOW_MS,
    // Only a status file that proves a running or idle turn allows the early
    // Enter; a permission prompt or a missing file could turn it into a menu pick.
    earlySubmitResendAllowed: async (ctx) => {
      const status = await readClaudeSessionStatus(
        ctx.worktreePath,
        ctx.agentSessionId,
        undefined,
        ctx.panePid !== undefined ? { panePid: ctx.panePid } : {},
      );
      return status?.state === "working" || status?.state === "waiting";
    },
    busyQueuedSendAwaitsPrompt: false,
    queuedSendPromptGraceMs: 15_000,
    submitAck: async (ctx, persisted) => {
      const baseline =
        persisted?.agent === "claude"
          ? { file: persisted.file, size: persisted.size }
          : await captureClaudeSubmitBaseline(ctx.worktreePath, ctx.agentSessionId, {
              freshLaunch: ctx.freshLaunch === true,
            });
      if (!baseline) {
        return null;
      }
      return {
        baseline: { agent: "claude", ...baseline },
        async scan(text) {
          const result = await scanClaudeJsonlForMessage(
            baseline,
            text,
            ctx.worktreePath,
            ctx.agentSessionId,
            ctx.ackNotBeforeMs !== undefined ? { notBeforeMs: ctx.ackNotBeforeMs } : undefined,
          );
          return { found: result.found, lastScannedFile: result.scannedFile };
        },
      };
    },
  },
  codex: {
    command: codexCommand,
    buildLaunchPlan: (prompt, options) => buildCodexPlan(prompt, codexPlanOptions(options)),
    buildRestorePlan: (worktreePath, prompt, options) =>
      buildCodexRestorePlan(worktreePath, prompt, codexPlanOptions(options)),
    buildResumePlan: (agentSessionId, binary, options) =>
      buildCodexResumePlan(agentSessionId, binary, codexPlanOptions(options)),
    findSessionId: (worktreePath, options) =>
      findCodexSessionId(worktreePath, {
        ...(options?.codexSessionRootDir ? { sessionRootDir: options.codexSessionRootDir } : {}),
      }),
    readConversation: (ctx) =>
      ctx.codexSessionsDir
        ? readCodexTranscriptEntries(ctx.codexSessionsDir)
        : Promise.resolve(null),
    setup: async ({
      sessionToolDir,
      worktreePath,
      mcpBindings,
      mcpExclude,
      restrictWrites,
      modelsCacheHome,
      managedAuth,
    }) => ({
      codexHomePath: await ensureCodexHooksConfig(sessionToolDir, [worktreePath], {
        ...(restrictWrites ? { restrictWrites: true } : {}),
        ...(mcpBindings?.length ? { mcpBindings } : {}),
        ...(mcpExclude?.length ? { mcpExclude } : {}),
        ...(modelsCacheHome ? { modelsCacheHome } : {}),
        ...(managedAuth ? { managedAuth: true } : {}),
      }),
    }),
    processMatchers: (launchCommand) => defaultProcessMatchers("codex", launchCommand),
    stateStrategy: "hook",
    sendMode: "bracketed_paste",
    interruptKeys: ["C-c"],
    // Rendered `[Pasted Content 2793 chars]`; the count is the payload's character count.
    pastePlacement: {
      placeholder: (payload) =>
        new RegExp(`\\[PastedContent${codexPasteChars(payload)}chars\\]`, "u"),
      placeholderBindsPayload: true,
    },
    waitsForSubmitAck: true,
    submitAckWindowMs: DEFAULT_SUBMIT_ACK_WINDOW_MS,
    submitAckMaxResends: DEFAULT_SUBMIT_MAX_RESENDS,
    launchSubmitAck: {
      windowMs: CODEX_LAUNCH_SUBMIT_ACK_WINDOW_MS,
      maxResends: CODEX_LAUNCH_SUBMIT_MAX_RESENDS,
    },
    busyQueuedSendAwaitsPrompt: false,
    queuedSendPromptGraceMs: 15_000,
    submitAck: async (ctx, persisted) => {
      if (ctx.codexAckScope && (!ctx.agentSessionId?.trim() || persisted?.agent !== "codex"))
        return null;
      const baseline =
        persisted?.agent === "codex"
          ? new Map(Object.entries(persisted.offsets))
          : await captureCodexRolloutBaseline(ctx.codexSessionsDir);
      return {
        baseline: { agent: "codex", offsets: Object.fromEntries(baseline) },
        async scan(text) {
          if (ctx.codexAckScope && ctx.agentSessionId)
            return scanCodexRolloutForMessage(ctx.codexSessionsDir, text, baseline, {
              nativeSessionId: ctx.agentSessionId,
              worktreePath: ctx.worktreePath,
            });
          return scanCodexRolloutForMessage(ctx.codexSessionsDir, text, baseline);
        },
      };
    },
  },
  cursor: {
    command: cursorCommand,
    buildLaunchPlan: (prompt, options) => buildCursorPlan(prompt, cursorPlanOptions(options)),
    buildRestorePlan: (worktreePath, prompt, options) =>
      buildCursorRestorePlan(worktreePath, prompt, cursorPlanOptions(options)),
    buildResumePlan: (agentSessionId, binary, options) =>
      buildCursorResumePlan(agentSessionId, binary, cursorPlanOptions(options)),
    findSessionId: (worktreePath, options) =>
      findCursorSessionId(
        worktreePath,
        options?.cursorConfigDir ? { configDir: options.cursorConfigDir } : undefined,
      ),
    readConversation: async (ctx) => {
      const chatId =
        ctx.agentSessionId ??
        (ctx.cursorConfigDir
          ? await findCursorSessionId(ctx.worktreePath, { configDir: ctx.cursorConfigDir })
          : null);
      return chatId ? readCursorTranscriptEntries(ctx.worktreePath, chatId) : null;
    },
    setup: async ({ worktreePath, restrictWrites, cursorConfigDir }) => {
      await ensureCursorWorkspaceTrust(worktreePath);
      if (cursorConfigDir) {
        ensureCursorTokenUsageHook();
      }
      if (restrictWrites && cursorConfigDir) {
        await ensureCursorRestrictWritesConfig(worktreePath, cursorConfigDir);
      }
      return {};
    },
    sessionConfig: ({ dataDir, sessionId, restrictWrites }) => {
      const cursorConfigDir = cursorConfigDirForSession(dataDir, sessionId);
      return {
        env: {
          CURSOR_CONFIG_DIR: cursorConfigDir,
          ...(restrictWrites ? { [CURSOR_RESTRICT_WRITES_ENV]: "1" } : {}),
        },
        planOptions: {
          cursorConfigDir,
        },
      };
    },
    processMatchers: (launchCommand) => defaultProcessMatchers("cursor", launchCommand),
    stateStrategy: "cursor_jsonl",
    sendMode: "default",
    interruptKeys: [],
    waitsForSubmitAck: true,
    submitAckWindowMs: CURSOR_SUBMIT_ACK_WINDOW_MS,
    submitAckMaxResends: CURSOR_SUBMIT_MAX_RESENDS,
    busyQueuedSendAwaitsPrompt: true,
    queuedSendPromptGraceMs: 5_000,
    submitAck: async (ctx, persisted) => {
      const deliveryId =
        persisted?.agent === "cursor"
          ? persisted.deliveryId
          : ctx.message && !ctx.message.trimStart().startsWith("/")
            ? randomUUID()
            : undefined;
      const baseline =
        persisted?.agent === "cursor"
          ? restoreCursorSubmitBaseline(persisted)
          : await captureCursorSubmitBaseline(
              ctx.worktreePath,
              ctx.agentSessionId,
              ctx.cursorConfigDir || deliveryId
                ? {
                    ...(ctx.cursorConfigDir ? { cursorConfigDir: ctx.cursorConfigDir } : {}),
                    ...(deliveryId ? { deliveryId } : {}),
                  }
                : undefined,
            );
      if (!baseline) {
        return null;
      }
      const cursorOptions = ctx.cursorConfigDir
        ? { cursorConfigDir: ctx.cursorConfigDir }
        : undefined;
      const persistedBaseline: Extract<SubmitAckBaseline, { agent: "cursor" }> = {
        agent: "cursor",
        ...persistCursorSubmitBaseline(baseline),
      };
      return {
        baseline: persistedBaseline,
        ...(deliveryId && ctx.message
          ? { inputText: cursorDeliveryInput(deliveryId, ctx.message) }
          : {}),
        async scan(text) {
          const result = await scanCursorJsonlForMessage(
            baseline,
            text,
            ctx.worktreePath,
            ctx.agentSessionId,
            cursorOptions,
          );
          return { found: result.found, lastScannedFile: result.scannedFile };
        },
        markWriteStart: () =>
          markCursorWriteStart(
            baseline,
            persistedBaseline,
            ctx.worktreePath,
            ctx.agentSessionId,
            cursorOptions,
          ),
      };
    },
  },
  opencode: {
    command: opencodeCommand,
    invalidateState: invalidateOpenCodeState,
    buildLaunchPlan: (prompt, options) => buildOpenCodePlan(prompt, openCodePlanOptions(options)),
    buildRestorePlan: (worktreePath, prompt, options) =>
      buildOpenCodeRestorePlan(worktreePath, prompt, openCodePlanOptions(options)),
    buildResumePlan: (agentSessionId, binary, options) =>
      buildOpenCodeResumePlan(agentSessionId, binary, openCodePlanOptions(options)),
    findSessionId: (worktreePath) => findOpenCodeSessionId(worktreePath),
    readConversation: (ctx) => readOpenCodeConversation(ctx.agentSessionId, ctx.worktreePath),
    setup: async ({
      sessionToolDir,
      mcpBindings,
      restrictWrites,
      model,
      reasoningEffort,
      reasoningVariantNames,
    }) => {
      await assertOpenCodeCompatibility();
      const configContent = buildOpenCodeConfig(
        mcpBindings,
        restrictWrites,
        model && reasoningEffort && reasoningVariantNames
          ? { model, reasoningEffort, variantNames: reasoningVariantNames }
          : undefined,
        await ensureOpenCodeHeartbeatPlugin(sessionToolDir),
      );
      return configContent ? { opencodeConfigContent: configContent } : {};
    },
    processMatchers: (launchCommand) => defaultProcessMatchers("opencode", launchCommand),
    stateStrategy: "opencode",
    sendMode: "bracketed_paste",
    // opencode 1.18 binds ctrl+c to app_exit and session_interrupt to escape,
    // pressed twice ("esc again to interrupt"; the second press must follow
    // within ~1s).
    interruptKeys: ["Escape", "Escape"],
    waitsForSubmitAck: true,
    submitAckWindowMs: DEFAULT_SUBMIT_ACK_WINDOW_MS,
    submitAckMaxResends: DEFAULT_SUBMIT_MAX_RESENDS,
    busyQueuedSendAwaitsPrompt: false,
    queuedSendPromptGraceMs: 15_000,
    submitAck: async (ctx, persisted) => {
      const baseline =
        persisted?.agent === "opencode"
          ? { sessionId: persisted.sessionId, after: persisted.after }
          : await captureOpenCodeSubmitBaseline(ctx.agentSessionId, ctx.worktreePath);
      if (!baseline) {
        throw new Error("OpenCode submit acknowledgment requires a pinned native session");
      }
      return {
        baseline: {
          agent: "opencode",
          sessionId: baseline.sessionId,
          after: baseline.after,
        },
        async scan(text) {
          return {
            found: await scanOpenCodeForTypedMessage(baseline, text, ctx.worktreePath),
            lastScannedFile: null,
          };
        },
      };
    },
  },
};

function agentAdapter(agent: AgentName): AgentAdapter {
  return AGENT_ADAPTERS[agent];
}

export function parseAgentName(agent: string): AgentName {
  if (agent === "claude" || agent === "codex" || agent === "cursor" || agent === "opencode") {
    return agent;
  }

  throw new Error(`Unsupported agent: ${agent}`);
}

export function buildAgentLaunchPlan(agent: AgentName, prompt: string, options?: AgentPlanOptions) {
  return agentAdapter(agent).buildLaunchPlan(prompt, options);
}

export async function buildAgentRestorePlan(
  agent: AgentName,
  worktreePath: string,
  prompt: string,
  options?: AgentPlanOptions,
): Promise<AgentLaunchPlan | null> {
  return agentAdapter(agent).buildRestorePlan(worktreePath, prompt, options);
}

export function extractCommandBinary(launchCommand: string, fallbackBinary: string): string {
  let index = 0;
  while (index < launchCommand.length) {
    while (index < launchCommand.length) {
      if (/\s/.test(launchCommand[index] ?? "")) {
        index += 1;
        continue;
      }
      if (launchCommand[index] === "\\" && launchCommand[index + 1] === "\n") {
        index += 2;
        continue;
      }
      break;
    }
    if (index >= launchCommand.length) break;

    let value = "";
    let quote: "single" | "double" | null = null;
    let wordStarted = false;
    let assignmentPrefixValid = true;
    let assignmentNameLength = 0;
    let assignment = false;

    while (index < launchCommand.length) {
      const char = launchCommand[index] ?? "";
      if (quote === null && /\s/.test(char)) break;
      wordStarted = true;

      if (quote === "single") {
        if (char === "'") quote = null;
        else value += char;
        index += 1;
        continue;
      }

      if (quote === "double") {
        if (char === '"') {
          quote = null;
          index += 1;
          continue;
        }
        if (char === "\\") {
          const next = launchCommand[index + 1];
          if (next === undefined) return fallbackBinary;
          if (next === "\n") {
            index += 2;
            continue;
          }
          if (next === "$" || next === "`" || next === '"' || next === "\\") {
            value += next;
            index += 2;
            continue;
          }
          value += `\\${next}`;
          index += 2;
          continue;
        }
        value += char;
        index += 1;
        continue;
      }

      if (char === "'") {
        if (!assignment) assignmentPrefixValid = false;
        quote = "single";
        index += 1;
        continue;
      }
      if (char === '"') {
        if (!assignment) assignmentPrefixValid = false;
        quote = "double";
        index += 1;
        continue;
      }
      if (char === "\\") {
        const next = launchCommand[index + 1];
        if (next === undefined) return fallbackBinary;
        if (next === "\n") {
          index += 2;
          continue;
        }
        if (!assignment) assignmentPrefixValid = false;
        value += next;
        index += 2;
        continue;
      }
      if (char === "=" && !assignment) {
        assignment = assignmentPrefixValid && assignmentNameLength > 0;
        value += char;
        index += 1;
        continue;
      }
      if (!assignment) {
        const validNameChar =
          assignmentNameLength === 0 ? /[A-Za-z_]/.test(char) : /[A-Za-z0-9_]/.test(char);
        if (!validNameChar) assignmentPrefixValid = false;
        assignmentNameLength += 1;
      }
      value += char;
      index += 1;
    }

    if (!wordStarted || quote !== null) return fallbackBinary;
    if (!assignment) return value || fallbackBinary;
  }

  return fallbackBinary;
}

export function buildAgentResumePlan(
  agent: AgentName,
  agentSessionId: string,
  launchCommand = "",
  options?: AgentPlanOptions,
): AgentResumePlan {
  const binary = extractCommandBinary(launchCommand, agentAdapter(agent).command());
  return agentAdapter(agent).buildResumePlan(agentSessionId, binary, options);
}

export async function findAgentSessionId(
  agent: AgentName,
  worktreePath: string,
  options?: AgentSessionLookupOptions,
): Promise<string | null> {
  return agentAdapter(agent).findSessionId(worktreePath, options);
}

export async function readAgentConversation(
  agent: AgentName,
  ctx: ConversationReadContext,
): Promise<TranscriptEntry[] | null> {
  return agentAdapter(agent).readConversation(ctx);
}

export async function setupAgentHooks(args: {
  agent: AgentName;
  worktreePath: string;
  sessionToolDir: string;
  mcpBindings?: SidecarMcpBinding[];
  mcpExclude?: string[];
  restrictWrites?: boolean;
  cursorConfigDir?: string;
  claudeConfigDir?: string;
  modelsCacheHome?: string;
  managedAuth?: boolean;
  model?: string;
  reasoningEffort?: ProviderReasoningEffort;
  reasoningVariantNames?: string[];
}): Promise<{
  claudeSettingsPath?: string;
  claudeMcpConfigPath?: string;
  codexHomePath?: string;
  opencodeConfigContent?: string;
}> {
  return agentAdapter(args.agent).setup(args);
}

export function agentSessionConfig(
  agent: AgentName,
  args: { dataDir: string; sessionId: string; restrictWrites?: boolean },
): AgentSessionConfig {
  return agentAdapter(agent).sessionConfig?.(args) ?? {};
}

export function agentStateStrategy(agent: AgentName): AgentStateStrategy {
  return agentAdapter(agent).stateStrategy;
}

export function agentSendMode(agent: AgentName): AgentSendMode {
  return agentAdapter(agent).sendMode;
}

export function agentPastePlacement(agent: AgentName): PastePlacement | undefined {
  return agentAdapter(agent).pastePlacement;
}

export function agentInterruptKeys(agent: AgentName): readonly string[] {
  return agentAdapter(agent).interruptKeys;
}

export function agentProcessMatchers(agent: AgentName, launchCommand: string): string[] {
  return agentAdapter(agent).processMatchers(launchCommand);
}

export function agentWaitsForSubmitAck(agent: AgentName): boolean {
  return agentAdapter(agent).waitsForSubmitAck;
}

export function agentSubmitAckPacing(
  agent: AgentName,
  options?: { freshLaunch?: boolean; interactive?: boolean; slashCommand?: boolean },
): SubmitAckPacing {
  const adapter = agentAdapter(agent);
  if (options?.freshLaunch === true && adapter.launchSubmitAck) {
    return adapter.launchSubmitAck;
  }
  if (options?.interactive === true) {
    return INTERACTIVE_SUBMIT_ACK_PACING;
  }
  // A slash command can open a menu, so the early Enter is never safe for it.
  const firstWindowMs = options?.slashCommand === true ? undefined : adapter.submitAckFirstWindowMs;
  return {
    windowMs: adapter.submitAckWindowMs,
    maxResends: adapter.submitAckMaxResends,
    ...(firstWindowMs !== undefined ? { firstWindowMs } : {}),
  };
}

export async function agentEarlySubmitResendAllowed(
  agent: AgentName,
  ctx: AgentEarlyResendContext,
): Promise<boolean> {
  const gate = agentAdapter(agent).earlySubmitResendAllowed;
  if (!gate) return true;
  if (ctx.slashCommand) return false;
  return gate(ctx);
}

/**
 * Whether the agent has launch-send pacing of its own, meaning its short window
 * plus Enter resends are the launch send's whole recovery. Callers use this to
 * scope launch-send handling to those agents instead of an agent name.
 */
export function agentHasLaunchSubmitAck(agent: AgentName): boolean {
  return agentAdapter(agent).launchSubmitAck !== undefined;
}

export async function createAgentSubmitAckBinding(
  agent: AgentName,
  ctx: AgentSubmitAckContext,
): Promise<SubmitAckBinding | null> {
  const adapter = agentAdapter(agent);
  if (!adapter.submitAck) {
    return null;
  }
  return adapter.submitAck(ctx);
}

// Only opencode caches its own state (the others read their transcript on
// every classification); the session's cache there must not outlive a write.
export function invalidateAgentState(agent: AgentName, agentSessionId?: string): void {
  if (agentSessionId) agentAdapter(agent).invalidateState?.(agentSessionId);
}

// Rebinds a scan to a baseline persisted from an earlier binding of the same
// agent: the same matcher, bounded to turns recorded after that send.
export async function resumeAgentSubmitAckBinding(
  agent: AgentName,
  ctx: AgentSubmitAckContext,
  baseline: SubmitAckBaseline,
): Promise<SubmitAckBinding | null> {
  const adapter = agentAdapter(agent);
  if (!adapter.submitAck || baseline.agent !== agent) {
    return null;
  }
  return adapter.submitAck(ctx, baseline);
}

export function agentBusyQueuedSendAwaitsPrompt(agent: AgentName): boolean {
  return agentAdapter(agent).busyQueuedSendAwaitsPrompt;
}

export function agentQueuedSendPromptGraceMs(agent: AgentName): number {
  return agentAdapter(agent).queuedSendPromptGraceMs;
}
