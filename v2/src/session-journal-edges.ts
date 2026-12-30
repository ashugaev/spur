import { Buffer } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { opendir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { workspaceIdOf } from "./session-desk.js";
import {
  isSessionRecordPathPart,
  lstatPresent,
  withSessionRecordLock,
  type SessionRecordKey,
} from "./session-record-lock.js";
import { TASK_ID_PATTERN } from "./task-id.js";
import type { TaskSessionJournalEvent } from "./task-store.js";
import { isTerminalSessionStatus, SESSION_STATUSES, type SessionRecord } from "./types.js";

type JournalEdgeEvent =
  | Extract<TaskSessionJournalEvent, { kind: "session_left" }>
  | {
      kind: "session_joined";
      sessionId: string;
      details: { workspaceId: string; reason: "reopened" };
    };

interface DirectoryIdentity {
  dev: string;
  ino: string;
}

interface EdgeDescriptor {
  version: 1;
  uuid: string;
  ordinal: number;
  project: string;
  taskId: string;
  at: string;
  directory: DirectoryIdentity;
  stage: DirectoryIdentity & { digest: string };
  event: JournalEdgeEvent;
}

export interface PendingSessionJournalEdge {
  descriptor: EdgeDescriptor;
  path: string;
}

const PREFIX = ".task-edge-";
const UUID = "[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}";
const EDGE_NAME = new RegExp(`^${PREFIX}([a-f0-9]{64})-([0-9]{16})-(${UUID})\\.edge$`);
const MAX_DESCRIPTOR_BYTES = 8192;

function sessionHash(id: string): string {
  return createHash("sha256").update(id).digest("hex");
}

function edgeFileName(id: string, ordinal: number, uuid: string): string {
  return `${PREFIX}${sessionHash(id)}-${String(ordinal).padStart(16, "0")}-${uuid}.edge`;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDate(value: unknown): value is string {
  return (
    typeof value === "string" &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value
  );
}

function isIdentity(value: unknown): value is DirectoryIdentity {
  return (
    isObject(value) &&
    typeof value.dev === "string" &&
    /^\d+$/.test(value.dev) &&
    typeof value.ino === "string" &&
    /^\d+$/.test(value.ino)
  );
}

function isStageIdentity(value: unknown): value is EdgeDescriptor["stage"] {
  return (
    isObject(value) &&
    typeof value.digest === "string" &&
    /^[a-f0-9]{64}$/.test(value.digest) &&
    isIdentity(value)
  );
}

function isEvent(value: unknown): value is JournalEdgeEvent {
  if (
    !isObject(value) ||
    typeof value.sessionId !== "string" ||
    !isSessionRecordPathPart(value.sessionId) ||
    !isObject(value.details)
  ) {
    return false;
  }
  if (value.kind === "session_left") {
    return value.details.status === "completed" || value.details.status === "killed";
  }
  return (
    value.kind === "session_joined" &&
    value.details.reason === "reopened" &&
    typeof value.details.workspaceId === "string"
  );
}

function parseDescriptor(text: string, path: string): EdgeDescriptor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (error) {
    throw new Error("Invalid session journal edge JSON", { cause: error });
  }
  if (
    !isObject(parsed) ||
    parsed.version !== 1 ||
    typeof parsed.uuid !== "string" ||
    typeof parsed.ordinal !== "number" ||
    !Number.isSafeInteger(parsed.ordinal) ||
    parsed.ordinal <= 0 ||
    typeof parsed.project !== "string" ||
    !isSessionRecordPathPart(parsed.project) ||
    parsed.project !== basename(dirname(path)) ||
    typeof parsed.taskId !== "string" ||
    !TASK_ID_PATTERN.test(parsed.taskId) ||
    !isDate(parsed.at) ||
    !isIdentity(parsed.directory) ||
    !isStageIdentity(parsed.stage) ||
    !isEvent(parsed.event) ||
    !EDGE_NAME.test(basename(path)) ||
    basename(path) !== edgeFileName(parsed.event.sessionId, parsed.ordinal, parsed.uuid)
  ) {
    throw new Error("Invalid session journal edge identity");
  }
  // Project only the public fields of the validated event.
  const { sessionId, kind, details } = parsed.event;
  const event: JournalEdgeEvent =
    kind === "session_left"
      ? { sessionId, kind, details: { status: details.status } }
      : { sessionId, kind, details: { workspaceId: details.workspaceId, reason: "reopened" } };
  return {
    version: parsed.version,
    uuid: parsed.uuid,
    ordinal: parsed.ordinal,
    project: parsed.project,
    taskId: parsed.taskId,
    at: parsed.at,
    directory: parsed.directory,
    stage: parsed.stage,
    event,
  };
}

function readDescriptor(path: string): EdgeDescriptor {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_DESCRIPTOR_BYTES) {
      throw new Error("Invalid session journal edge file");
    }
    return parseDescriptor(readFileSync(fd, "utf8"), path);
  } finally {
    closeSync(fd);
  }
}

