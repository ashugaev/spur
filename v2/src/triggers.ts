import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { autoPingRouteFingerprint, type AutoPingService } from "./auto-ping.js";
import { writeStderr } from "./io.js";
import { allowsPrAlertBatch, isPrAlertEvent } from "./pr-alert-owner.js";
import { renderSpawnPrompt } from "./prompt-template.js";
import { logSpurEvent, logUserInputEvent, type SpurLogEntry } from "./event-log.js";
import {
  createSendBatchParser,
  restoreSendBatch,
  type SendBatch,
  type SendBatchItem,
} from "./send-batches.js";
import {
  deletePendingSendBatch,
  readSession,
  readPendingSpawnWork,
  writePendingSpawnWork,
  deletePendingSpawnWork,
  deletePendingSendBatchConditional,
  readPendingSendBatch,
  deleteWorkItemLifecycle,
  readPendingSendBatches,
  readWorkItemLifecycles,
  recordPendingSendBatch,
  updatePendingSendBatchConditional,
  recordWorkItemLifecycle,
} from "./metadata.js";
import {
  isStaleParked,
  WORK_ITEM_NEW_EVENT_NAMES,
  SCRIPT_ITEM_NEW_EVENT,
  DELIVERY_MAX_ATTEMPTS,
  type AppConfig,
  type AutoPingDestination,
  type AutoPingRouteDescriptor,
  type SendTriggerConfig,
  type SendBatchRetryEntry,
  type SessionRecord,
  type SessionView,
  type TriggerSpawnBlockConfig,
  type SpawnTriggerConfig,
  type WorkItemEventData,
  type WorkItemLifecycleRecord,
  type PersistedPendingBatch,
  type PersistedSpawnWork,
} from "./types.js";
import type { EventBus } from "./event-bus.js";
import { workspaceIdOf } from "./session-desk.js";
import {
  nextWorkItemRetryAt,
  parseTriggerBirth,
  sessionsBoundToPr,
  WORK_ITEM_RETRY_LIMIT,
} from "./work-item-ownership.js";
import {
  getIdleWaitBeforeFlushMs,
  isIdleEnoughToReceive,
  LaunchPromptPendingError,
  SessionAdmissionDeniedError,
  SessionRateLimitedError,
  type SessionService,
} from "./session-service.js";

interface TriggerLogger {
  info?: (message: string) => void;
  warn: (message: string) => void;
}

export interface TriggerGroupController {
  stop(): Promise<void>;
  nudgeSession(sessionId: string): void;
}

interface StartConfiguredTriggersDeps {
  config: AppConfig;
  bus: EventBus;
  sessionService: SessionService;
  autoPing: AutoPingService;
  logger?: TriggerLogger;
  // Read-only predicate for the host-wide memory-guard hold (see
  // session-service.ts's updateMemoryHold). Optional with a default of
  // "never held", the same shape as `logger` above: reached through its own
  // dep field, never `deps.sessionService.memoryHoldEngaged()`, because
  // dozens of fixtures build `sessionService` as `as never` and would pass
  // typecheck while throwing "is not a function" at runtime.
  memoryHoldEngaged?: () => boolean;
  // Owner notice for a dropped send trigger; same optional-dep shape as
  // `memoryHoldEngaged`, default no-op.
  noticeBlockedTrigger?: (sessionId: string, triggerId: string) => void;
  // True once the session service stops admitting spawns (dispose). Same
  // optional-dep shape as `memoryHoldEngaged`, default never closed. A spawn
  // failing inside that window leaves its work for the next start.
  admissionClosed?: () => boolean;
}

interface PendingBatch {
  projectId: string;
  triggerId: string;
  sourceId: string;
  eventName: string;
  customPrompt: string | undefined;
  customPromptRecorded: boolean;
  batch: SendBatch;
  notBeforeAt: number;
  routeFingerprint: string;
  destination: AutoPingDestination;
  workId: string;
  revision: number;
  routeLeaseId: string;
  retryAccounting: SendBatchRetryEntry[];
  admissionCapRetryAt?: number | undefined;
  admissionCapDenials?: number | undefined;
}

// Rate-limit suppression is deliberately excluded from the failure/backoff
// path: the target session is still alive and will accept the batch once the
// rate limit clears, so it must not count toward DELIVERY_MAX_ATTEMPTS or
// trigger a drop. A memory-guard denial is the same shape: the host-wide
// hold (memoryHoldEngaged) already stops flushPending/handleSendEvent before
// they reach deliverBatch, but a delivery already in flight when the hold
// engages can still surface the denial here — treated identically to a
// rate limit, never counted as a failed attempt.
type DeliveryOutcome =
  | { status: "delivered" }
  | { status: "suppressed" }
  | { status: "failed"; error: string };

type WorkItemLifecycleBaseDraft = WorkItemEventData & {
  autoClose: boolean;
  createdAt: string;
};

const DEFAULT_TRIGGER_LOGGER: TriggerLogger = {
  warn: writeStderr,
};
// Bounds for a delivery that keeps throwing (e.g. the target session never
// acknowledges). Without these, the flush loop would retry every 5s forever.
// Start short so a session that was only briefly busy stays responsive, then
// double the backoff on each failure (10s, 20s, 40s, ... 640s) and give up
// after 8 attempts, dropping and logging the batch. Backoff alone sums to
// 1270s; each attempt can also block up to the submit-ack window
// (agents/index.ts DEFAULT_SUBMIT_ACK_WINDOW_MS x (1 + resends)) and, on a
// busy pane, queue behind another send's withPaneWriteLock (session-service.ts),
// so worst case elapsed time is unbounded, not just the backoff sum.
const DELIVERY_RETRY_BASE_MS = 10_000;
// A person is waiting on an interactive batch (Telegram): it waits for the
// agent to be idle this long, not the 30s review window. Two seconds still
// merges a message split into several by the client.
const INTERACTIVE_SEND_WINDOW_MS = 2_000;
// The one-shot flush timer fires just past the gate so the tick is not needed.
const INTERACTIVE_FLUSH_MARGIN_MS = 50;
const WORK_ITEM_AUTO_COMPLETE_MIN_AGE_MS = 5 * 60_000;
const WORK_ITEM_AUTO_COMPLETE_CHECK_INTERVAL_MS = 30_000;
const ACTIVE_WORK_ITEM_STATES = new Set<SessionView["state"]>([
  "working",
  "waiting",
  "needs_input",
]);

// A running session whose live state is "error" is wedged on a transient
// last-turn failure — a Claude server error (session-service.ts's
// reactivation nudge self-clears it once it recovers) or a Cursor
// terminalError record — not actually closed or dead — the same
// "still alive, just blocked" shape as rate_limited. Scoped to
// status === "running" because a genuinely closed session (status stopped,
// errored, or killed) can also carry state "error", and that case IS closed.
function isLiveServerErrorWedge(session: Pick<SessionView, "state" | "status">): boolean {
  return session.status === "running" && session.state === "error";
}

function isWorkItemEventData(data: unknown): data is WorkItemEventData {
  if (!data || typeof data !== "object") return false;
  const record = data as Partial<Record<keyof WorkItemEventData, unknown>>;
  return (
    typeof record.externalId === "string" &&
    typeof record.url === "string" &&
    typeof record.number === "number" &&
    typeof record.title === "string" &&
    typeof record.repo === "string"
  );
}

function isSendTriggerAllowed(
  session: Pick<SessionView, "allowedTriggers">,
  triggerId: string,
): boolean {
  if (session.allowedTriggers === undefined) {
    return true;
  }
  return session.allowedTriggers.includes(triggerId);
}

function createWorkItemLifecycleBase(
  workItemData: WorkItemEventData,
  autoClose: boolean,
): WorkItemLifecycleBaseDraft {
  return {
    ...workItemData,
    autoClose,
    createdAt: new Date().toISOString(),
  };
}

function isSessionNotFoundError(message: string): boolean {
  return message.startsWith("Session not found:");
}

// A stale-parked session (status "stopped", stopReason "stale_timeout") is
// still the owner of its work item — it merely went idle and any incoming
// event wakes it silently (session-service.ts parkStaleSession/finishStaleWake).
// Treating it as replaceable here would spawn a second session for the same
// work item on top of the one that is about to be woken.
function sessionAllowsWorkItemReplacement(session: SessionView): boolean {
  if (isStaleParked(session)) {
    return false;
  }
  return (
    session.status === "stopped" ||
    session.status === "errored" ||
    session.status === "killed" ||
    session.state === "stopped" ||
    session.state === "error" ||
    session.state === "killed"
  );
}

type WorkItemSuppressReason =
  | "work_item_pending"
  | "work_item_completed"
  | "owner_completed"
  | "owner_active"
  | "owner_not_replaceable"
  | "owner_load_failed"
  | "retry_exhausted"
  | "desk_active"
  | "desk_anchor_not_ready";

type WorkItemClaim =
  | {
      kind: "suppressed";
      reason: WorkItemSuppressReason;
      ownerSessionId?: string;
      error?: string;
    }
  // `seed` maps a block index to this trigger's own still-live session for
  // that block: a retry spawns only the other blocks.
  | { kind: "claimed"; seed: Map<number, string>; anchorSessionId?: string };

function dropWorkItemRetry(
  dataDir: string,
  projectId: string,
  sourceId: string,
  existing: WorkItemLifecycleRecord | undefined,
): void {
  if (existing?.retryAt === undefined) return;
  const { retryAt: _retryAt, ...rest } = existing;
  recordWorkItemLifecycle(dataDir, projectId, sourceId, rest);
}

function logWorkItemRetryExhausted(
  dataDir: string,
  projectId: string,
  sourceId: string,
  triggerId: string,
  externalId: string,
  attempts: number,
): void {
  logTriggerEvent(dataDir, "trigger.spawn.retry_exhausted", {
    level: "warn",
    projectId,
    sourceId,
    triggerId,
    message: `Gave up on work item ${externalId} after ${attempts} retries`,
    details: { externalId, attempts },
  });
}

