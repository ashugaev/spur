import { Buffer } from "node:buffer";
import { createHash, timingSafeEqual } from "node:crypto";
import {
  constants,
  closeSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  queueAttempt,
  queueProject,
  queueSpawnSnapshot,
  TASK_DISPATCH_BIRTH_PREFIX,
} from "./task-queue-store.js";
import type { TaskTransaction } from "./task-store.js";
import type { SessionRecord } from "./types.js";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const registry = z
  .object({
    principals: z
      .array(
        z
          .object({
            id,
            verifier: digest,
            projects: z.record(id, z.enum(["member", "project-operator"])),
          })
          .strict(),
      )
      .max(10_000),
  })
  .strict()
  .refine(
    ({ principals }) =>
      new Set(principals.map(({ id }) => id)).size === principals.length &&
      new Set(principals.map(({ verifier }) => verifier)).size === principals.length,
  );

type Principal = z.infer<typeof registry>["principals"][number];
export const TASK_ACCESS_ENV = "SPUR_TASK_ACCESS_TOKEN";
const grantFile = /^([0-9a-f-]{36})\.([0-9a-f]{32})(?:\.(unused|retired))?$/;
export interface TaskGrantRetirement {
  runId: string;
  launchId: string;
  kind: "unused" | "retired";
}
export type TaskActor =
  | { kind: "operator"; id: string }
  | { kind: "member"; id: string }
  | { kind: "worker"; runId: string; root: string };

type TaskGrantSession = Pick<
  SessionRecord,
  "project" | "taskId" | "status" | "agentLaunchId" | "handoffIdempotency" | "triggerBirthKey"
> & { spawnIntent?: Pick<NonNullable<SessionRecord["spawnIntent"]>, "phase"> };

export function taskTokenVerifier(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function taskGrantDirectory(dataDir: string): string {
  const directory = join(dataDir, "task-grant-launch");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = lstatSync(directory);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)
    throw new Error("Task grant launch directory must be private and owned by the daemon");
  return directory;
}

