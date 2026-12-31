import { randomUUID } from "node:crypto";
import { run, type RunnerHandle } from "@grammyjs/runner";
import { Bot, type Context } from "grammy";
import { logSpurEvent } from "../event-log.js";
import {
  readSession,
  readTelegramAllocation,
  readTelegramBindings,
  readTelegramHandoffForSuccessor,
  readTelegramLastUpdateId,
  findTelegramChoice,
  findTelegramMessageQuestion,
  findTelegramQuestionMessages,
  findTelegramMessageSession,
  readTelegramReplyTarget,
  recordTelegramMessages,
  takeTelegramChoice,
  telegramBindingKey,
  writeTelegramBindings,
  writeTelegramOffer,
  writeTelegramReplyTarget,
} from "../metadata.js";
import {
  TELEGRAM_CHOICE_CALLBACK_PREFIX,
  TELEGRAM_CHOICE_TTL_MS,
  TELEGRAM_MESSAGE_EVENT,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS,
  type SendMessageAttachment,
  type TelegramAutoSpawnConfig,
  type TelegramBinding,
  type TelegramBotIdentity,
  type TelegramChoice,
  type TelegramMessageEventData,
  type TelegramSourceConfig,
  type TelegramConversation,
} from "../types.js";
import type {
  SourceHandle,
  SourceModule,
  SourceProjectListItem,
  SourceSpawnSessionRequest,
  SourceSessionListItem,
  SourceStartDeps,
  StoppedTelegramTextAdmission,
} from "./types.js";
import {
  formatTelegramSessionLabel,
  telegramErrorDetail,
  telegramTopicIsDeleting,
} from "../telegram-source-state.js";
import { SESSION_ID_PATTERN } from "../session-memory.js";
import { telegramStatusEmoji } from "../telegram-status-emoji.js";
import { ConsentRejectedError, type ConsentRejectReason } from "../review-interface-consent.js";
import {
  MAX_REQUEST_ANSWER_TEXT,
  RequestSupersededError,
  type RequestAnswer,
} from "../session-request.js";
import {
  TelegramWorkbench,
  WORKBENCH_CALLBACK_PREFIX,
  renderLauncher,
  renderSettings,
  renderInbox,
  renderDetail,
  workbenchPage,
  type WorkbenchCard,
  type WorkbenchOwner,
  type WorkbenchView,
  type LaunchCard,
} from "./telegram-workbench.js";

const WATCH_CALLBACK_PREFIX = "spur_watch:";
const SPAWN_CALLBACK_PREFIX = "spur_spawn:";
const SPAWN_PROJECT_CALLBACK_PREFIX = "spur_sproj:";
const PROJECT_CALLBACK_PREFIX = "spur_project:";
const PROJECTS_MENU_CALLBACK = "spur_projects";
const PENDING_SPAWN_TTL_MS = 10 * 60_000;
const MAX_PENDING_SPAWNS = 100;
const SPAWN_EXPIRED_TEXT = "Spawn expired. Run /spawn again.";
const UNDELIVERED_TEXT = "Message not delivered. Send it again.";

const TELEGRAM_COMMANDS = [
  { command: "start", description: "Show Spur bot help" },
  { command: "help", description: "Show Spur bot help" },
  { command: "agents", description: "List active Spur agents" },
  { command: "watch", description: "Bind this chat to a Spur agent" },
  { command: "spawn", description: "Spawn a new Spur agent" },
  { command: "new", description: "Launch a task with project defaults" },
  { command: "work", description: "Inspect tasks needing attention" },
  { command: "unwatch", description: "Unbind this chat" },
  { command: "complete", description: "Complete this topic's Spur session" },
  { command: "kill", description: "Kill this topic's Spur session" },
] as const;

interface TelegramFile {
  file_id: string;
  file_unique_id: string;
  file_size?: number;
  file_name?: string;
  mime_type?: string;
}

interface TelegramTextMessage {
  message_id: number;
  message_thread_id?: number | undefined;
  is_topic_message?: true;
  text?: string;
  caption?: string;
  photo?: (TelegramFile & { width: number; height: number })[];
  media_group_id?: string;
  document?: TelegramFile;
  audio?: TelegramFile;
  video?: TelegramFile;
  animation?: TelegramFile;
  video_note?: TelegramFile;
  sticker?: TelegramFile & { is_animated?: boolean; is_video?: boolean };
  chat: {
    id: number;
  };
  from?: {
    id: number;
    username?: string;
  };
  reply_to_message?: {
    message_id: number;
    text?: string;
    from?: { id: number };
  };
  voice?: TelegramFile & { duration: number };
}

interface TelegramTextContext {
  me?: { id?: number; username?: string };
  update?: {
    update_id?: number;
  };
  message?: TelegramTextMessage;
  reply(text: string, options?: unknown): Promise<TelegramSentMessage | undefined>;
  api?: {
    editMessageText(
      chatId: number,
      messageId: number,
      text: string,
      other?: { reply_markup?: TelegramInlineMarkup },
    ): Promise<unknown>;
    sendMessage(
      chatId: number,
      text: string,
      other?: { message_thread_id?: number; reply_markup?: TelegramInlineMarkup },
    ): Promise<TelegramSentMessage>;
    getFile(fileId: string, signal?: AbortSignal): Promise<{ file_path?: string }>;
    editMessageReplyMarkup(
      chatId: number,
      messageId: number,
      other: { reply_markup: TelegramInlineMarkup },
    ): Promise<unknown>;
  };
  getFile?(signal?: AbortSignal): Promise<{ file_path?: string }>;
}

interface TelegramSentMessage {
  message_id?: number;
}

interface TelegramInlineMarkup {
  inline_keyboard: { text: string; callback_data?: string; url?: string }[][];
}

interface TelegramCallbackContext {
  update?: {
    update_id?: number;
  };
  callbackQuery?: {
    data?: string;
    message?: {
      message_id?: number;
      date?: number;
      message_thread_id?: number | undefined;
      is_topic_message?: true;
      text?: string;
      reply_markup?: TelegramInlineMarkup;
      chat: {
        id: number;
      };
    };
    from?: {
      id: number;
      username?: string;
    };
  };
  answerCallbackQuery(text?: string | { text: string; show_alert?: boolean }): Promise<unknown>;
  editMessageText?(text: string, options?: unknown): Promise<unknown>;
  editMessageReplyMarkup?(other: { reply_markup: TelegramInlineMarkup }): Promise<unknown>;
  reply?(text: string, options?: unknown): Promise<unknown>;
  api?: TelegramTextContext["api"];
}

interface TelegramRuntime {
  deps: SourceStartDeps<TelegramSourceConfig>;
  bindings: Map<string, TelegramBinding>;
  lastUpdateId?: number;
  botIdentity?: TelegramBotIdentity;
  pendingSpawns: Map<string, TelegramPendingSpawn>;
  autoSpawnInFlight: Set<string>;
  mediaAbort: AbortController;
  mediaGroups: Map<string, TelegramMediaGroup>;
  closedMediaGroups: Map<string, { expiresAt: number; messageIds: Set<number> }>;
  /** Voice-retry tokens whose click is still downloading or transcribing. */
  voiceRetriesInFlight: Set<string>;
  workbench: TelegramWorkbench;
  persistBindings(): Promise<void>;
  drainWrites(): Promise<void>;
}

type TelegramAgentName = "claude" | "codex" | "cursor" | "opencode";

/**
 * Discriminated by `project`: `undefined` means "awaiting a project pick" —
 * `projects`/`nonce` back the currently displayed `spur_sproj:` keyboard and
 * a callback with a mismatched nonce or index is rejected. Once `project` is
 * set, the record is "awaiting a prompt" and free text spawns with it.
 */
interface TelegramPendingSpawn {
  agent: TelegramAgentName;
  expiresAt: number;
  projects: string[];
  nonce: string;
  project?: string;
  prompt?: string;
}

type TelegramCommand =
  | { kind: "complete" | "kill"; invalidArgs: boolean }
  | { kind: "new"; task?: string }
  | { kind: "work" }
  | {
      kind: "help";
    }
  | {
      kind: "watch";
      sessionId: string;
    }
  | {
      kind: "watch_menu";
    }
  | {
      kind: "invalid_watch";
    }
  | {
      kind: "unwatch";
    }
  | {
      kind: "agents";
    }
  | {
      kind: "spawn_menu";
    }
  | {
      kind: "spawn";
      agent: TelegramAgentName;
      prompt?: string;
    };

export function parseTelegramCommand(text: string, botUsername?: string): TelegramCommand | null {
  const trimmed = text.trim();
  const match = trimmed.match(/^\/([a-zA-Z0-9_]+)(?:@([a-zA-Z0-9_]+))?(?:\s+([\s\S]*))?$/);
  if (!match) return null;
  const [, command, mention, rest] = match;
  if (!command) return null;
  if (mention && botUsername && mention.toLowerCase() !== botUsername.toLowerCase()) {
    return null;
  }
  const args = rest?.trim();
  switch (command) {
    case "complete":
    case "kill":
      if (mention && !botUsername) return null;
      return { kind: command, invalidArgs: Boolean(args) };
    case "new":
      return args ? { kind: "new", task: args } : { kind: "new" };
    case "work":
      return { kind: "work" };
    case "start":
    case "help":
      return { kind: "help" };
    case "agents":
      return { kind: "agents" };
    case "watch": {
      if (!args) return { kind: "watch_menu" };
      const parts = args.split(/\s+/);
      const sessionId = parts[0];
      return parts.length === 1 && sessionId
        ? { kind: "watch", sessionId }
        : { kind: "invalid_watch" };
    }
    case "unwatch":
      return { kind: "unwatch" };
    case "spawn": {
      if (!args) return { kind: "spawn_menu" };
      const [agent, ...promptParts] = args.split(/\s+/);
      if (agent && isTelegramAgentName(agent)) {
        const prompt = promptParts.join(" ").trim();
        return prompt ? { kind: "spawn", agent, prompt } : { kind: "spawn", agent };
      }
      return null;
    }
    default:
      return null;
  }
}

function mergePersistedBindings(
  runtime: TelegramRuntime,
  removeKeys: Set<string> = new Set(),
): void {
  const persisted = readTelegramBindings(
    runtime.deps.dataDir,
    runtime.deps.projectId,
    runtime.deps.sourceId,
  );
  for (const [key, binding] of persisted) {
    if (!removeKeys.has(key) && !runtime.bindings.has(key)) {
      runtime.bindings.set(key, binding);
    }
  }
}

function lastTelegramUpdateId({ deps, lastUpdateId }: TelegramRuntime): number {
  return Math.max(
    lastUpdateId ?? -1,
    readTelegramLastUpdateId(deps.dataDir, deps.projectId, deps.sourceId) ?? -1,
  );
}

async function rememberUpdate(
  runtime: TelegramRuntime,
  update?: { update_id?: number },
  reconcileKey?: string,
): Promise<boolean> {
  const updateId = update?.update_id;
  if (typeof updateId === "number" && Number.isInteger(updateId)) {
    if (updateId <= lastTelegramUpdateId(runtime)) return false;
    runtime.lastUpdateId = updateId;
  } else if (reconcileKey === undefined) return true;
  try {
    await runtime.persistBindings();
  } catch (error) {
    logPersistError(runtime.deps, error);
  }
  return true;
}

function logPersistError(deps: SourceStartDeps<TelegramSourceConfig>, error: unknown): void {
  const message = errorText(error);
  deps.logger.warn?.(
    `[source:${deps.projectId}/${deps.sourceId}] telegram state persist failed: ${message}`,
  );
}

function isSameTelegramTarget(
  binding: Pick<TelegramBinding, "chatId" | "messageThreadId">,
  chatId: number,
  messageThreadId?: number,
): boolean {
  return binding.chatId === chatId && binding.messageThreadId === messageThreadId;
}

function telegramPendingSpawnKey(
  chatId: number,
  messageThreadId: number | undefined,
  userId: number,
): string {
  return `${telegramBindingKey(chatId, messageThreadId)}:${userId}`;
}

function clearPendingSpawn(
  runtime: TelegramRuntime,
  chatId: number,
  messageThreadId: number | undefined,
  userId: number,
): void {
  runtime.pendingSpawns.delete(telegramPendingSpawnKey(chatId, messageThreadId, userId));
}

function prunePendingSpawns(runtime: TelegramRuntime): void {
  const now = Date.now();
  for (const [key, pending] of runtime.pendingSpawns) {
    if (pending.expiresAt < now) {
      runtime.pendingSpawns.delete(key);
    }
  }
  while (runtime.pendingSpawns.size >= MAX_PENDING_SPAWNS) {
    const oldestKey = runtime.pendingSpawns.keys().next().value;
    if (typeof oldestKey !== "string") return;
    runtime.pendingSpawns.delete(oldestKey);
  }
}

/**
 * Reads the pending spawn without deleting it, TTL-checked first. Lets
 * `routeTelegramPrompt` distinguish "awaiting a project pick" (record must
 * survive free text) from "awaiting a prompt" (record is consumed by it,
 * via an explicit `clearPendingSpawn`) before deciding what to do with it.
 */
function peekPendingSpawn(
  runtime: TelegramRuntime,
  chatId: number,
  messageThreadId: number | undefined,
  userId: number,
): TelegramPendingSpawn | "expired" | null {
  const pending = runtime.pendingSpawns.get(
    telegramPendingSpawnKey(chatId, messageThreadId, userId),
  );
  if (!pending) return null;
  return pending.expiresAt >= Date.now() ? pending : "expired";
}

function telegramMessageThreadId(
  message: Pick<TelegramTextMessage, "chat" | "message_thread_id" | "is_topic_message">,
  candidate = message.message_thread_id,
): number | undefined {
  return message.chat.id < 0 && message.is_topic_message !== true ? undefined : candidate;
}

function isAllowed(
  config: TelegramSourceConfig,
  chatId: number,
  from?: { id: number; username?: string },
): boolean {
  if (!from) return false;
  const allowedUsers = config.allowedUsers ? new Set(config.allowedUsers) : null;
  const allowedChats = config.allowedChats ? new Set(config.allowedChats) : null;
  if (!allowedUsers?.has(from.id)) return false;
  if (allowedChats && !allowedChats.has(chatId)) return false;
  return true;
}

/** Tell an allowed sender their update failed; never rethrows, never retries. */
async function noticeUndelivered(
  deps: SourceStartDeps<TelegramSourceConfig>,
  ctx: TelegramTextContext | TelegramCallbackContext,
): Promise<void> {
  const message = "message" in ctx ? ctx.message : undefined;
  const callback = "callbackQuery" in ctx ? ctx.callbackQuery : undefined;
  const chat = message?.chat ?? callback?.message?.chat;
  const from = message?.from ?? callback?.from;
  if (!chat || !isAllowed(deps.config, chat.id, from)) return;
  try {
    await ctx.reply?.(UNDELIVERED_TEXT);
  } catch (error) {
    deps.logger.warn?.(
      `[source:${deps.projectId}/${deps.sourceId}] telegram undelivered notice failed: ${redactedErrorText(deps, error)}`,
    );
  }
}

function eventData(
  message: TelegramTextMessage,
  sessionId: string,
  text: string,
): TelegramMessageEventData {
  if (!message.from) {
    throw new Error("Telegram message must include a user");
  }
  return {
    sessionId,
    chatId: message.chat.id,
    ...(message.message_thread_id !== undefined
      ? { messageThreadId: message.message_thread_id }
      : {}),
    userId: message.from.id,
    ...(message.from.username ? { username: message.from.username } : {}),
    messageId: message.message_id,
    text,
  };
}

async function allSessions(
  deps: SourceStartDeps<TelegramSourceConfig>,
): Promise<SourceSessionListItem[]> {
  return deps.listSessions ? deps.listSessions() : [];
}

async function findSession(
  deps: SourceStartDeps<TelegramSourceConfig>,
  sessionId: string,
): Promise<SourceSessionListItem | null> {
  if (!deps.getSession) throw new Error("Telegram source requires getSession");
  return deps.getSession(sessionId);
}

function sessionLabel(session: SourceSessionListItem): string {
  const emoji = telegramStatusEmoji(session.state);
  const title = session.title?.trim();
  const label = title
    ? `${emoji} ${session.id} ${session.state} — ${title}`
    : `${emoji} ${session.id} ${session.agent} ${session.state}`;
  return label.length <= 64 ? label : `${label.slice(0, 61)}...`;
}

function groupSessionsByProject(
  sessions: SourceSessionListItem[],
): Map<string, SourceSessionListItem[]> {
  const grouped = new Map<string, SourceSessionListItem[]>();
  for (const session of sessions) {
    const list = grouped.get(session.project) ?? [];
    list.push(session);
    grouped.set(session.project, list);
  }
  return grouped;
}

