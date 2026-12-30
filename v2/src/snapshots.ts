import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { lstat, open, readFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as yieldToLoop } from "node:timers/promises";
import { createConcurrencyGate } from "./concurrency-gate.js";
import {
  CLAUDE_SERVER_ERROR_REACTIVATION_PROMPT,
  RATE_LIMIT_REACTIVATION_PROMPT,
} from "./reactivation-prompts.js";
import { SESSION_ID_PATTERN } from "./session-memory.js";
import { taskDataOwner, taskSnapshotDir, type TaskDataOwner } from "./task-data.js";
import { DEFAULT_WAKE_FORMAT_PATTERN, DEFAULT_WAKE_MESSAGE } from "./wake-schedule.js";
import type {
  AgentName,
  ProjectConfig,
  SessionLink,
  SessionRecord,
  TranscriptEntry,
  WorkSnapshot,
  WorkSnapshotMeta,
  WorkSnapshotTrigger,
} from "./types.js";

export const DEFAULT_SNAPSHOT_MAX_BYTES = 32768;
/** 6x JSON escape expansion plus envelope stays under the 1_000_000 byte body cap. */
export const MAX_SNAPSHOT_BYTES_CEILING = 131072;

const VERSION_FILE = /^([1-9][0-9]*)\.json$/;
const TRIGGERS: readonly WorkSnapshotTrigger[] = ["manual", "timer", "hook", "event", "final"];
const AGENTS: readonly AgentName[] = ["claude", "codex", "cursor", "opencode"];

export class InvalidSnapshotRequestError extends Error {
  readonly statusCode = 400;
  readonly code = "invalid_snapshot_request";
}

export class SnapshotTooLargeError extends Error {
  readonly statusCode = 413;
  readonly code = "snapshot_too_large";
  constructor(
    readonly limitBytes: number,
    readonly actualBytes: number,
    projectId: string,
  ) {
    super(
      `Snapshot is ${actualBytes} bytes; limit is ${limitBytes} bytes (projects.${projectId}.snapshots.maxBytes).`,
    );
  }
}

export class SnapshotConflictError extends Error {
  readonly statusCode = 409;
  readonly code = "snapshot_conflict";
}

export class SnapshotCorruptError extends Error {
  readonly statusCode = 500;
  readonly code = "snapshot_corrupt";
  constructor(
    readonly sessionId: string,
    readonly version: number,
    message: string,
  ) {
    super(message);
  }
}

export class WorkSnapshotRequiredError extends Error {
  readonly statusCode = 409;
  readonly code = "work_snapshot_required";
  constructor(
    readonly sessionIds: string[],
    readonly required: "final" | "any",
  ) {
    super(
      required === "final"
        ? 'Spur snapshot required: write "$SPUR_SNAPSHOT_COMMAND" write --final --file <path> after your last ToDo change.'
        : 'Spur snapshot required: write "$SPUR_SNAPSHOT_COMMAND" write --file <path> after your last ToDo change.',
    );
  }
}

export const DEFAULT_SNAPSHOT_FRESHNESS_MINUTES = 30;
export const SNAPSHOT_HOOK_TOOL_NAME = "spur-snapshot-hook";
export const SNAPSHOT_HOOK_TURN_FILE = "snapshot-hook-turn";

/**
 * Text a Spur reminder starts with: ToDo nudges (session-service.ts), the snapshot request, and
 * the default one-off wake message and the rate-limit and server-error continue prompts.
 * Interval and daily wakes arrive wrapped and match DEFAULT_WAKE_FORMAT_PATTERN instead. A wake
 * with its own message is real input.
 */
export const SNAPSHOT_REMINDER_PREFIXES: readonly string[] = [
  "Spur ToDo still has open work:",
  "Spur ToDo needs human input:",
  "Spur ToDo is empty.",
  "Spur ToDo is resolved.",
  "Spur ToDo is waiting on external work:",
  "Spur snapshot is stale:",
  DEFAULT_WAKE_MESSAGE,
  RATE_LIMIT_REACTIVATION_PROMPT,
  CLAUDE_SERVER_ERROR_REACTIVATION_PROMPT,
];

