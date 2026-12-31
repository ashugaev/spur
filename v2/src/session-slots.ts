import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { agentStateStrategy } from "./agents/index.js";
import { shellEscape } from "./agents/shell-escape.js";
import { spurInstallLockPath } from "./install-lock.js";
import {
  SNAPSHOT_HOOK_TOOL_NAME,
  SNAPSHOT_HOOK_TURN_FILE,
  SNAPSHOT_REMINDER_PREFIXES,
  SPUR_SESSION_TOOL_PATTERN,
  snapshotDir,
  snapshotRequestMessage,
} from "./snapshots.js";
import { SELF_DESTRUCT_TOOL_NAME } from "./self-destruct.js";
import { DEFAULT_WAKE_FORMAT_PATTERN } from "./wake-schedule.js";
import type {
  AgentName,
  SessionLink,
  SessionLinkFilter,
  SessionSlots,
  SessionSlotsUpdateResult,
  TagDefinition,
  UpdateSessionSlotsRequest,
} from "./types.js";

export const SLOT_LABEL_RE = /^[a-z0-9][a-z0-9_-]{0,15}$/;
const SLOT_TOOL_DIR = "session-tools";
const MODULE_PATH = fileURLToPath(import.meta.url);
const DIST_CLI_ENTRYPOINT = resolve(dirname(MODULE_PATH), "../dist/cli.js");
const CLI_ENTRYPOINT = existsSync(DIST_CLI_ENTRYPOINT)
  ? DIST_CLI_ENTRYPOINT
  : fileURLToPath(new URL("./cli.js", import.meta.url));

const INSTALL_LOCK_WAIT_SECONDS = 90;

export const SLOT_TOOL_NAME = "spur-slots";
export const AGENT_STATE_TOOL_NAME = "spur-agent-state";
const AGENT_STATE_UPDATER_NAME = "spur-agent-state-updater.mjs";
const SNAPSHOT_HOOK_SCRIPT_NAME = "spur-snapshot-hook.mjs";
const SNAPSHOT_HOOK_CLAIM_PREFIX = "snapshot-hook-claim";
const SPUR_WRAPPER_NAME = "spur";
const GIT_WRAPPER_NAME = "git";
// Every generated git wrapper carries this text; wrappers detect each other by it.
const GIT_WRAPPER_SIGNATURE = "Spur git wrapper could not find git";
const BRANCH_TOOL_NAME = "spur-branch";
export const TODO_TOOL_NAME = "spur-todo";
export const SNAPSHOT_TOOL_NAME = "spur-snapshot";
export const TASK_STATUS_TOOL_NAME = "spur-status";
export const MANUAL_TITLE_LOCK_MESSAGE =
  "title editing unavailable because title was set manually; do not attempt title edits again.";

export interface NormalizedSlotsUpdate {
  title?: string;
  clearTitle: boolean;
  setTitleIfAbsent?: boolean;
  source: "manual" | "agent";
  links: SessionLink[];
  unlinkLabels: string[];
  tags: string[];
  untags: string[];
}

function normalizeTagName(name: string): string {
  const normalized = collapseWhitespace(name).toLowerCase();
  if (!SLOT_LABEL_RE.test(normalized)) {
    throw new Error("tag names must match ^[a-z0-9][a-z0-9_-]{0,15}$");
  }
  return normalized;
}

function normalizeTagList(value: unknown, field: string): string[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error(`${field} must be an array`);
  }
  return value.map((entry: unknown, index) => {
    if (typeof entry !== "string") {
      throw new Error(`${field}[${index}] must be a string`);
    }
    return normalizeTagName(entry);
  });
}

export interface AppliedSlotsUpdate {
  slots?: SessionSlots;
  result: SessionSlotsUpdateResult;
}

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function normalizeSlotLabel(label: string): string {
  const normalized = collapseWhitespace(label).toLowerCase();
  if (!SLOT_LABEL_RE.test(normalized)) {
    throw new Error("slot link labels must match ^[a-z0-9][a-z0-9_-]{0,15}$");
  }
  if (normalized === "github-pr" || normalized === "github_pr") {
    return "pr";
  }
  return normalized;
}

export function normalizeSlotUrl(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) {
    throw new Error("slot link URLs must be non-empty strings");
  }
  try {
    return new URL(trimmed).toString();
  } catch {
    throw new Error(`Invalid slot link URL: ${trimmed}`);
  }
}

