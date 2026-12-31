import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { TASK_ID_PATTERN } from "./task-id.js";
import type { SessionRecord } from "./types.js";

/** Value of SessionRecord.taskDataVersion on sessions that keep their data on the task. */
export const TASK_DATA_VERSION = 1;

const PROJECT_SEGMENT = /^[A-Za-z0-9_-]+$/;

export interface TaskDataOwner {
  project: string;
  taskId: string;
}

/**
 * Where a session keeps snapshots, ToDo events and task memory: the task for a marked session,
 * null for older records (their taskId says nothing about storage), which use session paths.
 */
export function taskDataOwner(
  session: Pick<SessionRecord, "id" | "project" | "taskId" | "taskDataVersion">,
): TaskDataOwner | null {
  if (session.taskDataVersion !== TASK_DATA_VERSION) return null;
  if (!session.taskId) {
    throw new Error(`Session ${session.id} has task data but no task id`);
  }
  return { project: session.project, taskId: session.taskId };
}

/** Single owner of the on-disk layout: <dataDir>/tasks/<project>/<taskId>/... */
export function taskDir(dataDir: string, owner: TaskDataOwner): string {
  if (!PROJECT_SEGMENT.test(owner.project) || !TASK_ID_PATTERN.test(owner.taskId)) {
    throw new Error(`Invalid task data owner: ${owner.project}/${owner.taskId}`);
  }
  return join(dataDir, "tasks", owner.project, owner.taskId);
}

export function taskSnapshotDir(dataDir: string, owner: TaskDataOwner): string {
  return join(taskDir(dataDir, owner), "snapshots");
}

export function taskTodoPath(dataDir: string, owner: TaskDataOwner): string {
  return join(taskDir(dataDir, owner), "todo.jsonl");
}

export function taskMemoryDir(dataDir: string, owner: TaskDataOwner): string {
  return join(taskDir(dataDir, owner), "memory");
}

export const MAX_TASK_KNOWLEDGE_BYTES = 65_536;
const knowledgeFile = /^([1-9][0-9]*)\.json$/;
const knowledgeSchema = z.object({
  revision: z.number().int().positive(),
  at: z.iso.datetime(),
  sessionId: z.string().nullable(),
  content: z.string(),
});

export interface TaskKnowledge {
  project: string;
  taskId: string;
  revision: number;
  at: string | null;
  sessionId: string | null;
  content: string;
}

function knowledgeDir(dataDir: string, owner: TaskDataOwner): string {
  return join(taskDir(dataDir, owner), "knowledge");
}

function knowledgeRevision(dir: string): number {
  if (!existsSync(dir)) return 0;
  let revision = 0;
  for (const name of readdirSync(dir)) {
    const candidate = Number(knowledgeFile.exec(name)?.[1]);
    if (Number.isSafeInteger(candidate)) revision = Math.max(revision, candidate);
  }
  return revision;
}

export function readKnowledge(
  dataDir: string,
  owner: TaskDataOwner,
  revision?: number,
): TaskKnowledge | null {
  const dir = knowledgeDir(dataDir, owner);
  const selected = revision ?? knowledgeRevision(dir);
  if (selected === 0) return { ...owner, revision: 0, at: null, sessionId: null, content: "" };
  let raw: string;
  try {
    raw = readFileSync(join(dir, `${selected}.json`), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Invalid task knowledge JSON at revision ${selected}`);
  }
  const result = knowledgeSchema.safeParse(parsed);
  if (!result.success || result.data.revision !== selected) {
    throw new Error(`Invalid task knowledge at revision ${selected}`);
  }
  return { ...owner, ...result.data };
}

export function writeKnowledge(
  dataDir: string,
  owner: TaskDataOwner,
  input: { expectedRevision: number; content: string; sessionId?: string | undefined },
): { knowledge: TaskKnowledge } | { conflict: number } {
  const dir = knowledgeDir(dataDir, owner);
  const current = knowledgeRevision(dir);
  if (current !== input.expectedRevision) return { conflict: current };
  const revision = current + 1;
  if (!Number.isSafeInteger(revision)) throw new Error("Task knowledge revision range exhausted");
  const entry = {
    revision,
    at: new Date().toISOString(),
    sessionId: input.sessionId ?? null,
    content: input.content,
  };
  mkdirSync(dir, { recursive: true });
  const temp = join(dir, `.${revision}.${randomUUID()}.tmp`);
  const descriptor = openSync(temp, "wx", 0o600);
  try {
    try {
      writeFileSync(descriptor, JSON.stringify(entry));
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    try {
      linkSync(temp, join(dir, `${revision}.json`));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST")
        return { conflict: knowledgeRevision(dir) };
      throw error;
    }
    return { knowledge: { ...owner, ...entry } };
  } finally {
    rmSync(temp, { force: true });
  }
}