/** RegExp source matching a command that touches the session's Spur tools. The hook script embeds it. */
export const SPUR_SESSION_TOOL_PATTERN =
  "SPUR_(?:TODO|SNAPSHOT|SLOT|STATUS)_COMMAND|SPUR_SESSION_TOOL_DIR|/session-tools/|spur-(?:todo|snapshot|slots|status)";

const SPUR_SESSION_TOOL_REGEX = new RegExp(SPUR_SESSION_TOOL_PATTERN);

const DEFAULT_WAKE_FORMAT_REGEX = new RegExp(DEFAULT_WAKE_FORMAT_PATTERN);

export function isSpurReminder(text: string): boolean {
  const trimmed = text.trim();
  return (
    SNAPSHOT_REMINDER_PREFIXES.some((prefix) => trimmed.startsWith(prefix)) ||
    DEFAULT_WAKE_FORMAT_REGEX.test(trimmed)
  );
}

export function isSpurToolCommand(command: string): boolean {
  return SPUR_SESSION_TOOL_REGEX.test(command);
}

export function snapshotRequestMessage(command: string): string {
  return `Spur snapshot is stale: work moved on since your latest snapshot. Write one now with ${command} write --file <path> (--file - reads stdin), then continue.`;
}

export function snapshotSettings(project: ProjectConfig | undefined): {
  enabled: boolean;
  maxBytes: number;
  requireFinal: boolean;
  freshnessMinutes: number;
} {
  return {
    enabled: project?.snapshots?.enabled ?? true,
    maxBytes: project?.snapshots?.maxBytes ?? DEFAULT_SNAPSHOT_MAX_BYTES,
    requireFinal: project?.snapshots?.requireFinal ?? false,
    freshnessMinutes: project?.snapshots?.freshnessMinutes ?? DEFAULT_SNAPSHOT_FRESHNESS_MINUTES,
  };
}

/** Due when the agent worked more than freshnessMs after the latest snapshot (or session start). */
export function snapshotDue(input: {
  latestAt: string | null;
  sessionCreatedAt: string;
  activityAt: Date | null;
  freshnessMs: number;
}): boolean {
  if (input.activityAt === null) return false;
  const baseline = Date.parse(input.latestAt ?? input.sessionCreatedAt);
  return input.activityAt.getTime() - baseline > input.freshnessMs;
}

function isSpurToolEntry(entry: Extract<TranscriptEntry, { kind: "tool" }>): boolean {
  return (
    entry.spurCall === true ||
    (entry.inputSummary !== undefined && isSpurToolCommand(entry.inputSummary))
  );
}

/**
 * One work classification: in a Spur-reminder turn only non-Spur tool calls count, in any other
 * turn every non-user entry counts, Spur tool calls included.
 */
function countsAsWork(entry: TranscriptEntry, reminderTurn: boolean): boolean {
  if (entry.kind === "message" && entry.role === "user") return false;
  return !reminderTurn || (entry.kind === "tool" && !isSpurToolEntry(entry));
}

/**
 * Newest agent work above floorMs, walking entries backward. A user message opens a turn; in a
 * Spur-reminder turn only non-Spur tool calls count, never text, reasoning or Spur calls.
 * workMs is null when nothing counts; complete is false when the slice ended before the answer
 * was known (caller reads the full transcript). Entries without a timestamp (Cursor, OpenCode,
 * rare Codex lines) never meet the floor: they count as untimedActivityMs once their opener is
 * known, and a wholly untimed slice only counts its newest turn.
 */