export function parseSessionLinkFilters(raw: string[]): SessionLinkFilter[] {
  return raw.map((value) => {
    const separator = value.indexOf("=");
    const label = normalizeSlotLabel(separator < 0 ? value : value.slice(0, separator));
    return separator < 0 ? { label } : { label, url: normalizeSlotUrl(value.slice(separator + 1)) };
  });
}

export function matchesSessionLinks(
  links: readonly SessionLink[],
  filters: readonly SessionLinkFilter[] = [],
): boolean {
  return filters.every((filter) =>
    links.some(
      (link) =>
        link.label === filter.label && (filter.url === undefined || link.url === filter.url),
    ),
  );
}

function normalizeTitle(title: string): string {
  const normalized = collapseWhitespace(title);
  if (!normalized) {
    throw new Error("slot title must be a non-empty string");
  }
  return normalized;
}

export function normalizeSlotLinks(links: unknown): SessionLink[] {
  const linksRaw = links ?? [];
  if (!Array.isArray(linksRaw)) {
    throw new Error("links must be an array");
  }
  return linksRaw.map((link: unknown, index) => {
    if (!link || typeof link !== "object") {
      throw new Error(`links[${index}] must be an object`);
    }
    const linkRecord = link as { label?: unknown; url?: unknown };
    if (typeof linkRecord.label !== "string") {
      throw new Error(`links[${index}].label must be a string`);
    }
    if (typeof linkRecord.url !== "string") {
      throw new Error(`links[${index}].url must be a string`);
    }
    return {
      label: normalizeSlotLabel(linkRecord.label),
      url: normalizeSlotUrl(linkRecord.url),
    } satisfies SessionLink;
  });
}

export function normalizeSlotsUpdate(request: UpdateSessionSlotsRequest): NormalizedSlotsUpdate {
  if (request.title !== undefined && typeof request.title !== "string") {
    throw new Error("slot title must be a string");
  }
  if (request.clearTitle !== undefined && typeof request.clearTitle !== "boolean") {
    throw new Error("clearTitle must be a boolean");
  }
  if (request.setTitleIfAbsent !== undefined && typeof request.setTitleIfAbsent !== "boolean") {
    throw new Error("setTitleIfAbsent must be a boolean");
  }
  const requestSource: unknown = request.source;
  if (requestSource !== undefined && requestSource !== "manual" && requestSource !== "agent") {
    throw new Error("slot source must be manual or agent");
  }
  if (request.title !== undefined && request.clearTitle) {
    throw new Error("title and clearTitle cannot be used together");
  }
  if (request.setTitleIfAbsent === true && request.title === undefined) {
    throw new Error("setTitleIfAbsent requires a title");
  }

  const links = normalizeSlotLinks(request.links);

  const unlinkRaw: unknown = request.unlinkLabels ?? [];
  if (!Array.isArray(unlinkRaw)) {
    throw new Error("unlinkLabels must be an array");
  }
  const unlinkLabels = unlinkRaw.map((label: unknown, index) => {
    if (typeof label !== "string") {
      throw new Error(`unlinkLabels[${index}] must be a string`);
    }
    return normalizeSlotLabel(label);
  });

  const tags = normalizeTagList(request.tags, "tags");
  const untags = normalizeTagList(request.untags, "untags");

  if (
    request.title === undefined &&
    request.clearTitle !== true &&
    links.length === 0 &&
    unlinkLabels.length === 0 &&
    tags.length === 0 &&
    untags.length === 0
  ) {
    throw new Error("slot update requires at least one change");
  }

  return {
    ...(request.title !== undefined ? { title: normalizeTitle(request.title) } : {}),
    clearTitle: request.clearTitle === true,
    ...(request.setTitleIfAbsent === true ? { setTitleIfAbsent: true } : {}),
    source: requestSource === "manual" ? "manual" : "agent",
    links,
    unlinkLabels,
    tags,
    untags,
  };
}

function hasPersistentSlotState(slots: SessionSlots): boolean {
  return (
    Boolean(slots.title) ||
    slots.links.length > 0 ||
    slots.titleSource !== undefined ||
    (slots.tags?.length ?? 0) > 0
  );
}