function buildProjectMenuKeyboard(
  grouped: Map<string, SourceSessionListItem[]>,
): { text: string; callback_data: string }[][] {
  return Array.from(grouped.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([projectId, projectSessions]) => [
      {
        text: `${projectId} (${projectSessions.length})`,
        callback_data: `${PROJECT_CALLBACK_PREFIX}${projectId}`,
      },
    ]);
}

function buildSessionMenuKeyboard(
  sessions: SourceSessionListItem[],
): { text: string; callback_data: string }[][] {
  const rows = sessions
    .sort((left, right) => left.id.localeCompare(right.id))
    .map((session) => [
      {
        text: sessionLabel(session),
        callback_data: `${WATCH_CALLBACK_PREFIX}${session.id}`,
      },
    ]);
  rows.push([
    {
      text: "« Back to projects",
      callback_data: PROJECTS_MENU_CALLBACK,
    },
  ]);
  return rows;
}

function isTelegramAgentName(value: string): value is TelegramAgentName {
  return value === "claude" || value === "codex" || value === "cursor" || value === "opencode";
}

async function sendWatchMenu(ctx: TelegramTextContext, runtime: TelegramRuntime): Promise<void> {
  const sessions = await allSessions(runtime.deps);
  if (sessions.length === 0) {
    await ctx.reply("No active Spur sessions.");
    return;
  }
  const grouped = groupSessionsByProject(sessions);
  await ctx.reply("Select a project:", {
    reply_markup: {
      inline_keyboard: buildProjectMenuKeyboard(grouped),
    },
  });
}

async function sendHelp(ctx: TelegramTextContext): Promise<void> {
  await ctx.reply(
    [
      "Spur Telegram bot",
      "",
      "/agents - list active agents",
      "/watch - choose an agent for this chat",
      "/watch <sessionId> - bind directly",
      "/spawn - choose an agent, then a project, then send task",
      "/spawn <agent> <task> - choose a project, then create an agent with that task",
      "/new <task> - launch with displayed project defaults",
      "/work - inspect Attention, Working, and Recent tasks",
      "/unwatch - unbind this chat",
      "/complete - complete this topic's session; keep PR open",
      "/kill - kill this topic's session; requires saved and pushed work",
      "",
      "Plain text goes to the bound agent. Commands stay in Telegram.",
    ].join("\n"),
  );
}

async function sendSpawnMenu(ctx: TelegramTextContext): Promise<void> {
  await ctx.reply("Select an agent to spawn:", {
    reply_markup: {
      inline_keyboard: [
        [
          { text: "codex", callback_data: `${SPAWN_CALLBACK_PREFIX}codex` },
          { text: "claude", callback_data: `${SPAWN_CALLBACK_PREFIX}claude` },
          { text: "cursor", callback_data: `${SPAWN_CALLBACK_PREFIX}cursor` },
          { text: "opencode", callback_data: `${SPAWN_CALLBACK_PREFIX}opencode` },
        ],
      ],
    },
  });
}

function buildSpawnProjectKeyboard(
  projects: SourceProjectListItem[],
  nonce: string,
): { text: string; callback_data: string }[][] {
  return projects.map((project, index) => [
    {
      text: project.name,
      callback_data: `${SPAWN_PROJECT_CALLBACK_PREFIX}${nonce}:${index}`,
    },
  ]);
}

function newSpawnNonce(): string {
  return Math.random().toString(36).slice(2, 8);
}

/**
 * Entry point for both `/spawn <agent>` and the `spur_spawn:` callback: lists
 * the spawnable projects, auto-picks when there's exactly one (no keyboard —
 * every downstream reply names the project instead), otherwise stores a
 * fresh `nonce`-tagged snapshot on the pending record and sends the picker.
 * `prompt`, when supplied (`/spawn <agent> <task>`), is held on the record
 * and fires the spawn as soon as a project is picked instead of asking for
 * one.
 */
async function requestSpawnProject(
  runtime: TelegramRuntime,
  ctx: Pick<TelegramTextContext, "reply">,
  chatId: number,
  messageThreadId: number | undefined,
  userId: number,
  agent: TelegramAgentName,
  prompt?: string,
): Promise<void> {
  const deps = runtime.deps;
  // Every `/spawn` (and `spur_spawn:` callback) attempt overwrites whatever
  // pending record a previous attempt left behind, on every outcome —
  // otherwise a live record from an earlier `/spawn` can survive an
  // immediate single-project spawn below and let the NEXT free text spawn a
  // second, unrequested agent.
  clearPendingSpawn(runtime, chatId, messageThreadId, userId);
  let projects: SourceProjectListItem[] | null;
  try {
    projects = deps.listProjects ? await deps.listProjects() : null;
  } catch (error) {
    await ctx.reply(`Cannot list projects: ${redactedErrorText(deps, error)}`);
    return;
  }
  if (projects === null) {
    await ctx.reply("Cannot list projects.");
    return;
  }
  if (projects.length === 0) {
    await ctx.reply("No projects configured.");
    return;
  }
  prunePendingSpawns(runtime);
  const key = telegramPendingSpawnKey(chatId, messageThreadId, userId);
  if (projects.length === 1) {
    const project = projects[0]?.id;
    if (project === undefined) {
      await ctx.reply("Cannot list projects.");
      return;
    }
    if (prompt !== undefined) {
      await bindSpawnedSession(runtime, ctx, chatId, messageThreadId, { agent, project, prompt });
      return;
    }
    runtime.pendingSpawns.set(key, {
      agent,
      expiresAt: Date.now() + PENDING_SPAWN_TTL_MS,
      projects: [project],
      nonce: "",
      project,
    });
    await ctx.reply(`Send task prompt for new ${agent} Spur agent in ${project}.`);
    return;
  }
  const nonce = newSpawnNonce();
  runtime.pendingSpawns.set(key, {
    agent,
    expiresAt: Date.now() + PENDING_SPAWN_TTL_MS,
    projects: projects.map((project) => project.id),
    nonce,
    ...(prompt !== undefined ? { prompt } : {}),
  });
  await ctx.reply(`Select a project for the new ${agent} agent:`, {
    reply_markup: { inline_keyboard: buildSpawnProjectKeyboard(projects, nonce) },
  });
}

export function wrapTelegramSpawnPrompt(taskText: string): string {
  return [
    taskText,
    "",
    "Source: telegram. The requester only sees messages you send with:",
    '"$SPUR_SESSION_TOOL_DIR/spur" source reply "<message>"',
    'Ask questions with "$SPUR_STATUS_COMMAND" needs_input --revision <retained-revision> --question "<question>" [--option <label[=value]>]...; repeat --question to batch them, answers arrive together as one message. Never use native question tools. Format with Markdown (**bold**, `code`, ``` blocks, [text](url)), never HTML tags: they show literally.',
    "Your terminal output is invisible to them. Reply when you need input and when the task completes, with a short result summary.",
  ].join("\n");
}

async function editOrReply(
  ctx: Pick<TelegramTextContext, "reply" | "api">,
  chatId: number,
  statusMessageId: number | undefined,
  text: string,
  markup?: TelegramInlineMarkup,
): Promise<number | undefined> {
  const other = markup ? { reply_markup: markup } : undefined;
  if (statusMessageId !== undefined && ctx.api) {
    try {
      if (other) await ctx.api.editMessageText(chatId, statusMessageId, text, other);
      else await ctx.api.editMessageText(chatId, statusMessageId, text);
      return statusMessageId;
    } catch {
      // fall through to reply
    }
  }
  return extractMessageId(await (other ? ctx.reply(text, other) : ctx.reply(text)));
}

type TelegramSpawnOutcome =
  | { phase: "not_submitted"; error?: unknown }
  | { phase: "submitted_unknown"; error: unknown }
  | {
      phase: "created";
      session: SourceSessionListItem;
      bound: boolean;
      conversation?: TelegramConversation;
      error?: unknown;
    };

async function bindSpawnedSession(
  runtime: TelegramRuntime,
  ctx: Pick<TelegramTextContext, "reply" | "api">,
  chatId: number,
  messageThreadId: number | undefined,
  request: SourceSpawnSessionRequest,
  options?: { current(): boolean; created(): void },
  stillCurrent?: () => boolean,
): Promise<TelegramSpawnOutcome> {
  const deps = runtime.deps;
  let submitted = false;
  let created: SourceSessionListItem | undefined;
  let bound = false;
  let statusMessageId: number | undefined;
  const current = (): boolean =>
    !deps.signal.aborted && (!options || options.current()) && (!stillCurrent || stillCurrent());
  try {
    if (!current()) return { phase: "not_submitted" };
    if (!deps.spawnSession) {
      if (!options) await ctx.reply("Spur spawn is not available for this Telegram source.");
      return { phase: "not_submitted" };
    }
    if (!options) {
      try {
        const status = await ctx.reply(`Spawning ${request.agent} agent...`);
        statusMessageId = extractMessageId(status);
      } catch (error) {
        deps.logger.warn?.(
          `[source:${deps.projectId}/${deps.sourceId}] telegram spawn progress failed: ${redactedErrorText(deps, error)}`,
        );
      }
    }
    if (!current()) return { phase: "not_submitted" };
    submitted = true;
    const session = await deps.spawnSession({
      ...request,
      prompt:
        deps.config.chatId !== undefined && deps.config.chatId < 0
          ? wrapTelegramSpawnPrompt(request.prompt ?? "")
          : (request.prompt ?? ""),
      telegramOrigin: {
        projectId: deps.projectId,
        sourceId: deps.sourceId,
        chatId,
        ...(messageThreadId !== undefined ? { messageThreadId } : {}),
      },
    });
    created = session;
    options?.created();
    if (!current()) {
      return { phase: "created", session, bound: false };
    }
    const conversation = await bindTelegramThread(runtime, chatId, messageThreadId, session.id);
    bound = conversation.kind === "topic";
    rememberSent(deps, session.id, chatId, statusMessageId);
    if (!options)
      await editOrReply(
        ctx,
        chatId,
        statusMessageId,
        `Spawned ${session.id}. ${conversationText(conversation)}`,
      );
    return { phase: "created", session, bound, conversation };
  } catch (error) {
    if (
      created &&
      runtime.bindings.get(telegramBindingKey(chatId, messageThreadId))?.sessionId === created.id
    )
      bound = true;
    if (!options) {
      try {
        await editOrReply(
          ctx,
          chatId,
          statusMessageId,
          created
            ? `Created ${created.id}. ${bound ? "Bound; notification failed" : "Binding failed"}. Use /work to inspect.`
            : `Spawn failed: ${redactedErrorText(deps, error)}`,
        );
      } catch (noticeError) {
        logPersistError(deps, noticeError);
      }
    }
    return created
      ? { phase: "created", session: created, bound, error }
      : submitted
        ? { phase: "submitted_unknown", error }
        : { phase: "not_submitted", error };
  }
}

/**
 * Records input in the checked assigned topic, preserving its pending placeholder.
 */
function recordTelegramReplyTarget(
  deps: SourceStartDeps<TelegramSourceConfig>,
  target: {
    sessionId: string;
    chatId: number;
    messageThreadId?: number;
    statusMessageId?: number;
  },
): void {
  const previous = readTelegramReplyTarget(deps.dataDir, target.sessionId);
  const sameTarget =
    previous !== null &&
    previous.projectId === deps.projectId &&
    previous.sourceId === deps.sourceId &&
    isSameTelegramTarget(previous, target.chatId, target.messageThreadId);
  const carriedStatus = sameTarget ? previous.statusMessageId : undefined;
  const lastInboundAt = new Date().toISOString();
  const keepsNewStatus =
    target.statusMessageId !== undefined &&
    (target.chatId > 0 || target.messageThreadId !== undefined);
  const statusMessageId = keepsNewStatus ? target.statusMessageId : carriedStatus;
  writeTelegramReplyTarget(deps.dataDir, {
    sessionId: target.sessionId,
    projectId: deps.projectId,
    sourceId: deps.sourceId,
    chatId: target.chatId,
    ...(target.messageThreadId !== undefined ? { messageThreadId: target.messageThreadId } : {}),
    ...(statusMessageId !== undefined ? { statusMessageId } : {}),
    ...(sameTarget && previous.topicName !== undefined ? { topicName: previous.topicName } : {}),
    ...(sameTarget && previous.pendingTopicName !== undefined
      ? { pendingTopicName: previous.pendingTopicName }
      : {}),
    ...(sameTarget && previous.lastPostedQuestion !== undefined
      ? { lastPostedQuestion: previous.lastPostedQuestion }
      : {}),
    ...(sameTarget && previous.attemptedNotices !== undefined
      ? { attemptedNotices: previous.attemptedNotices }
      : {}),
    ...(previous?.lastReplyAt !== undefined ? { lastReplyAt: previous.lastReplyAt } : {}),
    lastInboundAt,
  });
}

async function bindTelegramThread(
  runtime: TelegramRuntime,
  chatId: number,
  messageThreadId: number | undefined,
  sessionId: string,
): Promise<TelegramConversation> {
  const deps = runtime.deps;
  if (!deps.telegramConversations) throw new Error("Telegram conversations unavailable");
  const conversation = await deps.telegramConversations.ensureTopic(sessionId, {
    projectId: deps.projectId,
    sourceId: deps.sourceId,
    chatId,
    ...(messageThreadId !== undefined ? { messageThreadId } : {}),
  });
  runtime.bindings.clear();
  mergePersistedBindings(runtime);
  return conversation;
}

async function unbindTelegramThread(
  runtime: TelegramRuntime,
  chatId: number,
  messageThreadId: number | undefined,
): Promise<{ deleted: boolean; binding: TelegramBinding | undefined }> {
  const deps = runtime.deps;
  const key = telegramBindingKey(chatId, messageThreadId);
  const binding = readTelegramBindings(deps.dataDir, deps.projectId, deps.sourceId).get(key);
  if (!binding) return { deleted: false, binding: undefined };
  if (!deps.telegramConversations) throw new Error("Telegram conversations unavailable");
  const deleted = await deps.telegramConversations.unwatch(binding.sessionId, {
    projectId: deps.projectId,
    sourceId: deps.sourceId,
    chatId,
    ...(messageThreadId !== undefined ? { messageThreadId } : {}),
  });
  runtime.bindings.clear();
  mergePersistedBindings(runtime);
  return { deleted, binding };
}

function conversationText(conversation: TelegramConversation): string {
  return conversation.kind === "disabled"
    ? "Telegram conversation unavailable; configure a forum chatId."
    : `Continue in [agent topic](https://t.me/c/${String(conversation.chatId).replace(/^-100/, "")}/${conversation.messageThreadId}).`;
}

function conversationIsCurrent(
  deps: SourceStartDeps<TelegramSourceConfig>,
  sessionId: string,
  conversation: TelegramConversation,
): conversation is Extract<TelegramConversation, { kind: "topic" }> {
  if (conversation.kind !== "topic" || deps.config.chatId !== conversation.chatId) return false;
  const record = readSession(deps.dataDir, sessionId);
  if (record?.status === "completed" || record?.status === "killed") return false;
  const target = readTelegramReplyTarget(deps.dataDir, sessionId);
  return (
    target?.projectId === conversation.projectId &&
    target.sourceId === conversation.sourceId &&
    target.chatId === conversation.chatId &&
    target.messageThreadId === conversation.messageThreadId &&
    readTelegramBindings(deps.dataDir, conversation.projectId, conversation.sourceId).get(
      telegramBindingKey(conversation.chatId, conversation.messageThreadId),
    )?.sessionId === sessionId &&
    !telegramTopicIsDeleting(deps.dataDir, conversation.chatId, conversation.messageThreadId)
  );
}

async function guardAgentInput(
  runtime: TelegramRuntime,
  ctx: Pick<TelegramTextContext, "reply">,
  message: TelegramTextMessage,
  sessionId: string,
): Promise<TelegramConversation | null> {
  const conversation = await bindTelegramThread(
    runtime,
    message.chat.id,
    message.message_thread_id,
    sessionId,
  );
  if (
    !conversationIsCurrent(runtime.deps, sessionId, conversation) ||
    !isSameTelegramTarget(conversation, message.chat.id, message.message_thread_id)
  ) {
    await ctx.reply(conversationText(conversation));
    return null;
  }
  return conversation;
}

type AutoSpawnAcquireResult =
  | { status: "off" }
  | { status: "busy" }
  | { status: "acquired"; autoSpawn: TelegramAutoSpawnConfig };