function sameIdentity(left: DirectoryIdentity, right: DirectoryIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function directoryIdentity(stat: { dev: bigint; ino: bigint }): DirectoryIdentity {
  return { dev: String(stat.dev), ino: String(stat.ino) };
}

function withProjectDirectory<T>(
  dir: string,
  use: (identity: DirectoryIdentity, sync: () => void) => T,
): T {
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(fd, { bigint: true });
    const identity = directoryIdentity(opened);
    const verify = () => {
      const current = lstatSync(dir, { bigint: true });
      if (
        !opened.isDirectory() ||
        !current.isDirectory() ||
        !sameIdentity(identity, directoryIdentity(current)) ||
        realpathSync(dir) !== dir
      ) {
        throw new Error("Session journal project directory changed");
      }
    };
    verify();
    return use(identity, () => {
      verify();
      fsyncSync(fd);
      verify();
    });
  } finally {
    closeSync(fd);
  }
}

function edgeNames(dir: string, id: string): string[] {
  const prefix = `${PREFIX}${sessionHash(id)}-`;
  return readdirSync(dir)
    .filter((name) => name.startsWith(prefix) && name.endsWith(".edge"))
    .sort();
}

function stagePath(path: string): string {
  return `${path}.stage`;
}

function stageDigest(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

function verifyAbandonedStage(path: string, expected: EdgeDescriptor["stage"]): void {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (
      !stat.isFile() ||
      stat.nlink !== 1n ||
      !sameIdentity(expected, directoryIdentity(stat)) ||
      stageDigest(readFileSync(fd)) !== expected.digest
    ) {
      throw new Error("Invalid session journal stage file");
    }
  } finally {
    closeSync(fd);
  }
}

/** Classify only adjacent, proven persisted states. Ordinary spawn joins use their own writer. */
export function sessionJournalEdge(
  previous: SessionRecord | null,
  next: SessionRecord,
): JournalEdgeEvent | undefined {
  if (
    !previous ||
    previous.id !== next.id ||
    previous.project !== next.project ||
    !next.taskId ||
    !TASK_ID_PATTERN.test(next.taskId) ||
    !SESSION_STATUSES.includes(previous.status) ||
    !SESSION_STATUSES.includes(next.status)
  ) {
    return;
  }
  const wasTerminal = isTerminalSessionStatus(previous.status);
  if (isTerminalSessionStatus(next.status)) {
    if (!wasTerminal) {
      return { kind: "session_left", sessionId: next.id, details: { status: next.status } };
    }
  } else if (wasTerminal) {
    return {
      kind: "session_joined",
      sessionId: next.id,
      details: { workspaceId: workspaceIdOf(next), reason: "reopened" },
    };
  }
}

