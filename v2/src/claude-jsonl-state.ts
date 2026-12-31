import { open, readFile, stat } from "node:fs/promises";
import { createHash, type Hash } from "node:crypto";
import { join } from "node:path";
import { SCAN_CHUNK_BYTES, scanJsonlLines } from "./jsonl-scan.js";
import { isSpurToolCommand } from "./snapshots.js";
import { menuOptionDescription } from "./session-request.js";
import type { SessionState, TranscriptEntry } from "./types.js";
import type { ProviderTokenUsageSample } from "./token-usage.js";
import { findLatestSessionFile, sessionFileForId } from "./agents/claude.js";
import {
  CLAUDE_BOOKKEEPING_RECORD_TYPES,
  CLAUDE_SESSION_META_RECORD_TYPES,
  detectClaudeRateLimit,
  parseRateLimitResetAtMs,
  type RateLimitDetection,
} from "./rate-limit-detect.js";

interface ClaudeMessageTokenUsage {
  inputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  outputTokens: number;
  cacheWrite5mInputTokens?: number;
  cacheWrite1hInputTokens?: number;
  reasoningOutputTokens?: number;
  cacheCreationSource: "flat" | "nested";
}

interface ClaudeTokenUsageEntry {
  messageId: string;
  usage: ClaudeMessageTokenUsage;
}

/** Minimal shape extracted from a JSONL record for state classification. */
export interface ParsedRecord {
  type: string;
  role?: string;
  stopReason?: string;
  hasToolUse?: boolean;
  /** True when a tool_use payload is explicitly asking the human a question. */
  requestsUserInput?: boolean;
  /** Set when that question is one single-select AskUserQuestion with 1-8 options. */
  pendingMenu?: ClaudePendingMenu;
  /** True when the record is Claude's synthetic "[Request interrupted by user…]" turn. */
  interrupted?: boolean;
  /** True when the record is a synthetic `error: "rate_limit"` API error. */
  rateLimited?: boolean;
  /** Normalized limit payload fingerprint; never includes the reader's fallback time. */
  limitFingerprint?: string;
  /**
   * Epoch ms the limit resets at, from structured fields or this record's
   * banner text. Text parsing requires this record's own timestamp; the
   * caller's clock never supplies the anchor.
   */
  rateLimitResetAtMs?: number;
  /** True when the record is a synthetic `error: "server_error"` API error. */
  serverError?: boolean;
  /** True for Claude's structured authentication_failed assistant error. */
  authenticationFailed?: boolean;
  /** Real model id reported by the assistant message. Never the `<synthetic>` placeholder. */
  model?: string;
  messageId?: string;
  sessionId?: string;
  tokenUsage?: ClaudeMessageTokenUsage;
  advisorTokenUsages?: ClaudeTokenUsageEntry[];
  /** Present on turn_duration snapshots, including zero when the count is omitted. */
  pendingBackgroundAgentCount?: number;
  ownedBackgroundAgentId?: string;
  timestampMs: number;
  ownTimestampMs?: number;
}

interface ClaudeBackgroundState {
  snapshot?: { count: number; timestampMs?: number };
  ownedAgentIds: Set<string>;
}

export interface ClaudeJsonlReaderState {
  filePath: string;
  lastOffset: number;
  lastMtimeMs: number;
  /** Hash of every consumed byte before lastOffset. */
  prefixHash?: string;
  tailRecords: ParsedRecord[];
  /** Occurrences of every semantic limit key, including records pruned from the tail. */
  rateLimitCounts?: Record<string, number>;
  usageByMessage?: Map<string, ClaudeMessageTokenUsage>;
  generationId?: string;
  fileIno?: number;
  background?: ClaudeBackgroundState;
}

/**
 * Incremental reader state for the conversation tail. `tailRecords` feeds state
 * classification; `tailEntries` feeds the dialog display. The two are capped
 * independently so a large transcript stays cheap to re-poll and to send.
 */
export interface ClaudeConversationReaderState {
  filePath: string;
  fileIno?: number;
  lastOffset: number;
  lastMtimeMs: number;
  prefixHash?: string;
  tailEntries: TranscriptEntry[];
  tailRecords: ParsedRecord[];
  totalEntries: number;
  background?: ClaudeBackgroundState;
}

const TAIL_RECORD_LIMIT = 50;

function claudeLimitKey(filePath: string, record: ParsedRecord): string {
  // An undated, byte-identical replacement at the same count is indistinguishable
  // from replay; keep that old episode fenced until evidence changes.
  return JSON.stringify([
    filePath,
    record.messageId ?? null,
    record.ownTimestampMs ?? null,
    record.limitFingerprint,
  ]);
}

function retainStateTail(records: ParsedRecord[]): ParsedRecord[] {
  const tailStart = Math.max(0, records.length - TAIL_RECORD_LIMIT);
  for (let index = records.length - 1; index >= 0; index--) {
    const record = records[index];
    if (!record || record.role !== "assistant") continue;
    // Keep unresolved login evidence even after reminders fill the tail.
    if (record.authenticationFailed && index < tailStart) {
      return [record, ...records.slice(-(TAIL_RECORD_LIMIT - 1))];
    }
    break;
  }
  return records.slice(tailStart);
}
// Claude stamps locally-generated placeholder assistant records (API errors,
// stop-sequence stubs) with this instead of a model id.
const SYNTHETIC_MODEL = "<synthetic>";
// Page size for GET /sessions/:id/conversation. The default (no `from`) page
// and the scroll-back page-fetch step both use this.
export const CONVERSATION_PAGE_ENTRIES = 100;
// Cap on the number of transcript entries retained in the incremental reader's
// tail. Must stay >= 2 * CONVERSATION_PAGE_ENTRIES so the retained window
// always covers at least one scroll-back page beyond the default page.
export const MAX_RETAINED_CONVERSATION_ENTRIES = 300;
// Activity window: inside → working. Past it: tool_use/plain-user → waiting; tool_result with no follow-up → needs_input (agent stalled).
export const ACTIVITY_WINDOW_MS = 60_000;