function tryAcquireAutoSpawn(runtime: TelegramRuntime, key: string): AutoSpawnAcquireResult {
  const autoSpawn = runtime.deps.config.autoSpawn;
  if (autoSpawn?.enabled !== true) return { status: "off" };
  if (runtime.autoSpawnInFlight.has(key)) return { status: "busy" };
  runtime.autoSpawnInFlight.add(key);
  return { status: "acquired", autoSpawn };
}

async function runAutoSpawn(
  runtime: TelegramRuntime,
  ctx: Pick<TelegramTextContext, "reply" | "api">,
  chatId: number,
  messageThreadId: number | undefined,
  text: string,
  key: string,
  autoSpawn: TelegramAutoSpawnConfig,
  attachments?: SendMessageAttachment[],
  stillCurrent?: () => boolean,
): Promise<void> {
  try {
    await bindSpawnedSession(
      runtime,
      ctx,
      chatId,
      messageThreadId,
      {
        project: autoSpawn.project,
        agent: autoSpawn.agent,
        ...(autoSpawn.model !== undefined ? { model: autoSpawn.model } : {}),
        ...(autoSpawn.selfDestruct !== undefined ? { selfDestruct: autoSpawn.selfDestruct } : {}),
        prompt: text,
        ...(attachments ? { attachments } : {}),
      },
      undefined,
      stillCurrent,
    );
  } finally {
    runtime.autoSpawnInFlight.delete(key);
  }
}

function workbenchCurrent(runtime: TelegramRuntime, card: WorkbenchCard): boolean {
  return (
    !runtime.deps.signal.aborted &&
    isAllowed(runtime.deps.config, card.owner.chatId, { id: card.owner.userId }) &&
    runtime.workbench.current(card)
  );
}

async function launchProjects(
  runtime: TelegramRuntime,
  card: LaunchCard,
): Promise<SourceProjectListItem[]> {
  if (!runtime.deps.listProjects) throw new Error("Project listing unavailable");
  return runtime.workbench.projects(card.owner, await runtime.deps.listProjects());
}

async function workbenchView(
  runtime: TelegramRuntime,
  card: WorkbenchCard,
): Promise<WorkbenchView> {
  const capability = runtime.deps.workbench;
  if (!capability || !runtime.deps.listProjects) throw new Error("Workbench unavailable");
  if (card.kind === "launch") {
    const projects = await launchProjects(runtime, card);
    const visible = workbenchPage(projects, card.page);
    card.page = visible.index;
    if (card.project !== undefined) {
      if (!projects.some((entry) => entry.id === card.project))
        throw new Error("Project unavailable");
      return renderSettings(
        card,
        await capability.launchOptions({
          project: card.project,
          ...(card.agent ? { agent: card.agent } : {}),
          ...(card.mode ? { mode: card.mode } : {}),
        }),
      );
    }
    const options = await Promise.all(
      visible.items.map(async ({ id }) => {
        try {
          return await capability.launchOptions({ project: id });
        } catch {
          return null;
        }
      }),
    );
    return renderLauncher(
      card,
      projects,
      options.filter((entry) => entry !== null),
    );
  }
  if (card.sessionId) {
    const session = await capability.getSession(card.sessionId);
    const projects = await runtime.deps.listProjects();
    return renderDetail(
      card,
      session,
      projects.some((project) => project.id === session.project),
    );
  }
  return renderInbox(card, await capability.listSessions());
}

async function editWorkbenchCard(
  ctx: TelegramCallbackContext,
  runtime: TelegramRuntime,
  card: WorkbenchCard,
  view: WorkbenchView,
): Promise<void> {
  if (!workbenchCurrent(runtime, card)) return;
  const options = { reply_markup: runtime.workbench.keyboard(card, view) };
  if (ctx.editMessageText) {
    try {
      await ctx.editMessageText(view.text, options);
      return;
    } catch (error) {
      logPersistError(runtime.deps, error);
    }
  }
  if (!workbenchCurrent(runtime, card)) return;
  const sent = await ctx.reply?.(view.text, options);
  if (!workbenchCurrent(runtime, card)) return;
  const messageId = extractMessageId(sent as TelegramSentMessage | undefined);
  if (messageId === undefined) {
    card.token = undefined;
    return;
  }
  card.messageId = messageId;
}

async function bindWorkbenchSession(
  ctx: TelegramCallbackContext,
  runtime: TelegramRuntime,
  card: WorkbenchCard,
  session: SourceSessionListItem,
): Promise<TelegramConversation> {
  const { chatId, threadId, userId } = card.owner;
  clearPendingSpawn(runtime, chatId, threadId, userId);
  return bindTelegramThread(runtime, chatId, threadId, session.id);
}

async function notifyUnboundWorkbenchResult(
  ctx: TelegramCallbackContext,
  runtime: TelegramRuntime,
  card: WorkbenchCard,
  session: SourceSessionListItem,
): Promise<void> {
  if (
    isAborted(runtime.deps) ||
    !isAllowed(runtime.deps.config, card.owner.chatId, { id: card.owner.userId })
  )
    return;
  try {
    await ctx.reply?.(
      `Task ${session.id} is available but not bound here. Use /work to inspect and continue it.`,
    );
  } catch (error) {
    logPersistError(runtime.deps, error);
  }
}

async function handleWorkbenchCallback(
  ctx: TelegramCallbackContext,
  runtime: TelegramRuntime,
  data: string,
  owner: WorkbenchOwner,
  messageId: number | undefined,
): Promise<void> {
  if (runtime.deps.signal.aborted || !runtime.deps.workbench) return;
  const claim = runtime.workbench.claim(owner, messageId, data);
  if (!claim) {
    await ctx.answerCallbackQuery("Card expired. Run /new or /work again.");
    return;
  }
  const { card, action } = claim;
  // Claim precedes acknowledgement; Telegram acknowledgement failure cannot undo it.
  try {
    await ctx.answerCallbackQuery();
  } catch (error) {
    logPersistError(runtime.deps, error);
  }
  if (!workbenchCurrent(runtime, card)) return;
  const capability = runtime.deps.workbench;
  try {
    if (action.kind === "close") {
      await editWorkbenchCard(ctx, runtime, card, { text: "Closed.", rows: [] });
      if (runtime.workbench.current(card)) runtime.workbench.invalidate(owner, card.kind);
      return;
    }
    if (action.kind === "launch" && card.kind === "launch") {
      const projects = await launchProjects(runtime, card);
      if (!workbenchCurrent(runtime, card)) return;
      if (!projects.some((entry) => entry.id === action.options.project))
        throw new Error("Project unavailable");
      const fresh = await capability.launchOptions({
        project: action.options.project,
        ...(card.agent ? { agent: card.agent } : {}),
        ...(card.mode ? { mode: card.mode } : {}),
      });
      if (!workbenchCurrent(runtime, card)) return;
      if (
        fresh.agent !== action.options.agent ||
        fresh.model !== action.options.model ||
        fresh.mode !== action.options.mode
      ) {
        const view = await workbenchView(runtime, card);
        await editWorkbenchCard(ctx, runtime, card, {
          ...view,
          text: `Defaults changed. Review and tap Launch again.\n${view.text}`,
        });
        return;
      }
      const outcome = await bindSpawnedSession(
        runtime,
        {
          reply: async (text) => {
            const sent = await ctx.reply?.(text);
            return sent as TelegramSentMessage | undefined;
          },
        },
        owner.chatId,
        owner.threadId,
        {
          project: fresh.project,
          agent: fresh.agent,
          prompt: card.task,
          ...(fresh.model !== null ? { model: fresh.model } : {}),
          ...(fresh.mode !== null ? { mode: fresh.mode } : {}),
        },
        {
          current: () => workbenchCurrent(runtime, card),
          created: () => {
            if (workbenchCurrent(runtime, card)) runtime.workbench.remember(owner, fresh.project);
          },
        },
      );
      if (!workbenchCurrent(runtime, card)) {
        if (outcome.phase === "created" && !outcome.bound)
          await notifyUnboundWorkbenchResult(ctx, runtime, card, outcome.session);
        return;
      }
      if (outcome.phase === "created") {
        await editWorkbenchCard(ctx, runtime, card, {
          text: `Created ${outcome.session.id}. ${outcome.conversation ? conversationText(outcome.conversation) : "No Telegram conversation; use /work to inspect."}${outcome.error ? `\n${redactedErrorText(runtime.deps, outcome.error)}` : ""}`,
          rows: outcome.bound
            ? []
            : [
                [
                  {
                    text: "Continue here",
                    action: {
                      kind: "continue",
                      sessionId: outcome.session.id,
                      project: outcome.session.project,
                    },
                  },
                ],
              ],
        });
      } else if (outcome.phase === "submitted_unknown") {
        await editWorkbenchCard(ctx, runtime, card, {
          text: "Spawn outcome unknown. Use /work to inspect before launching again.",
          rows: [],
        });
      } else {
        const view = await workbenchView(runtime, card);
        await editWorkbenchCard(ctx, runtime, card, {
          ...view,
          text: `Not submitted. ${outcome.error ? redactedErrorText(runtime.deps, outcome.error) : "Launch unavailable."}\n${view.text}`,
        });
      }
      return;
    }
    if (action.kind === "continue" || action.kind === "restore") {
      let session = await capability.getSession(action.sessionId);
      if (!workbenchCurrent(runtime, card)) return;
      if (session.id !== action.sessionId || session.project !== action.project)
        throw new Error("Session changed");
      if (action.kind === "restore") {
        if (!runtime.deps.listProjects) throw new Error("Project listing unavailable");
        const projects = await runtime.deps.listProjects();
        if (!workbenchCurrent(runtime, card)) return;
        if (!session.restorable || !projects.some((project) => project.id === session.project))
          throw new Error("Restore unavailable");
        session = await capability.restoreSession({
          sessionId: session.id,
          expectedProject: action.project,
        });
        if (!workbenchCurrent(runtime, card)) {
          await notifyUnboundWorkbenchResult(ctx, runtime, card, session);
          return;
        }
        session = await capability.getSession(action.sessionId);
        if (!workbenchCurrent(runtime, card)) {
          await notifyUnboundWorkbenchResult(ctx, runtime, card, session);
          return;
        }
      }
      if (
        session.id !== action.sessionId ||
        session.project !== action.project ||
        !session.canContinue
      )
        throw new Error("Continue unavailable");
      const conversation = await bindWorkbenchSession(ctx, runtime, card, session);
      await editWorkbenchCard(ctx, runtime, card, {
        text: conversationText(conversation),
        rows: [],
      });
      return;
    }
    if (card.kind === "launch") {
      if (action.kind === "projects") {
        card.page = Math.max(0, action.page);
        card.project = undefined;
        card.agent = undefined;
        card.mode = undefined;
      } else if (action.kind === "settings") {
        const projects = await launchProjects(runtime, card);
        if (!workbenchCurrent(runtime, card)) return;
        if (!action.project) {
          const current = workbenchPage(projects, card.page).items;
          await editWorkbenchCard(ctx, runtime, card, {
            text: "Choose a project for Settings.",
            rows: [
              ...current.map((project) => [
                { text: project.name, action: { kind: "settings" as const, project: project.id } },
              ]),
              [{ text: "Projects", action: { kind: "projects", page: card.page } }],
            ],
          });
          return;
        }
        card.project = action.project;
        card.agent = undefined;
        card.mode = undefined;
      } else if (action.kind === "agent") card.agent = action.agent;
      else if (action.kind === "mode") card.mode = action.mode;
    } else if (action.kind === "list") {
      card.tab = action.tab;
      card.page = Math.max(0, action.page);
      card.sessionId = undefined;
    } else if (action.kind === "detail") card.sessionId = action.sessionId;
    await editWorkbenchCard(ctx, runtime, card, await workbenchView(runtime, card));
  } catch (error) {
    if (!workbenchCurrent(runtime, card)) return;
    const reason = redactedErrorText(runtime.deps, error);
    let rows: WorkbenchView["rows"] = [[{ text: "Close", action: { kind: "close" } }]];
    if (card.kind === "inbox") {
      try {
        rows = (await workbenchView(runtime, card)).rows;
      } catch {
        rows.unshift([{ text: "Back", action: { kind: "list", tab: card.tab, page: card.page } }]);
      }
    }
    try {
      await editWorkbenchCard(ctx, runtime, card, { text: `Action unavailable: ${reason}`, rows });
    } catch (noticeError) {
      logPersistError(runtime.deps, noticeError);
    }
  }
}

async function handleTelegramCallback(
  ctx: TelegramCallbackContext,
  runtime: TelegramRuntime,
): Promise<void> {
  const query = ctx.callbackQuery;
  const data = query?.data;
  const message = query?.message
    ? { ...query.message, message_thread_id: telegramMessageThreadId(query.message) }
    : undefined;
  const deps = runtime.deps;
  const updateId = ctx.update?.update_id;
  const drop = (
    reason: "duplicate" | "no-data" | "no-message" | "not-allowed" | "no-sender",
  ): void =>
    logSpurEvent(deps.dataDir, {
      event: "source.telegram.callback_dropped",
      level: "warn",
      projectId: deps.projectId,
      sourceId: deps.sourceId,
      message: `Telegram callback dropped: ${reason}`,
      details: {
        reason,
        ...(updateId !== undefined ? { updateId } : {}),
        ...(message ? { chatId: message.chat.id } : {}),
        ...(query?.from ? { userId: query.from.id } : {}),
      },
    });
  if (!(await rememberUpdate(runtime, ctx.update))) return drop("duplicate");
  runtime.workbench.prune();
  if (!data) return drop("no-data");
  if (!message) return drop("no-message");
  const from = query.from;
  if (!from) return drop("no-sender");
  if (!isAllowed(deps.config, message.chat.id, from)) return drop("not-allowed");

  if (data.startsWith(WORKBENCH_CALLBACK_PREFIX)) {
    await handleWorkbenchCallback(
      ctx,
      runtime,
      data,
      {
        userId: from.id,
        chatId: message.chat.id,
        ...(message.message_thread_id !== undefined ? { threadId: message.message_thread_id } : {}),
      },
      message.message_id,
    );
    return;
  }

  if (data.startsWith(TELEGRAM_CHOICE_CALLBACK_PREFIX)) {
    await handleAgentChoiceCallback(
      ctx,
      runtime,
      data.slice(TELEGRAM_CHOICE_CALLBACK_PREFIX.length),
      message,
      from,
    );
    return;
  }

  if (data.startsWith(SPAWN_CALLBACK_PREFIX)) {
    runtime.workbench.invalidate(
      {
        userId: from.id,
        chatId: message.chat.id,
        ...(message.message_thread_id !== undefined ? { threadId: message.message_thread_id } : {}),
      },
      "launch",
    );
    const agent = data.slice(SPAWN_CALLBACK_PREFIX.length);
    if (!isTelegramAgentName(agent)) return;
    await ctx.answerCallbackQuery(`Selected ${agent}.`);
    await requestSpawnProject(
      runtime,
      {
        reply: async (text: string, options?: unknown) => {
          await ctx.reply?.(text, options);
          return {};
        },
      },
      message.chat.id,
      message.message_thread_id,
      from.id,
      agent,
    );
    return;
  }

  if (data.startsWith(SPAWN_PROJECT_CALLBACK_PREFIX)) {
    const [nonce, indexRaw] = data.slice(SPAWN_PROJECT_CALLBACK_PREFIX.length).split(":");
    const chatId = message.chat.id;
    const messageThreadId = message.message_thread_id;
    const userId = from.id;
    const peeked = peekPendingSpawn(runtime, chatId, messageThreadId, userId);
    if (peeked === "expired") {
      clearPendingSpawn(runtime, chatId, messageThreadId, userId);
      await ctx.answerCallbackQuery(SPAWN_EXPIRED_TEXT);
      return;
    }
    if (!peeked || peeked.project !== undefined || peeked.nonce !== nonce) {
      await ctx.answerCallbackQuery(SPAWN_EXPIRED_TEXT);
      return;
    }
    const index = indexRaw !== undefined && indexRaw !== "" ? Number(indexRaw) : NaN;
    const project = Number.isInteger(index) ? peeked.projects[index] : undefined;
    if (project === undefined) {
      await ctx.answerCallbackQuery(SPAWN_EXPIRED_TEXT);
      return;
    }
    await ctx.answerCallbackQuery();
    const replyShim = {
      reply: async (text: string) => {
        const sent = await ctx.reply?.(text);
        return (sent ?? {}) as TelegramSentMessage;
      },
      ...(ctx.api ? { api: ctx.api } : {}),
    };
    if (peeked.prompt !== undefined) {
      clearPendingSpawn(runtime, chatId, messageThreadId, userId);
      await bindSpawnedSession(runtime, replyShim, chatId, messageThreadId, {
        agent: peeked.agent,
        project,
        prompt: peeked.prompt,
      });
      return;
    }
    prunePendingSpawns(runtime);
    runtime.pendingSpawns.set(telegramPendingSpawnKey(chatId, messageThreadId, userId), {
      agent: peeked.agent,
      expiresAt: Date.now() + PENDING_SPAWN_TTL_MS,
      projects: [],
      nonce: "",
      project,
    });
    await replyShim.reply(`Send task prompt for new ${peeked.agent} Spur agent in ${project}.`);
    return;
  }

  if (data === PROJECTS_MENU_CALLBACK) {
    await ctx.answerCallbackQuery();
    const sessions = await allSessions(deps);
    if (sessions.length === 0) {
      if (ctx.editMessageText) {
        await ctx.editMessageText("No active Spur sessions.");
      } else {
        await ctx.reply?.("No active Spur sessions.");
      }
      return;
    }
    const grouped = groupSessionsByProject(sessions);
    const text = "Select a project:";
    const replyMarkup = { inline_keyboard: buildProjectMenuKeyboard(grouped) };
    if (ctx.editMessageText) {
      await ctx.editMessageText(text, { reply_markup: replyMarkup });
    } else {
      await ctx.reply?.(text, { reply_markup: replyMarkup });
    }
    return;
  }

  if (data.startsWith(PROJECT_CALLBACK_PREFIX)) {
    const projectId = data.slice(PROJECT_CALLBACK_PREFIX.length);
    const all = await allSessions(deps);
    const sessions = all.filter((session) => session.project === projectId);
    if (sessions.length === 0) {
      await ctx.answerCallbackQuery("No active sessions in this project.");
      const text = `No active Spur sessions in project ${projectId}.`;
      const replyMarkup = {
        inline_keyboard: [[{ text: "« Back to projects", callback_data: PROJECTS_MENU_CALLBACK }]],
      };
      if (ctx.editMessageText) {
        await ctx.editMessageText(text, { reply_markup: replyMarkup });
      } else {
        await ctx.reply?.(text, { reply_markup: replyMarkup });
      }
      return;
    }
    await ctx.answerCallbackQuery();
    const text = `Select a Spur session in ${projectId}:`;
    const replyMarkup = { inline_keyboard: buildSessionMenuKeyboard(sessions) };
    if (ctx.editMessageText) {
      await ctx.editMessageText(text, { reply_markup: replyMarkup });
    } else {
      await ctx.reply?.(text, { reply_markup: replyMarkup });
    }
    return;
  }

  if (!data.startsWith(WATCH_CALLBACK_PREFIX)) {
    await ctx.answerCallbackQuery();
    return;
  }
  const sessionId = data.slice(WATCH_CALLBACK_PREFIX.length);
  const session = await findSession(deps, sessionId);
  if (!session) {
    await ctx.answerCallbackQuery("Session is no longer active.");
    return;
  }
  clearPendingSpawn(runtime, message.chat.id, message.message_thread_id, from.id);
  let conversation: TelegramConversation;
  try {
    conversation = await bindTelegramThread(
      runtime,
      message.chat.id,
      message.message_thread_id,
      sessionId,
    );
  } catch (error) {
    await ctx.answerCallbackQuery("Bind failed.");
    const failureMessage = `Failed to bind Spur session ${sessionId}: ${redactedErrorText(deps, error)}`;
    if (ctx.editMessageText) {
      await ctx.editMessageText(failureMessage);
    } else {
      await ctx.reply?.(failureMessage);
    }
    return;
  }
  const reply = conversationText(conversation);
  await ctx.answerCallbackQuery("Conversation selected.");
  if (ctx.editMessageText) {
    await ctx.editMessageText(reply);
  } else {
    await ctx.reply?.(reply);
  }
}

