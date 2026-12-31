import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { isEvictableArtifact } from "./artifact-retention.js";
import {
  deleteSessionArtifactById,
  isPlainDeskArtifactRoot,
  listTaskCleanupRootProvenance,
  readSessionArtifact,
  sessionArtifactsDir,
} from "./session-artifacts.js";
import {
  dueTaskDesks,
  taskDeskIds,
  taskOwnsDeskRoot,
  TASK_RETENTION_DAY_MS,
  type TaskDeskCursor,
} from "./session-tasks.js";
import type { TaskTransaction } from "./task-store.js";
import { DEFAULT_TASK_STATUSES, TaskError, taskNotFoundError, transactTasks } from "./tasks.js";

const MANUAL_FILE_LIMIT = 100;
const SWEEP_DESK_LIMIT = 20;
const NO_STARTUP_IDS: ReadonlySet<string> = new Set();

export const taskCleanupSchema = z
  .object({
    apply: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  })
  .strict();

type TaskTarget = Omit<TaskDeskCursor, "deskId">;
interface ArchiveGeneration {
  taskRevision: number;
  statusSetRevision: number;
  archivedAtMs: number;
  retentionDays: number | null;
}
interface CleanupFile {
  deskId: string;
  artifactId: string;
  bytes: number;
}
interface FileIdentity {
  dev: string;
  ino: string;
  size: string;
  mtimeNs: string;
  ctimeNs: string;
}
interface Candidate extends CleanupFile {
  identity: FileIdentity;
}
interface CleanupIssue {
  deskId: string;
  artifactId?: string;
  reason: string;
}
export interface TaskCleanupPreview {
  token: string;
  candidates: CleanupFile[];
  candidateBytes: number;
  skipped: CleanupIssue[];
  more: boolean;
}
export interface TaskCleanupReport {
  removed: CleanupFile[];
  removedBytes: number;
  skipped: CleanupIssue[];
  errors: CleanupIssue[];
  more: boolean;
}
type DeskResult<T> = { value: T } | { reason: string };
export type InspectTaskDesk = <T>(
  desk: TaskDeskCursor,
  inspect: (revalidate: () => ReadonlySet<string> | null) => Promise<DeskResult<T>>,
) => Promise<DeskResult<T>>;

function archiveGeneration(tx: TaskTransaction, target: TaskTarget): ArchiveGeneration | null {
  const task = tx.get(target.project, target.taskId);
  if (!task) return null;
  const set = tx.getStatusSet(target.project);
  if (
    task.archivedAtMs === null ||
    !(set ?? DEFAULT_TASK_STATUSES).finalStatuses.includes(task.status)
  ) {
    return null;
  }
  return {
    taskRevision: task.revision,
    statusSetRevision: set?.revision ?? 0,
    archivedAtMs: task.archivedAtMs,
    retentionDays: task.retentionDays,
  };
}

function sameGeneration(expected: ArchiveGeneration, current: ArchiveGeneration | null): boolean {
  return (
    current !== null &&
    expected.taskRevision === current.taskRevision &&
    expected.statusSetRevision === current.statusSetRevision &&
    expected.archivedAtMs === current.archivedAtMs &&
    expected.retentionDays === current.retentionDays
  );
}

function cutoffFor(generation: ArchiveGeneration, now: number): number | null {
  if (generation.retentionDays === null) return null;
  const cutoff = now - generation.retentionDays * TASK_RETENTION_DAY_MS;
  return generation.archivedAtMs <= cutoff ? cutoff : null;
}

function historyFileStats(dataDir: string, deskId: string, artifactId: string) {
  try {
    return lstatSync(join(sessionArtifactsDir(dataDir, deskId), artifactId), {
      bigint: true,
      throwIfNoEntry: false,
    });
  } catch (error) {
    // A provenance entry can outlive its file or name a file the filesystem cannot hold.
    if ((error as NodeJS.ErrnoException | null)?.code === "ENAMETOOLONG") return undefined;
    throw error;
  }
}

function fileIdentity(file: NonNullable<ReturnType<typeof historyFileStats>>): FileIdentity {
  return {
    dev: String(file.dev),
    ino: String(file.ino),
    size: String(file.size),
    mtimeNs: String(file.mtimeNs),
    ctimeNs: String(file.ctimeNs),
  };
}

function sameFile(expected: FileIdentity, current: FileIdentity): boolean {
  return (
    expected.dev === current.dev &&
    expected.ino === current.ino &&
    expected.size === current.size &&
    expected.mtimeNs === current.mtimeNs &&
    expected.ctimeNs === current.ctimeNs
  );
}