export function lastAgentWorkMs(
  entries: readonly TranscriptEntry[],
  options: { untimedActivityMs: number; floorMs: number; atStart: boolean },
): { workMs: number | null; complete: boolean } {
  const { untimedActivityMs, floorMs, atStart } = options;
  if (entries.length > 0 && entries.every((entry) => entry.timestampMs === undefined)) {
    let hasAgentEntry = false;
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      if (entry === undefined) continue;
      if (entry.kind === "message" && entry.role === "user") {
        return {
          workMs: hasAgentEntry && !isSpurReminder(entry.text) ? untimedActivityMs : null,
          complete: true,
        };
      }
      hasAgentEntry = true;
    }
    if (!hasAgentEntry) return { workMs: null, complete: true };
    // The newest turn's opener is not in the slice: its type is unknown.
    return atStart
      ? { workMs: untimedActivityMs, complete: true }
      : { workMs: null, complete: false };
  }
  const pending: number[] = [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry === undefined) continue;
    const ts = entry.timestampMs;
    if (entry.kind === "message" && entry.role === "user") {
      if (!isSpurReminder(entry.text) && pending.length > 0) {
        return { workMs: Math.max(...pending), complete: true };
      }
      pending.length = 0;
    } else if (ts === undefined) {
      pending.push(untimedActivityMs);
      continue;
    } else if (ts > floorMs) {
      if (countsAsWork(entry, true)) return { workMs: ts, complete: true };
      pending.push(ts);
      continue;
    }
    if (pending.length === 0 && ts !== undefined && ts <= floorMs) {
      return { workMs: null, complete: true };
    }
  }
  if (pending.length === 0) return { workMs: null, complete: true };
  return atStart
    ? { workMs: Math.max(...pending), complete: true }
    : { workMs: null, complete: false };
}

/**
 * First agent work above floorMs, scanning forward, same classification as lastAgentWorkMs.
 * complete is false when the slice may hide earlier work or the turn opener of the first
 * counting entry: no entry at or below the floor precedes it, or its opener is not in the slice
 * (unless atStart). The caller then rescans the full transcript. Untimed entries never count.
 */
export function firstAgentWorkMs(
  entries: readonly TranscriptEntry[],
  options: { floorMs: number; atStart: boolean },
): { workMs: number | null; complete: boolean } {
  const { floorMs, atStart } = options;
  let opener: "none" | "reminder" | "user" = "none";
  let seenFloor = false;
  let seenTimed = false;
  for (const entry of entries) {
    const ts = entry.timestampMs;
    if (ts !== undefined) {
      seenTimed = true;
      if (ts <= floorMs) seenFloor = true;
    }
    if (entry.kind === "message" && entry.role === "user") {
      opener = isSpurReminder(entry.text) ? "reminder" : "user";
      continue;
    }
    if (ts === undefined || ts <= floorMs) continue;
    if (!atStart && (!seenFloor || opener === "none")) return { workMs: null, complete: false };
    if (countsAsWork(entry, opener === "reminder")) return { workMs: ts, complete: true };
  }
  return { workMs: null, complete: atStart || seenFloor || !seenTimed };
}

export function snapshotDir(dataDir: string, sessionId: string, project?: string): string {
  const live = join(dataDir, "sessions", sessionId);
  if (!existsSync(live) && project) {
    const archived = join(dataDir, "sessions-archive", project, sessionId);
    if (existsSync(archived)) return join(archived, "snapshots");
  }
  return join(live, "snapshots");
}

export type SnapshotLocation = "live" | "archived";

/**
 * Explicit owner location. snapshotDir guesses from which directory exists, and logging recreates
 * an empty live directory for archived ids, so readers resolve the record first and pass this.
 */
export function snapshotDirAt(
  dataDir: string,
  session: Pick<SessionRecord, "id" | "project">,
  location: SnapshotLocation,
): string {
  return location === "live"
    ? join(dataDir, "sessions", session.id, "snapshots")
    : join(dataDir, "sessions-archive", session.project, session.id, "snapshots");
}

export function snapshotAgeSeconds(at: string, nowMs: number): number {
  return Math.max(0, Math.floor((nowMs - Date.parse(at)) / 1000));
}

function listVersions(dir: string): number[] {
  if (!existsSync(dir)) return [];
  const versions: number[] = [];
  for (const name of readdirSync(dir)) {
    const match = VERSION_FILE.exec(name);
    if (match?.[1]) versions.push(Number(match[1]));
  }
  return versions.sort((a, b) => a - b);
}

function isLink(value: unknown): value is SessionLink {
  if (!value || typeof value !== "object") return false;
  const link = value as Record<string, unknown>;
  return typeof link["label"] === "string" && typeof link["url"] === "string";
}

/**
 * Who a parsed file must belong to: one session (its own view), or a task (any author).
 * `reader` names the session in a corruption error.
 */
