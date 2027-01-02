import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createInterface } from "node:readline";
import { findLatestSessionFile, sessionFileForId, sessionFilePathForId } from "./claude.js";
import { extractTextContent } from "../claude-jsonl-state.js";

export interface ClaudeSubmitBaseline {
  file: string;
  size: number;
}

export async function captureClaudeSubmitBaseline(
  worktreePath: string,
  agentSessionId?: string,
  options?: { freshLaunch?: boolean; configDir?: string },
): Promise<ClaudeSubmitBaseline | null> {
  const file = agentSessionId
    ? await sessionFileForId(worktreePath, agentSessionId, options?.configDir)
    : await findLatestSessionFile(worktreePath, options?.configDir);
  if (file) {
    try {
      const fileStat = await stat(file);
      return { file, size: fileStat.size };
    } catch {
      return null;
    }
  }
  if (!agentSessionId || options?.freshLaunch !== true) {
    return null;
  }
  // A freshly launched claude writes `<uuid>.jsonl` only when it persists the
  // first submitted message, so the launch send has no transcript to baseline
  // against — exactly when the ack matters. Bind to the path the pinned id will
  // create; `scanClaudeJsonlForMessage` tolerates a file that is not there yet
  // and re-resolves the id when this candidate never appears.
  return { file: sessionFilePathForId(worktreePath, agentSessionId, options.configDir), size: 0 };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function tryParseJson(line: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(line);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function extractUserMessageText(parsed: Record<string, unknown>): string | null {
  const message = parsed["message"];
  if (!isRecord(message)) {
    return null;
  }
  if (message["role"] !== "user") {
    return null;
  }
  const text = extractTextContent(message);
  return slashCommandText(text) ?? text;
}

// A slash command or skill is recorded as tags, not as the typed line:
// `<command-name>/cmd</command-name>` plus `<command-args>…</command-args>`
// (and `<command-message>`), in either order. Rebuilt as `/cmd args`.
function slashCommandText(text: string): string | null {
  const name = /<command-name>([^<]*)<\/command-name>/.exec(text)?.[1]?.trim();
  if (!name) {
    return null;
  }
  const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1]?.trim() ?? "";
  return args ? `${name} ${args}` : name;
}

// A send typed into a busy pane is queued, and claude writes no `type:"user"`
// record for it until the turn absorbing it ends. The queue `enqueue` record is
// written when Enter lands and carries the submitted text, so it is the ack.
function extractEnqueuedText(parsed: Record<string, unknown>): string | null {
  if (parsed["operation"] !== "enqueue") {
    return null;
  }
  const content = parsed["content"];
  return typeof content === "string" ? content : null;
}

// Claude >=2.1.277 records a long typed paste wrapped as
// `\n\n<pasted_content id="x">\n<text>\n</pasted_content id="x">\n`, in both the
// user and the enqueue record. Unwrap only when that block is the whole record
// and the closing id matches the opening one.
export function unwrapPastedContent(text: string): string {
  const inner = /^<pasted_content id="([^"]*)">\n([\s\S]*)\n<\/pasted_content id="\1">$/.exec(
    text.trim(),
  );
  return inner?.[2] ?? text;
}

function extractDeliveredText(parsed: Record<string, unknown>): string | null {
  switch (parsed["type"]) {
    case "user":
      return extractUserMessageText(parsed);
    case "queue-operation":
      return extractEnqueuedText(parsed);
    default:
      return null;
  }
}

const CTRL_U = String.fromCharCode(0x15);

function stripLeadingCtrlU(value: string): string {
  let index = 0;
  while (value[index] === CTRL_U) {
    index += 1;
  }
  return value.slice(index);
}

const normalize = (s: string) =>
  stripLeadingCtrlU(s).replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();

async function scanFileForDeliveredText(
  filePath: string,
  startOffset: number,
  normalizedTarget: string,
  floorMs?: number,
): Promise<boolean> {
  try {
    const input = createReadStream(filePath, { encoding: "utf-8", start: startOffset });
    const reader = createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const rawLine of reader) {
        const trimmed = rawLine.trim();
        if (!trimmed) continue;
        const parsed = tryParseJson(trimmed);
        if (!parsed) continue;
        // Fail closed: an entry with no readable timestamp cannot prove it
        // post-dates the send.
        if (floorMs !== undefined) {
          const timestamp = parsed["timestamp"];
          const entryMs = typeof timestamp === "string" ? Date.parse(timestamp) : NaN;
          if (!Number.isFinite(entryMs) || entryMs < floorMs) continue;
        }
        const text = extractDeliveredText(parsed);
        // Raw first: a short send that is itself a pasted_content block is
        // recorded as typed, so unwrapping alone would miss it.
        if (
          text !== null &&
          (normalize(text) === normalizedTarget ||
            normalize(unwrapPastedContent(text)) === normalizedTarget)
        ) {
          reader.close();
          return true;
        }
      }
    } finally {
      reader.close();
    }
  } catch {
    return false;
  }
  return false;
}

// The send's timestamp is taken before the pane write on the same host clock,
// so a real ack is later; the margin absorbs ms rounding and clock slew.
const CLAUDE_ACK_CLOCK_SKEW_MS = 1_000;

export interface SubmitAckFileScanResult {
  found: boolean;
  scannedFile: string | null;
}

export async function scanClaudeJsonlForMessage(
  baseline: ClaudeSubmitBaseline,
  text: string,
  worktreePath: string,
  agentSessionId?: string,
  options?: { notBeforeMs?: number; configDir?: string },
): Promise<SubmitAckFileScanResult> {
  const normalizedTarget = normalize(text);

  if (await scanFileForDeliveredText(baseline.file, baseline.size, normalizedTarget)) {
    return { found: true, scannedFile: baseline.file };
  }

  // When a pinned id exists, stay bound to its transcript; otherwise fall back
  // to the newest-mtime scan for legacy sessions.
  const latest = agentSessionId
    ? await sessionFileForId(worktreePath, agentSessionId, options?.configDir)
    : await findLatestSessionFile(worktreePath, options?.configDir);
  if (!latest || latest === baseline.file) {
    return { found: false, scannedFile: baseline.file };
  }
  // A re-resolved transcript (after /clear or /resume) may hold an identical
  // earlier prompt: only entries from this send on count. The baseline file is
  // already bounded by its byte offset.
  const floorMs =
    options?.notBeforeMs !== undefined ? options.notBeforeMs - CLAUDE_ACK_CLOCK_SKEW_MS : undefined;
  return {
    found: await scanFileForDeliveredText(latest, 0, normalizedTarget, floorMs),
    scannedFile: latest,
  };
}
