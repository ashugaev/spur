import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { authSessionSchema } from "./auth-proxy.js";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isCursorDeliveryId } from "./agents/cursor-submit-ack.js";
import { appendEventLog } from "./event-log.js";
import { parseConsent, type InterfaceConsent } from "./review-interface-consent.js";
import {
  isSessionState,
  isTerminalSessionStatus,
  SESSION_STATUSES,
  AUTH_CHANGE_PING_MAX_ATTEMPTS,
  AUTOMATIC_REMINDER_MAX_ATTEMPTS,
  DELIVERY_MAX_ATTEMPTS,
  type AvailableBacklogItem,
  type PersistedPendingBatch,
  type PersistedSpawnWork,
  type ReviewProviderId,
  type ReviewSignal,
  type ReviewSnapshot,
  type RuntimeLogCursorState,
  type SessionQueuedMessagesState,
  type FinalQuestionAnswerBinding,
  type SubmitAckBaseline,
  type ServiceInstanceRecord,
  type ServiceSourceState,
  type SessionPipelineState,
  type SessionRecord,
  type RuntimeRecoveryRecord,
  type SessionTokenUsageRecord,
  type SessionStateSubscription,
  type SendBatchRetryEntry,
  type SidecarProcessIdentity,
  type TaskDispatchReceipt,
  type TelegramBinding,
  type TelegramChoice,
  type TelegramMessageOwner,
  type TelegramReplyTarget,
  type TelegramRouteSnapshot,
  type TelegramTopicAllocation,
  type TodoHoldWakeState,
  type TokenUsageTotals,
  type WorkItemLifecycleRecord,
  type WorkItemLifecycleState,
} from "./types.js";
import { normalizeSessionPrBinding, parseSessionPrBinding } from "./session-pr.js";
import { normalizeWorkspaceReuse, workspaceIdOf } from "./session-desk.js";
import { sessionJournalEdge, writeSessionWithJournalEdge } from "./session-journal-edges.js";
import {
  isSessionRecordPathPart,
  lstatPresent,
  SESSION_RECORD_WRITE_WAIT_MS,
  SessionRecordBusyError,
  withSessionRecordLock,
} from "./session-record-lock.js";
import { TASK_ID_PATTERN } from "./task-id.js";
import { TASK_DISPATCH_BIRTH_PREFIX } from "./task-queue-store.js";
import { aggregateTokenUsage } from "./token-usage.js";
import { normalizePreflightTotals } from "./preflight-usage-store.js";
import { parseArtifactRelativePath } from "./session-artifacts.js";
import { parseSpawnOverrides } from "./spawn-overrides.js";
import { isTaskStatusRevision, normalizeTaskStatus } from "./task-status.js";

export function sessionFilePath(dataDir: string, projectId: string, sessionId: string): string {
  return join(dataDir, "sessions", projectId, `${sessionId}.json`);
}

// Existence only: never reads, so no index or legacy-rewrite writes and no throw on a corrupt record.
export function sessionRecordExists(
  dataDir: string,
  projectId: string,
  sessionId: string,
): boolean {
  return existsSync(sessionFilePath(dataDir, projectId, sessionId));
}

function sessionIndexFilePath(dataDir: string): string {
  return join(dataDir, "sessions", ".index.json");
}

// dataDir/sessions-archive/ is a sibling of dataDir/sessions/, never nested
// inside it — findSessionFilePath's readdir of dataDir/sessions/ and
// listSessions' scan of the same dir must never see archived records.
function archivedSessionFilePath(dataDir: string, projectId: string, sessionId: string): string {
  return join(dataDir, "sessions-archive", projectId, `${sessionId}.json`);
}

function sessionShardDir(dataDir: string, sessionId: string): string {
  return join(dataDir, "sessions", sessionId);
}

function archivedSessionShardDir(dataDir: string, projectId: string, sessionId: string): string {
  return join(dataDir, "sessions-archive", projectId, sessionId);
}

function reviewSnapshotDir(
  dataDir: string,
  providerId: ReviewProviderId,
  projectId: string,
  sourceId: string,
): string {
  return join(dataDir, "source-state", providerId, projectId, sourceId);
}

function workItemRegistryFilePath(dataDir: string, projectId: string, sourceId: string): string {
  return join(dataDir, "source-state", "github-work-items", projectId, `${sourceId}.json`);
}

export function scriptSourceStateDir(dataDir: string, projectId: string, sourceId: string): string {
  return join(dataDir, "source-state", "script", projectId, sourceId);
}

function availableBacklogFilePath(dataDir: string, projectId: string, backlogId: string): string {
  return join(dataDir, "source-state", "available-backlog", projectId, `${backlogId}.json`);
}

function commentSeenRegistryFilePath(dataDir: string, projectId: string, sourceId: string): string {
  return join(dataDir, "source-state", "github-comment-seen", projectId, `${sourceId}.json`);
}

function ignoredGitHubFeedbackDir(dataDir: string, projectId: string, sourceId: string): string {
  return join(dataDir, "source-state", "github-ignored-feedback", projectId, sourceId);
}

function ignoredGitHubFeedbackFilePath(
  dataDir: string,
  projectId: string,
  sourceId: string,
  sessionId: string,
): string {
  return join(ignoredGitHubFeedbackDir(dataDir, projectId, sourceId), `${sessionId}.json`);
}

function reviewPaginationFilePath(dataDir: string, projectId: string, sourceId: string): string {
  return join(dataDir, "source-state", "github-review-pagination", projectId, `${sourceId}.json`);
}

function githubCiHeadsFilePath(dataDir: string, projectId: string, sourceId: string): string {
  return join(dataDir, "source-state", "github-ci-heads", projectId, `${sourceId}.json`);
}

function lifecycleBaselineRegistryFilePath(
  dataDir: string,
  projectId: string,
  sourceId: string,
): string {
  return join(dataDir, "source-state", "github-lifecycle-baselined", projectId, `${sourceId}.json`);
}

function workItemLifecycleFilePath(dataDir: string, projectId: string, sourceId: string): string {
  return join(dataDir, "source-state", "work-item-lifecycle", projectId, `${sourceId}.json`);
}

function githubPollDisabledFilePath(dataDir: string, projectId: string, sourceId: string): string {
  return join(dataDir, "source-state", "github-poll-disabled", projectId, `${sourceId}.json`);
}

// A single shared file, not one file per queueKey: queueKeys contain colons
// (`projectId:triggerId:sessionId`), which aren't filename-safe.
function pendingSendBatchesFilePath(dataDir: string): string {
  return join(dataDir, "pending-send-batches.json");
}

function serviceInstanceDir(dataDir: string, sessionId: string): string {
  return join(dataDir, "services", sessionId);
}

function serviceInstanceFilePath(dataDir: string, sessionId: string, serviceId: string): string {
  return join(serviceInstanceDir(dataDir, sessionId), `${serviceId}.json`);
}

function serviceSourceStateDir(dataDir: string, projectId: string, sourceId: string): string {
  return join(dataDir, "source-state", "service", projectId, sourceId);
}

function telegramBindingFilePath(dataDir: string, projectId: string, sourceId: string): string {
  return join(dataDir, "source-state", "telegram", projectId, `${sourceId}.json`);
}

function telegramChoiceFilePath(dataDir: string, projectId: string, sourceId: string): string {
  return join(dataDir, "source-state", "telegram", projectId, "choices", `${sourceId}.json`);
}

function telegramMessageFilePath(dataDir: string, projectId: string, sourceId: string): string {
  return join(dataDir, "source-state", "telegram", projectId, "messages", `${sourceId}.json`);
}

function telegramReplyTargetDir(dataDir: string, legacy = false): string {
  return legacy
    ? join(dataDir, "source-state", "telegram", "reply-targets")
    : join(dataDir, "source-state", "telegram-reply-targets");
}

function telegramReplyTargetFilePath(dataDir: string, sessionId: string, legacy = false): string {
  return join(telegramReplyTargetDir(dataDir, legacy), `${encodeURIComponent(sessionId)}.json`);
}

function telegramAllocationFilePath(dataDir: string, sessionId: string): string {
  return join(
    dataDir,
    "source-state",
    "telegram-topic-allocations",
    `${encodeURIComponent(sessionId)}.json`,
  );
}

type TelegramAllocationIdentity = Pick<TelegramTopicAllocation, "sessionId" | "attemptId">;
type TelegramAllocationOutcome = "published" | "committed" | "rejected" | "deleted";
type TelegramHandoffAllocation = TelegramAllocationIdentity & {
  outcome?: TelegramAllocationOutcome;
};

const telegramOutcomePhase = {
  published: "allocated",
  committed: "allocated",
  rejected: "creating",
  deleted: "cleanup_pending",
} as const;

function telegramHandoffAllocationPath(dataDir: string, predecessorId: string): string {
  return join(
    dataDir,
    "source-state",
    "telegram-handoff-allocations",
    `${encodeURIComponent(predecessorId)}.json`,
  );
}

export function readTelegramHandoffAllocation(
  dataDir: string,
  predecessorId: string,
): TelegramHandoffAllocation | null {
  const path = telegramHandoffAllocationPath(dataDir, predecessorId);
  if (!existsSync(path)) return null;
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    throw new Error(
      "Unreadable Telegram handoff allocation; reconcile retained attempt before retry",
    );
  }
  if (
    isRecord(value) &&
    typeof value.sessionId === "string" &&
    value.sessionId.length > 0 &&
    value.sessionId !== predecessorId &&
    typeof value.attemptId === "string" &&
    value.attemptId.length > 0 &&
    (value.outcome === undefined ||
      value.outcome === "published" ||
      value.outcome === "committed" ||
      value.outcome === "rejected" ||
      value.outcome === "deleted")
  ) {
    return {
      sessionId: value.sessionId,
      attemptId: value.attemptId,
      ...(value.outcome === undefined ? {} : { outcome: value.outcome }),
    };
  }
  throw new Error("Invalid Telegram handoff allocation; reconcile retained attempt before retry");
}

export function readTelegramHandoffForSuccessor(
  dataDir: string,
  sessionId: string,
): { predecessorId: string; fence: TelegramHandoffAllocation } | null {
  const dir = dirname(telegramHandoffAllocationPath(dataDir, sessionId));
  if (!existsSync(dir)) return null;
  for (const entry of readdirSync(dir)) {
    if (!entry.endsWith(".json")) continue;
    try {
      const predecessorId = decodeURIComponent(entry.slice(0, -5));
      const fence = readTelegramHandoffAllocation(dataDir, predecessorId);
      if (fence?.sessionId === sessionId) return { predecessorId, fence };
    } catch {
      // Unreadable records are still rejected by their predecessor's direct lookup.
    }
  }
  return null;
}

export function writeTelegramHandoffAllocation(
  dataDir: string,
  predecessorId: string,
  { sessionId, attemptId }: TelegramAllocationIdentity,
): void {
  writePrivateJsonFile(telegramHandoffAllocationPath(dataDir, predecessorId), {
    sessionId,
    attemptId,
  });
}

function sameTelegramAllocation(
  left: TelegramAllocationIdentity,
  right: TelegramAllocationIdentity,
): boolean {
  return left.sessionId === right.sessionId && left.attemptId === right.attemptId;
}

export function reconcileTelegramHandoffAllocation(
  dataDir: string,
  predecessorId: string,
  expected: TelegramAllocationIdentity,
): boolean {
  const fence = readTelegramHandoffAllocation(dataDir, predecessorId);
  if (!fence?.outcome || fence.outcome === "published" || !sameTelegramAllocation(fence, expected))
    return false;
  const pending = readTelegramAllocation(dataDir, fence.sessionId);
  if (pending) {
    if (
      !sameTelegramAllocation(fence, pending) ||
      pending.handoffSourceId !== predecessorId ||
      pending.phase !== telegramOutcomePhase[fence.outcome]
    )
      return false;
    deleteTelegramAllocation(dataDir, pending.sessionId);
  }
  rmSync(telegramHandoffAllocationPath(dataDir, predecessorId), { force: true });
  return true;
}

export function finishTelegramAllocation(
  dataDir: string,
  allocation: TelegramTopicAllocation,
  outcome: TelegramAllocationOutcome,
): void {
  const predecessorId = allocation.handoffSourceId;
  if (!predecessorId) {
    deleteTelegramAllocation(dataDir, allocation.sessionId);
    return;
  }
  const fence = readTelegramHandoffAllocation(dataDir, predecessorId);
  const pending = readTelegramAllocation(dataDir, allocation.sessionId);
  if (
    !fence ||
    !sameTelegramAllocation(fence, allocation) ||
    (outcome === "committed" && fence.outcome !== "published") ||
    (fence.outcome !== undefined &&
      !(fence.outcome === "published" && (outcome === "committed" || outcome === "deleted"))) ||
    !pending ||
    !sameTelegramAllocation(pending, allocation) ||
    pending.handoffSourceId !== predecessorId ||
    pending.phase !== telegramOutcomePhase[outcome]
  )
    throw new Error("Telegram handoff allocation changed before settlement");
  // Keep the outcome on the predecessor until both records can be retired.
  writePrivateJsonFile(telegramHandoffAllocationPath(dataDir, predecessorId), {
    ...fence,
    outcome,
  });
  // Native setup and handoff finalization can still fail after publication.
  // Keep the exact allocation until success commits or a strict delete settles.
  if (outcome === "published") return;
  deleteTelegramAllocation(dataDir, allocation.sessionId);
  rmSync(telegramHandoffAllocationPath(dataDir, predecessorId), { force: true });
}

function isTelegramRouteSnapshot(value: unknown): value is TelegramRouteSnapshot {
  if (typeof value !== "object" || value === null) return false;
  const route = value as Partial<TelegramRouteSnapshot>;
  return (
    typeof route.projectId === "string" &&
    route.projectId.length > 0 &&
    typeof route.sourceId === "string" &&
    route.sourceId.length > 0 &&
    typeof route.chatId === "number" &&
    Number.isSafeInteger(route.chatId) &&
    route.chatId < 0 &&
    typeof route.credentialHash === "string" &&
    /^[a-f0-9]{64}$/.test(route.credentialHash) &&
    (route.provenance === "retained" || route.provenance === "default")
  );
}

export function readTelegramAllocation(
  dataDir: string,
  sessionId: string,
): TelegramTopicAllocation | null {
  const path = telegramAllocationFilePath(dataDir, sessionId);
  if (!existsSync(path)) return null;
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    throw new Error("Unreadable Telegram allocation; reconcile retained attempt before retry");
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Partial<TelegramTopicAllocation>;
    if (
      record.sessionId === sessionId &&
      typeof record.attemptId === "string" &&
      record.attemptId.length > 0 &&
      (record.handoffSourceId === undefined ||
        (typeof record.handoffSourceId === "string" &&
          record.handoffSourceId.length > 0 &&
          record.handoffSourceId !== sessionId)) &&
      isTelegramRouteSnapshot(record.route)
    ) {
      const identity = {
        sessionId,
        attemptId: record.attemptId,
        ...(record.handoffSourceId ? { handoffSourceId: record.handoffSourceId } : {}),
        route: record.route,
      };
      if (record.phase === "creating" || record.phase === "unknown") {
        const notices: unknown = (record as { fallbackNotices?: unknown }).fallbackNotices;
        if (notices === undefined) return { ...identity, phase: record.phase };
        if (Array.isArray(notices) && notices.every((key) => typeof key === "string")) {
          return { ...identity, phase: record.phase, fallbackNotices: notices };
        }
      }
      if (
        (record.phase === "allocated" || record.phase === "cleanup_pending") &&
        typeof record.messageThreadId === "number" &&
        Number.isSafeInteger(record.messageThreadId) &&
        record.messageThreadId > 1 &&
        typeof record.topicName === "string"
      ) {
        return {
          ...identity,
          phase: record.phase,
          messageThreadId: record.messageThreadId,
          topicName: record.topicName,
        };
      }
    }
  }
  throw new Error("Invalid Telegram allocation; reconcile retained attempt before retry");
}

export function writeTelegramAllocation(
  dataDir: string,
  allocation: TelegramTopicAllocation,
): void {
  writePrivateJsonFile(telegramAllocationFilePath(dataDir, allocation.sessionId), allocation);
}

export function deleteTelegramAllocation(dataDir: string, sessionId: string): void {
  rmSync(telegramAllocationFilePath(dataDir, sessionId), { force: true });
}

function runtimeLogCursorDir(dataDir: string, sessionId: string): string {
  return join(dataDir, "runtime-log-state", sessionId);
}

function runtimeLogCursorFilePath(dataDir: string, sessionId: string, key: string): string {
  return join(runtimeLogCursorDir(dataDir, sessionId), `${key}.json`);
}

function serviceSourceStateFilePath(
  dataDir: string,
  projectId: string,
  sourceId: string,
  sessionId: string,
): string {
  return join(serviceSourceStateDir(dataDir, projectId, sourceId), `${sessionId}.json`);
}

function reviewSnapshotFilePath(
  dataDir: string,
  providerId: ReviewProviderId,
  projectId: string,
  sourceId: string,
  sessionId: string,
): string {
  return join(reviewSnapshotDir(dataDir, providerId, projectId, sourceId), `${sessionId}.json`);
}

function githubMergeConflictRestoreFilePath(
  dataDir: string,
  projectId: string,
  sourceId: string,
  sessionId: string,
): string {
  return join(
    reviewSnapshotDir(dataDir, "github", projectId, sourceId),
    `${sessionId}.merge-conflict`,
  );
}

