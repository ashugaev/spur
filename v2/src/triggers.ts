import { randomUUID } from "node:crypto";
import { autoPingRouteFingerprint, type AutoPingService } from "./auto-ping.js";
import { writeStderr } from "./io.js";
import {
  admitsLegacyPrAlertRecovery,
  admitsPrAlertRecovery,
  allowsPrAlertBatch,
  allowsPrAlertIdentity,
  isOwnerGatedBatch,
  isPrAlertEvent,
  retainsPrAlertClaim,
} from "./pr-alert-owner.js";
import { isLaneVerdictKey } from "./review-providers/github.js";
import { reviewPrIdentity } from "./review-providers/shared.js";
import { readPrAlertOwnership, resolveWorkspaceState } from "./workspace-store.js";
import { renderSpawnPrompt } from "./prompt-template.js";
import {
  logSpurEvent,
  logSpurEventUncollapsed,
  logUserInputEvent,
  type SpurLogEntry,
} from "./event-log.js";
import {
  createSendBatchParser,
  isGitHubEventData,
  restoreSendBatch,
  type SendBatch,
  type SendBatchItem,
} from "./send-batches.js";
import {
  deletePendingSendBatch,
  readGitHubSourceSnapshot,
  isCurrentGitHubBehindEpisode,
  readSession,
  readPendingSpawnWork,
  writePendingSpawnWork,
  deletePendingSpawnWork,
  deletePendingSendBatchConditional,
  readPendingSendBatch,
  hasPrAlertReceipt,
  readPrAlertOrphanReceipts,
  deleteWorkItemLifecycle,
  readPendingSendBatches,
  readWorkItemLifecycles,
  recordPendingSendBatch,
  updatePendingSendBatchConditional,
  recordWorkItemLifecycle,
  writePrAlertReceipt,
  writePrAlertOrphanReceipt,
} from "./metadata.js";
import {
  isStaleParked,
  GITHUB_PR_ALERT_ORPHANED_EVENT,
  WORK_ITEM_NEW_EVENT_NAMES,
  SCRIPT_ITEM_NEW_EVENT,
  DELIVERY_MAX_ATTEMPTS,
  type AppConfig,
  type AutoPingDestination,
  type AutoPingRouteDescriptor,
  type SendTriggerConfig,
  type SendBatchRetryEntry,
  type SessionView,
  type SessionRecord,
  type TriggerSpawnBlockConfig,
  type SpawnTriggerConfig,
  type WorkItemEventData,
  type PersistedPendingBatch,
  type PersistedSpawnWork,
} from "./types.js";
import type { EventBus } from "./event-bus.js";
import type { SpurEvent } from "./event-sources/types.js";
import { workspaceIdOf } from "./session-desk.js";
import { SessionLifecycleError } from "./session-lifecycle.js";
import {
  getIdleWaitBeforeFlushMs,
  isIdleEnoughToReceive,
  LaunchPromptPendingError,
  SessionAdmissionDeniedError,
  SessionNotRestorableError,
  SessionResourceNotFoundError,
  SessionStartingError,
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
  admitPrAlert(event: SpurEvent, isCurrent: () => boolean, sendOnly?: boolean): Promise<boolean>;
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
  prAlert?: PersistedPendingBatch["prAlert"];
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
  | "owner_load_failed";

interface WorkItemSuppressed {
  reason: WorkItemSuppressReason;
  ownerSessionId?: string;
  error?: string;
}

async function shouldClaimWorkItemSpawn(
  dataDir: string,
  service: SessionService,
  projectId: string,
  triggerId: string,
  sourceId: string,
  workItemData: WorkItemEventData,
  autoClose: boolean,
  spawnWorkId?: string,
): Promise<WorkItemSuppressed | null> {
  const existing = readWorkItemLifecycles(dataDir, projectId, sourceId).get(
    workItemData.externalId,
  );
  if (existing?.state === "pending") {
    if (spawnWorkId !== undefined && existing.spawnWorkId === spawnWorkId) return null;
    return { reason: "work_item_pending" };
  }
  if (existing?.state === "completed") {
    return { reason: "work_item_completed", ownerSessionId: existing.sessionId };
  }
  if (existing?.state === "running") {
    try {
      const session = await service.get(existing.sessionId);
      if (session.status === "completed") {
        recordWorkItemLifecycle(dataDir, projectId, sourceId, {
          ...existing,
          state: "completed",
          completedAt: new Date().toISOString(),
        });
        return { reason: "owner_completed", ownerSessionId: existing.sessionId };
      }
      if (
        session.status === "running" &&
        (ACTIVE_WORK_ITEM_STATES.has(session.state) || isLiveServerErrorWedge(session))
      ) {
        return { reason: "owner_active", ownerSessionId: existing.sessionId };
      }
      if (!sessionAllowsWorkItemReplacement(session)) {
        return { reason: "owner_not_replaceable", ownerSessionId: existing.sessionId };
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!isSessionNotFoundError(message)) {
        return {
          reason: "owner_load_failed",
          ownerSessionId: existing.sessionId,
          error: message,
        };
      }
    }
  }

  recordWorkItemLifecycle(dataDir, projectId, sourceId, {
    ...createWorkItemLifecycleBase(workItemData, autoClose),
    state: "pending",
    ...(spawnWorkId !== undefined ? { spawnWorkId } : {}),
  });
  return null;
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
      const suppressed = await shouldClaimWorkItemSpawn(
        dataDir,
        service,
        projectId,
        triggerId,
        sourceId,
        workItemData,
        autoClose === true,
        work.workId,
      );
      if (suppressed) {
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
          recordWorkItemLifecycle(dataDir, projectId, sourceId, {
            ...createWorkItemLifecycleBase(workItemData, autoClose === true),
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
        if (workItemData && work.lastSessionId === undefined) {
          recordWorkItemLifecycle(dataDir, projectId, sourceId, {
            ...createWorkItemLifecycleBase(workItemData, autoClose === true),
            state: "failed",
            error: message,
          });
        }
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
    for (let index = work.nextBlockIndex; index < work.blocks.length; index += 1)
      work.blocks[index] = {
        birthKey: `${work.workId}:${index}`,
        state: "failed",
        error: message,
      };
    work.nextBlockIndex = work.blocks.length;
    work.failures.push(message);
    if (!queue.save()) return;
    const claim = workItemData
      ? readWorkItemLifecycles(dataDir, projectId, sourceId).get(workItemData.externalId)
      : undefined;
    if (
      workItemData &&
      work.lastSessionId === undefined &&
      (claim === undefined || (claim.state === "pending" && claim.spawnWorkId === work.workId))
    ) {
      recordWorkItemLifecycle(dataDir, projectId, sourceId, {
        ...createWorkItemLifecycleBase(workItemData, autoClose === true),
        state: "failed",
        error: message,
      });
    }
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

function inactivePrAlertOwner(session: SessionRecord): boolean {
  return (
    session.status === "errored" ||
    (session.status === "stopped" &&
      session.stopReason !== "manual_pause" &&
      session.stopReason !== "memory_shed" &&
      session.stopReason !== "token_budget")
  );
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
  const unsubscribers: Array<() => void> = [];
  const inFlight = new Set<Promise<unknown>>();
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

  const allowsBatchTarget = (
    batch: PendingBatch,
    session: SessionRecord,
    payload = batch.batch.serialize(),
  ): boolean => {
    const owner = batch.prAlert;
    if (!owner?.workspaceId) return allowsPrAlertBatch(deps.config.dataDir, session, payload);
    if (payload.kind !== "review" || workspaceIdOf(session) !== owner.workspaceId) return false;
    return owner.legacyOwner
      ? admitsLegacyPrAlertRecovery(deps.config.dataDir, session, payload)
      : admitsPrAlertRecovery(deps.config.dataDir, session, payload, owner.ownerRollbackId ?? null);
  };

  const isCurrentPrAlert = (
    batch: PendingBatch,
    payload = batch.batch.serialize(),
    allowMissingSnapshot = false,
  ): boolean => {
    if (!batch.prAlert) return true;
    if (payload.kind !== "review") return false;
    const prIdentity = reviewPrIdentity(payload);
    if (
      payload.signals.some(
        (signal) =>
          signal.kind === "out_of_date" &&
          !isCurrentGitHubBehindEpisode(
            deps.config.dataDir,
            payload.sessionId,
            prIdentity,
            signal.revision,
          ),
      )
    )
      return false;
    const snapshot = readGitHubSourceSnapshot(
      deps.config.dataDir,
      batch.projectId,
      batch.sourceId,
      payload.sessionId,
    );
    if (!snapshot) return allowMissingSnapshot;
    return (
      snapshot.prIdentity === prIdentity &&
      payload.signals.every((signal) => {
        const current = snapshot.signals.get(signal.key);
        if (!current) return false;
        const replay =
          signal.kind === "merge_conflict" &&
          signal.revision?.startsWith(`${current.revision ?? ""}:restore:`) === true;
        return (
          (replay || current.revision === signal.revision) &&
          current.text === signal.text &&
          current.changeKey === signal.changeKey
        );
      })
    );
  };

  const dropWrongPrAlertTarget = (
    queueKey: string,
    batch: PendingBatch,
    session: SessionView,
  ): boolean => {
    if (
      !isPrAlertEvent(batch.eventName) ||
      (allowsBatchTarget(batch, session) && isCurrentPrAlert(batch))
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

  const orphanPrAlert = (batch: PendingBatch, reason: string): void => {
    const alert = batch.prAlert;
    const payload = batch.batch.serialize();
    if (!alert?.workspaceId || payload.kind !== "review") return;
    const { sessionId, prUrl, prNumber, repo } = payload;
    const owner = readSession(deps.config.dataDir, sessionId);
    if (
      owner
        ? !allowsBatchTarget(batch, owner, payload) || !isSendTriggerAllowed(owner, batch.triggerId)
        : alert.legacyOwner ||
          !retainsPrAlertClaim(
            deps.config.dataDir,
            alert.workspaceId,
            sessionId,
            payload,
            alert.ownerRollbackId,
          )
    )
      return;
    // Source cleanup removes the snapshot for a deleted owner. The retained
    // native workspace claim still fences its durable alert in that case.
    if (!isCurrentPrAlert(batch, payload, !owner)) return;
    if (readPrAlertOrphanReceipts(deps.config.dataDir, sessionId).has(alert.occurrenceId)) return;
    const alertKind = batch.eventName.slice("github:".length);
    const eventData = { sessionId, prUrl, prNumber, repo, alertKind, reason };
    const fallback = Object.entries(deps.config.projects[batch.projectId]?.triggers ?? {}).find(
      ([, trigger]) => !isSendTrigger(trigger) && trigger.event === GITHUB_PR_ALERT_ORPHANED_EVENT,
    );
    logSpurEventUncollapsed(deps.config.dataDir, {
      event: GITHUB_PR_ALERT_ORPHANED_EVENT,
      level: "warn",
      sessionId,
      projectId: batch.projectId,
      sourceId: batch.sourceId,
      triggerId: batch.triggerId,
      message: `PR alert owner ${sessionId} could not be restored`,
      details: { ...eventData, incidentId: alert.occurrenceId },
    });
    if (fallback && !isSendTrigger(fallback[1])) {
      const [triggerId, trigger] = fallback;
      const admitted = queueSpawn(triggerId, trigger, {
        name: GITHUB_PR_ALERT_ORPHANED_EVENT,
        projectId: batch.projectId,
        sourceId: trigger.source,
        occurrenceId: alert.occurrenceId,
        data: eventData,
      });
      if (!admitted) throw new Error("Could not persist PR alert fallback");
    }
    writePrAlertOrphanReceipt(deps.config.dataDir, sessionId, alert.occurrenceId);
  };

  const discardUnknownPrAlert = (queueKey: string, batch: PendingBatch): void => {
    if (!clearBatch(queueKey, batch)) return;
    logSpurEventUncollapsed(deps.config.dataDir, {
      event: "trigger.send.unknown",
      level: "warn",
      sessionId: batch.batch.sessionId,
      projectId: batch.projectId,
      sourceId: batch.sourceId,
      triggerId: batch.triggerId,
      message: "PR alert input started without confirmed delivery",
      details: { incidentId: batch.prAlert?.occurrenceId },
    });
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

  // Lane verdicts reach only their PR owner: strip them for anyone else, keep the rest.
  // Returns whether any were stripped.
  const stripForeignLaneVerdicts = (
    batch: PendingBatch,
    target: SendBatch,
    session: Parameters<typeof allowsPrAlertBatch>[1],
    exhausted: ReadonlySet<string> = new Set(),
  ): boolean => {
    const serialized = target.serialize();
    if (!isOwnerGatedBatch(batch.eventName, serialized) || isPrAlertEvent(batch.eventName))
      return false;
    // Owner gone: every verdict goes. Owner back: only verdicts past their own cap.
    const owned = allowsPrAlertBatch(deps.config.dataDir, session, serialized);
    const drops = (item: SendBatchItem): boolean =>
      isLaneVerdictKey(item.key) && (!owned || exhausted.has(item.itemKey));
    if (!target.retryItems().some(drops)) return false;
    target.filterItems((item) => !drops(item));
    logTriggerEvent(deps.config.dataDir, "trigger.send.dropped", {
      level: "warn",
      sessionId: session.id,
      projectId: batch.projectId,
      sourceId: batch.sourceId,
      triggerId: batch.triggerId,
      message: owned
        ? "Dropped lane verdict after its PR owner changed during every delivery attempt"
        : "Dropped lane verdict after its PR owner or PR binding changed",
      details: { reason: owned ? "lane_verdict_retry_exhausted" : "lane_verdict_owner_changed" },
    });
    return true;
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
      if (persisted.prAlert?.inputStarted) {
        batch.revision = persisted.revision ?? 0;
        discardUnknownPrAlert(queueKey, batch);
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
      batch.batch.prune(
        deps.config.dataDir,
        resolveWorkspaceState(deps.config.dataDir, session).pr,
      );
      const snapshotPruned = batch.batch.isEmpty();
      let livePruned = false;
      batch.revision = persisted.revision ?? 0;
      batch.retryAccounting = reconcileRetryAccounting(
        batch.batch,
        persisted.retryAccounting ?? [],
      );
      filterMutedItems(batch, batch.batch);
      stripForeignLaneVerdicts(batch, batch.batch, session);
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
        if (allTerminal()) {
          if (!batch.batch.isEmpty() && inactivePrAlertOwner(session)) {
            orphanPrAlert(batch, "restore_attempts_exhausted");
          }
          dropTerminal();
        }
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
        // Durable PR alerts already have an occurrence receipt and the queue's
        // persisted attempt budget. Older bus events use the legacy conflict cap.
        if (!item.mergeConflict || batch.prAlert) return true;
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
      // Pre-input owner denial: only `charged` keeps its attempt; the rest were never
      // sent and retry with it after the first backoff step.
      const refundAttemptsExcept = (charged: ReadonlySet<string>): void => {
        const original = new Map(beforeAttempt.map((entry) => [entry.itemKey, entry]));
        batch.retryAccounting = batch.retryAccounting.map((entry) =>
          !charged.has(entry.itemKey) &&
          submitted.get(entry.itemKey)?.fingerprint === entry.fingerprint
            ? {
                ...entry,
                deliveryAttempts:
                  original.get(entry.itemKey)?.deliveryAttempts ?? entry.deliveryAttempts,
                nextAttemptAt: now + DELIVERY_RETRY_BASE_MS,
              }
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
      let restoring = false;
      const ownerGated = isOwnerGatedBatch(batch.eventName, submission.serialize());
      const laneVerdictBatch = ownerGated && !isPrAlertEvent(batch.eventName);
      const recipient = () => readSession(deps.config.dataDir, submission.sessionId) ?? session;
      // A label wake is bound to the PR it was queued on: recheck the session's binding at submission.
      const labelWake = submission.holdsLabelWake?.() === true;
      const guarded = ownerGated || labelWake;
      const allowDelivery = () => {
        const current = recipient();
        const allowed =
          isSendTriggerAllowed(current, batch.triggerId) &&
          (!ownerGated || allowsBatchTarget(batch, current, submission.serialize())) &&
          isCurrentPrAlert(batch, submission.serialize()) &&
          (!labelWake ||
            submission.matchesPrBinding?.(
              resolveWorkspaceState(deps.config.dataDir, current).pr,
            ) === true);
        if (!allowed) denied = true;
        return allowed;
      };
      const observeDelivery = (stage: "input-started" | "accepted"): void => {
        if (stage === "accepted") accepted = true;
        if (stage !== "input-started" || !claimed.prAlert || claimed.prAlert.inputStarted) return;
        const marked = { ...claimed, prAlert: { ...claimed.prAlert, inputStarted: true as const } };
        if (
          !updatePendingSendBatchConditional(
            deps.config.dataDir,
            { workId: batch.workId, revision: claimedRevision, claimId },
            marked,
          )
        ) {
          throw new Error("PR alert delivery claim changed before native input");
        }
        claimed = marked;
      };
      const delivery = async (): Promise<void> => {
        if (batch.prAlert?.workspaceId) {
          const current = readSession(deps.config.dataDir, submission.sessionId);
          if (!current)
            throw new SessionResourceNotFoundError(`Session not found: ${submission.sessionId}`);
          if (!allowDelivery()) return;
          if (inactivePrAlertOwner(session) && !inactivePrAlertOwner(current)) {
            restoring = true;
            throw new SessionStartingError("PR alert owner changed while delivery was queued");
          }
          if (inactivePrAlertOwner(current)) {
            restoring = true;
            if (
              session.runtimeAlive ||
              current.submitUnconfirmedAt ||
              current.queuedMessages?.coldInput
            ) {
              throw new SessionStartingError(
                "PR alert owner is waiting for recovery or pending input",
              );
            }
            const restored = await deps.sessionService.restore(
              current.id,
              {},
              {
                allowPrAlertRestore: (latest) =>
                  !stopped &&
                  !memoryHoldEngaged() &&
                  (latest.status === "running" || inactivePrAlertOwner(latest)) &&
                  isSendTriggerAllowed(latest, batch.triggerId) &&
                  !latest.submitUnconfirmedAt &&
                  !latest.queuedMessages?.coldInput &&
                  isCurrentPrAlert(batch, submission.serialize()) &&
                  allowsBatchTarget(batch, latest, submission.serialize()),
              },
            );
            if (!allowDelivery()) return;
            if (restored.status !== "running")
              throw new SessionStartingError("PR alert owner changed before restore");
            restoring = false;
          }
        }
        await deps.sessionService.deliver(submission.sessionId, submission.format(), {
          interrupt,
          sensitive: true,
          ...(batch.prAlert ? { noReplay: true as const } : {}),
          ...(batch.batch.interactive ? { human: true as const } : {}),
          ...(batch.batch.interactive && dismissesNativePrompt(session)
            ? { dismissNativePrompt: true as const }
            : {}),
          ...(guarded ? { allowDelivery, observeDelivery } : {}),
        });
        if (batch.prAlert && !accepted && !denied)
          throw new Error("PR alert native input was not accepted");
      };
      // Existing immediate sends enter delivery under the route lock. PR alert
      // restore can take a full launch window, so only its persisted claim holds it.
      const immediate = batch.prAlert ? undefined : delivery();
      return {
        run: async (): Promise<DeliveryOutcome> => {
          try {
            try {
              await (immediate ?? delivery());
            } catch (error) {
              if (!guarded || !denied || claimed.prAlert?.inputStarted) throw error;
            }
            if (guarded && !accepted && (!allowDelivery() || denied)) {
              if (claimed.prAlert?.inputStarted) {
                discardUnknownPrAlert(queueKey, batch);
                return { status: "suppressed" };
              }
              return await autoPing.withRouteLock(batch.routeFingerprint, async () => {
                const latest = readPendingSendBatch(deps.config.dataDir, batch.workId);
                if (latest?.claim?.claimId !== claimId) return { status: "suppressed" };
                if (conflictClaims.length > 0) autoPing.refundMergeConflict(batch.routeFingerprint);
                const moved = latest.revision !== claimedRevision;
                if (moved) {
                  // Items merged under this claim: continue on the merged batch.
                  const latestBatch = restoreSendBatch(latest.batch);
                  if (!latestBatch) return { status: "suppressed" };
                  batch.batch = latestBatch;
                  batch.retryAccounting = reconcileRetryAccounting(
                    latestBatch,
                    latest.retryAccounting ?? [],
                  );
                  claimed = { ...latest, claim: latest.claim };
                  claimedRevision = latest.revision ?? 0;
                }
                if (!laneVerdictBatch) {
                  if (moved) {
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
                }
                const current = recipient();
                // Each verdict spends its own persisted budget; the rest is refunded.
                const verdicts = new Set(
                  batch.batch
                    .retryItems()
                    .filter((item) => isLaneVerdictKey(item.key))
                    .map((item) => item.itemKey),
                );
                const exhaustedVerdicts = new Set(
                  batch.retryAccounting
                    .filter((entry) => verdicts.has(entry.itemKey) && exhausted(entry))
                    .map((entry) => entry.itemKey),
                );
                const stripped = stripForeignLaneVerdicts(
                  batch,
                  batch.batch,
                  current,
                  exhaustedVerdicts,
                );
                // One path, merged or not: verdicts stay charged, the rest was never sent.
                if (
                  !batch.batch.isEmpty() &&
                  (stripped || isSendTriggerAllowed(current, batch.triggerId))
                ) {
                  refundAttemptsExcept(verdicts);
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
              if (claimed.prAlert?.inputStarted && !accepted) {
                batch.revision = claimedRevision;
                discardUnknownPrAlert(queueKey, batch);
                return { status: "suppressed" };
              }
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
              if (claimed.prAlert?.inputStarted) {
                batch.revision = claimedRevision;
                discardUnknownPrAlert(queueKey, batch);
                return { status: "suppressed" };
              }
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
              if (
                restoring &&
                (memoryHoldEngaged() ||
                  error instanceof SessionLifecycleError ||
                  error instanceof SessionStartingError)
              ) {
                if (conflictClaims.length > 0) autoPing.refundMergeConflict(batch.routeFingerprint);
                refundSubmitted();
                batch.admissionCapRetryAt = Date.now() + DELIVERY_RETRY_BASE_MS;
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
              if (current && isClosedState(current.state) && !batch.prAlert) {
                for (const entry of batch.retryAccounting) {
                  if (submitted.get(entry.itemKey)?.fingerprint === entry.fingerprint)
                    entry.nextAttemptAt = 0;
                }
              }
              if (restoring && error instanceof SessionNotRestorableError) {
                orphanPrAlert(batch, "owner_unrestorable");
                dropTerminal({ revision: claimedRevision, claimId });
              } else if (allTerminal()) {
                if (restoring) orphanPrAlert(batch, "restore_attempts_exhausted");
                dropTerminal({ revision: claimedRevision, claimId });
              } else persistResult();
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
  const queueSpawn = (
    triggerId: string,
    trigger: SpawnTriggerConfig,
    event: SpurEvent,
  ): boolean => {
    const { projectId, sourceId, occurrenceId } = event;
    const workId = JSON.stringify([projectId, sourceId, triggerId, occurrenceId]);
    if (pendingSpawns.has(workId)) return true;
    const work: PersistedSpawnWork = {
      workId,
      revision: 0,
      projectId,
      triggerId,
      sourceId,
      eventName: event.name,
      occurrenceId,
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
    if (!writePendingSpawnWork(deps.config.dataDir, work)) return false;
    pendingSpawns.set(workId, work);
    enqueue(spawnQueueKey(work), () => flushSpawn(work));
    scheduleFlushLoop();
    return true;
  };

  const flushSpawn = async (work: PersistedSpawnWork): Promise<void> => {
    const current = (): boolean =>
      !stopped &&
      pendingSpawns.get(work.workId) === work &&
      readPendingSpawnWork(deps.config.dataDir).get(work.workId)?.revision === work.revision;
    if (!current() || work.notBeforeAt > Date.now() || memoryHoldEngaged()) return;
    if (work.eventName === GITHUB_PR_ALERT_ORPHANED_EVENT) {
      const data = work.eventData;
      if (
        data &&
        typeof data === "object" &&
        "sessionId" in data &&
        typeof data.sessionId === "string"
      ) {
        if (
          !readPrAlertOrphanReceipts(deps.config.dataDir, data.sessionId).has(work.occurrenceId)
        ) {
          writePrAlertOrphanReceipt(deps.config.dataDir, data.sessionId, work.occurrenceId);
        }
      }
    }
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
        if (claim && ownsClaim)
          recordWorkItemLifecycle(
            deps.config.dataDir,
            work.projectId,
            work.sourceId,
            work.lastSessionId !== undefined
              ? { ...claim, state: "running", sessionId: work.lastSessionId }
              : {
                  ...claim,
                  state: "failed",
                  error: work.failures.at(-1) ?? "Spawn intention completed without a session",
                },
          );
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
      const message = error instanceof Error ? error.message : String(error);
      if (batch.prAlert?.workspaceId && isSessionNotFoundError(message)) {
        if (pendingBatches.get(queueKey)?.revision !== expectedRevision) return null;
        filterMutedItems(batch, batch.batch);
        if (!batch.batch.isEmpty()) orphanPrAlert(batch, "owner_session_missing");
      }
      const cleared = clearBatch(queueKey, batch, { expectedRevision });
      if (!cleared) return null;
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
    if (batch.prAlert) {
      if (stopped || memoryHoldEngaged()) return;
      const persisted = readPendingSendBatch(deps.config.dataDir, batch.workId);
      if (
        !persisted ||
        (persisted.claim && autoPing.isRouteLeaseActive(persisted.claim.routeLeaseId))
      )
        return;
      if (persisted.prAlert?.inputStarted) {
        batch.revision = persisted.revision ?? 0;
        discardUnknownPrAlert(queueKey, batch);
        return;
      }
    }

    const session = await loadSessionOrClear(queueKey, batch);
    if (!session) return;
    const restoring = Boolean(batch.prAlert?.workspaceId) && inactivePrAlertOwner(session);
    if (
      batch.prAlert &&
      (session.status === "paused" ||
        session.status === "budget_limited" ||
        (session.status === "stopped" && !restoring && batch.prAlert.workspaceId))
    )
      return;

    // The memory shed pauses a session by writing status "stopped" with
    // stopReason "memory_shed"; dropsQueuedSend exempts exactly that marker so
    // the shed's own pause does not destroy the batch.
    if (!restoring && dropsQueuedSend(session)) {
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
    if (restoring) {
      await deliverBatch(queueKey, batch, false, session);
      return;
    }
    const deliverable = isDeliverableState(
      session,
      sendWindowMs(batch.batch),
      batch.batch.interactive,
    );
    if (batch.prAlert || batch.eventName.endsWith(":ci_failed")) {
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
    alertIngress?: {
      metadata: NonNullable<PersistedPendingBatch["prAlert"]>;
      isCurrent: () => boolean;
    },
  ): Promise<boolean> => {
    const routeKey = createQueueKey(projectId, triggerId, sendBatch.sessionId);
    const queueKey = alertIngress
      ? JSON.stringify([routeKey, alertIngress.metadata.occurrenceId])
      : routeKey;
    const receiptKey = JSON.stringify(["send", routeKey]);
    const destination = { kind: "session" as const, sessionId: sendBatch.sessionId };
    const route = buildAutoPingRoute(deps.config, projectId, triggerId, trigger, destination);
    if (!route) return true;
    const routeFingerprint = autoPingRouteFingerprint(route);
    const routeLeaseId = leaseForRoute(routeFingerprint, route);
    let batch: PendingBatch | undefined;
    let merged = false;
    let admitted = false;
    const activeClaim = Boolean(
      await autoPing.withRouteLock(routeFingerprint, async () => {
        if (alertIngress && (stopped || !alertIngress.isCurrent())) return;
        if (
          alertIngress &&
          hasPrAlertReceipt(deps.config.dataDir, receiptKey, alertIngress.metadata.occurrenceId)
        ) {
          admitted = true;
          return;
        }
        const markAdmitted = (): void => {
          if (alertIngress) {
            writePrAlertReceipt(
              deps.config.dataDir,
              receiptKey,
              alertIngress.metadata.occurrenceId,
            );
          }
          admitted = true;
        };
        const cached = pendingBatches.get(queueKey);
        const persisted = readPendingSendBatches(deps.config.dataDir).get(queueKey);
        if (alertIngress && persisted) {
          markAdmitted();
          return;
        }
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
        if (sendBatch.isEmpty()) {
          markAdmitted();
          return;
        }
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
        if (alertIngress) candidate.prAlert = alertIngress.metadata;
        const record = {
          queueKey,
          workId: candidate.workId,
          revision: candidate.revision,
          projectId,
          triggerId,
          sourceId: trigger.source,
          routeFingerprint,
          ...(candidate.prAlert ? { prAlert: candidate.prAlert } : {}),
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
        scheduleFlushLoop();
        markAdmitted();
        return Boolean(
          persisted?.claim && autoPing.isRouteLeaseActive(persisted.claim.routeLeaseId),
        );
      }),
    );
    if (!batch) return admitted;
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
    if (activeClaim || alertIngress) return admitted;

    const session = await loadSessionOrClear(queueKey, batch);
    if (!session) return admitted;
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
      return admitted;
    }

    if (isBlockedAwaitingRecovery(session)) {
      return admitted; // batch already queued above; explicitly deferred
    }

    // Same position as flushPending's hold: after isBlockedAwaitingRecovery,
    // before any attempt accounting. The batch is already persisted above
    // and the flush loop already scheduled, so the hold loses nothing.
    if (memoryHoldEngaged()) {
      return admitted;
    }

    if (!isSendTriggerAllowed(session, triggerId)) {
      dropNotAllowed(queueKey, batch, session, {
        sessionId: sendBatch.sessionId,
        projectId,
        sourceId: trigger.source,
        triggerId,
      });
      return admitted;
    }

    if (dropWrongPrAlertTarget(queueKey, batch, session)) return admitted;
    if (batch.eventName.endsWith(":ci_failed")) {
      await flushPending(queueKey, batch);
      return admitted;
    }

    if (isStaleParked(session)) {
      await deliverBatch(queueKey, batch, false, session);
      return admitted;
    }

    if (session.state !== "working" && session.state !== "needs_input") return admitted;
    if (session.state === "needs_input" || !trigger.send.interrupt) return admitted;

    const interruptedAt = interruptedKeys.get(queueKey);
    if (interruptedAt !== undefined) {
      if (!sessionRestartedSince(session, interruptedAt)) return admitted;
      interruptedKeys.delete(queueKey);
    }

    interruptedKeys.set(queueKey, Date.now());
    await deliverBatch(queueKey, batch, true, session);
    return admitted;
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
        trigger &&
        isSendTrigger(trigger) &&
        trigger.source === record.sourceId &&
        (!record.prAlert || isPrAlertEvent(trigger.event))
          ? trigger
          : null;
      const stored = sendTrigger ? restoreSendBatch(record.batch) : null;
      // The current trigger's label filter applies to queued items too: a config narrowed
      // since they were queued must not deliver an excluded label.
      const batch =
        sendTrigger && stored ? restoreSendBatch(record.batch, sendTrigger.labels) : null;
      if (sendTrigger && stored && !batch) {
        deletePendingSendBatch(deps.config.dataDir, record.queueKey);
        continue;
      }
      const narrowed =
        batch !== null &&
        stored !== null &&
        batch.retryItems().length !== stored.retryItems().length;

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
        record.workId === undefined ||
        record.revision === undefined ||
        "autoPing" in record ||
        narrowed;
      const workId = record.workId ?? randomUUID();
      const revision =
        record.workId === undefined || record.revision === undefined || narrowed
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
        ...(record.prAlert ? { prAlert: record.prAlert } : {}),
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
  const admissionRoutes: Array<{
    projectId: string;
    triggerId: string;
    trigger: SpawnTriggerConfig | SendTriggerConfig;
    parseSendBatch: ReturnType<typeof createSendBatchParser>;
  }> = [];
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
        "send" in trigger ? trigger.labels : undefined,
      );
      if (source.type === "github" && isPrAlertEvent(trigger.event)) {
        admissionRoutes.push({ projectId, triggerId, trigger, parseSendBatch });
      }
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
            // Compatible payload, no listed label: filtered out, not malformed.
            if (trigger.labels !== undefined && isGitHubEventData(event.data)) return;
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

        queueSpawn(triggerId, trigger, event);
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
    async admitPrAlert(event, isCurrent, sendOnly = false) {
      if (!isPrAlertEvent(event.name) || !isGitHubEventData(event.data)) return false;
      const session = readSession(deps.config.dataDir, event.data.sessionId);
      if (
        !session ||
        session.project !== event.projectId ||
        !allowsPrAlertIdentity(deps.config.dataDir, session, event.data)
      )
        return true;
      const claimed = admitsPrAlertRecovery(deps.config.dataDir, session, event.data);
      const legacy =
        !claimed && admitsLegacyPrAlertRecovery(deps.config.dataDir, session, event.data);
      const ownership =
        claimed && readPrAlertOwnership(deps.config.dataDir, workspaceIdOf(session));
      const metadata = {
        occurrenceId: event.occurrenceId,
        ...(claimed || legacy ? { workspaceId: workspaceIdOf(session) } : {}),
        ...(legacy ? { legacyOwner: true as const } : {}),
        ...(ownership && ownership.state === "owned" && ownership.ownerRollbackId
          ? { ownerRollbackId: ownership.ownerRollbackId }
          : {}),
      };
      for (const { projectId, triggerId, trigger, parseSendBatch } of admissionRoutes) {
        if (
          projectId !== event.projectId ||
          trigger.source !== event.sourceId ||
          trigger.event !== event.name
        )
          continue;
        if (stopped || !isCurrent()) return false;
        if (isSendTrigger(trigger)) {
          const batch = parseSendBatch(event.data);
          if (
            batch &&
            !(await handleSendEvent(projectId, triggerId, event.name, trigger, batch, {
              metadata,
              isCurrent,
            }))
          )
            return false;
        } else if (!sendOnly) {
          const key = JSON.stringify(["spawn", projectId, triggerId, session.id]);
          if (!hasPrAlertReceipt(deps.config.dataDir, key, event.occurrenceId)) {
            if (!queueSpawn(triggerId, trigger, event)) return false;
            writePrAlertReceipt(deps.config.dataDir, key, event.occurrenceId);
          }
        }
      }
      return !stopped && isCurrent();
    },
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