function selectFiles(
  dataDir: string,
  deskId: string,
  startupIds: ReadonlySet<string>,
  cutoff: number | null,
  limit: number,
): DeskResult<Candidate[]> {
  if (!isPlainDeskArtifactRoot(dataDir, deskId))
    return { reason: "Missing or unsafe artifact root" };
  const artifacts = listTaskCleanupRootProvenance(dataDir, deskId);
  const selected: Candidate[] = [];
  for (const artifact of artifacts.sort((a, b) => a.id.localeCompare(b.id))) {
    if (!isEvictableArtifact(artifact) || startupIds.has(artifact.id)) {
      continue;
    }
    const file = historyFileStats(dataDir, deskId, artifact.id);
    if (
      !file?.isFile() ||
      file.nlink !== 1n ||
      (cutoff !== null && file.mtimeNs > BigInt(cutoff) * 1_000_000n)
    ) {
      continue;
    }
    selected.push({
      deskId,
      artifactId: artifact.id,
      bytes: Number(file.size),
      identity: fileIdentity(file),
    });
    if (selected.length === limit) break;
  }
  return { value: selected };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function publicFile({ deskId, artifactId, bytes }: Candidate): CleanupFile {
  return { deskId, artifactId, bytes };
}

function removeFiles(
  dataDir: string,
  deskId: string,
  startupIds: ReadonlySet<string>,
  candidates: readonly Candidate[],
  result: TaskCleanupReport,
): void {
  for (const candidate of candidates) {
    const { artifactId, identity, bytes } = candidate;
    const issue = { deskId, artifactId };
    let pendingUnlink = false;
    try {
      if (!isPlainDeskArtifactRoot(dataDir, deskId)) {
        result.skipped.push({ ...issue, reason: "Artifact root changed" });
        continue;
      }
      const file = historyFileStats(dataDir, deskId, artifactId);
      if (!file) continue;
      const artifact = readSessionArtifact(dataDir, deskId, artifactId);
      if (
        !file.isFile() ||
        file.nlink !== 1n ||
        !sameFile(identity, fileIdentity(file)) ||
        startupIds.has(artifactId) ||
        !artifact ||
        !isEvictableArtifact(artifact)
      ) {
        result.skipped.push({ ...issue, reason: "Artifact identity or eligibility changed" });
        continue;
      }
      pendingUnlink = true;
      if (
        !deleteSessionArtifactById(
          dataDir,
          deskId,
          artifactId,
          { dev: Number(file.dev), ino: Number(file.ino) },
          { reportErrors: true },
        )
      ) {
        if (historyFileStats(dataDir, deskId, artifactId)) {
          result.skipped.push({ ...issue, reason: "Artifact changed before deletion" });
        }
        continue;
      }
      result.removed.push(publicFile(candidate));
      result.removedBytes += bytes;
    } catch (error) {
      if (pendingUnlink) {
        try {
          if (!historyFileStats(dataDir, deskId, artifactId)) {
            result.removed.push(publicFile(candidate));
            result.removedBytes += bytes;
          }
        } catch (readError) {
          result.errors.push({
            ...issue,
            reason: `Could not confirm deletion: ${errorMessage(readError)}`,
          });
        }
      }
      result.errors.push({ ...issue, reason: errorMessage(error) });
    }
  }
}

function report(more = false): TaskCleanupReport {
  return { removed: [], removedBytes: 0, skipped: [], errors: [], more };
}

interface RetentionDeps {
  inspectDesk: InspectTaskDesk;
  isActive: () => boolean;
  logSweep: (result: TaskCleanupReport) => void;
}

export class TaskRetention {
  private sweepRunning = false;
  private cursor: TaskDeskCursor | null = null;

  constructor(
    private readonly dataDir: string,
    private readonly deps: RetentionDeps,
  ) {}

  async cleanup(
    target: TaskTarget,
    apply?: string,
  ): Promise<TaskCleanupPreview | TaskCleanupReport> {
    const seed = await transactTasks(this.dataDir, false, null, (tx) => ({
      exists: tx.get(target.project, target.taskId) !== null,
      generation: archiveGeneration(tx, target),
      desks: taskDeskIds(tx, target.project, target.taskId),
    }));
    if (!seed?.exists) throw taskNotFoundError(target.project, target.taskId);
    const { generation, desks } = seed;
    if (!generation) {
      throw new TaskError({
        code: "task_not_archived",
        error: "Archive the task in a final status before cleaning its history",
      });
    }
    const candidates: Candidate[] = [];
    const skipped: CleanupIssue[] = [];
    for (const deskId of desks) {
      const limit = MANUAL_FILE_LIMIT + 1 - candidates.length;
      const planned = await this.visitWithFiles(
        { ...target, deskId },
        generation,
        null,
        (startup) => selectFiles(this.dataDir, deskId, startup, null, limit),
      );
      if ("value" in planned) candidates.push(...planned.value);
      else skipped.push({ deskId, reason: planned.reason });
      if (candidates.length > MANUAL_FILE_LIMIT) break;
    }
    const more = candidates.length > MANUAL_FILE_LIMIT;
    candidates.length = Math.min(candidates.length, MANUAL_FILE_LIMIT);
    const token = createHash("sha256")
      .update(JSON.stringify([target, generation, desks, candidates, skipped, more]))
      .digest("hex");
    if (apply === undefined) {
      return {
        token,
        candidates: candidates.map(publicFile),
        candidateBytes: candidates.reduce((sum, item) => sum + item.bytes, 0),
        skipped,
        more,
      };
    }
    if (apply !== token) {
      throw new TaskError({
        code: "cleanup_preview_changed",
        error: "Cleanup preview changed; preview again before applying",
      });
    }
    const result = report(more);
    result.skipped.push(...skipped);
    const filesByDesk = new Map<string, Candidate[]>();
    for (const file of candidates) {
      const group = filesByDesk.get(file.deskId);
      if (group) group.push(file);
      else filesByDesk.set(file.deskId, [file]);
    }
    for (const [deskId, selected] of filesByDesk) {
      const applied = await this.visit({ ...target, deskId }, generation, (startup) => {
        removeFiles(this.dataDir, deskId, startup, selected, result);
        return { value: null };
      });
      if ("reason" in applied) result.skipped.push({ deskId, reason: applied.reason });
    }
    return result;
  }

  async sweep(now = Date.now()): Promise<void> {
    if (this.sweepRunning || !this.deps.isActive()) return;
    this.sweepRunning = true;
    try {
      const desks = await transactTasks(this.dataDir, false, [], (tx) =>
        dueTaskDesks(tx, now, this.cursor, SWEEP_DESK_LIMIT),
      );
      this.cursor = desks.length === SWEEP_DESK_LIMIT ? (desks.at(-1) ?? null) : null;
      const result = report();
      for (const desk of desks) {
        if (!this.deps.isActive()) break;
        const generation = await transactTasks(this.dataDir, false, null, (tx) =>
          archiveGeneration(tx, desk),
        );
        const cutoff = generation ? cutoffFor(generation, now) : null;
        if (!generation || cutoff === null) continue;
        const applied = await this.visitWithFiles(desk, generation, cutoff, (startup) => {
          const selected = selectFiles(
            this.dataDir,
            desk.deskId,
            startup,
            cutoff,
            MANUAL_FILE_LIMIT,
          );
          if ("reason" in selected) return selected;
          removeFiles(this.dataDir, desk.deskId, startup, selected.value, result);
          return { value: null };
        });
        if ("reason" in applied)
          result.skipped.push({ deskId: desk.deskId, reason: applied.reason });
      }
      if (result.removed.length || result.errors.length) this.deps.logSweep(result);
    } finally {
      this.sweepRunning = false;
    }
  }

  private async visitWithFiles<T>(
    desk: TaskDeskCursor,
    generation: ArchiveGeneration,
    cutoff: number | null,
    work: (startupIds: ReadonlySet<string>) => DeskResult<T>,
  ): Promise<DeskResult<T>> {
    try {
      const initial = selectFiles(this.dataDir, desk.deskId, NO_STARTUP_IDS, cutoff, 1);
      if ("reason" in initial) return initial;
      if (initial.value.length === 0) {
        return { reason: "No eligible automatic history" };
      }
    } catch (error) {
      return { reason: errorMessage(error) };
    }
    return this.visit(desk, generation, work);
  }

  private async visit<T>(
    desk: TaskDeskCursor,
    expected: ArchiveGeneration,
    work: (startupIds: ReadonlySet<string>) => DeskResult<T>,
  ): Promise<DeskResult<T>> {
    try {
      return await this.deps.inspectDesk(desk, (revalidate) =>
        transactTasks<DeskResult<T>>(
          this.dataDir,
          false,
          { reason: "Task store disappeared" },
          (tx) => {
            if (!sameGeneration(expected, archiveGeneration(tx, desk))) {
              return { reason: "Task archive or policy changed" };
            }
            if (!taskOwnsDeskRoot(tx, desk))
              return { reason: "Desk ownership conflicts or changed" };
            const startupIds = revalidate();
            if (!this.deps.isActive() || !startupIds)
              return { reason: "Desk members or runtime changed" };
            return work(startupIds);
          },
        ),
      );
    } catch (error) {
      return { reason: errorMessage(error) };
    }
  }
}
