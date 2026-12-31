import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync, type Stats } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import type * as sqlite from "node:sqlite";

const require = createRequire(import.meta.url);
const SQLITE_BUSY = 5;
const RECORD_LOCK_VERSION = 1;
const sleepWord = new Int32Array(new SharedArrayBuffer(4));

export const SESSION_RECORD_WRITE_WAIT_MS = 100;

export interface SessionRecordKey {
  project: string;
  id: string;
}

export function isSessionRecordPathPart(value: string): boolean {
  return value.length > 0 && value !== "." && value !== ".." && !/[/\\\0]/.test(value);
}

function errorCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

export function lstatPresent(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (error) {
    if (errorCode(error, "ENOENT")) return null;
    throw error;
  }
}

export class SessionRecordBusyError extends Error {
  constructor(key: SessionRecordKey, cause: unknown) {
    super(`Session record busy: ${key.project}/${key.id}`, { cause });
  }
}

/** The lock file stays in place across writer restarts and archive moves. */
export function withSessionRecordLock<T>(
  dataDir: string,
  key: SessionRecordKey,
  waitMs: number,
  operation: () => T,
): T {
  if (!isSessionRecordPathPart(key.project) || !isSessionRecordPathPart(key.id)) {
    throw new Error("Invalid session record lock identity");
  }
  const deadline = performance.now() + waitMs;
  const { DatabaseSync } = require("node:sqlite") as typeof sqlite;
  mkdirSync(dataDir, { recursive: true });
  const root = realpathSync(dataDir);
  const dir = join(root, ".session-record-locks");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw new Error("Invalid session record lock directory");
  const name = createHash("sha256")
    .update(JSON.stringify([key.project, key.id]))
    .digest("hex");
  const path = join(dir, `${name}.sqlite`);
  const existing = lstatPresent(path);
  if (existing && (!existing.isFile() || existing.nlink !== 1)) {
    throw new Error("Invalid session record lock file");
  }
  const acquire = <R>(step: () => R): R => {
    for (;;) {
      try {
        return step();
      } catch (error) {
        if (
          !(error instanceof Error) ||
          !("errcode" in error) ||
          typeof error.errcode !== "number" ||
          (error.errcode & 0xff) !== SQLITE_BUSY
        ) {
          throw error;
        }
        const left = deadline - performance.now();
        if (left <= 0) throw new SessionRecordBusyError(key, error);
        Atomics.wait(sleepWord, 0, 0, Math.min(5, left));
      }
    }
  };
  const db = acquire(() => new DatabaseSync(path));
  try {
    db.exec("PRAGMA busy_timeout = 0");
    acquire(() => db.exec("BEGIN IMMEDIATE"));
    if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "delete") {
      throw new Error("Invalid session record lock journal mode");
    }
    const version = db.prepare("PRAGMA user_version").get()?.user_version;
    if (version === 0) {
      db.exec(`PRAGMA user_version = ${RECORD_LOCK_VERSION}`);
      acquire(() => db.exec("COMMIT"));
      acquire(() => db.exec("BEGIN IMMEDIATE"));
    } else if (version !== RECORD_LOCK_VERSION) {
      throw new Error("Unsupported session record lock version");
    }
    return operation();
  } finally {
    db.close();
  }
}