function foldClaudeBackground(
  previous: ClaudeBackgroundState | undefined,
  records: ParsedRecord[],
): ClaudeBackgroundState {
  const background: ClaudeBackgroundState = {
    ...previous,
    ownedAgentIds: new Set(previous?.ownedAgentIds),
  };
  for (const record of records) {
    if (record.ownedBackgroundAgentId) {
      background.ownedAgentIds.add(record.ownedBackgroundAgentId);
    }
    if (record.pendingBackgroundAgentCount !== undefined) {
      background.snapshot = {
        count: record.pendingBackgroundAgentCount,
        ...(record.ownTimestampMs !== undefined ? { timestampMs: record.ownTimestampMs } : {}),
      };
    }
  }
  return background;
}

async function resolveClaudeJsonlState(
  records: ParsedRecord[],
  nowMs: number,
  fileMtimeMs: number,
  filePath: string,
  background: ClaudeBackgroundState | undefined,
): Promise<SessionState> {
  const state = classifyClaudeJsonlState(records, nowMs, fileMtimeMs);
  const snapshot = background?.snapshot;
  if (
    state !== "waiting" ||
    !background ||
    !snapshot ||
    snapshot.count === 0 ||
    snapshot.timestampMs === undefined ||
    snapshot.timestampMs > nowMs
  ) {
    return state;
  }
  if (nowMs - snapshot.timestampMs <= ACTIVITY_WINDOW_MS) return "working";

  // Probe only children launched by this parent, even when its own file is unchanged.
  const childDir = join(filePath.replace(/\.jsonl$/, ""), "subagents");
  for (const agentId of background.ownedAgentIds) {
    try {
      const child = await stat(join(childDir, `agent-${agentId}.jsonl`));
      if (
        child.isFile() &&
        Number.isFinite(child.mtimeMs) &&
        child.mtimeMs <= nowMs &&
        nowMs - child.mtimeMs <= ACTIVITY_WINDOW_MS
      ) {
        return "working";
      }
    } catch {
      // A missing or unreadable child cannot establish activity.
    }
  }
  return state;
}

/** Scan backward for the model reported by the most recent assistant record. */
export function deriveClaudeLiveModel(records: ParsedRecord[]): string | undefined {
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i];
    if (record && record.role === "assistant" && record.model) {
      return record.model;
    }
  }
  return undefined;
}

// ── Pure classifier (no I/O) ──────────────────────────────────────────

// Claude transcript tail. A trailing synthetic assistant record flagged
// `error: "server_error"` means the session is wedged on a transient Claude
// API failure (5xx or connection failure). Walks backwards skipping
// CLAUDE_BOOKKEEPING_RECORD_TYPES and CLAUDE_SESSION_META_RECORD_TYPES — the
// same shape as detectClaudeRateLimit — because Claude always appends a
// `system`/`file-history-snapshot` record after the error, and may add
// `cost-state`/`last-prompt` session metadata, which would otherwise mask it.
export function hasTrailingClaudeServerError(records: readonly ParsedRecord[]): boolean {
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i];
    if (
      !record ||
      CLAUDE_BOOKKEEPING_RECORD_TYPES.has(record.type) ||
      CLAUDE_SESSION_META_RECORD_TYPES.has(record.type)
    ) {
      continue;
    }
    return record.serverError === true;
  }
  return false;
}

export function hasTrailingClaudeAuthenticationFailure(records: readonly ParsedRecord[]): boolean {
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i];
    // Prompts and bookkeeping cannot establish that login recovered.
    if (!record || record.role !== "assistant") continue;
    return record.authenticationFailed === true;
  }
  return false;
}

export function hasClaudeRecoveryAfter(records: readonly ParsedRecord[], errorAt: string): boolean {
  for (let index = records.length - 1; index >= 0; index--) {
    const record = records[index];
    if (!record || CLAUDE_BOOKKEEPING_RECORD_TYPES.has(record.type)) continue;
    return (
      record.role === "assistant" &&
      (record.model !== undefined || record.hasToolUse === true) &&
      !record.serverError &&
      !record.rateLimited &&
      !record.interrupted &&
      record.ownTimestampMs !== undefined &&
      record.ownTimestampMs > Date.parse(errorAt)
    );
  }
  return false;
}

export function classifyClaudeJsonlState(
  records: ParsedRecord[],
  nowMs: number,
  /**
   * Optional JSONL mtime. Anchors "last activity" to whichever is newer: the
   * record timestamp or the file's mtime. Deterministic: always taken from a
   * concrete `stat()` call, never inferred.
   */
  fileMtimeMs?: number,
): SessionState {
  if (hasTrailingClaudeAuthenticationFailure(records)) {
    return "needs_input";
  }
  if (hasTrailingClaudeServerError(records)) {
    return "error";
  }

  // Walk backwards, skip progress noise to find the last meaningful record.
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i];
    if (!record) continue;

    if (record.type === "progress") {
      return "working";
    }

    if (record.type === "assistant") {
      if (
        record.stopReason === "end_turn" ||
        record.stopReason === "stop_sequence" ||
        record.stopReason === "refusal" ||
        record.stopReason === "max_tokens"
      ) {
        return "waiting";
      }
      if (record.hasToolUse) {
        if (record.requestsUserInput) {
          return "needs_input";
        }
        const lastActivityMs = Math.max(record.timestampMs, fileMtimeMs ?? 0);
        return nowMs - lastActivityMs <= ACTIVITY_WINDOW_MS ? "working" : "waiting";
      }
      return "working";
    }

    if (CLAUDE_BOOKKEEPING_RECORD_TYPES.has(record.type)) {
      return "waiting";
    }

    if (record.type === "user") {
      const lastActivityMs = Math.max(record.timestampMs, fileMtimeMs ?? 0);
      if (nowMs - lastActivityMs <= ACTIVITY_WINDOW_MS) return "working";
      // An interrupt ends the turn at an idle prompt: nothing is in flight and
      // no tool call is stalled. Most interrupt records are a text block, which
      // already lands on "waiting" below; this covers the tool_result-shaped
      // one, which would otherwise read as "needs_input" (agent stalled) once
      // the activity window passes and raise a false attention alert.
      if (record.interrupted) {
        return "waiting";
      }
      return record.role === "tool_result" ? "needs_input" : "waiting";
    }
  }

  // No meaningful records → assume working (just started)
  return "working";
}

// ── JSONL helpers ─────────────────────────────────────────────────────

