import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { z } from "zod";
import { logSpurEventUncollapsed } from "./event-log.js";
import { readPersistedEntries, writePersistedEntries } from "./persisted-alerts.js";
import { isTerminalSessionStatus, type ProjectConfig, type SessionRecord } from "./types.js";
import {
  canonicalPathIfPresent,
  inspectProjectCheckout,
  readGitWorkspaceRoot,
} from "./workspace.js";

/** Non-terminal --shared sessions whose workspace is the project checkout itself. */
export function sharedCheckoutSessionIds(
  sessions: readonly Pick<
    SessionRecord,
    "id" | "project" | "status" | "worktree" | "worktreePath"
  >[],
  projectId: string,
  path: string,
): string[] {
  const checkout = canonicalPathIfPresent(path);
  if (checkout === null) return [];
  return sessions
    .filter(
      (session) =>
        session.project === projectId &&
        !session.worktree &&
        !isTerminalSessionStatus(session.status) &&
        canonicalPathIfPresent(session.worktreePath) === checkout,
    )
    .map((session) => session.id);
}

export type CheckoutObservation =
  | {
      kind: "observed";
      projectId: string;
      path: string;
      defaultBranch: string;
      branch: string | null;
      uncommittedChanges: boolean;
      sharedSessionIds: string[];
    }
  | { kind: "unknown"; projectId: string };

/** Worktree projects only: a non-worktree project's path is the work dir by design. */
export async function observeProjectCheckouts(
  projects: Record<string, Pick<ProjectConfig, "path" | "defaultBranch" | "worktree">>,
  sessions: Parameters<typeof sharedCheckoutSessionIds>[0],
): Promise<CheckoutObservation[]> {
  return Promise.all(
    Object.entries(projects)
      .filter(([, project]) => project.worktree)
      .map(async ([projectId, project]): Promise<CheckoutObservation> => {
        try {
          const state = await inspectProjectCheckout(project.path);
          return {
            kind: "observed",
            projectId,
            path: project.path,
            defaultBranch: project.defaultBranch,
            ...state,
            sharedSessionIds: sharedCheckoutSessionIds(sessions, projectId, project.path),
          };
        } catch {
          return { kind: "unknown", projectId };
        }
      }),
  );
}

const entrySchema = z.object({ id: z.string(), since: z.string() });
type CheckoutEntry = z.infer<typeof entrySchema>;

/** Each actual cause of a drift: wrong branch, uncommitted changes, or both. */
function driftCauses(observation: {
  branch: string | null;
  defaultBranch: string;
  uncommittedChanges: boolean;
}): string[] {
  return [
    ...(observation.branch === observation.defaultBranch
      ? []
      : [`is on ${observation.branch ?? "detached HEAD"}, not ${observation.defaultBranch}`]),
    ...(observation.uncommittedChanges ? ["has uncommitted changes"] : []),
  ];
}

export interface ProjectCheckoutAlertsDeps {
  dataDir: string;
  write?: (path: string, content: string) => void;
}

/**
 * Owns <dataDir>/project-checkout-alerts.json: one entry per open drift episode, which is the
 * dedupe state. An episode opens on drift and closes only when the checkout is clean on
 * defaultBranch and no shared session works in it. Evaluations run one at a time.
 */
export class ProjectCheckoutAlerts {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: ProjectCheckoutAlertsDeps) {}

  private get path(): string {
    return join(this.deps.dataDir, "project-checkout-alerts.json");
  }

  evaluate(observations: CheckoutObservation[], now: Date): Promise<void> {
    const run = this.chain.then(() => this.evaluateNow(observations, now));
    this.chain = run.catch(() => undefined);
    return run;
  }

  private evaluateNow(observations: CheckoutObservation[], now: Date): void {
    const stored = readPersistedEntries(this.path, entrySchema);
    const next: CheckoutEntry[] = [];
    const emit: Array<() => void> = [];
    for (const observation of observations) {
      const known = stored.find((entry) => entry.id === observation.projectId);
      if (observation.kind === "unknown") {
        if (known) next.push(known);
        continue;
      }
      const details = {
        path: observation.path,
        branch: observation.branch,
        defaultBranch: observation.defaultBranch,
        uncommittedChanges: observation.uncommittedChanges,
        sharedSessionIds: observation.sharedSessionIds,
      };
      const drifted =
        observation.branch !== observation.defaultBranch || observation.uncommittedChanges;
      if (known) {
        if (drifted || observation.sharedSessionIds.length > 0) {
          next.push(known);
        } else {
          emit.push(() =>
            logSpurEventUncollapsed(this.deps.dataDir, {
              event: "daemon.project.checkout_restored",
              level: "info",
              projectId: observation.projectId,
              message: `Project checkout ${observation.path} is back on ${observation.defaultBranch}`,
              details,
            }),
          );
        }
      } else if (drifted) {
        next.push({ id: observation.projectId, since: now.toISOString() });
        emit.push(() =>
          logSpurEventUncollapsed(this.deps.dataDir, {
            event: "daemon.project.checkout_drift",
            level: "warn",
            projectId: observation.projectId,
            message: `Project checkout ${observation.path} ${driftCauses(observation).join(" and ")}; spawn will not update its working tree`,
            details,
          }),
        );
      }
    }
    const storedKeys = new Set(stored.map((entry) => `${entry.id}@${entry.since}`));
    const changed =
      stored.length !== next.length ||
      next.some((entry) => !storedKeys.has(`${entry.id}@${entry.since}`));
    if (!changed) return;
    try {
      writePersistedEntries(this.path, next, this.deps.write);
    } catch {
      return;
    }
    for (const log of emit) log();
  }
}

function contentHash(path: string): string | null {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return null;
  }
}

/** Registry paths that live inside the git checkout holding `repoPath`; none when git fails. */
export async function registryPathsInCheckout(
  repoPath: string,
  registryPaths: readonly string[],
): Promise<string[]> {
  let root: string;
  try {
    root = await readGitWorkspaceRoot(repoPath);
  } catch {
    return [];
  }
  return registryPaths.filter((path) => path.startsWith(`${root}${sep}`));
}

/**
 * Returns a wrapper for the checkout's `merge --ff-only`: it reports every config path whose on-disk
 * content differs once the merge ends, also when the merge throws after the file changed. Only the
 * merge is inside the window, so a manual save elsewhere in a spawn is never reported. Disk content
 * is what the daemon loads. `hash` identifies the new content; a missing file reports "missing".
 */
export function followProjectConfig(
  configPaths: readonly string[],
  onChanged: (path: string, hash: string) => void,
): <T>(fastForward: () => Promise<T>) => Promise<T> {
  return async (fastForward) => {
    const before = new Map(configPaths.map((path) => [path, contentHash(path)]));
    try {
      return await fastForward();
    } finally {
      for (const [path, hash] of before) {
        const after = contentHash(path);
        if (after !== hash) onChanged(path, after ?? "missing");
      }
    }
  };
}