type TaskSnapshotOwnerCheck = { kind: "task"; owner: TaskDataOwner; reader: string };
type SnapshotOwnerCheck = { kind: "session"; sessionId: string } | TaskSnapshotOwnerCheck;

function parseSnapshot(text: string, check: SnapshotOwnerCheck, version: number): WorkSnapshot {
  const owner = check.kind === "session" ? check.sessionId : check.reader;
  const fail = (message: string): never => {
    throw new SnapshotCorruptError(owner, version, `Snapshot ${version} ${message}`);
  };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return fail("contains invalid JSON");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fail("is not an object");
  const value = raw as Record<string, unknown>;
  const nullableString = (field: string): boolean =>
    value[field] === null || typeof value[field] === "string";
  if (
    value["version"] !== version ||
    (check.kind === "session"
      ? value["sessionId"] !== check.sessionId
      : typeof value["sessionId"] !== "string" ||
        !SESSION_ID_PATTERN.test(value["sessionId"]) ||
        value["taskId"] !== check.owner.taskId ||
        value["project"] !== check.owner.project) ||
    typeof value["at"] !== "string" ||
    Number.isNaN(Date.parse(value["at"])) ||
    typeof value["project"] !== "string" ||
    typeof value["agent"] !== "string" ||
    !AGENTS.includes(value["agent"] as AgentName) ||
    !nullableString("model") ||
    !nullableString("branch") ||
    !nullableString("headSha") ||
    !(value["dirty"] === null || typeof value["dirty"] === "boolean") ||
    typeof value["todoRevision"] !== "string" ||
    !Array.isArray(value["links"]) ||
    !value["links"].every(isLink) ||
    typeof value["trigger"] !== "string" ||
    !TRIGGERS.includes(value["trigger"] as WorkSnapshotTrigger) ||
    typeof value["final"] !== "boolean" ||
    typeof value["content"] !== "string"
  ) {
    return fail("has invalid fields");
  }
  return value as unknown as WorkSnapshot;
}

function readVersion(dir: string, check: SnapshotOwnerCheck, version: number): WorkSnapshot {
  return parseSnapshot(readFileSync(join(dir, `${version}.json`), "utf8"), check, version);
}

function toMeta(snapshot: WorkSnapshot): WorkSnapshotMeta {
  const { content: _content, ...meta } = snapshot;
  return meta;
}

export interface TaskSnapshotMeta extends WorkSnapshotMeta {
  source: "task" | "session";
}

const taskSnapshotReadGate = createConcurrencyGate(4);
const TASK_SNAPSHOT_YIELD_INTERVAL = 16;

async function readPublishedTaskSnapshot<T>(
  dataDir: string,
  dir: string,
  check: TaskSnapshotOwnerCheck,
  version: number,
  project: (snapshot: WorkSnapshot) => T,
  allowMissing = false,
): Promise<T | undefined> {
  return taskSnapshotReadGate.run(async () => {
    const name = `${version}.json`;
    const corruptFile = () =>
      new SnapshotCorruptError(check.reader, version, `Snapshot ${version} is not a regular file`);
    const file = await open(
      join(dir, name),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    ).catch((error: NodeJS.ErrnoException) => {
      if (allowMissing && error.code === "ENOENT") return undefined;
      if (error.code === "ELOOP") throw corruptFile();
      throw error;
    });
    if (!file) return undefined;
    try {
      const canonical = await file.stat({ bigint: true });
      if (!canonical.isFile()) throw corruptFile();
      // Validate even unpublished bodies, so a malformed canonical file fails task history.
      const snapshot = parseSnapshot(await file.readFile("utf8"), check, version);
      const author = { id: snapshot.sessionId, project: check.owner.project };
      for (const location of ["live", "archived"] as const) {
        const witness = await lstat(join(snapshotDirAt(dataDir, author, location), name), {
          bigint: true,
        }).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return undefined;
          throw error;
        });
        if (witness?.isFile() && witness.dev === canonical.dev && witness.ino === canonical.ino) {
          return project(snapshot);
        }
      }
      return undefined;
    } finally {
      await file.close();
    }
  });
}