export function applyNormalizedSlotsUpdate(
  current: SessionSlots | undefined,
  update: NormalizedSlotsUpdate,
): AppliedSlotsUpdate {
  const links = new Map((current?.links ?? []).map((link) => [link.label, link] as const));
  for (const label of update.unlinkLabels) {
    links.delete(label);
  }
  for (const link of update.links) {
    links.set(link.label, link);
  }

  let title = current?.title;
  let titleSource = current?.titleSource;
  let titleResult: SessionSlotsUpdateResult["titleResult"] = "unchanged";
  let message: string | undefined;
  const titleEditRequested = update.clearTitle || update.title !== undefined;
  const blockedTitleEdit = current?.titleSource === "manual" && update.source !== "manual";

  if (blockedTitleEdit && titleEditRequested) {
    titleResult = "blocked";
    message = MANUAL_TITLE_LOCK_MESSAGE;
  } else if (update.clearTitle) {
    title = undefined;
    titleSource = update.source;
    titleResult = "cleared";
  } else if (update.title !== undefined) {
    const hasExistingTitle =
      (current?.title?.trim().length ?? 0) > 0 || current?.titleSource !== undefined;
    if (!update.setTitleIfAbsent || !hasExistingTitle) {
      title = update.title;
      titleSource = update.source;
      titleResult = "updated";
    }
  }

  const tags = new Set(current?.tags ?? []);
  for (const tag of update.untags) {
    tags.delete(tag);
  }
  for (const tag of update.tags) {
    tags.add(tag);
  }

  const nextLinks = [...links.values()];
  const nextTags = [...tags];

  const slots: SessionSlots = {
    ...(title ? { title } : {}),
    ...(titleSource ? { titleSource } : {}),
    links: nextLinks,
    ...(nextTags.length > 0 ? { tags: nextTags } : {}),
  };
  const result: SessionSlotsUpdateResult = {
    titleResult,
    ...(message ? { message } : {}),
  };

  if (!hasPersistentSlotState(slots)) {
    return { result };
  }

  return {
    slots,
    result,
  };
}

export function applySlotsUpdateWithResult(
  current: SessionSlots | undefined,
  request: UpdateSessionSlotsRequest,
): AppliedSlotsUpdate {
  return applyNormalizedSlotsUpdate(current, normalizeSlotsUpdate(request));
}

export function applySlotsUpdate(
  current: SessionSlots | undefined,
  request: UpdateSessionSlotsRequest,
): SessionSlots | undefined {
  return applySlotsUpdateWithResult(current, request).slots;
}

function renderTagInstructions(tags: TagDefinition[]): string {
  if (tags.length === 0) {
    return "";
  }
  const lines = tags.map((tag) => `  - \`${tag.name}\` — ${tag.description}`).join("\n");
  return `

Task tags:
- Apply a tag only on a clear description match; obey any condition stated in the description. Do not invent tags or loosely match — if none fits, apply none.
- Apply with \`"$SPUR_SLOT_COMMAND" --tag <name>\` (repeatable). Remove with \`"$SPUR_SLOT_COMMAND" --untag <name>\`. Tags show on the dashboard.
- Re-read the catalog anytime with \`"$SPUR_SLOT_COMMAND" --list-tags\`.
- Available tags:
${lines}`;
}

export function withSessionSlotInstructions(prompt: string, tags: TagDefinition[] = []): string {
  if (!prompt.includes("\nTask status:\n- At task start, run ")) {
    prompt += `\n\nTask status:\n- At task start, run \`"$SPUR_STATUS_COMMAND" --json\` once and retain its revision; clear any previous outcome with \`"$SPUR_STATUS_COMMAND" clear --revision <retained-revision>\`.\n- After the task and Spur ToDo are resolved, run \`"$SPUR_STATUS_COMMAND" completed --revision <retained-revision>\` before your final response. Waiting for automation or CI stays waiting.\n- When a human reply blocks progress, declare \`needs_input\` with a question. In each \`--question\`, explain what blocks progress and ask for the specific answer or decision needed. Example: \`"$SPUR_STATUS_COMMAND" needs_input --revision <retained-revision> --question "Deployment needs your approval. Deploy to production now?" --option "Yes=deploy" --option "Later"\`. Add \`--image <file under $SPUR_SESSION_ARTIFACTS_DIR>\` for screenshots. Put every open question in one request (repeat --question). Never use native question tools such as Claude AskUserQuestion or Codex request_user_input; use $SPUR_STATUS_COMMAND needs_input. Each --option, --option-desc, --multi and --image binds to the preceding --question. The answers arrive together as one user message after the last. Request interface approval with \`--question "<summary>" --request-interface-approval <manifest.json>\`.\n- A stale revision means newer work arrived: never fetch a fresh revision to force an old outcome through. Completed keeps this session and its artifacts; closing the session is separate.`;
  }
  if (prompt.includes("SPUR_SLOT_COMMAND") || prompt.includes(SLOT_TOOL_NAME)) {
    return prompt;
  }
  return `${prompt}

Session metadata:
- Suggest a session title once at task start using \`"$SPUR_SLOT_COMMAND" --title-if-absent "..." --link tracker=https://... --link pr=https://...\`. The title must describe the whole task end-to-end, not the current step. If the helper says title editing is unavailable because it was set manually, do not attempt title edits again.
- Update links any time with \`"$SPUR_SLOT_COMMAND" --link tracker=https://... --link pr=https://...\`. Use \`"$SPUR_SLOT_COMMAND" --link label=https://...\` for any other useful links.
- \`$SPUR_SLOT_COMMAND\` points to this session's \`${SLOT_TOOL_NAME}\` helper.
- Use \`spur service logs\` to inspect service and sidecar logs when you need to debug local runtimes.
- Log Spur-operation friction with \`spur agent-issue log "..."\` (examples: a sidecar won't start, it's unclear how to test, branch preflight rejected a commit). This is for Spur tooling only — not task-domain or product bugs.${renderTagInstructions(tags)}`;
}