type ChoiceRejectReason =
  | ConsentRejectReason
  | "inactive"
  | "session-missing"
  | "session-inactive"
  | "answered"
  | "delivery-failed"
  | "internal";

/** Alert per rejected click; every text stays under Telegram's 200-char answer limit. */
const CHOICE_REJECT_TEXT: Record<Exclude<ChoiceRejectReason, "session-inactive">, string> = {
  inactive: "This choice is no longer active.",
  retired: "This choice is no longer active.",
  "session-missing": "Session is no longer active.",
  answered: "Question already answered.",
  "delivery-failed": "Delivery failed, send it as a message.",
  expired: "This interface approval expired. Ask the agent to request it again.",
  decided: "This interface approval is already decided.",
  superseded: "A newer interface approval replaced this one.",
  "binding-mismatch": "This interface approval belongs to another session.",
  "policy-unavailable": "Interface approval policy is unavailable or changed.",
  "policy-changed": "Interface approval policy is unavailable or changed.",
  "task-changed": "The session branch or workspace changed since approval was requested.",
  internal: "Choice failed. Try again.",
};

interface ChoiceRejection {
  reason: ChoiceRejectReason;
  alert: string;
  error?: unknown;
}

function choiceRejection(
  reason: Exclude<ChoiceRejectReason, "session-inactive">,
  error?: unknown,
): ChoiceRejection {
  return { reason, alert: CHOICE_REJECT_TEXT[reason], ...(error !== undefined ? { error } : {}) };
}

function singleChoiceButton(text: string, callbackData: string): TelegramInlineMarkup {
  return { inline_keyboard: [[{ text, callback_data: callbackData }]] };
}

/** Best-effort keyboard edit; resolves whether Telegram accepted it. */
async function editChoiceMarkup(
  ctx: TelegramCallbackContext,
  deps: SourceStartDeps<TelegramSourceConfig>,
  markup: TelegramInlineMarkup,
): Promise<boolean> {
  if (!ctx.editMessageReplyMarkup) return false;
  try {
    await ctx.editMessageReplyMarkup({ reply_markup: markup });
    return true;
  } catch (error) {
    deps.logger.warn?.(
      `[source:${deps.projectId}/${deps.sourceId}] telegram choice keyboard edit failed: ${redactedErrorText(deps, error)}`,
    );
    return false;
  }
}

/**
 * Best-effort: Telegram expires callback queries, and a rejected answer must
 * not swallow a click that was already consumed.
 */
async function answerChoice(
  ctx: TelegramCallbackContext,
  deps: SourceStartDeps<TelegramSourceConfig>,
  answer: string | { text: string; show_alert: true },
): Promise<void> {
  try {
    await ctx.answerCallbackQuery(answer);
  } catch (error) {
    deps.logger.warn?.(
      `[source:${deps.projectId}/${deps.sourceId}] telegram choice ack failed: ${redactedErrorText(deps, error)}`,
    );
  }
}

/**
 * Delivers a click on an agent-offered button as an ordinary user message to
 * the session that offered it. The token is single-use and carries the whole
 * offer with it, so sibling buttons go dead on the first click. The keyboard
 * turns "Sending" before any lookup; a rejection restores it and alerts why.
 */
async function handleAgentChoiceCallback(
  ctx: TelegramCallbackContext,
  runtime: TelegramRuntime,
  token: string,
  message: NonNullable<NonNullable<TelegramCallbackContext["callbackQuery"]>["message"]>,
  from: { id: number; username?: string },
): Promise<void> {
  const deps = runtime.deps;
  const chatId = message.chat.id;
  const callbackData = `${TELEGRAM_CHOICE_CALLBACK_PREFIX}${token}`;
  let sending = false;
  const reject = async (rejection: ChoiceRejection, pending?: TelegramChoice): Promise<void> => {
    // Only a keyboard this click changed is put back: the original while the
    // offer is live, none once it is spent.
    if (sending) {
      const live = findTelegramChoice(deps.dataDir, deps.projectId, deps.sourceId, token, chatId);
      const restore = live ? message.reply_markup : undefined;
      await editChoiceMarkup(ctx, deps, restore ?? { inline_keyboard: [] });
    }
    logSpurEvent(deps.dataDir, {
      event: "source.telegram.choice_rejected",
      level: "warn",
      projectId: deps.projectId,
      sourceId: deps.sourceId,
      ...(pending ? { sessionId: pending.sessionId } : {}),
      message: `Telegram choice rejected: ${rejection.reason}`,
      details: {
        reason: rejection.reason,
        chatId,
        messageId: message.message_id,
        ...(message.message_thread_id !== undefined
          ? { messageThreadId: message.message_thread_id }
          : {}),
        userId: from.id,
        consent: pending?.interfaceConsent !== undefined,
        ...(rejection.error !== undefined
          ? { error: redactedErrorText(deps, rejection.error) }
          : {}),
      },
    });
    await answerChoice(ctx, deps, { text: rejection.alert, show_alert: true });
  };
  const pending = findTelegramChoice(deps.dataDir, deps.projectId, deps.sourceId, token, chatId);
  if (!pending) {
    await reject(choiceRejection("inactive"));
    return;
  }
  if (pending.voiceRetry && runtime.voiceRetriesInFlight.has(token)) {
    await answerChoice(ctx, deps, "Retry already running.");
    return;
  }
  if (message.reply_markup)
    sending = await editChoiceMarkup(
      ctx,
      deps,
      singleChoiceButton(
        pending.voiceRetry ? "Retrying…" : `Sending: ${pending.text}…`,
        callbackData,
      ),
    );
  let session: SourceSessionListItem | null;
  try {
    session = await findSession(deps, pending.sessionId);
  } catch (error) {
    await reject(choiceRejection("internal", error), pending);
    return;
  }
  if (!session) {
    // A voice retry cannot outlive its session.
    if (pending.voiceRetry)
      takeTelegramChoice(deps.dataDir, deps.projectId, deps.sourceId, token, chatId);
    await reject(choiceRejection("session-missing"), pending);
    return;
  }
  const inputThreadId =
    message.date === 0
      ? pending.messageThreadId
      : telegramMessageThreadId(message, message.message_thread_id ?? pending.messageThreadId);
  const conversation = await bindTelegramThread(
    runtime,
    message.chat.id,
    inputThreadId,
    session.id,
  );
  if (
    !conversationIsCurrent(deps, session.id, conversation) ||
    !isSameTelegramTarget(conversation, message.chat.id, inputThreadId)
  ) {
    if (sending) {
      await editChoiceMarkup(ctx, deps, message.reply_markup ?? { inline_keyboard: [] });
    }
    await answerChoice(ctx, deps, "Continue in the assigned topic.");
    await ctx.reply?.(conversationText(conversation));
    return;
  }
  if (session.inactive) {
    if (pending.voiceRetry)
      takeTelegramChoice(deps.dataDir, deps.projectId, deps.sourceId, token, chatId);
    await reject(
      {
        reason: "session-inactive",
        alert: `${formatTelegramSessionLabel(session.id, session.title?.trim() || undefined)} is not active.`,
      },
      pending,
    );
    return;
  }
  if (pending.voiceRetry) {
    const api = ctx.api;
    if (!api) {
      await reject(choiceRejection("internal"), pending);
      return;
    }
    runtime.voiceRetriesInFlight.add(token);
    await answerChoice(ctx, deps, "Retrying voice message…");
    detachMediaTask(
      runtime,
      retryVoiceNote(runtime, api, pending, pending.voiceRetry, token, {
        messageId: message.message_id,
        threadId: inputThreadId,
        from,
      }).finally(() => runtime.voiceRetriesInFlight.delete(token)),
    );
    return;
  }
  const answer = requestAnswerOf(pending);
  if (answer !== undefined) {
    // A request-bound click answers through the daemon's one answer path: no
    // Telegram message reaches the agent, so no reply target is recorded. The
    // daemon settles racing clicks; the offer retires only once the request is
    // accepted or terminally superseded, so a retryable failure stays clickable.
    if (!answer || !deps.answerRequest) {
      await reject(choiceRejection("retired"), pending);
      return;
    }
    const retire = () =>
      takeTelegramChoice(deps.dataDir, deps.projectId, deps.sourceId, token, chatId);
    try {
      await deps.answerRequest(pending.sessionId, answer);
    } catch (error) {
      const terminal =
        error instanceof RequestSupersededError ||
        (error instanceof ConsentRejectedError && error.reason !== "policy-unavailable");
      if (terminal) retire();
      await reject(
        error instanceof ConsentRejectedError
          ? choiceRejection(error.reason)
          : error instanceof RequestSupersededError
            ? choiceRejection("answered")
            : choiceRejection("delivery-failed", error),
        pending,
      );
      return;
    }
    retire();
    await answerChoice(ctx, deps, `Sent: ${pending.text}`);
    await editChoiceMarkup(
      ctx,
      deps,
      singleChoiceButton(`Selected: ${pending.text}`, callbackData),
    );
    return;
  }
  const outcome = await claimAgentChoice(deps, pending, token, chatId).catch((error: unknown) =>
    choiceRejection("internal", error),
  );
  if ("reason" in outcome) {
    await reject(outcome, pending);
    return;
  }
  const choice = outcome;
  await answerChoice(ctx, deps, `Sent: ${choice.text}`);
  // Text and formatting stay; the spent keyboard shows the pick.
  await editChoiceMarkup(ctx, deps, singleChoiceButton(`Selected: ${choice.text}`, callbackData));
  // The clicked message is the truth about the thread: an offer sent before a
  // forum topic existed carries none, and a stale one would strand the reply.
  const messageThreadId =
    message.date === 0
      ? choice.messageThreadId
      : telegramMessageThreadId(message, message.message_thread_id ?? choice.messageThreadId);
  const clickMessage: TelegramTextMessage = {
    message_id: message.message_id ?? 0,
    ...(messageThreadId !== undefined ? { message_thread_id: messageThreadId } : {}),
    chat: { id: choice.chatId },
    from,
  };
  if (!conversationIsCurrent(deps, choice.sessionId, conversation)) return;
  // A click posts no status message of its own.
  recordTelegramReplyTarget(deps, {
    sessionId: choice.sessionId,
    chatId: choice.chatId,
    ...(messageThreadId !== undefined ? { messageThreadId } : {}),
  });
  deps.emit(TELEGRAM_MESSAGE_EVENT, eventData(clickMessage, choice.sessionId, choice.value));
}

/** Liveness before consumption: a dead lookup must leave the offer clickable. */
async function claimAgentChoice(
  deps: SourceStartDeps<TelegramSourceConfig>,
  pending: TelegramChoice,
  token: string,
  chatId: number,
): Promise<TelegramChoice | ChoiceRejection> {
  const session = await findSession(deps, pending.sessionId);
  if (!session) return choiceRejection("session-missing");
  if (session.inactive)
    return {
      reason: "session-inactive",
      alert: `${formatTelegramSessionLabel(session.id, session.title?.trim() || undefined)} is not active.`,
    };
  const choice = takeTelegramChoice(deps.dataDir, deps.projectId, deps.sourceId, token, chatId);
  // Lost the race with a sibling click.
  if (!choice) return choiceRejection("retired");
  return choice;
}

/**
 * One Повторить click: download, transcribe, deliver through the routed-prompt
 * path. A transient failure keeps the offer and its button; a permanent one
 * retires both. The offer retires right before delivery, so a delivered voice
 * note is never offered again.
 */