function hasLegacyPrSlotAlias(session: SessionRecord): boolean {
  return (
    session.slots?.links.some(
      (link) =>
        link.label === "github-pr" ||
        link.label === "github_pr" ||
        (link.label === "pr" && parseSessionPrBinding(link.url) !== null),
    ) ?? false
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

type PendingSendSubmission =
  | { phase: "preparing" }
  | {
      phase: "submitting";
      items: Pick<SendBatchRetryEntry, "itemKey" | "fingerprint">[];
      confirmed?: true;
    };

export type StoredPendingSendBatch = PersistedPendingBatch & {
  claim?: { submission?: PendingSendSubmission };
};

function isPendingSendSubmission(value: unknown): value is PendingSendSubmission {
  if (!isRecord(value)) return false;
  const items = value["items"];
  const confirmed = value["confirmed"];
  if (value["phase"] === "preparing") return items === undefined && confirmed === undefined;
  if (confirmed !== undefined && confirmed !== true) return false;
  if (value["phase"] !== "submitting" || !Array.isArray(items) || items.length === 0) {
    return false;
  }
  const keys = new Set<string>();
  for (const item of items as unknown[]) {
    if (
      !isRecord(item) ||
      typeof item["itemKey"] !== "string" ||
      item["itemKey"].length === 0 ||
      keys.has(item["itemKey"]) ||
      typeof item["fingerprint"] !== "string" ||
      !/^[a-f0-9]{64}$/.test(item["fingerprint"])
    )
      return false;
    keys.add(item["itemKey"]);
  }
  return true;
}

// Shallow guard only: the queue metadata (queueKey/projectId/triggerId/sourceId)
// plus a `batch.kind` check. Deep validation of the batch payload itself is
// `restoreSendBatch`'s job (send-batches.ts), not this module's.
function isPersistedPendingBatch(value: unknown): value is StoredPendingSendBatch {
  if (!isRecord(value)) return false;
  if (
    typeof value["queueKey"] !== "string" ||
    typeof value["projectId"] !== "string" ||
    typeof value["triggerId"] !== "string" ||
    typeof value["sourceId"] !== "string"
  ) {
    return false;
  }
  const batch = value["batch"];
  if (!isRecord(batch)) return false;
  const claim = value["claim"];
  if (
    claim !== undefined &&
    (!isRecord(claim) ||
      typeof claim["controllerId"] !== "string" ||
      typeof claim["routeLeaseId"] !== "string" ||
      typeof claim["claimId"] !== "string" ||
      typeof claim["claimedAt"] !== "string")
  )
    return false;
  const admissionCapRetryAt = value["admissionCapRetryAt"];
  if (
    admissionCapRetryAt !== undefined &&
    (typeof admissionCapRetryAt !== "number" ||
      !Number.isFinite(admissionCapRetryAt) ||
      admissionCapRetryAt <= 0)
  )
    return false;
  const admissionCapDenials = value["admissionCapDenials"];
  if (
    admissionCapDenials !== undefined &&
    (typeof admissionCapDenials !== "number" ||
      !Number.isInteger(admissionCapDenials) ||
      admissionCapDenials < 1 ||
      admissionCapDenials >= DELIVERY_MAX_ATTEMPTS)
  )
    return false;
  const accounting = value["retryAccounting"];
  if (
    accounting !== undefined &&
    (!Array.isArray(accounting) ||
      !accounting.every(
        (entry: unknown) =>
          isRecord(entry) &&
          typeof entry["itemKey"] === "string" &&
          typeof entry["fingerprint"] === "string" &&
          /^[a-f0-9]{64}$/.test(entry["fingerprint"]) &&
          typeof entry["deliveryAttempts"] === "number" &&
          Number.isInteger(entry["deliveryAttempts"]) &&
          entry["deliveryAttempts"] >= 0 &&
          entry["deliveryAttempts"] <= DELIVERY_MAX_ATTEMPTS &&
          typeof entry["nextAttemptAt"] === "number" &&
          Number.isFinite(entry["nextAttemptAt"]) &&
          entry["nextAttemptAt"] >= 0,
      ))
  )
    return false;
  return batch["kind"] === "review" || batch["kind"] === "service" || batch["kind"] === "telegram";
}

const SESSION_RECORD_STRING_FIELDS = [
  "id",
  "project",
  "agent",
  "prompt",
  "branch",
  "worktreePath",
  "tmuxSession",
  "launchCommand",
  "status",
  "createdAt",
  "updatedAt",
] as const;

function isSessionRecord(value: unknown): value is SessionRecord {
  return (
    isRecord(value) &&
    SESSION_RECORD_STRING_FIELDS.every((field) => typeof value[field] === "string") &&
    typeof value["worktree"] === "boolean"
  );
}

// A session file whose bytes are not valid JSON or lack the SessionRecord
// shape. Distinct from I/O failures so listSessions can skip exactly these.
class InvalidSessionMetadataError extends Error {}

// Distinguishes "file vanished between readdir and read" (a benign race with
// a concurrent GC archive) from every other read failure. listSessions skips
// an invalid record (bad JSON or shape) with one warn per file version;
// readSession throws; other I/O errors throw.
function isEnoent(error: unknown): boolean {
  return isRecord(error) && error["code"] === "ENOENT";
}

// readSessionFile wraps a readFileSync failure (including ENOENT) in a fresh
// Error with `cause: error`, so the original error code only survives on
// `cause`, never on the thrown error itself. Parse and shape failures throw
// InvalidSessionMetadataError instead.
function isEnoentCause(error: unknown): boolean {
  return isEnoent(error instanceof Error ? error.cause : undefined);
}

// Runs one per-entry fs read of a multi-entry scan: null when the entry
// vanished mid-scan (ENOENT), any other failure still throws.
function readUnlessVanished<T>(read: () => T): T | null {
  try {
    return read();
  } catch (error) {
    if (isEnoent(error)) return null;
    throw error;
  }
}

function readJsonNames(dir: string): string[] | null {
  return readUnlessVanished(() =>
    readdirSync(dir).filter((fileName) => fileName.endsWith(".json")),
  );
}

// Path -> "ino:mtimeMs:size" of the invalid file version last logged.
const loggedInvalidSessionFiles = new Map<string, string>();

function logInvalidSessionFile(dataDir: string, path: string, error: Error): void {
  const stat = statFingerprint(path);
  const version = stat ? `${stat.ino}:${stat.mtimeMs}:${stat.size}` : "gone";
  if (loggedInvalidSessionFiles.get(path) === version) return;
  loggedInvalidSessionFiles.set(path, version);
  try {
    appendEventLog(dataDir, {
      event: "session.record.invalid",
      level: "warn",
      path,
      message: error.message,
    });
  } catch {
    // Logging must never block listing.
  }
}

function pruneInvalidSessionLogEntries(rootDir: string, visited: Set<string>): void {
  const rootPrefix = rootDir + sep;
  for (const loggedPath of loggedInvalidSessionFiles.keys()) {
    if (loggedPath.startsWith(rootPrefix) && !visited.has(loggedPath)) {
      loggedInvalidSessionFiles.delete(loggedPath);
    }
  }
}

function tryReadSessionFile(
  dataDir: string,
  path: string,
  rewriteLegacy = true,
): SessionRecord | null {
  try {
    const record = rewriteLegacy
      ? readSessionFileCached(dataDir, path)
      : normalizeSessionRecord(readRawSessionFile(path));
    loggedInvalidSessionFiles.delete(path);
    return record;
  } catch (error) {
    if (isEnoentCause(error)) {
      return null;
    }
    if (error instanceof InvalidSessionMetadataError) {
      logInvalidSessionFile(dataDir, path, error);
      return null;
    }
    throw error;
  }
}

function readRawSessionFile(path: string, fd?: number): SessionRecord {
  let text: string;
  try {
    text = readFileSync(fd ?? path, "utf-8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid session metadata JSON at ${path}: ${message}`, {
      cause: error,
    });
  }
  let rawSession: unknown;
  try {
    rawSession = JSON.parse(text) as unknown;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new InvalidSessionMetadataError(`Invalid session metadata JSON at ${path}: ${message}`, {
      cause: error,
    });
  }
  if (!isSessionRecord(rawSession)) {
    throw new InvalidSessionMetadataError(`Invalid session metadata shape at ${path}`);
  }
  return rawSession;
}

function needsLegacyPrRewrite(raw: SessionRecord, normalized: SessionRecord): boolean {
  return (!raw.pr && Boolean(normalized.pr)) || hasLegacyPrSlotAlias(raw);
}

function readSessionFile(dataDir: string, path: string): SessionRecord {
  const raw = readRawSessionFile(path);
  const normalized = normalizeSessionRecord(raw);
  if (!needsLegacyPrRewrite(raw, normalized)) return normalized;

  // Derive the lock from the actual live/archive path, not possibly stale JSON.
  const key = { project: basename(dirname(path)), id: basename(path, ".json") };
  return withSessionRecordLock(dataDir, key, SESSION_RECORD_WRITE_WAIT_MS, () => {
    const current = readRawSessionFile(path);
    const fresh = normalizeSessionRecord(current);
    if (needsLegacyPrRewrite(current, fresh)) writeJsonFile(path, fresh);
    return fresh;
  });
}

// Uncached, listSessions() and readSession() re-parse session files on every
// call — on a fleet-sized data dir (thousands of files, single digit MB of
// JSON) that is every 2s dashboard-cache tick, and readSession runs inside
// per-session loops, so O(N²) parses per tick. Since
// writeJsonFile always renames a freshly created inode (never edits in
// place), (ino, mtimeMs, size) is an exact "this file's bytes are what we
// last read" fingerprint — cheaper and safer than an mtime-only key, which
// can't distinguish two writes landing in the same millisecond. The cache is
// internal to this module: no export changes, so callers and their tests are
// unaffected except that unchanged records are now the SAME object across
// calls and between listSessions() and readSession(): never mutate a
// returned record in place.
interface FileFingerprint {
  ino: number;
  mtimeMs: number;
  size: number;
}

interface CachedSessionFile extends FileFingerprint {
  record: SessionRecord;
}

const sessionFileCache = new Map<string, CachedSessionFile>();

interface CachedSessionIndex extends FileFingerprint {
  index: Readonly<Record<string, string>>;
}

// Keyed on sessionIndexFilePath(dataDir). The .index.json of a live fleet is
// hundreds of KB and every readSession() parses it, so the parsed AND filtered
// projection is cached together — a hit must rebuild nothing.
const sessionIndexCache = new Map<string, CachedSessionIndex>();

const EMPTY_INDEX: Readonly<Record<string, string>> = Object.freeze({});

/** Cap on pending inline-button choices kept per Telegram source. */
const MAX_TELEGRAM_CHOICES = 1000;

/** Cap on bot-message owners kept per Telegram source; oldest evicted first. */
const MAX_TELEGRAM_MESSAGES = 1000;

function statFingerprint(path: string): FileFingerprint | null {
  try {
    return statSync(path);
  } catch {
    return null;
  }
}

function sameFingerprint(a: FileFingerprint, b: FileFingerprint): boolean {
  return a.ino === b.ino && a.mtimeMs === b.mtimeMs && a.size === b.size;
}

function readSessionFileCached(dataDir: string, path: string, readOnly = false): SessionRecord {
  // File vanished (or was never there) between readdir and this stat. Fall
  // through to the raw read so the caller sees today's exact error.
  const preStat = statFingerprint(path);
  if (!preStat) {
    return readOnly
      ? normalizeSessionRecord(readRawSessionFile(path))
      : readSessionFile(dataDir, path);
  }

  const cached = sessionFileCache.get(path);
  if (cached && sameFingerprint(cached, preStat)) {
    return cached.record;
  }

  // Cleanup reads all projects and archived records. Keep misses out of the
  // shared full-record cache and leave any legacy repair to a normal reader.
  if (readOnly) return normalizeSessionRecord(readRawSessionFile(path));
  const record = readSessionFile(dataDir, path);

  // Cache keyed on the PRE-read fingerprint. writeJsonFile (the only writer
  // of session JSON) always writes to a tmp path and renameSync's it into
  // place, which always yields a new inode — so if readSessionFile's
  // legacy-PR self-heal rewrite (above) just fired, this entry's fingerprint
  // is already stale the instant it's stored: the NEXT call's pre-read stat
  // will miss it (new inode) and re-parse once, this time with no rewrite,
  // and settle into a fingerprint that matches going forward.
  sessionFileCache.set(path, {
    ino: preStat.ino,
    mtimeMs: preStat.mtimeMs,
    size: preStat.size,
    record,
  });
  return record;
}

function readServiceInstanceFile(path: string): ServiceInstanceRecord {
  return JSON.parse(readFileSync(path, "utf-8")) as ServiceInstanceRecord;
}

function readServiceSourceStateFile(path: string): ServiceSourceState {
  return JSON.parse(readFileSync(path, "utf-8")) as ServiceSourceState;
}

export function telegramBindingKey(chatId: number, messageThreadId?: number): string {
  return `${chatId}:${messageThreadId ?? "main"}`;
}

function readTelegramStateFile(path: string): { bindings?: unknown; lastUpdateId?: unknown } {
  return JSON.parse(readFileSync(path, "utf-8")) as {
    bindings?: unknown;
    lastUpdateId?: unknown;
  };
}

function isTelegramBinding(value: unknown): value is TelegramBinding {
  if (!value || typeof value !== "object") return false;
  const binding = value as Partial<TelegramBinding>;
  return (
    typeof binding.chatId === "number" &&
    Number.isInteger(binding.chatId) &&
    (binding.messageThreadId === undefined ||
      (typeof binding.messageThreadId === "number" && Number.isInteger(binding.messageThreadId))) &&
    typeof binding.sessionId === "string" &&
    binding.sessionId.trim().length > 0
  );
}

function isTelegramMessageOwner(value: unknown): value is TelegramMessageOwner {
  if (!value || typeof value !== "object") return false;
  const owner = value as Partial<TelegramMessageOwner>;
  return (
    typeof owner.chatId === "number" &&
    Number.isInteger(owner.chatId) &&
    typeof owner.messageId === "number" &&
    Number.isInteger(owner.messageId) &&
    typeof owner.sessionId === "string" &&
    owner.sessionId.length > 0 &&
    (owner.question === undefined || typeof owner.question === "string") &&
    (owner.generalRoute === undefined || isTelegramRouteSnapshot(owner.generalRoute))
  );
}

function isTelegramChoice(value: unknown): value is TelegramChoice {
  if (!value || typeof value !== "object") return false;
  const choice = value as Partial<TelegramChoice>;
  const purpose = (value as Record<string, unknown>).interfaceConsent;
  const menu = (value as Record<string, unknown>).menu;
  const voice = (value as Record<string, unknown>).voiceRetry;
  const bindings = [purpose, choice.requestId, menu, voice].filter((entry) => entry !== undefined);
  return (
    bindings.length <= 1 &&
    (voice === undefined ||
      (isRecord(voice) &&
        (voice.stage === "download" || voice.stage === "transcription") &&
        typeof voice.fileId === "string" &&
        voice.fileId.length > 0 &&
        typeof voice.messageId === "number" &&
        Number.isSafeInteger(voice.messageId) &&
        (voice.fileSize === undefined ||
          (typeof voice.fileSize === "number" && Number.isSafeInteger(voice.fileSize))))) &&
    (choice.requestId === undefined
      ? choice.questionIndex === undefined
      : typeof choice.requestId === "string" &&
        choice.requestId.length > 0 &&
        typeof choice.questionIndex === "number" &&
        Number.isSafeInteger(choice.questionIndex) &&
        choice.questionIndex >= 0) &&
    (menu === undefined ||
      (isRecord(menu) &&
        typeof menu.id === "string" &&
        menu.id.length > 0 &&
        typeof menu.optionIndex === "number" &&
        Number.isSafeInteger(menu.optionIndex) &&
        menu.optionIndex >= 0)) &&
    typeof choice.token === "string" &&
    choice.token.length > 0 &&
    typeof choice.offerId === "string" &&
    choice.offerId.length > 0 &&
    typeof choice.sessionId === "string" &&
    choice.sessionId.length > 0 &&
    typeof choice.chatId === "number" &&
    Number.isInteger(choice.chatId) &&
    (choice.messageThreadId === undefined ||
      (typeof choice.messageThreadId === "number" && Number.isInteger(choice.messageThreadId))) &&
    typeof choice.text === "string" &&
    typeof choice.value === "string" &&
    (purpose === undefined ||
      (isRecord(purpose) &&
        typeof purpose.challenge === "string" &&
        ["approved", "rejected", "revoked"].includes(String(purpose.decision)))) &&
    typeof choice.expiresAt === "string" &&
    !Number.isNaN(Date.parse(choice.expiresAt))
  );
}

function isTelegramReplyTarget(value: unknown): value is TelegramReplyTarget {
  if (!isTelegramBinding(value)) return false;
  const target = value as Partial<TelegramReplyTarget>;
  return (
    typeof target.projectId === "string" &&
    target.projectId.trim().length > 0 &&
    typeof target.sourceId === "string" &&
    target.sourceId.trim().length > 0 &&
    (target.statusMessageId === undefined ||
      (typeof target.statusMessageId === "number" && Number.isInteger(target.statusMessageId))) &&
    (target.topicName === undefined || typeof target.topicName === "string") &&
    (target.pendingTopicName === undefined || typeof target.pendingTopicName === "string") &&
    (target.lastPostedQuestion === undefined || typeof target.lastPostedQuestion === "string") &&
    (target.attemptedNotices === undefined ||
      (Array.isArray(target.attemptedNotices) &&
        target.attemptedNotices.every(
          (attempt: unknown) =>
            isRecord(attempt) &&
            (attempt.kind === "menu" || attempt.kind === "consent") &&
            typeof attempt.id === "string" &&
            attempt.id.length > 0,
        ))) &&
    (target.lastInboundAt === undefined || typeof target.lastInboundAt === "string") &&
    (target.lastReplyAt === undefined || typeof target.lastReplyAt === "string") &&
    typeof target.updatedAt === "string"
  );
}

function readRuntimeLogCursorFile(path: string): RuntimeLogCursorState {
  return JSON.parse(readFileSync(path, "utf-8")) as RuntimeLogCursorState;
}

function readSessionIndex(dataDir: string): Readonly<Record<string, string>> {
  const path = sessionIndexFilePath(dataDir);
  // One stat replaces the existsSync + read pair: it both proves the file is
  // there and carries the fingerprint the cache is keyed on.
  const stat = statFingerprint(path);
  if (!stat) {
    sessionIndexCache.delete(path);
    return EMPTY_INDEX;
  }

  const cached = sessionIndexCache.get(path);
  if (cached && sameFingerprint(cached, stat)) {
    return cached.index;
  }

  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as unknown;
    if (!isRecord(parsed)) {
      sessionIndexCache.delete(path);
      return EMPTY_INDEX;
    }
    const index = Object.fromEntries(
      Object.entries(parsed).filter(
        (entry): entry is [string, string] =>
          typeof entry[0] === "string" && typeof entry[1] === "string",
      ),
    );
    sessionIndexCache.set(path, {
      ino: stat.ino,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      index,
    });
    return index;
  } catch {
    // A corrupt or torn file is never cached: it must be retried, and the
    // caller must keep seeing an empty index until it parses again.
    sessionIndexCache.delete(path);
    return EMPTY_INDEX;
  }
}

function isAvailableBacklogItem(value: unknown): value is AvailableBacklogItem {
  if (!isRecord(value)) return false;
  return (
    typeof value["provider"] === "string" &&
    typeof value["projectId"] === "string" &&
    typeof value["backlogId"] === "string" &&
    typeof value["externalId"] === "string" &&
    typeof value["key"] === "string" &&
    typeof value["title"] === "string" &&
    typeof value["url"] === "string" &&
    typeof value["fetchedAt"] === "string" &&
    typeof value["position"] === "number"
  );
}

function readAvailableBacklogFile(path: string): Map<string, AvailableBacklogItem> {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as unknown;
    if (!isRecord(parsed) || !Array.isArray(parsed["items"])) return new Map();
    const result = new Map<string, AvailableBacklogItem>();
    parsed["items"].forEach((raw: unknown, index: number) => {
      const candidate =
        isRecord(raw) && typeof raw["position"] !== "number" ? { ...raw, position: index } : raw;
      if (isAvailableBacklogItem(candidate)) {
        result.set(candidate.externalId, candidate);
      }
    });
    return result;
  } catch {
    return new Map();
  }
}

// Sole writer of .index.json. Caches the object it wrote against the
// fingerprint of the tmp inode that carries those bytes, so a foreign writer
// landing on the destination afterwards reads as a mismatch, never as a hit.
function writeSessionIndexFile(dataDir: string, index: Readonly<Record<string, string>>): void {
  const path = sessionIndexFilePath(dataDir);
  const fingerprint = writeJsonFile(path, index);
  if (fingerprint) {
    sessionIndexCache.set(path, {
      ino: fingerprint.ino,
      mtimeMs: fingerprint.mtimeMs,
      size: fingerprint.size,
      index,
    });
  } else {
    sessionIndexCache.delete(path);
  }
}

function writeSessionIndexEntry(dataDir: string, sessionId: string, filePath: string): void {
  const index = readSessionIndex(dataDir);
  // Copy, never mutate: the object may be the one every other reader is holding.
  const next = { ...index, [sessionId]: relative(dataDir, filePath) };
  writeSessionIndexFile(dataDir, next);
}

function deleteSessionIndexEntry(dataDir: string, sessionId: string): void {
  const index = readSessionIndex(dataDir);
  if (!(sessionId in index)) {
    return;
  }
  const { [sessionId]: _removed, ...nextIndex } = index;
  writeSessionIndexFile(dataDir, nextIndex);
}

function readWorkItemLifecycleFile(path: string): Map<string, WorkItemLifecycleRecord> {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as unknown;
    if (!parsed || typeof parsed !== "object") return new Map();
    const records = (parsed as { records?: unknown }).records;
    if (!Array.isArray(records)) return new Map();
    const result = new Map<string, WorkItemLifecycleRecord>();
    for (const record of records) {
      if (!record || typeof record !== "object") continue;
      const raw = record as Record<string, unknown>;
      if (
        typeof raw.externalId !== "string" ||
        typeof raw.url !== "string" ||
        typeof raw.number !== "number" ||
        typeof raw.title !== "string" ||
        typeof raw.repo !== "string" ||
        typeof raw.createdAt !== "string"
      ) {
        continue;
      }
      const base = {
        externalId: raw.externalId,
        url: raw.url,
        number: raw.number,
        title: raw.title,
        repo: raw.repo,
        createdAt: raw.createdAt,
        // Either explicit false wins; absent/malformed legacy policy historically enables closing.
        autoClose: raw.autoClose !== false && raw.autoComplete !== false,
      };
      const state = isWorkItemLifecycleState(raw.state) ? raw.state : "running";
      if (state === "pending") {
        result.set(raw.externalId, {
          ...base,
          state,
          ...(typeof raw.spawnWorkId === "string" ? { spawnWorkId: raw.spawnWorkId } : {}),
        });
        continue;
      }
      if (state === "failed") {
        if (typeof raw.error !== "string") continue;
        result.set(raw.externalId, {
          ...base,
          state,
          error: raw.error,
          ...(raw.retryExhausted === true ? { retryExhausted: true } : {}),
        });
        continue;
      }
      if (typeof raw.sessionId !== "string") continue;
      if (state === "completed") {
        result.set(raw.externalId, {
          ...base,
          state,
          sessionId: raw.sessionId,
          completedAt: typeof raw.completedAt === "string" ? raw.completedAt : raw.createdAt,
        });
        continue;
      }
      result.set(raw.externalId, {
        ...base,
        state: "running",
        sessionId: raw.sessionId,
      });
    }
    return result;
  } catch {
    return new Map();
  }
}

function isWorkItemLifecycleState(value: unknown): value is WorkItemLifecycleState {
  return value === "pending" || value === "running" || value === "failed" || value === "completed";
}

function readPendingSendBatchesFile(
  path: string,
  strict = false,
): Map<string, StoredPendingSendBatch> {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as unknown;
    const records = isRecord(parsed) ? parsed["records"] : undefined;
    if (!Array.isArray(records)) {
      if (strict) throw new Error("Invalid pending send batches");
      return new Map();
    }
    const result = new Map<string, StoredPendingSendBatch>();
    for (const record of records) {
      if (!isPersistedPendingBatch(record)) {
        if (strict) throw new Error("Invalid pending send batch");
        continue;
      }
      if (strict && result.has(record.queueKey)) {
        throw new Error("Duplicate pending send batch key");
      }
      if (
        strict &&
        record.batch.kind === "telegram" &&
        (typeof record.batch.sessionId !== "string" || !record.batch.sessionId.trim())
      ) {
        throw new Error("Pending Telegram input has no session owner");
      }
      if (record.admissionCapRetryAt !== undefined && record.admissionCapDenials === undefined) {
        record.admissionCapDenials = 1;
      }
      if (record.claim && !isPendingSendSubmission(record.claim.submission)) {
        // Keep ownership even when an older or malformed marker says nothing about the write.
        delete record.claim.submission;
      }
      result.set(record.queueKey, record);
    }
    return result;
  } catch (error) {
    if (isRecord(error) && error["code"] === "ENOENT") return new Map();
    if (strict)
      throw new Error("Unreadable pending send state; repair it before reconciling topics", {
        cause: error,
      });
    return new Map();
  }
}

function findSessionFilePath(dataDir: string, sessionId: string): string | null {
  const indexedPath = readSessionIndex(dataDir)[sessionId];
  if (indexedPath) {
    const resolvedPath = join(dataDir, indexedPath);
    if (existsSync(resolvedPath)) {
      return resolvedPath;
    }
  }

  const rootDir = join(dataDir, "sessions");
  if (!existsSync(rootDir)) {
    if (indexedPath) {
      deleteSessionIndexEntry(dataDir, sessionId);
    }
    return null;
  }

  const fileName = `${sessionId}.json`;
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const path = join(rootDir, entry.name, fileName);
    if (existsSync(path)) {
      writeSessionIndexEntry(dataDir, sessionId, path);
      return path;
    }
  }

  if (indexedPath) {
    deleteSessionIndexEntry(dataDir, sessionId);
  }
  return null;
}