export function slotToolDir(dataDir: string, sessionId: string): string {
  return join(dataDir, SLOT_TOOL_DIR, sessionId);
}

function shouldWriteAgentStateTools(agent: AgentName | undefined): boolean {
  if (!agent) {
    return true;
  }
  return agentStateStrategy(agent) === "hook";
}

// Standalone like the agent-state updater: runs from the session tool dir, never imports Spur modules.
// Every failure path exits 0 with empty stdout; the only output is one hook JSON object.
// Keep the version regex and staleness comparison in step with snapshots.ts.
// The turn file {reminder, worked} tracks the current turn: UserPromptSubmit resets it; in a Spur
// reminder turn only a non-Spur tool call sets worked, and nothing asks until it does.
function snapshotHookScript(message: string): string {
  return `#!/usr/bin/env node
import { closeSync, openSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const MESSAGE = ${JSON.stringify(message)};
const REMINDER_PREFIXES = ${JSON.stringify(SNAPSHOT_REMINDER_PREFIXES)};
const DEFAULT_WAKE_FORMAT = new RegExp(${JSON.stringify(DEFAULT_WAKE_FORMAT_PATTERN)});
const SPUR_TOOL = new RegExp(${JSON.stringify(SPUR_SESSION_TOOL_PATTERN)});
const [snapshotDir, freshnessArg, claimPrefix, createdArg, turnFile] = process.argv.slice(2);
const freshnessMs = Number(freshnessArg);
const createdAtMs = Number(createdArg);

function readPayload() {
  try {
    const parsed = JSON.parse(readFileSync(0, "utf8"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// One request per N/2-aligned window: the first hook to create the window's claim file asks.
// Any claim failure (EEXIST: another hook asked; EACCES, EROFS, ENOSPC) stays silent; Stop and the pane path remain.
function claimWindow(now) {
  const window = Math.floor(now / (freshnessMs / 2));
  try {
    closeSync(openSync(claimPrefix + "." + window, "wx"));
  } catch {
    return false;
  }
  try {
    const stem = basename(claimPrefix) + ".";
    for (const name of readdirSync(dirname(claimPrefix))) {
      if (!name.startsWith(stem)) continue;
      const older = Number(name.slice(stem.length));
      if (Number.isInteger(older) && older < window) unlinkSync(join(dirname(claimPrefix), name));
    }
  } catch {}
  return true;
}

// undefined: unreadable newest snapshot (skip); null: no snapshot yet.
function latestSnapshotAt() {
  let names;
  try {
    names = readdirSync(snapshotDir);
  } catch (error) {
    return error && error.code === "ENOENT" ? null : undefined;
  }
  let newest = 0;
  for (const name of names) {
    const match = /^([1-9][0-9]*)\\.json$/.exec(name);
    if (match && Number(match[1]) > newest) newest = Number(match[1]);
  }
  if (newest === 0) return null;
  try {
    const at = Date.parse(JSON.parse(readFileSync(join(snapshotDir, newest + ".json"), "utf8")).at);
    return Number.isNaN(at) ? undefined : at;
  } catch {
    return undefined;
  }
}

function readTurn() {
  try {
    const turn = JSON.parse(readFileSync(turnFile, "utf8"));
    if (turn === null || typeof turn !== "object") return null;
    return {
      reminder: turn.reminder === true,
      worked: turn.worked === true,
      workedAt: Number.isFinite(turn.workedAt) ? turn.workedAt : 0,
    };
  } catch {
    return null;
  }
}

function writeTurn(turn) {
  writeFileSync(turnFile, JSON.stringify(turn));
}

function run() {
  if (!snapshotDir || !claimPrefix || !turnFile || !(freshnessMs > 0) || Number.isNaN(createdAtMs)) return;
  const payload = readPayload();
  if (!payload) return;
  const event = payload.hook_event_name;
  if (event === "UserPromptSubmit") {
    const prompt = typeof payload.prompt === "string" ? payload.prompt.trim() : "";
    const reminder =
      REMINDER_PREFIXES.some((prefix) => prompt.startsWith(prefix)) || DEFAULT_WAKE_FORMAT.test(prompt);
    writeTurn({ reminder, worked: false });
    return;
  }
  if (typeof payload.agent_id === "string" || payload.permission_mode === "plan") return;
  if (event !== "PostToolUse" && event !== "Stop") return;
  if (event === "Stop" && payload.stop_hook_active === true) return;
  const turn = readTurn();
  if (!turn) return;
  if (event === "PostToolUse" && turn.reminder) {
    const command = payload.tool_input && payload.tool_input.command;
    if (payload.tool_name === "Bash" && typeof command === "string" && SPUR_TOOL.test(command)) return;
    turn.worked = true;
    turn.workedAt = Date.now();
    writeTurn({ reminder: true, worked: true, workedAt: turn.workedAt });
  }
  if (turn.reminder && !turn.worked) return;
  const latestAt = latestSnapshotAt();
  if (latestAt === undefined) return;
  const floor = (latestAt ?? createdAtMs) + freshnessMs;
  if (Date.now() <= floor) return;
  // Reminder turn: only a non-Spur call past the floor is work, as in the pane classifier.
  if (turn.reminder && turn.workedAt <= floor) return;
  if (event === "Stop") {
    process.stdout.write(JSON.stringify({ decision: "block", reason: MESSAGE }));
    return;
  }
  if (!claimWindow(Date.now())) return;
  process.stdout.write(
    JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: MESSAGE } }),
  );
}

try {
  run();
} catch {}
`;
}