/** Called under the record lock. The live JSON and its stage share a directory. */
export function writeSessionWithJournalEdge(
  path: string,
  record: SessionRecord & { taskId: string },
  event: JournalEdgeEvent,
): void {
  const dir = dirname(path);
  withProjectDirectory(dir, (directory, sync) => {
    const names = edgeNames(dir, record.id);
    const newest = names.at(-1);
    const previousOrdinal = newest ? Number(EDGE_NAME.exec(newest)?.[2]) : 0;
    const ordinal = previousOrdinal + 1;
    if (!Number.isSafeInteger(ordinal)) throw new Error("Invalid session journal edge ordinal");
    const uuid = randomUUID();
    const at = new Date().toISOString();
    const edge = join(dir, edgeFileName(record.id, ordinal, uuid));
    const stage = stagePath(edge);
    const pending = `${edge}.pending`;
    const stagedBody = JSON.stringify(record, null, 2) + "\n";
    const fd = openSync(stage, "wx", 0o600);
    let staged: EdgeDescriptor["stage"];
    try {
      writeFileSync(fd, stagedBody);
      fsyncSync(fd);
      staged = {
        ...directoryIdentity(fstatSync(fd, { bigint: true })),
        digest: stageDigest(stagedBody),
      };
    } finally {
      closeSync(fd);
    }
    const descriptor: EdgeDescriptor = {
      version: 1,
      uuid,
      ordinal,
      project: record.project,
      taskId: record.taskId,
      at,
      directory,
      stage: staged,
      event,
    };
    const body = JSON.stringify(descriptor);
    if (Buffer.byteLength(body) > MAX_DESCRIPTOR_BYTES) {
      throw new Error("Session journal edge descriptor is too large");
    }
    sync();
    writeFileSync(pending, body, { flag: "wx", mode: 0o600, flush: true });
    renameSync(pending, edge);
    sync();
    // Apply the same mode as writeJsonFile to the promoted inode.
    const promoted = openSync(stage, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      fchmodSync(promoted, 0o666 & ~process.umask());
      fsyncSync(promoted);
    } finally {
      closeSync(promoted);
    }
    renameSync(stage, path);
    sync();
  });
}

function readInDirectory(path: string, directory: DirectoryIdentity): EdgeDescriptor {
  const descriptor = readDescriptor(path);
  if (!sameIdentity(descriptor.directory, directory)) {
    throw new Error("Session journal edge belongs to another project directory");
  }
  return descriptor;
}

/** Select only the oldest edge. An extant stage is never installed by recovery. */
export function selectSessionJournalEdge(
  dataDir: string,
  key: SessionRecordKey,
): PendingSessionJournalEdge | null {
  const dir = join(realpathSync(dataDir), "sessions", key.project);
  if (!lstatPresent(dir)) return null;
  return withSessionRecordLock(dataDir, key, 0, () =>
    withProjectDirectory(dir, (directory, sync) => {
      const oldest = edgeNames(dir, key.id)[0];
      if (!oldest) return null;
      const path = join(dir, oldest);
      const descriptor = readInDirectory(path, directory);
      if (descriptor.event.sessionId !== key.id) {
        throw new Error("Session journal edge belongs to another session");
      }
      const stage = stagePath(path);
      if (lstatPresent(stage)) {
        verifyAbandonedStage(stage, descriptor.stage);
        unlinkSync(path);
        sync();
        unlinkSync(stage);
        sync();
        return null;
      }
      sync();
      return { descriptor, path };
    }),
  );
}

/** Acknowledge only the exact descriptor that the caller committed to SQLite. */
export function acknowledgeSessionJournalEdge(
  dataDir: string,
  { descriptor, path }: PendingSessionJournalEdge,
): void {
  const key = { project: descriptor.project, id: descriptor.event.sessionId };
  withSessionRecordLock(dataDir, key, 0, () => {
    if (!lstatPresent(path)) return;
    withProjectDirectory(dirname(path), (directory, sync) => {
      const actual = readInDirectory(path, directory);
      if (!isDeepStrictEqual(actual, descriptor) || lstatPresent(stagePath(path))) {
        throw new Error("Session journal edge changed before acknowledgement");
      }
      unlinkSync(path);
      sync();
    });
  });
}

/** Stream discovery independent of metadata files, indexes and archive location. */
export async function* scanSessionJournalEdges(
  dataDir: string,
): AsyncGenerator<SessionRecordKey | null> {
  const root = join(realpathSync(dataDir), "sessions");
  if (!lstatPresent(root)) return;
  for await (const project of await opendir(root)) {
    yield null;
    if (!project.isDirectory() || !isSessionRecordPathPart(project.name)) continue;
    const dir = join(root, project.name);
    if (!lstatPresent(dir)?.isDirectory()) continue;
    for await (const entry of await opendir(dir)) {
      const path = join(dir, entry.name);
      if (!EDGE_NAME.test(entry.name)) {
        yield null;
        continue;
      }
      let descriptor: EdgeDescriptor | undefined;
      try {
        descriptor = readDescriptor(path);
      } catch {
        // A malformed leaf stays on disk. It still blocks its session's later ordinals.
      }
      yield descriptor ? { project: descriptor.project, id: descriptor.event.sessionId } : null;
    }
  }
}