async function shouldClaimWorkItemSpawn(
  dataDir: string,
  service: SessionService,
  projectId: string,
  triggerId: string,
  sourceId: string,
  workItemData: WorkItemEventData,
  autoClose: boolean,
  deskGroup: boolean,
  blockCount: number,
  spawnWorkId?: string,
): Promise<WorkItemClaim> {
  const existing = readWorkItemLifecycles(dataDir, projectId, sourceId).get(
    workItemData.externalId,
  );
  // Own retry claim resumed before its seeds were saved (crash between the claim write and
  // the work checkpoint): re-run the seeding below instead of spawning every block.
  const resumingRetry =
    existing?.state === "pending" &&
    spawnWorkId !== undefined &&
    existing.spawnWorkId === spawnWorkId &&
    (existing.occurrences?.length ?? 0) > 1;
  if (existing?.state === "pending" && !resumingRetry) {
    if (spawnWorkId !== undefined && existing.spawnWorkId === spawnWorkId)
      return { kind: "claimed", seed: new Map() };
    return { kind: "suppressed", reason: "work_item_pending" };
  }
  if (existing?.state === "completed") {
    return {
      kind: "suppressed",
      reason: "work_item_completed",
      ownerSessionId: existing.sessionId,
    };
  }
  if (
    existing?.state === "failed" &&
    existing.retryAt === undefined &&
    (existing.attempts ?? 0) >= WORK_ITEM_RETRY_LIMIT
  ) {
    return { kind: "suppressed", reason: "retry_exhausted" };
  }
  if (existing?.state === "running") {
    try {
      const session = await service.get(existing.sessionId);
      // Under retry a completed owner is one finished desk member; see seeding below.
      if (session.status === "completed" && existing.retryAt === undefined) {
        recordWorkItemLifecycle(dataDir, projectId, sourceId, {
          ...existing,
          state: "completed",
          completedAt: new Date().toISOString(),
        });
        return {
          kind: "suppressed",
          reason: "owner_completed",
          ownerSessionId: existing.sessionId,
        };
      }
      if (
        existing.retryAt === undefined &&
        session.status === "running" &&
        (ACTIVE_WORK_ITEM_STATES.has(session.state) || isLiveServerErrorWedge(session))
      ) {
        return { kind: "suppressed", reason: "owner_active", ownerSessionId: existing.sessionId };
      }
      if (existing.retryAt === undefined && !sessionAllowsWorkItemReplacement(session)) {
        return {
          kind: "suppressed",
          reason: "owner_not_replaceable",
          ownerSessionId: existing.sessionId,
        };
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!isSessionNotFoundError(message)) {
        return {
          kind: "suppressed",
          reason: "owner_load_failed",
          ownerSessionId: existing.sessionId,
          error: message,
        };
      }
    }
  }

  // Any live session in the project bound to the same PR owns the work item,
  // whoever spawned it. Only this trigger's own partial desk under retry is
  // completed, by its missing blocks.
  const live: { record: SessionRecord; view: SessionView }[] = [];
  const completed: SessionRecord[] = [];
  const bound = sessionsBoundToPr(dataDir, projectId, workItemData);
  for (const record of bound) {
    let view: SessionView;
    try {
      view = await service.get(record.id);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (isSessionNotFoundError(message)) continue;
      return {
        kind: "suppressed",
        reason: "owner_load_failed",
        ownerSessionId: record.id,
        error: message,
      };
    }
    if (view.status === "completed") completed.push(record);
    else if (!sessionAllowsWorkItemReplacement(view)) live.push({ record, view });
  }
  const ownBlock = (record: SessionRecord): number | undefined => {
    const birth = parseTriggerBirth(record.triggerBirthKey);
    return birth?.projectId === projectId &&
      birth.sourceId === sourceId &&
      birth.triggerId === triggerId &&
      birth.blockIndex < blockCount
      ? birth.blockIndex
      : undefined;
  };
  const seed = new Map<number, string>();
  let anchorSessionId: string | undefined;
  const firstLive = live[0];
  if (firstLive) {
    const deskActive: WorkItemClaim = {
      kind: "suppressed",
      reason: "desk_active",
      ownerSessionId: firstLive.record.id,
    };
    if (existing?.retryAt === undefined && !resumingRetry) return deskActive;
    for (const { record } of live) {
      const block = ownBlock(record);
      if (block === undefined || seed.has(block)) {
        dropWorkItemRetry(dataDir, projectId, sourceId, existing);
        return deskActive;
      }
      seed.set(block, record.id);
    }
  }
  let chain: string[] = [];
  if (existing && (existing.retryAt !== undefined || resumingRetry)) {
    const roots = live.filter(({ record }) => workspaceIdOf(record) === record.id);
    const root = deskGroup ? roots[0] : undefined;
    if (root) {
      if (root.view.status !== "running" || !root.view.workspaceExists)
        return {
          kind: "suppressed",
          reason: "desk_anchor_not_ready",
          ownerSessionId: root.record.id,
        };
      if (roots.length > 1 || live.some(({ record }) => workspaceIdOf(record) !== root.record.id)) {
        dropWorkItemRetry(dataDir, projectId, sourceId, existing);
        return { kind: "suppressed", reason: "desk_active", ownerSessionId: root.record.id };
      }
    }
    // A completed own member satisfies its block: seeded, never respawned, never the anchor.
    // It counts when its spawn occurrence is in this claim's retry chain (any workspace) or
    // it sits in the live root's workspace. A record without a chain falls back to the
    // lifecycle owner's occurrence. With no live member, the first missing block anchors a
    // fresh desk.
    const ownerRecord =
      existing.state === "running"
        ? bound.find((record) => record.id === existing.sessionId)
        : undefined;
    const ownerWorkId = parseTriggerBirth(ownerRecord?.triggerBirthKey)?.workId;
    chain = existing.occurrences ?? (ownerWorkId !== undefined ? [ownerWorkId] : []);
    const seededCompleted: SessionRecord[] = [];
    for (const record of completed) {
      const block = ownBlock(record);
      if (block === undefined || seed.has(block)) continue;
      const workId = parseTriggerBirth(record.triggerBirthKey)?.workId;
      const inChain = workId !== undefined && chain.includes(workId);
      if (!inChain && workspaceIdOf(record) !== root?.record.id) continue;
      seed.set(block, record.id);
      seededCompleted.push(record);
    }
    // Nothing missing: stop retrying; the record follows a live member, else is completed.
    const liveOwner = (roots[0] ?? firstLive)?.record.id;
    const owner = liveOwner ?? seededCompleted[0]?.id;
    if (seed.size === blockCount && owner !== undefined) {
      const { retryAt: _retryAt, ...rest } = existing;
      recordWorkItemLifecycle(
        dataDir,
        projectId,
        sourceId,
        liveOwner !== undefined
          ? { ...rest, state: "running", sessionId: owner }
          : {
              ...rest,
              state: "completed",
              sessionId: owner,
              completedAt: new Date().toISOString(),
            },
      );
      return { kind: "suppressed", reason: "owner_completed", ownerSessionId: owner };
    }
    if (deskGroup && live.length > 0) {
      if (!root) return { kind: "suppressed", reason: "desk_anchor_not_ready" };
      anchorSessionId = root.record.id;
    }
  }

  // The awaits above let an API spawn claim the item; never overwrite it.
  const current = readWorkItemLifecycles(dataDir, projectId, sourceId).get(workItemData.externalId);
  if (!isDeepStrictEqual(current, existing))
    return current?.state === "running"
      ? { kind: "suppressed", reason: "desk_active", ownerSessionId: current.sessionId }
      : { kind: "suppressed", reason: "work_item_pending" };
  if (!resumingRetry)
    recordWorkItemLifecycle(dataDir, projectId, sourceId, {
      ...createWorkItemLifecycleBase(workItemData, autoClose),
      ...(existing?.attempts !== undefined ? { attempts: existing.attempts } : {}),
      // A retry extends the chain; any other claim starts a new one.
      ...(spawnWorkId !== undefined
        ? { occurrences: [...chain, spawnWorkId].slice(-(WORK_ITEM_RETRY_LIMIT + 1)) }
        : {}),
      state: "pending",
      ...(spawnWorkId !== undefined ? { spawnWorkId } : {}),
    });
  return {
    kind: "claimed",
    seed,
    ...(anchorSessionId !== undefined ? { anchorSessionId } : {}),
  };
}