// Tool wrappers are re-written while the owner agent may be live; truncate-then-write
// would let a concurrent exec read a partial script. Same-dir temp + rename is atomic.
function writeToolFileAtomic(
  path: string,
  content: string,
  options: { encoding: "utf8"; mode: number },
): void {
  const tmpPath = `${path}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
  try {
    writeFileSync(tmpPath, content, options);
    chmodSync(tmpPath, options.mode);
    renameSync(tmpPath, path);
  } catch (error) {
    rmSync(tmpPath, { force: true });
    throw error;
  }
}

export function ensureSessionSlotTool(args: {
  dataDir: string;
  sessionId: string;
  configPath: string;
  projectId?: string;
  branchNamingRegex?: string;
  agent?: AgentName;
  installLockPath?: string;
  snapshotHook?:
    | { enabled: false }
    | { enabled: true; freshnessMinutes: number; sessionCreatedAt: string };
}): string {
  const toolDir = slotToolDir(args.dataDir, args.sessionId);
  const stateFilePath = join(args.dataDir, "session-agent-state", `${args.sessionId}.json`);
  const lockPath = shellEscape(args.installLockPath ?? spurInstallLockPath());
  // Shared probe: waits while an update writer holds the exclusive lock. Never creates the lock file.
  const installLockWait = `if [[ -e ${lockPath} ]] && command -v flock >/dev/null 2>&1; then flock -s -w ${INSTALL_LOCK_WAIT_SECONDS} ${lockPath} true 2>/dev/null || true; fi`;
  mkdirSync(toolDir, { recursive: true });
  writeToolFileAtomic(
    join(toolDir, SPUR_WRAPPER_NAME),
    `#!/usr/bin/env bash
set -euo pipefail
${installLockWait}
exec ${shellEscape(process.execPath)} ${shellEscape(CLI_ENTRYPOINT)} --config ${shellEscape(args.configPath)} "$@"
`,
    { encoding: "utf8", mode: 0o755 },
  );
  writeToolFileAtomic(
    join(toolDir, SLOT_TOOL_NAME),
    `#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR=$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)
exec "$SCRIPT_DIR/${SPUR_WRAPPER_NAME}" slots --session ${shellEscape(args.sessionId)} "$@"
`,
    { encoding: "utf8", mode: 0o755 },
  );
  writeToolFileAtomic(
    join(toolDir, SELF_DESTRUCT_TOOL_NAME),
    `#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR=$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)
if [ "$#" -gt 0 ]; then
  if [ "$#" -eq 1 ] && { [ "\${1-}" = "--help" ] || [ "\${1-}" = "-h" ]; }; then
    echo "Usage: ${SELF_DESTRUCT_TOOL_NAME}"
    echo "Completes this session. Takes no arguments."
    exit 0
  fi
  echo "Usage: ${SELF_DESTRUCT_TOOL_NAME}" >&2
  echo "Completes this session. Takes no arguments." >&2
  exit 2
fi
exec "$SCRIPT_DIR/${SPUR_WRAPPER_NAME}" self-destruct ${shellEscape(args.sessionId)} --json
`,
    { encoding: "utf8", mode: 0o755 },
  );
  writeToolFileAtomic(
    join(toolDir, TODO_TOOL_NAME),
    `#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR=$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)
exec "$SCRIPT_DIR/${SPUR_WRAPPER_NAME}" todo "$@" --session ${shellEscape(args.sessionId)}
`,
    { encoding: "utf8", mode: 0o755 },
  );
  writeToolFileAtomic(
    join(toolDir, SNAPSHOT_TOOL_NAME),
    `#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR=$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)
action="\${1-}"
case "$action" in
  write|list|show) shift ;;
  *)
    echo "Usage: ${SNAPSHOT_TOOL_NAME} write|list|show [options]" >&2
    exit 2
    ;;