async function retryVoiceNote(
  runtime: TelegramRuntime,
  api: NonNullable<TelegramTextContext["api"]>,
  choice: TelegramChoice,
  voice: TelegramVoiceRetry,
  token: string,
  click: {
    messageId: number | undefined;
    threadId: number | undefined;
    from: { id: number; username?: string };
  },
): Promise<void> {
  const deps = runtime.deps;
  const { chatId } = choice;
  const thread = click.threadId !== undefined ? { message_thread_id: click.threadId } : {};
  // Replies on this path carry at most a reply_markup option (editOrReply).
  const ctx: Pick<TelegramTextContext, "reply" | "api"> = {
    reply(text: string, options?: { reply_markup?: TelegramInlineMarkup }) {
      return api.sendMessage(chatId, text, { ...thread, ...options });
    },
    api,
  };
  const retire = (): void => {
    takeTelegramChoice(deps.dataDir, deps.projectId, deps.sourceId, token, chatId);
  };
  const show = (text: string, markup?: TelegramInlineMarkup) =>
    editOrReply(ctx, chatId, click.messageId, text, markup);
  const fail = async (error: unknown): Promise<void> => {
    deps.logger.warn?.(
      `[source:${deps.projectId}/${deps.sourceId}] telegram voice retry failed: ${loggedErrorText(deps, error)}`,
    );
    if (mediaIsAborted(runtime)) return;
    if (isTransientFailure(error)) {
      await show(voiceFailureText(deps, voice.stage, error, true), voiceRetryMarkup(token));
      return;
    }
    retire();
    await show(
      `Voice message can no longer be retried: ${redactedErrorText(deps, error)}. Send it again.`,
    );
  };

  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = await downloadTelegramMedia(runtime, voice.fileSize, (signal) =>
      api.getFile(voice.fileId, signal),
    );
  } catch (error) {
    await fail(error);
    return;
  }
  let transcript = "";
  let untranscribed: { error: unknown } | undefined;
  try {
    const webBaseUrl = await deps.resolveWebBaseUrl();
    if (webBaseUrl === null)
      throw new Error("Voice transcription is disabled for this Spur instance");
    transcript = (
      await transcribeTelegramVoice(bytes, deps, webBaseUrl, runtime.mediaAbort.signal)
    ).trim();
    if (!transcript) throw new Error("Empty voice transcript");
  } catch (error) {
    if (voice.stage === "transcription") {
      await fail(error);
      return;
    }
    deps.logger.warn?.(
      `[source:${deps.projectId}/${deps.sourceId}] telegram voice transcription failed: ${loggedErrorText(deps, error)}`,
    );
    untranscribed = { error };
  }
  if (mediaIsAborted(runtime)) return;
  const session = await findSession(deps, choice.sessionId);
  if (!session) {
    retire();
    await show(
      "Voice message can no longer be retried: Session is no longer active. Send it again.",
    );
    return;
  }
  // A download-stage retry still owes the session the audio itself.
  const attachments =
    voice.stage === "download"
      ? [{ name: `telegram-${voice.messageId}.ogg`, data: Buffer.from(bytes).toString("base64") }]
      : undefined;
  const delivered = await deliverRoutedPrompt(
    runtime,
    ctx,
    {
      message_id: voice.messageId,
      ...thread,
      chat: { id: chatId },
      from: click.from,
    },
    session,
    transcript || "Inspect the attached files.",
    undefined,
    attachments,
    undefined,
    retire,
  );
  if (mediaIsAborted(runtime)) return;
  if (!delivered) {
    // Delivery already told the user why; the button stays only while its offer does.
    const live = findTelegramChoice(deps.dataDir, deps.projectId, deps.sourceId, token, chatId);
    if (click.messageId !== undefined)
      await api
        .editMessageReplyMarkup(chatId, click.messageId, {
          reply_markup: live ? voiceRetryMarkup(token) : { inline_keyboard: [] },
        })
        .catch((error: unknown) =>
          deps.logger.warn?.(
            `[source:${deps.projectId}/${deps.sourceId}] telegram choice keyboard edit failed: ${redactedErrorText(deps, error)}`,
          ),
        );
    return;
  }
  if (!untranscribed) {
    await show(`Heard: "${transcript}"`);
    return;
  }
  await noticeVoiceFailure(
    runtime,
    ctx,
    click.messageId,
    { sessionId: choice.sessionId, chatId, messageThreadId: click.threadId },
    { ...voice, stage: "transcription" },
    untranscribed.error,
    true,
  );
}

const NUMBERED_REPLY = /^\s*\d+(\s*[,\s]\s*\d+)*\s*$/;

/**
 * A typed reply as an answer to the current question: numbers in 1..n pick
 * options (several on a multiSelect question, exactly one on a single-choice
 * one); anything else is free text.
 */
export function typedRequestAnswer(
  request: NonNullable<SourceSessionListItem["request"]>,
  text: string,
): RequestAnswer {
  const base = { requestId: request.id, questionIndex: request.questionIndex };
  const numbers = NUMBERED_REPLY.test(text) ? (text.match(/\d+/g) ?? []).map(Number) : [];
  const values = numbers.map((number) => request.optionValues[number - 1]);
  if (numbers.length > 0 && values.every((value): value is string => value !== undefined)) {
    if (request.multiSelect) return { ...base, kind: "options", values: [...new Set(values)] };
    const [value] = values;
    if (values.length === 1 && value !== undefined) return { ...base, kind: "option", value };
  }
  return { ...base, kind: "text", text };
}

/**
 * The daemon answer a request-bound choice gives, undefined for a plain
 * `--button` choice, null for a retired Revoke button of an older offer.
 */
function requestAnswerOf(choice: TelegramChoice): RequestAnswer | null | undefined {
  if (choice.interfaceConsent) {
    const { challenge, decision } = choice.interfaceConsent;
    return decision === "revoked" ? null : { kind: "consent_decision", challenge, decision };
  }
  if (choice.requestId !== undefined && choice.questionIndex !== undefined)
    return {
      kind: "option",
      requestId: choice.requestId,
      questionIndex: choice.questionIndex,
      value: choice.value,
    };
  if (choice.menu)
    return { kind: "menu", menuId: choice.menu.id, optionIndex: choice.menu.optionIndex };
  return undefined;
}

async function acceptStoppedTopicText(
  runtime: TelegramRuntime,
  ctx: TelegramTextContext,
  message: TelegramTextMessage,
): Promise<boolean> {
  const deps = runtime.deps;
  const queue = deps.queueStoppedTelegramText;
  const from = message.from;
  const text = message.text?.trim();
  const threadId = message.message_thread_id;
  const updateId = ctx.update?.update_id;
  if (
    !queue ||
    !from ||
    !text ||
    text.startsWith("/") ||
    message.chat.id >= 0 ||
    threadId === undefined ||
    threadId <= 1 ||
    updateId === undefined ||
    !Number.isSafeInteger(updateId) ||
    !isAllowed(deps.config, message.chat.id, from)
  )
    return false;
  const pending = peekPendingSpawn(runtime, message.chat.id, threadId, from.id);
  if (pending === "expired" || pending?.project !== undefined) return false;
  const key = telegramBindingKey(message.chat.id, threadId);
  let binding: TelegramBinding | undefined;
  try {
    binding = readTelegramBindings(deps.dataDir, deps.projectId, deps.sourceId, {
      strict: true,
    }).get(key);
  } catch {
    await ctx.reply("Topic binding is unavailable. Inspect the session in /work.");
    return true;
  }
  if (!binding) {
    const cached = runtime.bindings.get(key);
    if (!cached || readSession(deps.dataDir, cached.sessionId)?.status !== "stopped") return false;
    await ctx.reply("Topic binding is unavailable. Inspect the session in /work.");
    return true;
  }
  if (updateId <= lastTelegramUpdateId(runtime)) return true;
  let admission: StoppedTelegramTextAdmission;
  try {
    admission = await queue({
      ...eventData(message, binding.sessionId, text),
      messageThreadId: threadId,
      updateId,
    });
  } catch (error) {
    deps.logger.warn?.(
      `[source:${deps.projectId}/${deps.sourceId}] Telegram queue admission failed: ${redactedErrorText(deps, error)}`,
    );
    await ctx.reply("Message receipt is uncertain. Check /work before resending.");
    return true;
  }
  if (admission === "pass") return false;
  if (admission === "unavailable") {
    await ctx.reply("Message could not be queued. Inspect the session in /work.");
    return true;
  }
  // A resumed-session batch cannot deliver until the durable cursor covers it.
  if (runtime.lastUpdateId !== undefined && updateId <= runtime.lastUpdateId) return true;
  await rememberUpdate(runtime, ctx.update);
  try {
    await ctx.reply("Message queued for the session.");
  } catch (error) {
    deps.logger.warn?.(
      `[source:${deps.projectId}/${deps.sourceId}] Telegram receipt reply failed: ${redactedErrorText(deps, error)}`,
    );
  }
  return true;
}

async function handleTelegramText(
  ctx: TelegramTextContext,
  runtime: TelegramRuntime,
): Promise<void> {
  const message = ctx.message
    ? { ...ctx.message, message_thread_id: telegramMessageThreadId(ctx.message) }
    : undefined;
  const deps = runtime.deps;
  const command = message?.text ? parseTelegramCommand(message.text, ctx.me?.username) : null;
  if (!command && message?.text && (await acceptStoppedTopicText(runtime, ctx, message))) return;
  const lifecycle = command?.kind === "complete" || command?.kind === "kill";
  if (lifecycle && (!message || !isAllowed(deps.config, message.chat.id, message.from))) return;
  const lifecycleKey =
    lifecycle && message && message.chat.id < 0 && message.message_thread_id !== undefined
      ? telegramBindingKey(message.chat.id, message.message_thread_id)
      : undefined;
  if (!(await rememberUpdate(runtime, ctx.update, lifecycleKey))) return;
  runtime.workbench.prune();
  if (!message?.text || !message.text.trim()) return;
  const from = message.from;
  if (!isAllowed(deps.config, message.chat.id, from)) return;
  if (!from) return;

  if (command?.kind === "complete" || command?.kind === "kill") {
    if (command.invalidArgs) {
      await ctx.reply(`Usage: /${command.kind}`);
      return;
    }
    if (lifecycleKey === undefined) {
      await ctx.reply(`Use /${command.kind} inside a bound forum topic.`);
      return;
    }
    const selected = runtime.bindings.get(lifecycleKey);
    const current = readTelegramBindings(deps.dataDir, deps.projectId, deps.sourceId).get(
      lifecycleKey,
    );
    if (current) runtime.bindings.set(lifecycleKey, current);
    else runtime.bindings.delete(lifecycleKey);
    if (!current) {
      await ctx.reply("No Spur session bound here.");
      return;
    }
    if (selected?.sessionId !== current.sessionId) {
      await ctx.reply("Topic binding changed. Send the command again.");
      return;
    }
    if (!deps.workbench) {
      await ctx.reply("Session operation unavailable.");
      return;
    }
    try {
      if (command.kind === "complete") await deps.workbench.completeSession(current.sessionId);
      else await deps.workbench.killSession(current.sessionId);
      for (const [key, binding] of runtime.bindings) {
        if (binding.sessionId === current.sessionId) runtime.bindings.delete(key);
      }
    } catch (error) {
      await ctx.reply(`Failed to ${command.kind} session: ${redactedErrorText(deps, error)}`);
    }
    return;
  }
  const owner: WorkbenchOwner = {
    userId: from.id,
    chatId: message.chat.id,
    ...(message.message_thread_id !== undefined ? { threadId: message.message_thread_id } : {}),
  };
  if (command?.kind === "new" || command?.kind === "work") {
    if (!deps.workbench || !deps.listProjects || (command.kind === "new" && !deps.spawnSession)) {
      await ctx.reply(
        `Workbench unavailable. Use ${command.kind === "new" ? "/spawn" : "/watch"}.`,
      );
      return;
    }
    if (command.kind === "new") {
      runtime.workbench.invalidate(owner, "launch");
      clearPendingSpawn(runtime, owner.chatId, owner.threadId, owner.userId);
      if (!command.task) {
        await ctx.reply("Usage: /new <task>");
        return;
      }
    }
    const card = runtime.workbench.create(owner, command.kind === "new" ? command.task : undefined);
    if (!card) {
      await ctx.reply("Too many open cards. Close a card or wait for expiry.");
      return;
    }
    try {
      const view = await workbenchView(runtime, card);
      if (!workbenchCurrent(runtime, card)) return;
      const sent = await ctx.reply(view.text, {
        reply_markup: runtime.workbench.keyboard(card, view),
      });
      card.messageId = extractMessageId(sent);
      if (card.messageId === undefined) runtime.workbench.invalidate(owner, card.kind);
    } catch (error) {
      if (!workbenchCurrent(runtime, card)) return;
      runtime.workbench.invalidate(owner, card.kind);
      await ctx.reply(`Workbench unavailable: ${redactedErrorText(deps, error)}`);
    }
    return;
  }
  if (command?.kind === "help") {
    await sendHelp(ctx);
    return;
  }
  if (command?.kind === "watch") {
    const session = await findSession(deps, command.sessionId);
    if (!session) {
      await ctx.reply(`No active Spur session ${command.sessionId}.`);
      return;
    }
    clearPendingSpawn(runtime, message.chat.id, message.message_thread_id, from.id);
    try {
      const conversation = await bindTelegramThread(
        runtime,
        message.chat.id,
        message.message_thread_id,
        command.sessionId,
      );
      await ctx.reply(conversationText(conversation));
    } catch (error) {
      await ctx.reply(
        `Failed to bind Spur session ${command.sessionId}: ${redactedErrorText(deps, error)}`,
      );
      return;
    }
    return;
  }
  if (command?.kind === "watch_menu") {
    await sendWatchMenu(ctx, runtime);
    return;
  }
  if (command?.kind === "agents") {
    await sendWatchMenu(ctx, runtime);
    return;
  }
  if (command?.kind === "spawn_menu") {
    runtime.workbench.invalidate(owner, "launch");
    await sendSpawnMenu(ctx);
    return;
  }
  if (command?.kind === "spawn") {
    runtime.workbench.invalidate(owner, "launch");
    await requestSpawnProject(
      runtime,
      ctx,
      message.chat.id,
      message.message_thread_id,
      from.id,
      command.agent,
      command.prompt,
    );
    return;
  }
  if (command?.kind === "invalid_watch") {
    await ctx.reply("Usage: /watch <sessionId>");
    return;
  }
  if (command?.kind === "unwatch") {
    clearPendingSpawn(runtime, message.chat.id, message.message_thread_id, from.id);
    const { deleted } = await unbindTelegramThread(
      runtime,
      message.chat.id,
      message.message_thread_id,
    );
    await ctx.reply(
      deleted
        ? "Unbound this Telegram thread. An agent send can bind it again."
        : "No Spur session bound here.",
    );
    return;
  }
  if (message.text.trim().startsWith("/")) {
    if (message.chat.id > 0) {
      await ctx.reply("Unknown command. Use /help.");
    }
    return;
  }

  await routeTelegramPrompt(runtime, ctx, message, from, message.text.trim());
}

/**
 * Binds a plain-text prompt (typed text, or a transcribed voice note) to the
 * agent: a pending `/spawn` claims it as the spawn prompt, otherwise it goes
 * to the chat's bound session. `from` is non-optional and `key` is
 * recomputed from `message` so this is safe to call from any handler that
 * has already run `isAllowed`/`rememberUpdate` itself — command parsing and
 * the `/` reject stay in `handleTelegramText` only, so a transcript starting
 * with `/` is never treated as a command.
 */