async function runSpawnTrigger(
  dataDir: string,
  service: SessionService,
  projectId: string,
  triggerId: string,
  sourceId: string,
  eventName: string,
  blocks: TriggerSpawnBlockConfig[],
  autoClose: boolean | undefined,
  restrictWrites: boolean | undefined,
  allowedTriggers: string[] | undefined,
  deskGroup: boolean | undefined,
  eventData: unknown,
  logger: TriggerLogger,
  queue: { work: PersistedSpawnWork; current(): boolean; save(): boolean },
): Promise<void> {
  const { work } = queue;
  logTriggerEvent(dataDir, "trigger.spawn.matched", {
    level: "info",
    projectId,
    sourceId,
    triggerId,
    message: `Matched ${eventName} for ${projectId}/${triggerId}`,
    details: {
      eventName,
      agents: blocks.map((block) => block.agent ?? null),
      branch: blocks[0]?.branch ?? null,
      worktree: blocks[0]?.overrides?.worktree ?? null,
      defaultBranch: blocks[0]?.overrides?.defaultBranch ?? null,
    },
  });
  logger.info?.(
    `[trigger:${projectId}/${triggerId}] matched ${eventName} from ${projectId}/${sourceId}`,
  );

  const workItemData =
    WORK_ITEM_NEW_EVENT_NAMES.has(eventName) && isWorkItemEventData(eventData) ? eventData : null;

  try {
    if (autoClose && !workItemData) {
      throw new Error(`Cannot auto-complete ${eventName}: incompatible work-item payload`);
    }
    if (workItemData && work.nextBlockIndex > 0) {
      const claim = readWorkItemLifecycles(dataDir, projectId, sourceId).get(
        workItemData.externalId,
      );
      if (claim?.state === "pending" && claim.spawnWorkId !== work.workId)
        throw new Error("Work item claimed by another spawn intention");
    }
    if (workItemData && work.nextBlockIndex === 0) {
      const claim = await shouldClaimWorkItemSpawn(
        dataDir,
        service,
        projectId,
        triggerId,
        sourceId,
        workItemData,
        autoClose === true,
        deskGroup === true,
        work.blocks.length,
        work.workId,
      );
      if (claim.kind === "claimed" && claim.seed.size > 0) {
        for (const [index, sessionId] of claim.seed)
          work.blocks[index] = {
            birthKey: `${work.workId}:${index}`,
            state: "succeeded",
            sessionId,
          };
        if (claim.anchorSessionId !== undefined) work.anchorSessionId = claim.anchorSessionId;
        const lastSessionId =
          claim.anchorSessionId ?? claim.seed.get(Math.max(...claim.seed.keys()));
        if (lastSessionId !== undefined) work.lastSessionId = lastSessionId;
        if (!queue.save()) return;
      }
      if (claim.kind === "suppressed") {
        const suppressed = claim;
        logTriggerEvent(dataDir, "trigger.spawn.suppressed", {
          level: suppressed.reason === "owner_load_failed" ? "warn" : "info",
          ...(suppressed.ownerSessionId !== undefined
            ? { sessionId: suppressed.ownerSessionId }
            : {}),
          projectId,
          sourceId,
          triggerId,
          message: `Suppressed work item ${workItemData.externalId}: ${suppressed.reason}`,
          details: {
            eventName,
            externalId: workItemData.externalId,
            reason: suppressed.reason,
            ...(suppressed.error !== undefined ? { error: suppressed.error } : {}),
          },
        });
        if (suppressed.reason === "owner_load_failed") {
          logger.warn(
            `[trigger:${projectId}/${triggerId}] suppressed work item ${workItemData.externalId}: ${suppressed.error}`,
          );
        }
        // The last retry was suppressed: no finalize runs for it, so give up here.
        const record = readWorkItemLifecycles(dataDir, projectId, sourceId).get(
          workItemData.externalId,
        );
        if (
          (record?.state === "failed" || record?.state === "running") &&
          record.retryAt !== undefined &&
          (record.attempts ?? 0) >= WORK_ITEM_RETRY_LIMIT
        ) {
          const { retryAt: _retryAt, ...rest } = record;
          // State kept: a running partial desk stays running, as finalize leaves it.
          recordWorkItemLifecycle(dataDir, projectId, sourceId, rest);
          logWorkItemRetryExhausted(
            dataDir,
            projectId,
            sourceId,
            triggerId,
            workItemData.externalId,
            record.attempts ?? 0,
          );
        }
        work.nextBlockIndex = work.blocks.length;
        for (const block of work.blocks)
          if (block.state === "pending")
            Object.assign(block, { state: "failed", error: suppressed.reason });
        queue.save();
        return;
      }
    }

    let anchorSessionId = work.anchorSessionId;
    for (const [blockIndex, block] of blocks.entries()) {
      if (blockIndex < work.nextBlockIndex) continue;
      if (work.blocks[blockIndex]?.state === "succeeded") {
        work.nextBlockIndex = blockIndex + 1;
        if (!queue.save()) return;
        continue;
      }
      if (!queue.current()) return;
      if (anchorSessionId !== undefined) {
        const anchor = await service.get(anchorSessionId);
        if (!queue.current()) return;
        if (anchor.status !== "running" || !anchor.workspaceExists)
          throw new Error(`Desk anchor unavailable: ${anchorSessionId}`);
      }
      const isAnchorBlock = deskGroup === true && anchorSessionId === undefined;
      if (isAnchorBlock && blockIndex > 0) {
        logger.warn(
          `[trigger:${projectId}/${triggerId}] promoting spawn block ${blockIndex} to desk anchor: earlier anchor spawn failed`,
        );
      }
      try {
        const renderedPrompt = renderSpawnPrompt(block.prompt, eventData);
        const blockRestrictWrites = block.restrictWrites ?? restrictWrites;
        const spawnRequest = {
          project: projectId,
          prompt: renderedPrompt,
          ...(block.steps !== undefined ? { steps: block.steps } : {}),
          ...(block.agent !== undefined ? { agent: block.agent } : {}),
          ...(block.model !== undefined ? { model: block.model } : {}),
          ...(block.reasoningEffort !== undefined
            ? { reasoningEffort: block.reasoningEffort }
            : {}),
          ...(block.mode !== undefined ? { mode: block.mode } : {}),
          ...(block.branch !== undefined ? { branch: block.branch } : {}),
          ...(block.overrides !== undefined ? { overrides: block.overrides } : {}),
          ...(block.selfDestruct !== undefined ? { selfDestruct: block.selfDestruct } : {}),
          ...(blockRestrictWrites === true ? { restrictWrites: true } : {}),
          ...(allowedTriggers !== undefined ? { allowedTriggers } : {}),
          ...(workItemData && (eventName !== SCRIPT_ITEM_NEW_EVENT || workItemData.url !== "")
            ? { slots: { links: [{ label: "pr", url: workItemData.url }] } }
            : {}),
          ...(deskGroup === true && anchorSessionId !== undefined
            ? { reuseWorkspaceSessionId: anchorSessionId }
            : {}),
        };
        if (!queue.current()) return;
        const birthKey = `${work.workId}:${blockIndex}`;
        let session: SessionView;
        let spawnFailure: { error: unknown } | undefined;
        try {
          session = await service.spawn(spawnRequest, { triggerBirthKey: birthKey });
        } catch (error) {
          const birth = service.getTriggerBirth(projectId, birthKey, spawnRequest);
          if (!birth) throw error;
          spawnFailure = { error };
          session = await service.get(birth.id);
        }
        if (!queue.current()) return;
        const birth = service.getTriggerBirth(projectId, birthKey, spawnRequest);
        if (session.status === "killed" || birth?.status === "killed") {
          if (spawnFailure) throw spawnFailure.error;
          throw new Error(`Spawn cancelled for ${session.id}`);
        }
        work.blocks[blockIndex] = { birthKey, state: "succeeded", sessionId: session.id };
        work.nextBlockIndex = blockIndex + 1;
        work.lastSessionId = session.id;
        if (isAnchorBlock) {
          anchorSessionId = session.id;
          work.anchorSessionId = session.id;
        }
        if (!queue.save()) return;
        if (workItemData) {
          const prior = readWorkItemLifecycles(dataDir, projectId, sourceId).get(
            workItemData.externalId,
          );
          recordWorkItemLifecycle(dataDir, projectId, sourceId, {
            ...createWorkItemLifecycleBase(workItemData, autoClose === true),
            ...(prior?.attempts !== undefined ? { attempts: prior.attempts } : {}),
            ...(prior?.occurrences !== undefined ? { occurrences: prior.occurrences } : {}),
            state: "running",
            sessionId: session.id,
          });
        }
        logTriggerEvent(dataDir, "trigger.spawn.completed", {
          level: "info",
          sessionId: session.id,
          projectId,
          sourceId,
          triggerId,
          message: isAnchorBlock
            ? `Spawn trigger ${projectId}/${triggerId} created desk anchor ${session.id}`
            : `Spawn trigger ${projectId}/${triggerId} created ${session.id}`,
          details: {
            eventName,
            agent: block.agent ?? null,
            ...(isAnchorBlock ? { deskGroup: true } : {}),
          },
        });
        if (work.admissionDenials > 0) return;
      } catch (error) {
        if (!queue.current()) return;
        if (error instanceof SessionAdmissionDeniedError) {
          work.admissionDenials = Math.min(work.admissionDenials + 1, DELIVERY_MAX_ATTEMPTS - 1);
          work.notBeforeAt =
            Date.now() +
            DELIVERY_RETRY_BASE_MS *
              2 ** Math.min(work.admissionDenials - 1, DELIVERY_MAX_ATTEMPTS - 2);
          queue.save();
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        work.blocks[blockIndex] = {
          birthKey: `${work.workId}:${blockIndex}`,
          state: "failed",
          error: message,
        };
        work.nextBlockIndex = blockIndex + 1;
        work.failures.push(message);
        if (!queue.save()) return;
        logTriggerEvent(dataDir, "trigger.spawn.failed", {
          level: "error",
          projectId,
          sourceId,
          triggerId,
          message: `Spawn trigger ${projectId}/${triggerId} failed: ${message}`,
          details: {
            eventName,
            agent: block.agent ?? null,
          },
        });
        logger.warn(
          block.agent
            ? `[trigger:${projectId}/${triggerId}] failed to spawn ${block.agent}: ${message}`
            : `[trigger:${projectId}/${triggerId}] failed to spawn: ${message}`,
        );
      }
    }
  } catch (error) {
    if (!queue.current()) return;
    const message = error instanceof Error ? error.message : String(error);
    // Seeded blocks stay succeeded: their sessions still belong to the desk.
    for (let index = work.nextBlockIndex; index < work.blocks.length; index += 1)
      if (work.blocks[index]?.state === "pending")
        work.blocks[index] = {
          birthKey: `${work.workId}:${index}`,
          state: "failed",
          error: message,
        };
    work.nextBlockIndex = work.blocks.length;
    work.failures.push(message);
    if (!queue.save()) return;
    logTriggerEvent(dataDir, "trigger.spawn.failed", {
      level: "error",
      projectId,
      sourceId,
      triggerId,
      message: `Spawn trigger ${projectId}/${triggerId} failed: ${message}`,
      details: {
        eventName,
      },
    });
    logger.warn(`[trigger:${projectId}/${triggerId}] failed to spawn: ${message}`);
  }
}

async function runWorkItemAutoCloseTrigger(
  dataDir: string,
  service: SessionService,
  projectId: string,
  triggerId: string,
  sourceId: string,
  logger: TriggerLogger,
): Promise<void> {
  const lifecycles = readWorkItemLifecycles(dataDir, projectId, sourceId);
  const now = Date.now();

  for (const lifecycle of lifecycles.values()) {
    if (lifecycle.state !== "running" || !lifecycle.autoClose) {
      continue;
    }
    const createdAt = Date.parse(lifecycle.createdAt);
    if (!Number.isFinite(createdAt)) {
      deleteWorkItemLifecycle(dataDir, projectId, sourceId, lifecycle.externalId);
      logTriggerEvent(dataDir, "trigger.work_item_auto_complete.noop", {
        level: "info",
        sessionId: lifecycle.sessionId,
        projectId,
        sourceId,
        triggerId,
        message: `Cleared work item ${lifecycle.externalId}: invalid lifecycle timestamp`,
        details: {
          externalId: lifecycle.externalId,
        },
      });
      continue;
    }

    if (now - createdAt < WORK_ITEM_AUTO_COMPLETE_MIN_AGE_MS) {
      continue;
    }

    try {
      const session = await service.get(lifecycle.sessionId);
      if (session.status === "completed") {
        recordWorkItemLifecycle(dataDir, projectId, sourceId, {
          ...lifecycle,
          state: "completed",
          completedAt: new Date().toISOString(),
        });
        logTriggerEvent(dataDir, "trigger.work_item_auto_complete.noop", {
          level: "info",
          sessionId: lifecycle.sessionId,
          projectId,
          sourceId,
          triggerId,
          message: `Cleared work item ${lifecycle.externalId}: session already ${session.status}`,
          details: {
            externalId: lifecycle.externalId,
          },
        });
        continue;
      }
      if (
        session.status !== "running" ||
        (session.state !== "waiting" && session.state !== "completed")
      ) {
        continue;
      }

      await service.complete(lifecycle.sessionId, { prAction: "leave_open" });
      recordWorkItemLifecycle(dataDir, projectId, sourceId, {
        ...lifecycle,
        state: "completed",
        completedAt: new Date().toISOString(),
      });
      logTriggerEvent(dataDir, "trigger.work_item_auto_complete.completed", {
        level: "info",
        sessionId: lifecycle.sessionId,
        projectId,
        sourceId,
        triggerId,
        message: `Auto-completed work item ${lifecycle.externalId}`,
        details: {
          externalId: lifecycle.externalId,
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (isSessionNotFoundError(message)) {
        deleteWorkItemLifecycle(dataDir, projectId, sourceId, lifecycle.externalId);
        logTriggerEvent(dataDir, "trigger.work_item_auto_complete.noop", {
          level: "info",
          sessionId: lifecycle.sessionId,
          projectId,
          sourceId,
          triggerId,
          message: `Cleared work item ${lifecycle.externalId}: session not found`,
          details: {
            externalId: lifecycle.externalId,
          },
        });
        continue;
      }
      logTriggerEvent(dataDir, "trigger.work_item_auto_complete.failed", {
        level: "error",
        sessionId: lifecycle.sessionId,
        projectId,
        sourceId,
        triggerId,
        message: `Failed to auto-complete work item ${lifecycle.externalId}: ${message}`,
        details: {
          externalId: lifecycle.externalId,
        },
      });
      logger.warn(
        `[trigger:${projectId}/${triggerId}] failed to auto-complete work item: ${message}`,
      );
    }
  }
}

function isSendTrigger(
  trigger: SpawnTriggerConfig | SendTriggerConfig,
): trigger is SendTriggerConfig {
  return "send" in trigger;
}

/** Send window for a batch: the idle wait, capped for interactive batches. */
function sendWindowMs(batch: SendBatch): number {
  const idleWaitMs = getIdleWaitBeforeFlushMs();
  return batch.interactive ? Math.min(idleWaitMs, INTERACTIVE_SEND_WINDOW_MS) : idleWaitMs;
}

// An interactive (human) batch also reaches a live Codex MCP permission
// dialog: delivery cancels the dialog first (dismissNativePrompt).
function isDeliverableState(session: SessionView, windowMs: number, interactive: boolean): boolean {
  return (
    session.state === "stale" ||
    ((session.state === "waiting" ||
      session.state === "completed" ||
      (session.state === "needs_input" &&
        (session.stateSource === "task_status" ||
          (interactive && dismissesNativePrompt(session))))) &&
      isIdleEnoughToReceive(session.lastActivityAt, windowMs))
  );
}

function dismissesNativePrompt(session: SessionView): boolean {
  return session.state === "needs_input" && session.nativePrompt === "codex_mcp_permission";
}

// "stale" is deliberately never closed: a parked session has no live agent to
// interrupt, so it must stay deliverable rather than dropping the batch.
function isClosedState(state: SessionView["state"]): boolean {
  return state === "stopped" || state === "error" || state === "killed";
}

/**
 * True when a queued send to this session is dropped instead of delivered.
 * Defer a runtime stop until its persisted status settles, including Stale
 * teardown. Live server-error wedges and memory-shed stops also retain work.
 */
export function dropsQueuedSend(
  session: Pick<SessionView, "state" | "status" | "stopReason">,
): boolean {
  return (
    isClosedState(session.state) &&
    !(session.state === "stopped" && session.status === "running") &&
    !isLiveServerErrorWedge(session) &&
    !(
      session.state === "stopped" &&
      (session.stopReason === "memory_shed" || session.stopReason === "manual_pause")
    )
  );
}

// The rate-limit reactivation wakeup and the server-error reactivation wakeup
// (both in session-service.ts's processScheduledWakes) call
// SessionService.send() directly and never flow through this
// handleSendEvent/flushPending queue, so a blanket block here is already
// correct — no whitelist exception is needed to let either through.
function isBlockedAwaitingRecovery(session: SessionView): boolean {
  return session.state === "rate_limited" || isLiveServerErrorWedge(session);
}

// Detects a restart (e.g. `service.restore`) since the last interrupt delivery,
// so the trigger runtime delivers again instead of dropping as a duplicate.
function sessionRestartedSince(session: SessionView, sinceMs: number): boolean {
  const history = session.stateHistory;
  if (!history) return false;
  for (const entry of history) {
    if (!isClosedState(entry.state)) continue;
    const transitionMs = Date.parse(entry.at);
    if (Number.isFinite(transitionMs) && transitionMs >= sinceMs) {
      return true;
    }
  }
  return false;
}

function createQueueKey(projectId: string, triggerId: string, sessionId: string): string {
  return `${projectId}:${triggerId}:${sessionId}`;
}

function mergeIntoBatch(
  existing: PendingBatch | undefined,
  projectId: string,
  triggerId: string,
  sourceId: string,
  eventName: string,
  customPrompt: string | undefined,
  incoming: SendBatch,
  policy: {
    routeFingerprint: string;
    destination: AutoPingDestination;
    routeLeaseId: string;
  },
): PendingBatch {
  if (existing) {
    const replaced = existing.batch.merge(incoming);
    if (replaced) {
      existing.admissionCapRetryAt = undefined;
      existing.admissionCapDenials = undefined;
      existing.retryAccounting = existing.retryAccounting.filter(
        (entry) => !entry.itemKey.startsWith(replaced.retiredItemPrefix),
      );
    }
    existing.retryAccounting = reconcileRetryAccounting(existing.batch, existing.retryAccounting);
    return existing;
  }
  return {
    projectId,
    triggerId,
    sourceId,
    eventName,
    customPrompt,
    customPromptRecorded: false,
    batch: incoming,
    notBeforeAt: Date.now() + sendWindowMs(incoming),
    routeFingerprint: policy.routeFingerprint,
    destination: policy.destination,
    workId: randomUUID(),
    revision: 1,
    routeLeaseId: policy.routeLeaseId,
    retryAccounting: reconcileRetryAccounting(incoming, []),
  };
}

function reconcileRetryAccounting(
  batch: SendBatch,
  prior: readonly SendBatchRetryEntry[],
): SendBatchRetryEntry[] {
  // Explicit fields: a legacy `ciAttempts` key from an older file is dropped here.
  const entries = new Map(
    prior.map((entry) => [
      entry.itemKey,
      {
        itemKey: entry.itemKey,
        fingerprint: entry.fingerprint,
        deliveryAttempts: entry.deliveryAttempts,
        nextAttemptAt: entry.nextAttemptAt,
      },
    ]),
  );
  for (const item of batch.retryItems()) {
    if (entries.get(item.itemKey)?.fingerprint === item.fingerprint) continue;
    entries.set(item.itemKey, {
      itemKey: item.itemKey,
      fingerprint: item.fingerprint,
      deliveryAttempts: 0,
      nextAttemptAt: 0,
    });
  }
  return [...entries.values()];
}

function exhausted(entry: SendBatchRetryEntry): boolean {
  return entry.deliveryAttempts >= DELIVERY_MAX_ATTEMPTS;
}

function buildAutoPingRoute(
  config: AppConfig,
  projectId: string,
  triggerId: string,
  trigger: SendTriggerConfig,
  destination: AutoPingDestination,
): AutoPingRouteDescriptor | null {
  const source = config.projects[projectId]?.sources[trigger.source];
  if (!source) return null;
  return {
    version: 1,
    projectId,
    triggerId,
    sourceId: trigger.source,
    sourceType: source.type,
    eventName: trigger.event,
    actionKind: "send",
    destination,
    spawnDeskGroup: false,
  };
}

function logTriggerEvent(
  dataDir: string,
  event: string,
  entry: Omit<SpurLogEntry, "timestamp" | "event">,
): void {
  logSpurEvent(dataDir, { event, ...entry });
}

function spawnRouteFingerprint(
  config: AppConfig,
  projectId: string,
  triggerId: string,
  trigger: SpawnTriggerConfig,
): string {
  return JSON.stringify({
    projectId,
    sourceId: trigger.source,
    sourceType: config.projects[projectId]?.sources[trigger.source]?.type,
    triggerId,
    trigger,
  });
}

export function startConfiguredTriggers(deps: StartConfiguredTriggersDeps): TriggerGroupController {
  const logger = deps.logger ?? DEFAULT_TRIGGER_LOGGER;
  const autoPing = deps.autoPing;
  const memoryHoldEngaged = deps.memoryHoldEngaged ?? (() => false);
  const noticeBlockedTrigger = deps.noticeBlockedTrigger ?? (() => {});
  const admissionClosed = deps.admissionClosed ?? (() => false);
  const unsubscribers: Array<() => void> = [];
  const inFlight = new Set<Promise<void>>();
  const pendingBatches = new Map<string, PendingBatch>();
  const pendingSpawns = readPendingSpawnWork(deps.config.dataDir);
  const interruptedKeys = new Map<string, number>();
  const serialByKey = new Map<string, Promise<void>>();
  const tickFlushQueued = new Set<string>();
  const routeLeases = new Map<string, string>();
  const loggedSuppressions = new Map<string, Set<string>>();
  const autoCloseChecks: Array<() => void> = [];
  let flushTimer: NodeJS.Timeout | null = null;
  let autoCloseTimer: NodeJS.Timeout | null = null;
  let stopped = false;
  const interactiveFlushTimers = new Set<NodeJS.Timeout>();

  const leaseForRoute = (
    routeFingerprint: string,
    descriptor?: AutoPingRouteDescriptor,
  ): string => {
    const existing = routeLeases.get(routeFingerprint);
    if (existing) return existing;
    const leaseId = autoPing.registerRoute(routeFingerprint, descriptor);
    routeLeases.set(routeFingerprint, leaseId);
    return leaseId;
  };

  // Clears the work `batch` owns. Another controller's replacement generation
  // can already hold this queue key on disk, so the persisted record is deleted
  // by `workId`, never by queue key.
  const clearBatch = (
    queueKey: string,
    batch: PendingBatch,
    options?: {
      keepInterrupted?: boolean;
      deletePersisted?: boolean;
      expectedRevision?: number;
    },
  ): boolean => {
    const current = pendingBatches.get(queueKey);
    if (current?.workId !== batch.workId) return false;
    if (options?.deletePersisted !== false) {
      const revision = options?.expectedRevision ?? batch.revision;
      if (
        current.revision !== revision ||
        !deletePendingSendBatchConditional(deps.config.dataDir, { workId: batch.workId, revision })
      )
        return false;
    }
    loggedSuppressions.delete(batch.workId);
    pendingBatches.delete(queueKey);
    if (!options?.keepInterrupted) {
      interruptedKeys.delete(queueKey);
    }
    if (flushTimer && pendingBatches.size === 0 && pendingSpawns.size === 0) {
      clearInterval(flushTimer);
      flushTimer = null;
    }
    return true;
  };

  const dropWrongPrAlertTarget = (
    queueKey: string,
    batch: PendingBatch,
    session: SessionView,
  ): boolean => {
    if (
      !isPrAlertEvent(batch.eventName) ||
      allowsPrAlertBatch(deps.config.dataDir, session, batch.batch.serialize())
    )
      return false;
    clearBatch(queueKey, batch);
    logTriggerEvent(deps.config.dataDir, "trigger.send.dropped", {
      level: "warn",
      sessionId: session.id,
      projectId: batch.projectId,
      sourceId: batch.sourceId,
      triggerId: batch.triggerId,
      message: "Dropped PR alert after its owner or PR binding changed",
      details: { reason: "pr_alert_owner_changed" },
    });
    return true;
  };

  // One `trigger.send.suppressed` line per (work, item, reason, fingerprint):
  // a tick that meets the same suppressed item again stays silent.
  const logSuppressed = (
    batch: PendingBatch,
    reason: "muted" | "budget_exhausted" | "conflict_already_delivered" | "ci_seen",
    item: { itemKey: string; fingerprint?: string },
    extra: Record<string, unknown> = {},
  ): void => {
    const logged = loggedSuppressions.get(batch.workId) ?? new Set<string>();
    loggedSuppressions.set(batch.workId, logged);
    const dedupeKey = JSON.stringify([item.itemKey, reason, item.fingerprint ?? null]);
    if (logged.has(dedupeKey)) return;
    logged.add(dedupeKey);
    logTriggerEvent(deps.config.dataDir, "trigger.send.suppressed", {
      level: "info",
      sessionId: batch.batch.sessionId,
      projectId: batch.projectId,
      sourceId: batch.sourceId,
      triggerId: batch.triggerId,
      message: `Suppressed trigger update item for ${batch.batch.sessionId}: ${reason}`,
      details: { reason, itemKeys: [item.itemKey], ...extra },
    });
  };

  const filterMutedItems = (batch: PendingBatch, target: SendBatch): void => {
    const itemKeys = new Map(target.retryItems().map((item) => [item.key, item]));
    target.filterMuted(
      (item) => autoPing.matchMute(batch.routeFingerprint, batch.destination, item),
      (key, match) => {
        const item = itemKeys.get(key);
        if (item)
          logSuppressed(batch, "muted", item, {
            mode: match.mode,
            suppressionId: match.suppressionId,
          });
      },
    );
  };

  const deliverBatch = async (
    queueKey: string,
    batch: PendingBatch,
    interrupt: boolean,
    session: SessionView,
  ): Promise<DeliveryOutcome> => {
    const prepared = await autoPing.withRouteLock(batch.routeFingerprint, async () => {
      const persisted = readPendingSendBatch(deps.config.dataDir, batch.workId);
      if (!persisted) return { outcome: { status: "suppressed" } as DeliveryOutcome };
      if (persisted.claim && autoPing.isRouteLeaseActive(persisted.claim.routeLeaseId)) {
        return { outcome: { status: "suppressed" } as DeliveryOutcome };
      }
      const authoritativeBatch = restoreSendBatch(persisted.batch);
      if (!authoritativeBatch || authoritativeBatch.sessionId !== batch.batch.sessionId) {
        return { outcome: { status: "suppressed" } as DeliveryOutcome };
      }
      batch.batch = authoritativeBatch;
      batch.admissionCapRetryAt = persisted.admissionCapRetryAt;
      batch.admissionCapDenials = persisted.admissionCapDenials;
      const now = Date.now();
      if (batch.admissionCapRetryAt !== undefined && now < batch.admissionCapRetryAt) {
        return { outcome: { status: "suppressed" } as DeliveryOutcome };
      }
      batch.admissionCapRetryAt = undefined;
      batch.batch.prune(deps.config.dataDir);
      const snapshotPruned = batch.batch.isEmpty();
      let livePruned = false;
      batch.revision = persisted.revision ?? 0;
      batch.retryAccounting = reconcileRetryAccounting(
        batch.batch,
        persisted.retryAccounting ?? [],
      );
      filterMutedItems(batch, batch.batch);
      const beforeAttempt = batch.retryAccounting.map((entry) => ({ ...entry }));
      let accounting = new Map(batch.retryAccounting.map((entry) => [entry.itemKey, entry]));
      const submission = restoreSendBatch(structuredClone(batch.batch.serialize()));
      if (!submission) return { outcome: { status: "suppressed" } as DeliveryOutcome };
      submission.filterItems((item) => {
        const entry = accounting.get(item.itemKey);
        if (!entry) return false;
        if (exhausted(entry)) {
          logSuppressed(batch, "budget_exhausted", item, { attempts: entry.deliveryAttempts });
          return false;
        }
        const delay = DELIVERY_RETRY_BASE_MS * 2 ** (entry.deliveryAttempts - 1);
        if (
          entry.nextAttemptAt > now &&
          sessionRestartedSince(session, entry.nextAttemptAt - delay)
        )
          entry.nextAttemptAt = 0;
        return entry.nextAttemptAt <= now;
      });
      const selectedComments = new Set(
        submission
          .retryItems()
          .filter((item) => item.refreshComment)
          .slice(0, 4)
          .map((item) => item.itemKey),
      );
      submission.filterItems((item) => !item.refreshComment || selectedComments.has(item.itemKey));
      const originalItems = submission.retryItems();
      const conflictClaims: string[] = [];
      const allTerminal = (): boolean =>
        batch.batch.retryItems().every((item) => {
          const entry = batch.retryAccounting.find(
            (candidate) => candidate.itemKey === item.itemKey,
          );
          return !entry || exhausted(entry);
        });
      const dropTerminal = (claim?: { revision: number; claimId: string }): void => {
        const attempts = Math.max(
          0,
          ...batch.retryAccounting.map((entry) => entry.deliveryAttempts),
        );
        const deleted = deletePendingSendBatchConditional(deps.config.dataDir, {
          workId: batch.workId,
          ...claim,
        });
        if (!deleted) return;
        clearBatch(queueKey, batch, {
          keepInterrupted: interrupt && !batch.batch.isEmpty(),
          deletePersisted: false,
        });
        if (!batch.batch.isEmpty() || snapshotPruned || livePruned) {
          logTriggerEvent(deps.config.dataDir, "trigger.send.dropped", {
            level: "warn",
            sessionId: batch.batch.sessionId,
            projectId: batch.projectId,
            sourceId: batch.sourceId,
            triggerId: batch.triggerId,
            message: `Dropped queued trigger update for ${batch.batch.sessionId} after ${attempts} attempts`,
            details: {
              reason: snapshotPruned
                ? "snapshot_pruned"
                : livePruned && batch.batch.isEmpty()
                  ? "live_pruned"
                  : "retry_exhausted",
              attempts,
              interrupt,
            },
          });
        }
      };
      if (submission.isEmpty()) {
        if (allTerminal()) dropTerminal();
        return { outcome: { status: "suppressed" } as DeliveryOutcome };
      }
      const charge = (item: SendBatchItem): void => {
        const entry = accounting.get(item.itemKey);
        if (!entry) return;
        entry.deliveryAttempts += 1;
        entry.nextAttemptAt = now + DELIVERY_RETRY_BASE_MS * 2 ** (entry.deliveryAttempts - 1);
      };
      for (const item of originalItems) {
        if (selectedComments.has(item.itemKey)) charge(item);
      }
      const claimId = randomUUID();
      let claimedRevision = (persisted.revision ?? 0) + 1;
      let claimed: PersistedPendingBatch = {
        ...persisted,
        admissionCapRetryAt: batch.admissionCapRetryAt,
        admissionCapDenials: batch.admissionCapDenials,
        batch: batch.batch.serialize(),
        retryAccounting: batch.retryAccounting,
        revision: claimedRevision,
        claim: {
          controllerId: batch.routeLeaseId,
          routeLeaseId: batch.routeLeaseId,
          claimId,
          claimedAt: new Date().toISOString(),
        },
      };
      if (
        !updatePendingSendBatchConditional(
          deps.config.dataDir,
          { workId: batch.workId, revision: persisted.revision ?? 0 },
          claimed,
        )
      ) {
        return { outcome: { status: "suppressed" } as DeliveryOutcome };
      }
      batch.revision = claimedRevision;
      const persistResult = (suppressedHoldAt?: string): void => {
        const { claim: _claim, ...unclaimed } = claimed;
        void _claim;
        const record = {
          ...unclaimed,
          admissionCapRetryAt: batch.admissionCapRetryAt,
          admissionCapDenials: batch.admissionCapDenials,
          revision: claimedRevision + 1,
          batch: batch.batch.serialize(),
          retryAccounting: batch.retryAccounting,
          ...(suppressedHoldAt !== undefined ? { suppressedHoldAt } : {}),
        };
        const updated = updatePendingSendBatchConditional(
          deps.config.dataDir,
          { workId: batch.workId, revision: claimedRevision, claimId },
          record,
        );
        if (!updated) return;
        batch.revision = claimedRevision + 1;
        pendingBatches.set(queueKey, batch);
      };
      if (selectedComments.size > 0 && submission.refresh) {
        const results = await submission.refresh(deps.config.dataDir, session.pr);
        const deleted = new Set(
          results.filter((result) => result.status === "deleted").map((result) => result.key),
        );
        livePruned = deleted.size > 0;
        const deletedKeys = new Set(
          batch.batch
            .retryItems()
            .filter((item) => deleted.has(item.key))
            .map((item) => item.itemKey),
        );
        batch.batch.filterItems((item) => !deleted.has(item.key));
        batch.retryAccounting = batch.retryAccounting.filter(
          (entry) => !deletedKeys.has(entry.itemKey),
        );
        for (const key of deletedKeys) accounting.delete(key);
        const refreshedState = submission.serialize();
        if (refreshedState.kind === "review" && refreshedState.prUrl) {
          const recovered = restoreSendBatch({
            ...batch.batch.serialize(),
            prUrl: refreshedState.prUrl,
            repo: refreshedState.repo,
          });
          if (recovered) batch.batch = recovered;
        }
        for (const result of results) {
          if (result.status !== "failed") continue;
          logTriggerEvent(deps.config.dataDir, "trigger.send.failed", {
            level: "error",
            sessionId: batch.batch.sessionId,
            projectId: batch.projectId,
            sourceId: batch.sourceId,
            triggerId: batch.triggerId,
            message: `Failed to resolve queued feedback ${result.key}: ${result.error}`,
            details: { interrupt },
          });
        }
      }
      submission.filterItems((item) => {
        if (
          item.ci &&
          !autoPing.isCiNew(batch.routeFingerprint, item.ci.prNumber, item.ci.head, item.ci.checks)
        ) {
          batch.batch.filterItems((retained) => retained.itemKey !== item.itemKey);
          logSuppressed(batch, "ci_seen", item);
          return false;
        }
        if (!item.mergeConflict) return true;
        const claim = autoPing.claimMergeConflict(
          batch.routeFingerprint,
          item.mergeConflict.prNumber,
          `${item.itemKey}:${item.fingerprint}`,
        );
        if (claim === "accepted") {
          conflictClaims.push(item.itemKey);
          return true;
        }
        batch.batch.filterItems((retained) => retained.itemKey !== item.itemKey);
        logSuppressed(
          batch,
          claim === "exhausted" ? "budget_exhausted" : "conflict_already_delivered",
          item,
        );
        return false;
      });
      const submitted = new Map(submission.retryItems().map((item) => [item.itemKey, item]));
      if (submission.isEmpty()) {
        if (allTerminal()) dropTerminal({ revision: claimedRevision, claimId });
        else persistResult();
        return { outcome: { status: "suppressed" } as DeliveryOutcome };
      }
      batch.batch.merge(submission);
      batch.retryAccounting = reconcileRetryAccounting(batch.batch, batch.retryAccounting);
      accounting = new Map(batch.retryAccounting.map((entry) => [entry.itemKey, entry]));
      for (const item of submitted.values()) {
        if (
          !selectedComments.has(item.itemKey) ||
          originalItems.find((original) => original.itemKey === item.itemKey)?.fingerprint !==
            item.fingerprint
        ) {
          charge(item);
        }
      }
      const updatedClaim = {
        ...claimed,
        revision: claimedRevision + 1,
        batch: batch.batch.serialize(),
        retryAccounting: batch.retryAccounting,
      };
      if (
        !updatePendingSendBatchConditional(
          deps.config.dataDir,
          { workId: batch.workId, revision: claimedRevision, claimId },
          updatedClaim,
        )
      ) {
        if (conflictClaims.length > 0) autoPing.refundMergeConflict(batch.routeFingerprint);
        return { outcome: { status: "suppressed" } as DeliveryOutcome };
      }
      claimed = updatedClaim;
      claimedRevision = updatedClaim.revision;
      batch.revision = claimedRevision;
      const refundSubmitted = (): void => {
        const original = new Map(beforeAttempt.map((entry) => [entry.itemKey, entry]));
        batch.retryAccounting = batch.retryAccounting.map((entry) =>
          submitted.get(entry.itemKey)?.fingerprint === entry.fingerprint
            ? { ...(original.get(entry.itemKey) ?? entry), fingerprint: entry.fingerprint }
            : entry,
        );
      };
      const { handle } = autoPing.createGrant({
        routeFingerprint: batch.routeFingerprint,
        destination: batch.destination,
        actorSessionId: submission.sessionId,
        ...submission.muteGrant(),
      });
      submission.attachHandle(handle);
      let accepted = false;
      let denied = false;
      const allowDelivery = () => {
        const current = readSession(deps.config.dataDir, submission.sessionId) ?? session;
        const allowed =
          isSendTriggerAllowed(current, batch.triggerId) &&
          allowsPrAlertBatch(deps.config.dataDir, current, submission.serialize());
        if (!allowed) denied = true;
        return allowed;
      };
      const delivery = deps.sessionService.deliver(submission.sessionId, submission.format(), {
        interrupt,
        sensitive: true,
        ...(batch.batch.interactive && dismissesNativePrompt(session)
          ? { dismissNativePrompt: true as const }
          : {}),
        ...(isPrAlertEvent(batch.eventName)
          ? {
              allowDelivery,
              observeDelivery: (stage: "input-started" | "accepted") => {
                if (stage === "accepted") accepted = true;
              },
            }
          : {}),
      });
      return {
        run: async (): Promise<DeliveryOutcome> => {
          try {
            try {
              await delivery;
            } catch (error) {
              if (!isPrAlertEvent(batch.eventName) || !denied) throw error;
            }
            if (isPrAlertEvent(batch.eventName) && !accepted && (!allowDelivery() || denied)) {
              return await autoPing.withRouteLock(batch.routeFingerprint, async () => {
                const latest = readPendingSendBatch(deps.config.dataDir, batch.workId);
                if (latest?.claim?.claimId !== claimId) return { status: "suppressed" };
                if (conflictClaims.length > 0) autoPing.refundMergeConflict(batch.routeFingerprint);
                if (latest.revision !== claimedRevision) {
                  const latestBatch = restoreSendBatch(latest.batch);
                  if (!latestBatch) return { status: "suppressed" };
                  batch.batch = latestBatch;
                  batch.retryAccounting = reconcileRetryAccounting(
                    latestBatch,
                    latest.retryAccounting ?? [],
                  );
                  claimed = { ...latest, claim: latest.claim };
                  claimedRevision = latest.revision ?? 0;
                  refundSubmitted();
                  persistResult();
                } else if (
                  deletePendingSendBatchConditional(deps.config.dataDir, {
                    workId: batch.workId,
                    claimId,
                    revision: claimedRevision,
                  })
                ) {
                  clearBatch(queueKey, batch, { deletePersisted: false });
                }
                return { status: "suppressed" };
              });
            }
            return await autoPing.withRouteLock(batch.routeFingerprint, async () => {
              const latest = readPendingSendBatch(deps.config.dataDir, batch.workId);
              if (latest?.claim?.claimId !== claimId) return { status: "suppressed" };
              const latestBatch = restoreSendBatch(latest.batch);
              if (!latestBatch) return { status: "suppressed" };
              batch.batch = latestBatch;
              batch.retryAccounting = reconcileRetryAccounting(
                latestBatch,
                latest.retryAccounting ?? [],
              );
              batch.admissionCapRetryAt = latest.admissionCapRetryAt;
              batch.admissionCapDenials = latest.admissionCapDenials;
              claimed = { ...latest, claim: latest.claim };
              claimedRevision = latest.revision ?? 0;
              batch.admissionCapRetryAt = undefined;
              batch.admissionCapDenials = undefined;
              if (batch.customPrompt !== undefined && !batch.customPromptRecorded) {
                logUserInputEvent(deps.config.dataDir, {
                  sessionId: batch.batch.sessionId,
                  projectId: batch.projectId,
                  sourceId: batch.sourceId,
                  triggerId: batch.triggerId,
                  kind: "trigger_send_prompt",
                  source: "trigger",
                  text: batch.customPrompt,
                  details: { eventName: batch.eventName },
                });
                batch.customPromptRecorded = true;
              }
              logTriggerEvent(deps.config.dataDir, "trigger.send.delivered", {
                level: "info",
                sessionId: batch.batch.sessionId,
                projectId: batch.projectId,
                sourceId: batch.sourceId,
                triggerId: batch.triggerId,
                message: `Delivered queued trigger update to ${batch.batch.sessionId}`,
                details: {
                  interrupt,
                  attempt: Math.max(
                    ...batch.retryAccounting.map((entry) => entry.deliveryAttempts),
                  ),
                },
              });
              for (const item of submitted.values()) {
                if (item.ci)
                  autoPing.markCiDelivered(
                    batch.routeFingerprint,
                    item.ci.prNumber,
                    item.ci.head,
                    item.ci.checks,
                  );
                if (item.mergeConflict)
                  autoPing.markMergeConflictDelivered(
                    batch.routeFingerprint,
                    `${item.itemKey}:${item.fingerprint}`,
                  );
              }
              batch.batch.filterItems(
                (item) => submitted.get(item.itemKey)?.fingerprint !== item.fingerprint,
              );
              batch.retryAccounting = batch.retryAccounting.filter(
                (entry) => submitted.get(entry.itemKey)?.fingerprint !== entry.fingerprint,
              );
              if (allTerminal()) dropTerminal({ revision: claimedRevision, claimId });
              else persistResult();
              return { status: "delivered" };
            });
          } catch (error) {
            return autoPing.withRouteLock(batch.routeFingerprint, async () => {
              const latest = readPendingSendBatch(deps.config.dataDir, batch.workId);
              if (latest?.claim?.claimId !== claimId) return { status: "suppressed" };
              const latestBatch = restoreSendBatch(latest.batch);
              if (!latestBatch) return { status: "suppressed" };
              batch.batch = latestBatch;
              batch.retryAccounting = reconcileRetryAccounting(
                latestBatch,
                latest.retryAccounting ?? [],
              );
              batch.admissionCapRetryAt = latest.admissionCapRetryAt;
              batch.admissionCapDenials = latest.admissionCapDenials;
              claimed = { ...latest, claim: latest.claim };
              claimedRevision = latest.revision ?? 0;
              for (const entry of batch.retryAccounting) {
                if (submitted.get(entry.itemKey)?.fingerprint !== entry.fingerprint) continue;
                const charged = accounting.get(entry.itemKey);
                if (!charged) continue;
                entry.deliveryAttempts = charged.deliveryAttempts;
                entry.nextAttemptAt =
                  Date.now() + DELIVERY_RETRY_BASE_MS * 2 ** (entry.deliveryAttempts - 1);
              }
              if (error instanceof SessionRateLimitedError) {
                if (conflictClaims.length > 0) autoPing.refundMergeConflict(batch.routeFingerprint);
                logTriggerEvent(deps.config.dataDir, "trigger.send.suppressed_rate_limited", {
                  level: "info",
                  sessionId: batch.batch.sessionId,
                  projectId: batch.projectId,
                  sourceId: batch.sourceId,
                  triggerId: batch.triggerId,
                  message: `Suppressed queued trigger update to ${batch.batch.sessionId} while rate limited`,
                  details: {
                    interrupt,
                    attempt: null,
                  },
                });
                refundSubmitted();
                persistResult();
                return { status: "suppressed" };
              }
              // Same shape as a rate limit: the session is alive and takes the batch
              // once its last prompt is confirmed, so no attempt is spent. Logged
              // once per hold: the persisted batch remembers the hold it logged.
              if (error instanceof LaunchPromptPendingError) {
                if (conflictClaims.length > 0) autoPing.refundMergeConflict(batch.routeFingerprint);
                const holdAt = error.submitUnconfirmedAt;
                if (holdAt === undefined || persisted.suppressedHoldAt !== holdAt) {
                  logTriggerEvent(deps.config.dataDir, "trigger.send.suppressed_launch_pending", {
                    level: "info",
                    sessionId: batch.batch.sessionId,
                    projectId: batch.projectId,
                    sourceId: batch.sourceId,
                    triggerId: batch.triggerId,
                    message: `Suppressed queued trigger update to ${batch.batch.sessionId}: last prompt not confirmed`,
                    details: {
                      interrupt,
                      attempt: null,
                      ...(holdAt !== undefined ? { submitUnconfirmedAt: holdAt } : {}),
                    },
                  });
                }
                refundSubmitted();
                persistResult(holdAt);
                return { status: "suppressed" };
              }
              if (error instanceof SessionAdmissionDeniedError) {
                if (conflictClaims.length > 0) autoPing.refundMergeConflict(batch.routeFingerprint);
                logTriggerEvent(
                  deps.config.dataDir,
                  error.reason === "memory_guard"
                    ? "trigger.send.suppressed_memory_guard"
                    : "trigger.send.suppressed_admission",
                  {
                    level: "info",
                    sessionId: batch.batch.sessionId,
                    projectId: batch.projectId,
                    sourceId: batch.sourceId,
                    triggerId: batch.triggerId,
                    message: `Suppressed queued trigger update to ${batch.batch.sessionId}: ${error.message}`,
                    details: {
                      interrupt,
                      attempt: null,
                    },
                  },
                );
                refundSubmitted();
                if (error.reason === "cap") {
                  batch.admissionCapDenials = Math.min(
                    (batch.admissionCapDenials ?? 0) + 1,
                    DELIVERY_MAX_ATTEMPTS - 1,
                  );
                  batch.admissionCapRetryAt =
                    Date.now() + DELIVERY_RETRY_BASE_MS * 2 ** (batch.admissionCapDenials - 1);
                }
                persistResult();
                return { status: "suppressed" };
              }
              const message = error instanceof Error ? error.message : String(error);
              logTriggerEvent(deps.config.dataDir, "trigger.send.failed", {
                level: "error",
                sessionId: batch.batch.sessionId,
                projectId: batch.projectId,
                sourceId: batch.sourceId,
                triggerId: batch.triggerId,
                message: `Failed to deliver queued trigger update to ${batch.batch.sessionId}: ${message}`,
                details: {
                  interrupt,
                  attempt: Math.max(
                    ...batch.retryAccounting.map((entry) => entry.deliveryAttempts),
                  ),
                },
              });
              logger.warn(
                `[trigger:${batch.projectId}/${batch.triggerId}] failed to deliver queued updates: ${message}`,
              );
              const current = await loadSessionOrClear(queueKey, batch);
              if (current && isClosedState(current.state)) {
                for (const entry of batch.retryAccounting) {
                  if (submitted.get(entry.itemKey)?.fingerprint === entry.fingerprint)
                    entry.nextAttemptAt = 0;
                }
              }
              if (allTerminal()) dropTerminal({ revision: claimedRevision, claimId });
              else persistResult();
              return { status: "failed", error: message };
            });
          }
        },
      };
    });
    if ("outcome" in prepared) return prepared.outcome;
    return prepared.run();
  };

  const scheduleFlushLoop = (): void => {
    if (flushTimer || (pendingBatches.size === 0 && pendingSpawns.size === 0) || stopped) return;
    flushTimer = setInterval(() => {
      for (const work of pendingSpawns.values())
        enqueue(spawnQueueKey(work), () => flushSpawn(work));
      for (const [queueKey, batch] of pendingBatches) {
        // One tick flush per key in flight: the batch stays pending, so a
        // skipped tick only delays delivery to the next one.
        if (tickFlushQueued.has(queueKey)) continue;
        tickFlushQueued.add(queueKey);
        enqueue(queueKey, async () => {
          try {
            await flushPending(queueKey, batch);
          } finally {
            tickFlushQueued.delete(queueKey);
          }
        });
      }
    }, 5_000);
  };

  const enqueue = (queueKey: string, task: () => Promise<void>): void => {
    const next = (serialByKey.get(queueKey) ?? Promise.resolve())
      .catch(() => {
        // Keep the chain alive after earlier failures.
      })
      .then(task)
      .finally(() => {
        if (serialByKey.get(queueKey) === next) {
          serialByKey.delete(queueKey);
        }
      });
    serialByKey.set(queueKey, next);
    inFlight.add(next);
    void next.finally(() => {
      inFlight.delete(next);
    });
  };

  const spawnQueueKey = (work: PersistedSpawnWork): string => {
    const data = work.eventData;
    return WORK_ITEM_NEW_EVENT_NAMES.has(work.eventName) && isWorkItemEventData(data)
      ? `${work.projectId}:${work.triggerId}:${work.sourceId}:work-item:${data.externalId}`
      : `spawn:${work.workId}`;
  };
  const flushSpawn = async (work: PersistedSpawnWork): Promise<void> => {
    const current = (): boolean =>
      !stopped &&
      !admissionClosed() &&
      pendingSpawns.get(work.workId) === work &&
      readPendingSpawnWork(deps.config.dataDir).get(work.workId)?.revision === work.revision;
    if (!current() || work.notBeforeAt > Date.now() || memoryHoldEngaged()) return;
    const trigger = deps.config.projects[work.projectId]?.triggers[work.triggerId];
    if (
      !trigger ||
      isSendTrigger(trigger) ||
      trigger.source !== work.sourceId ||
      trigger.event !== work.eventName ||
      spawnRouteFingerprint(deps.config, work.projectId, work.triggerId, trigger) !==
        work.routeFingerprint ||
      trigger.spawn.blocks.length !== work.blocks.length
    ) {
      const data = work.eventData;
      if (isWorkItemEventData(data)) {
        const claim = readWorkItemLifecycles(
          deps.config.dataDir,
          work.projectId,
          work.sourceId,
        ).get(data.externalId);
        if (claim?.state === "pending" && claim.spawnWorkId === work.workId)
          recordWorkItemLifecycle(deps.config.dataDir, work.projectId, work.sourceId, {
            ...claim,
            state: "failed",
            error: "Spawn route changed or removed",
          });
      }
      deletePendingSpawnWork(deps.config.dataDir, work.workId, work.revision);
      pendingSpawns.delete(work.workId);
      return;
    }
    const save = (): boolean => {
      if (!current()) return false;
      const revision = work.revision;
      work.revision += 1;
      return writePendingSpawnWork(deps.config.dataDir, work, revision);
    };
    await runSpawnTrigger(
      deps.config.dataDir,
      deps.sessionService,
      work.projectId,
      work.triggerId,
      work.sourceId,
      work.eventName,
      trigger.spawn.blocks,
      trigger.spawn.autoClose,
      trigger.spawn.restrictWrites,
      trigger.spawn.allowedTriggers,
      trigger.spawnDeskGroup,
      work.eventData,
      logger,
      { work, current, save },
    );
    if (current() && work.nextBlockIndex === work.blocks.length) {
      const data = work.eventData;
      if (WORK_ITEM_NEW_EVENT_NAMES.has(work.eventName) && isWorkItemEventData(data)) {
        const claim = readWorkItemLifecycles(
          deps.config.dataDir,
          work.projectId,
          work.sourceId,
        ).get(data.externalId);
        const ownsClaim =
          claim?.state === "pending"
            ? claim.spawnWorkId === work.workId
            : claim?.state === "running" &&
              work.blocks.some(
                (block) => block.state === "succeeded" && block.sessionId === claim.sessionId,
              );
        if (claim && ownsClaim) {
          // The single outcome writer: a failed block leaves a due retry while
          // budget remains; the source poll re-emits it (work-item-backlog.ts).
          const { retryAt: _retryAt, ...base } = claim;
          const attempts = claim.attempts ?? 0;
          const failed = work.blocks.some((block) => block.state === "failed");
          const retry =
            failed && attempts < WORK_ITEM_RETRY_LIMIT
              ? { retryAt: nextWorkItemRetryAt(attempts, Date.now()) }
              : {};
          recordWorkItemLifecycle(
            deps.config.dataDir,
            work.projectId,
            work.sourceId,
            work.lastSessionId !== undefined
              ? { ...base, ...retry, state: "running", sessionId: work.lastSessionId }
              : {
                  ...base,
                  ...retry,
                  state: "failed",
                  error: work.failures.at(-1) ?? "Spawn intention completed without a session",
                },
          );
          if (failed && attempts >= WORK_ITEM_RETRY_LIMIT)
            logWorkItemRetryExhausted(
              deps.config.dataDir,
              work.projectId,
              work.sourceId,
              work.triggerId,
              data.externalId,
              attempts,
            );
        }
      }
      deletePendingSpawnWork(deps.config.dataDir, work.workId, work.revision);
      pendingSpawns.delete(work.workId);
    }
  };

  // One timer per new interactive batch: flush as soon as the send window and
  // the agent's idle gate allow, instead of waiting for the 5s tick. Claim and
  // attempt accounting stay in flushPending, so a timer and a tick that both
  // fire deliver once. Never reschedules; a closed gate is left to the tick.
  const scheduleInteractiveFlush = (
    queueKey: string,
    batch: PendingBatch,
    session: SessionView,
  ): void => {
    const gateOpensAt = Math.max(
      batch.notBeforeAt,
      Date.parse(session.lastActivityAt) + sendWindowMs(batch.batch),
    );
    const delayMs = Math.max(0, gateOpensAt - Date.now() + INTERACTIVE_FLUSH_MARGIN_MS);
    const workId = batch.workId;
    const timer = setTimeout(() => {
      interactiveFlushTimers.delete(timer);
      if (stopped) return;
      const current = pendingBatches.get(queueKey);
      if (current?.workId !== workId) return;
      enqueue(queueKey, async () => {
        await flushPending(queueKey, current);
      });
    }, delayMs);
    timer.unref();
    interactiveFlushTimers.add(timer);
  };

  const loadSessionOrClear = async (
    queueKey: string,
    batch: PendingBatch,
  ): Promise<SessionView | null> => {
    const expectedRevision = batch.revision;
    try {
      return await deps.sessionService.get(batch.batch.sessionId);
    } catch (error) {
      const cleared = clearBatch(queueKey, batch, { expectedRevision });
      if (!cleared) return null;
      const message = error instanceof Error ? error.message : String(error);
      logTriggerEvent(deps.config.dataDir, "trigger.send.dropped", {
        level: "warn",
        sessionId: batch.batch.sessionId,
        projectId: batch.projectId,
        sourceId: batch.sourceId,
        triggerId: batch.triggerId,
        message: `Dropped queued trigger update for ${batch.batch.sessionId}: ${message}`,
        details: {
          reason: "session_lookup_failed",
        },
      });
      logger.warn(
        `[trigger:${batch.projectId}/${batch.triggerId}] failed to load ${batch.batch.sessionId}: ${message}`,
      );
      return null;
    }
  };

  const dropNotAllowed = (
    queueKey: string,
    batch: PendingBatch,
    session: SessionView,
    ids: { sessionId: string; projectId: string; sourceId: string; triggerId: string },
  ): void => {
    clearBatch(queueKey, batch);
    logTriggerEvent(deps.config.dataDir, "trigger.send.dropped", {
      level: "warn",
      ...ids,
      message: `Dropped queued trigger update for ${ids.sessionId}: trigger ${ids.triggerId} is not allowed`,
      details: {
        reason: "trigger_not_allowed",
      },
    });
    logger.warn(
      `[trigger:${ids.projectId}/${ids.triggerId}] dropped queued update: trigger not allowed for ${ids.sessionId}`,
    );
    if (session.closeoutOwner === true) noticeBlockedTrigger(ids.sessionId, ids.triggerId);
  };

  const flushPending = async (queueKey: string, batch: PendingBatch): Promise<void> => {
    if (!pendingBatches.has(queueKey)) return;

    const session = await loadSessionOrClear(queueKey, batch);
    if (!session) return;

    // The memory shed pauses a session by writing status "stopped" with
    // stopReason "memory_shed"; dropsQueuedSend exempts exactly that marker so
    // the shed's own pause does not destroy the batch.
    if (dropsQueuedSend(session)) {
      clearBatch(queueKey, batch);
      logTriggerEvent(deps.config.dataDir, "trigger.send.dropped", {
        level: "warn",
        sessionId: batch.batch.sessionId,
        projectId: batch.projectId,
        sourceId: batch.sourceId,
        triggerId: batch.triggerId,
        message: `Dropped queued trigger update for closed session ${batch.batch.sessionId}`,
        details: {
          reason: "closed_session",
          sessionState: session.state,
        },
      });
      logger.warn(
        `[trigger:${batch.projectId}/${batch.triggerId}] dropped queued updates for ${session.state} session ${batch.batch.sessionId}`,
      );
      return;
    }

    if (isBlockedAwaitingRecovery(session)) {
      return; // stays queued; delivered later once the session leaves rate_limited/error
    }

    // Holds precede persisted attempt claims.
    if (memoryHoldEngaged()) {
      return;
    }

    if (!isSendTriggerAllowed(session, batch.triggerId)) {
      dropNotAllowed(queueKey, batch, session, {
        sessionId: batch.batch.sessionId,
        projectId: batch.projectId,
        sourceId: batch.sourceId,
        triggerId: batch.triggerId,
      });
      return;
    }

    if (dropWrongPrAlertTarget(queueKey, batch, session)) return;
    const deliverable = isDeliverableState(
      session,
      sendWindowMs(batch.batch),
      batch.batch.interactive,
    );
    if (batch.eventName.endsWith(":ci_failed")) {
      const trigger = deps.config.projects[batch.projectId]?.triggers[batch.triggerId];
      const interrupt =
        !!trigger &&
        isSendTrigger(trigger) &&
        trigger.send.interrupt &&
        session.state === "working";
      if (!deliverable && !interrupt) {
        return;
      }
      // Escalation (interrupt=true, working) bypasses the window gate.
      if (!interrupt && Date.now() < batch.notBeforeAt) {
        return;
      }
      await deliverBatch(queueKey, batch, interrupt, session);
      return;
    }

    if (deliverable) {
      if (!isStaleParked(session) && Date.now() < batch.notBeforeAt) return;
      interruptedKeys.delete(queueKey);
      await deliverBatch(queueKey, batch, false, session);
      return;
    }

    // Pending interrupt batch whose previous delivery failed: retry while the
    // session is still working. `clearBatch` only runs on success, so reaching
    // here means the prior deliverBatch threw.
    if (session.state === "working" && interruptedKeys.has(queueKey)) {
      await deliverBatch(queueKey, batch, true, session);
    }
  };

  const handleSendEvent = async (
    projectId: string,
    triggerId: string,
    eventName: string,
    trigger: SendTriggerConfig,
    sendBatch: SendBatch,
  ): Promise<void> => {
    const queueKey = createQueueKey(projectId, triggerId, sendBatch.sessionId);
    const destination = { kind: "session" as const, sessionId: sendBatch.sessionId };
    const route = buildAutoPingRoute(deps.config, projectId, triggerId, trigger, destination);
    if (!route) return;
    const routeFingerprint = autoPingRouteFingerprint(route);
    const routeLeaseId = leaseForRoute(routeFingerprint, route);
    let batch: PendingBatch | undefined;
    let merged = false;
    const activeClaim = Boolean(
      await autoPing.withRouteLock(routeFingerprint, async () => {
        const cached = pendingBatches.get(queueKey);
        const persisted = readPendingSendBatches(deps.config.dataDir).get(queueKey);
        if (cached && !persisted) {
          clearBatch(queueKey, cached, { deletePersisted: false });
        } else if (persisted && (!cached || persisted.workId !== cached.workId)) {
          return;
        }
        merged = pendingBatches.has(queueKey);
        sendBatch.filterMuted(
          (item) => autoPing.matchMute(routeFingerprint, destination, item),
          (itemKey, match) => {
            logTriggerEvent(deps.config.dataDir, "trigger.send.suppressed", {
              level: "info",
              sessionId: sendBatch.sessionId,
              projectId,
              sourceId: trigger.source,
              triggerId,
              message: `Suppressed trigger update item for ${sendBatch.sessionId}: muted`,
              details: {
                reason: "muted",
                mode: match.mode,
                suppressionId: match.suppressionId,
                itemKeys: [itemKey],
              },
            });
          },
        );
        if (sendBatch.isEmpty()) return;
        const prior = pendingBatches.get(queueKey);
        const authoritativeBatch = persisted ? restoreSendBatch(persisted.batch) : null;
        if (merged && (!prior || !authoritativeBatch)) return;
        const candidate = mergeIntoBatch(
          prior && authoritativeBatch
            ? {
                ...prior,
                batch: authoritativeBatch,
                revision: persisted?.revision ?? 0,
                retryAccounting: reconcileRetryAccounting(
                  authoritativeBatch,
                  persisted?.retryAccounting ?? [],
                ),
                admissionCapRetryAt: persisted?.admissionCapRetryAt,
                admissionCapDenials: persisted?.admissionCapDenials,
              }
            : undefined,
          projectId,
          triggerId,
          trigger.source,
          eventName,
          trigger.send.prompt,
          sendBatch,
          { routeFingerprint, destination, routeLeaseId },
        );
        candidate.revision += merged ? 1 : 0;
        const record = {
          queueKey,
          workId: candidate.workId,
          revision: candidate.revision,
          projectId,
          triggerId,
          sourceId: trigger.source,
          routeFingerprint,
          batch: candidate.batch.serialize(),
          retryAccounting: candidate.retryAccounting,
          admissionCapRetryAt:
            candidate.admissionCapRetryAt !== undefined &&
            candidate.admissionCapRetryAt > Date.now()
              ? candidate.admissionCapRetryAt
              : undefined,
          admissionCapDenials: candidate.admissionCapDenials,
          ...(persisted?.claim ? { claim: persisted.claim } : {}),
          ...(persisted?.suppressedHoldAt !== undefined
            ? { suppressedHoldAt: persisted.suppressedHoldAt }
            : {}),
        };
        if (persisted) {
          if (
            !updatePendingSendBatchConditional(
              deps.config.dataDir,
              {
                workId: candidate.workId,
                revision: persisted.revision ?? 0,
                ...(persisted.claim ? { claimId: persisted.claim.claimId } : {}),
              },
              record,
            )
          )
            return;
        } else {
          recordPendingSendBatch(deps.config.dataDir, record);
        }
        batch = candidate;
        pendingBatches.set(queueKey, candidate);
        return Boolean(
          persisted?.claim && autoPing.isRouteLeaseActive(persisted.claim.routeLeaseId),
        );
      }),
    );
    if (!batch) return;
    logTriggerEvent(deps.config.dataDir, "trigger.send.queued", {
      level: "info",
      sessionId: sendBatch.sessionId,
      projectId,
      sourceId: trigger.source,
      triggerId,
      message: `Queued ${eventName} for ${sendBatch.sessionId}`,
      details: {
        eventName,
        interrupt: trigger.send.interrupt,
        merged,
      },
    });
    scheduleFlushLoop();
    if (activeClaim) return;

    const session = await loadSessionOrClear(queueKey, batch);
    if (!session) return;
    // Revision 1 is a new batch; a merge bumps it, and adds no second timer.
    if (batch.revision === 1 && sendBatch.interactive) {
      scheduleInteractiveFlush(queueKey, batch, session);
    }

    // Same shed-pause exemption as flushPending: a memory_shed session is
    // deferred, not dropped.
    if (dropsQueuedSend(session)) {
      clearBatch(queueKey, batch);
      logTriggerEvent(deps.config.dataDir, "trigger.send.dropped", {
        level: "warn",
        sessionId: sendBatch.sessionId,
        projectId,
        sourceId: trigger.source,
        triggerId,
        message: `Dropped queued trigger update for closed session ${sendBatch.sessionId}`,
        details: {
          reason: "closed_session",
          sessionState: session.state,
        },
      });
      logger.warn(
        `[trigger:${projectId}/${triggerId}] dropped queued update for ${session.state} session ${sendBatch.sessionId}`,
      );
      return;
    }

    if (isBlockedAwaitingRecovery(session)) {
      return; // batch already queued above; explicitly deferred
    }

    // Same position as flushPending's hold: after isBlockedAwaitingRecovery,
    // before any attempt accounting. The batch is already persisted above
    // and the flush loop already scheduled, so the hold loses nothing.
    if (memoryHoldEngaged()) {
      return;
    }

    if (!isSendTriggerAllowed(session, triggerId)) {
      dropNotAllowed(queueKey, batch, session, {
        sessionId: sendBatch.sessionId,
        projectId,
        sourceId: trigger.source,
        triggerId,
      });
      return;
    }

    if (dropWrongPrAlertTarget(queueKey, batch, session)) return;
    if (batch.eventName.endsWith(":ci_failed")) {
      await flushPending(queueKey, batch);
      return;
    }

    if (isStaleParked(session)) {
      await deliverBatch(queueKey, batch, false, session);
      return;
    }

    if (session.state !== "working" && session.state !== "needs_input") return;
    if (session.state === "needs_input" || !trigger.send.interrupt) return;

    const interruptedAt = interruptedKeys.get(queueKey);
    if (interruptedAt !== undefined) {
      if (!sessionRestartedSince(session, interruptedAt)) return;
      interruptedKeys.delete(queueKey);
    }

    interruptedKeys.set(queueKey, Date.now());
    await deliverBatch(queueKey, batch, true, session);
  };

  // Reloads batches persisted by earlier `recordPendingSendBatch` calls (see
  // `handleSendEvent`) so an hourly daemon restart no longer silently drops
  // queued trigger notifications. Runs once at startup, before the flush loop
  // takes over normal delivery.
  const reloadPendingBatches = (): void => {
    const persisted = readPendingSendBatches(deps.config.dataDir);
    if (persisted.size === 0) return;

    for (const record of persisted.values()) {
      const project = deps.config.projects[record.projectId];
      const trigger = project?.triggers[record.triggerId];
      const sendTrigger =
        trigger && isSendTrigger(trigger) && trigger.source === record.sourceId ? trigger : null;
      const batch = sendTrigger ? restoreSendBatch(record.batch) : null;

      if (!sendTrigger || !batch) {
        const reason = sendTrigger ? "invalid_payload" : "trigger_missing_or_changed";
        deletePendingSendBatch(deps.config.dataDir, record.queueKey);
        logTriggerEvent(deps.config.dataDir, "trigger.send.restore_skipped", {
          level: "warn",
          sessionId: record.batch.sessionId,
          projectId: record.projectId,
          sourceId: record.sourceId,
          triggerId: record.triggerId,
          message: `Skipped restoring persisted trigger update ${record.queueKey}: ${reason === "trigger_missing_or_changed" ? "trigger missing or changed" : "invalid payload"}`,
          details: {
            queueKey: record.queueKey,
            reason,
          },
        });
        continue;
      }

      const destination = { kind: "session" as const, sessionId: batch.sessionId };
      const route = buildAutoPingRoute(
        deps.config,
        record.projectId,
        record.triggerId,
        sendTrigger,
        destination,
      );
      if (!route) {
        deletePendingSendBatch(deps.config.dataDir, record.queueKey);
        continue;
      }
      const routeFingerprint = autoPingRouteFingerprint(route);
      if (record.routeFingerprint !== undefined && record.routeFingerprint !== routeFingerprint) {
        deletePendingSendBatch(deps.config.dataDir, record.queueKey);
        logTriggerEvent(deps.config.dataDir, "trigger.send.restore_skipped", {
          level: "warn",
          sessionId: batch.sessionId,
          projectId: record.projectId,
          sourceId: record.sourceId,
          triggerId: record.triggerId,
          message: `Skipped restoring persisted trigger update ${record.queueKey}: route changed`,
          details: { reason: "route_changed", queueKey: record.queueKey },
        });
        continue;
      }
      const routeLeaseId = leaseForRoute(routeFingerprint, route);
      // `autoPing` is a retired field that held plaintext handles; rewrite the file without it.
      const { autoPing: _legacyAutoPing, ...current } = record as PersistedPendingBatch & {
        autoPing?: unknown;
      };
      const needsMigration =
        record.workId === undefined || record.revision === undefined || "autoPing" in record;
      const workId = record.workId ?? randomUUID();
      const revision =
        record.workId === undefined || record.revision === undefined
          ? (record.revision ?? 0) + 1
          : record.revision;
      if (needsMigration) {
        recordPendingSendBatch(deps.config.dataDir, {
          ...current,
          workId,
          revision,
          batch: batch.serialize(),
        });
      }

      pendingBatches.set(record.queueKey, {
        projectId: record.projectId,
        triggerId: record.triggerId,
        sourceId: record.sourceId,
        eventName: sendTrigger.event,
        customPrompt: sendTrigger.send.prompt,
        customPromptRecorded: false,
        batch,
        notBeforeAt: Date.now() + sendWindowMs(batch),
        routeFingerprint,
        destination,
        workId,
        revision,
        routeLeaseId,
        retryAccounting: reconcileRetryAccounting(batch, record.retryAccounting ?? []),
        admissionCapRetryAt: record.admissionCapRetryAt,
        admissionCapDenials: record.admissionCapDenials,
      });
      logTriggerEvent(deps.config.dataDir, "trigger.send.restored", {
        level: "info",
        sessionId: batch.sessionId,
        projectId: record.projectId,
        sourceId: record.sourceId,
        triggerId: record.triggerId,
        message: `Restored persisted trigger update ${record.queueKey} from disk`,
        details: {
          queueKey: record.queueKey,
        },
      });
    }

    scheduleFlushLoop();
  };

  const configuredRouteAuthorities: AutoPingRouteDescriptor[] = [];
  for (const [projectId, project] of Object.entries(deps.config.projects)) {
    for (const [triggerId, trigger] of Object.entries(project.triggers)) {
      if (!isSendTrigger(trigger)) continue;
      const route = buildAutoPingRoute(deps.config, projectId, triggerId, trigger, {
        kind: "session",
        sessionId: "*",
      });
      if (!route) continue;
      configuredRouteAuthorities.push(route);
    }
  }
  autoPing.setConfiguredRouteAuthorities(configuredRouteAuthorities);
  reloadPendingBatches();
  for (const work of pendingSpawns.values()) enqueue(spawnQueueKey(work), () => flushSpawn(work));
  scheduleFlushLoop();

  for (const [projectId, project] of Object.entries(deps.config.projects)) {
    for (const [triggerId, trigger] of Object.entries(project.triggers)) {
      const source = project.sources[trigger.source];
      if (!source) continue;
      const parseSendBatch = createSendBatchParser(
        source.type,
        projectId,
        trigger.source,
        "send" in trigger ? trigger.send.prompt : undefined,
      );
      const unsubscribe = deps.bus.subscribe((event) => {
        if (stopped) return;
        if (event.projectId !== projectId) return;
        if (event.sourceId !== trigger.source) return;
        if (event.name !== trigger.event) return;

        if (isSendTrigger(trigger)) {
          // Keep this runtime source-agnostic. Source-specific batching,
          // formatting, and stale pruning live beside the source payload.
          const sendBatch = parseSendBatch(event.data);
          if (!sendBatch) {
            logTriggerEvent(deps.config.dataDir, "trigger.send.ignored", {
              level: "warn",
              projectId,
              sourceId: event.sourceId,
              triggerId,
              message: `Ignored ${event.name} for ${projectId}/${triggerId}: incompatible payload`,
            });
            logger.warn(
              `[trigger:${projectId}/${triggerId}] ignored ${event.name} without compatible send payload`,
            );
            return;
          }
          const task = handleSendEvent(projectId, triggerId, event.name, trigger, sendBatch);
          inFlight.add(task);
          void task.then(
            () => inFlight.delete(task),
            () => inFlight.delete(task),
          );
          return;
        }

        const workId = JSON.stringify([projectId, event.sourceId, triggerId, event.occurrenceId]);
        if (pendingSpawns.has(workId)) return;
        const work: PersistedSpawnWork = {
          workId,
          revision: 0,
          projectId,
          triggerId,
          sourceId: event.sourceId,
          eventName: event.name,
          occurrenceId: event.occurrenceId,
          routeFingerprint: spawnRouteFingerprint(deps.config, projectId, triggerId, trigger),
          eventData: structuredClone(event.data),
          createdAt: new Date().toISOString(),
          nextBlockIndex: 0,
          failures: [],
          admissionDenials: 0,
          notBeforeAt: 0,
          blocks: trigger.spawn.blocks.map((_, index) => ({
            birthKey: `${workId}:${index}`,
            state: "pending",
          })),
        };
        if (!writePendingSpawnWork(deps.config.dataDir, work)) return;
        pendingSpawns.set(workId, work);
        enqueue(spawnQueueKey(work), () => flushSpawn(work));
        scheduleFlushLoop();
      });

      unsubscribers.push(unsubscribe);

      if (!isSendTrigger(trigger) && trigger.spawn.autoClose === true) {
        autoCloseChecks.push(() => {
          const queueKey = `${projectId}:${triggerId}:${trigger.source}:work-item-auto-complete`;
          enqueue(queueKey, async () => {
            await runWorkItemAutoCloseTrigger(
              deps.config.dataDir,
              deps.sessionService,
              projectId,
              triggerId,
              trigger.source,
              logger,
            );
          });
        });
      }
    }
  }

  if (autoCloseChecks.length > 0) {
    for (const check of autoCloseChecks) {
      check();
    }
    autoCloseTimer = setInterval(() => {
      if (stopped) return;
      for (const check of autoCloseChecks) {
        check();
      }
    }, WORK_ITEM_AUTO_COMPLETE_CHECK_INTERVAL_MS);
  }

  return {
    nudgeSession(sessionId: string): void {
      if (stopped) return;
      for (const [queueKey, batch] of pendingBatches) {
        if (batch.batch.sessionId === sessionId)
          enqueue(queueKey, () => flushPending(queueKey, batch));
      }
    },
    async stop(): Promise<void> {
      stopped = true;
      for (const [queueKey, batch] of pendingBatches) {
        logTriggerEvent(deps.config.dataDir, "trigger.send.persisted_on_stop", {
          level: "info",
          sessionId: batch.batch.sessionId,
          projectId: batch.projectId,
          sourceId: batch.sourceId,
          triggerId: batch.triggerId,
          message: `Trigger runtime stopping with a persisted pending update for ${batch.batch.sessionId}`,
          details: {
            queueKey,
          },
        });
      }
      if (flushTimer) {
        clearInterval(flushTimer);
        flushTimer = null;
      }
      for (const timer of interactiveFlushTimers) clearTimeout(timer);
      interactiveFlushTimers.clear();
      if (autoCloseTimer) {
        clearInterval(autoCloseTimer);
        autoCloseTimer = null;
      }
      for (let index = unsubscribers.length - 1; index >= 0; index -= 1) {
        try {
          unsubscribers[index]?.();
        } catch {
          // Best effort shutdown.
        }
      }

      if (inFlight.size > 0) await Promise.allSettled([...inFlight]);
      for (const [queueKey, batch] of pendingBatches) {
        clearBatch(queueKey, batch, { deletePersisted: false });
      }
      for (const leaseId of routeLeases.values()) autoPing.releaseRoute(leaseId);
      routeLeases.clear();
    },
  };
}