esac
exec "$SCRIPT_DIR/${SPUR_WRAPPER_NAME}" snapshot "$action" ${shellEscape(args.sessionId)} "$@"
`,
    { encoding: "utf8", mode: 0o755 },
  );
  writeToolFileAtomic(
    join(toolDir, TASK_STATUS_TOOL_NAME),
    `#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR=$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)
exec "$SCRIPT_DIR/${SPUR_WRAPPER_NAME}" task-status --session ${shellEscape(args.sessionId)} "$@"
`,
    { encoding: "utf8", mode: 0o755 },
  );
  if (args.projectId && args.branchNamingRegex) {
    writeToolFileAtomic(
      join(toolDir, BRANCH_TOOL_NAME),
      `#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR=$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)
action="\${1-}"
case "$action" in
  check|create|rename) shift ;;
  *)
    echo "Usage: ${BRANCH_TOOL_NAME} check|create|rename <branch>" >&2
    exit 2
    ;;
esac
if [ "$action" = "rename" ]; then
  if [ "$#" -ne 1 ]; then
    echo "Usage: ${BRANCH_TOOL_NAME} rename <branch>" >&2
    exit 2
  fi
  exec "$SCRIPT_DIR/${SPUR_WRAPPER_NAME}" branch rename --project ${shellEscape(args.projectId)} --session ${shellEscape(args.sessionId)} -- "$1"
fi
exec "$SCRIPT_DIR/${SPUR_WRAPPER_NAME}" branch "$action" --project ${shellEscape(args.projectId)} "$@"
`,
      { encoding: "utf8", mode: 0o755 },
    );
    writeToolFileAtomic(
      join(toolDir, GIT_WRAPPER_NAME),
      `#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR=$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)
REAL_GIT=""
IFS=: read -r -a path_parts <<< "\${PATH:-}"
if [[ -z "\${PATH:-}" ]]; then
  path_parts=("")
fi
for path_part in "\${path_parts[@]}"; do
  candidate="\${path_part:-.}/git"
  if [[ ! -f "$candidate" || ! -x "$candidate" ]]; then
    continue
  fi
  header=""
  IFS= read -r -d '' -n 4096 header 2>/dev/null < "$candidate" || true
  if [[ "$header" == *"${GIT_WRAPPER_SIGNATURE}"* ]]; then
    continue
  fi
  REAL_GIT="$candidate"
  break
done
if [[ -z "$REAL_GIT" ]]; then
  echo "${GIT_WRAPPER_SIGNATURE} outside Spur git wrappers" >&2
  exit 127
