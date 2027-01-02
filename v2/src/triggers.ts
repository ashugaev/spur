import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { AuthorizationCooldownError } from "./auth-accounts.js";
import { autoPingRouteFingerprint, type AutoPingService } from "./auto-ping.js";
import {
  GITHUB_CI_PASSED_EVENT,
  githubCiPassedSignal,
  githubCiQueueKey,
  githubCiWakeFromBatch,
} from "./github-ci-wakes.js";
import { writeStderr } from "./io.js";
import {
  allowsCiWakeHead,
  allowsPrAlertBatch,
  isOwnerGatedBatch,
  isPrAlertEvent,
  selectCiWakeOwner,
} from "./pr-alert-owner.js";
import { isLaneVerdictKey, readGitHubCiObservation } from "./review-providers/github.js";
import { resolveWorkspaceState } from "./workspace-store.js";
import { isSensitiveSubmitRejected, isSensitiveSubmitUnknown } from "./runtime-tmux.js";
import { renderSpawnPrompt } from "./prompt-template.js";
import { logSpurEvent, logUserInputEvent, type SpurLogEntry } from "./event-log.js";
import {
  createSendBatchParser,
  isGitHubEventData,
  isRetryEntryExhausted,
  restoreSendBatch,
  type SendBatch,
  type SendBatchItem,
} from "./send-batches.js";
import {
  deletePendingSendBatch,
  listGitHubCiSources,
  listSessions,
  readGitHubCiHeads,
  readSession,
  readPendingSpawnWork,
  writePendingSpawnWork,
  deletePendingSpawnWork,
  deletePendingSendBatchConditional,
  deleteWorkItemLifecycle,
  readPendingSendBatches,
  readWorkItemLifecycles,
  recordPendingSendBatch,
  retireGitHubCiRoute,
  updatePendingSendBatchConditional,
  recordWorkItemLifecycle,
  type StoredPendingSendBatch,
} from "./metadata.js";
import {
  isStaleParked,
  isTerminalSessionStatus,
  WORK_ITEM_NEW_EVENT_NAMES,
  SCRIPT_ITEM_NEW_EVENT,
  DELIVERY_MAX_ATTEMPTS,
  type AppConfig,
  type AutoPingDestination,
  type AutoPingRouteDescriptor,
  type PersistedSendBatch,
  type SendTriggerConfig,
  type SendBatchRetryEntry,
  type SessionView,
  type TriggerSpawnBlockConfig,
  type SpawnTriggerConfig,
  type WorkItemEventData,
  type WorkItemLifecycleRecord,
  type PersistedSpawnWork,
} from "./types.js";
import type { EventBus } from "./event-bus.js";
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
  stop(options?: { drainAdmissions?: true }): Promise<void>;
  nudgeSession(sessionId: string): void;
}

interface StagedSend {
  projectId: string;
  triggerId: string;
  routeFingerprint: string;
  batch: PersistedSendBatch;
}

export type TriggerSendAdmissions = Map<string, StagedSend[]>;

interface DefiniteSendRejection {
  queueKey: string;
  routeFingerprint: string;
  workId: string;
  claimId: string;
  failedAt: number;
  interrupt: boolean;
}

// The route policy and its leases outlive a controller's config reload.
const rejectedSendsByPolicy = new WeakMap<AutoPingService, Map<string, DefiniteSendRejection>>();

function rejectionKey(workId: string, claimId: string): string {
  return JSON.stringify([workId, claimId]);
}

interface StartConfiguredTriggersDeps {
  config: AppConfig;
  bus: EventBus;
  sessionService: SessionService;
  autoPing: AutoPingService;
  sendAdmissions?: TriggerSendAdmissions;
  activation?: Promise<boolean>;
  logger?: TriggerLogger;
  // Read-only predicate for the host-wide memory-guard hold (see
  // session-service.ts's updateMemoryHold). Optional with a default of
  // "never held", the same shape as `logger` above: reached through its own
  // dep field, never `deps.sessionService.memoryHoldEngaged()`, because
  // dozens of fixtures build `sessionService` as `as never` and would pass
  // typecheck while throwing "is not a function" at runtime.
  memoryHoldEngaged?: () => boolean;
  isTriggerSendAllowed?: (sessionId: string, triggerId: string) => boolean;
  isRebootRestorePending?: (sessionId: string) => boolean;
  // Owner notice for a dropped send trigger; same optional-dep shape as
  // `memoryHoldEngaged`, default no-op.
  noticeBlockedTrigger?: (sessionId: string, triggerId: string) => void;
  noticePrOwnerBlockedTrigger?: (
    sessionId: string,
    triggerId: string,
    batch: PersistedSendBatch,
  ) => void;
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
const TRIGGER_POLL_MS = 5_000;
const CI_WAKE_CHECK_RETRY_MS = 30_000;
const CI_WAKE_PROOF_MS = 20_000;
const CI_WAKE_CHECK_LIMIT = 2;
const WORK_ITEM_SPAWN_MAX_ATTEMPTS = 8;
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
  | "work_item_retry_exhausted"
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
  sourceId: string,
  workItemData: WorkItemEventData,
  autoClose: boolean,
  spawnWorkId: string,
  current: () => boolean,
): Promise<WorkItemSuppressed | null> {
  const readClaim = () =>
    readWorkItemLifecycles(dataDir, projectId, sourceId).get(workItemData.externalId);
  let existing = readClaim();
  while (existing) {
    if (existing.state === "pending") {
      return existing.spawnWorkId === spawnWorkId ? null : { reason: "work_item_pending" };
    }
    if (existing.state === "completed") {
      return { reason: "work_item_completed", ownerSessionId: existing.sessionId };
    }
    if (existing.state === "failed") {
      if (existing.retryExhausted) return { reason: "work_item_retry_exhausted" };
      break;
    }
    const ownerSessionId = existing.sessionId;
    const result = await service.get(ownerSessionId).then(
      (session) => ({ session }),
      (error: unknown) => ({ error }),
    );
    if (!current()) return null;
    const latest = readClaim();
    if (!isDeepStrictEqual(existing, latest)) {
      existing = latest;
      continue;
    }
    if ("error" in result) {
      const message = result.error instanceof Error ? result.error.message : String(result.error);
      if (!isSessionNotFoundError(message)) {
        return { reason: "owner_load_failed", ownerSessionId, error: message };
      }
      break;
    }
    const { session } = result;
    if (session.status === "completed") {
      recordWorkItemLifecycle(dataDir, projectId, sourceId, {
        ...existing,
        state: "completed",
        completedAt: new Date().toISOString(),
      });
      return { reason: "owner_completed", ownerSessionId };
    }
    if (
      session.status === "running" &&
      (ACTIVE_WORK_ITEM_STATES.has(session.state) || isLiveServerErrorWedge(session))
    ) {
      return { reason: "owner_active", ownerSessionId };
    }
    if (!sessionAllowsWorkItemReplacement(session)) {
      return { reason: "owner_not_replaceable", ownerSessionId };
    }
    break;
  }

  recordWorkItemLifecycle(dataDir, projectId, sourceId, {
    ...createWorkItemLifecycleBase(workItemData, autoClose),
    state: "pending",
    spawnWorkId,
  });
  return null;
}

function nextSpawnRetry(work: PersistedSpawnWork): { blockIndex: number; at: number } | undefined {
  if (
    work.anchorSessionId === undefined &&
    (work.lastSessionId !== undefined ||
      work.blocks.some((block) => block.state === "failed" && block.sessionId !== undefined))
  ) {
    return undefined;
  }
  let next: { blockIndex: number; at: number } | undefined;
  for (const [blockIndex, block] of work.blocks.entries()) {
    if (
      block.state === "failed" &&
      block.retryAt !== undefined &&
      (!next || block.retryAt < next.at)
    )
      next = { blockIndex, at: block.retryAt };
  }
  return next;
}