function syncGrantDirectory(path: string): void {
  const descriptor = openSync(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function retirementPath(dataDir: string, { runId, launchId, kind }: TaskGrantRetirement): string {
  const name = `${runId}.${launchId}.${kind}`;
  if (!grantFile.test(name)) throw new Error("Invalid task grant retirement");
  return join(taskGrantDirectory(dataDir), name);
}

/** Competes with the pane's unlink of the same source pathname. */
export function claimUnusedTaskLaunch(dataDir: string, runId: string, launchId: string): boolean {
  const marker = retirementPath(dataDir, { runId, launchId, kind: "unused" });
  try {
    renameSync(marker.slice(0, -".unused".length), marker);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  return true;
}

export function recoverTaskGrantFiles(
  dataDir: string,
  enqueue: (retirement: TaskGrantRetirement) => void,
  claimPending: boolean,
): void {
  for (const name of readdirSync(taskGrantDirectory(dataDir))) {
    const parsed = grantFile.exec(name);
    if (!parsed?.[1] || !parsed[2]) continue;
    const retirement: TaskGrantRetirement = {
      runId: parsed[1],
      launchId: parsed[2],
      kind: parsed[3] === "retired" ? "retired" : "unused",
    };
    if (
      parsed[3] ||
      (claimPending && claimUnusedTaskLaunch(dataDir, retirement.runId, retirement.launchId))
    )
      enqueue(retirement);
  }
}

export function persistTaskGrantRetirement(dataDir: string, retirement: TaskGrantRetirement): void {
  const marker = retirementPath(dataDir, retirement);
  const descriptor = openSync(
    marker,
    constants.O_WRONLY |
      constants.O_NOFOLLOW |
      (retirement.kind === "retired" ? constants.O_CREAT : 0),
    0o600,
  );
  try {
    const info = fstatSync(descriptor);
    if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)
      throw new Error("Task grant retirement marker must be private and owned by the daemon");
    ftruncateSync(descriptor, 0);
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  syncGrantDirectory(marker);
}

export function removeTaskGrantRetirement(dataDir: string, retirement: TaskGrantRetirement): void {
  try {
    unlinkSync(retirementPath(dataDir, retirement));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function matchesVerifier(token: string, verifier: string): boolean {
  return timingSafeEqual(
    Buffer.from(taskTokenVerifier(token), "hex"),
    Buffer.from(verifier, "hex"),
  );
}

function readRegistry(dataDir: string): readonly Principal[] {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(
      join(dataDir, "task-principals.json"),
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    const metadata = fstatSync(descriptor);
    if (
      !metadata.isFile() ||
      metadata.uid !== process.getuid?.() ||
      (metadata.mode & 0o077) !== 0 ||
      metadata.size > 4_194_304
    )
      return [];
    return registry.parse(JSON.parse(readFileSync(descriptor, "utf8"))).principals;
  } catch {
    return [];
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

/** Load the owner-only registry once per daemon generation. Invalid provisioning fails closed. */
export class TaskAuthority {
  private readonly principals = new Map<string, readonly Principal[]>();

  constructor(
    private readonly dataDir: () => string,
    private readonly readSession: (sessionId: string) => TaskGrantSession | null,
  ) {}

  private roster(): readonly Principal[] {
    const dataDir = this.dataDir();
    const existing = this.principals.get(dataDir);
    if (existing) return existing;
    const entries = readRegistry(dataDir);
    this.principals.set(dataDir, entries);
    return entries;
  }

  isMember(project: string, principalId: string): boolean {
    return this.roster().some(
      (principal) => principal.id === principalId && Object.hasOwn(principal.projects, project),
    );
  }

  isOperator(project: string, principalId: string): boolean {
    return this.roster().some(
      (principal) =>
        principal.id === principalId && principal.projects[project] === "project-operator",
    );
  }

  protected(tx: TaskTransaction, project: string): boolean {
    return queueProject(tx, project).protected;
  }

  resolve(
    tx: TaskTransaction,
    project: string,
    taskId: string | undefined,
    header: string | undefined,
  ): TaskActor | null {
    if (!header?.startsWith("Bearer ") || header.length > 256) return null;
    const token = header.slice(7);
    if (!/^[a-zA-Z0-9_.-]{32,249}$/.test(token)) return null;
    const worker = /^task-worker\.([0-9a-f-]{36})\.[a-zA-Z0-9_-]{43}$/.exec(token);
    if (worker?.[1]) return this.resolveWorker(tx, project, taskId, worker[1], token);
    for (const principal of this.roster()) {
      const role = Object.hasOwn(principal.projects, project)
        ? principal.projects[project]
        : undefined;
      if (role === undefined || !matchesVerifier(token, principal.verifier)) continue;
      return { kind: role === "project-operator" ? "operator" : "member", id: principal.id };
    }
    return null;
  }

  private resolveWorker(
    tx: TaskTransaction,
    project: string,
    taskId: string | undefined,
    runId: string,
    token: string,
  ): TaskActor | null {
    const attempt = queueAttempt(tx, runId);
    if (
      attempt?.state !== "owned" ||
      attempt.project !== project ||
      attempt.taskId !== taskId ||
      !attempt.sessionId ||
      !attempt.grantLaunch ||
      attempt.originalLaunch !== attempt.grantLaunch ||
      !attempt.grantVerifier ||
      !matchesVerifier(token, attempt.grantVerifier)
    )
      return null;
    const session = this.readSession(attempt.sessionId);
    if (
      session?.project !== project ||
      session.taskId !== taskId ||
      (session.status !== "running" &&
        !(session.status === "spawning" && session.spawnIntent?.phase === "launching")) ||
      session.triggerBirthKey !== `${TASK_DISPATCH_BIRTH_PREFIX}${runId}` ||
      session.agentLaunchId !== attempt.grantLaunch ||
      session.handoffIdempotency !== undefined
    )
      return null;
    const snapshot = queueSpawnSnapshot(tx, runId);
    const live = tx.getAgent(project, attempt.agentId);
    const owner = tx.db
      .prepare("SELECT owner FROM task_queue_attempts WHERE run_id = ?")
      .get(runId)?.owner;
    if (
      !snapshot ||
      snapshot.agent.readOnly ||
      !live ||
      !isDeepStrictEqual(live, snapshot.agent) ||
      typeof owner !== "string" ||
      !this.isOperator(project, owner)
    )
      return null;
    return { kind: "worker", runId, root: attempt.root };
  }
}