function compareTaskSnapshots(a: TaskSnapshotMeta, b: TaskSnapshotMeta): number {
  return (
    Date.parse(b.at) - Date.parse(a.at) ||
    Number(a.source === "session") - Number(b.source === "session") ||
    a.sessionId.localeCompare(b.sessionId) ||
    a.version - b.version
  );
}

export async function listTaskSnapshotsView(
  dataDir: string,
  owner: TaskDataOwner,
  members: readonly { session: SessionRecord; location: SnapshotLocation }[],
  limit: number,
): Promise<{ snapshots: TaskSnapshotMeta[]; truncated: boolean }> {
  const snapshots: TaskSnapshotMeta[] = [];
  let truncated = false;
  const retain = (meta: TaskSnapshotMeta) => {
    if (snapshots.length === limit) {
      truncated = true;
      const last = snapshots.at(-1);
      if (last === undefined || compareTaskSnapshots(meta, last) >= 0) return;
      snapshots.pop();
    }
    const index = snapshots.findIndex((entry) => compareTaskSnapshots(meta, entry) < 0);
    if (index === -1) snapshots.push(meta);
    else snapshots.splice(index, 0, meta);
  };
  const canonical = taskSnapshotDir(dataDir, owner);
  const check: TaskSnapshotOwnerCheck = {
    kind: "task",
    owner,
    reader: `${owner.project}/${owner.taskId}`,
  };
  // Capture names between the synchronous writer's link/rollback operations.
  for (const version of listVersions(canonical)) {
    const meta = await readPublishedTaskSnapshot(dataDir, canonical, check, version, toMeta);
    if (meta) retain({ ...meta, source: "task" });
  }
  const collectLegacy = async (
    session: SessionRecord,
    location: SnapshotLocation,
    archiveDir?: string,
  ) => {
    let dir = snapshotDirAt(dataDir, session, location);
    const check: SnapshotOwnerCheck = { kind: "session", sessionId: session.id };
    let versions = listVersions(dir);
    if (versions.length === 0 && archiveDir !== undefined) {
      dir = archiveDir;
      archiveDir = undefined;
      versions = listVersions(dir);
    }
    for (const version of versions) {
      try {
        const meta = await taskSnapshotReadGate.run(async () => {
          const name = `${version}.json`;
          const text = await readFile(join(dir, name), "utf8").catch(
            async (error: NodeJS.ErrnoException) => {
              if (error.code !== "ENOENT" || archiveDir === undefined) {
                throw error;
              }
              // Archiving can move a legacy member's whole directory between reads.
              const archivedText = await readFile(join(archiveDir, name), "utf8");
              dir = archiveDir;
              archiveDir = undefined;
              return archivedText;
            },
          );
          return toMeta(parseSnapshot(text, check, version));
        });
        retain({ ...meta, source: "session" });
      } catch (error) {
        if (
          error instanceof SnapshotCorruptError ||
          (error as NodeJS.ErrnoException).code === "ENOENT"
        ) {
          continue;
        }
        throw error;
      }
    }
  };

  const archivedIds = new Set(
    members.filter(({ location }) => location === "archived").map(({ session }) => session.id),
  );
  for (const { session, location } of members) {
    await collectLegacy(
      session,
      location,
      location === "live" && !archivedIds.has(session.id)
        ? snapshotDirAt(dataDir, session, "archived")
        : undefined,
    );
  }
  return { snapshots, truncated };
}

export interface SnapshotListQuery {
  order: "asc" | "desc";
  limit?: number;
  /** Exclusive upper version bound. */
  before?: number;
  /** Exclusive lower version bound. */
  after?: number;
}

const MAX_SNAPSHOT_LIST_LIMIT = 100;

function singleParam(params: URLSearchParams, key: string): string | undefined {
  const values = params.getAll(key);
  if (values.length > 1) throw new InvalidSnapshotRequestError(`${key} may be given once`);
  return values[0];
}

function integerParam(params: URLSearchParams, key: string, max?: number): number | undefined {
  const raw = singleParam(params, key);
  if (raw === undefined) return undefined;
  const value = /^[1-9][0-9]*$/.test(raw) ? Number(raw) : 0;
  if (!Number.isSafeInteger(value) || value < 1 || (max !== undefined && value > max)) {
    throw new InvalidSnapshotRequestError(
      `${key} must be a positive integer${max === undefined ? "" : ` up to ${max}`}`,
    );
  }
  return value;
}