function retireUnsettledSpawnBlocks(work: PersistedSpawnWork, error: string): void {
  for (const [index, block] of work.blocks.entries()) {
    if (block.state === "pending")
      work.blocks[index] = { birthKey: block.birthKey, state: "failed", error };
    if (block.state === "failed") delete block.retryAt;
  }
  work.nextBlockIndex = work.blocks.length;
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
  queue: {
    work: PersistedSpawnWork;
    current(): boolean;
    save(): boolean;
    retryIndex?: number;
    isRebootRestorePending(sessionId: string): boolean;
  },
): Promise<void> {
  const { work, retryIndex } = queue;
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
    if (workItemData && work.lastSessionId !== undefined) {
      const claim = readWorkItemLifecycles(dataDir, projectId, sourceId).get(
        workItemData.externalId,
      );
      if (claim?.state === "pending" && claim.spawnWorkId !== work.workId)
        throw new Error("Work item claimed by another spawn intention");
    }
    if (workItemData && work.lastSessionId === undefined) {
      const suppressed = await shouldClaimWorkItemSpawn(
        dataDir,
        service,
        projectId,
        sourceId,
        workItemData,
        autoClose === true,
        work.workId,
        queue.current,
      );
      if (!queue.current()) return;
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
        retireUnsettledSpawnBlocks(work, suppressed.reason);
        queue.save();
        return;
      }
    }

    const firstBlockIndex = retryIndex ?? work.nextBlockIndex;
    const endBlockIndex = retryIndex === undefined ? blocks.length : retryIndex + 1;
    for (let blockIndex = firstBlockIndex; blockIndex < endBlockIndex; blockIndex += 1) {
      const block = blocks[blockIndex];
      const previous = work.blocks[blockIndex];
      if (!block || !previous) throw new Error(`Missing spawn block ${blockIndex}`);
      if (!queue.current()) return;
      const anchorSessionId = work.anchorSessionId;
      if (anchorSessionId !== undefined) {
        const anchor = await service.get(anchorSessionId).catch((error: unknown) => {
          if (error instanceof Error && isSessionNotFoundError(error.message)) return null;
          throw error;
        });
        if (!queue.current()) return;
        if (anchor?.status !== "running" || !anchor.workspaceExists) {
          const operation = anchor?.lifecycle.operation;
          if (
            anchor &&
            !isTerminalSessionStatus(anchor.status) &&
            (queue.isRebootRestorePending(anchorSessionId) ||
              (operation?.action === "restore" && operation.phase === "pending"))
          ) {
            return;
          }
          throw new Error(`Desk anchor unavailable: ${anchorSessionId}`);
        }
      }
      const isAnchorBlock = deskGroup === true && anchorSessionId === undefined;
      if (isAnchorBlock && blockIndex > 0) {
        logger.warn(
          `[trigger:${projectId}/${triggerId}] promoting spawn block ${blockIndex} to desk anchor: earlier anchor spawn failed`,
        );
      }
      const { birthKey } = previous;
      let attempts: number | undefined;
      let retryAt: number | undefined;
      let retainedSessionId: string | undefined;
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
        let session: SessionView;
        let spawnFailure: { error: unknown } | undefined;
        try {
          session = await service.spawn(spawnRequest, { triggerBirthKey: birthKey });
        } catch (error) {
          const birth = service.getTriggerBirth(projectId, birthKey, spawnRequest);
          if (!birth) {
            if (workItemData && (work.lastSessionId === undefined || deskGroup === true)) {
              attempts = (previous.state === "failed" ? (previous.attempts ?? 0) : 0) + 1;
              const cooldownAt =
                error instanceof AuthorizationCooldownError
                  ? Date.parse(error.cooldownUntil ?? "")
                  : NaN;
              if (attempts < WORK_ITEM_SPAWN_MAX_ATTEMPTS) {
                const now = Date.now();
                retryAt =
                  cooldownAt > now ? cooldownAt : now + TRIGGER_POLL_MS * 2 ** (attempts - 1);
              }
            }
            throw error;
          }
          retainedSessionId = birth.id;
          spawnFailure = { error };
          session = await service.get(birth.id);
        }
        if (!queue.current()) return;
        const birth = service.getTriggerBirth(projectId, birthKey, spawnRequest);
        if (session.status === "killed" || birth?.status === "killed") {
          retainedSessionId = session.id;
          if (spawnFailure) throw spawnFailure.error;
          throw new Error(`Spawn cancelled for ${session.id}`);
        }
        work.blocks[blockIndex] = { birthKey, state: "succeeded", sessionId: session.id };
        if (retryIndex === undefined) work.nextBlockIndex = blockIndex + 1;
        work.lastSessionId = session.id;
        if (isAnchorBlock) work.anchorSessionId = session.id;
        if (!queue.save()) return;
        if (workItemData && !deskGroup) {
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
          birthKey,
          state: "failed",
          error: message,
          ...(attempts !== undefined ? { attempts } : {}),
          ...(retryAt !== undefined ? { retryAt } : {}),
          ...(retainedSessionId !== undefined ? { sessionId: retainedSessionId } : {}),
        };
        if (retryIndex === undefined) work.nextBlockIndex = blockIndex + 1;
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
    retireUnsettledSpawnBlocks(work, message);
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

function isChargedSubmission(
  entry: SendBatchRetryEntry,
  submitted: ReadonlyMap<string, { fingerprint: string }>,
): boolean {
  // A PR replacement can reuse an item key and fingerprint with a fresh budget.
  return (
    entry.deliveryAttempts > 0 && submitted.get(entry.itemKey)?.fingerprint === entry.fingerprint
  );
}

function deliveryRetryDelay(attempts: number): number {
  return DELIVERY_RETRY_BASE_MS * 2 ** (attempts - 1);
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
  const rejectedSends =
    rejectedSendsByPolicy.get(autoPing) ?? new Map<string, DefiniteSendRejection>();
  rejectedSendsByPolicy.set(autoPing, rejectedSends);
  const memoryHoldEngaged = deps.memoryHoldEngaged ?? (() => false);
  const isRebootRestorePending = deps.isRebootRestorePending ?? (() => false);
  const noticeBlockedTrigger = deps.noticeBlockedTrigger ?? (() => {});
  const allowsSend = (session: Pick<SessionView, "id" | "allowedTriggers">, triggerId: string) =>
    deps.isTriggerSendAllowed?.(session.id, triggerId) ?? isSendTriggerAllowed(session, triggerId);
  const unsubscribers: Array<() => void> = [];
  const inFlight = new Set<Promise<void>>();
  const pendingBatches = new Map<string, PendingBatch>();
  const sendAdmissions = deps.sendAdmissions ?? new Map<string, StagedSend[]>();
  const admissionQueued = new Set<string>();
  const pendingSpawns = readPendingSpawnWork(deps.config.dataDir);
  const interruptedKeys = new Map<string, number>();
  const serialByKey = new Map<string, Promise<void>>();
  const tickFlushQueued = new Set<string>();
  const routeLeases = new Map<string, string>();
  const activeClaims = new Set<string>();
  const loggedSuppressions = new Map<string, Set<string>>();
  const autoCloseChecks: Array<() => void> = [];
  let flushTimer: NodeJS.Timeout | null = null;
  let autoCloseTimer: NodeJS.Timeout | null = null;
  let stopPromise: Promise<void> | undefined;
  let stopped = false;
  let automationReady = deps.activation === undefined;
  let restorePending = true;
  let ciReconcilePending = false;
  const ciRestorePending = new Set<string>();
  const ciProofAbort = new AbortController();
  const ciProofReads = new Set<string>();
  const ciProofRetryAt = new Map<string, number>();
  const interactiveFlushTimers = new Set<NodeJS.Timeout>();
  const isStopped = (): boolean => stopped;

  const hasFlushWork = (): boolean =>
    restorePending ||
    ciReconcilePending ||
    sendAdmissions.size > 0 ||
    pendingBatches.size > 0 ||
    pendingSpawns.size > 0;

  const ciRouteOpen = (
    route: Pick<StoredPendingSendBatch, "projectId" | "sourceId" | "triggerId">,
    wake: NonNullable<ReturnType<typeof githubCiWakeFromBatch>>,
  ): boolean => {
    const ready = readGitHubCiHeads(deps.config.dataDir, route.projectId, route.sourceId).get(
      wake.key,
    );
    return (
      !!ready &&
      typeof ready !== "string" &&
      ready.revision === wake.revision &&
      ready.routes.includes(route.triggerId)
    );
  };

  const retireCiRoute = (
    route: Pick<StoredPendingSendBatch, "projectId" | "sourceId" | "triggerId" | "batch">,
  ): void => {
    const wake = githubCiWakeFromBatch(route.batch);
    if (wake)
      retireGitHubCiRoute(
        deps.config.dataDir,
        route.projectId,
        route.sourceId,
        wake.key,
        route.triggerId,
      );
  };

  const stopFlushIfIdle = (): void => {
    if (!flushTimer || hasFlushWork()) return;
    clearInterval(flushTimer);
    flushTimer = null;
  };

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
    ciProofRetryAt.delete(queueKey);
    if (!options?.keepInterrupted) {
      interruptedKeys.delete(queueKey);
    }
    stopFlushIfIdle();
    return true;
  };

  const syncBatch = (batch: PendingBatch, persisted: StoredPendingSendBatch): boolean => {
    const restored = restoreSendBatch(persisted.batch);
    if (!restored || restored.sessionId !== batch.batch.sessionId) return false;
    batch.batch = restored;
    batch.revision = persisted.revision ?? 0;
    batch.retryAccounting = reconcileRetryAccounting(restored, persisted.retryAccounting ?? []);
    batch.admissionCapRetryAt = persisted.admissionCapRetryAt;
    batch.admissionCapDenials = persisted.admissionCapDenials;
    return true;
  };

  const claimIsActive = (
    routeFingerprint: string,
    claim: NonNullable<StoredPendingSendBatch["claim"]>,
  ): boolean =>
    claim.routeLeaseId === routeLeases.get(routeFingerprint)
      ? activeClaims.has(claim.claimId)
      : autoPing.isRouteLeaseActive(claim.routeLeaseId);

  const readTriggerQueue = (queueKey: string): Map<string, StoredPendingSendBatch> | undefined => {
    try {
      const queue = readPendingSendBatches(deps.config.dataDir, { strict: true });
      for (const [key, rejection] of rejectedSends) {
        const record = queue.get(rejection.queueKey);
        if (record?.workId !== rejection.workId || record.claim?.claimId !== rejection.claimId) {
          rejectedSends.delete(key);
        }
      }
      return queue;
    } catch {
      logger.warn(`[trigger] failed to read persisted queue for ${queueKey}`);
      return undefined;
    }
  };

  const logTerminalSend = (
    ids: Pick<PendingBatch, "projectId" | "sourceId" | "triggerId"> & { sessionId: string },
    reason: "snapshot_pruned" | "live_pruned" | "retry_exhausted",
    attempts: number,
    interrupt: boolean,
  ): void => {
    logTriggerEvent(deps.config.dataDir, "trigger.send.dropped", {
      level: "warn",
      ...ids,
      message: `Dropped queued trigger update for ${ids.sessionId} after ${attempts} attempts`,
      details: { reason, attempts, interrupt },
    });
  };

  const readQueuedBatch = (
    queueKey: string,
    workId: string,
  ): StoredPendingSendBatch | null | undefined => {
    const queue = readTriggerQueue(queueKey);
    if (!queue) return undefined;
    const record = queue.get(queueKey);
    return record?.workId === workId ? record : null;
  };

  // Caller holds the route lock. An active owner can call this after a known
  // transport ambiguity. Otherwise only an inactive lease can be reconciled.
  const settleClaim = (
    record: StoredPendingSendBatch,
  ): StoredPendingSendBatch | null | undefined => {
    const { claim, ...pending } = record;
    if (!claim) return record;
    if (record.workId === undefined || record.revision === undefined) return undefined;
    const expected = {
      workId: record.workId,
      revision: record.revision,
      claimId: claim.claimId,
    };
    const next = { ...pending, revision: expected.revision + 1 };
    const submission = claim.submission;
    const preparing = submission?.phase === "preparing";
    const remaining = submission?.phase === "submitting" ? restoreSendBatch(record.batch) : null;
    const receiptKey = rejectionKey(record.workId, claim.claimId);
    const rejection = rejectedSends.get(receiptKey);
    let keep = preparing || (remaining !== null && !remaining.isEmpty());
    if (remaining && submission?.phase === "submitting") {
      const attempted = new Map(submission.items.map((item) => [item.itemKey, item]));
      if (rejection) {
        next.retryAccounting = reconcileRetryAccounting(remaining, record.retryAccounting ?? []);
        for (const entry of next.retryAccounting) {
          if (isChargedSubmission(entry, attempted)) {
            entry.nextAttemptAt = rejection.failedAt + deliveryRetryDelay(entry.deliveryAttempts);
          }
        }
        const charged = new Map(next.retryAccounting.map((entry) => [entry.itemKey, entry]));
        keep = remaining.retryItems().some((item) => {
          const entry = charged.get(item.itemKey);
          return entry !== undefined && !isRetryEntryExhausted(entry);
        });
      } else {
        const retired = new Set(
          (record.retryAccounting ?? [])
            .filter((entry) => isChargedSubmission(entry, attempted))
            .map((entry) => entry.itemKey),
        );
        remaining.filterItems(
          (item) =>
            !retired.has(item.itemKey) ||
            attempted.get(item.itemKey)?.fingerprint !== item.fingerprint,
        );
        next.batch = remaining.serialize();
        next.retryAccounting = (record.retryAccounting ?? []).filter(
          (entry) => !retired.has(entry.itemKey),
        );
        keep = !remaining.isEmpty();
      }
    }
    try {
      if (!keep) retireCiRoute(record);
      const settled = keep
        ? updatePendingSendBatchConditional(deps.config.dataDir, expected, next)
        : deletePendingSendBatchConditional(deps.config.dataDir, expected);
      if (!settled) return undefined;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn(
        `[trigger:${record.projectId}/${record.triggerId}] failed to settle claim ${record.queueKey}: ${message}`,
      );
      return undefined;
    }
    if (rejection) {
      rejectedSends.delete(receiptKey);
      if (!keep) {
        logTerminalSend(
          {
            sessionId: record.batch.sessionId,
            projectId: record.projectId,
            sourceId: record.sourceId,
            triggerId: record.triggerId,
          },
          "retry_exhausted",
          Math.max(0, ...(next.retryAccounting ?? []).map((entry) => entry.deliveryAttempts)),
          rejection.interrupt,
        );
      }
    } else if (!preparing && !(submission?.phase === "submitting" && submission.confirmed)) {
      logTriggerEvent(deps.config.dataDir, "trigger.send.dropped", {
        level: "warn",
        sessionId: record.batch.sessionId,
        projectId: record.projectId,
        sourceId: record.sourceId,
        triggerId: record.triggerId,
        message: `Trigger delivery to ${record.batch.sessionId} is unknown; skipped replay`,
        details: {
          reason: "delivery_unknown",
          queueKey: record.queueKey,
          ...(submission?.phase === "submitting"
            ? { items: submission.items.length }
            : { legacyClaim: true }),
        },
      });
    }
    return keep ? next : null;
  };

  const readReadyBatch = (queueKey: string, batch: PendingBatch): StoredPendingSendBatch | null => {
    if (
      stopped ||
      sendAdmissions.has(queueKey) ||
      pendingBatches.get(queueKey)?.workId !== batch.workId
    )
      return null;
    const persisted = readQueuedBatch(queueKey, batch.workId);
    if (persisted === undefined) return null;
    if (persisted?.claim && claimIsActive(batch.routeFingerprint, persisted.claim)) return null;
    const ciWake = persisted && githubCiWakeFromBatch(persisted.batch);
    if (ciWake && !ciRouteOpen(persisted, ciWake)) {
      clearBatch(queueKey, batch);
      return null;
    }
    const ready = persisted ? settleClaim(persisted) : null;
    if (ready === null) clearBatch(queueKey, batch, { deletePersisted: false });
    return ready && syncBatch(batch, ready) ? ready : null;
  };

  const dropWrongPrAlertTarget = (
    queueKey: string,
    batch: PendingBatch,
    session: SessionView,
  ): boolean => {
    if (batch.eventName === GITHUB_CI_PASSED_EVENT)
      return !allowsPrAlertBatch(deps.config.dataDir, session, batch.batch.serialize());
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
    let activeClaimId: string | undefined;
    const ciWake = githubCiWakeFromBatch(batch.batch.serialize());
    if (batch.eventName === GITHUB_CI_PASSED_EVENT && !ciWake) return { status: "suppressed" };
    let ciProofUntil = 0;
    const ciStillEligible = (
      current: SessionView | NonNullable<ReturnType<typeof readSession>>,
    ) => {
      try {
        return (
          !stopped &&
          ciWake !== null &&
          ciRouteOpen(batch, ciWake) &&
          allowsPrAlertBatch(deps.config.dataDir, current, batch.batch.serialize())
        );
      } catch {
        return false;
      }
    };
    const preparing = autoPing.withRouteLock(batch.routeFingerprint, async () => {
      if (stopped) return { outcome: { status: "suppressed" } as DeliveryOutcome };
      const persisted = readReadyBatch(queueKey, batch);
      if (!persisted) return { outcome: { status: "suppressed" } as DeliveryOutcome };
      if (ciWake && !ciStillEligible(session))
        return { outcome: { status: "suppressed" } as DeliveryOutcome };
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
      filterMutedItems(batch, batch.batch);
      stripForeignLaneVerdicts(batch, batch.batch, session);
      const beforeAttempt = batch.retryAccounting.map((entry) => ({ ...entry }));
      let accounting = new Map(batch.retryAccounting.map((entry) => [entry.itemKey, entry]));
      const submission = restoreSendBatch(structuredClone(batch.batch.serialize()));
      if (!submission) return { outcome: { status: "suppressed" } as DeliveryOutcome };
      submission.filterItems((item) => {
        const entry = accounting.get(item.itemKey);
        if (!entry) return false;
        if (isRetryEntryExhausted(entry)) {
          logSuppressed(batch, "budget_exhausted", item, { attempts: entry.deliveryAttempts });
          return false;
        }
        const delay = deliveryRetryDelay(entry.deliveryAttempts);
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
          return !entry || isRetryEntryExhausted(entry);
        });
      const dropTerminal = (claim?: { revision: number; claimId: string }): void => {
        const attempts = Math.max(
          0,
          ...batch.retryAccounting.map((entry) => entry.deliveryAttempts),
        );
        retireCiRoute(persisted);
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
          logTerminalSend(
            {
              sessionId: batch.batch.sessionId,
              projectId: batch.projectId,
              sourceId: batch.sourceId,
              triggerId: batch.triggerId,
            },
            snapshotPruned
              ? "snapshot_pruned"
              : livePruned && batch.batch.isEmpty()
                ? "live_pruned"
                : "retry_exhausted",
            attempts,
            interrupt,
          );
        }
      };
      if (submission.isEmpty()) {
        if (allTerminal()) dropTerminal();
        return { outcome: { status: "suppressed" } as DeliveryOutcome };
      }
      if (
        ciWake &&
        (ciProofReads.size >= CI_WAKE_CHECK_LIMIT ||
          ciProofReads.has(queueKey) ||
          (ciProofRetryAt.get(queueKey) ?? 0) > now)
      )
        return { outcome: { status: "suppressed" } as DeliveryOutcome };
      const charge = (item: SendBatchItem): void => {
        const entry = accounting.get(item.itemKey);
        if (!entry) return;
        entry.deliveryAttempts += 1;
        entry.nextAttemptAt = now + deliveryRetryDelay(entry.deliveryAttempts);
      };
      for (const item of originalItems) {
        if (selectedComments.has(item.itemKey)) charge(item);
      }
      const claimId = randomUUID();
      activeClaims.add(claimId);
      activeClaimId = claimId;
      const claimOwner = {
        controllerId: batch.routeLeaseId,
        routeLeaseId: batch.routeLeaseId,
        claimId,
        claimedAt: new Date().toISOString(),
      };
      let claimedRevision = (persisted.revision ?? 0) + 1;
      let claimed: StoredPendingSendBatch = {
        ...persisted,
        admissionCapRetryAt: batch.admissionCapRetryAt,
        admissionCapDenials: batch.admissionCapDenials,
        batch: batch.batch.serialize(),
        retryAccounting: batch.retryAccounting,
        revision: claimedRevision,
        claim: {
          ...claimOwner,
          submission: { phase: "preparing" },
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
      const persistResult = (options?: {
        suppressedHoldAt?: string;
        claim?: NonNullable<StoredPendingSendBatch["claim"]>;
      }): void => {
        const { claim: _claim, ...unclaimed } = claimed;
        void _claim;
        const record = {
          ...unclaimed,
          admissionCapRetryAt: batch.admissionCapRetryAt,
          admissionCapDenials: batch.admissionCapDenials,
          revision: claimedRevision + 1,
          batch: batch.batch.serialize(),
          retryAccounting: batch.retryAccounting,
          ...(options?.suppressedHoldAt !== undefined
            ? { suppressedHoldAt: options.suppressedHoldAt }
            : {}),
          ...(options?.claim ? { claim: options.claim } : {}),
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
      if (ciWake) {
        const signal = AbortSignal.any([
          ciProofAbort.signal,
          AbortSignal.timeout(CI_WAKE_PROOF_MS),
        ]);
        ciProofReads.add(queueKey);
        try {
          const observed = await readGitHubCiObservation(session.worktreePath, ciWake.pr, {
            signal,
          });
          if (observed?.head === ciWake.head && observed.revision !== null && !signal.aborted)
            ciProofUntil = Date.now() + CI_WAKE_PROOF_MS;
        } finally {
          ciProofReads.delete(queueKey);
        }
        if (!ciProofUntil || !ciStillEligible(session) || isStopped()) {
          ciProofRetryAt.set(queueKey, Date.now() + CI_WAKE_CHECK_RETRY_MS);
          persistResult();
          return { outcome: { status: "suppressed" } as DeliveryOutcome };
        }
      }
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
      if (isStopped()) return { outcome: { status: "suppressed" } as DeliveryOutcome };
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
      const submissionMarker = {
        phase: "submitting" as const,
        items: [...submitted.values()].map(({ itemKey, fingerprint }) => ({
          itemKey,
          fingerprint,
        })),
      };
      const updatedClaim: StoredPendingSendBatch & { revision: number } = {
        ...claimed,
        revision: claimedRevision + 1,
        batch: batch.batch.serialize(),
        retryAccounting: batch.retryAccounting,
        claim: {
          ...claimOwner,
          submission: submissionMarker,
        },
      };
      const refundSubmitted = (): void => {
        const original = new Map(beforeAttempt.map((entry) => [entry.itemKey, entry]));
        batch.retryAccounting = batch.retryAccounting.map((entry) =>
          isChargedSubmission(entry, submitted)
            ? { ...(original.get(entry.itemKey) ?? entry), fingerprint: entry.fingerprint }
            : entry,
        );
      };
      // Pre-input owner denial: only `charged` keeps its attempt; the rest were never
      // sent and retry with it after the first backoff step.
      const refundAttemptsExcept = (charged: ReadonlySet<string>): void => {
        const original = new Map(beforeAttempt.map((entry) => [entry.itemKey, entry]));
        batch.retryAccounting = batch.retryAccounting.map((entry) =>
          !charged.has(entry.itemKey) && isChargedSubmission(entry, submitted)
            ? {
                ...entry,
                deliveryAttempts:
                  original.get(entry.itemKey)?.deliveryAttempts ?? entry.deliveryAttempts,
                nextAttemptAt: now + DELIVERY_RETRY_BASE_MS,
              }
            : entry,
        );
      };
      let accepted = false;
      let inputStarted = false;
      let denied = false;
      let permissionDenied = false;
      const ownerGated = isOwnerGatedBatch(batch.eventName, submission.serialize());
      const laneVerdictBatch = ownerGated && !isPrAlertEvent(batch.eventName);
      const recipient = () => readSession(deps.config.dataDir, submission.sessionId) ?? session;
      // A label wake is bound to the PR it was queued on: recheck the session's binding at submission.
      const labelWake = submission.holdsLabelWake?.() === true;
      const guarded = ownerGated || labelWake || deps.isTriggerSendAllowed !== undefined;
      const allowDelivery = () => {
        const permission =
          deps.isTriggerSendAllowed?.(submission.sessionId, batch.triggerId) ??
          isSendTriggerAllowed(recipient(), batch.triggerId);
        if (!permission) {
          permissionDenied = true;
          denied = true;
          return false;
        }
        if (!ownerGated && !labelWake) return true;
        const current = recipient();
        const allowed =
          (!ciWake || (Date.now() < ciProofUntil && ciStillEligible(current))) &&
          (!ownerGated ||
            ciWake !== null ||
            allowsPrAlertBatch(deps.config.dataDir, current, submission.serialize())) &&
          (!labelWake ||
            submission.matchesPrBinding?.(
              resolveWorkspaceState(deps.config.dataDir, current).pr,
            ) === true);
        if (!allowed) denied = true;
        return allowed;
      };
      const refundPreparation = (): void => {
        if (conflictClaims.length === 0) return;
        try {
          autoPing.refundMergeConflict(batch.routeFingerprint);
        } catch {
          logger.warn(
            `[trigger:${batch.projectId}/${batch.triggerId}] failed to refund preparation`,
          );
        }
      };
      let message: string;
      try {
        const { handle } = autoPing.createGrant({
          routeFingerprint: batch.routeFingerprint,
          destination: batch.destination,
          actorSessionId: submission.sessionId,
          ...submission.muteGrant(),
        });
        submission.attachHandle(handle);
        message = submission.format();
      } catch {
        const failedAt = Date.now();
        refundPreparation();
        logTriggerEvent(deps.config.dataDir, "trigger.send.failed", {
          level: "error",
          sessionId: submission.sessionId,
          projectId: batch.projectId,
          sourceId: batch.sourceId,
          triggerId: batch.triggerId,
          message: `Failed to prepare queued trigger update to ${submission.sessionId}`,
          details: { reason: "preparation_failed", queueKey },
        });
        for (const entry of batch.retryAccounting) {
          if (isChargedSubmission(entry, submitted)) {
            entry.nextAttemptAt = failedAt + deliveryRetryDelay(entry.deliveryAttempts);
          }
        }
        try {
          if (allTerminal()) dropTerminal({ revision: claimedRevision, claimId });
          else persistResult();
        } catch (error) {
          logger.warn(`[trigger] failed to settle preparation for ${queueKey}: ${String(error)}`);
        }
        return {
          outcome: {
            status: "failed",
            error: "Trigger delivery preparation failed",
          } as DeliveryOutcome,
        };
      }
      try {
        if (
          !updatePendingSendBatchConditional(
            deps.config.dataDir,
            { workId: batch.workId, revision: claimedRevision, claimId },
            updatedClaim,
          )
        ) {
          refundPreparation();
          return { outcome: { status: "suppressed" } as DeliveryOutcome };
        }
      } catch (error) {
        refundPreparation();
        logger.warn(`[trigger] failed to claim submission for ${queueKey}: ${String(error)}`);
        return { outcome: { status: "suppressed" } as DeliveryOutcome };
      }
      claimed = updatedClaim;
      claimedRevision = updatedClaim.revision;
      batch.revision = claimedRevision;
      const delivery = deps.sessionService.deliver(submission.sessionId, message, {
        interrupt,
        sensitive: true,
        ...(batch.batch.interactive ? { human: true as const } : {}),
        ...(batch.batch.interactive && dismissesNativePrompt(session)
          ? { dismissNativePrompt: true as const }
          : {}),
        ...(guarded ? { allowDelivery } : {}),
        observeDelivery: (stage) => {
          if (stage === "input-started") inputStarted = true;
          if (stage === "accepted") accepted = true;
        },
      });
      return {
        run: async (): Promise<DeliveryOutcome> => {
          try {
            try {
              await delivery;
            } catch (error) {
              if (
                accepted ||
                (ciWake && inputStarted) ||
                isSensitiveSubmitUnknown(error) ||
                isSensitiveSubmitRejected(error) ||
                !guarded ||
                !denied
              )
                throw error;
            }
            if (guarded && !accepted && (!allowDelivery() || denied)) {
              return await autoPing.withRouteLock(batch.routeFingerprint, async () => {
                const latest = readQueuedBatch(queueKey, batch.workId);
                if (latest?.claim?.claimId !== claimId) return { status: "suppressed" };
                if (conflictClaims.length > 0) autoPing.refundMergeConflict(batch.routeFingerprint);
                const moved = latest.revision !== claimedRevision;
                if (moved) {
                  // Items merged under this claim: continue on the merged batch.
                  if (!syncBatch(batch, latest)) return { status: "suppressed" };
                  claimed = { ...latest, claim: latest.claim };
                  claimedRevision = latest.revision ?? 0;
                }
                if (ciWake) {
                  if (inputStarted) {
                    if (settleClaim(latest) === null)
                      clearBatch(queueKey, batch, { deletePersisted: false });
                  } else {
                    refundSubmitted();
                    persistResult();
                  }
                  return { status: "suppressed" };
                }
                if (permissionDenied || !laneVerdictBatch) {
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
                    if (permissionDenied) logPermissionDrop(batch, recipient());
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
                    .filter((entry) => verdicts.has(entry.itemKey) && isRetryEntryExhausted(entry))
                    .map((entry) => entry.itemKey),
                );
                const stripped = stripForeignLaneVerdicts(
                  batch,
                  batch.batch,
                  current,
                  exhaustedVerdicts,
                );
                // One path, merged or not: verdicts stay charged, the rest was never sent.
                if (!batch.batch.isEmpty() && (stripped || allowsSend(current, batch.triggerId))) {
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
              const latest = readQueuedBatch(queueKey, batch.workId);
              if (latest?.claim?.claimId !== claimId) return { status: "suppressed" };
              if (!syncBatch(batch, latest)) return { status: "suppressed" };
              claimed = { ...latest, claim: latest.claim };
              claimedRevision = latest.revision ?? 0;
              if (ciWake && !accepted) {
                if (inputStarted) {
                  if (settleClaim(latest) === null)
                    clearBatch(queueKey, batch, { deletePersisted: false });
                } else {
                  refundSubmitted();
                  persistResult();
                }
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
              if (sendAdmissions.has(queueKey)) {
                // Keep the exact retired cohort until staged duplicates merge under it.
                persistResult({
                  claim: {
                    ...claimOwner,
                    submission: { ...submissionMarker, confirmed: true },
                  },
                });
                return { status: "delivered" };
              }
              const deliveredItems = new Set(
                batch.retryAccounting
                  .filter((entry) => isChargedSubmission(entry, submitted))
                  .map((entry) => entry.itemKey),
              );
              batch.batch.filterItems((item) => !deliveredItems.has(item.itemKey));
              batch.retryAccounting = batch.retryAccounting.filter(
                (entry) => !deliveredItems.has(entry.itemKey),
              );
              if (allTerminal()) dropTerminal({ revision: claimedRevision, claimId });
              else persistResult();
              return { status: "delivered" };
            });
          } catch (error) {
            const definiteRejection = !accepted && isSensitiveSubmitRejected(error);
            if (definiteRejection) {
              rejectedSends.set(rejectionKey(batch.workId, claimId), {
                queueKey,
                routeFingerprint: batch.routeFingerprint,
                workId: batch.workId,
                claimId,
                failedAt: Date.now(),
                interrupt,
              });
              logTriggerEvent(deps.config.dataDir, "trigger.send.failed", {
                level: "error",
                sessionId: submission.sessionId,
                projectId: batch.projectId,
                sourceId: batch.sourceId,
                triggerId: batch.triggerId,
                message: `Failed to deliver queued trigger update to ${submission.sessionId}: ${error.message}`,
                details: {
                  interrupt,
                  queueKey,
                  attempt: Math.max(
                    0,
                    ...batch.retryAccounting
                      .filter((entry) => isChargedSubmission(entry, submitted))
                      .map((entry) => entry.deliveryAttempts),
                  ),
                },
              });
            }
            return autoPing.withRouteLock(batch.routeFingerprint, async () => {
              const latest = readQueuedBatch(queueKey, batch.workId);
              if (latest?.claim?.claimId !== claimId) return { status: "suppressed" };
              if (definiteRejection) {
                if (sendAdmissions.has(queueKey)) return { status: "suppressed" };
                const remaining = settleClaim(latest);
                if (remaining === null) clearBatch(queueKey, batch, { deletePersisted: false });
                if (remaining && syncBatch(batch, remaining)) pendingBatches.set(queueKey, batch);
                return { status: "failed", error: error.message };
              }
              if (accepted || isSensitiveSubmitUnknown(error) || (ciWake && inputStarted)) {
                if (sendAdmissions.has(queueKey)) return { status: "suppressed" };
                const remaining = settleClaim(latest);
                if (remaining === null) clearBatch(queueKey, batch, { deletePersisted: false });
                if (remaining && syncBatch(batch, remaining)) pendingBatches.set(queueKey, batch);
                return { status: "suppressed" };
              }
              if (!syncBatch(batch, latest)) return { status: "suppressed" };
              claimed = { ...latest, claim: latest.claim };
              claimedRevision = latest.revision ?? 0;
              for (const entry of batch.retryAccounting) {
                if (!isChargedSubmission(entry, submitted)) continue;
                const charged = accounting.get(entry.itemKey);
                if (!charged) continue;
                entry.deliveryAttempts = charged.deliveryAttempts;
                entry.nextAttemptAt = Date.now() + deliveryRetryDelay(entry.deliveryAttempts);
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
                persistResult(holdAt === undefined ? undefined : { suppressedHoldAt: holdAt });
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
              if (ciWake) {
                refundSubmitted();
                ciProofRetryAt.set(queueKey, Date.now() + CI_WAKE_CHECK_RETRY_MS);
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
                  if (isChargedSubmission(entry, submitted)) entry.nextAttemptAt = 0;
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
    return preparing
      .then((prepared) => ("outcome" in prepared ? prepared.outcome : prepared.run()))
      .finally(() => {
        if (activeClaimId) activeClaims.delete(activeClaimId);
      });
  };

  const scheduleFlushLoop = (): void => {
    if (flushTimer || !hasFlushWork() || stopped) return;
    flushTimer = setInterval(() => {
      for (const work of pendingSpawns.values())
        enqueue(spawnQueueKey(work), () => flushSpawn(work));
      if (restorePending && !reloadPendingBatches()) return;
      if (ciReconcilePending) reconcileCiWakes();
      for (const queueKey of sendAdmissions.keys()) scheduleAdmission(queueKey);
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
      stopFlushIfIdle();
    }, TRIGGER_POLL_MS);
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
    void next.then(
      () => inFlight.delete(next),
      (error) => {
        inFlight.delete(next);
        logger.warn(`[trigger] queued work failed for ${queueKey}: ${String(error)}`);
      },
    );
  };

  const spawnQueueKey = (work: PersistedSpawnWork): string => {
    const data = work.eventData;
    return WORK_ITEM_NEW_EVENT_NAMES.has(work.eventName) && isWorkItemEventData(data)
      ? `work-item:${JSON.stringify([work.projectId, work.sourceId, data.externalId])}`
      : `spawn:${work.workId}`;
  };
  const flushSpawn = async (work: PersistedSpawnWork): Promise<void> => {
    const current = (): boolean =>
      !stopped &&
      pendingSpawns.get(work.workId) === work &&
      readPendingSpawnWork(deps.config.dataDir).get(work.workId)?.revision === work.revision;
    if (!automationReady || !current()) return;
    const data = work.eventData;
    const externalId =
      WORK_ITEM_NEW_EVENT_NAMES.has(work.eventName) && isWorkItemEventData(data)
        ? data.externalId
        : undefined;
    const readClaim = () =>
      externalId === undefined
        ? undefined
        : readWorkItemLifecycles(deps.config.dataDir, work.projectId, work.sourceId).get(
            externalId,
          );
    // Older routers wrote a failed lifecycle before trying the next desk block.
    const legacyErrors =
      work.lastSessionId === undefined
        ? []
        : work.blocks.flatMap((block) =>
            block.state === "failed" && block.attempts === undefined ? [block.error] : [],
          );
    const matchesLegacyFailure = (claim: WorkItemLifecycleRecord): boolean =>
      claim.state === "failed" && !claim.retryExhausted && legacyErrors.includes(claim.error);
    const retire = (routeError?: string): void => {
      const claim = readClaim();
      if (claim) {
        const ownsClaim =
          claim.state === "pending"
            ? claim.spawnWorkId === work.workId
            : claim.state === "running" &&
              work.blocks.some(
                (block) => block.state === "succeeded" && block.sessionId === claim.sessionId,
              );
        if (ownsClaim || matchesLegacyFailure(claim)) {
          const exhausted =
            routeError === undefined &&
            work.blocks.some(
              (block) =>
                block.state === "failed" && block.attempts === WORK_ITEM_SPAWN_MAX_ATTEMPTS,
            );
          recordWorkItemLifecycle(
            deps.config.dataDir,
            work.projectId,
            work.sourceId,
            work.lastSessionId !== undefined
              ? { ...claim, state: "running", sessionId: work.lastSessionId }
              : {
                  ...claim,
                  state: "failed",
                  error:
                    routeError ??
                    work.failures.at(-1) ??
                    "Spawn intention completed without a session",
                  ...(exhausted ? { retryExhausted: true } : {}),
                },
          );
        }
      }
      deletePendingSpawnWork(deps.config.dataDir, work.workId, work.revision);
      pendingSpawns.delete(work.workId);
    };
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
      retire("Spawn route changed or removed");
      return;
    }
    const initial = work.nextBlockIndex < work.blocks.length;
    const retry = initial ? undefined : nextSpawnRetry(work);
    if (initial || retry) {
      if (work.lastSessionId !== undefined && legacyErrors.length > 0) {
        const claim = readClaim();
        if (claim && matchesLegacyFailure(claim)) {
          recordWorkItemLifecycle(
            deps.config.dataDir,
            work.projectId,
            work.sourceId,
            trigger.spawnDeskGroup
              ? { ...claim, state: "pending", spawnWorkId: work.workId }
              : { ...claim, state: "running", sessionId: work.lastSessionId },
          );
        }
      }
      const now = Date.now();
      if (work.notBeforeAt > now || (retry && retry.at > now) || memoryHoldEngaged()) return;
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
        {
          work,
          current,
          save,
          isRebootRestorePending,
          ...(retry ? { retryIndex: retry.blockIndex } : {}),
        },
      );
    }
    if (current() && work.nextBlockIndex === work.blocks.length && !nextSpawnRetry(work)) retire();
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
      if (stopped) return null;
      if (batch.eventName === GITHUB_CI_PASSED_EVENT) return null;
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

  const logPermissionDrop = (
    batch: PendingBatch,
    session: Pick<SessionView, "id" | "closeoutOwner">,
  ): void => {
    const { projectId, sourceId, triggerId } = batch;
    const sessionId = session.id;
    logTriggerEvent(deps.config.dataDir, "trigger.send.dropped", {
      level: "warn",
      sessionId,
      projectId,
      sourceId,
      triggerId,
      message: `Dropped queued trigger update for ${sessionId}: trigger ${triggerId} is not allowed`,
      details: {
        reason: "trigger_not_allowed",
      },
    });
    logger.warn(
      `[trigger:${projectId}/${triggerId}] dropped queued update: trigger not allowed for ${sessionId}`,
    );
    deps.noticePrOwnerBlockedTrigger?.(sessionId, triggerId, batch.batch.serialize());
    if (session.closeoutOwner === true) noticeBlockedTrigger(sessionId, triggerId);
  };

  const flushPending = async (queueKey: string, batch: PendingBatch): Promise<void> => {
    if (stopped || !automationReady || sendAdmissions.has(queueKey)) return;
    const ready = await autoPing.withRouteLock(batch.routeFingerprint, async () =>
      readReadyBatch(queueKey, batch),
    );
    if (!ready) return;

    const session = await loadSessionOrClear(queueKey, batch);
    if (!session || isStopped()) return;

    // The memory shed pauses a session by writing status "stopped" with
    // stopReason "memory_shed"; dropsQueuedSend exempts exactly that marker so
    // the shed's own pause does not destroy the batch.
    if (dropsQueuedSend(session)) {
      if (batch.eventName === GITHUB_CI_PASSED_EVENT) return;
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

    if (!allowsSend(session, batch.triggerId)) {
      if (batch.eventName === GITHUB_CI_PASSED_EVENT) return;
      if (clearBatch(queueKey, batch)) logPermissionDrop(batch, session);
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
    queueKey: string,
    entry: StagedSend,
    storageOnly = false,
  ): Promise<void> => {
    const { projectId, triggerId, routeFingerprint } = entry;
    const ciWake = githubCiWakeFromBatch(entry.batch);
    const candidateTrigger = deps.config.projects[projectId]?.triggers[triggerId];
    const trigger = candidateTrigger && isSendTrigger(candidateTrigger) ? candidateTrigger : null;
    const destination = { kind: "session" as const, sessionId: entry.batch.sessionId };
    const route = trigger
      ? buildAutoPingRoute(deps.config, projectId, triggerId, trigger, destination)
      : null;
    const { prompt: _prompt, ...payload } = entry.batch;
    const sendBatch = trigger
      ? restoreSendBatch(
          {
            ...payload,
            ...(trigger.send.prompt !== undefined ? { prompt: trigger.send.prompt } : {}),
          },
          trigger.labels,
        )
      : null;
    let batch: PendingBatch | undefined;
    let merged = false;
    const activeClaim = await autoPing
      .withRouteLock(routeFingerprint, async () => {
        const staged = sendAdmissions.get(queueKey);
        if ((stopped && !storageOnly) || staged?.[0] !== entry) return;
        const retire = (): void => {
          staged.shift();
          if (staged.length === 0) sendAdmissions.delete(queueKey);
        };
        if (ciWake && !automationReady) {
          retire();
          return;
        }
        if (restorePending && !reloadPendingBatches()) return;
        if (
          !trigger ||
          !route ||
          autoPingRouteFingerprint(route) !== routeFingerprint ||
          !sendBatch
        ) {
          retire();
          return;
        }
        if (ciWake) {
          const owner = selectCiWakeOwner(
            deps.config.dataDir,
            projectId,
            ciWake.pr,
            listSessions(deps.config.dataDir),
          );
          if (
            trigger.event !== GITHUB_CI_PASSED_EVENT ||
            !ciRouteOpen({ projectId, triggerId, sourceId: trigger.source }, ciWake) ||
            owner?.id !== destination.sessionId ||
            !allowsSend(owner, triggerId) ||
            !allowsCiWakeHead(
              deps.config.dataDir,
              projectId,
              trigger.source,
              owner.id,
              ciWake.pr,
              ciWake.head,
            )
          ) {
            retire();
            return;
          }
        }
        const cached = pendingBatches.get(queueKey);
        const queue = readTriggerQueue(queueKey);
        if (!queue) return;
        let persisted = queue.get(queueKey);
        if (ciWake && persisted?.batch.sessionId === destination.sessionId) {
          if (!cached || cached.workId !== persisted.workId) restorePendingBatches([persisted]);
          retire();
          return;
        }
        if (ciWake && persisted?.claim && persisted.claim.submission?.phase !== "preparing") {
          if (claimIsActive(persisted.routeFingerprint ?? "", persisted.claim)) {
            retire();
            return;
          }
          const settled = settleClaim(persisted);
          if (settled === undefined) return;
          if (settled === null) {
            if (cached) clearBatch(queueKey, cached, { deletePersisted: false });
            retire();
            return;
          }
          persisted = settled;
        }
        if (cached && !persisted) {
          clearBatch(queueKey, cached, { deletePersisted: false });
        } else if (!ciWake && persisted && (!cached || persisted.workId !== cached.workId)) {
          restorePendingBatches([persisted]);
          return;
        }
        const routeLeaseId = leaseForRoute(routeFingerprint, route);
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
          if (ciWake) retireCiRoute({ ...entry, sourceId: trigger.source });
          retire();
          return;
        }
        const ownedClaim =
          !ciWake && persisted?.claim && claimIsActive(routeFingerprint, persisted.claim);
        // A legacy claim can only be retired as a whole. Preserve the new
        // event by settling the old generation before merging into it.
        if (
          !ciWake &&
          persisted?.claim &&
          !ownedClaim &&
          persisted.claim.submission?.phase !== "submitting"
        ) {
          const recovered = settleClaim(persisted);
          if (recovered === undefined) return;
          if (recovered === null && cached)
            clearBatch(queueKey, cached, { deletePersisted: false });
          persisted = recovered ?? undefined;
        }
        merged = !ciWake && pendingBatches.has(queueKey);
        const prior = merged ? pendingBatches.get(queueKey) : undefined;
        const authoritativeBatch = merged && persisted ? restoreSendBatch(persisted.batch) : null;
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
          trigger.event,
          trigger.send.prompt,
          sendBatch,
          { routeFingerprint, destination, routeLeaseId },
        );
        if (ciWake && persisted) {
          candidate.revision = (persisted.revision ?? 0) + 1;
          candidate.retryAccounting = reconcileRetryAccounting(
            candidate.batch,
            persisted.retryAccounting ?? [],
          );
        } else if (merged) {
          candidate.revision += 1;
        }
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
          ...(!ciWake && persisted?.claim ? { claim: persisted.claim } : {}),
          ...(persisted?.suppressedHoldAt !== undefined
            ? { suppressedHoldAt: persisted.suppressedHoldAt }
            : {}),
        };
        if (persisted) {
          if (
            !updatePendingSendBatchConditional(
              deps.config.dataDir,
              {
                workId: persisted.workId ?? candidate.workId,
                revision: persisted.revision ?? 0,
                ...(persisted.claim ? { claimId: persisted.claim.claimId } : {}),
              },
              record,
            )
          )
            return;
        } else if (ciWake) {
          if (!recordPendingSendBatch(deps.config.dataDir, record, { ifAbsent: true })) return;
        } else {
          recordPendingSendBatch(deps.config.dataDir, record);
        }
        if (ciWake && persisted) {
          interruptedKeys.delete(queueKey);
          ciProofRetryAt.delete(queueKey);
        }
        pendingBatches.set(queueKey, candidate);
        retire();
        // Coalesce duplicate items into a valid submitting claim before
        // retiring its attempted cohort. New fingerprints keep their budgets.
        if (record.claim && !ownedClaim && !sendAdmissions.has(queueKey)) {
          const recovered = settleClaim(record);
          if (recovered === null) clearBatch(queueKey, candidate, { deletePersisted: false });
          if (!recovered || !syncBatch(candidate, recovered)) return;
        }
        batch = candidate;
        return ownedClaim;
      })
      .catch((error: unknown) => {
        logger.warn(
          `[trigger:${projectId}/${triggerId}] failed to admit ${queueKey}: ${String(error)}`,
        );
      })
      .finally(() => {
        admissionQueued.delete(queueKey);
        if (sendAdmissions.get(queueKey)?.[0] !== entry) scheduleAdmission(queueKey);
        stopFlushIfIdle();
      });
    if (!batch || !trigger || !sendBatch) return;
    const eventName = trigger.event;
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
    if (storageOnly || (!automationReady && !(await deps.activation)) || isStopped()) return;
    scheduleFlushLoop();
    if (activeClaim) return;

    const session = await loadSessionOrClear(queueKey, batch);
    if (!session || isStopped()) return;
    // Revision 1 is a new batch; a merge bumps it, and adds no second timer.
    if (batch.revision === 1 && sendBatch.interactive) {
      scheduleInteractiveFlush(queueKey, batch, session);
    }
    if (sendAdmissions.has(queueKey)) return;

    // Same shed-pause exemption as flushPending: a memory_shed session is
    // deferred, not dropped.
    if (dropsQueuedSend(session)) {
      if (ciWake) return;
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

    if (!allowsSend(session, triggerId)) {
      if (ciWake) return;
      if (clearBatch(queueKey, batch)) logPermissionDrop(batch, session);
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

  const scheduleAdmission = (queueKey: string): void => {
    const entry = sendAdmissions.get(queueKey)?.[0];
    if (!entry || stopped || admissionQueued.has(queueKey)) return;
    admissionQueued.add(queueKey);
    const task = handleSendEvent(queueKey, entry);
    inFlight.add(task);
    void task.then(
      () => inFlight.delete(task),
      (error: unknown) => {
        inFlight.delete(task);
        logger.warn(`[trigger] send admission follow-up failed for ${queueKey}: ${String(error)}`);
      },
    );
  };

  const stageSend = (queueKey: string, entry: StagedSend): void => {
    const staged = sendAdmissions.get(queueKey) ?? [];
    staged.push(entry);
    sendAdmissions.set(queueKey, staged);
    scheduleAdmission(queueKey);
    scheduleFlushLoop();
  };

  const reconcileCiWakes = (): void => {
    if (stopped || !automationReady) return;
    ciReconcilePending = false;
    let sessions: ReturnType<typeof listSessions> | undefined;
    let queue: ReturnType<typeof readPendingSendBatches> | undefined;
    const reconcileSource = (projectId: string, sourceId: string): void => {
      for (const [key, ready] of readGitHubCiHeads(deps.config.dataDir, projectId, sourceId)) {
        if (!ready || typeof ready === "string") continue;
        for (const triggerId of ready.routes) {
          const project = deps.config.projects[projectId];
          const trigger = project?.triggers[triggerId];
          if (
            !trigger ||
            !isSendTrigger(trigger) ||
            trigger.event !== GITHUB_CI_PASSED_EVENT ||
            trigger.source !== sourceId ||
            project.sources[sourceId]?.type !== "github"
          ) {
            retireGitHubCiRoute(deps.config.dataDir, projectId, sourceId, key, triggerId);
            continue;
          }
          ciReconcilePending = true;
          const queueKey = githubCiQueueKey(projectId, sourceId, triggerId, key);
          if (sendAdmissions.has(queueKey)) continue;
          sessions ??= listSessions(deps.config.dataDir);
          const owner = selectCiWakeOwner(deps.config.dataDir, projectId, ready, sessions);
          if (
            !owner ||
            !allowsSend(owner, triggerId) ||
            !allowsCiWakeHead(deps.config.dataDir, projectId, sourceId, owner.id, ready, ready.head)
          )
            continue;
          queue ??= readPendingSendBatches(deps.config.dataDir, { strict: true });
          const existing = queue.get(queueKey);
          if (existing?.batch.sessionId === owner.id) continue;
          if (
            existing?.claim &&
            existing.claim.submission?.phase !== "preparing" &&
            claimIsActive(existing.routeFingerprint ?? "", existing.claim)
          )
            continue;
          const destination = { kind: "session" as const, sessionId: owner.id };
          const route = buildAutoPingRoute(deps.config, projectId, triggerId, trigger, destination);
          if (!route) continue;
          stageSend(queueKey, {
            projectId,
            triggerId,
            routeFingerprint: autoPingRouteFingerprint(route),
            batch: {
              kind: "review",
              providerId: "github",
              projectId,
              sourceId,
              sessionId: owner.id,
              prUrl: ready.prUrl,
              prNumber: ready.prNumber,
              prTitle: ready.prTitle,
              repo: ready.repo,
              signals: [githubCiPassedSignal(ready)],
            },
          });
        }
      }
    };
    try {
      if (ciRestorePending.size > 0) {
        queue = readPendingSendBatches(deps.config.dataDir, { strict: true });
        for (const queueKey of [...ciRestorePending]) {
          ciRestorePending.delete(queueKey);
          const record = queue.get(queueKey);
          if (record) restorePendingBatches([record]);
        }
        ciReconcilePending = ciRestorePending.size > 0;
      }
      const sources = listGitHubCiSources(deps.config.dataDir, (projectId, error) => {
        ciReconcilePending = true;
        logger.warn(`[trigger:${projectId}] failed to list CI wake sources: ${String(error)}`);
      });
      for (const { projectId, sourceId } of sources) {
        try {
          reconcileSource(projectId, sourceId);
        } catch (error) {
          ciReconcilePending = true;
          logger.warn(
            `[trigger:${projectId}/${sourceId}] failed to reconcile CI wakes: ${String(error)}`,
          );
        }
      }
    } catch (error) {
      ciReconcilePending = true;
      logger.warn(`[trigger] failed to reconcile CI wakes: ${String(error)}`);
    }
    scheduleFlushLoop();
  };

  const restorePendingBatches = (records: Iterable<StoredPendingSendBatch>): void => {
    const deferCiRestore = (record: StoredPendingSendBatch, error?: unknown): void => {
      ciRestorePending.add(record.queueKey);
      ciReconcilePending = true;
      if (error)
        logger.warn(`[trigger] could not restore CI wake ${record.queueKey}: ${String(error)}`);
    };
    const remove = (record: StoredPendingSendBatch): void => {
      try {
        retireCiRoute(record);
        if (record.workId) {
          if (
            !deletePendingSendBatchConditional(deps.config.dataDir, {
              workId: record.workId,
              ...(record.revision !== undefined ? { revision: record.revision } : {}),
            })
          )
            return;
        } else {
          deletePendingSendBatch(deps.config.dataDir, record.queueKey);
        }
      } catch (error) {
        if (!githubCiWakeFromBatch(record.batch)) throw error;
        deferCiRestore(record, error);
        return;
      }
      if (record.workId && record.claim) {
        rejectedSends.delete(rejectionKey(record.workId, record.claim.claimId));
      }
    };
    for (const record of records) {
      const project = deps.config.projects[record.projectId];
      const trigger = project?.triggers[record.triggerId];
      const sendTrigger =
        trigger && isSendTrigger(trigger) && trigger.source === record.sourceId ? trigger : null;
      const ciWake = githubCiWakeFromBatch(record.batch);
      if (ciWake) {
        if (!automationReady) {
          deferCiRestore(record);
          continue;
        }
        try {
          if (sendTrigger?.event !== GITHUB_CI_PASSED_EVENT || !ciRouteOpen(record, ciWake)) {
            remove(record);
            continue;
          }
        } catch (error) {
          deferCiRestore(record, error);
          continue;
        }
      }
      const stored = sendTrigger ? restoreSendBatch(record.batch) : null;
      // The current trigger's label filter applies to queued items too: a config narrowed
      // since they were queued must not deliver an excluded label.
      const batch =
        sendTrigger && stored ? restoreSendBatch(record.batch, sendTrigger.labels) : null;
      if (sendTrigger && stored && !batch) {
        remove(record);
        continue;
      }
      const narrowed =
        batch !== null &&
        stored !== null &&
        batch.retryItems().length !== stored.retryItems().length;

      if (!sendTrigger || !batch) {
        const reason = sendTrigger ? "invalid_payload" : "trigger_missing_or_changed";
        remove(record);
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
        remove(record);
        continue;
      }
      const routeFingerprint = autoPingRouteFingerprint(route);
      if (record.routeFingerprint !== undefined && record.routeFingerprint !== routeFingerprint) {
        remove(record);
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
      const { autoPing: _legacyAutoPing, ...current } = record as StoredPendingSendBatch & {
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
  };

  const reloadPendingBatches = (): boolean => {
    const persisted = readTriggerQueue("restore");
    if (!persisted) return false;
    try {
      restorePendingBatches(persisted.values());
      restorePending = false;
      return true;
    } catch (error) {
      logger.warn(`[trigger] failed to restore pending sends: ${String(error)}`);
      return false;
    }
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
  reconcileCiWakes();
  for (const queueKey of sendAdmissions.keys()) scheduleAdmission(queueKey);
  scheduleFlushLoop();

  unsubscribers.push(
    deps.bus.subscribe((event) => {
      if (event.name === GITHUB_CI_PASSED_EVENT) reconcileCiWakes();
    }),
  );
  for (const [projectId, project] of Object.entries(deps.config.projects)) {
    for (const [triggerId, trigger] of Object.entries(project.triggers)) {
      if (trigger.event === GITHUB_CI_PASSED_EVENT) continue;
      const source = project.sources[trigger.source];
      if (!source) continue;
      const parseSendBatch = createSendBatchParser(
        source.type,
        projectId,
        trigger.source,
        "send" in trigger ? trigger.send.prompt : undefined,
        "send" in trigger ? trigger.labels : undefined,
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
          const route = buildAutoPingRoute(deps.config, projectId, triggerId, trigger, {
            kind: "session",
            sessionId: sendBatch.sessionId,
          });
          if (!route) return;
          const queueKey = createQueueKey(projectId, triggerId, sendBatch.sessionId);
          stageSend(queueKey, {
            projectId,
            triggerId,
            routeFingerprint: autoPingRouteFingerprint(route),
            batch: sendBatch.serialize(),
          });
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

  const startExecution = (): void => {
    if (stopped) return;
    automationReady = true;
    reconcileCiWakes();
    for (const work of pendingSpawns.values()) enqueue(spawnQueueKey(work), () => flushSpawn(work));
    if (autoCloseChecks.length === 0) return;
    const checkAutoClose = (): void => {
      if (stopped) return;
      for (const check of autoCloseChecks) check();
    };
    checkAutoClose();
    autoCloseTimer = setInterval(checkAutoClose, WORK_ITEM_AUTO_COMPLETE_CHECK_INTERVAL_MS);
  };
  if (deps.activation) {
    void deps.activation.then((active) => {
      if (active) startExecution();
    });
  } else {
    startExecution();
  }

  const drainRejections = async (): Promise<void> => {
    await Promise.allSettled(
      [...rejectedSends.values()].map((rejection) =>
        autoPing.withRouteLock(rejection.routeFingerprint, async () => {
          if (sendAdmissions.has(rejection.queueKey)) return;
          if (restorePending && !reloadPendingBatches()) return;
          const record = readQueuedBatch(rejection.queueKey, rejection.workId);
          if (
            record?.claim?.claimId === rejection.claimId &&
            rejectedSends.has(rejectionKey(rejection.workId, rejection.claimId))
          ) {
            // Enter has already failed. The route lock serializes settlement
            // even if the rejecting controller still holds its route lease.
            settleClaim(record);
          }
        }),
      ),
    );
  };

  const drainStagedAdmissions = async (): Promise<void> => {
    await Promise.allSettled(
      [...sendAdmissions.keys()].map(async (queueKey) => {
        let entry = sendAdmissions.get(queueKey)?.[0];
        while (entry) {
          await handleSendEvent(queueKey, entry, true);
          const next = sendAdmissions.get(queueKey)?.[0];
          if (next === entry) break;
          entry = next;
        }
      }),
    );
  };

  return {
    nudgeSession(sessionId: string): void {
      if (stopped) return;
      if (ciReconcilePending) reconcileCiWakes();
      for (const [queueKey, batch] of pendingBatches) {
        if (batch.batch.sessionId === sessionId)
          enqueue(queueKey, () => flushPending(queueKey, batch));
      }
    },
    stop(options): Promise<void> {
      if (stopPromise) return stopPromise;
      stopped = true;
      ciProofAbort.abort();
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

      stopPromise = (async () => {
        const draining = [...inFlight];
        if (options?.drainAdmissions) {
          draining.push(drainRejections(), drainStagedAdmissions());
        }
        if (draining.length > 0) await Promise.allSettled(draining);
        if (options?.drainAdmissions) {
          await drainStagedAdmissions();
          await drainRejections();
        }
        for (const [queueKey, batch] of pendingBatches) {
          clearBatch(queueKey, batch, { deletePersisted: false });
        }
        for (const leaseId of routeLeases.values()) autoPing.releaseRoute(leaseId);
        routeLeases.clear();
      })();
      return stopPromise;
    },
  };
}