fi
git_command=""
git_prefix=()
expect_global_value=0
for arg in "$@"; do
  if [[ "$expect_global_value" == "1" ]]; then
    git_prefix+=("$arg")
    expect_global_value=0
    continue
  fi
  case "$arg" in
    -C|-c|--git-dir|--work-tree|--namespace|--config-env)
      git_prefix+=("$arg")
      expect_global_value=1
      ;;
    --git-dir=*|--work-tree=*|--namespace=*|--config-env=*)
      git_prefix+=("$arg")
      ;;
    --bare|--exec-path|--html-path|--info-path|--man-path|--no-pager|--paginate|--no-replace-objects|--literal-pathspecs|--glob-pathspecs|--noglob-pathspecs|--icase-pathspecs|--no-optional-locks)
      git_prefix+=("$arg")
      ;;
    -*)
      git_prefix+=("$arg")
      ;;
    *)
      git_command="$arg"
      break
      ;;
  esac
done
if [[ "$git_command" == "push" ]]; then
  branch=$("$REAL_GIT" "\${git_prefix[@]}" branch --show-current 2>/dev/null || true)
  case "$branch" in
    "") ;;
    *) "$SCRIPT_DIR/${BRANCH_TOOL_NAME}" check "$branch" >/dev/null ;;
  esac
fi
exec "$REAL_GIT" "$@"
`,
      { encoding: "utf8", mode: 0o755 },
    );
  }
  // Claude uses JSONL-based state classification — no hook state scripts needed.
  if (shouldWriteAgentStateTools(args.agent)) {
    writeToolFileAtomic(
      join(toolDir, AGENT_STATE_UPDATER_NAME),
      `#!/usr/bin/env node
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readHookPayload() {
  let input = "";
  try {
    input = readFileSync(0, "utf8");
  } catch {
    return null;
  }
  const trimmed = input.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function mapHookEventToState(eventName) {
  if (!eventName) {
    return null;
  }
  const normalized = String(eventName).toLowerCase();
  if (normalized === "userpromptsubmit" || normalized === "pretooluse" || normalized === "posttooluse") {
    return "working";
  }
  if (
    normalized === "needsinput" ||
    normalized === "needs_input" ||
    normalized === "inputrequired" ||
    normalized === "requestuserinput" ||
    normalized === "request_user_input"
  ) {
    return "needs_input";
  }
  if (normalized === "sessionstart" || normalized === "stop") {
    return "waiting";
  }
  return null;
}

function readExplicitState(hookPayload) {
  if (!isRecord(hookPayload)) {
    return null;
  }
  const rawState =
    typeof hookPayload.state === "string"
      ? hookPayload.state
      : typeof hookPayload.session_state === "string"
        ? hookPayload.session_state
        : typeof hookPayload.sessionState === "string"
          ? hookPayload.sessionState
          : typeof hookPayload.agent_state === "string"
            ? hookPayload.agent_state
            : typeof hookPayload.agentState === "string"
              ? hookPayload.agentState
              : null;
  if (!rawState) {
    return null;
  }
  const normalized = String(rawState).toLowerCase();
  return normalized === "working" || normalized === "waiting" || normalized === "needs_input"
    ? normalized
    : null;
}

function readQuestionMetadataState(hookPayload) {
  if (!isRecord(hookPayload)) {
    return null;
  }
  if (Array.isArray(hookPayload.questions) && hookPayload.questions.length > 0) {
    return "needs_input";
  }
  return typeof hookPayload.question === "string" && hookPayload.question.trim().length > 0
    ? "needs_input"
    : null;
}

const stateFilePath = process.argv[2];
if (!stateFilePath) {
  process.exit(0);
}

const hookPayload = readHookPayload();
const eventName = isRecord(hookPayload) && typeof hookPayload.hook_event_name === "string"
  ? hookPayload.hook_event_name
  : isRecord(hookPayload) && typeof hookPayload.hookEventName === "string"
    ? hookPayload.hookEventName
    : null;
const state =
  readExplicitState(hookPayload) ??
  readQuestionMetadataState(hookPayload) ??
  mapHookEventToState(eventName);
if (!state) {
  process.exit(0);
}

const now = new Date().toISOString();
const turnId = isRecord(hookPayload) && typeof hookPayload.turn_id === "string"
  ? hookPayload.turn_id
  : isRecord(hookPayload) && typeof hookPayload.turnId === "string"
    ? hookPayload.turnId
    : undefined;
const nextRecord = {
  state,
  updatedAt: now,
  ...(eventName ? { hookEvent: eventName } : {}),
  ...(turnId ? { turnId } : {}),
};

const tmpPath = \`\${stateFilePath}.tmp.\${process.pid}.\${Date.now()}\`;
try {
  mkdirSync(dirname(stateFilePath), { recursive: true });
  writeFileSync(tmpPath, JSON.stringify(nextRecord, null, 2) + "\\n", "utf8");
  renameSync(tmpPath, stateFilePath);
} catch {
  process.exit(0);
}
`,
      { encoding: "utf8", mode: 0o755 },
    );
    writeToolFileAtomic(
      join(toolDir, AGENT_STATE_TOOL_NAME),
      `#!/usr/bin/env bash
set -euo pipefail
exec ${shellEscape(process.execPath)} ${shellEscape(join(toolDir, AGENT_STATE_UPDATER_NAME))} ${shellEscape(stateFilePath)}
`,
      { encoding: "utf8", mode: 0o755 },
    );
  }
  if (args.snapshotHook?.enabled === false) {
    writeToolFileAtomic(
      join(toolDir, SNAPSHOT_HOOK_TOOL_NAME),
      "#!/usr/bin/env bash\ncat >/dev/null\nexit 0\n",
      {
        encoding: "utf8",
        mode: 0o755,
      },
    );
  } else if (args.snapshotHook) {
    writeToolFileAtomic(
      join(toolDir, SNAPSHOT_HOOK_SCRIPT_NAME),
      snapshotHookScript(snapshotRequestMessage(shellEscape(join(toolDir, SNAPSHOT_TOOL_NAME)))),
      { encoding: "utf8", mode: 0o755 },
    );
    writeToolFileAtomic(
      join(toolDir, SNAPSHOT_HOOK_TOOL_NAME),
      `#!/usr/bin/env bash
set -euo pipefail
exec ${shellEscape(process.execPath)} ${shellEscape(join(toolDir, SNAPSHOT_HOOK_SCRIPT_NAME))} ${shellEscape(snapshotDir(args.dataDir, args.sessionId))} ${args.snapshotHook.freshnessMinutes * 60_000} ${shellEscape(join(toolDir, SNAPSHOT_HOOK_CLAIM_PREFIX))} ${Date.parse(args.snapshotHook.sessionCreatedAt)} ${shellEscape(join(toolDir, SNAPSHOT_HOOK_TURN_FILE))}
`,
      { encoding: "utf8", mode: 0o755 },
    );
  }
  writeToolFileAtomic(
    join(toolDir, "spur-sidecar"),
    `#!/usr/bin/env bash
set -euo pipefail
${installLockWait}
action="start"
if [[ "\${1-}" == "start" || "\${1-}" == "stop" || "\${1-}" == "ports" ]]; then
  action="$1"
  shift
fi
exec ${shellEscape(process.execPath)} ${shellEscape(CLI_ENTRYPOINT)} --config ${shellEscape(args.configPath)} sidecar "$action" --session ${shellEscape(args.sessionId)} "$@"
`,
    { encoding: "utf8", mode: 0o755 },
  );
  return toolDir;
}