/** Query of GET /sessions/:id/snapshots; no parameters means every version, oldest first. */
export function parseSnapshotListQuery(params: URLSearchParams): SnapshotListQuery {
  const order = singleParam(params, "order") ?? "asc";
  if (order !== "asc" && order !== "desc") {
    throw new InvalidSnapshotRequestError('order must be "asc" or "desc"');
  }
  const limit = integerParam(params, "limit", MAX_SNAPSHOT_LIST_LIMIT);
  const before = integerParam(params, "before");
  const after = integerParam(params, "after");
  return {
    order,
    ...(limit !== undefined ? { limit } : {}),
    ...(before !== undefined ? { before } : {}),
    ...(after !== undefined ? { after } : {}),
  };
}

const DEFAULT_TASK_SNAPSHOTS_LIMIT = 50;

/** Query of GET /tasks/:project/:taskId/snapshots: a limit only, newest first. */
export function parseTaskSnapshotsLimit(params: URLSearchParams): number {
  return integerParam(params, "limit", MAX_SNAPSHOT_LIST_LIMIT) ?? DEFAULT_TASK_SNAPSHOTS_LIMIT;
}

export function parseSnapshotIncludeDone(params: URLSearchParams): boolean {
  const raw = singleParam(params, "includeDone");
  if (raw !== undefined && raw !== "1")
    throw new InvalidSnapshotRequestError("includeDone must be 1");
  return raw === "1";
}

function snapshotListVersions(dir: string, query: SnapshotListQuery): number[] {
  const { before, after } = query;
  const versions = listVersions(dir).filter(
    (version) =>
      (before === undefined || version < before) && (after === undefined || version > after),
  );
  if (query.order === "desc") versions.reverse();
  return versions;
}

/** Session-owned versions in the requested range, ordered, first `limit`. */
export function listSnapshots(
  dataDir: string,
  session: SessionRecord,
  location: SnapshotLocation,
  query: SnapshotListQuery,
): WorkSnapshotMeta[] {
  const dir = snapshotDirAt(dataDir, session, location);
  const check: SnapshotOwnerCheck = { kind: "session", sessionId: session.id };
  return snapshotListVersions(dir, query)
    .slice(0, query.limit)
    .map((version) => toMeta(readVersion(dir, check, version)));
}

/** Undefined when the requested version (or any version for `latest`) does not exist. */
export function readSnapshot(
  dataDir: string,
  session: SessionRecord,
  version: number | "latest",
  location: SnapshotLocation,
): WorkSnapshot | undefined {
  const dir = snapshotDirAt(dataDir, session, location);
  const target = version === "latest" ? listVersions(dir).at(-1) : version;
  if (target === undefined || !existsSync(join(dir, `${target}.json`))) return undefined;
  return readVersion(dir, { kind: "session", sessionId: session.id }, target);
}

async function readPublishedTaskPage<T>(
  dataDir: string,
  check: TaskSnapshotOwnerCheck,
  query: SnapshotListQuery,
  project: (snapshot: WorkSnapshot) => T,
): Promise<T[]> {
  const dir = taskSnapshotDir(dataDir, check.owner);
  const entries: T[] = [];
  let inspected = 0;
  for (const version of snapshotListVersions(dir, query)) {
    const entry = await readPublishedTaskSnapshot(dataDir, dir, check, version, project);
    if (entry !== undefined) entries.push(entry);
    if (entries.length === query.limit) break;
    inspected += 1;
    if (inspected % TASK_SNAPSHOT_YIELD_INTERVAL === 0) await yieldToLoop();
  }
  return entries;
}

/** Session routes share only published task snapshots for marked sessions. */
export async function listRouteSnapshots(
  dataDir: string,
  session: SessionRecord,
  location: SnapshotLocation,
  query: SnapshotListQuery,
): Promise<WorkSnapshotMeta[]> {
  const owner = taskDataOwner(session);
  if (!owner) return listSnapshots(dataDir, session, location, query);
  return readPublishedTaskPage(dataDir, { kind: "task", owner, reader: session.id }, query, toMeta);
}

