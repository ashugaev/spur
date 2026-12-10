import {
  listSessions,
  readSession,
  readWorkItemLifecycles,
  recordWorkItemLifecycle,
} from "./metadata.js";
import { workspaceIdOf } from "./session-desk.js";
import {
  GITHUB_WORK_ITEM_NEW_EVENT,
  type AppConfig,
  type SessionRecord,
  type WorkItemEventData,
  type WorkItemLifecycleRecord,
} from "./types.js";
import { resolveWorkspaceState, type WorkspaceState } from "./workspace-store.js";

// Work-item desk retry budget: a failed or partial trigger desk is re-emitted
// by its source poll at most this many times, the first one
// WORK_ITEM_RETRY_BASE_MS after the failure, doubling per attempt.
export const WORK_ITEM_RETRY_LIMIT = 3;
export const WORK_ITEM_RETRY_BASE_MS = 120_000;

export function nextWorkItemRetryAt(attempts: number, now: number): string {
  return new Date(now + WORK_ITEM_RETRY_BASE_MS * 2 ** attempts).toISOString();
}

export function isWorkItemRetryDue(record: WorkItemLifecycleRecord, now: number): boolean {
  return (
    (record.state === "failed" || record.state === "running") &&
    record.retryAt !== undefined &&
    Date.parse(record.retryAt) <= now &&
    (record.attempts ?? 0) < WORK_ITEM_RETRY_LIMIT
  );
}

// Every session record in the project bound to the work item's PR, through
// the workspace PR binding or a slots link to the same URL. No status filter:
// the caller decides liveness on the session view.
export function sessionsBoundToPr(
  dataDir: string,
  projectId: string,
  item: WorkItemEventData,
): SessionRecord[] {
  const workspaces = new Map<string, WorkspaceState>();
  return listSessions(dataDir).filter((record) => {
    if (record.project !== projectId) return false;
    const workspaceId = workspaceIdOf(record);
    let state = workspaces.get(workspaceId);
    if (!state) {
      state = resolveWorkspaceState(dataDir, record);
      workspaces.set(workspaceId, state);
    }
    return (
      (state.pr?.repo === item.repo && state.pr.number === item.number) ||
      state.slots?.links.some((link) => link.url === item.url) === true
    );
  });
}

export interface TriggerBirth {
  // The spawn occurrence: one workId per emitted event.
  workId: string;
  projectId: string;
  sourceId: string;
  triggerId: string;
  blockIndex: number;
}

// Inverse of the trigger birth key `${JSON [project, source, trigger, occurrence]}:${blockIndex}`.
// API births (`api:` keys) and malformed keys return undefined.
export function parseTriggerBirth(key: string | undefined): TriggerBirth | undefined {
  if (key === undefined || key.startsWith("api:")) return undefined;
  const split = key.lastIndexOf(":");
  if (split < 0) return undefined;
  const suffix = key.slice(split + 1);
  const blockIndex = Number(suffix);
  if (!/^\d+$/.test(suffix) || !Number.isSafeInteger(blockIndex)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(key.slice(0, split));
  } catch {
    return undefined;
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length !== 4 ||
    !parsed.every((part) => typeof part === "string")
  )
    return undefined;
  const [projectId, sourceId, triggerId] = parsed as [string, string, string, string];
  return { workId: key.slice(0, split), projectId, sourceId, triggerId, blockIndex };
}

// An API spawn bound to a GitHub PR claims the work item for every
// `github:work_item.new` spawn trigger of its project, so a later poll of
// that PR does not start a second desk. Never overwrites a pending, running
// or completed claim; a failed claim is replaced and its retry stops.
export function recordApiWorkItemClaim(config: AppConfig, sessionId: string): void {
  const record = readSession(config.dataDir, sessionId);
  if (!record) return;
  const pr = resolveWorkspaceState(config.dataDir, record).pr;
  const project = config.projects[record.project];
  if (!pr || !project) return;
  const sourceIds = new Set<string>();
  for (const trigger of Object.values(project.triggers)) {
    if ("send" in trigger || trigger.event !== GITHUB_WORK_ITEM_NEW_EVENT) continue;
    if (project.sources[trigger.source]?.type === "github") sourceIds.add(trigger.source);
  }
  const externalId = `${pr.repo}#${pr.number}`;
  for (const sourceId of sourceIds) {
    const existing = readWorkItemLifecycles(config.dataDir, record.project, sourceId).get(
      externalId,
    );
    if (existing && existing.state !== "failed") continue;
    recordWorkItemLifecycle(config.dataDir, record.project, sourceId, {
      externalId,
      url: pr.url,
      number: pr.number,
      title: "",
      repo: pr.repo,
      autoClose: false,
      createdAt: new Date().toISOString(),
      ...(existing?.attempts !== undefined ? { attempts: existing.attempts } : {}),
      state: "running",
      sessionId: record.id,
    });
  }
}