function tryParseJson(line: string): Record<string, unknown> | null {
  try {
    return JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Unwrap the nested "message" envelope that Claude JSONL uses. */
function unwrapMessage(parsed: Record<string, unknown>): Record<string, unknown> {
  return typeof parsed["message"] === "object" && parsed["message"] !== null
    ? (parsed["message"] as Record<string, unknown>)
    : parsed;
}

function extractRole(parsed: Record<string, unknown>, message: Record<string, unknown>): string {
  return typeof message["role"] === "string"
    ? message["role"]
    : typeof parsed["role"] === "string"
      ? parsed["role"]
      : "";
}

function contentBlocks(message: Record<string, unknown>): unknown[] {
  return Array.isArray(message["content"]) ? (message["content"] as unknown[]) : [];
}

// Presence-aware: returns undefined rather than falling back, so callers that
// must not anchor to the reader's own clock (e.g. the rate-limit reset parse,
// which would otherwise anchor to a post-restart Date.now() up to ~24h off)
// can tell "no own timestamp" apart from "timestamp is exactly 0".
function extractRecordTimestampMs(
  parsed: Record<string, unknown>,
  message: Record<string, unknown>,
): number | undefined {
  const rawTimestamp = parsed["timestamp"] ?? message["timestamp"];
  if (typeof rawTimestamp === "number" && Number.isFinite(rawTimestamp)) {
    return rawTimestamp;
  }
  if (typeof rawTimestamp === "string") {
    const timestampMs = Date.parse(rawTimestamp);
    if (Number.isFinite(timestampMs)) {
      return timestampMs;
    }
  }
  return undefined;
}

function extractTimestampMs(
  parsed: Record<string, unknown>,
  message: Record<string, unknown>,
  fallbackTimestampMs: number,
): number {
  return extractRecordTimestampMs(parsed, message) ?? fallbackTimestampMs;
}

function structuredRateLimitResetAtMs(limits: unknown): number | undefined {
  if (typeof limits !== "object" || limits === null || Array.isArray(limits)) return undefined;
  const resetSeconds = (limits as Record<string, unknown>)["resetsAt"];
  if (typeof resetSeconds !== "number" || !Number.isFinite(resetSeconds) || resetSeconds <= 0) {
    return undefined;
  }
  const resetAtMs = resetSeconds * 1000;
  return Number.isFinite(new Date(resetAtMs).getTime()) ? resetAtMs : undefined;
}

function hasBlockType(blocks: unknown[], type: string): boolean {
  return blocks.some(
    (b) => typeof b === "object" && b !== null && (b as Record<string, unknown>)["type"] === type,
  );
}

// The synthetic user turn Claude Code writes when the human interrupts. The
// whole content is the marker and nothing else, so this matches exactly rather
// than by prefix: a Bash tool_result whose stdout merely starts with the
// marker is a genuine stalled tool call, and flagging it would suppress the
// needs_input alert it should raise — the inverse of the case this fixes.
const CLAUDE_INTERRUPT_TEXTS: ReadonlySet<string> = new Set([
  "[request interrupted by user]",
  "[request interrupted by user for tool use]",
]);

function blockInterruptText(block: unknown): string | undefined {
  if (typeof block !== "object" || block === null) {
    return undefined;
  }
  const record = block as Record<string, unknown>;
  const value = record["type"] === "tool_result" ? record["content"] : record["text"];
  return typeof value === "string" ? value : undefined;
}

function isInterruptText(text: string | undefined): boolean {
  return CLAUDE_INTERRUPT_TEXTS.has((text ?? "").trim().toLowerCase());
}

function hasInterruptMarker(message: Record<string, unknown>, blocks: unknown[]): boolean {
  const raw = message["content"];
  if (typeof raw === "string") {
    return isInterruptText(raw);
  }
  return blocks.some((block) => isInterruptText(blockInterruptText(block)));
}

function extractClaudeTokenUsage(usage: Record<string, unknown>): ClaudeMessageTokenUsage | null {
  const isToken = (value: unknown): value is number =>
    Number.isSafeInteger(value) && (value as number) >= 0;
  const topLevelKeys = [
    "input_tokens",
    "cache_creation_input_tokens",
    "cache_read_input_tokens",
    "output_tokens",
  ] as const;
  if (topLevelKeys.some((key) => usage[key] !== undefined && !isToken(usage[key]))) return null;
  const token = (key: string): number => {
    const value = usage[key];
    return isToken(value) ? value : 0;
  };
  const optionalToken = (
    record: Record<string, unknown> | undefined,
    key: string,
  ): number | undefined => {
    const value = record?.[key];
    return isToken(value) ? value : undefined;
  };
  const cacheCreation =
    typeof usage["cache_creation"] === "object" && usage["cache_creation"] !== null
      ? (usage["cache_creation"] as Record<string, unknown>)
      : undefined;
  const outputDetails =
    typeof usage["output_tokens_details"] === "object" && usage["output_tokens_details"] !== null
      ? (usage["output_tokens_details"] as Record<string, unknown>)
      : undefined;
  if (
    cacheCreation &&
    ["ephemeral_5m_input_tokens", "ephemeral_1h_input_tokens"].some(
      (key) => cacheCreation[key] !== undefined && !isToken(cacheCreation[key]),
    )
  )
    return null;
  if (
    outputDetails?.["thinking_tokens"] !== undefined &&
    !isToken(outputDetails["thinking_tokens"])
  )
    return null;
  const cacheWrite5mInputTokens = cacheCreation
    ? (optionalToken(cacheCreation, "ephemeral_5m_input_tokens") ?? 0)
    : undefined;
  const cacheWrite1hInputTokens = cacheCreation
    ? (optionalToken(cacheCreation, "ephemeral_1h_input_tokens") ?? 0)
    : undefined;
  const reasoningOutputTokens = optionalToken(outputDetails, "thinking_tokens");
  const cacheCreationInputTokens = cacheCreation
    ? (cacheWrite5mInputTokens ?? 0) + (cacheWrite1hInputTokens ?? 0)
    : token("cache_creation_input_tokens");
  const result: ClaudeMessageTokenUsage = {
    inputTokens: token("input_tokens"),
    cacheCreationInputTokens,
    cacheReadInputTokens: token("cache_read_input_tokens"),
    outputTokens: token("output_tokens"),
    cacheCreationSource: cacheCreation ? "nested" : "flat",
    ...(cacheWrite5mInputTokens !== undefined ? { cacheWrite5mInputTokens } : {}),
    ...(cacheWrite1hInputTokens !== undefined ? { cacheWrite1hInputTokens } : {}),
    ...(reasoningOutputTokens !== undefined ? { reasoningOutputTokens } : {}),
  };
  return result.inputTokens +
    result.cacheCreationInputTokens +
    result.cacheReadInputTokens +
    result.outputTokens >
    0
    ? result
    : null;
}

/** One single-select AskUserQuestion the agent waits on, answerable by option index. */
export interface ClaudePendingMenu {
  /** The AskUserQuestion tool_use id. */
  id: string;
  question: string;
  options: { text: string; index: number; description?: string }[];
}

const MAX_MENU_OPTIONS = 8;

function pendingMenuOf(tool: Record<string, unknown>): ClaudePendingMenu | undefined {
  const questions = extractAskUserQuestions(tool["input"]);
  const [only] = questions;
  const id = tool["id"];
  if (typeof id !== "string" || !id || questions.length !== 1 || !only) return undefined;
  if (only.multiSelect === true || !only.options) return undefined;
  if (only.options.length === 0 || only.options.length > MAX_MENU_OPTIONS) return undefined;
  if (only.options.some((option) => !option.label.trim())) return undefined;
  const question = only.prompt.trim() || only.header.trim();
  if (!question) return undefined;
  return {
    id,
    question,
    options: only.options.map((option) => ({
      text: option.label.trim(),
      index: option.index,
      ...(option.description ? { description: option.description } : {}),
    })),
  };
}

/** The single-select menu the trailing assistant record waits on, if any. */
export function pendingClaudeMenu(records: ParsedRecord[]): ClaudePendingMenu | undefined {
  const last = records.at(-1);
  return last?.type === "assistant" && last.requestsUserInput ? last.pendingMenu : undefined;
}

/** Detect tool_use blocks and whether any explicitly asks the human a question. */
function extractToolUseHints(blocks: unknown[]): {
  hasToolUse: boolean;
  requestsUserInput: boolean;
  pendingMenu?: ClaudePendingMenu;
} {
  let hasToolUse = false;
  let requestsUserInput = false;
  let pendingMenu: ClaudePendingMenu | undefined;
  for (const block of blocks) {
    if (
      typeof block !== "object" ||
      block === null ||
      (block as Record<string, unknown>)["type"] !== "tool_use"
    ) {
      continue;
    }
    hasToolUse = true;
    const tool = block as Record<string, unknown>;
    const input = tool["input"];
    if (tool["name"] !== "AskUserQuestion") continue;
    if (typeof input !== "object" || input === null) continue;
    const inp = input as Record<string, unknown>;
    if (Array.isArray(inp["questions"]) && inp["questions"].length > 0) {
      requestsUserInput = true;
      pendingMenu = pendingMenuOf(tool);
    }
  }
  return { hasToolUse, requestsUserInput, ...(pendingMenu ? { pendingMenu } : {}) };
}

export function extractTextContent(message: Record<string, unknown>): string {
  const raw = message["content"];
  if (typeof raw === "string") return raw.trim();
  const parts: string[] = [];
  for (const block of contentBlocks(message)) {
    if (
      typeof block === "object" &&
      block !== null &&
      (block as Record<string, unknown>)["type"] === "text" &&
      typeof (block as Record<string, unknown>)["text"] === "string"
    ) {
      parts.push((block as Record<string, unknown>)["text"] as string);
    }
  }
  return parts.join("\n").trim();
}

// ── JSONL parser ──────────────────────────────────────────────────────

export function parseJsonlRecord(line: string, timestampMs: number): ParsedRecord | null {
  const parsed = tryParseJson(line);
  if (!parsed) return null;

  const type = typeof parsed["type"] === "string" ? parsed["type"] : "";
  const message = unwrapMessage(parsed);
  const ownTimestampMs = extractRecordTimestampMs(parsed, message);
  const recordTimestampMs = ownTimestampMs ?? timestampMs;
  const timestamps = {
    timestampMs: recordTimestampMs,
    ...(ownTimestampMs !== undefined ? { ownTimestampMs } : {}),
  };

  if (type === "progress") {
    return { type: "progress", ...timestamps };
  }

  if (CLAUDE_BOOKKEEPING_RECORD_TYPES.has(type)) {
    const count = parsed["pendingBackgroundAgentCount"];
    return {
      type,
      ...timestamps,
      ...(type === "system" && parsed["subtype"] === "turn_duration"
        ? {
            pendingBackgroundAgentCount:
              typeof count === "number" && Number.isSafeInteger(count) && count >= 0 ? count : 0,
          }
        : {}),
    };
  }

  const role = extractRole(parsed, message);

  if (role === "assistant") {
    const stopReason =
      typeof message["stop_reason"] === "string" ? message["stop_reason"] : undefined;
    const blocks = contentBlocks(message);
    const toolUseHints = extractToolUseHints(blocks);
    const isRateLimit = parsed["error"] === "rate_limit";
    const apiErrorParams = parsed["apiErrorParams"];
    const rateLimitInfo =
      typeof apiErrorParams === "object" &&
      apiErrorParams !== null &&
      !Array.isArray(apiErrorParams)
        ? (apiErrorParams as Record<string, unknown>)["rate_limit_info"]
        : undefined;
    // Text fallback needs this record's own timestamp; a post-restart reader's
    // Date.now() would anchor a time-only banner to the wrong day.
    const rateLimitResetAtMs = isRateLimit
      ? (structuredRateLimitResetAtMs(parsed["quotaLimits"]) ??
        structuredRateLimitResetAtMs(rateLimitInfo) ??
        (ownTimestampMs !== undefined
          ? parseRateLimitResetAtMs(extractTextContent(message), ownTimestampMs)
          : undefined))
      : undefined;
    const limitFingerprint = isRateLimit
      ? createHash("sha256")
          .update(
            JSON.stringify([
              "rate_limit",
              extractTextContent(message).trim().toLowerCase().replace(/\s+/g, " "),
              ...(rateLimitResetAtMs !== undefined ? [rateLimitResetAtMs] : []),
            ]),
          )
          .digest("hex")
      : undefined;
    const usage =
      typeof message["usage"] === "object" && message["usage"] !== null
        ? (message["usage"] as Record<string, unknown>)
        : undefined;
    const messageId = typeof message["id"] === "string" ? message["id"] : undefined;
    const sessionId = typeof parsed["sessionId"] === "string" ? parsed["sessionId"] : undefined;
    const tokenUsage = usage ? extractClaudeTokenUsage(usage) : null;
    const advisorTokenUsages =
      messageId && Array.isArray(usage?.["iterations"])
        ? usage["iterations"]
            .filter(
              (iteration): iteration is Record<string, unknown> =>
                typeof iteration === "object" &&
                iteration !== null &&
                (iteration as Record<string, unknown>)["type"] === "advisor_message" &&
                typeof (iteration as Record<string, unknown>)["model"] === "string" &&
                Boolean((iteration as Record<string, unknown>)["model"]),
            )
            .flatMap((record, index): ClaudeTokenUsageEntry[] => {
              const advisorUsage = extractClaudeTokenUsage(record);
              return advisorUsage
                ? [{ messageId: `${messageId}:advisor:${index}`, usage: advisorUsage }]
                : [];
            })
        : [];
    return {
      type: "assistant",
      role: "assistant",
      ...(stopReason ? { stopReason } : {}),
      hasToolUse: toolUseHints.hasToolUse,
      ...(toolUseHints.requestsUserInput ? { requestsUserInput: true } : {}),
      ...(toolUseHints.pendingMenu ? { pendingMenu: toolUseHints.pendingMenu } : {}),
      ...(isRateLimit ? { rateLimited: true } : {}),
      ...(limitFingerprint ? { limitFingerprint } : {}),
      ...(rateLimitResetAtMs !== undefined ? { rateLimitResetAtMs } : {}),
      ...(parsed["error"] === "server_error" ? { serverError: true } : {}),
      ...(parsed["error"] === "authentication_failed" ? { authenticationFailed: true } : {}),
      ...(typeof message["model"] === "string" && message["model"] !== SYNTHETIC_MODEL
        ? { model: message["model"] }
        : {}),
      ...(messageId ? { messageId } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(messageId && tokenUsage ? { tokenUsage } : {}),
      ...(advisorTokenUsages.length > 0 ? { advisorTokenUsages } : {}),
      ...timestamps,
    };
  }

  if (role === "user") {
    const blocks = contentBlocks(message);
    const result = parsed["toolUseResult"];
    const launch =
      type === "user" && typeof result === "object" && result !== null && !Array.isArray(result)
        ? (result as Record<string, unknown>)
        : undefined;
    const agentId = launch?.["agentId"];
    return {
      type: "user",
      role: hasBlockType(blocks, "tool_result") ? "tool_result" : "user",
      ...(hasInterruptMarker(message, blocks) ? { interrupted: true } : {}),
      ...(launch?.["isAsync"] === true &&
      launch["status"] === "async_launched" &&
      typeof agentId === "string" &&
      /^[A-Za-z0-9_-]+$/.test(agentId)
        ? { ownedBackgroundAgentId: agentId }
        : {}),
      ...timestamps,
    };
  }

  if (type) {
    return { type, ...timestamps };
  }

  return null;
}

// ── Incremental file reader ───────────────────────────────────────────

/**
 * Read new bytes `[offset, size)` and return the span that ends on a record
 * boundary, plus the exact byte count to advance the reader offset by so every
 * record is consumed exactly once.
 *
 * A trailing line with no newline is included only when it already parses as
 * valid JSON — i.e. a complete final record left unterminated because the
 * session was killed/crashed after the record flushed but before its newline
 * (a mid-write fragment of a JSON object never parses, so it is held back and
 * re-read intact once the completing bytes arrive). This keeps both readers
 * from either dropping a completed final record or consuming a partial one.
 */
async function readNewJsonlBytes(
  filePath: string,
  size: number,
  offset: number,
): Promise<{ consumedText: string; consumedBytes: number } | null> {
  let fd: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fd = await open(filePath, "r");
    const buffer = Buffer.alloc(size - offset);
    if (buffer.length > 0) {
      await fd.read(buffer, 0, buffer.length, offset);
    }
    const lastNewline = buffer.lastIndexOf(0x0a);
    const terminatedEnd = lastNewline + 1; // 0 when the chunk holds no newline
    const trailing = buffer.toString("utf8", terminatedEnd).trim();
    const trailingComplete = trailing.length > 0 && tryParseJson(trailing) !== null;
    const consumedBytes = trailingComplete ? buffer.length : terminatedEnd;
    return { consumedText: buffer.toString("utf8", 0, consumedBytes), consumedBytes };
  } catch {
    return null;
  } finally {
    await fd?.close();
  }
}

async function scanJsonlRecords(
  filePath: string,
  size: number,
  offset: number,
  timestampMs: number,
  onConsumed: (bytes: Buffer) => void,
): Promise<{ records: ParsedRecord[]; consumedBytes: number } | null> {
  const records: ParsedRecord[] = [];
  const scan = await scanJsonlLines(
    filePath,
    offset,
    (line) => {
      const record = parseJsonlRecord(line, timestampMs);
      if (record) records.push(record);
      return record !== null;
    },
    size,
    onConsumed,
  );
  return scan ? { records, consumedBytes: scan.consumedBytes } : null;
}

async function readClaudePrefixHash(filePath: string, endOffset: number): Promise<Hash | null> {
  let fd: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fd = await open(filePath, "r");
    const hash = createHash("sha256");
    let position = 0;
    while (position < endOffset) {
      const buffer = Buffer.alloc(Math.min(SCAN_CHUNK_BYTES, endOffset - position));
      const { bytesRead } = await fd.read(buffer, 0, buffer.length, position);
      if (bytesRead === 0) return null;
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
    return hash;
  } catch {
    return null;
  } finally {
    await fd?.close();
  }
}

export async function readClaudeJsonlState(
  worktreePath: string,
  reader?: ClaudeJsonlReaderState,
  agentSessionId?: string,
): Promise<{
  state: SessionState;
  reader: ClaudeJsonlReaderState;
  rateLimit: RateLimitDetection | null;
  serverError: boolean;
  liveModel?: string;
  tokenUsage?: ProviderTokenUsageSample;
} | null> {
  // With a pinned id, resolve the transcript by id and never fall back to the
  // newest-mtime scan (which could cross-bind to a sibling session sharing the
  // worktree). Legacy sessions with no pinned id keep the mtime scan.
  const filePath = agentSessionId
    ? await sessionFileForId(worktreePath, agentSessionId)
    : (reader?.filePath ?? (await findLatestSessionFile(worktreePath)));
  if (!filePath) {
    return null;
  }

  let fileStat: { size: number; mtimeMs: number; ino: number };
  try {
    fileStat = await stat(filePath);
  } catch {
    return null;
  }

  const candidateReuse =
    reader !== undefined &&
    reader.filePath === filePath &&
    reader.fileIno === fileStat.ino &&
    fileStat.size >= reader.lastOffset &&
    fileStat.mtimeMs >= reader.lastMtimeMs;
  const verifiedPrefix =
    candidateReuse && fileStat.size > reader.lastOffset
      ? await readClaudePrefixHash(filePath, reader.lastOffset)
      : null;
  const reuse =
    candidateReuse &&
    (fileStat.size === reader.lastOffset
      ? fileStat.mtimeMs === reader.lastMtimeMs
      : verifiedPrefix !== null && verifiedPrefix.copy().digest("hex") === reader.prefixHash);
  const currentReader: ClaudeJsonlReaderState = reuse
    ? reader
    : {
        filePath,
        lastOffset: 0,
        lastMtimeMs: 0,
        tailRecords: [],
        rateLimitCounts: {},
        usageByMessage: new Map(),
        fileIno: fileStat.ino,
      };
  const usageByMessage = currentReader.usageByMessage ?? new Map();
  const rateLimitCounts = { ...currentReader.rateLimitCounts };
  const detectLimit = (records: readonly ParsedRecord[]): RateLimitDetection | null => {
    const detection = detectClaudeRateLimit(records);
    if (!detection?.limited) return detection;
    const active = [...records]
      .reverse()
      .find(
        (record) =>
          !CLAUDE_BOOKKEEPING_RECORD_TYPES.has(record.type) &&
          !CLAUDE_SESSION_META_RECORD_TYPES.has(record.type),
      );
    if (!active?.limitFingerprint) throw new Error("Claude rate-limit record missing fingerprint");
    const key = claudeLimitKey(filePath, active);
    return { ...detection, source: { filePath, key, ordinal: rateLimitCounts[key] ?? 0 } };
  };

  const usageSample = (): ProviderTokenUsageSample | undefined => {
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadInputTokens = 0;
    let cacheWriteInputTokens = 0;
    let reasoningOutputTokens = 0;
    let cacheWrite5mInputTokens = 0;
    let cacheWrite1hInputTokens = 0;
    let reasoningComplete = true;
    let cache5mComplete = true;
    let cache1hComplete = true;
    for (const usage of usageByMessage.values()) {
      inputTokens +=
        usage.inputTokens + usage.cacheCreationInputTokens + usage.cacheReadInputTokens;
      outputTokens += usage.outputTokens;
      cacheReadInputTokens += usage.cacheReadInputTokens;
      cacheWriteInputTokens += usage.cacheCreationInputTokens;
      reasoningComplete &&= usage.reasoningOutputTokens !== undefined;
      cache5mComplete &&= usage.cacheWrite5mInputTokens !== undefined;
      cache1hComplete &&= usage.cacheWrite1hInputTokens !== undefined;
      reasoningOutputTokens += usage.reasoningOutputTokens ?? 0;
      cacheWrite5mInputTokens += usage.cacheWrite5mInputTokens ?? 0;
      cacheWrite1hInputTokens += usage.cacheWrite1hInputTokens ?? 0;
    }
    return inputTokens + outputTokens > 0 && currentReader.generationId
      ? {
          provider: "claude",
          generationId: currentReader.generationId,
          inputTokens,
          outputTokens,
          totalTokens: inputTokens + outputTokens,
          cacheReadInputTokens,
          cacheWriteInputTokens,
          ...(reasoningComplete ? { reasoningOutputTokens } : {}),
          ...(cache5mComplete ? { cacheWrite5mInputTokens } : {}),
          ...(cache1hComplete ? { cacheWrite1hInputTokens } : {}),
        }
      : undefined;
  };

  // Nothing appended (same mtime and size) and we already have records → skip
  // re-read. Comparing size as well as mtime guards against coarse-granularity
  // filesystem timestamps where a second write lands within the same mtime tick.
  if (
    fileStat.mtimeMs === currentReader.lastMtimeMs &&
    fileStat.size === currentReader.lastOffset &&
    currentReader.tailRecords.length > 0
  ) {
    const cachedLiveModel = deriveClaudeLiveModel(currentReader.tailRecords);
    const tokenUsage = usageSample();
    return {
      state: await resolveClaudeJsonlState(
        currentReader.tailRecords,
        Date.now(),
        fileStat.mtimeMs,
        filePath,
        currentReader.background,
      ),
      reader: currentReader,
      rateLimit: detectLimit(currentReader.tailRecords),
      serverError: hasTrailingClaudeServerError(currentReader.tailRecords),
      ...(cachedLiveModel ? { liveModel: cachedLiveModel } : {}),
      ...(tokenUsage ? { tokenUsage } : {}),
    };
  }

  // Scan the full delta; a cold reader starts at offset zero.
  const unreadFrom = Math.min(currentReader.lastOffset, fileStat.size);
  const readOffset = unreadFrom;
  const nowMs = Date.now();

  const prefixHasher = reuse && verifiedPrefix ? verifiedPrefix : createHash("sha256");
  const chunk = await scanJsonlRecords(filePath, fileStat.size, readOffset, nowMs, (bytes) =>
    prefixHasher.update(bytes),
  );
  if (!chunk) {
    // If we can't read, return null to fall back to other classification
    return null;
  }

  const newRecords: ParsedRecord[] = [];
  for (const record of chunk.records) {
    newRecords.push(record);
    if (record.limitFingerprint) {
      const key = claudeLimitKey(filePath, record);
      rateLimitCounts[key] = (rateLimitCounts[key] ?? 0) + 1;
    }
    if (record.messageId && record.sessionId && (record.tokenUsage || record.advisorTokenUsages)) {
      const generationId = `claude:${record.sessionId}:${record.messageId}`;
      if (!currentReader.generationId) currentReader.generationId = generationId;
      if (currentReader.generationId.startsWith(`claude:${record.sessionId}:`)) {
        const entries: ClaudeTokenUsageEntry[] = [
          ...(record.tokenUsage ? [{ messageId: record.messageId, usage: record.tokenUsage }] : []),
          ...(record.advisorTokenUsages ?? []),
        ];
        for (const entry of entries) {
          const prior = usageByMessage.get(entry.messageId);
          usageByMessage.set(entry.messageId, {
            ...prior,
            inputTokens: Math.max(prior?.inputTokens ?? 0, entry.usage.inputTokens),
            cacheCreationInputTokens:
              entry.usage.cacheCreationSource === "nested"
                ? prior?.cacheCreationSource === "nested"
                  ? Math.max(prior.cacheCreationInputTokens, entry.usage.cacheCreationInputTokens)
                  : entry.usage.cacheCreationInputTokens
                : prior?.cacheCreationSource === "nested"
                  ? prior.cacheCreationInputTokens
                  : Math.max(
                      prior?.cacheCreationInputTokens ?? 0,
                      entry.usage.cacheCreationInputTokens,
                    ),
            cacheCreationSource:
              prior?.cacheCreationSource === "nested" ||
              entry.usage.cacheCreationSource === "nested"
                ? "nested"
                : "flat",
            cacheReadInputTokens: Math.max(
              prior?.cacheReadInputTokens ?? 0,
              entry.usage.cacheReadInputTokens,
            ),
            outputTokens: Math.max(prior?.outputTokens ?? 0, entry.usage.outputTokens),
            ...(entry.usage.reasoningOutputTokens !== undefined
              ? {
                  reasoningOutputTokens: Math.max(
                    prior?.reasoningOutputTokens ?? 0,
                    entry.usage.reasoningOutputTokens,
                  ),
                }
              : {}),
            ...(entry.usage.cacheWrite5mInputTokens !== undefined
              ? {
                  cacheWrite5mInputTokens: Math.max(
                    prior?.cacheWrite5mInputTokens ?? 0,
                    entry.usage.cacheWrite5mInputTokens,
                  ),
                }
              : {}),
            ...(entry.usage.cacheWrite1hInputTokens !== undefined
              ? {
                  cacheWrite1hInputTokens: Math.max(
                    prior?.cacheWrite1hInputTokens ?? 0,
                    entry.usage.cacheWrite1hInputTokens,
                  ),
                }
              : {}),
          });
        }
      }
    }
  }

  const combined = retainStateTail([...currentReader.tailRecords, ...newRecords]);
  const nextReader: ClaudeJsonlReaderState = {
    filePath,
    lastOffset: readOffset + chunk.consumedBytes,
    lastMtimeMs: fileStat.mtimeMs,
    prefixHash: prefixHasher.digest("hex"),
    tailRecords: combined,
    background: foldClaudeBackground(currentReader.background, newRecords),
    rateLimitCounts,
    usageByMessage,
    ...(currentReader.generationId ? { generationId: currentReader.generationId } : {}),
    fileIno: fileStat.ino,
  };

  if (combined.length === 0) {
    return null;
  }

  const liveModel = deriveClaudeLiveModel(combined);
  const tokenUsage = usageSample();
  return {
    state: await resolveClaudeJsonlState(
      combined,
      nowMs,
      fileStat.mtimeMs,
      filePath,
      nextReader.background,
    ),
    reader: nextReader,
    rateLimit: detectLimit(combined),
    serverError: hasTrailingClaudeServerError(combined),
    ...(liveModel ? { liveModel } : {}),
    ...(tokenUsage ? { tokenUsage } : {}),
  };
}

// ── Transcript entries (unified message/tool/question timeline) ──────

interface ClaudeQuestionOption {
  label: string;
  index: number;
  description?: string;
}

interface ClaudeQuestion {
  header: string;
  prompt: string;
  options?: ClaudeQuestionOption[];
  multiSelect?: boolean;
}

function extractAskUserQuestions(input: unknown): ClaudeQuestion[] {
  if (typeof input !== "object" || input === null) return [];
  const questionsValue = (input as Record<string, unknown>)["questions"];
  if (!Array.isArray(questionsValue)) return [];

  const questions: ClaudeQuestion[] = [];
  for (const raw of questionsValue) {
    if (typeof raw !== "object" || raw === null) continue;
    const q = raw as Record<string, unknown>;
    const header = typeof q["header"] === "string" ? q["header"] : "";
    const prompt = typeof q["question"] === "string" ? q["question"] : "";
    const optionsValue = q["options"];
    const options = Array.isArray(optionsValue)
      ? optionsValue.map((option, index) => {
          const record =
            typeof option === "object" && option !== null
              ? (option as Record<string, unknown>)
              : {};
          const description = menuOptionDescription(record["description"]);
          return {
            label: typeof record["label"] === "string" ? record["label"] : "",
            index,
            ...(description ? { description } : {}),
          };
        })
      : undefined;
    const multiSelect = typeof q["multiSelect"] === "boolean" ? q["multiSelect"] : undefined;
    questions.push({
      header,
      prompt,
      ...(options ? { options } : {}),
      ...(multiSelect !== undefined ? { multiSelect } : {}),
    });
  }
  return questions;
}

// ── Conversation parser (pure, no I/O) ───────────────────────────────

function isSpurBashCall(name: string, input: unknown): boolean {
  if (name !== "Bash" || input === null || typeof input !== "object") return false;
  const command = (input as Record<string, unknown>)["command"];
  return typeof command === "string" && isSpurToolCommand(command);
}

/**
 * Parse a batch of JSONL lines into classification records and full-fidelity
 * transcript entries (messages, tool_use calls, AskUserQuestion prompts).
 * Message text is never truncated. Shared by the incremental tail reader and
 * the full-file reader so extraction stays single-path.
 */
export function parseConversationBatch(
  lines: string[],
  nowMs: number,
): { records: ParsedRecord[]; entries: TranscriptEntry[] } {
  const records: ParsedRecord[] = [];
  const entries: TranscriptEntry[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    const record = parseJsonlRecord(trimmed, nowMs);
    if (record) records.push(record);

    const parsed = tryParseJson(trimmed);
    if (!parsed) continue;

    const message = unwrapMessage(parsed);
    const role = extractRole(parsed, message);
    if (role !== "user" && role !== "assistant") continue;
    // A typed record other than the turn itself (Claude Code's api-request-blob echoes
    // the prompt with its <system-reminder> context blocks) is no conversation turn.
    const type = parsed["type"];
    if (typeof type === "string" && type !== role) continue;

    const timestampMs = extractTimestampMs(parsed, message, nowMs);

    const messageText = extractTextContent(message);
    if (messageText) {
      entries.push({ kind: "message", role, text: messageText, timestampMs });
    }

    if (role !== "assistant") continue;

    for (const block of contentBlocks(message)) {
      if (typeof block !== "object" || block === null) continue;
      const tool = block as Record<string, unknown>;
      if (tool["type"] !== "tool_use") continue;

      const name = typeof tool["name"] === "string" ? tool["name"] : "";
      const callId = typeof tool["id"] === "string" ? tool["id"] : undefined;

      if (name === "AskUserQuestion") {
        for (const question of extractAskUserQuestions(tool["input"])) {
          entries.push({ kind: "question", ...question, timestampMs });
        }
        continue;
      }

      entries.push({
        kind: "tool",
        name,
        ...(callId ? { callId } : {}),
        timestampMs,
        ...(isSpurBashCall(name, tool["input"]) ? { spurCall: true as const } : {}),
      });
    }
  }

  return { records, entries };
}

/** Full transcript in file-line order: messages, tool_use calls, and AskUserQuestion prompts. */
export async function readClaudeTranscriptEntries(
  worktreePath: string,
  agentSessionId?: string,
): Promise<TranscriptEntry[] | null> {
  const filePath = agentSessionId
    ? await sessionFileForId(worktreePath, agentSessionId)
    : await findLatestSessionFile(worktreePath);
  if (!filePath) return null;

  let fileText: string;
  try {
    fileText = await readFile(filePath, "utf8");
  } catch {
    return null;
  }

  const { entries } = parseConversationBatch(fileText.split("\n"), Date.now());
  return entries;
}

// ── Incremental conversation tail reader ──────────────────────────────

export async function readClaudeConversationTail(
  worktreePath: string,
  reader?: ClaudeConversationReaderState,
  agentSessionId?: string,
): Promise<{
  entries: TranscriptEntry[];
  state: SessionState;
  totalEntries: number;
  startIndex: number;
  hasMore: boolean;
  reader: ClaudeConversationReaderState;
} | null> {
  // Re-resolve each poll: a pinned id binds to its own transcript, else fall
  // back to the newest-mtime scan (legacy sessions with no pinned id).
  const filePath = agentSessionId
    ? await sessionFileForId(worktreePath, agentSessionId)
    : await findLatestSessionFile(worktreePath);
  if (!filePath) return null;

  let fileStat: { size: number; mtimeMs: number; ino: number };
  try {
    fileStat = await stat(filePath);
  } catch {
    return null;
  }

  // Verify the consumed prefix before retaining ownership across an append.
  const candidateReuse =
    reader !== undefined &&
    reader.filePath === filePath &&
    reader.fileIno === fileStat.ino &&
    fileStat.size >= reader.lastOffset &&
    fileStat.mtimeMs >= reader.lastMtimeMs;
  const verifiedPrefix =
    candidateReuse && fileStat.size > reader.lastOffset
      ? await readClaudePrefixHash(filePath, reader.lastOffset)
      : null;
  const reuse =
    candidateReuse &&
    (fileStat.size === reader.lastOffset
      ? fileStat.mtimeMs === reader.lastMtimeMs
      : verifiedPrefix !== null && verifiedPrefix.copy().digest("hex") === reader.prefixHash);
  const base: ClaudeConversationReaderState = reuse
    ? reader
    : {
        filePath,
        lastOffset: 0,
        lastMtimeMs: 0,
        tailEntries: [],
        tailRecords: [],
        totalEntries: 0,
        fileIno: fileStat.ino,
      };

  // Nothing appended (same mtime and size) and we already have content → skip
  // re-read. Comparing size as well as mtime guards against coarse-granularity
  // filesystem timestamps where a second write lands within the same mtime tick.
  if (
    reuse &&
    fileStat.mtimeMs === base.lastMtimeMs &&
    fileStat.size === base.lastOffset &&
    base.tailRecords.length > 0
  ) {
    return {
      entries: base.tailEntries,
      state: await resolveClaudeJsonlState(
        base.tailRecords,
        Date.now(),
        fileStat.mtimeMs,
        filePath,
        base.background,
      ),
      totalEntries: base.totalEntries,
      startIndex: Math.max(0, base.totalEntries - base.tailEntries.length),
      hasMore: base.totalEntries > base.tailEntries.length,
      reader: base,
    };
  }

  const readOffset = base.lastOffset;
  const nowMs = Date.now();

  const chunk = await readNewJsonlBytes(filePath, fileStat.size, readOffset);
  if (!chunk) return null;

  const { records: newRecords, entries: newEntries } = parseConversationBatch(
    chunk.consumedText.split("\n"),
    nowMs,
  );

  const totalEntries = base.totalEntries + newEntries.length;
  const tailEntries = [...base.tailEntries, ...newEntries].slice(
    -MAX_RETAINED_CONVERSATION_ENTRIES,
  );
  const tailRecords = retainStateTail([...base.tailRecords, ...newRecords]);

  const nextReader: ClaudeConversationReaderState = {
    filePath,
    fileIno: fileStat.ino,
    lastOffset: readOffset + chunk.consumedBytes,
    lastMtimeMs: fileStat.mtimeMs,
    prefixHash: (reuse && verifiedPrefix ? verifiedPrefix : createHash("sha256"))
      .update(chunk.consumedText)
      .digest("hex"),
    tailEntries,
    tailRecords,
    totalEntries,
    background: foldClaudeBackground(base.background, newRecords),
  };

  return {
    entries: tailEntries,
    state: await resolveClaudeJsonlState(
      tailRecords,
      nowMs,
      fileStat.mtimeMs,
      filePath,
      nextReader.background,
    ),
    totalEntries,
    startIndex: Math.max(0, totalEntries - tailEntries.length),
    hasMore: totalEntries > tailEntries.length,
    reader: nextReader,
  };
}