// Paths to delete so only the `keep` subtrees (relative, "/"-separated) remain.
// Never descends into a kept subtree. Whole dir when no kept path exists.
function slotToolRemovals(toolDir: string, keep: readonly string[]): string[] {
  if (!existsSync(toolDir)) {
    return [];
  }
  const remove: string[] = [];
  // Returns whether anything under `dir` is kept.
  const walk = (dir: string, paths: readonly (readonly string[])[]): boolean => {
    let kept = false;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const matching = paths.filter((path) => path[0] === entry.name);
      if (matching.length === 0) {
        remove.push(join(dir, entry.name));
      } else if (matching.some((path) => path.length === 1)) {
        kept = true;
      } else if (entry.isDirectory()) {
        kept =
          walk(
            join(dir, entry.name),
            matching.map((path) => path.slice(1)),
          ) || kept;
      } else {
        remove.push(join(dir, entry.name));
      }
    }
    return kept;
  };
  const kept = walk(
    toolDir,
    keep.map((path) => path.split("/")),
  );
  return kept ? remove : [toolDir];
}

export function removeSessionSlotTool(
  dataDir: string,
  sessionId: string,
  keep: readonly string[],
): void {
  for (const path of slotToolRemovals(slotToolDir(dataDir, sessionId), keep)) {
    rmSync(path, { recursive: true, force: true });
  }
}

// True when removeSessionSlotTool with the same keep list would delete something.
export function sessionSlotToolPrunable(
  dataDir: string,
  sessionId: string,
  keep: readonly string[],
): boolean {
  return slotToolRemovals(slotToolDir(dataDir, sessionId), keep).length > 0;
}

export function listSessionSlotToolDirs(dataDir: string): string[] {
  const root = join(dataDir, SLOT_TOOL_DIR);
  if (!existsSync(root)) {
    return [];
  }
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
}