async function routeTelegramPrompt(
  runtime: TelegramRuntime,
  ctx: Pick<TelegramTextContext, "reply" | "api" | "me">,
  message: TelegramTextMessage,
  from: { id: number; username?: string },
  text: string,
  attachments?: SendMessageAttachment[],
): Promise<void> {
  const deps = runtime.deps;
  const key = telegramBindingKey(message.chat.id, message.message_thread_id);

  const replyOwner = telegramReplyOwner(deps, ctx.me?.id, message);
  const routeToReplyOwner = async (owner: NonNullable<typeof replyOwner>): Promise<void> => {
    if (owner.foreign) {
      await ctx.reply("Message not delivered.");
      return;
    }
    const session = await findSession(deps, owner.id);
    if (!session) {
      await ctx.reply(`Spur session ${owner.id} is gone. Message not delivered.`);
      return;
    }
    await deliverRoutedPrompt(runtime, ctx, message, session, text, undefined, attachments);
  };
  // A reply to a General fallback post never touches a pending /spawn.
  if (replyOwner?.viaFooter) {
    await routeToReplyOwner(replyOwner);
    return;
  }

  const peekedSpawn = peekPendingSpawn(
    runtime,
    message.chat.id,
    message.message_thread_id,
    from.id,
  );
  if (peekedSpawn === "expired") {
    clearPendingSpawn(runtime, message.chat.id, message.message_thread_id, from.id);
    await ctx.reply(SPAWN_EXPIRED_TEXT);
    return;
  }
  if (peekedSpawn && peekedSpawn.project !== undefined) {
    clearPendingSpawn(runtime, message.chat.id, message.message_thread_id, from.id);
    await bindSpawnedSession(runtime, ctx, message.chat.id, message.message_thread_id, {
      agent: peekedSpawn.agent,
      project: peekedSpawn.project,
      prompt: text,
      ...(attachments ? { attachments } : {}),
    });
    return;
  }
  // `peekedSpawn` here, if present, is an awaiting-project record: it never
  // preempts a live bound session, but it must survive free text and skip
  // autoSpawn when there's no session to deliver to (see routeTelegramPrompt
  // doc comment above and spec revision 2 G2).
  const hasAwaitingProject = peekedSpawn !== null;

  // Private/group-main bot-message replies reach their sender without
  // changing bindings or auto-spawning.
  if (replyOwner !== null) {
    await routeToReplyOwner(replyOwner);
    return;
  }

  let binding = runtime.bindings.get(key);
  if (!binding) {
    mergePersistedBindings(runtime);
    binding = runtime.bindings.get(key);
  }
  if (!binding) {
    if (hasAwaitingProject) {
      await ctx.reply("Pick a project for the pending /spawn, or run /spawn again.");
      return;
    }
    const acquireResult = tryAcquireAutoSpawn(runtime, key);
    switch (acquireResult.status) {
      case "busy":
        await ctx.reply("Spawn already in progress here.");
        return;
      case "acquired":
        await runAutoSpawn(
          runtime,
          ctx,
          message.chat.id,
          message.message_thread_id,
          text,
          key,
          acquireResult.autoSpawn,
          attachments,
        );
        return;
      case "off":
        break;
    }
    await ctx.reply("No Spur session bound here. Use /watch or /spawn.");
    return;
  }
  const isTopic = message.chat.id < 0 && message.message_thread_id !== undefined;
  const ackId = isTopic ? await postDeliveryAck(deps, ctx, binding.sessionId) : undefined;
  let session: SourceSessionListItem | null;
  try {
    session = await findSession(deps, binding.sessionId);
  } catch (error) {
    if (ackId === undefined || isAborted(deps)) throw error;
    deps.logger.warn?.(
      `[source:${deps.projectId}/${deps.sourceId}] telegram update failed: ${redactedErrorText(deps, error)}`,
    );
    await editOrReply(ctx, message.chat.id, ackId, UNDELIVERED_TEXT);
    return;
  }
  if (!session) {
    if (hasAwaitingProject) {
      await editOrReply(
        ctx,
        message.chat.id,
        ackId,
        "Pick a project for the pending /spawn, or run /spawn again.",
      );
      return;
    }
    const acquireResult = tryAcquireAutoSpawn(runtime, key);
    switch (acquireResult.status) {
      case "busy":
        await editOrReply(ctx, message.chat.id, ackId, "Spawn already in progress here.");
        return;
      case "acquired":
        if (ackId !== undefined && ctx.api) {
          try {
            await ctx.api.editMessageText(message.chat.id, ackId, "Received.");
          } catch {
            // Best-effort: the ack stays readable either way.
          }
        }
        await unbindTelegramThread(runtime, message.chat.id, message.message_thread_id);
        await runAutoSpawn(
          runtime,
          ctx,
          message.chat.id,
          message.message_thread_id,
          text,
          key,
          acquireResult.autoSpawn,
          attachments,
        );
        return;
      case "off":
        break;
    }
    await unbindTelegramThread(runtime, message.chat.id, message.message_thread_id);
    await editOrReply(
      ctx,
      message.chat.id,
      ackId,
      `Spur session ${binding.sessionId} is gone. Unbound. Use /watch or /spawn.`,
    );
    return;
  }
  await deliverRoutedPrompt(runtime, ctx, message, session, text, ackId, attachments);
}

/** Forum-topic ack posted before the session lookup; edited to its final text afterwards. */
async function postDeliveryAck(
  deps: SourceStartDeps<TelegramSourceConfig>,
  ctx: Pick<TelegramTextContext, "reply">,
  sessionId: string,
): Promise<number | undefined> {
  try {
    return extractMessageId(await ctx.reply(`Received. Delivering to ${sessionId}...`));
  } catch (error) {
    deps.logger.warn?.(
      `[source:${deps.projectId}/${deps.sourceId}] telegram ack failed: ${redactedErrorText(deps, error)}`,
    );
    return undefined;
  }
}

function telegramReplyOwner(
  deps: SourceStartDeps<TelegramSourceConfig>,
  botId: number | undefined,
  message: TelegramTextMessage,
): { id: string; foreign: boolean; viaFooter: boolean } | null {
  const replied = message.reply_to_message;
  if (!replied || (message.chat.id < 0 && message.message_thread_id !== undefined)) return null;
  const recorded = findTelegramMessageSession(
    deps.dataDir,
    deps.projectId,
    deps.sourceId,
    message.chat.id,
    replied.message_id,
  );
  // Fallback posts are identified by their footer whether or not ownership was recorded.
  const named = telegramFallbackPostSession(botId, replied);
  if (recorded !== null) return { id: recorded, foreign: false, viaFooter: named !== null };
  return named === null
    ? null
    : { id: named, foreign: !fallbackSessionInScope(deps, named), viaFooter: true };
}

// Session ids keep config's id grammar, so a prefix may start with `_` or `-`.
const FALLBACK_FOOTER_RE = new RegExp(
  `If no stray topic exists: spur source settle --session (${SESSION_ID_PATTERN.source.replace(/^\^|\$$/gu, "")})\\.\\s*$`,
  "u",
);

/**
 * A General fallback post ends with its session's settle hint. Recognised from
 * this bot's own text by that trailing footer, so a reply never auto-spawns when
 * the send ack was lost before the message ids were recorded.
 */
function telegramFallbackPostSession(
  botId: number | undefined,
  replied: NonNullable<TelegramTextMessage["reply_to_message"]>,
): string | null {
  if (botId === undefined || replied.from?.id !== botId) return null;
  return replied.text?.match(FALLBACK_FOOTER_RE)?.[1] ?? null;
}

/** A named session that exists must belong to this source: its target or unresolved route, else its project. */
function fallbackSessionInScope(
  deps: SourceStartDeps<TelegramSourceConfig>,
  sessionId: string,
): boolean {
  const session = readSession(deps.dataDir, sessionId);
  if (!session) return true;
  const target = readTelegramReplyTarget(deps.dataDir, sessionId);
  const route = readTelegramAllocation(deps.dataDir, sessionId)?.route;
  const same = (entry?: { projectId: string; sourceId: string }): boolean =>
    entry?.projectId === deps.projectId && entry.sourceId === deps.sourceId;
  return same(target ?? undefined) || same(route) || session.project === deps.projectId;
}

/**
 * A message waits in the queue unless the agent is idle (waiting, or parked
 * and woken by the send); the placeholder says so instead of claiming thought.
 */
function placeholderText(label: string, state: string): string {
  if (state === "needs_input") {
    return `Received. ${label} needs input in its terminal; your message is queued.`;
  }
  if (state === "working" || state === "rate_limited" || state === "error") {
    return `Received. ${label} is busy; your message is queued.`;
  }
  return `Received. ${label} is thinking...`;
}

/**
 * Hands a routed prompt to one live session: posts the thinking placeholder,
 * records it as the reply target, then emits. A session that would drop the
 * message gets a notice instead, so the user never waits on a dead agent.
 * Resolves true once the text reached the session (as a message or as the
 * answer to its pending request); `beforeDeliver` runs right before that.
 */
async function deliverRoutedPrompt(
  runtime: TelegramRuntime,
  ctx: Pick<TelegramTextContext, "reply" | "api">,
  message: TelegramTextMessage,
  session: SourceSessionListItem,
  text: string,
  ackMessageId?: number | undefined,
  attachments?: SendMessageAttachment[],
  stillCurrent?: () => boolean,
  beforeDeliver?: () => void,
): Promise<boolean> {
  const deps = runtime.deps;
  const current = (): boolean => !mediaIsAborted(runtime) && (!stillCurrent || stillCurrent());
  if (!current()) return false;
  const conversation = await guardAgentInput(runtime, ctx, message, session.id);
  if (!conversation || !current()) return false;
  const label = formatTelegramSessionLabel(session.id, session.title?.trim() || undefined);
  if (session.inactive) {
    await editOrReply(
      ctx,
      message.chat.id,
      ackMessageId,
      `${label} is not active. Message not delivered.`,
    );
    return false;
  }
  if (attachments?.length) {
    if (!deps.prepareSessionMessage) {
      await ctx.reply("Attachment delivery is unavailable. Message not delivered.");
      return false;
    }
    const target = await findSession(deps, session.id);
    if (!current() || !conversationIsCurrent(deps, session.id, conversation)) return false;
    if (!target || target.inactive) {
      await ctx.reply("Agent is not active. Message not delivered.");
      return false;
    }
    try {
      text = await deps.prepareSessionMessage(session.id, { message: text, attachments });
    } catch (error) {
      if (current())
        await ctx.reply(`Attachment delivery failed: ${redactedErrorText(deps, error)}`);
      return false;
    }
    if (!current() || !conversationIsCurrent(deps, session.id, conversation)) return false;
    const preparedTarget = await findSession(deps, session.id);
    if (!current() || !conversationIsCurrent(deps, session.id, conversation)) return false;
    if (!preparedTarget || preparedTarget.inactive) {
      await ctx.reply("Agent is not active. Message not delivered.");
      return false;
    }
  }
  // A typed reply to a pending question answers its current question, through
  // the daemon's one answer path, and takes down that question's keyboard.
  // Moved to another question meanwhile, or a reply to another question's
  // message, the user is pointed at the current one in the ack placeholder;
  // with the request gone, it falls through as a message.
  const answerText = text.trim();
  if (
    session.request &&
    deps.answerRequest &&
    answerText &&
    answerText.length <= MAX_REQUEST_ANSWER_TEXT
  ) {
    const { request } = session;
    const repliedTo = message.reply_to_message?.message_id;
    const repliedQuestion =
      repliedTo === undefined
        ? null
        : findTelegramMessageQuestion(
            deps.dataDir,
            deps.projectId,
            deps.sourceId,
            message.chat.id,
            repliedTo,
          );
    const marker = `${request.id}:${request.questionIndex}`;
    if (repliedQuestion !== null && repliedQuestion !== marker) {
      if (current())
        await editOrReply(
          ctx,
          message.chat.id,
          ackMessageId,
          `Answer Question ${request.questionIndex + 1}/${request.questionCount}`,
        );
      return false;
    }
    let answered = false;
    beforeDeliver?.();
    try {
      await deps.answerRequest(session.id, typedRequestAnswer(session.request, answerText));
      answered = true;
    } catch (error) {
      if (!(error instanceof RequestSupersededError)) {
        if (current())
          await ctx.reply(`Answer failed: ${redactedErrorText(deps, error)}. Send it again.`);
        return false;
      }
      if (error.reason === "index") {
        const moved = (await findSession(deps, session.id))?.request;
        if (moved?.id === session.request.id) {
          if (current())
            await editOrReply(
              ctx,
              message.chat.id,
              ackMessageId,
              `Answer Question ${moved.questionIndex + 1}/${moved.questionCount}`,
            );
          return false;
        }
      }
    }
    // Delivered: a failed ack must never ask the user to resend.
    if (answered) {
      const keyboard =
        request.multiSelect || request.optionValues.length === 0
          ? undefined
          : findTelegramQuestionMessages(
              deps.dataDir,
              deps.projectId,
              deps.sourceId,
              message.chat.id,
              marker,
            ).at(-1);
      if (keyboard !== undefined && ctx.api)
        await ctx.api
          .editMessageReplyMarkup(message.chat.id, keyboard, {
            reply_markup: { inline_keyboard: [] },
          })
          .catch((error: unknown) =>
            deps.logger.warn?.(
              `[source:${deps.projectId}/${deps.sourceId}] telegram answer keyboard retire failed: ${redactedErrorText(deps, error)}`,
            ),
          );
      if (current())
        await editOrReply(ctx, message.chat.id, ackMessageId, "Answer sent.").catch((error) =>
          deps.logger.warn?.(
            `[source:${deps.projectId}/${deps.sourceId}] telegram answer ack failed: ${redactedErrorText(deps, error)}`,
          ),
        );
      return true;
    }
  }
  let statusMessageId: number | undefined;
  try {
    statusMessageId = await editOrReply(
      ctx,
      message.chat.id,
      ackMessageId,
      placeholderText(label, session.state),
    );
  } catch (error) {
    deps.logger.warn?.(
      `[source:${deps.projectId}/${deps.sourceId}] telegram ack failed: ${redactedErrorText(deps, error)}`,
    );
  }
  const currentSession = await findSession(deps, session.id);
  if (
    !currentSession ||
    currentSession.inactive ||
    !current() ||
    !conversationIsCurrent(deps, session.id, conversation)
  ) {
    if (current()) await ctx.reply("Agent conversation changed. Message not delivered.");
    return false;
  }
  // Read and replaced in one synchronous step: a reply that claimed the old
  // placeholder before this point is not superseded, and one that starts after
  // it reads the new placeholder.
  const superseded =
    statusMessageId !== undefined ? supersededPlaceholder(deps, session.id, message) : undefined;
  recordTelegramReplyTarget(deps, {
    sessionId: session.id,
    chatId: message.chat.id,
    ...(message.message_thread_id !== undefined
      ? { messageThreadId: message.message_thread_id }
      : {}),
    ...(statusMessageId !== undefined ? { statusMessageId } : {}),
  });
  rememberSent(deps, session.id, message.chat.id, statusMessageId);
  beforeDeliver?.();
  deps.emit(TELEGRAM_MESSAGE_EVENT, eventData(message, session.id, text));
  if (superseded !== undefined && ctx.api) {
    // Best-effort: the superseded placeholder stops claiming the agent is thinking.
    try {
      await ctx.api.editMessageText(message.chat.id, superseded, "Received.");
    } catch {
      // Already edited or deleted: nothing left to clear.
    }
  }
  return true;
}

/** The unconsumed placeholder in this chat and thread, if the session has one. */
function supersededPlaceholder(
  deps: SourceStartDeps<TelegramSourceConfig>,
  sessionId: string,
  message: TelegramTextMessage,
): number | undefined {
  const previous = readTelegramReplyTarget(deps.dataDir, sessionId);
  return previous && isSameTelegramTarget(previous, message.chat.id, message.message_thread_id)
    ? previous.statusMessageId
    : undefined;
}

/** Records a bot message so a user reply to it routes back to the session. */
function rememberSent(
  deps: SourceStartDeps<TelegramSourceConfig>,
  sessionId: string,
  chatId: number,
  messageId: number | undefined,
): void {
  if (messageId === undefined) return;
  try {
    recordTelegramMessages(deps.dataDir, deps.projectId, deps.sourceId, { sessionId, chatId }, [
      messageId,
    ]);
  } catch (error) {
    logPersistError(deps, error);
  }
}

function logRunnerError(deps: SourceStartDeps<TelegramSourceConfig>, error: unknown): void {
  const message = redactedErrorText(deps, error);
  if (message.toLowerCase().includes("terminated by other getupdates request")) {
    deps.logger.warn?.(
      `[source:${deps.projectId}/${deps.sourceId}] telegram polling conflict (409): another process or host is polling this bot token; stop the other poller`,
    );
    return;
  }
  deps.logger.warn?.(
    `[source:${deps.projectId}/${deps.sourceId}] telegram runner failed: ${message}`,
  );
}

function logSetupError(deps: SourceStartDeps<TelegramSourceConfig>, error: unknown): void {
  const message = redactedErrorText(deps, error);
  deps.logger.warn?.(
    `[source:${deps.projectId}/${deps.sourceId}] telegram commands setup failed: ${message}`,
  );
}