// Returns the fingerprint of the bytes just written, taken on the tmp path
// BEFORE the rename. tmpPath sits in the destination's own directory, so the
// rename is never a cross-device copy: ino, mtimeMs and size all survive it.
// Fingerprinting the tmp inode instead of the destination is what keeps a
// foreign writer from pinning our object to their fingerprint forever.
function writeJsonFile(path: string, value: unknown, flush = false): FileFingerprint | null {
  mkdirSync(dirname(path), { recursive: true });
  const suffix = flush ? randomUUID() : Date.now();
  const tmpPath = `${path}.tmp.${process.pid}.${suffix}`;
  const fd = flush ? openSync(tmpPath, "wx", 0o666) : undefined;
  try {
    try {
      writeFileSync(fd ?? tmpPath, JSON.stringify(value, null, 2) + "\n", "utf-8");
      if (fd !== undefined) fsyncSync(fd);
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    const fingerprint = statFingerprint(tmpPath);
    renameSync(tmpPath, path);
    return fingerprint;
  } catch (error) {
    if (fd !== undefined) rmSync(tmpPath, { force: true });
    throw error;
  }
}

function writePrivateJsonFile(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmpPath = `${path}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmpPath, JSON.stringify(value, null, 2) + "\n", {
    encoding: "utf-8",
    mode: 0o600,
  });
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, path);
}

/**
 * A persisted review snapshot. `gatedBaseline` is the session's owner-gated signals as last
 * observed for this PR: it grows only on owning polls or at first observation. `gatedOwnedOnce`
 * is set once an owning poll has replayed held alerts. Only the literal `true` persists.
 * `gatedBaselineIdentity` is the PR identity the baseline was written under.
 */
export type StoredReviewSnapshot = ReviewSnapshot & {
  headRefOid?: string;
  gatedBaseline?: Map<string, ReviewSignal>;
  gatedBaselineIdentity?: string;
  gatedOwnedOnce?: true;
};

// Discriminates the current envelope (`{prNumber, signals}`) from the legacy
// on-disk shape (a bare `ReviewSignal[]`) purely on `Array.isArray` — no
// `version` field, since nothing would ever read one. A legacy file carries
// no PR identity, so it normalizes to `prNumber: null`, which by construction
// matches no scoped terminal key and no fresh PR number: never a skip, always
// a re-baseline on the next poll.
function parseReviewSnapshot(path: string): StoredReviewSnapshot {
  const parsed = JSON.parse(readFileSync(path, "utf-8")) as unknown;
  const envelope = isRecord(parsed) ? parsed : null;
  const signalsRaw = (Array.isArray(parsed) ? parsed : envelope?.signals) as
    | ReviewSignal[]
    | undefined;
  const prNumber = typeof envelope?.prNumber === "number" ? envelope.prNumber : null;
  const mergeConflictClearId = envelope?.mergeConflictClearId;
  const ownerRollbackId = envelope?.ownerRollbackId;
  if (
    ownerRollbackId !== undefined &&
    (typeof ownerRollbackId !== "string" || !ownerRollbackId.trim())
  ) {
    throw new Error("Invalid PR alert rollback identifier");
  }
  if (
    mergeConflictClearId !== undefined &&
    (typeof mergeConflictClearId !== "string" || !/^[0-9a-f-]{36}$/.test(mergeConflictClearId))
  ) {
    throw new Error("Invalid merge-conflict clear identifier");
  }
  return {
    prNumber,
    ...(typeof envelope?.headRefOid === "string" ? { headRefOid: envelope.headRefOid } : {}),
    ...(mergeConflictClearId !== undefined ? { mergeConflictClearId } : {}),
    ...(ownerRollbackId !== undefined ? { ownerRollbackId } : {}),
    ...(typeof envelope?.labelEventsBaselined === "string" && envelope.labelEventsBaselined
      ? { labelEventsBaselined: envelope.labelEventsBaselined }
      : {}),
    ...(Array.isArray(envelope?.gatedBaseline)
      ? {
          gatedBaseline: new Map(
            (envelope.gatedBaseline as ReviewSignal[]).map(
              (signal) => [signal.key, signal] satisfies [string, ReviewSignal],
            ),
          ),
        }
      : {}),
    ...(typeof envelope?.gatedBaselineIdentity === "string" && envelope.gatedBaselineIdentity
      ? { gatedBaselineIdentity: envelope.gatedBaselineIdentity }
      : {}),
    ...(envelope?.gatedOwnedOnce === true ? { gatedOwnedOnce: true as const } : {}),
    signals: new Map(
      (signalsRaw ?? []).map((signal) => [signal.key, signal] satisfies [string, ReviewSignal]),
    ),
  };
}

function normalizePipelineState(pipeline: SessionPipelineState): SessionPipelineState {
  return {
    steps: pipeline.steps,
    nextStepIndex: pipeline.nextStepIndex,
    ...(pipeline.awaitingStepIndex !== undefined
      ? { awaitingStepIndex: pipeline.awaitingStepIndex }
      : {}),
    ...(pipeline.nextStepNotBefore !== undefined
      ? { nextStepNotBefore: pipeline.nextStepNotBefore }
      : {}),
    ...(pipeline.stepNotLanded !== undefined
      ? {
          stepNotLanded: {
            attempts: pipeline.stepNotLanded.attempts,
            since: pipeline.stepNotLanded.since,
            fingerprint: pipeline.stepNotLanded.fingerprint,
            signalAtMiss: pipeline.stepNotLanded.signalAtMiss,
          },
        }
      : {}),
    status: pipeline.status,
    ...(pipeline.error !== undefined ? { error: pipeline.error } : {}),
  };
}

function normalizeQueuedMessagesState(
  queuedMessages: SessionQueuedMessagesState,
): SessionQueuedMessagesState {
  const cold = queuedMessages.coldInput;
  const consentHeld = Array.isArray(queuedMessages.consentHeld)
    ? queuedMessages.messages.filter((message) => queuedMessages.consentHeld?.includes(message))
    : [];
  const todoResumeWakes: NonNullable<SessionQueuedMessagesState["todoResumeWakes"]> = [];
  if (Array.isArray(queuedMessages.todoResumeWakes)) {
    for (const entry of queuedMessages.todoResumeWakes as unknown[]) {
      if (
        !isRecord(entry) ||
        typeof entry.message !== "string" ||
        !queuedMessages.messages.includes(entry.message) ||
        todoResumeWakes.some((binding) => binding.message === entry.message)
      )
        continue;
      const origin = normalizeTodoResumeWakeOrigin(entry.origin);
      if (origin) todoResumeWakes.push({ message: entry.message, origin });
    }
  }
  return {
    messages: queuedMessages.messages,
    awaitingPrompt: queuedMessages.awaitingPrompt,
    ...(consentHeld.length ? { consentHeld } : {}),
    ...(todoResumeWakes.length ? { todoResumeWakes } : {}),
    ...(cold &&
    typeof cold.agentSessionId === "string" &&
    Array.isArray(cold.messages) &&
    cold.messages.every((message) => typeof message === "string")
      ? {
          coldInput: {
            agentSessionId: cold.agentSessionId,
            messages: cold.messages,
            ...(cold.restoreAttempted === true ? { restoreAttempted: true as const } : {}),
            ...(cold.attempt &&
            typeof cold.attempt.message === "string" &&
            typeof cold.attempt.typedAt === "string"
              ? {
                  attempt: {
                    ...normalizeQueuedMessageTyped(cold.attempt),
                    ...(typeof cold.attempt.queueMessage === "string"
                      ? { queueMessage: cold.attempt.queueMessage }
                      : {}),
                  },
                }
              : {}),
          },
        }
      : {}),
  };
}

function normalizeHeldSendStamps(value: unknown): SessionRecord["heldSendStamps"] {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return null;
  const sha256 = /^[0-9a-f]{64}$/;
  const stamps: NonNullable<SessionRecord["heldSendStamps"]> = [];
  const keys = new Set<string>();
  for (const entry of value as unknown[]) {
    if (
      !isRecord(entry) ||
      typeof entry.keyDigest !== "string" ||
      !sha256.test(entry.keyDigest) ||
      typeof entry.messageDigest !== "string" ||
      !sha256.test(entry.messageDigest) ||
      keys.has(entry.keyDigest)
    )
      return null;
    keys.add(entry.keyDigest);
    stamps.push({ keyDigest: entry.keyDigest, messageDigest: entry.messageDigest });
  }
  return stamps;
}

function normalizeTodoResumeWakeOrigin(
  value: unknown,
): NonNullable<SessionRecord["queuedMessageTyped"]>["todoResumeWake"] {
  return isRecord(value) &&
    typeof value.itemId === "string" &&
    value.itemId.length > 0 &&
    typeof value.eventId === "string" &&
    value.eventId.length > 0
    ? {
        itemId: value.itemId,
        eventId: value.eventId,
        ...(value.kind === "wait" ? { kind: "wait" as const } : {}),
      }
    : undefined;
}

function normalizeTodoHoldWakes(value: unknown): TodoHoldWakeState[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const validTime = (at: unknown): at is string =>
    typeof at === "string" && Number.isFinite(Date.parse(at));
  const entries: TodoHoldWakeState[] = [];
  for (const entry of value as unknown[]) {
    if (
      !isRecord(entry) ||
      typeof entry.itemId !== "string" ||
      entry.itemId.length === 0 ||
      entries.some((known) => known.itemId === entry.itemId)
    ) {
      continue;
    }
    const reminders = entry.reminders;
    const wake = entry.wake;
    const validReminders =
      isRecord(reminders) &&
      Number.isInteger(reminders.count) &&
      (reminders.count as number) >= 1 &&
      (reminders.count as number) <= AUTOMATIC_REMINDER_MAX_ATTEMPTS &&
      validTime(reminders.at);
    const validWake =
      isRecord(wake) &&
      typeof wake.holdEventId === "string" &&
      wake.holdEventId.length > 0 &&
      Number.isInteger(wake.attempts) &&
      (wake.attempts as number) >= 0 &&
      (wake.attempts as number) <= AUTOMATIC_REMINDER_MAX_ATTEMPTS &&
      validTime(wake.at);
    if (!validReminders && !validWake) continue;
    entries.push({
      itemId: entry.itemId,
      ...(validReminders
        ? { reminders: { count: reminders.count as number, at: reminders.at as string } }
        : {}),
      ...(validWake
        ? {
            wake: {
              holdEventId: wake.holdEventId as string,
              attempts: wake.attempts as number,
              at: wake.at as string,
              ...(wake.delivered === true ? { delivered: true as const } : {}),
            },
          }
        : {}),
    });
  }
  return entries.length > 0 ? entries : undefined;
}

function normalizeFinalQuestionAnswers(value: unknown): SessionRecord["finalQuestionAnswers"] {
  if (value === undefined) return undefined;
  const valid = (entry: unknown): entry is FinalQuestionAnswerBinding => {
    if (!isRecord(entry) || !isRecord(entry.owner)) return false;
    const owner = entry.owner;
    return (
      typeof entry.message === "string" &&
      entry.message.length > 0 &&
      typeof entry.requestId === "string" &&
      entry.requestId.length > 0 &&
      typeof entry.revision === "number" &&
      Number.isSafeInteger(entry.revision) &&
      entry.revision >= 0 &&
      typeof owner.agent === "string" &&
      ["claude", "codex", "cursor", "opencode"].includes(owner.agent) &&
      [
        "id",
        "workspaceId",
        "agentLaunchId",
        "tmuxSession",
        "launchCommand",
        "worktreePath",
        "project",
      ].every((key) => typeof owner[key] === "string" && owner[key].length > 0) &&
      (owner.agentSessionId === undefined ||
        (typeof owner.agentSessionId === "string" && owner.agentSessionId.length > 0))
    );
  };
  // Never drop a corrupt fence and expose its text as an ordinary queued send.
  if (!Array.isArray(value) || value.length === 0 || !value.every(valid)) return null;
  if (new Set(value.map((entry) => entry.message)).size !== value.length) return null;
  return value.map(({ message, requestId, revision, owner }) => ({
    message,
    requestId,
    revision,
    owner: {
      id: owner.id,
      agent: owner.agent,
      agentLaunchId: owner.agentLaunchId,
      ...(owner.agentSessionId !== undefined ? { agentSessionId: owner.agentSessionId } : {}),
      tmuxSession: owner.tmuxSession,
      launchCommand: owner.launchCommand,
      worktreePath: owner.worktreePath,
      project: owner.project,
      workspaceId: owner.workspaceId,
    },
  }));
}

// Malformed input custody stays fail-closed as null.
function normalizeSubmitInputReceipt(value: unknown): SessionRecord["submitInputReceipt"] {
  if (value === undefined) return undefined;
  if (
    !isRecord(value) ||
    typeof value.message !== "string" ||
    typeof value.at !== "string" ||
    !Number.isFinite(Date.parse(value.at))
  )
    return null;
  return {
    message: value.message,
    at: value.at,
    ...(typeof value.matchingFailedAt === "string"
      ? { matchingFailedAt: value.matchingFailedAt }
      : {}),
    ...(value.restoreGenerationUnknown === true ? { restoreGenerationUnknown: true as const } : {}),
  };
}

// Drop a malformed baseline while retaining the typed marker and its queue scope.
function normalizeRuntimeRecovery(value: unknown): { runtimeRecovery?: RuntimeRecoveryRecord } {
  if (value === null || typeof value !== "object") return {};
  const record = value as Record<string, unknown>;
  const isoOrAbsent = (field: unknown): field is string | undefined =>
    field === undefined || (typeof field === "string" && Number.isFinite(Date.parse(field)));
  const { lostAt, lostLaunchId, attempts, lastAttemptAt, contextSentAt, exhaustedAt, refundedAt } =
    record;
  if (
    typeof lostAt !== "string" ||
    !Number.isFinite(Date.parse(lostAt)) ||
    (lostLaunchId !== undefined && (typeof lostLaunchId !== "string" || !lostLaunchId.trim())) ||
    typeof attempts !== "number" ||
    !Number.isInteger(attempts) ||
    attempts < 0 ||
    attempts > AUTOMATIC_REMINDER_MAX_ATTEMPTS ||
    !isoOrAbsent(lastAttemptAt) ||
    !isoOrAbsent(contextSentAt) ||
    !isoOrAbsent(exhaustedAt) ||
    !isoOrAbsent(refundedAt) ||
    (attempts > 0 && (lastAttemptAt === undefined || contextSentAt === undefined)) ||
    (contextSentAt !== undefined && lastAttemptAt === undefined) ||
    (refundedAt !== undefined && lastAttemptAt === undefined) ||
    (attempts === 0 && lastAttemptAt !== undefined && refundedAt === undefined) ||
    (exhaustedAt !== undefined && attempts === 0)
  )
    return {};
  return {
    runtimeRecovery: {
      lostAt,
      ...(lostLaunchId !== undefined ? { lostLaunchId } : {}),
      attempts,
      ...(lastAttemptAt !== undefined ? { lastAttemptAt } : {}),
      ...(contextSentAt !== undefined ? { contextSentAt } : {}),
      ...(exhaustedAt !== undefined ? { exhaustedAt } : {}),
      ...(refundedAt !== undefined ? { refundedAt } : {}),
    },
  };
}

function normalizeQueuedMessageTyped(
  typed: NonNullable<SessionRecord["queuedMessageTyped"]>,
): NonNullable<SessionRecord["queuedMessageTyped"]> {
  const ackBaseline = normalizeSubmitAckBaseline(typed.ackBaseline);
  const todoResumeWake = normalizeTodoResumeWakeOrigin(typed.todoResumeWake);
  return {
    message: typed.message,
    typedAt: typed.typedAt,
    ...(ackBaseline ? { ackBaseline } : {}),
    ...(todoResumeWake ? { todoResumeWake } : {}),
    ...(typed.consentHeld === true ? { consentHeld: true as const } : {}),
  };
}

function normalizeSubmitAckBaseline(value: unknown): SubmitAckBaseline | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const { agent } = record;
  if (agent === "cursor") {
    const deliveryId = record["deliveryId"];
    if (deliveryId !== undefined && !isCursorDeliveryId(deliveryId)) return undefined;
    const file = record["file"];
    const size = record["size"];
    if (typeof size !== "number") return undefined;
    const rotated = record["rotated"];
    const rotation =
      rotated !== null && typeof rotated === "object"
        ? (rotated as Record<string, unknown>)
        : undefined;
    const extra =
      rotation && typeof rotation["file"] === "string" && typeof rotation["size"] === "number"
        ? { rotated: { file: rotation["file"], size: rotation["size"] } }
        : {};
    if (file === null) {
      return size === 0 && isCursorDeliveryId(deliveryId)
        ? { agent, file: null, size: 0, deliveryId, ...extra }
        : undefined;
    }
    return typeof file === "string"
      ? { agent, file, size, ...(deliveryId ? { deliveryId } : {}), ...extra }
      : undefined;
  }
  if (
    agent === "claude" &&
    typeof record["file"] === "string" &&
    typeof record["size"] === "number"
  ) {
    const base = { file: record["file"], size: record["size"] };
    return { agent, ...base };
  }
  const offsets = record["offsets"];
  if (agent === "codex" && offsets !== null && typeof offsets === "object") {
    const entries = Object.entries(offsets).filter(
      (entry): entry is [string, number] => typeof entry[1] === "number",
    );
    return { agent, offsets: Object.fromEntries(entries) };
  }
  const after = record["after"];
  if (agent === "opencode" && typeof record["sessionId"] === "string") {
    if (after === null) {
      return { agent, sessionId: record["sessionId"], after: null };
    }
    if (typeof after === "object") {
      const { createdMs, id } = after as Record<string, unknown>;
      if (typeof createdMs === "number" && typeof id === "string") {
        return { agent, sessionId: record["sessionId"], after: { createdMs, id } };
      }
    }
  }
  return undefined;
}

// Keeps only entries whose pid/pgid/starttime are finite positive integers —
// a malformed entry (bad restore, hand-edited JSON) must never survive a
// write, since it would be trusted as a real signal target later.
function normalizeSidecarProcs(
  sidecarProcs: Record<string, SidecarProcessIdentity> | undefined,
): Record<string, SidecarProcessIdentity> | undefined {
  if (!sidecarProcs) {
    return undefined;
  }
  const isPositiveInt = (value: unknown): value is number =>
    typeof value === "number" && Number.isInteger(value) && value > 0;
  const normalized: Record<string, SidecarProcessIdentity> = {};
  for (const [name, identity] of Object.entries(sidecarProcs)) {
    if (
      isRecord(identity) &&
      isPositiveInt(identity["pid"]) &&
      isPositiveInt(identity["pgid"]) &&
      isPositiveInt(identity["starttime"])
    ) {
      normalized[name] = {
        pid: identity["pid"],
        pgid: identity["pgid"],
        starttime: identity["starttime"],
      };
    }
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function normalizeStateSubscriptions(
  subscriptions: SessionStateSubscription[] | undefined,
): SessionStateSubscription[] | undefined {
  if (!subscriptions || subscriptions.length === 0) {
    return undefined;
  }
  const normalized = subscriptions
    .filter(
      (subscription) =>
        typeof subscription.id === "string" &&
        typeof subscription.targetSessionId === "string" &&
        Array.isArray(subscription.states) &&
        typeof subscription.createdAt === "string" &&
        typeof subscription.updatedAt === "string",
    )
    .map((subscription) => ({
      id: subscription.id,
      targetSessionId: subscription.targetSessionId,
      states: subscription.states.filter(isSessionState),
      ...(subscription.message ? { message: subscription.message } : {}),
      createdAt: subscription.createdAt,
      updatedAt: subscription.updatedAt,
      ...(subscription.lastDeliveredTransitionId
        ? { lastDeliveredTransitionId: subscription.lastDeliveredTransitionId }
        : {}),
      ...(typeof subscription.lastDeliveredDeclaration === "string" &&
      subscription.lastDeliveredDeclaration
        ? { lastDeliveredDeclaration: subscription.lastDeliveredDeclaration }
        : {}),
      ...(subscription.lastDeliveredAt ? { lastDeliveredAt: subscription.lastDeliveredAt } : {}),
    }))
    .filter((subscription) => subscription.states.length > 0);
  return normalized.length > 0 ? normalized : undefined;
}

const OPTIONAL_TOKEN_COMPONENTS = [
  "cacheReadInputTokens",
  "cacheWriteInputTokens",
  "reasoningOutputTokens",
  "cacheWrite5mInputTokens",
  "cacheWrite1hInputTokens",
] as const;

function normalizeTokenTotals(value: unknown): TokenUsageTotals | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const totals = value as Record<string, unknown>;
  const values = [totals["inputTokens"], totals["outputTokens"], totals["totalTokens"]];
  if (!values.every((token) => Number.isSafeInteger(token) && (token as number) >= 0)) return null;
  const normalized = {
    inputTokens: totals["inputTokens"] as number,
    outputTokens: totals["outputTokens"] as number,
    totalTokens: totals["totalTokens"] as number,
  } as TokenUsageTotals;
  if (normalized.totalTokens !== normalized.inputTokens + normalized.outputTokens) return null;
  for (const component of OPTIONAL_TOKEN_COMPONENTS) {
    const token = totals[component];
    if (token === undefined) continue;
    if (!Number.isSafeInteger(token) || (token as number) < 0) return null;
    normalized[component] = token as number;
  }
  if (
    (normalized.cacheReadInputTokens ?? 0) + (normalized.cacheWriteInputTokens ?? 0) >
      normalized.inputTokens ||
    (normalized.reasoningOutputTokens ?? 0) > normalized.outputTokens ||
    (normalized.cacheWrite5mInputTokens ?? 0) + (normalized.cacheWrite1hInputTokens ?? 0) >
      (normalized.cacheWriteInputTokens ?? 0)
  )
    return null;
  return normalized;
}

function normalizeTokenUsage(value: unknown): SessionTokenUsageRecord | undefined {
  const totals = normalizeTokenTotals(value);
  if (!totals || typeof value !== "object" || value === null) return undefined;
  const usage = value as Record<string, unknown>;
  const provider = usage["provider"];
  if (
    provider !== "claude" &&
    provider !== "codex" &&
    provider !== "cursor" &&
    provider !== "opencode"
  )
    return undefined;
  const rawGenerations = usage["generations"] ?? usage["sources"];
  if (
    typeof rawGenerations !== "object" ||
    rawGenerations === null ||
    Array.isArray(rawGenerations)
  ) {
    return undefined;
  }
  const generations: Record<string, TokenUsageTotals> = {};
  for (const [generationId, rawGeneration] of Object.entries(rawGenerations)) {
    const generation = normalizeTokenTotals(rawGeneration);
    if (!generationId || !generation) return undefined;
    generations[generationId] = generation;
  }
  if (Object.keys(generations).length === 0) return undefined;
  const aggregate = aggregateTokenUsage(provider, generations);
  if (usage["generations"] === undefined) {
    if (
      aggregate.inputTokens > totals.inputTokens ||
      aggregate.outputTokens > totals.outputTokens ||
      aggregate.totalTokens > totals.totalTokens
    )
      return undefined;
    if (aggregate.totalTokens < totals.totalTokens) {
      generations[`legacy:${provider}`] = {
        inputTokens: totals.inputTokens - aggregate.inputTokens,
        outputTokens: totals.outputTokens - aggregate.outputTokens,
        totalTokens: totals.totalTokens - aggregate.totalTokens,
      };
    }
    return aggregateTokenUsage(provider, generations);
  }
  for (const component of [
    "inputTokens",
    "outputTokens",
    "totalTokens",
    ...OPTIONAL_TOKEN_COMPONENTS,
  ] as const) {
    if (aggregate[component] !== totals[component]) return undefined;
  }
  return aggregate;
}

function normalizePreflightTokenUsage(value: unknown): SessionRecord["preflightTokenUsage"] {
  const totals = normalizePreflightTotals(value);
  if (!totals || !isRecord(value)) return undefined;
  const status = value["status"];
  const attemptCount = value["attemptCount"];
  const unknownAttemptCount = value["unknownAttemptCount"];
  const providerIterationCount = value["providerIterationCount"];
  const rawByProvider = value["byProvider"];
  if (
    (status !== "measured" && status !== "partial" && status !== "unknown") ||
    !Number.isSafeInteger(attemptCount) ||
    (attemptCount as number) < 0 ||
    !Number.isSafeInteger(unknownAttemptCount) ||
    (unknownAttemptCount as number) < 0 ||
    (unknownAttemptCount as number) > (attemptCount as number) ||
    !Number.isSafeInteger(providerIterationCount) ||
    (providerIterationCount as number) < 0 ||
    !isRecord(rawByProvider)
  )
    return undefined;
  const byProvider: NonNullable<SessionRecord["preflightTokenUsage"]>["byProvider"] = {};
  for (const provider of ["claude", "codex", "cursor", "opencode"] as const) {
    if (rawByProvider[provider] === undefined) continue;
    const providerTotals = normalizeTokenTotals(rawByProvider[provider]);
    if (!providerTotals) return undefined;
    byProvider[provider] = providerTotals;
  }
  const aggregate = Object.values(byProvider).reduce(
    (sum, provider) => ({
      inputTokens: sum.inputTokens + provider.inputTokens,
      outputTokens: sum.outputTokens + provider.outputTokens,
      totalTokens: sum.totalTokens + provider.totalTokens,
    }),
    { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
  );
  if (
    aggregate.inputTokens !== totals.inputTokens ||
    aggregate.outputTokens !== totals.outputTokens ||
    aggregate.totalTokens !== totals.totalTokens
  )
    return undefined;
  return {
    ...totals,
    status,
    attemptCount: attemptCount as number,
    unknownAttemptCount: unknownAttemptCount as number,
    providerIterationCount: providerIterationCount as number,
    byProvider,
  };
}

function durableObject(
  value: unknown,
  keys: readonly string[],
  label: string,
): Record<string, unknown> {
  if (
    !isRecord(value) ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !keys.includes(key))
  ) {
    throw new Error(`Invalid durable spawn metadata: ${label}`);
  }
  return value;
}

function durableCheck(valid: boolean, label: string): asserts valid {
  if (!valid) throw new Error(`Invalid durable spawn metadata: ${label}`);
}

function durableString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function durableStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(durableString);
}

function durableEffort(value: unknown): boolean {
  return (
    typeof value === "string" &&
    ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"].includes(value)
  );
}

function validateDurablePane(value: unknown, label: string): number {
  const pane = durableObject(value, ["pid", "starttime"], label);
  const pid = pane["pid"];
  const starttime = pane["starttime"];
  durableCheck(
    typeof pid === "number" &&
      Number.isSafeInteger(pid) &&
      pid > 0 &&
      typeof starttime === "number" &&
      Number.isSafeInteger(starttime) &&
      starttime >= 0,
    label,
  );
  return pid;
}

function validateTaskDispatchReceipt(session: SessionRecord): TaskDispatchReceipt | undefined {
  const receipt = session.taskDispatchReceipt;
  if (receipt === undefined) return undefined;
  const record = durableObject(
    receipt,
    ["runId", "project", "taskId", "sessionId", "plan"],
    "task dispatch receipt",
  );
  durableCheck(
    durableString(record["runId"]) &&
      session.triggerBirthKey === `${TASK_DISPATCH_BIRTH_PREFIX}${record["runId"]}` &&
      session.triggerBirthRequest?.project === session.project &&
      session.triggerBirthRequest.taskId === session.taskId &&
      (session.triggerBirthRequest.prompt === undefined ||
        typeof session.triggerBirthRequest.prompt === "string") &&
      record["project"] === session.project &&
      isSessionRecordPathPart(session.project) &&
      record["sessionId"] === session.id &&
      isSessionRecordPathPart(session.id) &&
      record["taskId"] === session.taskId &&
      typeof record["taskId"] === "string" &&
      TASK_ID_PATTERN.test(record["taskId"]) &&
      SESSION_STATUSES.includes(session.status),
    "task dispatch receipt identity",
  );
  const plan = durableObject(
    record["plan"],
    ["kind", "observed", "homeId", "branch", "workspacePath", "checkoutIdentity"],
    "task dispatch worktree plan",
  );
  durableCheck(
    durableString(plan["branch"]) &&
      typeof plan["homeId"] === "string" &&
      isSessionRecordPathPart(plan["homeId"]) &&
      (plan["observed"] === null ||
        (typeof plan["observed"] === "string" && isSessionRecordPathPart(plan["observed"]))),
    "task dispatch worktree identity",
  );
  if (plan["kind"] === "fresh") {
    durableCheck(
      plan["homeId"] === session.id &&
        !Object.hasOwn(plan, "workspacePath") &&
        !Object.hasOwn(plan, "checkoutIdentity"),
      "task dispatch fresh worktree plan",
    );
  } else {
    durableCheck(
      plan["kind"] === "join" &&
        (plan["observed"] === null || plan["observed"] === plan["homeId"]) &&
        typeof plan["workspacePath"] === "string" &&
        isAbsolute(plan["workspacePath"]) &&
        !plan["workspacePath"].includes("\0") &&
        typeof plan["checkoutIdentity"] === "string" &&
        /^\d+:\d+$/.test(plan["checkoutIdentity"]),
      "task dispatch join worktree plan",
    );
  }
  return receipt;
}

function validateCompletedRespawnSource(session: SessionRecord, value: unknown): void {
  const label = "completed respawn source";
  const source = durableObject(
    value,
    ["id", "project", "workspaceId", "tmuxSession", "createdAt", "agentLaunchId", "panes"],
    label,
  );
  const panes = source["panes"];
  durableCheck(
    durableString(source["id"]) &&
      source["id"] !== session.id &&
      session.taskDispatchReceipt === undefined &&
      source["project"] === session.project &&
      durableString(source["workspaceId"]) &&
      durableString(source["tmuxSession"]) &&
      source["tmuxSession"] !== session.tmuxSession &&
      durableString(source["createdAt"]) &&
      Number.isFinite(Date.parse(source["createdAt"])) &&
      (source["agentLaunchId"] === undefined || durableString(source["agentLaunchId"])) &&
      Array.isArray(panes),
    label,
  );
  const pids = panes.map((pane: unknown) => validateDurablePane(pane, label));
  durableCheck(new Set(pids).size === pids.length, label);
}

function validateDurableSpawnFields(session: SessionRecord): void {
  const useHostAuth: unknown = session.useHostAuth;
  if (useHostAuth !== undefined) {
    durableCheck(
      useHostAuth === true &&
        (session.agent === "claude" || session.agent === "codex") &&
        session.auth === undefined &&
        session.claudeAccountId === undefined,
      "native authorization",
    );
  }
  if (session.claudeEffort !== undefined) {
    const effort = durableObject(session.claudeEffort, ["state", "effort"], "Claude effort");
    durableCheck(
      session.agent === "claude" &&
        (effort["state"] === "deferred" ||
          effort["state"] === "applied" ||
          effort["state"] === "native_default") &&
        durableEffort(effort["effort"]),
      "Claude effort",
    );
  }
  if (session.spawnReceipt !== undefined) {
    const receipt = durableObject(session.spawnReceipt, ["version", "acceptedAt"], "receipt");
    durableCheck(
      receipt["version"] === 1 &&
        durableString(receipt["acceptedAt"]) &&
        Number.isFinite(Date.parse(receipt["acceptedAt"])),
      "receipt version/time",
    );
  }
  if (session.pendingCompletedRespawnSource !== undefined) {
    validateCompletedRespawnSource(session, session.pendingCompletedRespawnSource);
  }
  if (session.spawnIntent === undefined) return;
  durableCheck(
    session.spawnReceipt !== undefined && !isTerminalSessionStatus(session.status),
    "intent ownership",
  );
  durableCheck(["claude", "codex", "cursor", "opencode"].includes(session.agent), "intent agent");
  durableCheck(
    ["spawning", "running", "stopped", "paused", "budget_limited", "errored"].includes(
      session.status,
    ),
    "intent status",
  );
  const intent = durableObject(
    session.spawnIntent,
    [
      "version",
      "phase",
      "keepClaudePreflightAuthorization",
      "request",
      "mode",
      "defaultBranch",
      "preflightBatchId",
      "startupAttachments",
      "launchSelection",
      "submission",
      "pane",
      "telegramOrigin",
      "telegramRoute",
      "closeoutTakenFrom",
      "completedRespawnSource",
    ],
    "intent",
  );
  durableCheck(
    intent["closeoutTakenFrom"] === undefined || durableStrings(intent["closeoutTakenFrom"]),
    "intent closeoutTakenFrom",
  );
  if (intent["completedRespawnSource"] !== undefined) {
    validateCompletedRespawnSource(session, intent["completedRespawnSource"]);
  }
  durableCheck(
    intent["version"] === 1 &&
      typeof intent["phase"] === "string" &&
      ["queued", "workspace_ready", "launching", "submitted"].includes(intent["phase"]),
    "intent version/phase",
  );
  durableCheck(
    durableString(intent["defaultBranch"]) && durableString(intent["preflightBatchId"]),
    "intent branch/preflight",
  );
  const request = durableObject(
    intent["request"],
    [
      "project",
      "prompt",
      "steps",
      "agent",
      "model",
      "reasoningEffort",
      "mode",
      "planMode",
      "restrictWrites",
      "allowedTriggers",
      "prAlertOwner",
      "branch",
      "overrides",
      "reuseWorkspaceSessionId",
      "taskId",
      "originalTaskPrompt",
      "bareSpawnMessage",
      "preflightBatchId",
      "slots",
      "backlogUrl",
      "selfDestruct",
      "bootstrap",
      "authAccountId",
      "useHostAuth",
      "claudeAccountId",
      "subscriptions",
    ],
    "request",
  );
  durableCheck(request["project"] === session.project, "request project");
  durableCheck(
    request["authAccountId"] === undefined ||
      request["authAccountId"] === null ||
      durableString(request["authAccountId"]),
    "request authAccountId",
  );
  durableCheck(
    request["useHostAuth"] === session.useHostAuth &&
      (!session.useHostAuth ||
        (request["authAccountId"] === undefined && request["claudeAccountId"] === undefined)),
    "request native authorization",
  );
  for (const key of [
    "model",
    "mode",
    "branch",
    "taskId",
    "preflightBatchId",
    "claudeAccountId",
    "backlogUrl",
  ]) {
    durableCheck(request[key] === undefined || durableString(request[key]), `request ${key}`);
  }
  durableCheck(
    request["reuseWorkspaceSessionId"] === undefined ||
      typeof request["reuseWorkspaceSessionId"] === "string",
    "request reuseWorkspaceSessionId",
  );
  durableCheck(
    intent["keepClaudePreflightAuthorization"] === undefined ||
      (typeof intent["keepClaudePreflightAuthorization"] === "boolean" &&
        session.agent === "claude" &&
        session.worktree &&
        request["branch"] === undefined &&
        request["reuseWorkspaceSessionId"] === undefined),
    "intent Claude preflight authorization",
  );
  for (const key of ["prompt", "originalTaskPrompt"]) {
    durableCheck(request[key] === undefined || typeof request[key] === "string", `request ${key}`);
  }
  for (const key of [
    "planMode",
    "restrictWrites",
    "bareSpawnMessage",
    "bootstrap",
    "prAlertOwner",
  ]) {
    durableCheck(request[key] === undefined || typeof request[key] === "boolean", `request ${key}`);
  }
  for (const key of ["steps", "allowedTriggers"]) {
    durableCheck(request[key] === undefined || durableStrings(request[key]), `request ${key}`);
  }
  durableCheck(
    request["agent"] === undefined || request["agent"] === session.agent,
    "request agent",
  );
  durableCheck(
    request["reasoningEffort"] === undefined || durableEffort(request["reasoningEffort"]),
    "request effort",
  );
  if (request["overrides"] !== undefined)
    parseSpawnOverrides(request["overrides"], "durable spawn request overrides");
  if (request["selfDestruct"] !== undefined) {
    const value = durableObject(request["selfDestruct"], ["enabled", "conditions"], "selfDestruct");
    durableCheck(
      typeof value["enabled"] === "boolean" &&
        (value["conditions"] === undefined || typeof value["conditions"] === "string"),
      "selfDestruct values",
    );
  }
  if (request["slots"] !== undefined) {
    const slots = durableObject(request["slots"], ["links"], "slots");
    if (slots["links"] !== undefined) {
      durableCheck(Array.isArray(slots["links"]), "links");
      for (const raw of slots["links"]) {
        const link = durableObject(raw, ["label", "url"], "link");
        durableCheck(durableString(link["label"]) && durableString(link["url"]), "link values");
      }
    }
  }
  if (request["subscriptions"] !== undefined) {
    durableCheck(Array.isArray(request["subscriptions"]), "subscriptions");
    for (const raw of request["subscriptions"]) {
      const subscription = durableObject(
        raw,
        ["targetSessionId", "states", "message"],
        "subscription",
      );
      durableCheck(
        durableString(subscription["targetSessionId"]) &&
          Array.isArray(subscription["states"]) &&
          subscription["states"].length > 0 &&
          subscription["states"].every(isSessionState) &&
          (subscription["message"] === undefined || typeof subscription["message"] === "string"),
        "subscription values",
      );
    }
  }
  if (intent["mode"] !== undefined) {
    const mode = durableObject(intent["mode"], ["name", "skill"], "mode");
    durableCheck(durableString(mode["name"]) && durableString(mode["skill"]), "mode values");
  }
  durableCheck(Array.isArray(intent["startupAttachments"]), "attachments");
  for (const raw of intent["startupAttachments"]) {
    const attachment = durableObject(raw, ["id", "name"], "attachment");
    durableCheck(
      durableString(attachment["id"]) &&
        parseArtifactRelativePath(attachment["id"]) === attachment["id"] &&
        durableString(attachment["name"]),
      "attachment ref",
    );
  }
  const selection = durableObject(
    intent["launchSelection"],
    ["model", "reasoningEffort", "reasoningVariantNames"],
    "launch selection",
  );
  durableCheck(
    (selection["model"] === undefined || durableString(selection["model"])) &&
      (selection["reasoningEffort"] === undefined || durableEffort(selection["reasoningEffort"])) &&
      (selection["reasoningVariantNames"] === undefined ||
        durableStrings(selection["reasoningVariantNames"])),
    "launch selection values",
  );
  const submission = durableObject(
    intent["submission"],
    ["state", "uncertainAt", "message", "ackBaseline"],
    "submission",
  );
  durableCheck(
    typeof submission["state"] === "string" &&
      ["pending", "uncertain", "confirmed"].includes(submission["state"]),
    "submission state",
  );
  durableCheck(
    submission["uncertainAt"] === undefined ||
      (durableString(submission["uncertainAt"]) &&
        Number.isFinite(Date.parse(submission["uncertainAt"]))),
    "submission uncertainty time",
  );
  durableCheck(
    submission["state"] !== "uncertain" || submission["uncertainAt"] !== undefined,
    "submission uncertainty",
  );
  durableCheck(
    submission["message"] === undefined || typeof submission["message"] === "string",
    "submission message",
  );
  if (submission["ackBaseline"] !== undefined) {
    const normalized = normalizeSubmitAckBaseline(submission["ackBaseline"]);
    durableCheck(
      normalized !== undefined && isDeepStrictEqual(normalized, submission["ackBaseline"]),
      "submission ack baseline",
    );
    const validOffset = (value: number): boolean => Number.isSafeInteger(value) && value >= 0;
    if (normalized.agent === "claude" || normalized.agent === "cursor") {
      durableCheck(
        (normalized.file === null || durableString(normalized.file)) &&
          validOffset(normalized.size),
        "submission transcript offset",
      );
      if (normalized.agent === "cursor" && normalized.rotated) {
        durableCheck(
          durableString(normalized.rotated.file) && validOffset(normalized.rotated.size),
          "submission rotated offset",
        );
      }
    } else if (normalized.agent === "codex") {
      durableCheck(
        Object.entries(normalized.offsets).every(
          ([file, offset]) => durableString(file) && validOffset(offset),
        ),
        "submission rollout offsets",
      );
    } else {
      durableCheck(
        durableString(normalized.sessionId) &&
          (normalized.after === null ||
            (validOffset(normalized.after.createdMs) && durableString(normalized.after.id))),
        "submission message baseline",
      );
    }
  }
  if (intent["pane"] !== undefined) {
    validateDurablePane(intent["pane"], "pane identity");
  }
  if (intent["telegramRoute"] !== undefined) {
    durableCheck(isTelegramRouteSnapshot(intent["telegramRoute"]), "Telegram route");
  }
  if (intent["telegramOrigin"] !== undefined) {
    const origin = durableObject(
      intent["telegramOrigin"],
      ["projectId", "sourceId", "chatId", "messageThreadId"],
      "Telegram origin",
    );
    durableCheck(
      durableString(origin["projectId"]) &&
        durableString(origin["sourceId"]) &&
        typeof origin["chatId"] === "number" &&
        Number.isSafeInteger(origin["chatId"]) &&
        (origin["messageThreadId"] === undefined ||
          (typeof origin["messageThreadId"] === "number" &&
            Number.isSafeInteger(origin["messageThreadId"]) &&
            origin["messageThreadId"] > 0)),
      "Telegram origin values",
    );
  }
}

function normalizeRateLimitClearFence(value: unknown): SessionRecord["rateLimitClearFence"] {
  if (
    !isRecord(value) ||
    (value["agentLaunchId"] !== null && typeof value["agentLaunchId"] !== "string") ||
    typeof value["paneLatched"] !== "boolean" ||
    !isRecord(value["sourceOrdinals"])
  )
    return undefined;
  const sourceOrdinals: Record<string, number> = {};
  for (const [path, ordinal] of Object.entries(value["sourceOrdinals"])) {
    if (!path || !Number.isSafeInteger(ordinal) || (ordinal as number) < 0) return undefined;
    sourceOrdinals[path] = ordinal as number;
  }
  return {
    agentLaunchId: value["agentLaunchId"],
    paneLatched: value["paneLatched"],
    sourceOrdinals,
  };
}

function normalizeClaudeStatusOwner(value: unknown): SessionRecord["claudeStatusOwner"] {
  if (
    !isRecord(value) ||
    typeof value["agentLaunchId"] !== "string" ||
    !value["agentLaunchId"] ||
    typeof value["agentSessionId"] !== "string" ||
    !value["agentSessionId"] ||
    typeof value["pid"] !== "number" ||
    !Number.isSafeInteger(value["pid"]) ||
    value["pid"] <= 0
  )
    return undefined;
  const procStart = value["procStart"];
  if (procStart !== undefined && (typeof procStart !== "string" || !procStart)) return undefined;
  return {
    agentLaunchId: value["agentLaunchId"],
    agentSessionId: value["agentSessionId"],
    pid: value["pid"],
    ...(procStart !== undefined ? { procStart } : {}),
  };
}

function normalizePendingRespawnArgvLaunch(
  session: SessionRecord,
): SessionRecord["pendingRespawnArgvLaunch"] {
  const legacy =
    "pendingRespawnOpenCodeLaunch" in session ? session.pendingRespawnOpenCodeLaunch : undefined;
  const value =
    session.pendingRespawnArgvLaunch === undefined ? legacy : session.pendingRespawnArgvLaunch;
  if (value === undefined) return undefined;
  const label = "pending Respawn argv launch";
  const issuance = durableObject(value, ["agentLaunchId", "launchCommand", "auth"], label);
  const auth =
    issuance["auth"] === undefined
      ? undefined
      : authSessionSchema.strict().safeParse(issuance["auth"]);
  const launchId = issuance["agentLaunchId"];
  const launchCommand = issuance["launchCommand"];
  durableCheck(
    (session.agent === "opencode" || session.agent === "codex") &&
      (legacy === undefined ||
        (session.agent === "opencode" && session.pendingRespawnArgvLaunch === undefined)) &&
      session.pendingCompletedRespawnSource !== undefined &&
      session.spawnIntent === undefined &&
      session.agentLaunchId === undefined &&
      session.agentSessionId === undefined &&
      session.launchCommand === "" &&
      (auth === undefined ||
        (session.agent === "codex" &&
          auth.success &&
          auth.data.provider === "codex" &&
          auth.data.sessionId === session.id)) &&
      durableString(launchId) &&
      durableString(launchCommand),
    label,
  );
  return { agentLaunchId: launchId, launchCommand, ...(auth?.success ? { auth: auth.data } : {}) };
}

function normalizeSessionRecord(session: SessionRecord): SessionRecord {
  validateDurableSpawnFields(session);
  const pendingRespawnArgvLaunch = normalizePendingRespawnArgvLaunch(session);
  const taskDispatchReceipt = validateTaskDispatchReceipt(session);
  const normalizedSession = normalizeSessionPrBinding(session);
  const heldSendStamps = normalizeHeldSendStamps(normalizedSession.heldSendStamps);
  // The request is an equality fingerprint, never replayed as executable input.
  const birthRequest = normalizedSession.triggerBirthRequest;
  const triggerBirth =
    typeof normalizedSession.triggerBirthKey === "string" &&
    normalizedSession.triggerBirthKey.trim().length > 0 &&
    isRecord(birthRequest) &&
    birthRequest.project === normalizedSession.project &&
    (birthRequest.prompt === undefined || typeof birthRequest.prompt === "string")
      ? { triggerBirthKey: normalizedSession.triggerBirthKey, triggerBirthRequest: birthRequest }
      : {};
  const receipt = normalizedSession.handoffIdempotency;
  const handoffIdempotency =
    isRecord(receipt) &&
    typeof receipt.key === "string" &&
    receipt.key.length > 0 &&
    isRecord(receipt.request) &&
    typeof receipt.request.agent === "string" &&
    typeof receipt.successorId === "string" &&
    receipt.successorId.length > 0 &&
    Number.isSafeInteger(receipt.movedTodoItems) &&
    receipt.movedTodoItems >= 0
      ? { handoffIdempotency: receipt }
      : {};
  const handoffSourceId =
    typeof normalizedSession.handoffSourceId === "string" &&
    normalizedSession.handoffSourceId.length > 0
      ? { handoffSourceId: normalizedSession.handoffSourceId }
      : {};
  const completion = normalizedSession.telegramHandoffCompletion;
  const telegramHandoffCompletion =
    normalizedSession.status === "completed" &&
    isRecord(completion) &&
    typeof completion.sessionId === "string" &&
    completion.sessionId.length > 0 &&
    completion.sessionId !== normalizedSession.id &&
    typeof completion.attemptId === "string" &&
    completion.attemptId.length > 0
      ? {
          telegramHandoffCompletion: {
            sessionId: completion.sessionId,
            attemptId: completion.attemptId,
          },
        }
      : {};
  const stateSubscriptions = normalizeStateSubscriptions(normalizedSession.stateSubscriptions);
  const declaration = normalizeTaskStatus(normalizedSession.taskStatus);
  const taskStatus =
    declaration?.agentLaunchId === normalizedSession.agentLaunchId ? declaration : undefined;
  const reminder = normalizedSession.taskReminder;
  const todoHoldWakes = normalizeTodoHoldWakes(normalizedSession.todoHoldWakes);
  const sidecarProcs = normalizeSidecarProcs(normalizedSession.sidecarProcs);
  const sidecarLaunches: Record<string, string> = {};
  if (isRecord(normalizedSession.sidecarLaunches)) {
    for (const [name, launchId] of Object.entries(normalizedSession.sidecarLaunches)) {
      if (name.length > 0 && typeof launchId === "string" && launchId.length > 0) {
        sidecarLaunches[name] = launchId;
      }
    }
  }
  const tokenUsage = normalizeTokenUsage(normalizedSession.tokenUsage);
  const preflightTokenUsage = normalizePreflightTokenUsage(normalizedSession.preflightTokenUsage);
  const rateLimitClearFence = normalizeRateLimitClearFence(normalizedSession.rateLimitClearFence);
  const claudeStatusOwner = normalizeClaudeStatusOwner(normalizedSession.claudeStatusOwner);
  const finalQuestionAnswers = normalizeFinalQuestionAnswers(
    normalizedSession.finalQuestionAnswers,
  );
  const failedWake = normalizeTodoResumeWakeOrigin(
    normalizedSession.submitFailedMessage?.todoResumeWake,
  );
  const parsedAuth =
    normalizedSession.auth === undefined
      ? undefined
      : authSessionSchema.safeParse(normalizedSession.auth);
  if (parsedAuth && !parsedAuth.success) {
    throw new InvalidSessionMetadataError(
      `Invalid session metadata auth for ${normalizedSession.id}: ${parsedAuth.error.message}`,
    );
  }
  const auth = parsedAuth?.data;
  // Records written before the rename carry the hold as launchUnconfirmedAt;
  // read it once here so an existing hold survives, and write only the new name.
  const legacyUnconfirmed = (normalizedSession as { launchUnconfirmedAt?: unknown })
    .launchUnconfirmedAt;
  const submitUnconfirmedAt =
    normalizedSession.submitUnconfirmedAt ??
    (typeof legacyUnconfirmed === "string" ? legacyUnconfirmed : undefined);
  const queuedMessages = normalizedSession.queuedMessages
    ? normalizeQueuedMessagesState(normalizedSession.queuedMessages)
    : undefined;
  const submitInputReceipt = normalizeSubmitInputReceipt(normalizedSession.submitInputReceipt);
  const workspaceId = workspaceIdOf(normalizedSession);
  const rawPrAlertTransfer: unknown = normalizedSession.prAlertTransfer;
  let prAlertTransfer: SessionRecord["prAlertTransfer"];
  if (rawPrAlertTransfer !== undefined) {
    if (
      !isRecord(rawPrAlertTransfer) ||
      (rawPrAlertTransfer["kind"] !== "owner" && rawPrAlertTransfer["kind"] !== "suppressed") ||
      typeof rawPrAlertTransfer["predecessorWorkspaceId"] !== "string" ||
      !rawPrAlertTransfer["predecessorWorkspaceId"].trim() ||
      typeof rawPrAlertTransfer["predecessorSessionId"] !== "string" ||
      !rawPrAlertTransfer["predecessorSessionId"].trim()
    )
      throw new Error("Invalid PR alert transfer metadata");
    prAlertTransfer = {
      kind: rawPrAlertTransfer["kind"],
      predecessorWorkspaceId: rawPrAlertTransfer["predecessorWorkspaceId"],
      predecessorSessionId: rawPrAlertTransfer["predecessorSessionId"],
    };
  }
  const closeoutOwner =
    typeof normalizedSession.closeoutOwner === "boolean"
      ? normalizedSession.closeoutOwner
      : normalizedSession.restrictWrites !== true &&
        normalizedSession.worktree === true &&
        workspaceId === normalizedSession.id;
  return {
    id: normalizedSession.id,
    project: normalizedSession.project,
    ...triggerBirth,
    ...handoffIdempotency,
    ...handoffSourceId,
    ...(handoffSourceId.handoffSourceId && normalizedSession.handoffLaunchUnconfirmed === true
      ? { handoffLaunchUnconfirmed: true as const }
      : {}),
    ...telegramHandoffCompletion,
    // Legacy on-disk records only have `deskId` (or neither field); this is
    // where a pre-workspaceId record gets migrated in memory on every read.
    // Delegates to workspaceIdOf so the `deskId ?? id` fallback chain itself
    // stays written in exactly one place (session-desk.ts).
    workspaceId,
    agent: normalizedSession.agent,
    ...(normalizedSession.model ? { model: normalizedSession.model } : {}),
    ...(normalizedSession.reasoningEffort !== undefined
      ? { reasoningEffort: normalizedSession.reasoningEffort }
      : {}),
    ...(normalizedSession.claudeEffort ? { claudeEffort: normalizedSession.claudeEffort } : {}),
    ...(normalizedSession.mode !== undefined ? { mode: normalizedSession.mode } : {}),
    ...(normalizedSession.planMode !== undefined ? { planMode: normalizedSession.planMode } : {}),
    ...(normalizedSession.restrictWrites !== undefined
      ? { restrictWrites: normalizedSession.restrictWrites }
      : {}),
    closeoutOwner,
    ...(prAlertTransfer ? { prAlertTransfer } : {}),
    ...(normalizedSession.allowedTriggers !== undefined
      ? { allowedTriggers: normalizedSession.allowedTriggers }
      : {}),
    ...(Array.isArray(normalizedSession.blockedTriggerNotices) &&
    normalizedSession.blockedTriggerNotices.every((id) => typeof id === "string")
      ? { blockedTriggerNotices: normalizedSession.blockedTriggerNotices }
      : {}),
    ...(normalizedSession.selfDestruct ? { selfDestruct: normalizedSession.selfDestruct } : {}),
    ...(normalizedSession.agentSessionId
      ? { agentSessionId: normalizedSession.agentSessionId }
      : {}),
    ...(normalizedSession.agentLaunchId ? { agentLaunchId: normalizedSession.agentLaunchId } : {}),
    ...(isTaskStatusRevision(normalizedSession.taskStatusRevision)
      ? { taskStatusRevision: normalizedSession.taskStatusRevision }
      : {}),
    ...(taskStatus ? { taskStatus } : {}),
    ...(typeof normalizedSession.notifiedDeclaration === "string" &&
    normalizedSession.notifiedDeclaration
      ? { notifiedDeclaration: normalizedSession.notifiedDeclaration }
      : {}),
    ...(isTaskStatusRevision(normalizedSession.taskStatusWriteSeq)
      ? { taskStatusWriteSeq: normalizedSession.taskStatusWriteSeq }
      : {}),
    ...(normalizedSession.cursorRestoreBoundary &&
    typeof normalizedSession.cursorRestoreBoundary.filePath === "string" &&
    Number.isSafeInteger(normalizedSession.cursorRestoreBoundary.offset) &&
    normalizedSession.cursorRestoreBoundary.offset >= 0
      ? { cursorRestoreBoundary: normalizedSession.cursorRestoreBoundary }
      : {}),
    ...(typeof normalizedSession.codexRestoreStartedAt === "string" &&
    Number.isFinite(Date.parse(normalizedSession.codexRestoreStartedAt))
      ? { codexRestoreStartedAt: normalizedSession.codexRestoreStartedAt }
      : {}),
    ...(typeof normalizedSession.restoredAt === "string" &&
    Number.isFinite(Date.parse(normalizedSession.restoredAt))
      ? { restoredAt: normalizedSession.restoredAt }
      : {}),
    prompt: normalizedSession.prompt,
    ...(normalizedSession.spawnIntent !== undefined
      ? {
          spawnIntent: {
            ...normalizedSession.spawnIntent,
            request: normalizeWorkspaceReuse(normalizedSession.spawnIntent.request),
          },
        }
      : {}),
    ...(normalizedSession.spawnReceipt !== undefined
      ? { spawnReceipt: normalizedSession.spawnReceipt }
      : {}),
    ...(normalizedSession.pendingCompletedRespawnSource !== undefined
      ? { pendingCompletedRespawnSource: normalizedSession.pendingCompletedRespawnSource }
      : {}),
    ...(pendingRespawnArgvLaunch ? { pendingRespawnArgvLaunch } : {}),
    ...(taskDispatchReceipt ? { taskDispatchReceipt } : {}),
    ...(normalizedSession.originalTaskPrompt
      ? { originalTaskPrompt: normalizedSession.originalTaskPrompt }
      : {}),
    ...(typeof normalizedSession.taskId === "string" && normalizedSession.taskId !== ""
      ? { taskId: normalizedSession.taskId }
      : {}),
    ...(normalizedSession.taskDataVersion === 1 ? { taskDataVersion: 1 } : {}),
    ...(normalizedSession.startupAttachmentIds
      ? { startupAttachmentIds: normalizedSession.startupAttachmentIds }
      : {}),
    branch: normalizedSession.branch,
    ...(normalizedSession.branchSource ? { branchSource: normalizedSession.branchSource } : {}),
    ...(normalizedSession.pr ? { pr: normalizedSession.pr } : {}),
    worktree: normalizedSession.worktree,
    worktreePath: normalizedSession.worktreePath,
    tmuxSession: normalizedSession.tmuxSession,
    launchCommand: normalizedSession.launchCommand,
    status:
      normalizedSession.status === "stopped" && normalizedSession.stopReason === "token_budget"
        ? "budget_limited"
        : normalizedSession.status,
    ...(normalizedSession.stopReason ? { stopReason: normalizedSession.stopReason } : {}),
    ...(normalizedSession.tokenBudgetOverride === true ? { tokenBudgetOverride: true } : {}),
    ...(tokenUsage ? { tokenUsage } : {}),
    ...(preflightTokenUsage ? { preflightTokenUsage } : {}),
    createdAt: normalizedSession.createdAt,
    updatedAt: normalizedSession.updatedAt,
    ...(normalizedSession.lastOpenedAt ? { lastOpenedAt: normalizedSession.lastOpenedAt } : {}),
    ...(normalizedSession.retainInList ? { retainInList: true } : {}),
    // deskId is legacy-read-only from here on (see the field's doc comment
    // in types.ts): keep passing through an existing value so old records
    // stay legible, but nothing writes a fresh one.
    ...(normalizedSession.deskId ? { deskId: normalizedSession.deskId } : {}),
    ...(normalizedSession.slots ? { slots: normalizedSession.slots } : {}),
    ...(normalizedSession.terminalSlotsCaptured === true
      ? { terminalSlotsCaptured: true as const }
      : {}),
    ...(normalizedSession.sidecarNames ? { sidecarNames: normalizedSession.sidecarNames } : {}),
    ...(normalizedSession.sidecarPorts ? { sidecarPorts: normalizedSession.sidecarPorts } : {}),
    ...(sidecarProcs ? { sidecarProcs } : {}),
    ...(Object.keys(sidecarLaunches).length > 0 ? { sidecarLaunches } : {}),
    ...(normalizedSession.staleSidecars ? { staleSidecars: normalizedSession.staleSidecars } : {}),
    ...(normalizedSession.pipeline
      ? { pipeline: normalizePipelineState(normalizedSession.pipeline) }
      : {}),
    ...(queuedMessages ? { queuedMessages } : {}),
    ...(heldSendStamps !== undefined ? { heldSendStamps } : {}),
    ...(finalQuestionAnswers !== undefined ? { finalQuestionAnswers } : {}),
    ...(submitInputReceipt !== undefined ? { submitInputReceipt } : {}),
    ...(submitUnconfirmedAt ? { submitUnconfirmedAt } : {}),
    ...(typeof normalizedSession.submitRequeuedMessage === "string"
      ? { submitRequeuedMessage: normalizedSession.submitRequeuedMessage }
      : {}),
    ...(normalizedSession.submitFailedMessage &&
    typeof normalizedSession.submitFailedMessage.message === "string" &&
    typeof normalizedSession.submitFailedMessage.at === "string"
      ? {
          submitFailedMessage: {
            message: normalizedSession.submitFailedMessage.message,
            at: normalizedSession.submitFailedMessage.at,
            ...(failedWake ? { todoResumeWake: failedWake } : {}),
            ...(normalizedSession.submitFailedMessage.consentHeld === true
              ? { consentHeld: true as const }
              : {}),
          },
        }
      : {}),
    ...(normalizedSession.queuedMessageTyped &&
    typeof normalizedSession.queuedMessageTyped.message === "string" &&
    typeof normalizedSession.queuedMessageTyped.typedAt === "string"
      ? {
          queuedMessageTyped: normalizeQueuedMessageTyped(normalizedSession.queuedMessageTyped),
        }
      : {}),
    ...(normalizedSession.scheduledWake ? { scheduledWake: normalizedSession.scheduledWake } : {}),
    ...(normalizedSession.intervalWake ? { intervalWake: normalizedSession.intervalWake } : {}),
    ...(normalizedSession.dailyWake ? { dailyWake: normalizedSession.dailyWake } : {}),
    ...(!isTerminalSessionStatus(normalizedSession.status) && normalizedSession.rateLimitedAt
      ? { rateLimitedAt: normalizedSession.rateLimitedAt }
      : {}),
    ...(!isTerminalSessionStatus(normalizedSession.status) &&
    normalizedSession.rateLimitedAt &&
    typeof normalizedSession.rateLimitResetAt === "string" &&
    Number.isFinite(Date.parse(normalizedSession.rateLimitResetAt))
      ? { rateLimitResetAt: new Date(normalizedSession.rateLimitResetAt).toISOString() }
      : {}),
    ...(rateLimitClearFence ? { rateLimitClearFence } : {}),
    ...(claudeStatusOwner ? { claudeStatusOwner } : {}),
    ...(normalizedSession.serverErrorAt ? { serverErrorAt: normalizedSession.serverErrorAt } : {}),
    ...(typeof normalizedSession.serverErrorReactivationAttempts === "number" &&
    Number.isInteger(normalizedSession.serverErrorReactivationAttempts) &&
    normalizedSession.serverErrorReactivationAttempts >= 0 &&
    normalizedSession.serverErrorReactivationAttempts <= AUTOMATIC_REMINDER_MAX_ATTEMPTS
      ? { serverErrorReactivationAttempts: normalizedSession.serverErrorReactivationAttempts }
      : {}),
    ...(normalizedSession.authChangePing &&
    typeof normalizedSession.authChangePing.key === "string" &&
    normalizedSession.authChangePing.key !== "" &&
    typeof normalizedSession.authChangePing.pinged === "boolean" &&
    Number.isInteger(normalizedSession.authChangePing.attempts) &&
    normalizedSession.authChangePing.attempts >= 0 &&
    normalizedSession.authChangePing.attempts <= AUTH_CHANGE_PING_MAX_ATTEMPTS
      ? { authChangePing: normalizedSession.authChangePing }
      : {}),
    ...(normalizedSession.todoNudge &&
    typeof normalizedSession.todoNudge.fingerprint === "string" &&
    /^[a-f0-9]{64}$/.test(normalizedSession.todoNudge.fingerprint) &&
    Number.isInteger(normalizedSession.todoNudge.attempts) &&
    normalizedSession.todoNudge.attempts >= 0 &&
    normalizedSession.todoNudge.attempts <= AUTOMATIC_REMINDER_MAX_ATTEMPTS
      ? { todoNudge: normalizedSession.todoNudge }
      : {}),
    ...(normalizedSession.snapshotNudge &&
    typeof normalizedSession.snapshotNudge.fingerprint === "string" &&
    /^[a-f0-9]{64}$/.test(normalizedSession.snapshotNudge.fingerprint) &&
    Number.isInteger(normalizedSession.snapshotNudge.attempts) &&
    normalizedSession.snapshotNudge.attempts >= 0 &&
    normalizedSession.snapshotNudge.attempts <= AUTOMATIC_REMINDER_MAX_ATTEMPTS
      ? { snapshotNudge: normalizedSession.snapshotNudge }
      : {}),
    ...normalizeRuntimeRecovery(normalizedSession.runtimeRecovery),
    ...(reminder &&
    isTaskStatusRevision(reminder.revision) &&
    Number.isInteger(reminder.attempts) &&
    reminder.attempts >= 1 &&
    reminder.attempts <= AUTOMATIC_REMINDER_MAX_ATTEMPTS &&
    typeof reminder.attemptedAt === "string" &&
    Number.isFinite(Date.parse(reminder.attemptedAt))
      ? {
          taskReminder: {
            revision: reminder.revision,
            attempts: reminder.attempts,
            attemptedAt: reminder.attemptedAt,
            ...(reminder.clarified === true ? { clarified: true as const } : {}),
            ...(reminder.escalated === true ? { escalated: true as const } : {}),
          },
        }
      : {}),
    ...(todoHoldWakes ? { todoHoldWakes } : {}),
    ...(normalizedSession.claudeAccountId
      ? { claudeAccountId: normalizedSession.claudeAccountId }
      : {}),
    ...(auth ? { auth } : {}),
    ...(normalizedSession.useHostAuth ? { useHostAuth: normalizedSession.useHostAuth } : {}),
    ...(stateSubscriptions ? { stateSubscriptions } : {}),
    ...(normalizedSession.error ? { error: normalizedSession.error } : {}),
    ...(normalizedSession.error &&
    (normalizedSession.errorSource === "inferred_runtime_exit" ||
      normalizedSession.errorSource === "runtime_probe" ||
      normalizedSession.errorSource === "other")
      ? { errorSource: normalizedSession.errorSource }
      : {}),
    ...(normalizedSession.todoLedgerVersion === 1 ? { todoLedgerVersion: 1 as const } : {}),
  };
}

function normalizeServiceInstanceRecord(service: ServiceInstanceRecord): ServiceInstanceRecord {
  return {
    sessionId: service.sessionId,
    project: service.project,
    serviceId: service.serviceId,
    ...(service.port !== undefined ? { port: service.port } : {}),
    command: service.command,
    cwd: service.cwd,
    tmuxSession: service.tmuxSession,
    status: service.status,
    createdAt: service.createdAt,
    updatedAt: service.updatedAt,
    ...(service.error ? { error: service.error } : {}),
  };
}

type SessionWriteObserver = (session: SessionRecord, journalEdge?: true) => void;
const sessionWriteObservers = new Map<string, Set<SessionWriteObserver>>();

export function observeSessionWrites(dataDir: string, observer: SessionWriteObserver): () => void {
  const key = resolve(dataDir);
  const observers = sessionWriteObservers.get(key) ?? new Set<SessionWriteObserver>();
  observers.add(observer);
  sessionWriteObservers.set(key, observers);
  return () => {
    observers.delete(observer);
    if (observers.size === 0) sessionWriteObservers.delete(key);
  };
}

const committedSessionWriteErrors = new WeakMap<
  object,
  { dataDir: string; session: SessionRecord }
>();

/** Consume proof for this exact attempted write; cached readback is not proof. */
export function consumeCommittedSessionWrite(
  error: unknown,
  dataDir: string,
  session: SessionRecord,
): boolean {
  if (typeof error !== "object" || error === null) return false;
  const committed = committedSessionWriteErrors.get(error);
  committedSessionWriteErrors.delete(error);
  return committed?.dataDir === resolve(dataDir) && committed.session === session;
}

function writeSessionRecordLocked(
  dataDir: string,
  path: string,
  previous: SessionRecord | null,
  record: SessionRecord,
  flush = false,
): boolean {
  const edge = sessionJournalEdge(previous, record);
  if (edge && record.taskId) {
    const canonical = sessionFilePath(realpathSync(dataDir), record.project, record.id);
    writeSessionWithJournalEdge(canonical, { ...record, taskId: record.taskId }, edge);
    return true;
  }
  writeJsonFile(path, record, flush);
  return false;
}

function finishSessionWrite(
  dataDir: string,
  path: string,
  record: SessionRecord,
  queuedEdge: boolean,
): void {
  const observers = sessionWriteObservers.get(resolve(dataDir));
  for (const observer of observers ?? []) {
    if (queuedEdge) observer(record, true);
    else observer(record);
  }
  writeSessionIndexEntry(dataDir, record.id, path);
}

export function writeSession(dataDir: string, session: SessionRecord): void {
  const path = sessionFilePath(dataDir, session.project, session.id);
  let normalized: SessionRecord;
  let queuedEdge: boolean;
  try {
    normalized = normalizeSessionRecord(session);
    queuedEdge = withSessionRecordLock(dataDir, normalized, SESSION_RECORD_WRITE_WAIT_MS, () => {
      let previous: SessionRecord | null = null;
      const live = lstatPresent(path);
      if (live) {
        if (!live.isFile() || live.nlink !== 1) {
          throw new Error(`Invalid live session record: ${normalized.id}`);
        }
        try {
          previous = readRawSessionFile(path);
        } catch (error) {
          if (!(error instanceof InvalidSessionMetadataError)) throw error;
        }
      } else {
        const archived = archivedSessionFilePath(dataDir, normalized.project, normalized.id);
        if (lstatPresent(archived))
          throw new Error(`Session record has been archived: ${normalized.id}`);
      }
      return writeSessionRecordLocked(dataDir, path, previous, normalized);
    });
  } catch (error) {
    if (typeof error === "object" && error !== null) committedSessionWriteErrors.delete(error);
    throw error;
  }
  try {
    finishSessionWrite(dataDir, path, normalized, queuedEdge);
  } catch (error) {
    if (typeof error === "object" && error !== null)
      committedSessionWriteErrors.set(error, { dataDir: resolve(dataDir), session });
    throw error;
  }
}

function normalizeTaskDispatchEnvelope(session: SessionRecord): SessionRecord {
  const record = normalizeSessionRecord(session);
  const { spawnIntent: intent, taskDispatchReceipt: receipt } = record;
  durableCheck(
    receipt !== undefined &&
      record.spawnReceipt !== undefined &&
      record.status === "spawning" &&
      record.worktree &&
      isAbsolute(record.worktreePath) &&
      !record.worktreePath.includes("\0") &&
      record.branch === receipt.plan.branch &&
      (receipt.plan.kind === "fresh" || receipt.plan.workspacePath === record.worktreePath) &&
      record.tmuxSession === record.id &&
      record.launchCommand === "" &&
      record.agentLaunchId === undefined &&
      Number.isFinite(Date.parse(record.createdAt)) &&
      Number.isFinite(Date.parse(record.updatedAt)) &&
      intent?.phase === "queued" &&
      intent.request.taskId === receipt.taskId &&
      intent.request.reuseWorkspaceSessionId === undefined &&
      intent.request.prAlertOwner !== true &&
      intent.startupAttachments.length === 0 &&
      intent.pane === undefined &&
      intent.submission.state === "pending" &&
      intent.submission.ackBaseline === undefined,
    "queued task dispatch envelope",
  );
  return record;
}

export function decodeTaskDispatchEnvelope(raw: string): SessionRecord {
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    throw new InvalidSessionMetadataError("Invalid task dispatch envelope JSON");
  }
  if (!isSessionRecord(value))
    throw new InvalidSessionMetadataError("Invalid task dispatch envelope shape");
  return normalizeTaskDispatchEnvelope(value);
}

interface TaskDispatchPublicationFile {
  record: SessionRecord;
  stat: FileFingerprint & { dev: number };
}

function readTaskDispatchPublication(path: string): TaskDispatchPublicationFile | null {
  const projectDir = dirname(path);
  for (const dir of [dirname(projectDir), projectDir]) {
    const stat = lstatPresent(dir);
    if (!stat) return null;
    if (!stat.isDirectory()) throw new Error("Invalid task dispatch publication directory");
  }
  const expected = lstatPresent(path);
  if (!expected) return null;
  if (!expected.isFile() || expected.nlink !== 1)
    throw new Error("Invalid task dispatch publication file");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    if (
      !opened.isFile() ||
      opened.nlink !== 1 ||
      opened.dev !== expected.dev ||
      !sameFingerprint(opened, expected)
    )
      throw new Error("Task dispatch publication file changed while reading");
    return { record: normalizeSessionRecord(readRawSessionFile(path, fd)), stat: opened };
  } finally {
    closeSync(fd);
  }
}

function readTaskDispatchPublicationLocked(
  path: string,
  archivePath: string,
  candidate: SessionRecord,
): { kind: "live" | "archived"; publication: TaskDispatchPublicationFile } | null {
  const live = readTaskDispatchPublication(path);
  const archived = readTaskDispatchPublication(archivePath);
  if (live && archived) throw new Error("Task dispatch session exists both live and archived");
  const publication = live ?? archived;
  if (!publication) return null;
  if (!isDeepStrictEqual(publication.record.taskDispatchReceipt, candidate.taskDispatchReceipt))
    throw new Error("Task dispatch session receipt mismatch");
  return { kind: live ? "live" : "archived", publication };
}

function syncTaskDispatchEntry(
  path: string,
  directory: boolean,
  expected?: TaskDispatchPublicationFile["stat"],
): void {
  const mode = directory ? constants.O_DIRECTORY : constants.O_NONBLOCK;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | mode);
  try {
    const opened = fstatSync(fd);
    const verify = (): void => {
      const current = lstatSync(path);
      if (
        !(directory ? current.isDirectory() : current.isFile() && current.nlink === 1) ||
        current.dev !== opened.dev ||
        current.ino !== opened.ino ||
        (expected && (opened.dev !== expected.dev || !sameFingerprint(current, expected)))
      )
        throw new Error("Task dispatch publication changed before durability confirmation");
    };
    verify();
    fsyncSync(fd);
    verify();
  } finally {
    closeSync(fd);
  }
}

function syncTaskDispatchPublication(
  dataDir: string,
  path: string,
  publication: TaskDispatchPublicationFile,
  formerLivePath?: string,
): void {
  syncTaskDispatchEntry(path, false, publication.stat);
  const projectDir = dirname(path);
  syncTaskDispatchEntry(projectDir, true);
  syncTaskDispatchEntry(dirname(projectDir), true);
  if (formerLivePath) {
    // An archive is a cross-directory rename. Persist removal of the live name too.
    const formerProject = dirname(formerLivePath);
    const formerNamespace = dirname(formerProject);
    if (lstatPresent(formerProject)) syncTaskDispatchEntry(formerProject, true);
    if (lstatPresent(formerNamespace)) syncTaskDispatchEntry(formerNamespace, true);
  }
  syncTaskDispatchEntry(dataDir, true);
}

/** Inspect an exact receipt without confirming durability for outbox acknowledgment. */
export function inspectTaskDispatchSession(
  dataDir: string,
  candidate: SessionRecord,
): { kind: "live" | "archived"; record: SessionRecord } | null {
  const normalized = normalizeTaskDispatchEnvelope(candidate);
  const dataRoot = realpathSync(dataDir);
  const path = sessionFilePath(dataRoot, normalized.project, normalized.id);
  const archivePath = archivedSessionFilePath(dataRoot, normalized.project, normalized.id);
  return withSessionRecordLock(dataRoot, normalized, SESSION_RECORD_WRITE_WAIT_MS, () => {
    const existing = readTaskDispatchPublicationLocked(path, archivePath, normalized);
    return existing && { kind: existing.kind, record: existing.publication.record };
  });
}

/** Publish the owned outbox record once without rewriting a live or archived successor state. */
export function publishTaskDispatchSession(
  dataDir: string,
  candidate: SessionRecord,
  beforeCreate?: () => false,
): { kind: "live" | "archived"; record: SessionRecord } | null;
export function publishTaskDispatchSession<T extends undefined | false>(
  dataDir: string,
  candidate: SessionRecord,
  beforeCreate: () => T,
):
  | { kind: "created" | "live" | "archived"; record: SessionRecord }
  | (false extends T ? null : never);
export function publishTaskDispatchSession(
  dataDir: string,
  candidate: SessionRecord,
  beforeCreate: () => void,
): { kind: "created" | "live" | "archived"; record: SessionRecord };
export function publishTaskDispatchSession(
  dataDir: string,
  candidate: SessionRecord,
  beforeCreate?: () => unknown,
): { kind: "created" | "live" | "archived"; record: SessionRecord } | null {
  const normalized = normalizeTaskDispatchEnvelope(candidate);
  const dataRoot = realpathSync(dataDir);
  const path = sessionFilePath(dataRoot, normalized.project, normalized.id);
  const archivePath = archivedSessionFilePath(dataRoot, normalized.project, normalized.id);
  const result = withSessionRecordLock(dataRoot, normalized, SESSION_RECORD_WRITE_WAIT_MS, () => {
    const existing = readTaskDispatchPublicationLocked(path, archivePath, normalized);
    if (existing) {
      const live = existing.kind === "live";
      syncTaskDispatchPublication(
        dataRoot,
        live ? path : archivePath,
        existing.publication,
        live ? undefined : path,
      );
      return { kind: existing.kind, record: existing.publication.record };
    }
    if (!beforeCreate || beforeCreate() === false) return null;
    const queuedEdge = writeSessionRecordLocked(dataRoot, path, null, normalized, true);
    const published = readTaskDispatchPublication(path);
    if (
      !published ||
      !isDeepStrictEqual(published.record.taskDispatchReceipt, normalized.taskDispatchReceipt)
    )
      throw new Error("Task dispatch publication was not written");
    syncTaskDispatchPublication(dataRoot, path, published);
    return {
      kind: "created" as const,
      record: normalized,
      queuedEdge,
    };
  });
  if (!result) return null;
  const { kind, record, queuedEdge } = result;
  if (kind === "created")
    finishSessionWrite(
      dataDir,
      sessionFilePath(dataDir, record.project, record.id),
      record,
      queuedEdge,
    );
  return { kind, record };
}

// Deletes cache entries under rootDir that weren't in this listing's visited
// set — a real path-boundary check (trailing separator), not a raw string
// prefix, so a sibling dir sharing rootDir as a string prefix (e.g.
// "/data/sessions-old" vs "/data/sessions") is never mistaken for a child.
function pruneStaleSessionFileCacheEntries(rootDir: string, visited: Set<string>): void {
  const rootPrefix = rootDir + sep;
  for (const cachedPath of sessionFileCache.keys()) {
    if (cachedPath.startsWith(rootPrefix) && !visited.has(cachedPath)) {
      sessionFileCache.delete(cachedPath);
    }
  }
}

interface CachedDirListing extends FileFingerprint {
  names: readonly string[];
}

// Keyed on the absolute subdirectory path under dataDir/sessions. That dir
// holds a handful of project dirs next to one log-shard dir per session
// (sessions/<id>/), hundreds on a live fleet, none holding *.json. Caches the
// *.json FILE NAMES only: content still goes through readSessionFileCached's
// per-file fingerprint.
const sessionDirListingCache = new Map<string, CachedDirListing>();

// A listing is stored only when the directory mtime was older than this at
// the moment before its readdir: a mutation landing after the readdir but
// inside the same timestamp tick as the pre-readdir stat is never cached.
const DIR_LISTING_MIN_AGE_MS = 1_000;

// Same path-boundary rule as pruneStaleSessionFileCacheEntries, over the
// directory entries of this listing rather than its files.
function pruneStaleSessionDirListingEntries(rootDir: string, visitedDirs: Set<string>): void {
  const rootPrefix = rootDir + sep;
  for (const cachedDir of sessionDirListingCache.keys()) {
    if (cachedDir.startsWith(rootPrefix) && !visitedDirs.has(cachedDir)) {
      sessionDirListingCache.delete(cachedDir);
    }
  }
}

// The *.json entries of one subdirectory of dataDir/sessions, served from
// cache while the directory's own fingerprint is unchanged. Sound because the
// directory mtime advances on every entry create, rename and unlink; ino also
// changes on rm -r + mkdir unless the inode is reused, and then the fresh
// mtime catches it.
function listSessionDirJsonNames(dir: string): readonly string[] {
  const fingerprint = statFingerprint(dir);
  if (!fingerprint) {
    // Vanished between the root readdir and this stat, or unreadable: an
    // uncached listing skips a vanished dir and throws any other error.
    sessionDirListingCache.delete(dir);
    return readJsonNames(dir) ?? [];
  }

  const cached = sessionDirListingCache.get(dir);
  if (cached && sameFingerprint(cached, fingerprint)) {
    return cached.names;
  }

  // Eligibility is decided BEFORE the readdir: a snapshot young when taken
  // stays uncached however long this reader stalls before storing it.
  const cacheable = Date.now() - fingerprint.mtimeMs > DIR_LISTING_MIN_AGE_MS;
  const names = readJsonNames(dir);
  if (!names) {
    sessionDirListingCache.delete(dir);
    return [];
  }
  // Keyed on the PRE-readdir fingerprint: a mutation between the stat and the
  // readdir is stored under the older mtime, so the next stat misses once.
  if (cacheable) {
    sessionDirListingCache.set(dir, {
      ino: fingerprint.ino,
      mtimeMs: fingerprint.mtimeMs,
      size: fingerprint.size,
      names,
    });
  }
  return names;
}

interface SessionListingOptions {
  strict: boolean;
  select?: (session: SessionRecord) => boolean;
}

// foldProjectCase also reads every project dir whose name matches a requested
// project ignoring ASCII case: on a case-insensitive volume, projects Fold and
// fold share one directory, named after whichever was written first.
export function listSessions(
  dataDir: string,
  projects: readonly string[] = [],
  options?: SessionListingOptions & { foldProjectCase?: boolean },
): SessionRecord[] {
  return collectSessions(
    dataDir,
    options?.foldProjectCase ? projects.map((project) => project.toLowerCase()) : projects,
    (path) =>
      options?.strict
        ? readSessionFileCached(dataDir, path, true)
        : tryReadSessionFile(dataDir, path),
    options?.strict,
    options?.select,
    options?.foldProjectCase,
  );
}

function collectSessions(
  dataDir: string,
  projects: readonly string[],
  read: (path: string) => SessionRecord | null,
  strict = false,
  select?: (session: SessionRecord) => boolean,
  foldProjectCase = false,
): SessionRecord[] {
  const rootDir = join(dataDir, "sessions");
  const readRoot = () => readdirSync(rootDir, { withFileTypes: true });
  const entries = strict ? readUnlessVanished(readRoot) : existsSync(rootDir) ? readRoot() : null;
  if (!entries) {
    pruneStaleSessionFileCacheEntries(rootDir, new Set());
    pruneStaleSessionDirListingEntries(rootDir, new Set());
    return [];
  }

  const sessions: SessionRecord[] = [];
  const visited = new Set<string>();
  const visitedDirs = new Set<string>();
  for (const entry of entries) {
    const dirProject = foldProjectCase ? entry.name.toLowerCase() : entry.name;
    if (projects.length && !projects.includes(dirProject)) continue;
    if (strict && entry.isSymbolicLink()) {
      throw new InvalidSessionMetadataError(`Unexpected session project symlink: ${entry.name}`);
    }
    if (!entry.isDirectory()) continue;
    const projectDir = join(rootDir, entry.name);
    visitedDirs.add(projectDir);
    for (const fileName of listSessionDirJsonNames(projectDir)) {
      const filePath = join(projectDir, fileName);
      visited.add(filePath);
      const session = read(filePath);
      if (session && (!select || select(session))) {
        sessions.push(session);
      }
    }
  }

  if (!projects.length) {
    pruneStaleSessionFileCacheEntries(rootDir, visited);
    pruneInvalidSessionLogEntries(rootDir, visited);
    pruneStaleSessionDirListingEntries(rootDir, visitedDirs);
  }

  sessions.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  return sessions;
}

export function readSession(dataDir: string, sessionId: string): SessionRecord | null {
  const path = findSessionFilePath(dataDir, sessionId);
  return path ? readSessionFileCached(dataDir, path) : null;
}

function findArchivedSessionFilePath(dataDir: string, sessionId: string): string | null {
  const root = join(dataDir, "sessions-archive");
  if (!existsSync(root)) return null;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const path = archivedSessionFilePath(dataDir, entry.name, sessionId);
    if (existsSync(path)) return path;
  }
  return null;
}

export function archivedSessionRecordExists(dataDir: string, sessionId: string): boolean {
  return findArchivedSessionFilePath(dataDir, sessionId) !== null;
}

// Archived record lookup for the Telegram topic GC. Throws on an unreadable
// or invalid file (unknown, never "missing").
export function readArchivedSession(dataDir: string, sessionId: string): SessionRecord | null {
  const path = findArchivedSessionFilePath(dataDir, sessionId);
  return path ? readSessionFile(dataDir, path) : null;
}

// Scope projects before listing directories and apply the predicate before reading records.
export function listArchivedSessions(
  dataDir: string,
  include: (projectId: string, sessionId: string) => boolean,
  projects?: ReadonlySet<string>,
  options?: SessionListingOptions,
): SessionRecord[] {
  const root = join(dataDir, "sessions-archive");
  const sessions: SessionRecord[] = [];
  const visited = new Set<string>();
  const visitedDirs = new Set<string>();
  for (const projectEntry of readUnlessVanished(() => readdirSync(root, { withFileTypes: true })) ??
    []) {
    if (projects && !projects.has(projectEntry.name)) continue;
    if (options?.strict && projectEntry.isSymbolicLink()) {
      throw new InvalidSessionMetadataError(
        `Unexpected archived session project symlink: ${projectEntry.name}`,
      );
    }
    if (!projectEntry.isDirectory()) continue;
    const projectDir = join(root, projectEntry.name);
    visitedDirs.add(projectDir);
    for (const fileName of listSessionDirJsonNames(projectDir)) {
      const filePath = join(projectDir, fileName);
      visited.add(filePath);
      if (!include(projectEntry.name, fileName.slice(0, -".json".length))) continue;
      try {
        const session = readSessionFileCached(dataDir, filePath, options?.strict);
        if (!options?.select || options.select(session)) sessions.push(session);
      } catch (error) {
        if (
          options?.strict ||
          (!(error instanceof InvalidSessionMetadataError) && !isEnoentCause(error))
        ) {
          throw error;
        }
      }
    }
  }
  pruneStaleSessionFileCacheEntries(root, visited);
  pruneStaleSessionDirListingEntries(root, visitedDirs);
  return sessions;
}

// Group archival for session GC: moves eligible members' records (and their
// per-session log shard dir, if any) out of dataDir/sessions/ into the
// sibling dataDir/sessions-archive/ tree, then rewrites the index once. Files
// move first, the index second — a crash in between leaves stale index
// entries that findSessionFilePath already self-heals (it deletes an
// indexed-but-missing entry on its next lookup). Un-archiving is `mv` back
// into sessions/<project>/<id>.json; the next findSessionFilePath scan or
// writeSession repairs the index.
//
// A member that is workspaceIdOf() of any record staying in sessions/ (any
// project) is not moved: archiving a desk anchor strands its dependents.
// Those ids come back in retainedAnchorIds. Invalid record files are skipped
// by listSessions and hold no anchor.
export function archiveSessions(
  dataDir: string,
  members: readonly Pick<SessionRecord, "id" | "project">[],
  resolveSlots?: (record: SessionRecord) => Pick<SessionRecord, "slots"> | null,
  canArchive?: (record: SessionRecord) => boolean,
): { archivedIds: string[]; retainedAnchorIds: string[]; archiveDir: string } {
  const archiveDir = join(dataDir, "sessions-archive");
  const retainedAnchorIds: string[] = [];
  const memberProjects = new Map(members.map(({ id, project }) => [id, project]));
  const observed = new Map<string, FileFingerprint>();
  const current = collectSessions(dataDir, [], (path) => {
    const expected = statFingerprint(path);
    const record = tryReadSessionFile(dataDir, path, false);
    if (expected && record) observed.set(path, expected);
    return record;
  });
  const heldAnchorIds = new Set(
    current.filter((record) => !memberProjects.has(record.id)).map(workspaceIdOf),
  );
  const dependents = new Map<string, string[]>();
  for (const record of current) {
    const anchor = workspaceIdOf(record);
    if (anchor === record.id || !memberProjects.has(record.id)) continue;
    const ids = dependents.get(anchor) ?? [];
    ids.push(record.id);
    dependents.set(anchor, ids);
  }
  const captures = new Map<string, SessionRecord>();
  const deferred = new Set<string>();
  if (resolveSlots) {
    // Resolve before renaming so siblings can still read legacy anchors.
    for (const record of current) {
      if (
        memberProjects.get(record.id) !== record.project ||
        heldAnchorIds.has(record.id) ||
        record.status !== "stopped" ||
        !record.launchCommand.trim()
      )
        continue;
      const path = sessionFilePath(dataDir, record.project, record.id);
      try {
        const input = withSessionRecordLock(dataDir, record, 0, () => {
          const expected = lstatPresent(path);
          const initial = observed.get(path);
          if (!expected?.isFile() || !initial || !sameFingerprint(initial, expected)) return null;
          const fresh = normalizeSessionRecord(readRawSessionFile(path));
          return fresh.status === "stopped" && fresh.launchCommand.trim() ? fresh : null;
        });
        if (!input) {
          deferred.add(record.id);
          continue;
        }
        const snapshot = resolveSlots(input);
        if (!snapshot) continue;
        const captured: SessionRecord = { ...input, terminalSlotsCaptured: true };
        if (snapshot.slots) captured.slots = snapshot.slots;
        else delete captured.slots;
        captures.set(record.id, captured);
      } catch (error) {
        if (
          !(error instanceof SessionRecordBusyError) &&
          !(error instanceof InvalidSessionMetadataError) &&
          !isEnoentCause(error)
        ) {
          throw error;
        }
        deferred.add(record.id);
      }
    }
  }
  const archivedSet = new Set<string>();
  // A member that defers on its lock or fingerprint still needs its anchor.
  const ordered = [...members].sort(
    (left, right) => Number(dependents.has(left.id)) - Number(dependents.has(right.id)),
  );
  for (const member of ordered) {
    if (
      heldAnchorIds.has(member.id) ||
      dependents.get(member.id)?.some((id) => !archivedSet.has(id))
    ) {
      retainedAnchorIds.push(member.id);
      continue;
    }
    if (deferred.has(member.id)) continue;
    const sourcePath = sessionFilePath(dataDir, member.project, member.id);
    const targetPath = archivedSessionFilePath(dataDir, member.project, member.id);
    try {
      withSessionRecordLock(dataDir, member, 0, () => {
        const source = lstatPresent(sourcePath);
        if (!source) return;
        const initial = observed.get(sourcePath);
        if (initial && !sameFingerprint(initial, source)) return;
        try {
          const record = readRawSessionFile(sourcePath);
          if (!initial || record.id !== member.id || record.project !== member.project) return;
          if (canArchive && !canArchive(normalizeSessionRecord(record))) return;
        } catch (error) {
          if (!(error instanceof InvalidSessionMetadataError)) throw error;
          // Preserve the old archive behavior for files already invalid at discovery.
          if (initial || canArchive) return;
        }
        const capture = captures.get(member.id);
        if (capture) writeJsonFile(sourcePath, capture);
        mkdirSync(dirname(targetPath), { recursive: true });
        renameSync(sourcePath, targetPath);

        const shardDir = sessionShardDir(dataDir, member.id);
        if (lstatPresent(shardDir)) {
          const targetShardDir = archivedSessionShardDir(dataDir, member.project, member.id);
          mkdirSync(dirname(targetShardDir), { recursive: true });
          renameSync(shardDir, targetShardDir);
        }
        archivedSet.add(member.id);
      });
    } catch (error) {
      if (!(error instanceof SessionRecordBusyError)) throw error;
    }
  }

  const archivedIds = [...memberProjects.keys()].filter((id) => archivedSet.has(id));
  if (archivedIds.length > 0) {
    const index = readSessionIndex(dataDir);
    const nextIndex = Object.fromEntries(
      Object.entries(index).filter(([id]) => !archivedSet.has(id)),
    );
    writeSessionIndexFile(dataDir, nextIndex);
  }

  return { archivedIds, retainedAnchorIds, archiveDir };
}

export function writeServiceInstance(dataDir: string, service: ServiceInstanceRecord): void {
  writeJsonFile(
    serviceInstanceFilePath(dataDir, service.sessionId, service.serviceId),
    normalizeServiceInstanceRecord(service),
  );
}

export function listServiceInstances(dataDir: string): ServiceInstanceRecord[] {
  const rootDir = join(dataDir, "services");
  if (!existsSync(rootDir)) return [];

  const services: ServiceInstanceRecord[] = [];
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const sessionDir = join(rootDir, entry.name);
    for (const fileName of readJsonNames(sessionDir) ?? []) {
      const service = readUnlessVanished(() => readServiceInstanceFile(join(sessionDir, fileName)));
      if (service) services.push(service);
    }
  }

  services.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  return services;
}

export function listServiceInstancesForSession(
  dataDir: string,
  sessionId: string,
): ServiceInstanceRecord[] {
  const dir = serviceInstanceDir(dataDir, sessionId);
  if (!existsSync(dir)) return [];

  const services: ServiceInstanceRecord[] = [];
  for (const fileName of readJsonNames(dir) ?? []) {
    const service = readUnlessVanished(() => readServiceInstanceFile(join(dir, fileName)));
    if (service) services.push(service);
  }
  services.sort((left, right) => left.serviceId.localeCompare(right.serviceId));
  return services;
}

export function readServiceInstance(
  dataDir: string,
  sessionId: string,
  serviceId: string,
): ServiceInstanceRecord | null {
  const path = serviceInstanceFilePath(dataDir, sessionId, serviceId);
  return existsSync(path) ? readServiceInstanceFile(path) : null;
}

export function deleteServiceInstance(dataDir: string, sessionId: string, serviceId: string): void {
  rmSync(serviceInstanceFilePath(dataDir, sessionId, serviceId), { force: true });
}

export function deleteServiceInstancesForSession(dataDir: string, sessionId: string): void {
  rmSync(serviceInstanceDir(dataDir, sessionId), {
    force: true,
    recursive: true,
  });
}

export function writeRuntimeLogCursor(
  dataDir: string,
  sessionId: string,
  key: string,
  state: RuntimeLogCursorState,
): void {
  writeJsonFile(runtimeLogCursorFilePath(dataDir, sessionId, key), state);
}

export function readRuntimeLogCursor(
  dataDir: string,
  sessionId: string,
  key: string,
): RuntimeLogCursorState | null {
  const path = runtimeLogCursorFilePath(dataDir, sessionId, key);
  return existsSync(path) ? readRuntimeLogCursorFile(path) : null;
}

export function deleteRuntimeLogCursor(dataDir: string, sessionId: string, key: string): void {
  rmSync(runtimeLogCursorFilePath(dataDir, sessionId, key), { force: true });
}

export function deleteRuntimeLogCursorsForSession(dataDir: string, sessionId: string): void {
  rmSync(runtimeLogCursorDir(dataDir, sessionId), {
    force: true,
    recursive: true,
  });
}

export function listRuntimeLogCursorKeys(
  dataDir: string,
): Array<{ sessionId: string; key: string }> {
  const rootDir = join(dataDir, "runtime-log-state");
  if (!existsSync(rootDir)) return [];

  const keys: Array<{ sessionId: string; key: string }> = [];
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const sessionDir = join(rootDir, entry.name);
    for (const fileName of readJsonNames(sessionDir) ?? []) {
      keys.push({
        sessionId: entry.name,
        key: fileName.slice(0, -".json".length),
      });
    }
  }
  return keys;
}

export function readReviewSourceSnapshots(
  dataDir: string,
  providerId: ReviewProviderId,
  projectId: string,
  sourceId: string,
): Map<string, StoredReviewSnapshot> {
  const dir = reviewSnapshotDir(dataDir, providerId, projectId, sourceId);
  if (!existsSync(dir)) return new Map();

  const snapshots = new Map<string, StoredReviewSnapshot>();
  for (const fileName of readJsonNames(dir) ?? []) {
    const sessionId = fileName.slice(0, -".json".length);
    const snapshot = readUnlessVanished(() => parseReviewSnapshot(join(dir, fileName)));
    if (snapshot) snapshots.set(sessionId, snapshot);
  }
  return snapshots;
}

export function readReviewSourceSnapshot(
  dataDir: string,
  providerId: ReviewProviderId,
  projectId: string,
  sourceId: string,
  sessionId: string,
): StoredReviewSnapshot | null {
  const path = reviewSnapshotFilePath(dataDir, providerId, projectId, sourceId, sessionId);
  return existsSync(path) ? parseReviewSnapshot(path) : null;
}

export function writeReviewSourceSnapshot(
  dataDir: string,
  providerId: ReviewProviderId,
  projectId: string,
  sourceId: string,
  sessionId: string,
  snapshot: StoredReviewSnapshot,
): void {
  writeJsonFile(reviewSnapshotFilePath(dataDir, providerId, projectId, sourceId, sessionId), {
    prNumber: snapshot.prNumber,
    ...(snapshot.headRefOid !== undefined ? { headRefOid: snapshot.headRefOid } : {}),
    signals: [...snapshot.signals.values()],
    ...(snapshot.mergeConflictClearId !== undefined
      ? { mergeConflictClearId: snapshot.mergeConflictClearId }
      : {}),
    ...(snapshot.ownerRollbackId !== undefined
      ? { ownerRollbackId: snapshot.ownerRollbackId }
      : {}),
    ...(snapshot.labelEventsBaselined !== undefined
      ? { labelEventsBaselined: snapshot.labelEventsBaselined }
      : {}),
    ...(snapshot.gatedBaseline !== undefined
      ? { gatedBaseline: [...snapshot.gatedBaseline.values()] }
      : {}),
    ...(snapshot.gatedBaselineIdentity !== undefined
      ? { gatedBaselineIdentity: snapshot.gatedBaselineIdentity }
      : {}),
    ...(snapshot.gatedOwnedOnce === true ? { gatedOwnedOnce: true } : {}),
  });
}

export function deleteReviewSourceSnapshot(
  dataDir: string,
  providerId: ReviewProviderId,
  projectId: string,
  sourceId: string,
  sessionId: string,
): void {
  rmSync(reviewSnapshotFilePath(dataDir, providerId, projectId, sourceId, sessionId), {
    force: true,
  });
}

export function readGitHubSourceSnapshots(
  dataDir: string,
  projectId: string,
  sourceId: string,
): Map<string, ReviewSnapshot> {
  return readReviewSourceSnapshots(dataDir, "github", projectId, sourceId);
}

export function readGitHubSourceSnapshot(
  dataDir: string,
  projectId: string,
  sourceId: string,
  sessionId: string,
): ReviewSnapshot | null {
  return readReviewSourceSnapshot(dataDir, "github", projectId, sourceId, sessionId);
}

export function writeGitHubSourceSnapshot(
  dataDir: string,
  projectId: string,
  sourceId: string,
  sessionId: string,
  snapshot: ReviewSnapshot,
): void {
  writeReviewSourceSnapshot(dataDir, "github", projectId, sourceId, sessionId, snapshot);
}

export function deleteGitHubSourceSnapshot(
  dataDir: string,
  projectId: string,
  sourceId: string,
  sessionId: string,
): void {
  deleteReviewSourceSnapshot(dataDir, "github", projectId, sourceId, sessionId);
}

/** Restore id of a pending merge-conflict replay; undefined when absent or malformed. */
export function readGitHubMergeConflictRestoreReplay(
  dataDir: string,
  projectId: string,
  sourceId: string,
  sessionId: string,
): string | undefined {
  const path = githubMergeConflictRestoreFilePath(dataDir, projectId, sourceId, sessionId);
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as unknown;
    if (!parsed || typeof parsed !== "object") return undefined;
    const restoreId = (parsed as { restoreId?: unknown }).restoreId;
    return typeof restoreId === "string" && restoreId.length > 0 ? restoreId : undefined;
  } catch {
    return undefined;
  }
}

export function requestGitHubMergeConflictRestoreReplay(
  dataDir: string,
  projectId: string,
  sourceId: string,
  sessionId: string,
): void {
  writeJsonFile(githubMergeConflictRestoreFilePath(dataDir, projectId, sourceId, sessionId), {
    restoreId: randomUUID(),
  });
}

export function clearGitHubMergeConflictRestoreReplay(
  dataDir: string,
  projectId: string,
  sourceId: string,
  sessionId: string,
): void {
  rmSync(githubMergeConflictRestoreFilePath(dataDir, projectId, sourceId, sessionId), {
    force: true,
  });
}

function readIdRegistry(path: string): Set<string> {
  if (!existsSync(path)) return new Set();
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as unknown;
    if (!parsed || typeof parsed !== "object") return new Set();
    const ids = (parsed as { ids?: unknown }).ids;
    if (!Array.isArray(ids)) return new Set();
    return new Set(ids.filter((id): id is string => typeof id === "string"));
  } catch {
    return new Set();
  }
}

export function readIgnoredGitHubFeedback(
  dataDir: string,
  projectId: string,
  sourceId: string,
  sessionId: string,
  prNumber: number,
): Set<string> {
  const path = ignoredGitHubFeedbackFilePath(dataDir, projectId, sourceId, sessionId);
  if (!existsSync(path)) return new Set();
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf-8")) as unknown;
  } catch (error) {
    throw new Error(`Invalid ignored GitHub feedback at ${path}`, { cause: error });
  }
  if (
    !isRecord(parsed) ||
    typeof parsed.prNumber !== "number" ||
    !Number.isSafeInteger(parsed.prNumber) ||
    parsed.prNumber <= 0 ||
    !Array.isArray(parsed.ids) ||
    !parsed.ids.every((id: unknown) => typeof id === "string")
  ) {
    throw new Error(`Invalid ignored GitHub feedback at ${path}`);
  }
  return parsed.prNumber === prNumber ? new Set<string>(parsed.ids) : new Set();
}

export function recordIgnoredGitHubFeedback(
  dataDir: string,
  projectId: string,
  sourceId: string,
  sessionId: string,
  prNumber: number,
  ids: readonly string[],
): void {
  if (ids.length === 0) return;
  const known = readIgnoredGitHubFeedback(dataDir, projectId, sourceId, sessionId, prNumber);
  for (const id of ids) known.add(id);
  const path = ignoredGitHubFeedbackFilePath(dataDir, projectId, sourceId, sessionId);
  writeJsonFile(path, { prNumber, ids: [...known].sort() });
}

export function listIgnoredGitHubFeedbackSessions(
  dataDir: string,
  projectId: string,
  sourceId: string,
): string[] {
  const dir = ignoredGitHubFeedbackDir(dataDir, projectId, sourceId);
  return existsSync(dir)
    ? readdirSync(dir)
        .filter((name) => name.endsWith(".json"))
        .map((name) => name.slice(0, -5))
    : [];
}

export function deleteIgnoredGitHubFeedback(
  dataDir: string,
  projectId: string,
  sourceId: string,
  sessionId: string,
): void {
  rmSync(ignoredGitHubFeedbackFilePath(dataDir, projectId, sourceId, sessionId), { force: true });
}

export function readAvailableBacklogItems(
  dataDir: string,
  projectId: string,
  backlogId: string,
): AvailableBacklogItem[] {
  const path = availableBacklogFilePath(dataDir, projectId, backlogId);
  if (!existsSync(path)) return [];
  return [...readAvailableBacklogFile(path).values()].sort(
    (left, right) => left.position - right.position,
  );
}

export function replaceAvailableBacklogItems(
  dataDir: string,
  projectId: string,
  backlogId: string,
  items: readonly AvailableBacklogItem[],
): void {
  writeJsonFile(availableBacklogFilePath(dataDir, projectId, backlogId), {
    items: [...items],
  });
}

export function readWorkItemRegistry(
  dataDir: string,
  projectId: string,
  sourceId: string,
): Set<string> {
  return readIdRegistry(workItemRegistryFilePath(dataDir, projectId, sourceId));
}

export function recordWorkItem(
  dataDir: string,
  projectId: string,
  sourceId: string,
  externalId: string,
): void {
  const ids = readWorkItemRegistry(dataDir, projectId, sourceId);
  if (ids.has(externalId)) return;
  ids.add(externalId);
  writeJsonFile(workItemRegistryFilePath(dataDir, projectId, sourceId), {
    ids: [...ids].sort(),
  });
}

export function readLifecycleBaselinedSessions(
  dataDir: string,
  projectId: string,
  sourceId: string,
): Set<string> {
  return readIdRegistry(lifecycleBaselineRegistryFilePath(dataDir, projectId, sourceId));
}

export function recordLifecycleBaselinedSession(
  dataDir: string,
  projectId: string,
  sourceId: string,
  sessionId: string,
): void {
  const ids = readLifecycleBaselinedSessions(dataDir, projectId, sourceId);
  if (ids.has(sessionId)) return;
  ids.add(sessionId);
  writeJsonFile(lifecycleBaselineRegistryFilePath(dataDir, projectId, sourceId), {
    ids: [...ids].sort(),
  });
}

export function removeLifecycleBaselinedSession(
  dataDir: string,
  projectId: string,
  sourceId: string,
  sessionId: string,
): void {
  const ids = readLifecycleBaselinedSessions(dataDir, projectId, sourceId);
  if (!ids.delete(sessionId)) return;
  writeJsonFile(lifecycleBaselineRegistryFilePath(dataDir, projectId, sourceId), {
    ids: [...ids].sort(),
  });
}

export function readCommentSeenRegistry(
  dataDir: string,
  projectId: string,
  sourceId: string,
): Set<string> {
  return readIdRegistry(commentSeenRegistryFilePath(dataDir, projectId, sourceId));
}

export function readGitHubReviewPagination(
  dataDir: string,
  projectId: string,
  sourceId: string,
): Map<string, string> {
  const path = reviewPaginationFilePath(dataDir, projectId, sourceId);
  if (!existsSync(path)) return new Map();
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return new Map();
    return new Map(
      Object.entries(parsed).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    );
  } catch {
    return new Map();
  }
}

export function writeGitHubReviewPagination(
  dataDir: string,
  projectId: string,
  sourceId: string,
  cursors: ReadonlyMap<string, string>,
): void {
  const path = reviewPaginationFilePath(dataDir, projectId, sourceId);
  if (cursors.size === 0) {
    rmSync(path, { force: true });
    return;
  }
  writeJsonFile(
    path,
    Object.fromEntries([...cursors].sort(([left], [right]) => left.localeCompare(right))),
  );
}

export interface GitHubCiReady {
  prUrl: string;
  prNumber: number;
  repo: string;
  prTitle: string;
  head: string;
  revision: string;
  routes: string[];
}

// null is an observed non-green head, string a legacy retired wake.
// READY survives emission and admission until every original route is retired.
type GitHubCiHead = null | string | GitHubCiReady;

function isGitHubCiReady(value: unknown): value is GitHubCiReady {
  return (
    isRecord(value) &&
    typeof value.prUrl === "string" &&
    typeof value.prNumber === "number" &&
    Number.isSafeInteger(value.prNumber) &&
    value.prNumber > 0 &&
    typeof value.repo === "string" &&
    typeof value.prTitle === "string" &&
    typeof value.head === "string" &&
    typeof value.revision === "string" &&
    Array.isArray(value.routes) &&
    value.routes.every((id: unknown) => typeof id === "string")
  );
}

export function readGitHubCiHeads(
  dataDir: string,
  projectId: string,
  sourceId: string,
): Map<string, GitHubCiHead> {
  const path = githubCiHeadsFilePath(dataDir, projectId, sourceId);
  if (!existsSync(path)) return new Map();
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf-8"));
  } catch (error) {
    throw new Error("Could not read GitHub CI head state", { cause: error });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error("Invalid GitHub CI head state");
  const heads = new Map<string, GitHubCiHead>();
  for (const [key, revision] of Object.entries(parsed)) {
    if (revision !== null && typeof revision !== "string" && !isGitHubCiReady(revision))
      throw new Error("Invalid GitHub CI head revision");
    heads.set(key, revision);
  }
  return heads;
}

export function writeGitHubCiHeads(
  dataDir: string,
  projectId: string,
  sourceId: string,
  heads: ReadonlyMap<string, GitHubCiHead>,
): void {
  writeJsonFile(
    githubCiHeadsFilePath(dataDir, projectId, sourceId),
    Object.fromEntries(heads),
    true,
  );
}

export function listGitHubCiSources(
  dataDir: string,
  onProjectError: (projectId: string, error: unknown) => void,
): Array<{ projectId: string; sourceId: string }> {
  const root = join(dataDir, "source-state", "github-ci-heads");
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true }).flatMap((project) => {
    if (!project.isDirectory()) return [];
    try {
      return readdirSync(join(root, project.name), { withFileTypes: true })
        .filter((source) => source.isFile() && source.name.endsWith(".json"))
        .map((source) => ({ projectId: project.name, sourceId: source.name.slice(0, -5) }));
    } catch (error) {
      onProjectError(project.name, error);
      return [];
    }
  });
}

export function retireGitHubCiRoute(
  dataDir: string,
  projectId: string,
  sourceId: string,
  key: string,
  triggerId: string,
): void {
  const heads = readGitHubCiHeads(dataDir, projectId, sourceId);
  const ready = heads.get(key);
  if (!ready || typeof ready === "string" || !ready.routes.includes(triggerId)) return;
  heads.set(key, { ...ready, routes: ready.routes.filter((route) => route !== triggerId) });
  writeGitHubCiHeads(dataDir, projectId, sourceId, heads);
}

// A session's poll-disable state. disabledAtMs and lastCheckedAtMs are 0 on a legacy
// bare-number entry (see readGitHubPollDisabled) — 0 means "probe on the next cycle",
// the safe direction.
export interface GitHubPollDisabledEntry {
  prNumber: number;
  disabledAtMs: number;
  lastCheckedAtMs: number;
}

function coerceTimestamp(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

// sessionId -> the disable entry for a session permanently disabled by a not-found PR.
// Sticky across source-handle recreation (reloadAutomation) and daemon restart; see
// event-sources/github.ts permanentPrNotFound, the in-memory cache backed by this file.
// Corrupt or partial JSON reads as an empty map; if the session is still bound to that
// PR, the next successful poll can persist disable again (one extra source.poll.disabled).
// Accepts two on-disk value shapes: a bare positive integer (today's/legacy shape,
// pre-recheck), read as { prNumber, disabledAtMs: 0, lastCheckedAtMs: 0 }; or an object
// with a positive-integer prNumber, timestamps coerced to 0 unless finite and >= 0.
// Anything else is dropped.
export function readGitHubPollDisabled(
  dataDir: string,
  projectId: string,
  sourceId: string,
): Map<string, GitHubPollDisabledEntry> {
  const path = githubPollDisabledFilePath(dataDir, projectId, sourceId);
  if (!existsSync(path)) return new Map();
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return new Map();
    const result = new Map<string, GitHubPollDisabledEntry>();
    for (const [sessionId, value] of Object.entries(parsed)) {
      if (typeof value === "number" && Number.isInteger(value) && value > 0) {
        result.set(sessionId, { prNumber: value, disabledAtMs: 0, lastCheckedAtMs: 0 });
        continue;
      }
      if (value && typeof value === "object" && !Array.isArray(value)) {
        const record = value as Record<string, unknown>;
        const prNumber = record["prNumber"];
        if (typeof prNumber === "number" && Number.isInteger(prNumber) && prNumber > 0) {
          result.set(sessionId, {
            prNumber,
            disabledAtMs: coerceTimestamp(record["disabledAtMs"]),
            lastCheckedAtMs: coerceTimestamp(record["lastCheckedAtMs"]),
          });
        }
      }
    }
    return result;
  } catch {
    return new Map();
  }
}

// The one legitimate multi-key write: the sweep prune in github.ts, built from a fresh
// readGitHubPollDisabled, never from the in-memory cache. Every other mutation goes
// through recordGitHubPollDisabledSession / clearGitHubPollDisabledSession /
// markGitHubPollDisabledChecked below.
export function writeGitHubPollDisabled(
  dataDir: string,
  projectId: string,
  sourceId: string,
  entries: ReadonlyMap<string, GitHubPollDisabledEntry>,
): void {
  const path = githubPollDisabledFilePath(dataDir, projectId, sourceId);
  if (entries.size === 0) {
    rmSync(path, { force: true });
    return;
  }
  writeJsonFile(
    path,
    Object.fromEntries([...entries].sort(([left], [right]) => left.localeCompare(right))),
  );
}

export function recordGitHubPollDisabledSession(
  dataDir: string,
  projectId: string,
  sourceId: string,
  sessionId: string,
  prNumber: number,
  nowMs: number,
): void {
  const entries = readGitHubPollDisabled(dataDir, projectId, sourceId);
  const existing = entries.get(sessionId);
  if (existing?.prNumber === prNumber) return;
  entries.set(sessionId, { prNumber, disabledAtMs: nowMs, lastCheckedAtMs: nowMs });
  writeGitHubPollDisabled(dataDir, projectId, sourceId, entries);
}

// Single-key read-modify-write. Stamps lastCheckedAtMs on the session's disk entry so a
// recreated source handle (reloadAutomation) does not re-probe within the same recheck
// window. Returns false and writes nothing when the session has no entry on disk (a
// prior record* write had failed and never landed) — the boolean is load-bearing: the
// caller must not drop its in-memory override on a false return, or the disable would
// re-arm the emit on the next refresh.
export function markGitHubPollDisabledChecked(
  dataDir: string,
  projectId: string,
  sourceId: string,
  sessionId: string,
  nowMs: number,
): boolean {
  const entries = readGitHubPollDisabled(dataDir, projectId, sourceId);
  const existing = entries.get(sessionId);
  if (!existing) return false;
  entries.set(sessionId, { ...existing, lastCheckedAtMs: nowMs });
  writeGitHubPollDisabled(dataDir, projectId, sourceId, entries);
  return true;
}

export function clearGitHubPollDisabledSession(
  dataDir: string,
  projectId: string,
  sourceId: string,
  sessionId: string,
): number | null {
  const entries = readGitHubPollDisabled(dataDir, projectId, sourceId);
  const entry = entries.get(sessionId);
  if (entry === undefined) return null;
  entries.delete(sessionId);
  writeGitHubPollDisabled(dataDir, projectId, sourceId, entries);
  return entry.prNumber;
}

// Read-only: every sourceId with a poll-disabled registry file under a project,
// configured or not (a renamed/removed source leaves its file behind). Missing dir -> [].
export function listGitHubPollDisabledSourceIds(dataDir: string, projectId: string): string[] {
  try {
    return readdirSync(join(dataDir, "source-state", "github-poll-disabled", projectId), {
      withFileTypes: true,
    })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
      .map((entry) => entry.name.slice(0, -".json".length));
  } catch {
    return [];
  }
}

// Read-only directory walk over every project/source poll-disabled registry file.
// Only consumer is the doctor check (host-install.ts) — never writes. Missing root ->
// [].
export function listGitHubPollDisabledEntries(dataDir: string): {
  projectId: string;
  sourceId: string;
  sessionId: string;
  prNumber: number;
  disabledAtMs: number;
}[] {
  const root = join(dataDir, "source-state", "github-poll-disabled");
  if (!existsSync(root)) return [];
  const results: {
    projectId: string;
    sourceId: string;
    sessionId: string;
    prNumber: number;
    disabledAtMs: number;
  }[] = [];
  let projectIds: string[];
  try {
    projectIds = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
  for (const projectId of projectIds) {
    for (const sourceId of listGitHubPollDisabledSourceIds(dataDir, projectId)) {
      const entries = readGitHubPollDisabled(dataDir, projectId, sourceId);
      for (const [sessionId, entry] of entries) {
        results.push({
          projectId,
          sourceId,
          sessionId,
          prNumber: entry.prNumber,
          disabledAtMs: entry.disabledAtMs,
        });
      }
    }
  }
  return results.sort(
    (left, right) =>
      left.disabledAtMs - right.disabledAtMs || left.sessionId.localeCompare(right.sessionId),
  );
}

export function recordCommentSeen(
  dataDir: string,
  projectId: string,
  sourceId: string,
  ids: readonly string[],
): void {
  const known = readCommentSeenRegistry(dataDir, projectId, sourceId);
  const before = known.size;
  for (const id of ids) known.add(id);
  if (known.size === before) return;
  writeJsonFile(commentSeenRegistryFilePath(dataDir, projectId, sourceId), {
    ids: [...known].sort(),
  });
}

export function readWorkItemLifecycles(
  dataDir: string,
  projectId: string,
  sourceId: string,
): Map<string, WorkItemLifecycleRecord> {
  const path = workItemLifecycleFilePath(dataDir, projectId, sourceId);
  return existsSync(path) ? readWorkItemLifecycleFile(path) : new Map();
}

function writeWorkItemLifecycles(
  dataDir: string,
  projectId: string,
  sourceId: string,
  records: Map<string, WorkItemLifecycleRecord>,
): void {
  writeJsonFile(workItemLifecycleFilePath(dataDir, projectId, sourceId), {
    records: [...records.values()]
      .sort((left, right) => left.externalId.localeCompare(right.externalId))
      .map(({ autoClose, ...record }) => ({ ...record, autoComplete: autoClose })),
  });
}

export function recordWorkItemLifecycle(
  dataDir: string,
  projectId: string,
  sourceId: string,
  record: WorkItemLifecycleRecord,
): void {
  const records = readWorkItemLifecycles(dataDir, projectId, sourceId);
  records.set(record.externalId, record);
  writeWorkItemLifecycles(dataDir, projectId, sourceId, records);
}

export function deleteWorkItemLifecycle(
  dataDir: string,
  projectId: string,
  sourceId: string,
  externalId: string,
): void {
  const records = readWorkItemLifecycles(dataDir, projectId, sourceId);
  if (!records.delete(externalId)) return;
  writeWorkItemLifecycles(dataDir, projectId, sourceId, records);
}

export function readPendingSendBatches(
  dataDir: string,
  options?: { strict?: true },
): Map<string, StoredPendingSendBatch> {
  const path = pendingSendBatchesFilePath(dataDir);
  return options?.strict || existsSync(path)
    ? readPendingSendBatchesFile(path, options?.strict)
    : new Map();
}

export function readPendingSpawnWork(dataDir: string): Map<string, PersistedSpawnWork> {
  try {
    const value: unknown = JSON.parse(
      readFileSync(join(dataDir, "pending-spawn-work.json"), "utf8"),
    );
    if (!Array.isArray(value)) return new Map();
    const result = new Map<string, PersistedSpawnWork>();
    for (const item of value) {
      if (!item || typeof item !== "object") continue;
      const record = item as Record<string, unknown>;
      if (
        ![
          "workId",
          "projectId",
          "triggerId",
          "sourceId",
          "eventName",
          "occurrenceId",
          "routeFingerprint",
          "createdAt",
        ].every((key) => typeof record[key] === "string")
      )
        continue;
      if (
        ![
          record.revision,
          record.nextBlockIndex,
          record.admissionDenials,
          record.notBeforeAt,
        ].every(
          (number) => typeof number === "number" && Number.isSafeInteger(number) && number >= 0,
        )
      )
        continue;
      if (
        (record.anchorSessionId !== undefined && typeof record.anchorSessionId !== "string") ||
        (record.lastSessionId !== undefined && typeof record.lastSessionId !== "string")
      )
        continue;
      if (
        !Array.isArray(record.failures) ||
        !record.failures.every((error) => typeof error === "string") ||
        !Array.isArray(record.blocks) ||
        record.blocks.length === 0
      )
        continue;
      if (
        !record.blocks.every((block: unknown) => {
          if (!block || typeof block !== "object") return false;
          const outcome = block as Record<string, unknown>;
          return (
            typeof outcome.birthKey === "string" &&
            (outcome.state === "pending" ||
              (outcome.state === "succeeded" && typeof outcome.sessionId === "string") ||
              (outcome.state === "failed" &&
                typeof outcome.error === "string" &&
                (outcome.sessionId === undefined || typeof outcome.sessionId === "string") &&
                (outcome.attempts === undefined ||
                  (typeof outcome.attempts === "number" &&
                    Number.isSafeInteger(outcome.attempts) &&
                    outcome.attempts > 0)) &&
                (outcome.retryAt === undefined ||
                  (outcome.attempts !== undefined &&
                    outcome.sessionId === undefined &&
                    typeof outcome.retryAt === "number" &&
                    Number.isSafeInteger(outcome.retryAt) &&
                    outcome.retryAt >= 0))))
          );
        })
      )
        continue;
      const work = item as PersistedSpawnWork;
      if (
        work.nextBlockIndex > work.blocks.length ||
        work.blocks.some(
          (block, index) =>
            block.birthKey !== `${work.workId}:${index}` ||
            index < work.nextBlockIndex === (block.state === "pending"),
        )
      )
        continue;
      const successful = work.blocks.filter((block) => block.state === "succeeded");
      if (
        (work.lastSessionId === undefined
          ? successful.length > 0
          : !successful.some((block) => block.sessionId === work.lastSessionId)) ||
        (work.anchorSessionId !== undefined &&
          !successful.some((block) => block.sessionId === work.anchorSessionId))
      )
        continue;
      result.set(work.workId, work);
    }
    return result;
  } catch {
    return new Map();
  }
}

export function writePendingSpawnWork(
  dataDir: string,
  work: PersistedSpawnWork,
  expectedRevision?: number,
): boolean {
  const records = readPendingSpawnWork(dataDir);
  const existing = records.get(work.workId);
  if (expectedRevision !== undefined && existing?.revision !== expectedRevision) return false;
  if (expectedRevision === undefined && existing) return false;
  records.set(work.workId, work);
  writePrivateJsonFile(join(dataDir, "pending-spawn-work.json"), [...records.values()]);
  return true;
}

export function deletePendingSpawnWork(dataDir: string, workId: string, revision: number): boolean {
  const records = readPendingSpawnWork(dataDir);
  if (records.get(workId)?.revision !== revision) return false;
  records.delete(workId);
  writePrivateJsonFile(join(dataDir, "pending-spawn-work.json"), [...records.values()]);
  return true;
}

/**
 * Whether a Telegram message for this session is persisted and not yet
 * delivered. `unclaimedOnly` skips a batch whose delivery already started.
 */
export function hasPendingTelegramSend(
  dataDir: string,
  sessionId: string,
  options: { unclaimedOnly?: true; strict?: true } = {},
): boolean {
  for (const record of readPendingSendBatches(dataDir, options).values()) {
    if (record.batch.kind !== "telegram" || record.batch.sessionId !== sessionId) continue;
    if (options.unclaimedOnly && record.claim) continue;
    return true;
  }
  return false;
}

/**
 * Work ids of this session's persisted non-Telegram send batches, claimed or
 * not. A legacy record without a workId is identified by its queue key.
 */
export function pendingTriggerSendWorkIds(dataDir: string, sessionId: string): string[] {
  const workIds: string[] = [];
  for (const record of readPendingSendBatches(dataDir).values()) {
    if (record.batch.kind === "telegram" || record.batch.sessionId !== sessionId) continue;
    workIds.push(record.workId ?? record.queueKey);
  }
  return workIds;
}

export function recordPendingSendBatch(
  dataDir: string,
  record: StoredPendingSendBatch,
  options?: { ifAbsent: true },
): boolean {
  const records = readPendingSendBatches(dataDir, { strict: true });
  if (options?.ifAbsent && records.has(record.queueKey)) return false;
  records.set(record.queueKey, record);
  writePrivateJsonFile(pendingSendBatchesFilePath(dataDir), {
    records: [...records.values()].sort((left, right) =>
      left.queueKey.localeCompare(right.queueKey),
    ),
  });
  return true;
}

export function deletePendingSendBatch(dataDir: string, queueKey: string): void {
  const records = readPendingSendBatches(dataDir, { strict: true });
  if (!records.delete(queueKey)) return;
  writePrivateJsonFile(pendingSendBatchesFilePath(dataDir), {
    records: [...records.values()].sort((left, right) =>
      left.queueKey.localeCompare(right.queueKey),
    ),
  });
}

export function readPendingSendBatch(
  dataDir: string,
  workId: string,
): StoredPendingSendBatch | null {
  return (
    [...readPendingSendBatches(dataDir).values()].find((record) => record.workId === workId) ?? null
  );
}

export function updatePendingSendBatchConditional(
  dataDir: string,
  expected: { workId: string; revision: number; claimId?: string },
  next: StoredPendingSendBatch,
): boolean {
  const records = readPendingSendBatches(dataDir, { strict: true });
  const current = [...records.values()].find((record) => record.workId === expected.workId);
  if (
    !current ||
    current.revision !== expected.revision ||
    (expected.claimId !== undefined && current.claim?.claimId !== expected.claimId)
  ) {
    return false;
  }
  records.delete(current.queueKey);
  records.set(next.queueKey, next);
  writePrivateJsonFile(pendingSendBatchesFilePath(dataDir), {
    records: [...records.values()].sort((left, right) =>
      left.queueKey.localeCompare(right.queueKey),
    ),
  });
  return true;
}

// Deletes the record owning `workId`, never the record sitting at a queue key.
// A stale controller that deleted by queue key would drop a newer generation's
// work. `revision`/`claimId` narrow the delete further when the caller holds a
// claim.
export function deletePendingSendBatchConditional(
  dataDir: string,
  expected: { workId: string; revision?: number; claimId?: string },
): boolean {
  const records = readPendingSendBatches(dataDir, { strict: true });
  const current = [...records.values()].find((record) => record.workId === expected.workId);
  if (
    !current ||
    (expected.revision !== undefined && current.revision !== expected.revision) ||
    (expected.claimId !== undefined && current.claim?.claimId !== expected.claimId)
  ) {
    return false;
  }
  records.delete(current.queueKey);
  writePrivateJsonFile(pendingSendBatchesFilePath(dataDir), {
    records: [...records.values()].sort((left, right) =>
      left.queueKey.localeCompare(right.queueKey),
    ),
  });
  return true;
}

export function readServiceSourceState(
  dataDir: string,
  projectId: string,
  sourceId: string,
  sessionId: string,
): ServiceSourceState | null {
  const path = serviceSourceStateFilePath(dataDir, projectId, sourceId, sessionId);
  return existsSync(path) ? readServiceSourceStateFile(path) : null;
}

export function writeServiceSourceState(
  dataDir: string,
  projectId: string,
  sourceId: string,
  sessionId: string,
  state: ServiceSourceState,
): void {
  writeJsonFile(serviceSourceStateFilePath(dataDir, projectId, sourceId, sessionId), state);
}

export function deleteServiceSourceState(
  dataDir: string,
  projectId: string,
  sourceId: string,
  sessionId: string,
): void {
  rmSync(serviceSourceStateFilePath(dataDir, projectId, sourceId, sessionId), {
    force: true,
  });
}

export function readTelegramBindings(
  dataDir: string,
  projectId: string,
  sourceId: string,
): Map<string, TelegramBinding> {
  const path = telegramBindingFilePath(dataDir, projectId, sourceId);
  if (!existsSync(path)) return new Map();
  try {
    const parsed = readTelegramStateFile(path);
    const values = Array.isArray(parsed.bindings) ? parsed.bindings : [];
    return new Map(
      values
        .filter(isTelegramBinding)
        .map((binding) => [telegramBindingKey(binding.chatId, binding.messageThreadId), binding]),
    );
  } catch {
    return new Map();
  }
}

export function readTelegramLastUpdateId(
  dataDir: string,
  projectId: string,
  sourceId: string,
): number | undefined {
  const path = telegramBindingFilePath(dataDir, projectId, sourceId);
  if (!existsSync(path)) return undefined;
  try {
    const parsed = readTelegramStateFile(path);
    return typeof parsed.lastUpdateId === "number" && Number.isInteger(parsed.lastUpdateId)
      ? parsed.lastUpdateId
      : undefined;
  } catch {
    return undefined;
  }
}

export function writeTelegramBindings(
  dataDir: string,
  projectId: string,
  sourceId: string,
  bindings: Iterable<TelegramBinding>,
  options: {
    lastUpdateId?: number;
    preserveExisting?: boolean;
    removeKeys?: Iterable<string>;
  } = {},
): void {
  const existing = options.preserveExisting
    ? readTelegramBindings(dataDir, projectId, sourceId)
    : new Map<string, TelegramBinding>();
  const removedKeys = new Set(options.removeKeys ?? []);
  for (const key of removedKeys) {
    existing.delete(key);
  }
  for (const binding of bindings) {
    existing.set(telegramBindingKey(binding.chatId, binding.messageThreadId), binding);
  }
  const existingLastUpdateId = readTelegramLastUpdateId(dataDir, projectId, sourceId);
  writeJsonFile(telegramBindingFilePath(dataDir, projectId, sourceId), {
    bindings: [...existing.values()].sort((left, right) => {
      const chatOrder = left.chatId - right.chatId;
      if (chatOrder !== 0) return chatOrder;
      return (left.messageThreadId ?? 0) - (right.messageThreadId ?? 0);
    }),
    ...(options.lastUpdateId !== undefined
      ? { lastUpdateId: options.lastUpdateId }
      : existingLastUpdateId !== undefined
        ? { lastUpdateId: existingLastUpdateId }
        : {}),
  });
}

function readTelegramMessageLedger(path: string, requireReadable = false): { messages: unknown[] } {
  if (!requireReadable && !existsSync(path)) return { messages: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf-8"));
  } catch (error) {
    if (requireReadable && !isEnoent(error)) throw error;
    return { messages: [] };
  }
  if (isRecord(parsed) && Array.isArray(parsed["messages"]))
    return { ...parsed, messages: parsed["messages"] };
  if (requireReadable) throw new Error("Invalid Telegram message ownership ledger");
  return { messages: [] };
}

function readTelegramMessages(
  dataDir: string,
  projectId: string,
  sourceId: string,
): TelegramMessageOwner[] {
  return readTelegramMessageLedger(
    telegramMessageFilePath(dataDir, projectId, sourceId),
  ).messages.filter(isTelegramMessageOwner);
}

/** Retains legacy General post routes before an operator clears their allocation journal. */
export function retainTelegramGeneralQuestionRoutes(
  dataDir: string,
  allocation: Extract<TelegramTopicAllocation, { phase: "creating" | "unknown" }>,
): void {
  const { route, sessionId, fallbackNotices } = allocation;
  const keys = new Set(fallbackNotices?.filter((key) => key.startsWith("q:")));
  if (keys.size === 0) return;
  const { projectId, sourceId, chatId } = route;
  const path = telegramMessageFilePath(dataDir, projectId, sourceId);
  const ledger = readTelegramMessageLedger(path, true);
  const messages = ledger.messages.map((owner) => {
    if (
      !isTelegramMessageOwner(owner) ||
      owner.sessionId !== sessionId ||
      owner.chatId !== chatId ||
      owner.generalRoute !== undefined ||
      owner.question === undefined ||
      !keys.has(`q:${owner.question}`)
    )
      return owner;
    return { ...owner, generalRoute: route };
  });
  if (messages.some((message, index) => message !== ledger.messages[index]))
    writeJsonFile(path, { ...ledger, messages });
}

/** Records bot messages a session sent, upserting by chat and message id. Empty ids write nothing. */
export function recordTelegramMessages(
  dataDir: string,
  projectId: string,
  sourceId: string,
  owner: Omit<TelegramMessageOwner, "messageId">,
  messageIds: number[],
): void {
  if (messageIds.length === 0) return;
  const recorded = new Set(messageIds);
  const kept = readTelegramMessages(dataDir, projectId, sourceId).filter(
    (message) => message.chatId !== owner.chatId || !recorded.has(message.messageId),
  );
  const added = [...recorded].map((messageId) => ({
    ...owner,
    messageId,
  }));
  writeJsonFile(telegramMessageFilePath(dataDir, projectId, sourceId), {
    messages: [...kept, ...added].slice(-MAX_TELEGRAM_MESSAGES),
  });
}

/** The session that sent one bot message, or null when unrecorded. */
export function findTelegramMessageSession(
  dataDir: string,
  projectId: string,
  sourceId: string,
  chatId: number,
  messageId: number,
): string | null {
  const found = readTelegramMessages(dataDir, projectId, sourceId).find(
    (message) => message.chatId === chatId && message.messageId === messageId,
  );
  return found?.sessionId ?? null;
}

/** The declared-question marker of one bot message, or null when it posted none. */
export function findTelegramMessageQuestion(
  dataDir: string,
  projectId: string,
  sourceId: string,
  chatId: number,
  messageId: number,
): string | null {
  const found = readTelegramMessages(dataDir, projectId, sourceId).find(
    (message) => message.chatId === chatId && message.messageId === messageId,
  );
  return found?.question ?? null;
}

/** Ids of the bot messages that posted one declared question, in send order. */
export function findTelegramQuestionMessages(
  dataDir: string,
  projectId: string,
  sourceId: string,
  chatId: number,
  question: string,
  matchesOwner?: (owner: TelegramMessageOwner) => boolean,
): number[] {
  return readTelegramMessages(dataDir, projectId, sourceId)
    .filter(
      (message) =>
        message.chatId === chatId &&
        message.question === question &&
        (matchesOwner === undefined || matchesOwner(message)),
    )
    .map((message) => message.messageId);
}

/** Newest-last, expired entries dropped. */
export function readTelegramChoices(
  dataDir: string,
  projectId: string,
  sourceId: string,
): TelegramChoice[] {
  const path = telegramChoiceFilePath(dataDir, projectId, sourceId);
  if (!existsSync(path)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object") return [];
  const choices = (parsed as { choices?: unknown }).choices;
  if (!Array.isArray(choices)) return [];
  const now = Date.now();
  return choices.filter(
    (choice): choice is TelegramChoice =>
      isTelegramChoice(choice) && Date.parse(choice.expiresAt) > now,
  );
}

function isRequestBoundChoice(choice: TelegramChoice): boolean {
  return (
    choice.interfaceConsent !== undefined ||
    choice.requestId !== undefined ||
    choice.menu !== undefined
  );
}

/**
 * Evicts whole offers, oldest first: half an offer would leave live buttons
 * beside dead ones in the same Telegram message. Plain agent offers go first;
 * request-bound offers only once no plain offer remains. The newest offer stays.
 */
function capTelegramChoices(choices: TelegramChoice[]): TelegramChoice[] {
  if (choices.length <= MAX_TELEGRAM_CHOICES) return choices;
  const sizes = new Map<string, number>();
  for (const choice of choices) {
    sizes.set(choice.offerId, (sizes.get(choice.offerId) ?? 0) + 1);
  }
  const newest = choices[choices.length - 1]?.offerId;
  const evicted = new Set<string>();
  let remaining = choices.length;
  for (const requestBound of [false, true]) {
    for (const choice of choices) {
      if (remaining <= MAX_TELEGRAM_CHOICES) break;
      if (evicted.has(choice.offerId) || choice.offerId === newest) continue;
      if (isRequestBoundChoice(choice) !== requestBound) continue;
      evicted.add(choice.offerId);
      remaining -= sizes.get(choice.offerId) ?? 0;
    }
  }
  return choices.filter((choice) => !evicted.has(choice.offerId));
}

function writeTelegramChoices(
  dataDir: string,
  projectId: string,
  sourceId: string,
  choices: TelegramChoice[],
): void {
  writeJsonFile(telegramChoiceFilePath(dataDir, projectId, sourceId), {
    choices: capTelegramChoices(choices),
  });
}

/**
 * Appends one offer (the choices of one Telegram message). Earlier offers stay
 * clickable; a click spends only its own offer.
 */
export function writeTelegramOffer(
  dataDir: string,
  projectId: string,
  sourceId: string,
  choices: TelegramChoice[],
): void {
  writeTelegramChoices(dataDir, projectId, sourceId, [
    ...readTelegramChoices(dataDir, projectId, sourceId),
    ...choices,
  ]);
}

/** Retires every choice of one session in one chat, request-bound included. */
export function retireTelegramSessionChoices(
  dataDir: string,
  projectId: string,
  sourceId: string,
  sessionId: string,
  chatId: number,
): void {
  const choices = readTelegramChoices(dataDir, projectId, sourceId);
  const kept = choices.filter(
    (choice) => choice.sessionId !== sessionId || choice.chatId !== chatId,
  );
  if (kept.length !== choices.length) writeTelegramChoices(dataDir, projectId, sourceId, kept);
}

/**
 * Retires the choices bound to one request (request id, menu id or challenge);
 * with questionIndex, only that question's choices of the request.
 */
export function retireTelegramRequestChoices(
  dataDir: string,
  projectId: string,
  sourceId: string,
  sessionId: string,
  requestId: string,
  questionIndex?: number,
): void {
  const choices = readTelegramChoices(dataDir, projectId, sourceId);
  const kept = choices.filter(
    (choice) =>
      choice.sessionId !== sessionId ||
      (choice.requestId === requestId
        ? questionIndex !== undefined && choice.questionIndex !== questionIndex
        : choice.menu?.id !== requestId && choice.interfaceConsent?.challenge !== requestId),
  );
  if (kept.length !== choices.length) writeTelegramChoices(dataDir, projectId, sourceId, kept);
}

/** Looks up one pending choice without consuming it. */
export function findTelegramChoice(
  dataDir: string,
  projectId: string,
  sourceId: string,
  token: string,
  chatId: number,
): TelegramChoice | null {
  return (
    readTelegramChoices(dataDir, projectId, sourceId).find(
      (choice) => choice.token === token && choice.chatId === chatId,
    ) ?? null
  );
}

/**
 * Consumes the whole offer the token belongs to, so sibling buttons go dead.
 * A token clicked from a chat it was not offered in consumes nothing.
 */
export function takeTelegramChoice(
  dataDir: string,
  projectId: string,
  sourceId: string,
  token: string,
  chatId: number,
): TelegramChoice | null {
  const choices = readTelegramChoices(dataDir, projectId, sourceId);
  const taken = choices.find((choice) => choice.token === token && choice.chatId === chatId);
  if (!taken) return null;
  writeTelegramChoices(
    dataDir,
    projectId,
    sourceId,
    choices.filter((choice) => choice.offerId !== taken.offerId),
  );
  return taken;
}

function interfaceConsentFilePath(dataDir: string, authority: string): string {
  return join(dataDir, "interface-consent", `${authority}.json`);
}

export function readInterfaceConsent(dataDir: string, sessionId: string): InterfaceConsent | null {
  const authority = workspaceIdOf(readSession(dataDir, sessionId) ?? { id: sessionId });
  const path = interfaceConsentFilePath(dataDir, authority);
  if (!existsSync(path)) return null;
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    throw new Error("Unreadable interface consent record");
  }
  const record = parseConsent(value);
  if (record.authority !== authority) throw new Error("Interface consent authority mismatch");
  return record;
}

export function writeInterfaceConsent(dataDir: string, record: InterfaceConsent): void {
  writePrivateJsonFile(interfaceConsentFilePath(dataDir, record.authority), record);
}

export function readTelegramReplyTarget(
  dataDir: string,
  sessionId: string,
): TelegramReplyTarget | null {
  const path = telegramReplyTargetFilePath(dataDir, sessionId);
  return readTelegramReplyTargetFile(
    existsSync(path) ? path : telegramReplyTargetFilePath(dataDir, sessionId, true),
    sessionId,
  );
}

export function hasTelegramReplyTargetFile(dataDir: string, sessionId: string): boolean {
  return [false, true].some((legacy) =>
    Boolean(
      lstatSync(telegramReplyTargetFilePath(dataDir, sessionId, legacy), {
        throwIfNoEntry: false,
      }),
    ),
  );
}

function readTelegramReplyTargetFile(path: string, sessionId: string): TelegramReplyTarget | null {
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as unknown;
    return isTelegramReplyTarget(parsed) &&
      !Object.hasOwn(parsed, "bindings") &&
      parsed.sessionId === sessionId
      ? parsed
      : null;
  } catch {
    return null;
  }
}

// Session ids that hold Telegram topic state: bindings of the given projects
// plus every reply-target file.
export function listTelegramTopicSessionIds(
  dataDir: string,
  projectIds: readonly string[],
): Set<string> {
  const ids = new Set<string>();
  for (const projectId of projectIds) {
    const dir = join(dataDir, "source-state", "telegram", projectId);
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const sourceId = entry.name.slice(0, -".json".length);
      for (const binding of readTelegramBindings(dataDir, projectId, sourceId).values()) {
        ids.add(binding.sessionId);
      }
    }
  }
  for (const [targetDir, legacy] of [
    [telegramReplyTargetDir(dataDir), false],
    [telegramReplyTargetDir(dataDir, true), true],
    [dirname(telegramAllocationFilePath(dataDir, "")), false],
  ] as const) {
    if (!existsSync(targetDir)) continue;
    for (const entry of readdirSync(targetDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      try {
        const id = decodeURIComponent(entry.name.slice(0, -".json".length));
        if (!legacy || readTelegramReplyTargetFile(join(targetDir, entry.name), id)) ids.add(id);
      } catch {
        continue;
      }
    }
  }
  return ids;
}

export type ManagedTelegramTopic = Pick<
  TelegramReplyTarget,
  "projectId" | "sourceId" | "sessionId" | "chatId"
> & { messageThreadId: number };

function managedTelegramTopicDir(dataDir: string): string {
  return join(dataDir, "source-state", "telegram-managed-topics");
}

export function recordManagedTelegramTopic(dataDir: string, topic: ManagedTelegramTopic): void {
  const key = telegramBindingKey(topic.chatId, topic.messageThreadId);
  writePrivateJsonFile(join(managedTelegramTopicDir(dataDir), `${key}.json`), topic);
}

export function forgetManagedTelegramTopic(
  dataDir: string,
  chatId: number,
  threadId: number,
): void {
  rmSync(join(managedTelegramTopicDir(dataDir), `${telegramBindingKey(chatId, threadId)}.json`), {
    force: true,
  });
}

export function readTelegramTopicOwners(dataDir: string): Map<string, Set<string>> {
  const bindingRoot = join(dataDir, "source-state", "telegram");
  const topics = new Map<string, Set<string>>();
  if (!existsSync(bindingRoot)) return topics;
  for (const project of readdirSync(bindingRoot, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    const projectDir = join(bindingRoot, project.name);
    for (const source of readdirSync(projectDir, { withFileTypes: true })) {
      if (!source.isFile() || !source.name.endsWith(".json")) continue;
      const invalidState = () =>
        new Error(
          `Invalid Telegram binding state in ${project.name}/${source.name}; repair it before reconciling topics`,
        );
      let state: unknown;
      try {
        state = readTelegramStateFile(join(projectDir, source.name));
      } catch {
        throw invalidState();
      }
      if (!isRecord(state)) throw invalidState();
      if (
        !Object.hasOwn(state, "bindings") &&
        project.name === "reply-targets" &&
        isTelegramReplyTarget(state) &&
        source.name === `${encodeURIComponent(state.sessionId)}.json`
      )
        continue;
      const bindings = state["bindings"];
      if (!Array.isArray(bindings) || !bindings.every(isTelegramBinding)) {
        throw invalidState();
      }
      for (const binding of bindings) {
        if (binding.chatId >= 0 || (binding.messageThreadId ?? 0) <= 1) continue;
        const key = telegramBindingKey(binding.chatId, binding.messageThreadId);
        const owners = topics.get(key) ?? new Set<string>();
        owners.add(binding.sessionId);
        topics.set(key, owners);
      }
    }
  }
  return topics;
}

export function listUnboundManagedTelegramTopics(dataDir: string): ManagedTelegramTopic[] {
  const topics = listManagedTelegramTopics(dataDir);
  if (topics.length === 0) return [];
  const bound = readTelegramTopicOwners(dataDir);
  return topics.filter(
    (topic) => !bound.has(telegramBindingKey(topic.chatId, topic.messageThreadId)),
  );
}

export function listManagedTelegramTopics(dataDir: string): ManagedTelegramTopic[] {
  const dir = managedTelegramTopicDir(dataDir);
  if (!existsSync(dir)) return [];
  const candidates: ManagedTelegramTopic[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(join(dir, entry.name), "utf8"));
    } catch {
      throw new Error("Unreadable managed Telegram topic receipt");
    }
    if (
      !isRecord(raw) ||
      !isTelegramBinding(raw) ||
      typeof raw["projectId"] !== "string" ||
      typeof raw["sourceId"] !== "string" ||
      raw.chatId >= 0 ||
      raw.messageThreadId === undefined ||
      raw.messageThreadId <= 1
    ) {
      throw new Error(
        "Invalid managed Telegram topic receipt; repair it before reconciling topics",
      );
    }
    const key = telegramBindingKey(raw.chatId, raw.messageThreadId);
    if (entry.name !== `${key}.json`)
      throw new Error("Managed Telegram topic receipt key mismatch");
    candidates.push({
      projectId: raw["projectId"],
      sourceId: raw["sourceId"],
      sessionId: raw.sessionId,
      chatId: raw.chatId,
      messageThreadId: raw.messageThreadId,
    });
  }
  return candidates;
}

function telegramTopicGcClockPath(dataDir: string): string {
  return join(dataDir, "source-state", "telegram-topic-gc.json");
}

export function readTelegramTopicGcClock(dataDir: string): number | null {
  const path = telegramTopicGcClockPath(dataDir);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as { lastSweepAt?: unknown } | null;
    return typeof parsed?.lastSweepAt === "number" && Number.isFinite(parsed.lastSweepAt)
      ? parsed.lastSweepAt
      : null;
  } catch {
    return null;
  }
}

export function writeTelegramTopicGcClock(dataDir: string, lastSweepAt: number): void {
  writePrivateJsonFile(telegramTopicGcClockPath(dataDir), { lastSweepAt });
}

function telegramTopicGcFailuresPath(dataDir: string): string {
  return join(dataDir, "source-state", "telegram-topic-gc-failures.json");
}

// Failed GC sweeps per session id; restart-safe retry budget.
export function readTelegramTopicGcFailures(dataDir: string): Record<string, number> {
  const path = telegramTopicGcFailuresPath(dataDir);
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter(
        (entry): entry is [string, number] =>
          typeof entry[1] === "number" && Number.isInteger(entry[1]) && entry[1] > 0,
      ),
    );
  } catch {
    return {};
  }
}

export function writeTelegramTopicGcFailures(
  dataDir: string,
  failures: Record<string, number>,
): void {
  writePrivateJsonFile(telegramTopicGcFailuresPath(dataDir), failures);
}

export function writeTelegramReplyTarget(
  dataDir: string,
  target: Omit<TelegramReplyTarget, "updatedAt">,
): void {
  writeJsonFile(telegramReplyTargetFilePath(dataDir, target.sessionId), {
    ...target,
    updatedAt: new Date().toISOString(),
  });
  deleteLegacyTelegramReplyTarget(dataDir, target.sessionId);
}

export function deleteTelegramReplyTarget(dataDir: string, sessionId: string): void {
  deleteLegacyTelegramReplyTarget(dataDir, sessionId);
  rmSync(telegramReplyTargetFilePath(dataDir, sessionId), { force: true });
}

function deleteLegacyTelegramReplyTarget(dataDir: string, sessionId: string): void {
  const path = telegramReplyTargetFilePath(dataDir, sessionId, true);
  if (readTelegramReplyTargetFile(path, sessionId)) rmSync(path, { force: true });
}

export function retireTelegramLegacyState(
  dataDir: string,
  projectId: string,
  sourceId: string,
  sessionId: string,
  assigned?: Pick<TelegramBinding, "chatId" | "messageThreadId">,
): void {
  const bindings = readTelegramBindings(dataDir, projectId, sourceId);
  const originalSize = bindings.size;
  for (const [key, binding] of bindings) {
    if (
      binding.sessionId === sessionId &&
      (binding.chatId > 0 || (binding.messageThreadId ?? 1) <= 1)
    )
      bindings.delete(key);
  }
  if (bindings.size !== originalSize) {
    writeTelegramBindings(dataDir, projectId, sourceId, bindings.values());
  }
  const choices = readTelegramChoices(dataDir, projectId, sourceId);
  const kept = choices.filter(
    (choice) =>
      choice.sessionId !== sessionId ||
      (assigned !== undefined &&
        choice.chatId === assigned.chatId &&
        choice.messageThreadId === assigned.messageThreadId),
  );
  if (kept.length !== choices.length) writeTelegramChoices(dataDir, projectId, sourceId, kept);
}

export function deleteTelegramSourceStateForSession(
  dataDir: string,
  projectId: string,
  sessionId: string,
): { removedBindings: { sourceId: string; binding: TelegramBinding }[] } {
  const dir = join(dataDir, "source-state", "telegram", projectId);
  if (!existsSync(dir)) {
    deleteTelegramReplyTarget(dataDir, sessionId);
    return { removedBindings: [] };
  }
  const removedBindings: { sourceId: string; binding: TelegramBinding }[] = [];

  const choiceDir = join(dir, "choices");
  if (existsSync(choiceDir)) {
    for (const entry of readdirSync(choiceDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const sourceId = entry.name.slice(0, -".json".length);
      const choices = readTelegramChoices(dataDir, projectId, sourceId);
      const remaining = choices.filter((choice) => choice.sessionId !== sessionId);
      if (remaining.length !== choices.length) {
        writeTelegramChoices(dataDir, projectId, sourceId, remaining);
      }
    }
  }

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const sourceId = entry.name.slice(0, -".json".length);
    const bindings = readTelegramBindings(dataDir, projectId, sourceId);
    for (const binding of bindings.values()) {
      if (binding.sessionId === sessionId) removedBindings.push({ sourceId, binding });
    }
    const remaining = [...bindings.values()].filter((binding) => binding.sessionId !== sessionId);
    if (remaining.length !== bindings.size) {
      const lastUpdateId = readTelegramLastUpdateId(dataDir, projectId, sourceId);
      writeTelegramBindings(
        dataDir,
        projectId,
        sourceId,
        remaining,
        lastUpdateId === undefined ? {} : { lastUpdateId },
      );
    }
  }
  deleteTelegramReplyTarget(dataDir, sessionId);
  return { removedBindings };
}

export function listActiveServiceProblems(
  dataDir: string,
  projectId: string,
  sessionId: string,
  serviceId: string,
): string[] {
  const dir = join(dataDir, "source-state", "service", projectId);
  if (!existsSync(dir)) return [];

  const activeRules = new Set<string>();
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const path = join(dir, entry.name, `${sessionId}.json`);
    if (!existsSync(path)) continue;
    const state = readUnlessVanished(() => readServiceSourceStateFile(path));
    if (!state || state.serviceId !== serviceId) continue;
    for (const [ruleId, ruleState] of Object.entries(state.rules)) {
      if (ruleState.active) {
        activeRules.add(ruleId);
      }
    }
  }
  return [...activeRules].sort();
}

export function deleteServiceSourceStatesForSession(
  dataDir: string,
  projectId: string,
  sessionId: string,
): void {
  const dir = join(dataDir, "source-state", "service", projectId);
  if (!existsSync(dir)) return;

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    rmSync(join(dir, entry.name, `${sessionId}.json`), { force: true });
  }
}

export function deleteServiceSourceStatesForService(
  dataDir: string,
  projectId: string,
  sessionId: string,
  serviceId: string,
): void {
  const dir = join(dataDir, "source-state", "service", projectId);
  if (!existsSync(dir)) return;

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const path = join(dir, entry.name, `${sessionId}.json`);
    if (!existsSync(path)) continue;
    const state = readUnlessVanished(() => readServiceSourceStateFile(path));
    if (state?.serviceId === serviceId) {
      rmSync(path, { force: true });
    }
  }
}
