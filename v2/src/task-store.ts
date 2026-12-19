import { Buffer } from "node:buffer";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

type Task = {
  projectId: string;
  id: string;
  revision: number;
  title: string;
};

type TaskWriteResult = { status: "ok"; task: Task } | { status: "conflict" };
type TaskRow = Pick<Task, "revision"> & Record<"projectId" | "id" | "title", Uint8Array>;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tasks (
  project_id TEXT NOT NULL,
  id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  title TEXT NOT NULL,
  PRIMARY KEY (project_id, id)
);
`;
// Node 22 truncates TEXT results at embedded NULs. Read the complete UTF-8 bytes.
const TASK_COLUMNS =
  "CAST(project_id AS BLOB) AS projectId, CAST(id AS BLOB) AS id, revision, CAST(title AS BLOB) AS title";
const SQLITE_BUSY = 5;

function rowToTask(row: TaskRow): Task {
  return {
    projectId: Buffer.from(row.projectId).toString("utf8"),
    id: Buffer.from(row.id).toString("utf8"),
    revision: row.revision,
    title: Buffer.from(row.title).toString("utf8"),
  };
}

export class TaskStoreBusyError extends Error {
  readonly code = "SQLITE_BUSY";

  constructor(cause: Error) {
    super("Task store is busy", { cause });
    this.name = "TaskStoreBusyError";
  }
}

function withBusyError<T>(operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    // Node exposes the numeric SQLite result. The low byte is the primary code.
    if (
      error instanceof Error &&
      "errcode" in error &&
      typeof error.errcode === "number" &&
      (error.errcode & 0xff) === SQLITE_BUSY
    ) {
      throw new TaskStoreBusyError(error);
    }
    throw error;
  }
}

/** Stores tasks under an existing data directory. The caller supplies the authorized project. */
export class TaskStore {
  private readonly db: DatabaseSync;

  constructor(dataDir: string) {
    this.db = withBusyError(() => {
      const db = new DatabaseSync(join(dataDir, "tasks.sqlite"));
      try {
        db.exec("PRAGMA busy_timeout = 0");
        if (db.prepare("PRAGMA journal_mode = WAL").get()?.journal_mode !== "wal") {
          throw new Error("Task store requires WAL journal mode");
        }
        db.exec("PRAGMA synchronous = FULL");
        db.exec(SCHEMA);
        return db;
      } catch (error) {
        db.close();
        throw error;
      }
    });
  }

  create(projectId: string, id: string, title: string): TaskWriteResult {
    return this.write(
      `INSERT INTO tasks (project_id, id, revision, title) VALUES (?, ?, 1, ?)
       ON CONFLICT (project_id, id) DO NOTHING RETURNING ${TASK_COLUMNS}`,
      projectId,
      id,
      title,
    );
  }

  get(projectId: string, id: string): Task | null {
    return withBusyError(() => {
      const row = this.db
        .prepare(`SELECT ${TASK_COLUMNS} FROM tasks WHERE project_id = ? AND id = ?`)
        .get(projectId, id) as TaskRow | undefined;
      return row ? rowToTask(row) : null;
    });
  }

  update(projectId: string, id: string, expectedRevision: number, title: string): TaskWriteResult {
    return this.write(
      `UPDATE tasks SET title = ?, revision = revision + 1
       WHERE project_id = ? AND id = ? AND revision = ? RETURNING ${TASK_COLUMNS}`,
      title,
      projectId,
      id,
      expectedRevision,
    );
  }

  close(): void {
    this.db.close();
  }

  private write(sql: string, ...parameters: (string | number)[]): TaskWriteResult {
    return withBusyError(() => {
      // Exhaust RETURNING so SQLite finishes the implicit commit before success.
      const [row] = this.db.prepare(sql).all(...parameters) as TaskRow[];
      return row ? { status: "ok", task: rowToTask(row) } : { status: "conflict" };
    });
  }
}