function redactTelegramToken(deps: SourceStartDeps<TelegramSourceConfig>, message: string): string {
  return message.split(deps.config.token).join("<telegram-token>");
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function redactedErrorText(deps: SourceStartDeps<TelegramSourceConfig>, error: unknown): string {
  return redactTelegramToken(deps, errorText(error));
}

/**
 * Log form: the message plus the underlying code, e.g. undici's
 * UND_ERR_CONNECT_TIMEOUT behind "fetch failed" (`cause`) or behind grammy's
 * "Network request for 'getFile' failed!" (`error`).
 */
function loggedErrorText(deps: SourceStartDeps<TelegramSourceConfig>, error: unknown): string {
  return telegramErrorDetail(error, deps.config.token);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

const MEDIA_RETRY_DELAYS_MS = [1_000, 4_000] as const;
const MEDIA_ATTEMPT_TIMEOUT_MS = 30_000;
const MAX_RETRY_AFTER_MS = 10_000;

/** A non-2xx Telegram file download; 429 carries its Retry-After. */
class TelegramFileStatusError extends Error {
  constructor(
    readonly status: number,
    readonly retryAfterMs?: number,
  ) {
    super(`Telegram file download failed with status ${status}`);
  }
}

/** false: fail now. Otherwise retry, after `afterMs` when the server named a wait. */
type RetryVerdict = false | { afterMs?: number };

/** Errors a retry loop gave up on while they were still transient. */
const transientFailures = new WeakSet<object>();

function isTransientFailure(error: unknown): boolean {
  return isRecord(error) && transientFailures.has(error);
}

/**
 * Classified by shape, not class: grammy's GrammyError carries a numeric
 * `error_code`, its HttpError a "Network request for '<method>' failed!"
 * message; undici rejects with TypeError("fetch failed").
 */
function telegramDownloadRetry(error: unknown): RetryVerdict {
  if (error instanceof TypeError) return {};
  if (error instanceof TelegramFileStatusError)
    return error.status === 429
      ? error.retryAfterMs !== undefined
        ? { afterMs: error.retryAfterMs }
        : {}
      : error.status >= 500 && {};
  if (
    error instanceof Error &&
    (error.name === "TimeoutError" || error.message.startsWith("Network request for '"))
  )
    return {};
  if (!isRecord(error)) return false;
  const code = error.error_code;
  const parameters = error.parameters;
  if (typeof code !== "number" || (code < 500 && code !== 429)) return false;
  const retryAfter = isRecord(parameters) ? parameters.retry_after : undefined;
  return code === 429 && typeof retryAfter === "number" ? { afterMs: retryAfter * 1_000 } : {};
}

/** undici codes raised before a request is sent: lookup or connect never succeeded. */
const CONNECT_FAILURE_CODES = new Set([
  "ECONNREFUSED",
  "UND_ERR_CONNECT_TIMEOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
]);

function isConnectFailure(error: unknown): boolean {
  if (!(error instanceof TypeError)) return false;
  const cause = error.cause;
  const code = isRecord(cause) ? cause.code : undefined;
  return typeof code === "string" && CONNECT_FAILURE_CODES.has(code);
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Runs `run` up to 1 + MEDIA_RETRY_DELAYS_MS.length times while `retry`
 * classifies the failure as transient; `stop` ends the loop at once.
 */
async function retryTransient<T>(
  run: (signal: AbortSignal) => Promise<T>,
  stop: AbortSignal,
  retry: (error: unknown) => RetryVerdict,
  attemptTimeoutMs?: number,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    const signal =
      attemptTimeoutMs === undefined
        ? stop
        : AbortSignal.any([stop, AbortSignal.timeout(attemptTimeoutMs)]);
    try {
      return await run(signal);
    } catch (error) {
      if (stop.aborted) throw error;
      const verdict = retry(error);
      if (verdict === false) throw error;
      const delay = verdict.afterMs ?? MEDIA_RETRY_DELAYS_MS[attempt];
      if (
        attempt >= MEDIA_RETRY_DELAYS_MS.length ||
        delay === undefined ||
        delay > MAX_RETRY_AFTER_MS
      ) {
        if (isRecord(error)) transientFailures.add(error);
        throw error;
      }
      await abortableDelay(delay, stop);
    }
  }
}

function extractMessageId(message: TelegramSentMessage | undefined): number | undefined {
  return message && typeof message.message_id === "number" ? message.message_id : undefined;
}

// `deps.signal.aborted` can flip to `true` while a preceding `await` in this
// module is in flight; routed through a function call so TypeScript's
// control-flow analysis never narrows it to a stale literal across an
// `await` (it otherwise trips `no-unnecessary-condition` on a later check).
function isAborted(deps: SourceStartDeps<TelegramSourceConfig>): boolean {
  return deps.signal.aborted;
}

function mediaIsAborted(runtime: TelegramRuntime): boolean {
  return runtime.deps.signal.aborted || runtime.mediaAbort.signal.aborted;
}

// ffmpeg + whisper_cpp can run to ~4 minutes on a slow host
// (packages/web/src/lib/voice.ts:951-963); this bounds the detached task so
// a stuck transcription cannot hold a voice note open indefinitely.
const VOICE_TRANSCRIBE_TIMEOUT_MS = 300_000;

async function transcribeTelegramVoice(
  audio: Uint8Array<ArrayBuffer>,
  deps: SourceStartDeps<TelegramSourceConfig>,
  webBaseUrl: string,
  stopSignal: AbortSignal,
): Promise<string> {
  const signal = AbortSignal.any([
    deps.signal,
    stopSignal,
    AbortSignal.timeout(VOICE_TRANSCRIBE_TIMEOUT_MS),
  ]);
  const form = new FormData();
  form.set("audio", new File([audio], "voice.ogg", { type: "audio/ogg" }));
  // Only an unreachable Spur web is retried: any HTTP status comes after Spur
  // web already retried the transcription provider, and a failure after the
  // request went out could repeat a billed transcription.
  const transcribeResponse = await retryTransient(
    () =>
      fetch(`${webBaseUrl}/api/runtime/voice/transcribe`, { method: "POST", body: form, signal }),
    signal,
    (error) => isConnectFailure(error) && {},
  );
  if (!transcribeResponse.ok) {
    throw new Error(`Voice transcription request failed with status ${transcribeResponse.status}`);
  }
  const payload: unknown = await transcribeResponse.json();
  const text =
    payload && typeof payload === "object" ? (payload as { text?: unknown }).text : undefined;
  if (typeof text !== "string") {
    throw new Error("Voice transcription response did not include text");
  }
  return text;
}

function voiceTooLargeText(bytes: number): string {
  const limit = MAX_ATTACHMENT_BYTES / 1024 / 1024;
  return `Voice message is too large (${(bytes / 1024 / 1024).toFixed(1)} MB, limit ${limit} MB). Send a shorter one.`;
}

const VOICE_RETRY_LABEL = "Повторить";

type TelegramVoiceRetry = NonNullable<TelegramChoice["voiceRetry"]>;
type VoiceFailureStage = TelegramVoiceRetry["stage"];

function voiceFailureText(
  deps: SourceStartDeps<TelegramSourceConfig>,
  stage: VoiceFailureStage,
  error: unknown,
  delivered: boolean,
): string {
  const reason = redactedErrorText(deps, error);
  if (stage === "download")
    return `Voice message not delivered: could not download it from Telegram (${reason}).`;
  return delivered
    ? `Voice transcription failed: ${reason}. Original file sent.`
    : `Voice transcription failed: ${reason}.`;
}

function voiceRetryMarkup(token: string): TelegramInlineMarkup {
  return singleChoiceButton(VOICE_RETRY_LABEL, `${TELEGRAM_CHOICE_CALLBACK_PREFIX}${token}`);
}

/** Stores a one-button voice-retry offer; resolves its token. */
function writeVoiceRetryOffer(
  deps: SourceStartDeps<TelegramSourceConfig>,
  target: { sessionId: string; chatId: number; messageThreadId?: number | undefined },
  voiceRetry: TelegramVoiceRetry,
): string {
  const offerId = randomUUID();
  const token = offerId.replaceAll("-", "").slice(0, 16);
  writeTelegramOffer(deps.dataDir, deps.projectId, deps.sourceId, [
    {
      token,
      offerId,
      sessionId: target.sessionId,
      chatId: target.chatId,
      ...(target.messageThreadId !== undefined ? { messageThreadId: target.messageThreadId } : {}),
      text: VOICE_RETRY_LABEL,
      value: "",
      expiresAt: new Date(Date.now() + TELEGRAM_CHOICE_TTL_MS).toISOString(),
      voiceRetry,
    },
  ]);
  return token;
}

/**
 * Turns the voice status message into the failure notice. A failure that
 * outlasted every retry gets a Повторить button backed by a stored offer; a
 * permanent one shows its reason only.
 */
async function noticeVoiceFailure(
  runtime: TelegramRuntime,
  ctx: Pick<TelegramTextContext, "reply" | "api">,
  statusMessageId: number | undefined,
  target: { sessionId: string; chatId: number; messageThreadId?: number | undefined },
  voiceRetry: TelegramVoiceRetry,
  error: unknown,
  delivered: boolean,
): Promise<void> {
  const deps = runtime.deps;
  const text = voiceFailureText(deps, voiceRetry.stage, error, delivered);
  const offered =
    isTransientFailure(error) && (voiceRetry.stage === "download" || delivered)
      ? voiceRetryMarkup(writeVoiceRetryOffer(deps, target, voiceRetry))
      : undefined;
  await editOrReply(ctx, target.chatId, statusMessageId, text, offered);
}

type TelegramIntake =
  | {
      kind: "agent";
      binding: string | undefined;
      sessionId: string;
      conversation: TelegramConversation;
    }
  | { kind: "spawn"; binding: string | undefined; pending: TelegramPendingSpawn; autoSpawn?: never }
  | {
      kind: "spawn";
      binding: string | undefined;
      pending: null;
      autoSpawn: TelegramAutoSpawnConfig;
    };

function telegramIntakeIsCurrent(
  runtime: TelegramRuntime,
  message: TelegramTextMessage,
  userId: number,
  intake: TelegramIntake,
): boolean {
  const deps = runtime.deps;
  if (mediaIsAborted(runtime)) return false;
  if (!isAllowed(deps.config, message.chat.id, { id: userId })) return false;
  const binding = readTelegramBindings(deps.dataDir, deps.projectId, deps.sourceId).get(
    telegramBindingKey(message.chat.id, message.message_thread_id),
  )?.sessionId;
  if (binding !== intake.binding) return false;
  if (intake.kind === "agent")
    return conversationIsCurrent(deps, intake.sessionId, intake.conversation);
  const pending = peekPendingSpawn(runtime, message.chat.id, message.message_thread_id, userId);
  if (intake.pending !== null) return pending === intake.pending;
  return (
    pending === null &&
    deps.config.autoSpawn?.enabled === true &&
    JSON.stringify(deps.config.autoSpawn) === JSON.stringify(intake.autoSpawn)
  );
}

async function captureMediaIntake(
  ctx: TelegramTextContext,
  runtime: TelegramRuntime,
  message: TelegramTextMessage,
  from: { id: number; username?: string },
): Promise<TelegramIntake | null> {
  const deps = runtime.deps;
  const binding = readTelegramBindings(deps.dataDir, deps.projectId, deps.sourceId).get(
    telegramBindingKey(message.chat.id, message.message_thread_id),
  )?.sessionId;
  const owned = telegramReplyOwner(deps, ctx.me?.id, message);
  const replyOwner = owned && !owned.foreign ? owned.id : null;
  // A reply to a General fallback post never touches a pending /spawn.
  if (owned?.viaFooter && owned.foreign) {
    await ctx.reply("Message not delivered.");
    return null;
  }
  const pending = owned?.viaFooter
    ? null
    : peekPendingSpawn(runtime, message.chat.id, message.message_thread_id, from.id);
  if (pending === "expired") {
    clearPendingSpawn(runtime, message.chat.id, message.message_thread_id, from.id);
    await ctx.reply(SPAWN_EXPIRED_TEXT);
    return null;
  }
  if (pending?.project !== undefined) return { kind: "spawn", binding, pending };
  if (owned?.foreign) {
    await ctx.reply("Message not delivered.");
    return null;
  }
  if (replyOwner !== null || binding !== undefined) {
    const sessionId = replyOwner ?? binding;
    if (sessionId === undefined) return null;
    const conversation = await guardAgentInput(runtime, ctx, message, sessionId);
    if (!conversation || mediaIsAborted(runtime)) return null;
    const intake: TelegramIntake = { kind: "agent", binding, sessionId, conversation };
    const session = await findSession(deps, sessionId);
    if (!telegramIntakeIsCurrent(runtime, message, from.id, intake)) return null;
    if (!session || session.inactive) {
      await ctx.reply("Agent is not active. Message not delivered.");
      return null;
    }
    return intake;
  }
  if (pending) {
    await ctx.reply("Pick a project for the pending /spawn, or run /spawn again.");
    return null;
  }
  if (deps.config.autoSpawn?.enabled === true)
    return {
      kind: "spawn",
      binding,
      pending: null,
      autoSpawn: structuredClone(deps.config.autoSpawn),
    };
  await ctx.reply("Use /spawn to send an attachment task.");
  return null;
}

type TelegramMediaKind =
  | "photo"
  | "animation"
  | "audio"
  | "document"
  | "video"
  | "video_note"
  | "voice"
  | "sticker";

interface TelegramMediaMember {
  ctx: TelegramTextContext;
  message: TelegramTextMessage;
  kind: TelegramMediaKind;
  file: TelegramFile;
  name: string;
}

interface TelegramMediaGroup {
  members: TelegramMediaMember[];
  intake: TelegramIntake;
  from: { id: number; username?: string };
  quietTimer?: ReturnType<typeof setTimeout>;
  deadlineTimer: ReturnType<typeof setTimeout>;
  processing: boolean;
}

const TELEGRAM_MIME_EXTENSIONS = new Map([
  ["image/jpeg", "jpg"],
  ["image/png", "png"],
  ["image/gif", "gif"],
  ["image/webp", "webp"],
  ["audio/ogg", "ogg"],
  ["audio/mpeg", "mp3"],
  ["audio/mp4", "m4a"],
  ["audio/wav", "wav"],
  ["video/mp4", "mp4"],
  ["video/webm", "webm"],
  ["application/pdf", "pdf"],
  ["application/zip", "zip"],
]);

function telegramMediaMember(
  ctx: TelegramTextContext,
  message: TelegramTextMessage,
): TelegramMediaMember | null {
  // Match Grammy's getFile priority; animation also has a document alias.
  const kinds: TelegramMediaKind[] = [
    "photo",
    "animation",
    "audio",
    "document",
    "video",
    "video_note",
    "voice",
    "sticker",
  ];
  for (const kind of kinds) {
    const file = kind === "photo" ? message.photo?.at(-1) : message[kind];
    if (!file) continue;
    const extension =
      kind === "photo"
        ? "jpg"
        : kind === "voice"
          ? "ogg"
          : kind === "sticker"
            ? message.sticker?.is_video
              ? "webm"
              : message.sticker?.is_animated
                ? "tgs"
                : "webp"
            : (TELEGRAM_MIME_EXTENSIONS.get(file.mime_type ?? "") ??
              (kind === "audio" ? "mp3" : kind === "document" ? "bin" : "mp4"));
    const fallback = `telegram-${message.message_id}.${extension}`;
    let name =
      file.file_name
        ?.split(/[\\/]/)
        .at(-1)
        ?.replace(/[^\w.-]/g, "_") || fallback;
    if (/^\.+$/.test(name)) name = fallback;
    if (name.length > 160) {
      const dot = name.lastIndexOf(".");
      const suffix = dot > 0 ? name.slice(dot).slice(-80) : "";
      name = name.slice(0, 160 - suffix.length) + suffix;
    }
    return { ctx, message, kind, file, name };
  }
  return null;
}

type TelegramFileResolver = (signal: AbortSignal) => Promise<{ file_path?: string }>;

/**
 * getFile plus the file GET form one attempt, retried on transient failure: a
 * fresh file_path per attempt, each attempt bounded by its own timeout.
 */
async function downloadTelegramMedia(
  runtime: TelegramRuntime,
  fileSize: number | undefined,
  getFile: TelegramFileResolver | undefined,
): Promise<Uint8Array<ArrayBuffer>> {
  if ((fileSize ?? 0) > MAX_ATTACHMENT_BYTES) throw new Error("Attachment exceeds 5MB");
  if (!getFile) throw new Error("Telegram file API unavailable");
  return retryTransient(
    (signal) => downloadTelegramFile(runtime, getFile, signal),
    AbortSignal.any([runtime.deps.signal, runtime.mediaAbort.signal]),
    telegramDownloadRetry,
    MEDIA_ATTEMPT_TIMEOUT_MS,
  );
}

async function downloadTelegramFile(
  runtime: TelegramRuntime,
  getFile: TelegramFileResolver,
  signal: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
  const file = await getFile(signal);
  if (!file.file_path) throw new Error("Telegram returned no file path for this attachment");
  const response = await fetch(
    `https://api.telegram.org/file/bot${runtime.deps.config.token}/${file.file_path}`,
    { signal },
  );
  if (!response.ok) {
    const retryAfter = Number(response.headers.get("retry-after") ?? NaN);
    throw new TelegramFileStatusError(
      response.status,
      Number.isFinite(retryAfter) && retryAfter >= 0 ? retryAfter * 1_000 : undefined,
    );
  }
  if (!response.body) throw new Error("Telegram returned an empty attachment");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let byteLength = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      byteLength += chunk.value.byteLength;
      if (byteLength > MAX_ATTACHMENT_BYTES) {
        await reader.cancel();
        throw new Error("Attachment exceeds 5MB");
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }
  if (byteLength === 0) throw new Error("Telegram returned an empty attachment");
  return Buffer.concat(chunks, byteLength);
}

async function runMediaTask(
  runtime: TelegramRuntime,
  members: TelegramMediaMember[],
  from: { id: number; username?: string },
  intake: TelegramIntake,
): Promise<void> {
  const first = members[0];
  if (!first) return;
  const { ctx, message } = first;
  const deps = runtime.deps;
  const current = (): boolean => telegramIntakeIsCurrent(runtime, message, from.id, intake);
  const requireCurrent = async (): Promise<void> => {
    if (!current()) throw new Error("Attachment context changed. Send the message again.");
    if (intake.kind === "agent") {
      const session = await findSession(deps, intake.sessionId);
      if (!current() || !session || session.inactive)
        throw new Error("Agent conversation changed. Message not delivered.");
    }
  };
  const target =
    intake.kind === "agent"
      ? {
          sessionId: intake.sessionId,
          chatId: message.chat.id,
          messageThreadId: message.message_thread_id,
        }
      : undefined;
  // The voice being downloaded, and the voice whose transcription failed.
  let downloading: { statusMessageId: number | undefined; voice: TelegramVoiceRetry } | undefined;
  let untranscribed:
    | { statusMessageId: number | undefined; voice: TelegramVoiceRetry; error: unknown }
    | undefined;
  try {
    const attachments: SendMessageAttachment[] = [];
    const captions: string[] = [];
    for (const member of members) {
      await requireCurrent();
      let statusMessageId: number | undefined;
      if (member.kind === "voice") {
        try {
          statusMessageId = extractMessageId(await ctx.reply("Transcribing voice message..."));
        } catch (error) {
          deps.logger.warn?.(
            `[source:${deps.projectId}/${deps.sourceId}] telegram voice ack failed: ${redactedErrorText(deps, error)}`,
          );
        }
        await requireCurrent();
        if ((member.file.file_size ?? 0) > MAX_ATTACHMENT_BYTES) {
          await editOrReply(
            ctx,
            message.chat.id,
            statusMessageId,
            voiceTooLargeText(member.file.file_size ?? 0),
          );
          return;
        }
      }
      const voice: TelegramVoiceRetry | undefined =
        member.kind === "voice"
          ? {
              stage: "download",
              fileId: member.file.file_id,
              messageId: member.message.message_id,
              ...(member.file.file_size !== undefined ? { fileSize: member.file.file_size } : {}),
            }
          : undefined;
      downloading = voice && { statusMessageId, voice };
      const bytes = await downloadTelegramMedia(
        runtime,
        member.file.file_size,
        member.ctx.getFile?.bind(member.ctx),
      );
      downloading = undefined;
      await requireCurrent();
      attachments.push({ name: member.name, data: Buffer.from(bytes).toString("base64") });
      if (member.message.caption?.trim()) captions.push(member.message.caption.trim());
      if (voice) {
        let transcript = "";
        let notice: string | undefined;
        try {
          const webBaseUrl = await deps.resolveWebBaseUrl();
          await requireCurrent();
          if (webBaseUrl === null) {
            notice =
              "Voice transcription is disabled for this Spur instance. Sending original file.";
          } else {
            transcript = (
              await transcribeTelegramVoice(bytes, deps, webBaseUrl, runtime.mediaAbort.signal)
            ).trim();
            await requireCurrent();
            notice = transcript
              ? intake.kind === "agent"
                ? `Heard: "${transcript}"`
                : "Voice task received."
              : "Empty voice transcript. Sending original file.";
          }
        } catch (error) {
          deps.logger.warn?.(
            `[source:${deps.projectId}/${deps.sourceId}] telegram voice transcription failed: ${loggedErrorText(deps, error)}`,
          );
          await requireCurrent();
          // An agent hears about it once the original file is delivered.
          if (target)
            untranscribed = { statusMessageId, voice: { ...voice, stage: "transcription" }, error };
          else
            notice = `Voice transcription failed: ${redactedErrorText(deps, error)}. Sending original file.`;
        }
        try {
          if (notice !== undefined)
            await editOrReply(ctx, message.chat.id, statusMessageId, notice);
        } catch (error) {
          deps.logger.warn?.(
            `[source:${deps.projectId}/${deps.sourceId}] telegram voice echo failed: ${redactedErrorText(deps, error)}`,
          );
        }
        await requireCurrent();
        if (transcript) captions.push(transcript);
      }
    }
    await requireCurrent();
    const text = captions.join("\n") || "Inspect the attached files.";
    if (intake.kind === "agent") {
      const session = await findSession(deps, intake.sessionId);
      await requireCurrent();
      const delivered =
        session !== null &&
        (await deliverRoutedPrompt(
          runtime,
          ctx,
          message,
          session,
          text,
          undefined,
          attachments,
          current,
        ));
      if (untranscribed && target && !mediaIsAborted(runtime)) {
        const failed = untranscribed;
        await noticeVoiceFailure(
          runtime,
          ctx,
          failed.statusMessageId,
          target,
          failed.voice,
          failed.error,
          delivered,
        ).catch((error: unknown) =>
          deps.logger.warn?.(
            `[source:${deps.projectId}/${deps.sourceId}] telegram voice echo failed: ${redactedErrorText(deps, error)}`,
          ),
        );
      }
      return;
    }
    if (intake.pending !== null) {
      const project = intake.pending.project;
      if (project === undefined) throw new Error("Pick a project for the pending /spawn.");
      clearPendingSpawn(runtime, message.chat.id, message.message_thread_id, from.id);
      const consumedCurrent = (): boolean =>
        !mediaIsAborted(runtime) &&
        peekPendingSpawn(runtime, message.chat.id, message.message_thread_id, from.id) === null &&
        readTelegramBindings(deps.dataDir, deps.projectId, deps.sourceId).get(
          telegramBindingKey(message.chat.id, message.message_thread_id),
        )?.sessionId === intake.binding;
      await bindSpawnedSession(
        runtime,
        ctx,
        message.chat.id,
        message.message_thread_id,
        {
          agent: intake.pending.agent,
          project,
          prompt: text,
          attachments,
        },
        undefined,
        consumedCurrent,
      );
    } else {
      const key = telegramBindingKey(message.chat.id, message.message_thread_id);
      const acquired = tryAcquireAutoSpawn(runtime, key);
      if (acquired.status !== "acquired") throw new Error("Spawn already in progress here.");
      await runAutoSpawn(
        runtime,
        ctx,
        message.chat.id,
        message.message_thread_id,
        text,
        key,
        acquired.autoSpawn,
        attachments,
        current,
      );
    }
  } catch (error) {
    deps.logger.warn?.(
      `[source:${deps.projectId}/${deps.sourceId}] telegram attachment failed: ${loggedErrorText(deps, error)}`,
    );
    if (mediaIsAborted(runtime)) return;
    if (downloading && target)
      await noticeVoiceFailure(
        runtime,
        ctx,
        downloading.statusMessageId,
        target,
        downloading.voice,
        error,
        false,
      );
    else await ctx.reply(`Attachment task failed: ${redactedErrorText(deps, error)}`);
  }
}

function detachMediaTask(runtime: TelegramRuntime, task: Promise<void>): void {
  void task.catch((error: unknown) => {
    runtime.deps.logger.warn?.(
      `[source:${runtime.deps.projectId}/${runtime.deps.sourceId}] telegram attachment notice failed: ${redactedErrorText(runtime.deps, error)}`,
    );
  });
}

function closeMediaGroup(runtime: TelegramRuntime, key: string, group: TelegramMediaGroup): void {
  clearTimeout(group.quietTimer);
  clearTimeout(group.deadlineTimer);
  group.processing = true;
  runtime.closedMediaGroups.set(key, {
    expiresAt: Date.now() + 10 * 60_000,
    messageIds: new Set(group.members.map((member) => member.message.message_id)),
  });
}

async function handleTelegramMedia(
  ctx: TelegramTextContext,
  runtime: TelegramRuntime,
): Promise<void> {
  const deps = runtime.deps;
  if (mediaIsAborted(runtime)) return;
  if (!(await rememberUpdate(runtime, ctx.update))) return;
  if (mediaIsAborted(runtime)) return;
  const message = ctx.message
    ? { ...ctx.message, message_thread_id: telegramMessageThreadId(ctx.message) }
    : undefined;
  if (!message?.from || !isAllowed(deps.config, message.chat.id, message.from)) return;
  const member = telegramMediaMember(ctx, message);
  if (!member) return;
  const from = message.from;
  if (!message.media_group_id) {
    const intake = await captureMediaIntake(ctx, runtime, message, from);
    if (mediaIsAborted(runtime)) return;
    if (intake) detachMediaTask(runtime, runMediaTask(runtime, [member], from, intake));
    return;
  }
  const key = `${telegramBindingKey(message.chat.id, message.message_thread_id)}:${from.id}:${message.media_group_id}`;
  for (const [closedKey, closed] of runtime.closedMediaGroups)
    if (closed.expiresAt <= Date.now()) runtime.closedMediaGroups.delete(closedKey);
  const closed = runtime.closedMediaGroups.get(key);
  if (closed) {
    if (closed.messageIds.has(message.message_id)) return;
    await ctx.reply("Album already closed. Resend all files as a new album.");
    return;
  }
  let group = runtime.mediaGroups.get(key);
  if (!group) {
    if (
      runtime.mediaGroups.size >= 10 ||
      runtime.closedMediaGroups.size + runtime.mediaGroups.size >= 1000
    ) {
      await ctx.reply("Attachment intake is busy. Resend the album later.");
      return;
    }
    const intake = await captureMediaIntake(ctx, runtime, message, from);
    if (!intake || mediaIsAborted(runtime)) return;
    const deadlineTimer = setTimeout(() => {
      const collecting = runtime.mediaGroups.get(key);
      if (!collecting || collecting.processing) return;
      if (mediaIsAborted(runtime)) {
        clearTimeout(collecting.quietTimer);
        runtime.mediaGroups.delete(key);
        return;
      }
      closeMediaGroup(runtime, key, collecting);
      runtime.mediaGroups.delete(key);
      detachMediaTask(
        runtime,
        ctx.reply("Album collection timed out. Resend all files.").then(() => undefined),
      );
    }, 5_000);
    group = {
      members: [],
      intake,
      from,
      processing: false,
      deadlineTimer,
    };
    runtime.mediaGroups.set(key, group);
  }
  if (group.members.some((existing) => existing.message.message_id === message.message_id)) return;
  group.members.push(member);
  clearTimeout(group.quietTimer);
  if (group.members.length > MAX_ATTACHMENTS) {
    closeMediaGroup(runtime, key, group);
    runtime.mediaGroups.delete(key);
    await ctx.reply(`Too many attachments (max ${MAX_ATTACHMENTS}). Resend the album.`);
    return;
  }
  const collected = group;
  group.quietTimer = setTimeout(() => {
    closeMediaGroup(runtime, key, collected);
    detachMediaTask(
      runtime,
      runMediaTask(
        runtime,
        collected.members.sort((a, b) => a.message.message_id - b.message.message_id),
        collected.from,
        collected.intake,
      ).finally(() => runtime.mediaGroups.delete(key)),
    );
  }, 750);
}

async function startTelegramSource(
  deps: SourceStartDeps<TelegramSourceConfig>,
): Promise<SourceHandle> {
  if (!deps.getSession) throw new Error("Telegram source requires getSession");
  const bindings = readTelegramBindings(deps.dataDir, deps.projectId, deps.sourceId);
  const lastUpdateId = readTelegramLastUpdateId(deps.dataDir, deps.projectId, deps.sourceId);
  let writeQueue = Promise.resolve();
  const runtime: TelegramRuntime = {
    deps,
    bindings,
    ...(lastUpdateId !== undefined ? { lastUpdateId } : {}),
    pendingSpawns: new Map(),
    autoSpawnInFlight: new Set(),
    mediaAbort: new AbortController(),
    mediaGroups: new Map(),
    closedMediaGroups: new Map(),
    voiceRetriesInFlight: new Set(),
    workbench: new TelegramWorkbench(),
    persistBindings(): Promise<void> {
      const next = writeQueue.then(() => {
        const persisted = readTelegramBindings(deps.dataDir, deps.projectId, deps.sourceId);
        bindings.clear();
        for (const [key, binding] of persisted) {
          bindings.set(key, binding);
        }
        for (const [key, binding] of bindings) {
          const record = readSession(deps.dataDir, binding.sessionId);
          const dropping =
            record?.status === "completed" ||
            record?.status === "killed" ||
            telegramTopicIsDeleting(deps.dataDir, binding.chatId, binding.messageThreadId);
          if (!dropping) continue;
          bindings.delete(key);
          // Hide a retiring topic from routing without discarding its durable owner.
          if (readTelegramHandoffForSuccessor(deps.dataDir, binding.sessionId)) continue;
          const allocation = readTelegramAllocation(deps.dataDir, binding.sessionId);
          if (
            (allocation?.phase === "allocated" || allocation?.phase === "cleanup_pending") &&
            allocation.route.projectId === deps.projectId &&
            allocation.route.sourceId === deps.sourceId &&
            allocation.route.chatId === binding.chatId &&
            allocation.messageThreadId === binding.messageThreadId
          )
            continue;
          persisted.delete(key);
        }
        return writeTelegramBindings(
          deps.dataDir,
          deps.projectId,
          deps.sourceId,
          persisted.values(),
          {
            ...(runtime.lastUpdateId !== undefined ? { lastUpdateId: runtime.lastUpdateId } : {}),
          },
        );
      });
      writeQueue = next.catch((error: unknown) => {
        logPersistError(deps, error);
      });
      return next;
    },
    drainWrites(): Promise<void> {
      return writeQueue;
    },
  };

  const bot = new Bot(deps.config.token);
  try {
    const me = await bot.api.getMe();
    runtime.botIdentity = { id: me.id, ...(me.username ? { username: me.username } : {}) };
  } catch (error) {
    logSetupError(deps, error);
    logSpurEvent(deps.dataDir, {
      event: "source.telegram.auth_failed",
      level: "error",
      projectId: deps.projectId,
      sourceId: deps.sourceId,
      message: `Telegram getMe failed for ${deps.projectId}/${deps.sourceId}: ${redactedErrorText(deps, error)}`,
    });
  }
  bot.api
    .setMyCommands(TELEGRAM_COMMANDS)
    .then(() => bot.api.setChatMenuButton({ menu_button: { type: "commands" } }))
    .catch((error: unknown) => logSetupError(deps, error));
  bot.catch(async (error: unknown) => {
    deps.logger.warn?.(
      `[source:${deps.projectId}/${deps.sourceId}] telegram update failed: ${redactedErrorText(deps, error)}`,
    );
    if (isAborted(deps)) return;
    if (typeof error !== "object" || error === null || !("ctx" in error)) return;
    await noticeUndelivered(deps, error.ctx as TelegramTextContext | TelegramCallbackContext);
  });
  bot.on("message:text", async (ctx: Context) => {
    await handleTelegramText(ctx as TelegramTextContext, runtime);
  });
  bot.on(
    [
      "message:photo",
      "message:animation",
      "message:audio",
      "message:document",
      "message:video",
      "message:video_note",
      "message:voice",
      "message:sticker",
    ],
    async (ctx: Context) => {
      try {
        await handleTelegramMedia(ctx as TelegramTextContext, runtime);
      } catch (error) {
        deps.logger.warn?.(
          `[source:${deps.projectId}/${deps.sourceId}] telegram attachment failed: ${loggedErrorText(deps, error)}`,
        );
        if (!mediaIsAborted(runtime)) await noticeUndelivered(deps, ctx as TelegramTextContext);
      }
    },
  );
  bot.on("callback_query:data", async (ctx: Context) => {
    await handleTelegramCallback(ctx as TelegramCallbackContext, runtime);
  });

  let stopped = false;
  const handle: RunnerHandle = run(bot, {
    runner: {
      fetch: {
        allowed_updates: ["message", "callback_query"],
      },
      silent: true,
    },
    sink: {
      concurrency: 1,
    },
  });
  handle.task()?.catch((error: unknown) => {
    logRunnerError(deps, error);
  });

  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    runtime.mediaAbort.abort();
    for (const group of runtime.mediaGroups.values()) {
      clearTimeout(group.quietTimer);
      clearTimeout(group.deadlineTimer);
    }
    runtime.mediaGroups.clear();
    runtime.closedMediaGroups.clear();
    runtime.workbench.clear();
    const stopTask = handle.stop() as Promise<void> | undefined;
    try {
      await stopTask;
    } catch (error) {
      logRunnerError(deps, error);
    }
    try {
      await runtime.drainWrites();
    } catch (error) {
      logPersistError(deps, error);
    }
  };
  deps.signal.addEventListener(
    "abort",
    () => {
      void stop();
    },
    { once: true },
  );
  deps.logger.info?.(
    `[source:${deps.projectId}/${deps.sourceId}] telegram started: event="${TELEGRAM_MESSAGE_EVENT}"`,
  );

  return {
    stop,
    ...(runtime.botIdentity ? { telegramBotIdentity: runtime.botIdentity } : {}),
  };
}

export const telegramSourceModule = {
  type: "telegram",
  start: startTelegramSource,
} satisfies SourceModule<TelegramSourceConfig>;