export async function readRouteSnapshot(
  dataDir: string,
  session: SessionRecord,
  version: number | "latest",
  location: SnapshotLocation,
): Promise<WorkSnapshot | undefined> {
  const owner = taskDataOwner(session);
  if (!owner) return readSnapshot(dataDir, session, version, location);
  const check: TaskSnapshotOwnerCheck = { kind: "task", owner, reader: session.id };
  const content = (snapshot: WorkSnapshot) => snapshot;
  if (version !== "latest") {
    return readPublishedTaskSnapshot(
      dataDir,
      taskSnapshotDir(dataDir, owner),
      check,
      version,
      content,
      true,
    );
  }
  const [latest] = await readPublishedTaskPage(
    dataDir,
    check,
    { order: "desc", limit: 1 },
    content,
  );
  return latest;
}

export interface WriteSnapshotInput {
  content: string;
  final: boolean;
}

export interface SnapshotWriteContext {
  maxBytes: number;
  branch: string | null;
  headSha: string | null;
  dirty: boolean | null;
  todoRevision: string;
  links: SessionLink[];
}

export function writeSnapshot(
  dataDir: string,
  session: SessionRecord,
  input: WriteSnapshotInput,
  context: SnapshotWriteContext,
): WorkSnapshotMeta {
  const actualBytes = Buffer.byteLength(input.content, "utf8");
  if (actualBytes > context.maxBytes) {
    throw new SnapshotTooLargeError(context.maxBytes, actualBytes, session.project);
  }
  const ownDir = snapshotDir(dataDir, session.id, session.project);
  const owner = taskDataOwner(session);
  const dir = owner ? taskSnapshotDir(dataDir, owner) : ownDir;
  mkdirSync(dir, { recursive: true });
  if (owner) mkdirSync(ownDir, { recursive: true });
  const version = (listVersions(dir).at(-1) ?? 0) + 1;
  const snapshot: WorkSnapshot = {
    version,
    at: new Date().toISOString(),
    sessionId: session.id,
    ...(owner ? { taskId: owner.taskId } : {}),
    project: session.project,
    agent: session.agent,
    model: session.model ?? null,
    branch: context.branch,
    headSha: context.headSha,
    dirty: context.dirty,
    todoRevision: context.todoRevision,
    links: context.links,
    trigger: input.final ? "final" : "manual",
    final: input.final,
    content: input.content,
  };
  const tmp = join(dir, `.${version}.json.tmp.${process.pid}.${randomUUID()}`);
  const canonical = join(dir, `${version}.json`);
  try {
    const descriptor = openSync(tmp, "wx", 0o600);
    try {
      const data = Buffer.from(JSON.stringify(snapshot), "utf8");
      let offset = 0;
      while (offset < data.length) {
        const written = writeSync(descriptor, data, offset);
        if (written === 0) throw new Error("Snapshot write made no progress");
        offset += written;
      }
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    try {
      linkSync(tmp, canonical);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw new SnapshotConflictError(`Snapshot version ${version} already exists`);
      }
      throw error;
    }
    if (owner) {
      try {
        linkSync(tmp, join(ownDir, `${version}.json`));
      } catch (error) {
        unlinkSync(canonical);
        throw error;
      }
    }
  } finally {
    try {
      unlinkSync(tmp);
    } catch {
      // tmp may not exist when open failed
    }
  }
  return toMeta(snapshot);
}

/**
 * True when the gate blocks: no snapshot (final one for "final") exists since the
 * last ToDo change. Scans newest first and stops at the first older revision.
 */
export function snapshotGateBlock(
  dataDir: string,
  session: SessionRecord,
  todoRevision: string,
  require: "final" | "any",
): boolean {
  const dir = snapshotDir(dataDir, session.id, session.project);
  for (const version of listVersions(dir).reverse()) {
    const snapshot = readVersion(dir, { kind: "session", sessionId: session.id }, version);
    if (snapshot.todoRevision !== todoRevision) return true;
    if (require === "any" || snapshot.final) return false;
  }
  return true;
}
