import { createReadStream } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { basename } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { URL } from "node:url";
import {
  lifecycleErrorReceipt,
  parseLifecycleOperationId,
  SessionLifecycleError,
  RestoreOperationError,
} from "./session-lifecycle.js";
import { sendErrorOutcome } from "./send-outcome.js";
import { parseAgentName } from "./agents/index.js";
import { z } from "zod";
import {
  AuthorizationCooldownError,
  AuthorizationError,
  authProviderSchema,
} from "./auth-accounts.js";
import { authLoginMethodSchema } from "./auth-proxy.js";
import { isExistingFile } from "./registry.js";
import { agentPaneChildFallbackEnabled } from "./agents/executable.js";
import {
  AgentModelError,
  AgentReasoningEffortError,
  listAgentModelCatalog,
} from "./agents/models.js";
import { readAutoUpdateFlag, writeAutoUpdateFlag } from "./auto-update-config.js";
import { AutoPingError, AutoPingService, redactAutoPingHandles } from "./auto-ping.js";
import { assertConfigMayUseProdSlot } from "./config.js";
import { TelegramDefaultSourceError } from "./telegram-routing.js";
import { PrAlertOwnerRequestError } from "./pr-alert-owner.js";
import { projectConversationPage } from "./conversation-page.js";
import { readCronJobs, UnknownCronProjectError } from "./cron-jobs.js";
import {
  CronJobEditError,
  cronJobIdentity,
  readCronJobDraft,
  saveCronJobDraft,
} from "./cron-job-editor.js";
import type { ProcSnapshot } from "./sidecars/reap.js";
import {
  clearFailedDeploySwitchRecord,
  deploySwitchStatePath,
  readUpdateNotice,
  reconcileDeploySwitchState,
} from "./deploy-switch-state.js";
import { startDeploySwitch } from "./deploy-switch.js";
import { EventBus } from "./event-bus.js";
import {
  DEFAULT_EVENT_LOG_CONFIG,
  appendEventLog,
  flushEventLogCollapse,
  logSpurEvent,
  logSpurEventUncollapsed,
  setEventLogConfig,
  type SpurLogEntry,
  type SpurLogLevel,
} from "./event-log.js";
import {
  DEFAULT_USER_ACTION_LOG_CONFIG,
  appendUserAction,
  buildUserActionRecord,
  readSessionUserActions,
  readUserActionLog,
  setUserActionLogConfig,
  type UserActionOrigin,
} from "./user-action-log.js";
import { startConfiguredBacklogs } from "./backlog/index.js";
import { JiraBacklogService } from "./backlog/jira-backlog.js";
import { LinearBacklogService } from "./backlog/linear-backlog.js";
import { spawnableProjects, startConfiguredSources } from "./event-sources/index.js";
import type { SourceWorkbench, SourceWorkSessionItem } from "./event-sources/types.js";
import { flushGhPollCycles, initializeGhPath, setGhEventSink } from "./gh.js";
import { writeStderr } from "./io.js";
import { readSession } from "./metadata.js";
import { parseSessionLinkFilters } from "./session-slots.js";
import { parseSessionSummaryQuery } from "./session-summary.js";
import {
  parseSessionTransitionsQuery,
  SessionTransitionsCursorError,
} from "./session-transitions.js";
import { ACTIONS_COLLECTION, StoreError, StoreService, type StoreQuery } from "./stores.js";
import { activeTaskAgentRoots, taskAgentPrompt, TaskAgentService } from "./task-agents.js";
import { TaskAuthority } from "./task-authority.js";
import { TaskDispatcher } from "./task-dispatcher.js";
import { taskCleanupSchema } from "./task-retention.js";
import { decodeTaskSegment, parseBody, TaskError, TaskService } from "./tasks.js";
import { SseHub, acceptsEventStream } from "./sse.js";
import { StoreAgent, parseAgentMessage } from "./store-agent.js";
import { StoreActions } from "./store-actions.js";
import {
  PageEvents,
  assertPagePrefixFree,
  listPages,
  removePageDir,
  resolvePageFile,
  type CreatePageRequest,
} from "./pages.js";
import { PageSourceSync } from "./page-source.js";
import { withTimeout } from "./promise-timeout.js";
import { startRuntimeLogCollector, type RuntimeLogCollector } from "./runtime-log-collector.js";
import { captureTmuxPane } from "./runtime-tmux.js";
import { getReleases } from "./releases-cache.js";
import { buildUsageReport } from "./usage-report.js";
import {
  AgentExitedBeforeSendError,
  BacklogTakeConflictError,
  GithubPrCheckUnavailableError,
  InvalidClearPortError,
  InvalidConfigPathError,
  InvalidSourceReplyInputError,
  InvalidSessionMemoryInputError,
  InvalidSessionSubscriptionInputError,
  isRestorableSession,
  ForeignAgentProcessError,
  LaunchPromptPendingError,
  NativePromptActiveError,
  OpenPrActionRequiredError,
  PreflightPreviewError,
  isListedSessionView,
  QueueDeliveryInFlightError,
  RateLimitClearError,
  SessionAdmissionDeniedError,
  SessionBranchRenameError,
  SessionEndedError,
  SessionNotReopenableError,
  SessionNotRestorableError,
  HandoffTargetNotStalledError,
  IdempotencyKeyConflictError,
  InvalidIdempotencyKeyError,
  SessionRateLimitedError,
  SessionResourceNotFoundError,
  SessionService,
  SessionStartingError,
  SidecarPortConflictError,
  SidecarProbeUnresponsiveError,
  SpawnBatchConflictError,
  WakeDispatchConflictError,
  WakeTargetMissingError,
} from "./session-service.js";
import {
  dropsQueuedSend,
  startConfiguredTriggers,
  type TriggerGroupController,
  type TriggerSendAdmissions,
} from "./triggers.js";
import { updateLedgerPath } from "./update-ledger.js";
import { getVersion } from "./version.js";
import {
  SESSION_STATES,
  isSessionState,
  type AgentName,
  type CompleteSessionRequest,
  type ConnectProjectConfigRequest,
  type CreateProjectRequest,
  type DisconnectProjectConfigRequest,
  type SessionLifecycleSnapshot,
  type KillSessionRequest,
  type AutoPingMuteMode,
  type OpenPrAction,
  type PreflightRequest,
  type HandoffSessionRequest,
  type RespawnSessionRequest,
  type RestoreSessionRequest,
  type RunServiceRequest,
  type ScheduleSessionWakeRequest,
  type DispatchSessionWakeRequest,
  type UpdateSessionWakeMessageRequest,
  type WakeTarget,
  type SendMessageRequest,
  type SendOutcome,
  type SourceReplyRequest,
  type StartSidecarRequest,
  type SpawnSessionRequest,
  type SubscribeSessionStatesRequest,
  type UpdateProjectRequest,
  type UpdateSessionSlotsRequest,
  type TodoActor,
  type TodoMutationRequest,
  type TodoWaitTarget,
  type WriteSnapshotRequest,
  type SessionLinkFilter,
  type SessionListView,
  type SessionView,
} from "./types.js";
import {
  InvalidTodoRequestError,
  TodoEmptyLedgerError,
  TodoLedgerCorruptError,
  TodoOpenWorkError,
  TodoTransitionConflictError,
} from "./todo.js";
import { parseSessionPrBinding } from "./session-pr.js";
import { CLOSEOUT_VERSION, CloseoutCorruptError } from "./closeout-archive.js";
import { parseArtifactRelativePath, type SessionArtifactFile } from "./session-artifacts.js";
import {
  InvalidSnapshotRequestError,
  SnapshotConflictError,
  SnapshotCorruptError,
  SnapshotTooLargeError,
  WorkSnapshotRequiredError,
  parseSnapshotIncludeDone,
  parseSnapshotListQuery,
  parseTaskSnapshotsLimit,
} from "./snapshots.js";
import { parseTaskStatusRequest, TaskStatusError } from "./task-status.js";
import {
  currentQuestion,
  InvalidRequestAnswerError,
  parseRequestAnswerBody,
  RequestSupersededError,
} from "./session-request.js";
import { ConsentRejectedError } from "./review-interface-consent.js";

interface JsonError {
  error: string;
}

export function projectSourceSession(session: SessionListView): SourceWorkSessionItem {
  const pending = session.lifecycle.operation?.phase === "pending";
  const question =
    session.request?.kind === "question" ? currentQuestion(session.request) : undefined;
  const candidate =
    session.pr?.url ?? session.slots?.links.find((link) => link.label === "pr")?.url;
  let prUrl: string | undefined;
  if (candidate) {
    try {
      const url = new URL(candidate);
      if (
        (url.protocol === "https:" || url.protocol === "http:") &&
        !url.username &&
        !url.password
      ) {
        prUrl = url.href;
      }
    } catch {
      // External slot metadata is not necessarily a URL.
    }
  }
  return {
    id: session.id,
    project: session.project,
    agent: session.agent,
    state: session.state,
    status: session.status,
    lastActivityAt: session.lastActivityAt,
    runtimeAlive: session.runtimeAlive,
    canContinue: session.runtimeAlive && !dropsQueuedSend(session) && !pending,
    restorable: isRestorableSession(session) && !pending,
    model: session.model ?? null,
    ...(session.mode ? { mode: session.mode } : {}),
    ...(session.slots?.title ? { title: session.slots.title } : {}),
    ...(dropsQueuedSend(session) ? { inactive: true } : {}),
    ...(prUrl ? { prUrl } : {}),
    ...(question && session.request?.kind === "question"
      ? {
          request: {
            id: session.request.id,
            questionIndex: session.request.current,
            questionCount: session.request.questions.length,
            optionValues: question.options.map((option) => option.value),
            multiSelect: question.multiSelect === true,
          },
        }
      : {}),
  };
}

const SOURCE_SESSION_RETRY_DELAYS_MS = [250, 750];

function isSnapshotChanged(error: unknown): boolean {
  return (
    error instanceof SessionLifecycleError &&
    error.payload.code === "session_lifecycle_snapshot_changed"
  );
}

/** One session by id with the same inclusion as `service.list({ view: "dashboard" })`. */
export async function sourceSessionById(
  service: Pick<SessionService, "get">,
  sessionId: string,
): Promise<SourceWorkSessionItem | null> {
  try {
    let view: SessionView | undefined;
    for (let attempt = 0; view === undefined; attempt += 1) {
      try {
        view = await service.get(sessionId);
      } catch (error) {
        const delay = SOURCE_SESSION_RETRY_DELAYS_MS[attempt];
        if (!isSnapshotChanged(error) || delay === undefined) throw error;
        await sleep(delay);
      }
    }
    return isListedSessionView(view, view.lifecycle.operation, false)
      ? projectSourceSession(view)
      : null;
  } catch (error) {
    if (error instanceof SessionResourceNotFoundError) return null;
    throw error;
  }
}

export function createSourceWorkbench(
  service: Pick<
    SessionService,
    "listProjects" | "launchOptions" | "list" | "get" | "restore" | "complete" | "kill"
  >,
): SourceWorkbench {
  const assertSpawnableProject = (project: string): void => {
    if (!spawnableProjects(service.listProjects()).some((entry) => entry.id === project)) {
      throw new SessionResourceNotFoundError("Project is no longer available for launch");
    }
  };
  return {
    async launchOptions(request) {
      assertSpawnableProject(request.project);
      return service.launchOptions(request);
    },
    async listSessions() {
      return (await service.list({ view: "dashboard", includeCompleted: true })).map(
        projectSourceSession,
      );
    },
    async getSession(sessionId) {
      return projectSourceSession(await service.get(sessionId));
    },
    async completeSession(sessionId) {
      await service.complete(
        sessionId,
        { prAction: "leave_open" },
        {
          todoActor: { kind: "human", origin: "telegram" },
        },
      );
    },
    async killSession(sessionId) {
      await service.kill(sessionId, { prAction: "leave_open" });
    },
    async restoreSession({ sessionId, expectedProject }) {
      const current = await service.get(sessionId);
      assertSpawnableProject(expectedProject);
      if (current.id !== sessionId || current.project !== expectedProject) {
        throw new SessionResourceNotFoundError("Session is no longer in the selected project");
      }
      if (!projectSourceSession(current).restorable) {
        throw new Error("Session is not available for restore");
      }
      return projectSourceSession(await service.restore(sessionId));
    },
  };
}

interface ServiceLogger {
  info?: (message: string) => void;
  warn?: (message: string) => void;
}

class InvalidWakeRequestError extends Error {
  readonly statusCode = 400;
}

class InvalidJsonBodyError extends Error {
  readonly statusCode = 400;
}

// Stashes the parsed request body on the IncomingMessage so the finally-block
// user-action logger can decode params without re-reading the (already-consumed) stream.
const BODY_SYMBOL = Symbol("spurParsedBody");

function stashParsedBody(request: IncomingMessage, value: unknown): void {
  (request as IncomingMessage & { [BODY_SYMBOL]?: unknown })[BODY_SYMBOL] = value;
}

function readParsedBody(request: IncomingMessage): unknown {
  return (request as IncomingMessage & { [BODY_SYMBOL]?: unknown })[BODY_SYMBOL];
}

function parseOrigin(value: string | string[] | undefined): UserActionOrigin {
  if (value === "cli" || value === "ui" || value === "mcp") return value;
  return "unknown";
}

export async function resolveTodoMutationActor(args: {
  origin: UserActionOrigin;
  callerHeader: string | string[] | undefined;
  targetSessionId: string;
  lookup: (
    sessionId: string,
  ) => { id: string; agent: AgentName } | Promise<{ id: string; agent: AgentName }>;
  invalid?: new (message: string) => Error;
  /** The caller may act on a session other than its own (handoff of a stalled session). */
  anyTarget?: boolean;
}): Promise<TodoActor> {
  const { origin, callerHeader, targetSessionId, lookup } = args;
  const Invalid = args.invalid ?? InvalidTodoRequestError;
  if (Array.isArray(callerHeader)) throw new Invalid("Caller session header is invalid");
  if (callerHeader) {
    if (origin !== "cli") throw new Invalid("Caller session requires CLI origin");
    if (!args.anyTarget && callerHeader !== targetSessionId)
      throw new Invalid("Caller session does not match target session");
    const caller = await lookup(callerHeader);
    return { kind: "agent", agent: caller.agent, sessionId: caller.id };
  }
  if (origin === "cli" || origin === "ui" || origin === "mcp") return { kind: "human", origin };
  throw new Invalid("Request origin is invalid");
}

function authorizeAutoPingTarget(args: {
  origin: UserActionOrigin;
  callerHeader: string | string[] | undefined;
  targetSessionId: string;
  lookup: (sessionId: string) => { id: string };
}): void {
  try {
    args.lookup(args.targetSessionId);
  } catch {
    throw new AutoPingError("session_not_found", 404, "Auto-ping target session not found");
  }
  if (Array.isArray(args.callerHeader)) {
    throw new AutoPingError("forbidden", 403, "Caller session header is invalid");
  }
  if (args.callerHeader) {
    if (args.origin !== "cli" || args.callerHeader !== args.targetSessionId) {
      throw new AutoPingError("forbidden", 403, "Caller session does not match auto-ping owner");
    }
    return;
  }
  if (args.origin !== "cli" && args.origin !== "ui" && args.origin !== "mcp") {
    throw new AutoPingError("forbidden", 403, "Auto-ping request origin is invalid");
  }
}

function decodeAutoPingPathSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new AutoPingError("invalid_request", 400, "Auto-ping route identifier is invalid");
  }
}

// ToDo state gates the agent, never the person driving Spur: a CLI or UI
// request that no session made on its own behalf carries a human actor, and
// the service skips the empty/unfinished ledger block for it.
function humanTodoOptions(
  origin: UserActionOrigin,
  callerHeader: string | string[] | undefined,
): { todoActor: TodoActor } | undefined {
  if (callerHeader || (origin !== "cli" && origin !== "ui" && origin !== "mcp")) return undefined;
  return { todoActor: { kind: "human", origin } };
}

export type StartedServer = SessionService & {
  stop(): Promise<void>;
};

const DEFAULT_LOGGER: ServiceLogger = {
  info: writeStderr,
  warn: writeStderr,
};
const SHUTDOWN_GRACE_MS = 5_000;
// A request handled for longer than this writes one http.request.slow event.
const HTTP_REQUEST_SLOW_MS = 1_000;
const AGENT_STATUS_SAMPLE_MS = 5_000;

// Total budget for a shutdown, measured from the signal to the last teardown step.
// Every await inside shutdown() is bounded by what is left of it, so no single step
// (source poller stop, trigger drain, connection close) can overrun the service
// manager's stop timeout. The packaged systemd unit uses the default
// TimeoutStopSec=90s; overrunning that means SIGKILL, which skips teardown entirely
// and leaves half-written state behind. 45s leaves room for the slowest healthy
// teardown observed in production (~17s) while keeping a wide margin under 90s.
const SHUTDOWN_DEADLINE_MS = 45_000;

// Hard backstop for the signal path: if teardown itself wedges past the budget (a step
// that never yields back, a pending microtask chain), exit anyway and log the handles
// still open. Sits above SHUTDOWN_DEADLINE_MS so the bounded path always wins the race
// when it is working, and far below TimeoutStopSec so systemd never has to SIGKILL.
const SHUTDOWN_FORCE_EXIT_MS = 60_000;

// Upper bound, per step, on how long a reload waits for sources.stop() and triggers.stop()
// to drain. A blocked poll, script run or delivery (e.g. one awaiting a submit-ack that
// never matches) would otherwise hang stop() forever and leave the daemon stuck on 503.
// The bound exceeds a delivery's own ack timeout (~2 min observed) so natural completion
// wins the race in the common case; pathological reloads unblock within an operator-
// tolerable window. Shutdown does NOT use this bound: it exceeds TimeoutStopSec, so
// shutdown passes its own remaining budget instead.
const RELOAD_STOP_TIMEOUT_MS = 180_000;

// Bound the shutdown drain of in-flight background spawns so teardown never hangs
// on a spawn that fails to settle.
const BACKGROUND_SPAWN_DRAIN_TIMEOUT_MS = 5_000;

// Sandbox flags for served HTML artifacts. allow-same-origin is deliberately absent:
// scripts run, but in an opaque origin with no access to Spur's cookies or storage.
// The web preview frames mirror this flag list in packages/web/src/lib/artifact-html.ts;
// the server test above asserts the two stay identical.
const ARTIFACT_HTML_SANDBOX = "sandbox allow-scripts allow-forms allow-popups allow-modals";

async function readJsonBody<T>(request: IncomingMessage, maxBytes = 1_000_000): Promise<T> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      throw new Error(`Request body exceeds ${maxBytes} bytes`);
    }
    chunks.push(buf);
  }

  const body = Buffer.concat(chunks).toString("utf-8").trim();
  if (!body) {
    const empty = {} as T;
    stashParsedBody(request, empty);
    return empty;
  }

  try {
    const parsed = JSON.parse(body) as T;
    stashParsedBody(request, parsed);
    return parsed;
  } catch {
    throw new InvalidJsonBodyError("Invalid JSON in request body");
  }
}

interface StoreWriteRequest {
  data?: unknown;
  expectedRev?: unknown;
}

function parseQueryInteger(value: string, name: string): number {
  if (!/^\d+$/.test(value)) {
    throw new StoreError(400, `${name} must be a non-negative integer`);
  }
  return Number.parseInt(value, 10);
}

function parseExpectedRev(value: unknown): { expectedRev?: number } {
  if (value === undefined) return {};
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new StoreError(400, "expectedRev must be a non-negative integer");
  }
  return { expectedRev: value };
}

function parseStoreListQuery(params: URLSearchParams): StoreQuery {
  const limit = params.get("limit");
  const startAfter = params.get("startAfter");
  return {
    ...(limit === null ? {} : { limit: parseQueryInteger(limit, "limit") }),
    ...(startAfter === null ? {} : { startAfter }),
  };
}

const lifecycleErrors = new WeakMap<ServerResponse, SessionLifecycleSnapshot>();
const sendErrors = new WeakMap<ServerResponse, SendOutcome>();

function sendJson(response: ServerResponse, statusCode: number, payload: unknown): void {
  const lifecycle = lifecycleErrors.get(response);
  if (lifecycle && isRecord(payload)) payload = { ...payload, lifecycle };
  const sendOutcome = sendErrors.get(response);
  if (sendOutcome && isRecord(payload)) payload = { ...payload, sendOutcome };
  // Compact, not pretty-printed: the listing payloads run to megabytes and the
  // 2-space indent was ~10% of every one of them, re-serialized on each poll.
  const body = Buffer.from(JSON.stringify(payload) + "\n", "utf8");
  response.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(body.byteLength),
  });
  response.end(body);
}

/** undefined: absent (latest); null: not a positive integer. */
function parseCloseoutVersion(params: URLSearchParams): number | undefined | null {
  const raw = params.get("version");
  if (raw === null) return undefined;
  return CLOSEOUT_VERSION.test(raw) ? Number(raw) : null;
}

function sendError(response: ServerResponse, statusCode: number, message: string): void {
  sendJson(response, statusCode, { error: message } satisfies JsonError);
}

function decodeArtifactPath(raw: string): string {
  return raw
    .split("/")
    .map((segment) => decodeURIComponent(segment))
    .join("/");
}

function sendArtifact(response: ServerResponse, artifact: SessionArtifactFile): void {
  // Top-level SVG documents ignore CSP sandbox. Serve those as downloads.
  const inline = artifact.kind !== "download" && artifact.mimeType !== "image/svg+xml";
  response.writeHead(200, {
    "content-type": artifact.mimeType,
    "content-length": String(artifact.size),
    "content-disposition": `${inline ? "inline" : "attachment"}; filename="${encodeURIComponent(basename(artifact.name))}"`,
    "cache-control": "no-store",
    ...(artifact.mimeType.startsWith("text/html")
      ? { "content-security-policy": ARTIFACT_HTML_SANDBOX }
      : {}),
  });
  const stream = createReadStream(artifact.path);
  stream.on("error", () => {
    if (!response.headersSent) sendError(response, 500, "Failed to read artifact");
    else response.destroy();
  });
  stream.pipe(response);
}

interface FailRequestOptions {
  // Omitted: 5xx logs "error", anything lower logs "warn".
  level?: SpurLogLevel;
  method?: string | undefined;
  path?: string | undefined;
  // Present: sent verbatim as the response body instead of the `{ error }` shape.
  payload?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseOpenPrAction(value: unknown): OpenPrAction | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value !== "leave_open" && value !== "close") {
    throw new Error("prAction must be leave_open or close");
  }
  return value;
}

function parseStartSidecarRequest(raw: unknown): StartSidecarRequest {
  if (!isRecord(raw)) {
    return {};
  }
  const request: StartSidecarRequest = {};
  const callerSidecarName = raw["callerSidecarName"];
  if (typeof callerSidecarName === "string") {
    request.callerSidecarName = callerSidecarName;
  }
  const callerSidecarDepth = raw["callerSidecarDepth"];
  if (typeof callerSidecarDepth === "number") {
    request.callerSidecarDepth = callerSidecarDepth;
  }
  const clearPort = raw["clearPort"];
  if (clearPort !== undefined) {
    if (typeof clearPort !== "number" || !Number.isInteger(clearPort)) {
      throw new InvalidClearPortError("clearPort must be an integer");
    }
    request.clearPort = clearPort;
  }
  return request;
}

function parseSweepSidecarsRequest(raw: unknown): { reap: boolean } {
  if (!isRecord(raw)) {
    return { reap: false };
  }
  return { reap: raw["reap"] === true };
}

function parseWakeTarget(raw: unknown): WakeTarget {
  if (raw === "scheduled" || raw === "interval" || raw === "daily") {
    return raw;
  }
  throw new InvalidWakeRequestError("target must be scheduled, interval, or daily");
}

function rejectWakeScheduleFields(raw: Record<string, unknown>): void {
  for (const field of ["at", "delayMs", "intervalMs", "dailyAt", "stopCondition"] as const) {
    if (raw[field] !== undefined) {
      throw new InvalidWakeRequestError(`${field} cannot be combined with target`);
    }
  }
}

function parseUpdateSessionWakeMessageRequest(
  raw: Record<string, unknown>,
): UpdateSessionWakeMessageRequest {
  const target = parseWakeTarget(raw["target"]);
  const message = raw["message"];
  if (typeof message !== "string" || message.trim().length === 0) {
    throw new InvalidWakeRequestError("message must be a non-empty string");
  }
  rejectWakeScheduleFields(raw);
  return { target, message: message.trim() };
}

function parseDispatchSessionWakeRequest(raw: Record<string, unknown>): DispatchSessionWakeRequest {
  const target = parseWakeTarget(raw["target"]);
  if (raw["message"] !== undefined) {
    throw new InvalidWakeRequestError("message cannot be combined with dispatch");
  }
  rejectWakeScheduleFields(raw);
  return { target, dispatch: true };
}

type ParsedSessionWakeRequest =
  | { mode: "schedule"; request: ScheduleSessionWakeRequest }
  | { mode: "update"; request: UpdateSessionWakeMessageRequest }
  | { mode: "dispatch"; request: DispatchSessionWakeRequest };

function parseSessionWakeRequest(raw: unknown): ParsedSessionWakeRequest {
  if (!isRecord(raw)) {
    return { mode: "schedule", request: {} };
  }
  if (raw["target"] !== undefined) {
    if (raw["dispatch"] === true) {
      return { mode: "dispatch", request: parseDispatchSessionWakeRequest(raw) };
    }
    return { mode: "update", request: parseUpdateSessionWakeMessageRequest(raw) };
  }
  const request: ScheduleSessionWakeRequest = {};
  const at = raw["at"];
  if (typeof at === "string") {
    request.at = at;
  }
  const delayMs = raw["delayMs"];
  if (typeof delayMs === "number") {
    request.delayMs = delayMs;
  }
  const intervalMs = raw["intervalMs"];
  if (typeof intervalMs === "number") {
    request.intervalMs = intervalMs;
  }
  const dailyAt = raw["dailyAt"];
  if (dailyAt !== undefined) {
    if (!Array.isArray(dailyAt) || dailyAt.some((entry) => typeof entry !== "string")) {
      throw new Error("dailyAt must be an array of HH:MM strings");
    }
    request.dailyAt = dailyAt;
  }
  const stopCondition = raw["stopCondition"];
  if (typeof stopCondition === "string") {
    request.stopCondition = stopCondition;
  }
  const message = raw["message"];
  if (typeof message === "string") {
    request.message = message;
  }
  return { mode: "schedule", request };
}

export function parseCompleteSessionRequest(raw: unknown): CompleteSessionRequest {
  if (!isRecord(raw)) {
    return {};
  }
  const scope = raw["scope"];
  if (scope !== undefined && scope !== "session" && scope !== "desk") {
    throw new Error("Invalid complete scope");
  }
  const prAction = parseOpenPrAction(raw["prAction"]);
  const operationId = parseLifecycleOperationId(raw["operationId"]);
  return {
    ...(operationId ? { operationId } : {}),
    ...(scope === "session" || scope === "desk" ? { scope } : {}),
    ...(prAction ? { prAction } : {}),
    ...(raw["skipPrCheck"] === true ? { skipPrCheck: true } : {}),
  };
}

function parseWriteSnapshotRequest(raw: unknown): { content: string; final: boolean } {
  if (!isRecord(raw)) throw new Error("Snapshot request must be an object");
  if (Object.keys(raw).some((key) => key !== "content" && key !== "final"))
    throw new Error("Snapshot request contains unknown fields");
  const { content, final } = raw as Partial<Record<keyof WriteSnapshotRequest, unknown>>;
  if (typeof content !== "string" || !content.trim()) throw new Error("content must be nonblank");
  if (final !== undefined && typeof final !== "boolean") throw new Error("final must be a boolean");
  return { content, final: final === true };
}

function parseTodoMutationRequest(raw: unknown): TodoMutationRequest {
  if (!isRecord(raw)) throw new Error("ToDo request must be an object");
  const action = raw["action"];
  const allowed =
    action === "add"
      ? ["action", "text", "reason"]
      : action === "resume"
        ? ["action", "itemId"]
        : action === "hold"
          ? ["action", "itemId", "reason", "blocker", "requiredHumanAction", "waitFor"]
          : ["action", "itemId", "reason"];
  if (Object.keys(raw).some((key) => !allowed.includes(key)))
    throw new Error("ToDo request contains unknown fields");
  const required = (name: string): string => {
    const value = raw[name];
    if (typeof value !== "string" || !value.trim()) throw new Error(`${name} must be nonblank`);
    return value.trim();
  };
  if (action === "add") return { action, text: required("text"), reason: required("reason") };
  if (action === "complete" || action === "cancel")
    return { action, itemId: required("itemId"), reason: required("reason") };
  if (action === "resume") return { action, itemId: required("itemId") };
  if (action === "hold") {
    const blocker = raw["blocker"];
    if (blocker !== "external" && blocker !== "human")
      throw new Error("blocker must be external or human");
    if (blocker === "external" && raw["requiredHumanAction"] !== undefined)
      throw new Error("requiredHumanAction is valid only for a human blocker");
    const requiredHumanAction = blocker === "human" ? required("requiredHumanAction") : undefined;
    const waitFor = raw["waitFor"] === undefined ? undefined : parseTodoWaitFor(raw["waitFor"]);
    if (waitFor && blocker !== "external")
      throw new Error("waitFor is valid only for an external blocker");
    return {
      action,
      itemId: required("itemId"),
      reason: required("reason"),
      blocker,
      ...(requiredHumanAction ? { requiredHumanAction } : {}),
      ...(waitFor ? { waitFor } : {}),
    };
  }
  throw new Error("Unsupported ToDo action");
}

function parseTodoWaitFor(raw: unknown): TodoWaitTarget[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 2)
    throw new Error("waitFor must hold one or two targets");
  const targets = raw.map((entry: unknown): TodoWaitTarget => {
    if (!isRecord(entry)) throw new Error("waitFor target must be an object");
    if (entry["kind"] === "pr") {
      if (Object.keys(entry).some((key) => key !== "kind" && key !== "url"))
        throw new Error("waitFor target contains unknown fields");
      const binding = typeof entry["url"] === "string" ? parseSessionPrBinding(entry["url"]) : null;
      if (!binding) throw new Error("waitFor pr url must be a GitHub pull request URL");
      return { kind: "pr", url: binding.url };
    }
    if (entry["kind"] === "session") {
      if (Object.keys(entry).some((key) => key !== "kind" && key !== "sessionId"))
        throw new Error("waitFor target contains unknown fields");
      const sessionId = entry["sessionId"];
      if (typeof sessionId !== "string" || !sessionId.trim())
        throw new Error("waitFor sessionId must be nonblank");
      return { kind: "session", sessionId: sessionId.trim() };
    }
    throw new Error("waitFor target kind must be pr or session");
  });
  if (new Set(targets.map((target) => target.kind)).size !== targets.length)
    throw new Error("waitFor targets must have distinct kinds");
  return targets;
}

export function parseKillSessionRequest(raw: unknown): KillSessionRequest {
  if (!isRecord(raw)) {
    return {};
  }
  const request: KillSessionRequest = {};
  const force = raw["force"];
  if (typeof force === "boolean") {
    request.force = force;
  }
  const prAction = parseOpenPrAction(raw["prAction"]);
  if (prAction) {
    request.prAction = prAction;
  }
  if (raw["skipPrCheck"] === true) {
    request.skipPrCheck = true;
  }
  return request;
}

export function parseRestoreSessionRequest(raw: unknown): RestoreSessionRequest {
  if (!isRecord(raw)) {
    return {};
  }
  if (hasInvalidForceQuota(raw)) throw new Error("forceQuota must be a boolean");
  const operationId = parseLifecycleOperationId(raw["operationId"]);
  return {
    ...(operationId ? { operationId } : {}),
    ...(raw["restart"] === true ? { restart: true } : {}),
    ...(raw["force"] === true ? { force: true } : {}),
    ...(raw["overrideTokenBudget"] === true ? { overrideTokenBudget: true } : {}),
    ...(raw["forceQuota"] === true ? { forceQuota: true } : {}),
  };
}

/** forceQuota is a human override: an agent caller (MCP origin or caller-session header) is refused. */
function agentForcesQuota(
  body: unknown,
  origin: UserActionOrigin,
  callerHeader: string | string[] | undefined,
): boolean {
  return isAgentCaller(origin, callerHeader) && isRecord(body) && body["forceQuota"] === true;
}

function hasInvalidForceQuota(body: unknown): boolean {
  return isRecord(body) && body.forceQuota !== undefined && typeof body.forceQuota !== "boolean";
}

function isAgentCaller(
  origin: UserActionOrigin,
  callerHeader: string | string[] | undefined,
): boolean {
  return origin === "mcp" || callerHeader !== undefined;
}

function isTaskRetentionOperator(
  origin: UserActionOrigin,
  callerHeader: string | string[] | undefined,
): boolean {
  return (origin === "cli" || origin === "ui") && !isAgentCaller(origin, callerHeader);
}

const AGENT_QUOTA_OVERRIDE_ERROR = "Agent session cannot override a usage limit";

// Bounds the wait for a source or trigger controller to stop. Returns normally whether
// stop() completed, overran the timeout, or rejected — teardown is best-effort and must
// never block (or fail) a reload. On timeout/rejection the old controller is abandoned
// and `report` is called with the reason so the daemon can log it; its in-flight promise
// keeps draining in the background.
export async function stopBounded(
  controller: { stop(): void | Promise<void> },
  timeoutMs: number,
  label: string,
  report: (message: string) => void,
): Promise<void> {
  try {
    await withTimeout(Promise.resolve(controller.stop()), timeoutMs, `${label} timeout`);
  } catch (error) {
    report(error instanceof Error ? error.message : String(error));
  }
}

// Counts the handles still keeping the event loop alive, grouped by resource kind
// (e.g. { Timeout: 2, TCPSocketWrap: 7 }). Reported when the shutdown backstop fires so
// a wedged teardown names what held it instead of just "timed out".
export function summarizeActiveResources(): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const resource of process.getActiveResourcesInfo()) {
    counts[resource] = (counts[resource] ?? 0) + 1;
  }
  return counts;
}

// Arms the last-resort exit for the signal path: `onForceExit` runs once `timeoutMs`
// elapses without teardown reaching its disarm call. The timer is unref'd so arming it
// can never be the thing that keeps a healthy process alive. Returns the disarm.
export function armShutdownBackstop(
  timeoutMs: number,
  onForceExit: (activeResources: Record<string, number>) => void,
): () => void {
  const timer = setTimeout(() => {
    onForceExit(summarizeActiveResources());
  }, timeoutMs);
  timer.unref();
  return () => clearTimeout(timer);
}

// The backstop's `onForceExit` calls `process.exit(0)` directly and never reaches the
// normal shutdown path's own `flushGhPollCycles()` call in its `finally` — so this
// is its own flush point. `logBeforeExit` runs the caller's own log write between the
// flush and the exit; `flushGhPollCycles()` deletes each run as it flushes, so this can
// never double-emit against a normal-path flush that also ran.
export function forceShutdownExit(logBeforeExit: () => void): void {
  flushGhPollCycles();
  logBeforeExit();
  process.exit(0);
}

export interface ReloadApplyHooks {
  // Swap the registry to the reloaded config, then bring automation up against it.
  applyNext: () => void;
  startAutomation: () => Promise<void>;
  // Restore the previous config when the reloaded one fails to start.
  applyPrevious: () => void;
  onReloaded: () => void;
  // The reloaded config failed AND the rollback failed to restart — automation is now
  // down. Surfaced as a distinct error so a "responsive but running nothing" daemon is
  // observable rather than looking healthy to a liveness probe.
  onRollbackFailed: (message: string) => void;
  setReady: (ready: boolean) => void;
}

// Applies a reloaded config and (re)starts automation, rolling back to the previous
// config if the new one fails to start. Readiness is restored in a finally on every
// path — including a failed rollback — so a broken reload leaves the daemon responsive
// (degraded) instead of wedged on 503; the original error still propagates.
export async function applyReloadedConfig(hooks: ReloadApplyHooks): Promise<void> {
  try {
    hooks.applyNext();
    try {
      await hooks.startAutomation();
    } catch (error) {
      hooks.applyPrevious();
      try {
        await hooks.startAutomation();
      } catch (rollbackError) {
        hooks.onRollbackFailed(
          rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
        );
        throw rollbackError;
      }
      throw error;
    }
    hooks.onReloaded();
  } finally {
    hooks.setReady(true);
  }
}

function parseSubscribeSessionStatesRequest(raw: unknown): SubscribeSessionStatesRequest {
  if (!isRecord(raw)) {
    throw new InvalidSessionSubscriptionInputError("request body must be a JSON object");
  }
  const targetSessionId = raw["targetSessionId"];
  if (typeof targetSessionId !== "string" || !targetSessionId.trim()) {
    throw new InvalidSessionSubscriptionInputError("targetSessionId must be a non-empty string");
  }
  const states = raw["states"];
  if (!Array.isArray(states) || states.length === 0) {
    throw new InvalidSessionSubscriptionInputError("states must be a non-empty array");
  }
  if (!states.every(isSessionState)) {
    throw new InvalidSessionSubscriptionInputError(
      `states must be one of: ${SESSION_STATES.join(", ")}`,
    );
  }
  const message = raw["message"];
  if (message !== undefined && typeof message !== "string") {
    throw new InvalidSessionSubscriptionInputError("message must be a string");
  }
  return {
    targetSessionId,
    states,
    ...(message !== undefined ? { message } : {}),
  };
}

// A CLI spawn only ever sends one entry; this bounds direct API/MCP callers,
// which can pass an arbitrary array. Each entry still does a requireSession
// read on the spawn hot path (the writes are batched into one at the end).
const MAX_SPAWN_STATE_SUBSCRIPTIONS = 20;

function parseSpawnStateSubscriptions(raw: unknown): SubscribeSessionStatesRequest[] | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!Array.isArray(raw)) {
    throw new InvalidSessionSubscriptionInputError("subscriptions must be an array");
  }
  if (raw.length > MAX_SPAWN_STATE_SUBSCRIPTIONS) {
    throw new InvalidSessionSubscriptionInputError(
      `subscriptions must not exceed ${MAX_SPAWN_STATE_SUBSCRIPTIONS} entries`,
    );
  }
  const entries = raw.map((entry) => parseSubscribeSessionStatesRequest(entry));
  const targetSessionIds = new Set<string>();
  for (const entry of entries) {
    if (targetSessionIds.has(entry.targetSessionId)) {
      throw new InvalidSessionSubscriptionInputError(
        `subscriptions must not repeat targetSessionId: ${entry.targetSessionId}`,
      );
    }
    targetSessionIds.add(entry.targetSessionId);
  }
  return entries;
}

function parseRequestedAuthAccount(value: unknown): string | null | undefined {
  const account = z.string().trim().min(1).nullable().optional().safeParse(value);
  if (!account.success)
    throw new AuthorizationError("authAccountId must be a nonblank string or null", 400);
  return account.data;
}

function assertHostAuthRequest(
  useHostAuth: unknown,
  origin: UserActionOrigin,
  callerHeader: string | string[] | undefined,
): void {
  if (useHostAuth === undefined) return;
  if (useHostAuth !== true) {
    throw new AuthorizationError("useHostAuth must be true when supplied", 400);
  }
  if (isAgentCaller(origin, callerHeader)) {
    throw new AuthorizationError("Agent session cannot select native authorization", 403);
  }
}

function mergeSpawnStateSubscriptions(body: SpawnSessionRequest): SpawnSessionRequest {
  const accountId = parseRequestedAuthAccount(body.authAccountId);
  const subscriptions = parseSpawnStateSubscriptions(body.subscriptions);
  return {
    ...body,
    ...(accountId !== undefined ? { authAccountId: accountId } : {}),
    ...(subscriptions ? { subscriptions } : {}),
  };
}

export async function startServer(
  configPath?: string,
  logger: ServiceLogger = DEFAULT_LOGGER,
  // Test-only (spur#859 B4): overrides the sidecar sweep's process-table
  // read so a fixture can control it instead of scanning the real host —
  // never set by a real caller (cli.ts's `daemon start` passes only the
  // first two args). Kept off the wire: nothing over HTTP can reach this.
  testOverrides?: { sidecarSnapshot?: () => Promise<ProcSnapshot> },
): Promise<StartedServer> {
  const ghPathState = await initializeGhPath();
  assertConfigMayUseProdSlot(configPath);
  for (const agent of ["claude", "codex", "cursor", "opencode"] as const) {
    agentPaneChildFallbackEnabled(agent);
  }
  const service = new SessionService(configPath, undefined, {
    deferBackgroundLoops: true,
    ...(testOverrides?.sidecarSnapshot ? { sidecarSnapshot: testOverrides.sidecarSnapshot } : {}),
  });
  const runtimeLog =
    (level: "info" | "warn", output: ((message: string) => void) | undefined) =>
    (message: string): void => {
      try {
        appendEventLog(service.config.dataDir, {
          event: "daemon.diagnostic",
          level,
          message: redactAutoPingHandles(message),
        });
      } catch {
        // Retention cannot block existing logger output.
      }
      output?.(message);
    };
  logger = {
    info: runtimeLog("info", logger.info),
    warn: runtimeLog("warn", logger.warn ?? writeStderr),
  };
  if (ghPathState.status === "unavailable") {
    logger.warn?.(`${ghPathState.message}; GitHub automation disabled until gh is available`);
  }
  const autoPing = new AutoPingService(service.config.dataDir, {
    log: (event, sessionId, details) => {
      logSpurEvent(service.config.dataDir, {
        event,
        level: "info",
        ...(sessionId !== undefined ? { sessionId } : {}),
        message: event,
        details,
      });
    },
  });
  let ready = false;
  const stores = new StoreService({
    get dataDir() {
      return service.config.dataDir;
    },
    readSession: (sessionId) => readSession(service.config.dataDir, sessionId),
  });
  const taskDeps = {
    hasProject: (project) => service.hasProject(project),
    getDataDir: () => service.config.dataDir,
  } satisfies ConstructorParameters<typeof TaskService>[0];
  const taskAuthority = new TaskAuthority(taskDeps.getDataDir, (id) =>
    service.taskGrantSession(id),
  );
  const tasks = new TaskService(taskDeps, taskAuthority);
  const jiraBacklog = new JiraBacklogService(
    { ...taskDeps, getConfig: () => service.config },
    taskAuthority,
  );
  const linearBacklog = new LinearBacklogService({
    ...taskDeps,
    getLinearBacklog: (project) => service.config.projects[project]?.linearBacklog,
    transport: (url, init) => fetch(url, init),
  });
  const taskAgents = new TaskAgentService({
    ...taskDeps,
    spawn: (spawnRequest) => service.spawnFromRequest(spawnRequest, "background"),
    findSpawn: (project, key) => service.getTriggerBirth(project, `api:${key}`),
    getSession: (sessionId) => service.get(sessionId),
  });
  const dispatcher = new TaskDispatcher(taskDeps, taskAuthority, {
    refresh: () => service.refreshTaskDispatchAvailability(),
    availability: (project, task, agent) => service.taskDispatchAvailability(project, task, agent),
    activeTask: (project, taskId) => service.taskDispatchActive(project, taskId),
    activeAgentRoots: (project, agent, roots) =>
      new Set(activeTaskAgentRoots(taskDeps.getDataDir(), project, agent, new Set(roots)).keys()),
    lifecycle: (attempt) => service.taskDispatchLifecycle(attempt),
    withAgent: (project, agent, fn) => taskAgents.withAgent(project, agent, fn),
    prompt: taskAgentPrompt,
    launch: (attempt, agent, prompt) => service.launchTaskDispatch(attempt, agent, prompt),
    error: (error) =>
      logSpurEvent(taskDeps.getDataDir(), {
        event: "task.queue.tick_failed",
        level: "warn",
        message: error instanceof Error ? error.message : String(error),
      }),
  });
  const sseHub = new SseHub();
  const pageSources = new PageSourceSync(() => service.config.dataDir);
  const pageEvents = new PageEvents({
    dataDir: () => service.config.dataDir,
    stores,
    hub: sseHub,
    beforeRead: (storeId) => storeActions.expire(storeId),
  });
  const storeAgent = new StoreAgent({
    stores,
    sessions: service,
    dataDir: () => service.config.dataDir,
    readSession: (sessionId) => readSession(service.config.dataDir, sessionId),
    projectPrefixes: () => service.listProjects().map((project) => project.prefix),
    onStatus: (pageId, status) => pageEvents.broadcast(pageId, "agent", status),
  });
  const storeActions = new StoreActions({
    stores,
    deliver: (storeId, message, userGesture) =>
      storeAgent.ensureAndDeliver(storeId, message, userGesture),
  });
  // A pending action older than 15 minutes is never read back as pending.
  const expireBeforeActionsRead = async (storeId: string, collection: string): Promise<void> => {
    if (collection === ACTIONS_COLLECTION) await storeActions.expire(storeId);
  };
  // No session-state push hook exists: sample page agent status while a page tab is open.
  const agentStatusSampler = setInterval(() => {
    void storeAgent.sample(pageEvents.openPageIds());
  }, AGENT_STATUS_SAMPLE_MS);
  agentStatusSampler.unref();
  const switchStatePath = deploySwitchStatePath(service.config.dataDir);
  const switchLedgerPath = updateLedgerPath(service.config.dataDir);
  // Re-applied on every config (re)load, not just boot, so disk-limit changes take
  // effect without a full daemon restart.
  const applyLogConfigs = (cfg: typeof service.config): void => {
    setEventLogConfig(cfg.eventLog ?? DEFAULT_EVENT_LOG_CONFIG);
    setUserActionLogConfig(cfg.userActionLog ?? DEFAULT_USER_ACTION_LOG_CONFIG);
    setGhEventSink(cfg.dataDir);
  };
  applyLogConfigs(service.config);
  await service.recoverManagedAuthorization();
  await service.initializeTaskDispatch(taskAuthority);
  service.startBackgroundLoops();
  service.startTaskBindingSweep();
  const sendAdmissions: TriggerSendAdmissions = new Map();
  const rebootRestoreProjects = new Map<string, string>();
  let triggers: TriggerGroupController | null = null;
  let sources: Awaited<ReturnType<typeof startConfiguredSources>> | null = null;
  let activeAutomation: symbol | null = null;
  let shuttingDown = false;
  const isShuttingDown = (): boolean => shuttingDown;
  service.setTelegramBotIdentityReader(
    (projectId, sourceId) => sources?.telegramBotIdentity(projectId, sourceId) ?? null,
  );
  // Closure over the reassignable `sources` above, so this stays correct
  // across reloadAutomation recreating sources — registered once, not
  // re-registered per (re)start.
  service.setPollDisabledOverrideClearer(
    (projectId, sourceId, sessionId) =>
      sources?.clearPollDisabledOverride(projectId, sourceId, sessionId) ?? null,
  );
  let backlogs: { stop(): void } | null = null;
  let runtimeLogs: RuntimeLogCollector | null = null;
  const logEvent = (event: string, entry: Omit<SpurLogEntry, "timestamp" | "event">): void => {
    logSpurEvent(service.config.dataDir, { event, ...entry });
  };
  // GET /usage logs a managed-account read failure once per run of failures.
  let managedUsageFailing = false;
  // Single owner of a failed request: the status sets the response code and the
  // log level from one argument, so the two can never drift.
  const failRequest = (
    response: ServerResponse,
    status: number,
    message: string,
    options: FailRequestOptions = {},
  ): void => {
    logEvent("http.request.failed", {
      level: options.level ?? (status >= 500 ? "error" : "warn"),
      ...(options.method ? { method: options.method } : {}),
      ...(options.path ? { path: options.path } : {}),
      message,
    });
    if ("payload" in options) {
      sendJson(response, status, options.payload);
      return;
    }
    sendError(response, status, message);
  };
  const startAutomation = async (): Promise<void> => {
    if (isShuttingDown()) return;
    const generation = Symbol("automation");
    const config = service.config;
    const bus = new EventBus();
    // Sources can advance durable cursors during startup. Stage their work
    // immediately and let trigger execution wait for the permission commit.
    let activate!: (active: boolean) => void;
    const activation = new Promise<boolean>((resolve) => {
      activate = resolve;
    });
    const nextTriggers = startConfiguredTriggers({
      config,
      bus,
      sessionService: service,
      autoPing,
      sendAdmissions,
      activation,
      memoryHoldEngaged: () => service.memoryHoldEngaged(),
      isTriggerSendAllowed: (sessionId, triggerId) =>
        service.isTriggerSendAllowed(sessionId, triggerId),
      isRebootRestorePending: (sessionId) => {
        const project = rebootRestoreProjects.get(sessionId);
        return (
          project !== undefined && service.config.projects[project]?.restoreAfterReboot === true
        );
      },
      noticeBlockedTrigger: (sessionId, triggerId) =>
        service.noticeBlockedTrigger(sessionId, triggerId),
      noticePrOwnerBlockedTrigger: (sessionId, triggerId, batch) =>
        service.noticePrOwnerBlockedTrigger(sessionId, triggerId, batch),
      logger: {
        warn: logger.warn ?? writeStderr,
        ...(logger.info ? { info: logger.info } : {}),
      },
    });
    let nextSources: typeof sources = null;
    let nextBacklogs: typeof backlogs = null;
    let nextRuntimeLogs: typeof runtimeLogs = null;
    try {
      nextSources = await startConfiguredSources({
        config,
        bus,
        activation,
        intakeJiraIssues: (input) =>
          jiraBacklog.intake({
            ...input,
            dataDir: config.dataDir,
            isInstalled: () => activeAutomation === generation,
          }),
        logger: {
          ...(logger.info ? { info: logger.info } : {}),
          ...(logger.warn ? { warn: logger.warn } : {}),
        },
        listSessions: async () =>
          (await service.list({ view: "dashboard" })).map(projectSourceSession),
        getSession: (sessionId) => sourceSessionById(service, sessionId),
        prepareSessionMessage: async (sessionId, request) =>
          service.prepareSourceMessage(sessionId, request),
        answerRequest: (sessionId, answer) => service.answerRequest(sessionId, answer),
        workbench: createSourceWorkbench(service),
        telegramConversations: {
          ensureTopic: (sessionId, origin) => service.ensureTelegramTopic(sessionId, origin),
          unwatch: (sessionId, origin) => service.unwatchTelegramTopic(sessionId, origin),
        },
        spawnSession: async (request) => {
          const { telegramOrigin, ...spawnRequest } = request;
          const session = await service.spawn(
            spawnRequest,
            telegramOrigin ? { telegramOrigin } : undefined,
          );
          return projectSourceSession(session);
        },
        listProjects: async () => spawnableProjects(service.listProjects()),
      });
      if (isShuttingDown()) throw new Error("Spur is shutting down");
      nextBacklogs = startConfiguredBacklogs({
        config,
        logger: {
          ...(logger.info ? { info: logger.info } : {}),
          ...(logger.warn ? { warn: logger.warn } : {}),
        },
      });
      nextRuntimeLogs = startRuntimeLogCollector(config);
      service.commitTriggerPermissions();
      triggers = nextTriggers;
      sources = nextSources;
      backlogs = nextBacklogs;
      runtimeLogs = nextRuntimeLogs;
      activeAutomation = generation;
      activate(true);
    } catch (error) {
      activate(false);
      await Promise.allSettled([
        Promise.resolve().then(() => nextTriggers.stop({ drainAdmissions: true })),
        Promise.resolve().then(() => nextSources?.stop()),
        Promise.resolve().then(() => nextBacklogs?.stop()),
        Promise.resolve().then(() => nextRuntimeLogs?.stop()),
      ]);
      throw error;
    }
    nextSources.activateJiraIntake();
  };
  const reloadAutomation = async (
    preview: ReturnType<SessionService["previewConfigConnect"]>,
    requestConfigPath: string,
    action: "connect" | "disconnect" | "reload" | "fast-forward",
  ): Promise<void> => {
    // SessionService emits registry warnings while building the preview, so
    // diagnostics still land when no reload is needed.
    if (!preview.changed) {
      return;
    }

    ready = false;
    activeAutomation = null;
    const previousConfig = service.config;
    const previousRegistryPaths = service.getRegistryPaths();
    const previousProjectOwners = service.getProjectOwners();

    // One teardown deadline for both stops, so the reload answers a caller (fetch header
    // timeout 300s) within RELOAD_STOP_TIMEOUT_MS plus startup, never twice that.
    // Monotonic: a backward wall-clock step must not extend the second wait.
    const deadline = performance.now() + RELOAD_STOP_TIMEOUT_MS;
    const remainingBudgetMs = (): number => Math.max(0, deadline - performance.now());

    if (sources) {
      // Event-source stop() aborts every source before awaiting any, so an abandoned
      // controller takes no new events; only an in-flight poll or run outlives the bound.
      await stopBounded(sources, remainingBudgetMs(), "sources.stop", (message) =>
        logEvent("daemon.reload.sources_stop_timeout", { level: "warn", message }),
      );
      sources = null;
    }
    backlogs?.stop();
    backlogs = null;
    runtimeLogs?.stop();
    runtimeLogs = null;
    if (triggers) {
      // A blocked in-flight delivery must never deadlock the reload and leave the daemon
      // permanently stuck on 503. On timeout the old controller is abandoned but its
      // in-flight promise keeps draining in the background (see stopBounded), so a
      // delivery is not dropped — it runs to completion concurrently with the new
      // controller. stop() unsubscribes synchronously first, so the abandoned controller
      // takes no new events; only its already-started deliveries race the new one. It
      // gets only the budget sources left; stop() still runs its synchronous part first.
      await stopBounded(triggers, remainingBudgetMs(), "triggers.stop", (message) =>
        logEvent("daemon.reload.stop_timeout", { level: "warn", message }),
      );
      triggers = null;
    }

    await applyReloadedConfig({
      applyNext: () => {
        service.applyConfig(preview.config, preview.registryPaths, {
          unconfiguredToRemove: preview.unconfiguredToRemove,
          projectOwners: preview.projectOwners,
        });
        applyLogConfigs(service.config);
      },
      startAutomation,
      applyPrevious: () => {
        service.applyConfig(previousConfig, previousRegistryPaths, {
          projectOwners: previousProjectOwners,
        });
        applyLogConfigs(service.config);
      },
      onReloaded: () =>
        logEvent("daemon.registry.reloaded", {
          level: "info",
          message:
            action === "connect"
              ? `Connected daemon project registry from ${requestConfigPath}`
              : action === "reload"
                ? `Reloaded daemon project registry after cron edit of ${requestConfigPath}`
                : action === "fast-forward"
                  ? `Reloaded daemon project registry after defaultBranch fast-forward changed ${requestConfigPath}`
                  : `Disconnected daemon project registry from ${requestConfigPath}`,
          details: {
            configPaths: preview.registryPaths,
            projectCount: Object.keys(preview.config.projects).length,
          },
        }),
      onRollbackFailed: (message) =>
        logEvent("daemon.reload.failed", {
          level: "error",
          message: `Reload rollback failed to restart automation; daemon is responsive but running no automation: ${message}`,
        }),
      setReady: (value) => {
        ready = value;
      },
    });
  };
  // Serialize reloads: preview + reload must be atomic. Handlers are dispatched
  // concurrently, so two overlapping reloads would both snapshot the same previous
  // config and race startAutomation()'s assignment of triggers/sources/runtimeLogs,
  // orphaning a controller (leaked flush/auto-complete timers + bus subscriptions). The
  // bounded stops can hold a reload for up to RELOAD_STOP_TIMEOUT_MS in total, widening that
  // window, so the gate runs each reload (preview included) strictly after the previous.
  let reloadGate: Promise<unknown> = Promise.resolve();
  const withReloadGate = <T>(run: () => Promise<T>): Promise<T> => {
    const next = reloadGate.then(run, run);
    reloadGate = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
  // Reloads after a config file changed on disk; a failed reload restores the previous config.
  const reloadChangedConfig = async (
    configPath: string,
    action: "reload" | "fast-forward",
  ): Promise<boolean> => {
    try {
      const preview = service.previewConfigReload(configPath);
      // An unattended reload must not shrink or reshuffle the registry: a preview that drops an
      // active project or registration, or moves an active project to another config, keeps the
      // active config and counts as a failed reload. A cron edit and connect stay as they were.
      if (action === "fast-forward") {
        const owners = service.getProjectOwners();
        const active = Object.keys(service.config.projects);
        const kept = (id: string): boolean => Object.hasOwn(preview.config.projects, id);
        const dropped = [
          ...active.filter((id) => !kept(id)),
          ...service.getRegistryPaths().filter((path) => !preview.registryPaths.includes(path)),
        ];
        const reassigned = active.filter(
          (id) => kept(id) && preview.projectOwners[id] !== owners[id],
        );
        if (dropped.length > 0 || reassigned.length > 0) {
          // connect refuses a directory, so a config file that is gone or replaced needs
          // a restore or an intentional disconnect instead.
          if (!isExistingFile(configPath)) {
            throw new Error(
              `${configPath} is not a config file; restore it, or run \`spur disconnect ${configPath}\` to remove it intentionally`,
            );
          }
          const invalid = preview.invalidConfigs.find((entry) => entry.configPath === configPath);
          const reason =
            invalid?.message ??
            [
              ...(dropped.length > 0 ? [`would drop ${dropped.join(", ")}`] : []),
              ...(reassigned.length > 0 ? [`would reassign ${reassigned.join(", ")}`] : []),
            ].join(" and ");
          throw new Error(`${reason}; run \`spur connect ${configPath}\` to apply`);
        }
      }
      await reloadAutomation(preview, configPath, action);
      return true;
    } catch (error) {
      // sources === null: rollback failed, onRollbackFailed already logged.
      if (sources !== null) {
        logEvent("daemon.reload.failed", {
          level: "error",
          message: `${action === "reload" ? "Cron edit" : "Fast-forward"} reload failed; previous config restored: ${
            error instanceof Error ? error.message : String(error)
          }`,
        });
      }
      return false;
    }
  };
  const handleRequest = async (
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> => {
    const startedAt = performance.now();
    const origin = parseOrigin(request.headers["x-spur-origin"]);
    let method: string | undefined;
    let path: string | undefined;
    let errorMessage: string | undefined;
    try {
      if (!request.method) {
        failRequest(response, 400, "Request method is required");
        return;
      }
      if (!request.url) {
        failRequest(response, 400, "Request URL is required", { method: request.method });
        return;
      }

      method = request.method;
      const url = new URL(request.url, `http://${service.config.server.host}`);
      path = url.pathname;

      if (!ready) {
        logEvent("http.request.rejected", {
          level: "warn",
          method,
          path,
          message: "Daemon is starting",
        });
        sendError(response, 503, "Daemon is starting");
        return;
      }

      if (method === "GET" && path === "/info") {
        sendJson(response, 200, service.info());
        return;
      }

      if (method === "GET" && path === "/headroom") {
        sendJson(response, 200, await service.getHeadroom());
        return;
      }

      if (method === "GET" && path === "/usage") {
        const nowMs = Date.now();
        const todayStart = new Date(nowMs);
        todayStart.setHours(0, 0, 0, 0);
        let managedAccounts: Awaited<
          ReturnType<typeof service.listAuthorizationAccounts>
        >["accounts"] = [];
        try {
          managedAccounts = (await service.listAuthorizationAccounts(undefined, { quota: true }))
            .accounts;
          managedUsageFailing = false;
        } catch (error) {
          if (!managedUsageFailing) {
            logEvent("usage.managed_accounts.unavailable", {
              level: "warn",
              message: "Managed accounts unavailable; usage shows host logins",
              details: { error: error instanceof Error ? error.message : String(error) },
            });
          }
          managedUsageFailing = true;
        }
        sendJson(
          response,
          200,
          await buildUsageReport({
            fetch: globalThis.fetch,
            homeDir: homedir(),
            dataDir: service.config.dataDir,
            nowMs,
            todayStartMs: todayStart.getTime(),
            managedAccounts,
          }),
        );
        return;
      }

      if (method === "GET" && path === "/deploy/versions") {
        const releases = await getReleases();
        const autoUpdateFlag = readAutoUpdateFlag(service.config.configPath);
        if (autoUpdateFlag.error) {
          logEvent("daemon.auto_update.config_invalid", {
            level: "warn",
            message: autoUpdateFlag.error,
          });
        }
        // The operator's update notice rides the same payload as the flag, so
        // an unchecked box and the notice can never disagree. Read, never
        // reconciled: a polled GET writes nothing to disk, and reconciliation
        // adds no `failureKind` anyway.
        const current = getVersion();
        const updateFailure = readUpdateNotice(switchStatePath, current);
        sendJson(response, 200, {
          current,
          available: releases.entries,
          autoUpdate: autoUpdateFlag.autoUpdate,
          ...(releases.stale ? { stale: true } : {}),
          ...(releases.error ? { registryError: releases.error } : {}),
          ...(updateFailure ? { updateFailure } : {}),
        });
        return;
      }

      if (method === "GET" && path === "/deploy/switch/status") {
        sendJson(response, 200, reconcileDeploySwitchState(switchStatePath) ?? { phase: "idle" });
        return;
      }

      if (method === "POST" && path === "/deploy/switch") {
        const body = await readJsonBody<{ version?: unknown }>(request);
        const requestedVersion = typeof body.version === "string" ? body.version : "";
        const result = await startDeploySwitch({
          version: requestedVersion,
          initiator: "manual",
          statePath: switchStatePath,
          ledgerPath: switchLedgerPath,
        });
        // The update-path timeline in events.jsonl has to read end to end for
        // every initiator. `user-actions.jsonl` records the press separately
        // as the operator-action audit trail; this is the update timeline.
        if (result.status === "accepted" || result.status === "already_current") {
          logEvent("daemon.deploy_switch.started", {
            level: "info",
            details: { version: result.version, status: result.status, initiator: "manual" },
          });
        } else {
          logEvent("daemon.deploy_switch.rejected", {
            level: "warn",
            details: { version: requestedVersion, status: result.status },
          });
        }
        switch (result.status) {
          case "invalid_version":
            sendError(response, 400, "invalid version");
            return;
          case "in_progress":
            sendJson(response, 409, {
              error: `deploy switch already in progress for ${result.version}`,
              inProgress: true,
              version: result.version,
            });
            return;
          case "source_checkout":
            sendError(response, 409, "running from source checkout");
            return;
          case "registry_unreachable":
            sendError(response, 503, "npm registry unreachable");
            return;
          case "not_in_registry":
            sendError(response, 400, "version not in registry");
            return;
          case "spawn_failed":
            sendError(response, 500, result.message);
            return;
          case "accepted":
          case "already_current": {
            // Any Switch is the operator answering the rollback, so the notice
            // goes. An accepted switch already superseded the record with a
            // `running` one; `already_current` writes no record at all
            // (deploy-switch.ts's early return), so it has to clear here.
            if (result.status === "already_current") {
              clearFailedDeploySwitchRecord(switchStatePath);
            }
            // Disarm on every accepted switch, spawned or already-current:
            // the issue requires auto-update not to re-arm once a pinned
            // version becomes current again. This never lives in
            // `startDeploySwitch` — the auto path must not be able to
            // disarm itself.
            const disarmResult = writeAutoUpdateFlag(service.config.configPath, false);
            if (!disarmResult.ok) {
              logEvent("daemon.auto_update.disarm_failed", {
                level: "warn",
                details: { reason: disarmResult.reason, message: disarmResult.message },
              });
            }
            const autoUpdateAfterDisarm = disarmResult.ok
              ? disarmResult.autoUpdate
              : readAutoUpdateFlag(service.config.configPath).autoUpdate;
            sendJson(response, 202, {
              accepted: true,
              version: result.version,
              autoUpdate: autoUpdateAfterDisarm,
            });
            return;
          }
        }
      }

      if (method === "POST" && path === "/deploy/auto-update") {
        const body = await readJsonBody<{ enabled?: unknown }>(request);
        if (typeof body.enabled !== "boolean") {
          sendError(response, 400, "enabled must be a boolean");
          return;
        }
        const writeResult = writeAutoUpdateFlag(service.config.configPath, body.enabled);
        if (writeResult.ok) {
          // Re-arming is the other operator answer to a rollback: one action
          // both clears the notice and turns automatic updates back on. The
          // version itself stays blocked by the ledger.
          if (writeResult.autoUpdate) {
            clearFailedDeploySwitchRecord(switchStatePath);
          }
          sendJson(response, 200, { autoUpdate: writeResult.autoUpdate });
          return;
        }
        switch (writeResult.reason) {
          case "conflict":
            sendError(response, 409, "config changed on disk");
            return;
          case "config_invalid":
            sendError(response, 409, writeResult.message);
            return;
          case "not_mapping":
            sendError(response, 409, "config is not a YAML mapping");
            return;
          case "missing":
            sendError(response, 409, "config not found");
            return;
          case "invalid_output":
          case "io":
            sendError(response, 500, writeResult.message);
            return;
        }
      }

      if (method === "GET" && path === "/auth-accounts") {
        const provider = authProviderSchema
          .optional()
          .safeParse(url.searchParams.get("agent") ?? undefined);
        if (!provider.success) throw new AuthorizationError("agent must be claude or codex", 400);
        const includeHost = url.searchParams.get("includeHost") === "true";
        const project = url.searchParams.get("project")?.trim();
        sendJson(
          response,
          200,
          await service.listAuthorizationAccounts(provider.data, {
            quota: true,
            ...(includeHost ? { includeHost } : {}),
            ...(project ? { project } : {}),
          }),
        );
        return;
      }

      if (method === "POST" && path === "/auth-accounts") {
        const body = z
          .object({ provider: authProviderSchema })
          .strict()
          .safeParse(await readJsonBody(request));
        if (!body.success) throw new AuthorizationError("provider must be claude or codex", 400);
        sendJson(response, 201, {
          account: await service.addAuthorizationAccount(body.data.provider),
        });
        return;
      }

      const authPoolProvider = path.match(/^\/auth-pools\/([^/]+)$/)?.[1];
      if (method === "PATCH" && authPoolProvider) {
        const provider = authProviderSchema.safeParse(authPoolProvider);
        if (!provider.success)
          throw new AuthorizationError("provider must be claude or codex", 400);
        const body = z
          .object({
            defaultAccountId: z.string().min(1).nullable().optional(),
            autoRotate: z.boolean().optional(),
          })
          .strict()
          .safeParse(await readJsonBody(request));
        if (!body.success) throw new AuthorizationError("Invalid authorization pool update", 400);
        sendJson(response, 200, {
          pool: await service.updateAuthorizationPool(provider.data, {
            ...(body.data.defaultAccountId !== undefined
              ? { defaultAccountId: body.data.defaultAccountId }
              : {}),
            ...(body.data.autoRotate !== undefined ? { autoRotate: body.data.autoRotate } : {}),
          }),
        });
        return;
      }

      if (method === "POST" && path === "/auth-leases") {
        const body = z
          .object({ provider: z.literal("codex"), leaseId: z.string(), ownerDir: z.string() })
          .strict()
          .safeParse(await readJsonBody(request));
        if (!body.success) {
          throw new AuthorizationError("Supply provider codex, leaseId and ownerDir", 400);
        }
        sendJson(
          response,
          201,
          await service.leaseAuthorization(
            body.data.provider,
            body.data.leaseId,
            body.data.ownerDir,
          ),
        );
        return;
      }

      const authLeaseId = path.match(/^\/auth-leases\/([^/]+)$/)?.[1];
      if (method === "DELETE" && authLeaseId) {
        await service.releaseAuthorization(authLeaseId);
        sendJson(response, 200, { released: authLeaseId });
        return;
      }

      const managedAccountId = path.match(/^\/auth-accounts\/([^/]+)$/)?.[1];
      if (method === "DELETE" && managedAccountId) {
        await service.removeAuthorizationAccount(managedAccountId);
        sendJson(response, 200, { removed: managedAccountId });
        return;
      }

      const managedLoginId = path.match(/^\/auth-accounts\/([^/]+)\/login$/)?.[1];
      if (method === "POST" && managedLoginId) {
        const body = z
          .object({ method: authLoginMethodSchema.optional() })
          .strict()
          .safeParse(await readJsonBody(request));
        if (!body.success) {
          throw new AuthorizationError("method must be oauth, device or browser", 400);
        }
        sendJson(
          response,
          200,
          await service.startAuthorizationLogin(managedLoginId, body.data.method),
        );
        return;
      }
      const clearLimitAccountId = path.match(/^\/auth-accounts\/([^/]+)\/clear-limit$/)?.[1];
      if (method === "POST" && clearLimitAccountId) {
        if (isAgentCaller(origin, request.headers["x-spur-caller-session"])) {
          failRequest(response, 403, AGENT_QUOTA_OVERRIDE_ERROR, { method, path });
          return;
        }
        const body = z
          .object({})
          .strict()
          .safeParse(await readJsonBody(request));
        if (!body.success) throw new AuthorizationError("Clear-limit body must be {}", 400);
        sendJson(
          response,
          200,
          await service.clearAuthorizationAccountLimit(decodeURIComponent(clearLimitAccountId)),
        );
        return;
      }
      const managedApiKeyId = path.match(/^\/auth-accounts\/([^/]+)\/api-key$/)?.[1];
      if (method === "POST" && managedApiKeyId) {
        const body = z
          .object({ apiKey: z.string() })
          .strict()
          .safeParse(await readJsonBody(request));
        if (!body.success) throw new AuthorizationError("Supply an apiKey string", 400);
        sendJson(
          response,
          200,
          await service.setAuthorizationApiKey(managedApiKeyId, body.data.apiKey),
        );
        return;
      }
      if (method === "GET" && path === "/auth-alerts") {
        sendJson(response, 200, await service.listAuthAlerts());
        return;
      }
      if (method === "POST" && path === "/auth-terminal-logins") {
        const body = z
          .union([
            z.object({ accountId: z.string().min(1) }).strict(),
            z.object({ host: authProviderSchema }).strict(),
          ])
          .safeParse(await readJsonBody(request));
        if (!body.success) {
          throw new AuthorizationError("Supply accountId or host (claude or codex)", 400);
        }
        sendJson(response, 200, await service.startTerminalLogin(body.data));
        return;
      }
      const terminalLoginId = path.match(/^\/auth-terminal-logins\/([^/]+)$/)?.[1];
      if (method === "GET" && terminalLoginId) {
        sendJson(response, 200, service.getTerminalLogin(terminalLoginId));
        return;
      }
      if (method === "DELETE" && terminalLoginId) {
        await service.stopTerminalLogin(terminalLoginId);
        sendJson(response, 200, { stopped: terminalLoginId });
        return;
      }
      const managedLoginInputId = path.match(/^\/auth-accounts\/([^/]+)\/login-input$/)?.[1];
      if (method === "POST" && managedLoginInputId) {
        const body = z
          .union([
            z.object({ input: z.string().trim().min(1) }).strict(),
            z.object({ cancel: z.literal(true) }).strict(),
          ])
          .safeParse(await readJsonBody(request));
        if (!body.success) throw new AuthorizationError("Supply input or cancel:true", 400);
        sendJson(
          response,
          200,
          await service.authorizationLoginInput(
            managedLoginInputId,
            "input" in body.data ? body.data.input : null,
          ),
        );
        return;
      }
      const managedLoginStatusId = path.match(/^\/auth-accounts\/([^/]+)\/login-status$/)?.[1];
      if (method === "GET" && managedLoginStatusId) {
        sendJson(response, 200, await service.authorizationLoginStatus(managedLoginStatusId));
        return;
      }

      if (method === "GET" && path === "/claude-accounts") {
        sendJson(response, 200, { accounts: await service.listClaudeAccounts() });
        return;
      }

      if (method === "POST" && path === "/claude-accounts/add") {
        // A label in the body is ignored: accounts are named from provider identity.
        await readJsonBody(request);
        const account = await service.addClaudeAccount();
        const { loginTmuxSession } = await service.startAccountLogin(account.id);
        // Return the summary shape (no absolute configDir) to match GET /claude-accounts.
        sendJson(response, 201, {
          account: {
            id: account.id,
            label: account.label,
            authenticated: false,
          },
          loginTmuxSession,
        });
        return;
      }

      if (method === "POST" && path === "/claude-accounts/remove") {
        const body = await readJsonBody<{ id?: unknown }>(request);
        const id = typeof body.id === "string" ? body.id.trim() : "";
        if (!id) {
          sendJson(response, 400, { error: "id must be a non-empty string" });
          return;
        }
        try {
          await service.removeClaudeAccount(id);
        } catch (error) {
          // In-use guard rejection is a client-correctable conflict, not a 500.
          const message = error instanceof Error ? error.message : String(error);
          sendError(response, 409, message);
          return;
        }
        sendJson(response, 200, { removed: id });
        return;
      }

      const finishLoginAccountId = path.match(/^\/claude-accounts\/([^/]+)\/finish-login$/)?.[1];
      if (method === "POST" && finishLoginAccountId) {
        sendJson(response, 200, await service.finishAccountLogin(finishLoginAccountId));
        return;
      }

      const loginStatusAccountId = path.match(/^\/claude-accounts\/([^/]+)\/login-status$/)?.[1];
      if (method === "GET" && loginStatusAccountId) {
        sendJson(response, 200, await service.getAccountLoginStatus(loginStatusAccountId));
        return;
      }

      // Poll-only lifecycle feed. Query: exclusive opaque `since`, repeated S5
      // `link=label[=URL]` predicates (AND), integer `limit` 1..1000 (default 200),
      // optional comma-separated `kinds=status,state`. Omitted kinds includes
      // every status edge and state edges involving needs_input, rate_limited,
      // stale, stopped, error or killed; working/waiting chatter is excluded.
      // Thus defaults cover completion, kill, errors, park/stale, rate-limit
      // entry/reset/exit and resume. Entries retain event-time links after GC.
      // Response: {entries,nextCursor,hasMore}, in commit order. Omitted since
      // starts oldest retained; an empty poll still returns a usable cursor.
      // Cursors survive restart; invalid/foreign/future -> 400, expired -> 410
      // with floorCursor/latestCursor (resync through a full sessions list).
      // Retention: hot + five uncompressed 16 MiB segments, entry overshoot;
      // no minimum time window. Answers from the journal; a journal append
      // failure fails the request.
      if (method === "GET" && path === "/sessions/transitions") {
        let query: ReturnType<typeof parseSessionTransitionsQuery>;
        try {
          query = parseSessionTransitionsQuery(url.searchParams);
        } catch (error) {
          sendJson(response, 400, {
            error: error instanceof Error ? error.message : String(error),
          });
          return;
        }
        try {
          sendJson(response, 200, await service.listSessionTransitions(query));
        } catch (error) {
          if (!(error instanceof SessionTransitionsCursorError)) throw error;
          sendJson(response, error.status, {
            error: error.message,
            ...(error.floorCursor !== undefined ? { floorCursor: error.floorCursor } : {}),
            ...(error.latestCursor !== undefined ? { latestCursor: error.latestCursor } : {}),
          });
        }
        return;
      }

      if (method === "GET" && path === "/sessions") {
        const includeCompleted =
          (url.searchParams.get("includeCompleted")?.trim().toLowerCase() ?? "") === "1" ||
          (url.searchParams.get("includeCompleted")?.trim().toLowerCase() ?? "") === "true";
        const requestedView = url.searchParams.get("view")?.trim().toLowerCase();
        const view = requestedView === "dashboard" ? "dashboard" : "full";
        let links: { label: string; url?: string }[];
        let summary: ReturnType<typeof parseSessionSummaryQuery> | undefined;
        try {
          links = parseSessionLinkFilters(url.searchParams.getAll("link"));
          if (requestedView === "summary") summary = parseSessionSummaryQuery(url.searchParams);
        } catch (error) {
          sendJson(response, 400, {
            error: error instanceof Error ? error.message : String(error),
          });
          return;
        }
        const abort = new AbortController();
        response.once("close", () => {
          if (!response.writableEnded) abort.abort();
        });
        let sessions: Awaited<ReturnType<typeof service.list | typeof service.listSummary>>;
        try {
          sessions = summary
            ? await service.listSummary(summary, links, abort.signal)
            : await service.list({
                includeCompleted,
                view,
                links,
                signal: abort.signal,
                refuseSupersededRecovery: true,
              });
        } catch (error) {
          if (abort.signal.aborted) return;
          throw error;
        }
        if (abort.signal.aborted) return;
        response.setHeader("x-spur-lifecycle-instance-id", service.info().lifecycleInstanceId);
        sendJson(response, 200, sessions);
        return;
      }

      if (method === "GET" && path === "/projects") {
        sendJson(response, 200, service.listProjects());
        return;
      }

      if ((method === "GET" || method === "PATCH") && path === "/projects/cron/edit") {
        try {
          const identity = cronJobIdentity(url.searchParams);
          const editorContext = () => ({
            running: service.config,
            bootstrapConfigPath: service.bootstrapConfigPath,
            registryPaths: service.getRegistryPaths(),
          });
          if (method === "GET") {
            sendJson(response, 200, readCronJobDraft(editorContext(), identity));
            return;
          }
          let body: unknown;
          try {
            body = await readJsonBody<unknown>(request);
          } catch {
            throw new CronJobEditError(400, "invalid_body", "Invalid editor JSON body.");
          }
          // Save and reload share the gate so a queued connect/disconnect cannot
          // interleave between the YAML write and the reload.
          const result = await withReloadGate(async () => {
            const saved = saveCronJobDraft(editorContext(), identity, body);
            const applied = await reloadChangedConfig(saved.ownerPath, "reload");
            return { ...saved, activation: applied ? ("applied" as const) : ("failed" as const) };
          });
          sendJson(response, 200, result);
        } catch (error) {
          if (!(error instanceof CronJobEditError)) throw error;
          sendJson(response, error.status, {
            error: error.message,
            code: error.code,
            ...(error.field !== undefined ? { field: error.field } : {}),
          });
        }
        return;
      }

      if (method === "GET" && path === "/projects/cron") {
        const projectId = url.searchParams.get("project")?.trim() || undefined;
        try {
          sendJson(
            response,
            200,
            await readCronJobs({
              config: service.config,
              bootstrapConfigPath: service.bootstrapConfigPath,
              registryPaths: service.getRegistryPaths(),
              knownProjectIds: new Set(service.listProjects().map((entry) => entry.id)),
              ...(projectId !== undefined ? { projectId } : {}),
            }),
          );
        } catch (error) {
          if (!(error instanceof UnknownCronProjectError)) throw error;
          sendError(response, 404, error.message);
        }
        return;
      }

      if (method === "GET" && path === "/backlog/available") {
        const project = url.searchParams.get("project");
        sendJson(
          response,
          200,
          project ? service.listUnworkedBacklog(project) : service.listAvailableBacklog(),
        );
        return;
      }

      if (method === "GET" && path === "/backlog/linear") {
        sendJson(response, 200, await linearBacklog.list(url.searchParams));
        return;
      }
      if (method === "POST" && path === "/backlog/linear/bindings") {
        const bound = await linearBacklog.bind(await readJsonBody<unknown>(request));
        sendJson(response, bound.status, bound.body);
        return;
      }

      if (method === "POST" && path === "/backlog/jira/bindings") {
        const bound = await jiraBacklog.bind(
          await readJsonBody<unknown>(request),
          request.headers.authorization,
        );
        sendJson(response, bound.status, bound.body);
        return;
      }

      if (method === "GET" && path === "/models") {
        const rawAgent = url.searchParams.get("agent")?.trim() ?? "";
        let agent;
        try {
          agent = parseAgentName(rawAgent);
        } catch {
          sendError(response, 400, `Unsupported agent: ${rawAgent}`);
          return;
        }
        sendJson(response, 200, {
          agent,
          ...(await listAgentModelCatalog(agent, {
            codexHomePath: service.config.models.codexHome,
            dataDir: service.config.dataDir,
          })),
        });
        return;
      }

      if (method === "POST" && path === "/projects") {
        const body = await readJsonBody<CreateProjectRequest>(request);
        for (const field of ["displayName", "prefix"] as const) {
          const value = body[field];
          if (typeof value !== "string" || !value.trim()) {
            sendError(response, 400, `${field} must be a non-empty string`);
            return;
          }
        }
        const rawPath = body.path;
        if (rawPath !== undefined && (typeof rawPath !== "string" || !rawPath.trim())) {
          sendError(response, 400, "path must be a non-empty string when provided");
          return;
        }
        try {
          const result = service.createUnconfiguredProject(body);
          sendJson(response, 201, result);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          sendError(response, 400, message);
        }
        return;
      }

      const deleteProjectId = path.match(/^\/projects\/([^/]+)$/)?.[1];
      if (method === "PATCH" && deleteProjectId) {
        const projectId = decodeURIComponent(deleteProjectId);
        const body = await readJsonBody<unknown>(request);
        if (!isRecord(body)) {
          sendError(response, 400, "Request body must be a JSON object");
          return;
        }
        const displayName = body.displayName;
        const prefix = body.prefix;
        const projectPath = body.path;
        if (typeof displayName !== "string" || !displayName.trim()) {
          sendError(response, 400, "displayName must be a non-empty string");
          return;
        }
        if (typeof prefix !== "string" || !prefix.trim()) {
          sendError(response, 400, "prefix must be a non-empty string");
          return;
        }
        if (typeof projectPath !== "string" || !projectPath.trim()) {
          sendError(response, 400, "path must be a non-empty string");
          return;
        }
        const update: UpdateProjectRequest = {
          displayName,
          prefix,
          path: projectPath,
        };
        try {
          const result = service.updateUnconfiguredProject(projectId, update);
          sendJson(response, 200, result);
        } catch (error) {
          if (error instanceof SessionResourceNotFoundError) {
            sendError(response, 404, error.message);
            return;
          }
          const message = error instanceof Error ? error.message : String(error);
          sendError(response, 400, message);
        }
        return;
      }

      if (method === "DELETE" && deleteProjectId) {
        const projectId = decodeURIComponent(deleteProjectId);
        const configuredConfigPath = service.resolveConfiguredProjectConfigPath(projectId);
        if (configuredConfigPath) {
          await withReloadGate(async () => {
            const preview = service.previewConfigDisconnect(configuredConfigPath);
            await reloadAutomation(preview, configuredConfigPath, "disconnect");
          });
          sendJson(response, 200, {
            removedKind: "configured",
            projects: service.listProjects(),
          });
          return;
        }
        try {
          const result = service.deleteUnconfiguredProject(projectId);
          sendJson(response, 200, result);
        } catch (error) {
          if (error instanceof SessionResourceNotFoundError) {
            sendError(response, 404, error.message);
            return;
          }
          throw error;
        }
        return;
      }

      if (method === "POST" && path === "/projects/connect") {
        const body = await readJsonBody<ConnectProjectConfigRequest>(request);
        if (typeof body.configPath !== "string" || !body.configPath.trim()) {
          throw new Error("configPath must be a non-empty string");
        }
        const preview = await withReloadGate(async () => {
          const next = service.previewConfigConnect(body.configPath);
          await reloadAutomation(next, body.configPath, "connect");
          return next;
        });
        sendJson(response, 200, {
          ok: true,
          changed: preview.changed,
          configPath: body.configPath,
          projects: service.listProjects(),
        });
        return;
      }

      if (method === "POST" && path === "/projects/disconnect") {
        const body = await readJsonBody<DisconnectProjectConfigRequest>(request);
        if (typeof body.configPath !== "string" || !body.configPath.trim()) {
          throw new Error("configPath must be a non-empty string");
        }
        const preview = await withReloadGate(async () => {
          const next = service.previewConfigDisconnect(body.configPath);
          await reloadAutomation(next, body.configPath, "disconnect");
          return next;
        });
        sendJson(response, 200, {
          ok: true,
          changed: preview.changed,
          configPath: body.configPath,
          projects: service.listProjects(),
        });
        return;
      }

      const preflightBatchProjectId = path.match(/^\/projects\/([^/]+)\/preflight-batches$/)?.[1];
      if (method === "POST" && preflightBatchProjectId) {
        sendJson(response, 200, await service.createPreflightBatch(preflightBatchProjectId));
        return;
      }

      const preflightProjectId = path.match(/^\/projects\/([^/]+)\/preflight$/)?.[1];
      if (method === "POST" && preflightProjectId) {
        const body = await readJsonBody<PreflightRequest>(request);
        const accountId = parseRequestedAuthAccount(body.authAccountId);
        sendJson(
          response,
          200,
          await service.preflight({
            ...body,
            project: preflightProjectId,
            ...(accountId !== undefined ? { authAccountId: accountId } : {}),
          }),
        );
        return;
      }

      const projectSuggestionsId = path.match(/^\/projects\/([^/]+)\/slash-commands$/)?.[1];
      if (method === "GET" && projectSuggestionsId) {
        sendJson(
          response,
          200,
          await service.getProjectSuggestions(
            projectSuggestionsId,
            url.searchParams.get("agent")?.trim() || undefined,
          ),
        );
        return;
      }

      const spawnDefaultsProjectId = path.match(/^\/projects\/([^/]+)\/spawn-defaults$/)?.[1];
      if (method === "GET" && spawnDefaultsProjectId) {
        const rawAgent = url.searchParams.get("agent")?.trim() ?? "";
        let agent;
        try {
          agent = parseAgentName(rawAgent);
        } catch {
          sendError(response, 400, `Unsupported agent: ${rawAgent}`);
          return;
        }
        sendJson(response, 200, await service.spawnDefaults(spawnDefaultsProjectId, agent));
        return;
      }

      const branchExistsId = path.match(/^\/projects\/([^/]+)\/branches\/exists$/)?.[1];
      if (method === "GET" && branchExistsId) {
        const name = url.searchParams.get("name")?.trim() ?? "";
        sendJson(response, 200, await service.branchStatus(branchExistsId, name));
        return;
      }

      const sessionId = path.match(/^\/sessions\/([^/]+)$/)?.[1];
      if (method === "GET" && sessionId) {
        sendJson(response, 200, await service.get(sessionId, { refuseSupersededRecovery: true }));
        return;
      }

      const sessionMemoryListId = path.match(/^\/sessions\/([^/]+)\/session-memory$/)?.[1];
      if (method === "GET" && sessionMemoryListId) {
        sendJson(response, 200, service.listSessionMemory(decodeURIComponent(sessionMemoryListId)));
        return;
      }

      const sessionMemoryResolveMatch = path.match(
        /^\/sessions\/([^/]+)\/session-memory\/([^/]+)\/resolve$/,
      );
      if (method === "POST" && sessionMemoryResolveMatch?.[1] && sessionMemoryResolveMatch[2]) {
        sendJson(
          response,
          200,
          service.resolveSessionMemory(
            decodeURIComponent(sessionMemoryResolveMatch[1]),
            decodeURIComponent(sessionMemoryResolveMatch[2]),
          ),
        );
        return;
      }

      const sessionMemoryRecordMatch = path.match(/^\/sessions\/([^/]+)\/session-memory\/([^/]+)$/);
      if (method === "GET" && sessionMemoryRecordMatch?.[1] && sessionMemoryRecordMatch[2]) {
        sendJson(
          response,
          200,
          service.getSessionMemory(
            decodeURIComponent(sessionMemoryRecordMatch[1]),
            decodeURIComponent(sessionMemoryRecordMatch[2]),
          ),
        );
        return;
      }
      if (method === "POST" && sessionMemoryRecordMatch?.[1] && sessionMemoryRecordMatch[2]) {
        const body = await readJsonBody<unknown>(request);
        sendJson(
          response,
          200,
          service.setSessionMemory(
            decodeURIComponent(sessionMemoryRecordMatch[1]),
            decodeURIComponent(sessionMemoryRecordMatch[2]),
            body,
          ),
        );
        return;
      }

      const sharedMemoryListMatch = path.match(/^\/sessions\/([^/]+)\/shared-memory\/([^/]+)$/);
      if (method === "GET" && sharedMemoryListMatch?.[1] && sharedMemoryListMatch[2]) {
        sendJson(
          response,
          200,
          await service.listSharedMemory(
            decodeURIComponent(sharedMemoryListMatch[1]),
            decodeURIComponent(sharedMemoryListMatch[2]),
          ),
        );
        return;
      }

      const sharedMemoryEntryMatch = path.match(
        /^\/sessions\/([^/]+)\/shared-memory\/([^/]+)\/([^/]+)$/,
      );
      if (
        method === "GET" &&
        sharedMemoryEntryMatch?.[1] &&
        sharedMemoryEntryMatch[2] &&
        sharedMemoryEntryMatch[3]
      ) {
        sendJson(
          response,
          200,
          await service.getSharedMemory(
            decodeURIComponent(sharedMemoryEntryMatch[1]),
            decodeURIComponent(sharedMemoryEntryMatch[2]),
            decodeURIComponent(sharedMemoryEntryMatch[3]),
          ),
        );
        return;
      }
      if (
        method === "POST" &&
        sharedMemoryEntryMatch?.[1] &&
        sharedMemoryEntryMatch[2] &&
        sharedMemoryEntryMatch[3]
      ) {
        const body = await readJsonBody<unknown>(request);
        sendJson(
          response,
          200,
          await service.setSharedMemory(
            decodeURIComponent(sharedMemoryEntryMatch[1]),
            decodeURIComponent(sharedMemoryEntryMatch[2]),
            decodeURIComponent(sharedMemoryEntryMatch[3]),
            body,
          ),
        );
        return;
      }
      if (
        method === "DELETE" &&
        sharedMemoryEntryMatch?.[1] &&
        sharedMemoryEntryMatch[2] &&
        sharedMemoryEntryMatch[3]
      ) {
        sendJson(
          response,
          200,
          await service.removeSharedMemory(
            decodeURIComponent(sharedMemoryEntryMatch[1]),
            decodeURIComponent(sharedMemoryEntryMatch[2]),
            decodeURIComponent(sharedMemoryEntryMatch[3]),
          ),
        );
        return;
      }

      const logsSessionId = path.match(/^\/sessions\/([^/]+)\/logs$/)?.[1];
      if (method === "GET" && logsSessionId) {
        const { readSessionEventLog } = await import("./event-log.js");
        const info = service.info();
        const scopeParam = url.searchParams.get("scope");
        const scope =
          scopeParam === "all" ||
          scopeParam === "runtime" ||
          scopeParam === "service" ||
          scopeParam === "sidecar"
            ? scopeParam
            : undefined;
        const name = url.searchParams.get("name")?.trim() || undefined;
        const limitValue = url.searchParams.get("limit");
        const limit =
          limitValue && /^\d+$/.test(limitValue) ? Number.parseInt(limitValue, 10) : 200;
        const entries = readSessionEventLog(info.dataDir, logsSessionId, {
          limit,
          ...(scope ? { scope } : {}),
          ...(name ? { name } : {}),
        });
        if (limit === 0 || !readSession(info.dataDir, logsSessionId)) {
          sendJson(response, 200, entries);
          return;
        }
        const view = await service.get(logsSessionId);
        const targets: { kind: "service" | "sidecar"; name: string; pane: string }[] = [];
        let stoppedServiceId: string | undefined;
        if (scope !== "sidecar") {
          for (const serviceView of [...view.services].sort((a, b) =>
            a.serviceId.localeCompare(b.serviceId),
          )) {
            if (name && serviceView.serviceId !== name) continue;
            if (serviceView.runtimeAlive) {
              targets.push({
                kind: "service",
                name: serviceView.serviceId,
                pane: serviceView.tmuxSession,
              });
            } else {
              stoppedServiceId ??= serviceView.serviceId;
            }
          }
        }
        if (scope !== "service") {
          for (const sidecar of [...view.sidecars].sort((a, b) => a.name.localeCompare(b.name))) {
            if (name && sidecar.name !== name) continue;
            if (sidecar.alive || sidecar.deadPane) {
              targets.push({ kind: "sidecar", name: sidecar.name, pane: sidecar.tmuxSession });
            }
          }
        }
        // Exit rows join the merge but never stand in for a retained pane.
        // Read apart from `entries`: the limit cut must not let exit rows hide archived rows.
        const hasCountedEntries =
          readSessionEventLog(info.dataDir, logsSessionId, {
            limit: 1,
            excludeSidecarExits: true,
            ...(scope ? { scope } : {}),
            ...(name ? { name } : {}),
          }).length > 0;
        if (name && targets.length === 0 && !hasCountedEntries) {
          sendError(response, 404, `No retained pane for runtime ${name}`);
          return;
        }
        const sources: SpurLogEntry[][] = entries.length ? [entries] : [];
        const entrySourceCount = sources.length;
        for (const target of targets) {
          const captured = await captureTmuxPane(target.pane, 200, { fresh: true });
          if (captured === null) {
            sendError(
              response,
              502,
              `Failed to capture retained pane for ${target.kind} ${target.name}`,
            );
            return;
          }
          const paneRows: SpurLogEntry[] = [];
          for (const line of captured.split(/\r?\n/)) {
            if (!line) continue;
            paneRows.push({
              timestamp: new Date().toISOString(),
              event: `${target.kind}.output`,
              level: "info",
              message: line,
              sessionId: logsSessionId,
              details:
                target.kind === "service"
                  ? { serviceId: target.name }
                  : { sidecarName: target.name },
            });
          }
          if (paneRows.length) sources.push(paneRows);
        }
        if (stoppedServiceId && !hasCountedEntries && sources.length === entrySourceCount) {
          sendError(response, 404, `No retained pane for runtime ${stoppedServiceId}`);
          return;
        }
        const selected = sources.map(() => [] as SpurLogEntry[]);
        let count = 0;
        for (let depth = 1; count < limit; depth++) {
          let found = false;
          for (let index = 0; index < sources.length && count < limit; index++) {
            const row = sources[index]?.at(-depth);
            if (!row) continue;
            selected[index]?.push(row);
            count++;
            found = true;
          }
          if (!found) break;
        }
        sendJson(
          response,
          200,
          selected.flatMap((rows) => rows.reverse()),
        );
        return;
      }

      const userActionsSessionId = path.match(/^\/sessions\/([^/]+)\/user-actions$/)?.[1];
      if (method === "GET" && userActionsSessionId) {
        const limitValue = url.searchParams.get("limit");
        const limit =
          limitValue && /^\d+$/.test(limitValue) ? Number.parseInt(limitValue, 10) : 200;
        sendJson(
          response,
          200,
          readSessionUserActions(service.info().dataDir, userActionsSessionId, { limit }),
        );
        return;
      }

      if (method === "GET" && path === "/user-actions") {
        const limitValue = url.searchParams.get("limit");
        const limit =
          limitValue && /^\d+$/.test(limitValue) ? Number.parseInt(limitValue, 10) : 200;
        sendJson(response, 200, readUserActionLog(service.info().dataDir, { limit }));
        return;
      }

      const conversationSessionId = path.match(/^\/sessions\/([^/]+)\/conversation$/)?.[1];
      if (method === "GET" && conversationSessionId) {
        const view = url.searchParams.get("view");
        const limitValue = url.searchParams.get("limit");
        const limit = limitValue === null ? 50 : Number(limitValue);
        if (view !== null && view !== "messages") {
          sendError(response, 400, "Unsupported conversation view");
          return;
        }
        if (
          view === "messages" &&
          (!/^\d+$/.test(limitValue ?? "50") ||
            !Number.isInteger(limit) ||
            limit < 1 ||
            limit > 100)
        ) {
          sendError(response, 400, "Conversation limit must be an integer from 1 to 100");
          return;
        }
        const fromValue = url.searchParams.get("from");
        const from =
          fromValue && /^\d+$/.test(fromValue) ? Number.parseInt(fromValue, 10) : undefined;
        const conversation = await service.getConversation(conversationSessionId, {
          ...(from !== undefined ? { from } : {}),
          ...(view === "messages" ? { preserveEnd: true } : {}),
        });
        sendJson(
          response,
          200,
          view === "messages"
            ? projectConversationPage(conversation, conversationSessionId, limit)
            : conversation,
        );
        return;
      }

      const sessionSuggestionsId = path.match(/^\/sessions\/([^/]+)\/slash-commands$/)?.[1];
      if (method === "GET" && sessionSuggestionsId) {
        sendJson(response, 200, await service.getSessionSuggestions(sessionSuggestionsId));
        return;
      }

      const subscriptionsSessionId = path.match(/^\/sessions\/([^/]+)\/subscriptions$/)?.[1];
      if (method === "GET" && subscriptionsSessionId) {
        sendJson(
          response,
          200,
          service.listStateSubscriptions(decodeURIComponent(subscriptionsSessionId)),
        );
        return;
      }
      if (method === "POST" && subscriptionsSessionId) {
        const body = parseSubscribeSessionStatesRequest(await readJsonBody<unknown>(request));
        sendJson(
          response,
          200,
          service.subscribeToSessionStates(decodeURIComponent(subscriptionsSessionId), body),
        );
        return;
      }

      const removeSubscriptionMatch = path.match(
        /^\/sessions\/([^/]+)\/subscriptions\/([^/]+)\/remove$/,
      );
      if (method === "POST" && removeSubscriptionMatch?.[1] && removeSubscriptionMatch[2]) {
        sendJson(
          response,
          200,
          service.removeStateSubscription(
            decodeURIComponent(removeSubscriptionMatch[1]),
            decodeURIComponent(removeSubscriptionMatch[2]),
          ),
        );
        return;
      }

      const autoPingListMatch = path.match(/^\/sessions\/([^/]+)\/auto-ping-suppressions$/);
      if (method === "GET" && autoPingListMatch?.[1]) {
        const targetSessionId = decodeAutoPingPathSegment(autoPingListMatch[1]);
        authorizeAutoPingTarget({
          origin,
          callerHeader: request.headers["x-spur-caller-session"],
          targetSessionId,
          lookup: (sessionId) => service.getSessionIdentity(sessionId),
        });
        sendJson(response, 200, {
          records: autoPing.list(targetSessionId),
          ...(url.searchParams.get("all") === "1"
            ? { history: autoPing.history(targetSessionId) }
            : {}),
        });
        return;
      }

      const autoPingMuteMatch = path.match(/^\/sessions\/([^/]+)\/auto-ping-suppressions\/mute$/);
      if (method === "POST" && autoPingMuteMatch?.[1]) {
        const targetSessionId = decodeAutoPingPathSegment(autoPingMuteMatch[1]);
        authorizeAutoPingTarget({
          origin,
          callerHeader: request.headers["x-spur-caller-session"],
          targetSessionId,
          lookup: (sessionId) => service.getSessionIdentity(sessionId),
        });
        const body = await readJsonBody<unknown>(request).catch(() => {
          throw new AutoPingError("invalid_request", 400, "Auto-ping body must be valid JSON");
        });
        if (
          !isRecord(body) ||
          typeof body.handle !== "string" ||
          typeof body.mode !== "string" ||
          (body.durationMs !== undefined && typeof body.durationMs !== "number") ||
          (body.reason !== undefined && typeof body.reason !== "string")
        ) {
          throw new AutoPingError("invalid_request", 400, "Auto-ping mute body is invalid");
        }
        sendJson(
          response,
          200,
          await autoPing.mute(targetSessionId, {
            handle: body.handle,
            mode: body.mode as AutoPingMuteMode,
            ...(body.durationMs !== undefined ? { durationMs: body.durationMs } : {}),
            ...(body.reason !== undefined ? { reason: body.reason } : {}),
          }),
        );
        return;
      }

      const autoPingResumeMatch = path.match(
        /^\/sessions\/([^/]+)\/auto-ping-suppressions\/resume$/,
      );
      if (method === "POST" && autoPingResumeMatch?.[1]) {
        const targetSessionId = decodeAutoPingPathSegment(autoPingResumeMatch[1]);
        authorizeAutoPingTarget({
          origin,
          callerHeader: request.headers["x-spur-caller-session"],
          targetSessionId,
          lookup: (sessionId) => service.getSessionIdentity(sessionId),
        });
        const body = await readJsonBody<unknown>(request).catch(() => {
          throw new AutoPingError("invalid_request", 400, "Auto-ping body must be valid JSON");
        });
        if (
          !isRecord(body) ||
          (body.handle !== undefined && typeof body.handle !== "string") ||
          (body.suppressionId !== undefined && typeof body.suppressionId !== "string")
        ) {
          throw new AutoPingError("invalid_request", 400, "Auto-ping resume body is invalid");
        }
        sendJson(
          response,
          200,
          await autoPing.resume(targetSessionId, {
            ...(body.handle !== undefined ? { handle: body.handle } : {}),
            ...(body.suppressionId !== undefined ? { suppressionId: body.suppressionId } : {}),
          }),
        );
        return;
      }

      const artifactMatch = path.match(/^\/sessions\/([^/]+)\/artifacts\/(.+)$/);
      if (method === "GET" && artifactMatch?.[1] && artifactMatch[2]) {
        // An invalid percent-encoding in any segment (decodeURIComponent throws URIError)
        // is not a malformed request — it just can never match a real artifact id. Treat
        // it as a not-found id, same as any other id the store doesn't recognize, rather
        // than letting it fall through to the generic 500 handler.
        let sessionId: string;
        let artifactId: string;
        try {
          sessionId = decodeURIComponent(artifactMatch[1]);
          artifactId = decodeArtifactPath(artifactMatch[2]);
        } catch {
          sendError(response, 404, `Artifact not found: ${artifactMatch[1]}/${artifactMatch[2]}`);
          return;
        }
        sendArtifact(response, service.getArtifact(sessionId, artifactId));
        return;
      }

      if (method === "POST" && path === "/sessions") {
        const body = await readJsonBody<SpawnSessionRequest>(request, 15_000_000);
        assertHostAuthRequest(body.useHostAuth, origin, request.headers["x-spur-caller-session"]);
        if (hasInvalidForceQuota(body)) {
          failRequest(response, 400, "forceQuota must be a boolean", { method, path });
          return;
        }
        if (agentForcesQuota(body, origin, request.headers["x-spur-caller-session"])) {
          failRequest(response, 403, AGENT_QUOTA_OVERRIDE_ERROR, { method, path });
          return;
        }
        sendJson(
          response,
          201,
          await service.spawnFromRequest(mergeSpawnStateSubscriptions(body), "foreground"),
        );
        return;
      }

      if (method === "POST" && path === "/sessions/background") {
        const body = await readJsonBody<SpawnSessionRequest>(request, 15_000_000);
        assertHostAuthRequest(body.useHostAuth, origin, request.headers["x-spur-caller-session"]);
        if (
          body.backlogUrl !== undefined &&
          (typeof body.backlogUrl !== "string" || !body.backlogUrl.trim())
        ) {
          failRequest(response, 400, "backlogUrl must be a non-empty string", { method, path });
          return;
        }
        if (body.backlogUrl !== undefined && body.reuseWorkspaceSessionId?.trim()) {
          failRequest(response, 400, "backlogUrl cannot be combined with reuseWorkspaceSessionId", {
            method,
            path,
          });
          return;
        }
        if (hasInvalidForceQuota(body)) {
          failRequest(response, 400, "forceQuota must be a boolean", { method, path });
          return;
        }
        if (agentForcesQuota(body, origin, request.headers["x-spur-caller-session"])) {
          failRequest(response, 403, AGENT_QUOTA_OVERRIDE_ERROR, { method, path });
          return;
        }
        sendJson(
          response,
          201,
          await service.spawnFromRequest(mergeSpawnStateSubscriptions(body), "background"),
        );
        return;
      }

      if (method === "POST" && path === "/shepherd/spawn") {
        const body = await readJsonBody<{ prompt?: unknown; reportDisposition?: unknown }>(
          request,
          15_000_000,
        );
        const shepherd = await service.spawnShepherd(
          typeof body.prompt === "string" ? { prompt: body.prompt } : {},
        );
        // Legacy callers (web /api/shepherd) still expect the session alone.
        sendJson(response, 201, body.reportDisposition === true ? shepherd : shepherd.session);
        return;
      }

      const sendSessionId = path.match(/^\/sessions\/([^/]+)\/send$/)?.[1];
      if (method === "POST" && sendSessionId) {
        const body = await readJsonBody<SendMessageRequest | unknown[] | null>(request, 15_000_000);
        if (!isRecord(body) || Array.isArray(body)) {
          failRequest(response, 400, "Expected a send request object", { method, path });
          return;
        }
        if (body.wakeIfStopped !== undefined && typeof body.wakeIfStopped !== "boolean") {
          failRequest(response, 400, "wakeIfStopped must be a boolean", { method, path });
          return;
        }
        if (hasInvalidForceQuota(body)) {
          failRequest(response, 400, "forceQuota must be a boolean", { method, path });
          return;
        }
        if (agentForcesQuota(body, origin, request.headers["x-spur-caller-session"])) {
          failRequest(response, 403, AGENT_QUOTA_OVERRIDE_ERROR, { method, path });
          return;
        }
        const human =
          (origin === "cli" || origin === "ui") &&
          request.headers["x-spur-caller-session"] === undefined;
        if (body.wakeIfStopped === true && !human) {
          failRequest(response, 403, "Cold prompts require operator input", { method, path });
          return;
        }
        sendJson(
          response,
          200,
          await service.sendFromRequest(sendSessionId, body, human ? { human: true } : undefined),
        );
        return;
      }

      const heldSendSessionId = path.match(/^\/sessions\/([^/]+)\/send-held$/)?.[1];
      if (method === "POST" && heldSendSessionId) {
        const body = await readJsonBody<unknown>(request, 15_000_000);
        if (
          !isRecord(body) ||
          Array.isArray(body) ||
          Object.keys(body).some((key) => key !== "message" && key !== "holdForConsent")
        ) {
          failRequest(response, 400, "Expected only message and holdForConsent", { method, path });
          return;
        }
        sendJson(
          response,
          200,
          await service.sendHeldFromRequest(heldSendSessionId, {
            message: body.message,
            holdForConsent: body.holdForConsent,
          }),
        );
        return;
      }

      const queueOpMatch = path.match(/^\/sessions\/([^/]+)\/queue\/(remove|flush)$/);
      if (method === "POST" && queueOpMatch?.[1]) {
        const body = await readJsonBody<{ message?: unknown }>(request);
        // Forward the same trimmed value validation checks: a queued message
        // is always trimmed at enqueue (send()'s prepareSendMessage and the
        // web proxy's send route both trim before it ever reaches the
        // queue), so an untrimmed value here can never match a real entry —
        // validating trimmed but looking up raw would 404 a caller who
        // padded the text, for no reason.
        const message = typeof body.message === "string" ? body.message.trim() : "";
        if (!message) {
          sendError(response, 400, "message must be a non-empty string");
          return;
        }
        const queueSessionId = queueOpMatch[1];
        sendJson(
          response,
          200,
          queueOpMatch[2] === "remove"
            ? await service.removeQueuedMessage(queueSessionId, message)
            : await service.flushQueuedMessage(queueSessionId, message),
        );
        return;
      }

      const answerSessionId = path.match(/^\/sessions\/([^/]+)\/answer$/)?.[1];
      if (method === "POST" && answerSessionId) {
        const answer = parseRequestAnswerBody(await readJsonBody<unknown>(request));
        if (answer.kind === "native")
          await service.answerQuestion(answerSessionId, answer.optionIndex);
        else
          await service.answerRequest(
            answerSessionId,
            answer,
            origin === "ui" ? origin : undefined,
          );
        sendJson(response, 200, { ok: true });
        return;
      }

      const launchSubmitSessionId = path.match(/^\/sessions\/([^/]+)\/launch\/submit$/)?.[1];
      if (method === "POST" && launchSubmitSessionId) {
        sendJson(response, 200, await service.submitPendingLaunch(launchSubmitSessionId));
        return;
      }

      const submitFailedMatch = path.match(/^\/sessions\/([^/]+)\/submit-failed\/(retry|dismiss)$/);
      if (method === "POST" && submitFailedMatch?.[1] && submitFailedMatch[2]) {
        sendJson(
          response,
          200,
          await service.resolveSubmitFailure(
            submitFailedMatch[1],
            submitFailedMatch[2] === "retry" ? "retry" : "dismiss",
          ),
        );
        return;
      }

      const sourceInfoSessionId = path.match(/^\/sessions\/([^/]+)\/source-info$/)?.[1];
      if (method === "GET" && sourceInfoSessionId) {
        sendJson(
          response,
          200,
          url.searchParams.get("diagnostics") === "1"
            ? service.sourceInfoDiagnostics(sourceInfoSessionId)
            : service.sourceInfo(sourceInfoSessionId),
        );
        return;
      }

      const sourceReplySessionId = path.match(/^\/sessions\/([^/]+)\/source-reply$/)?.[1];
      if (method === "POST" && sourceReplySessionId) {
        const body = await readJsonBody<SourceReplyRequest>(request, 15_000_000);
        sendJson(response, 200, await service.replyToSource(sourceReplySessionId, body));
        return;
      }

      const sourcePollEnableSessionId = path.match(
        /^\/sessions\/([^/]+)\/source-poll-enable$/,
      )?.[1];
      if (method === "POST" && sourcePollEnableSessionId) {
        sendJson(response, 200, await service.enableSourcePoll(sourcePollEnableSessionId));
        return;
      }

      const sourceSettleSessionId = path.match(/^\/sessions\/([^/]+)\/source-settle$/)?.[1];
      if (method === "POST" && sourceSettleSessionId) {
        if (isAgentCaller(origin, request.headers["x-spur-caller-session"])) {
          failRequest(response, 403, "Agent session cannot settle a Telegram allocation", {
            method,
            path,
          });
          return;
        }
        sendJson(
          response,
          200,
          await service.settleUnknownTelegramAllocation(decodeURIComponent(sourceSettleSessionId)),
        );
        return;
      }

      const wakeSessionId = path.match(/^\/sessions\/([^/]+)\/wake$/)?.[1];
      if (method === "POST" && wakeSessionId) {
        const parsed = parseSessionWakeRequest(await readJsonBody<unknown>(request));
        if (parsed.mode === "update") {
          sendJson(response, 200, await service.updateWakeMessage(wakeSessionId, parsed.request));
        } else if (parsed.mode === "dispatch") {
          sendJson(response, 200, await service.dispatchWake(wakeSessionId, parsed.request));
        } else {
          sendJson(response, 200, await service.scheduleWake(wakeSessionId, parsed.request));
        }
        return;
      }

      const cancelWakeSessionId = path.match(/^\/sessions\/([^/]+)\/wake\/cancel$/)?.[1];
      if (method === "POST" && cancelWakeSessionId) {
        sendJson(response, 200, await service.cancelWake(cancelWakeSessionId));
        return;
      }

      const openedSessionId = path.match(/^\/sessions\/([^/]+)\/opened$/)?.[1];
      if (method === "POST" && openedSessionId) {
        sendJson(response, 200, await service.markOpened(decodeURIComponent(openedSessionId)));
        return;
      }

      const pauseSessionId = path.match(/^\/sessions\/([^/]+)\/pause$/)?.[1];
      if (method === "POST" && pauseSessionId) {
        sendJson(response, 200, await service.pause(pauseSessionId));
        return;
      }

      const clearRateLimitSessionId = path.match(/^\/sessions\/([^/]+)\/rate-limit\/clear$/)?.[1];
      if (method === "POST" && clearRateLimitSessionId) {
        if (origin === "mcp" || request.headers["x-spur-caller-session"] !== undefined) {
          failRequest(response, 403, "Agent session cannot clear a rate limit", { method, path });
          return;
        }
        const body = await readJsonBody<unknown>(request);
        if (
          !isRecord(body) ||
          Object.keys(body).some((key) => key !== "force") ||
          (body.force !== undefined && typeof body.force !== "boolean")
        ) {
          failRequest(response, 400, "Rate-limit clear body must be {force?: boolean}", {
            method,
            path,
          });
          return;
        }
        const targetSessionId = decodeURIComponent(clearRateLimitSessionId);
        const result = await service.clearRateLimit(targetSessionId, body.force === true, origin);
        if (result.deliveryScheduled) triggers?.nudgeSession(targetSessionId);
        sendJson(response, 200, result);
        return;
      }

      const snapshotsSessionId = path.match(/^\/sessions\/([^/]+)\/snapshots$/)?.[1];
      if (method === "GET" && snapshotsSessionId) {
        sendJson(
          response,
          200,
          await service.readSnapshots(
            decodeURIComponent(snapshotsSessionId),
            parseSnapshotListQuery(url.searchParams),
          ),
        );
        return;
      }
      if (method === "POST" && snapshotsSessionId) {
        const targetSessionId = decodeURIComponent(snapshotsSessionId);
        await resolveTodoMutationActor({
          origin,
          callerHeader: request.headers["x-spur-caller-session"],
          targetSessionId,
          lookup: (callerSessionId) => service.getSessionIdentity(callerSessionId),
          invalid: InvalidSnapshotRequestError,
        });
        let body: { content: string; final: boolean };
        try {
          body = parseWriteSnapshotRequest(await readJsonBody<unknown>(request));
        } catch (parseError) {
          throw new InvalidSnapshotRequestError(
            parseError instanceof Error ? parseError.message : "Invalid snapshot request",
          );
        }
        sendJson(response, 200, await service.writeSnapshot(targetSessionId, body));
        return;
      }

      const snapshotVersionMatch = path.match(/^\/sessions\/([^/]+)\/snapshots\/([^/]+)$/);
      if (method === "GET" && snapshotVersionMatch) {
        const requested = decodeURIComponent(snapshotVersionMatch[2] ?? "");
        if (requested !== "latest" && !/^[1-9][0-9]*$/.test(requested)) {
          throw new InvalidSnapshotRequestError('version must be a positive integer or "latest"');
        }
        sendJson(
          response,
          200,
          await service.readSnapshot(
            decodeURIComponent(snapshotVersionMatch[1] ?? ""),
            requested === "latest" ? "latest" : Number(requested),
            { includeDone: parseSnapshotIncludeDone(url.searchParams) },
          ),
        );
        return;
      }

      const taskStatusSessionId = path.match(/^\/sessions\/([^/]+)\/task-status$/)?.[1];
      if ((method === "GET" || method === "POST") && taskStatusSessionId) {
        const target = decodeURIComponent(taskStatusSessionId);
        if (method === "GET") {
          sendJson(response, 200, await service.readTaskStatus(target));
        } else {
          if (request.headers["x-spur-caller-session"] !== target) {
            throw new TaskStatusError(
              "Task status requires the target agent caller",
              403,
              "task_status_forbidden",
            );
          }
          const body = parseTaskStatusRequest(await readJsonBody<unknown>(request));
          sendJson(response, 200, await service.writeTaskStatus(target, body));
        }
        return;
      }

      const closeoutMatch = path.match(/^\/sessions\/([^/]+)\/closeout$/);
      if (method === "GET" && closeoutMatch?.[1]) {
        const version = parseCloseoutVersion(url.searchParams);
        if (version === null) {
          sendError(response, 400, "version must be a positive integer");
          return;
        }
        sendJson(
          response,
          200,
          service.readCloseout(decodeURIComponent(closeoutMatch[1]), version),
        );
        return;
      }

      const closeoutFileMatch = path.match(/^\/sessions\/([^/]+)\/closeout\/files\/(.+)$/);
      if (method === "GET" && closeoutFileMatch?.[1] && closeoutFileMatch[2]) {
        const version = parseCloseoutVersion(url.searchParams);
        if (version === null) {
          sendError(response, 400, "version must be a positive integer");
          return;
        }
        let sessionId: string;
        let relativePath: string | null;
        try {
          sessionId = decodeURIComponent(closeoutFileMatch[1]);
          relativePath = parseArtifactRelativePath(
            closeoutFileMatch[2]
              .split("/")
              .map((segment) => decodeURIComponent(segment))
              .join("/"),
          );
        } catch {
          sendError(response, 404, `Closeout file not found: ${closeoutFileMatch[2]}`);
          return;
        }
        if (relativePath === null) {
          sendError(response, 404, `Closeout file not found: ${closeoutFileMatch[2]}`);
          return;
        }
        const file = service.readCloseoutFile(sessionId, relativePath, version);
        response.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-length": String(file.size),
          "content-disposition": `attachment; filename="${encodeURIComponent(basename(file.name))}"`,
          "x-content-type-options": "nosniff",
          "cache-control": "no-store",
        });
        const stream = createReadStream(file.path);
        stream.on("error", () => {
          if (!response.headersSent) {
            sendError(response, 500, "Failed to read closeout file");
          } else {
            response.destroy();
          }
        });
        stream.pipe(response);
        return;
      }

      if (method === "GET" && path === "/closeouts") {
        let links: SessionLinkFilter[];
        try {
          links = parseSessionLinkFilters(url.searchParams.getAll("link"));
        } catch (parseError) {
          sendError(
            response,
            400,
            parseError instanceof Error ? parseError.message : "Invalid link",
          );
          return;
        }
        if (links.length === 0) {
          sendError(response, 400, "link is required");
          return;
        }
        sendJson(response, 200, service.closeoutsByLink(links));
        return;
      }

      if (method === "GET" && path === "/snapshots/latest") {
        let links: SessionLinkFilter[];
        try {
          links = parseSessionLinkFilters(url.searchParams.getAll("link"));
        } catch (parseError) {
          throw new InvalidSnapshotRequestError(
            parseError instanceof Error ? parseError.message : "Invalid link",
          );
        }
        if (links.length === 0) throw new InvalidSnapshotRequestError("link is required");
        sendJson(
          response,
          200,
          await service.latestSnapshotsByLink(links, {
            includeDone: parseSnapshotIncludeDone(url.searchParams),
          }),
        );
        return;
      }

      const todoSessionId = path.match(/^\/sessions\/([^/]+)\/todo$/)?.[1];
      if (method === "GET" && todoSessionId) {
        sendJson(response, 200, await service.readTodo(decodeURIComponent(todoSessionId)));
        return;
      }
      if (method === "POST" && todoSessionId) {
        const targetSessionId = decodeURIComponent(todoSessionId);
        const callerHeader = request.headers["x-spur-caller-session"];
        const actor = await resolveTodoMutationActor({
          origin,
          callerHeader,
          targetSessionId,
          lookup: (callerSessionId) => service.getSessionIdentity(callerSessionId),
        });
        let body: TodoMutationRequest;
        try {
          body = parseTodoMutationRequest(await readJsonBody<unknown>(request));
        } catch (parseError) {
          throw new InvalidTodoRequestError(
            parseError instanceof Error ? parseError.message : "Invalid ToDo request",
          );
        }
        sendJson(response, 200, await service.mutateTodo(targetSessionId, body, actor));
        return;
      }

      const completeSessionId = path.match(/^\/sessions\/([^/]+)\/complete$/)?.[1];
      if (method === "POST" && completeSessionId) {
        let body: CompleteSessionRequest;
        try {
          body = parseCompleteSessionRequest(await readJsonBody<unknown>(request));
        } catch (parseError) {
          sendError(
            response,
            400,
            parseError instanceof Error ? parseError.message : "Invalid complete request",
          );
          return;
        }
        const todoOptions = humanTodoOptions(origin, request.headers["x-spur-caller-session"]);
        sendJson(
          response,
          200,
          body.scope === "desk"
            ? await service.completeDesk(completeSessionId, body, todoOptions)
            : await service.complete(completeSessionId, body, todoOptions),
        );
        return;
      }

      const selfDestructSessionId = path.match(/^\/sessions\/([^/]+)\/self-destruct$/)?.[1];
      if (method === "POST" && selfDestructSessionId) {
        sendJson(response, 200, await service.selfDestruct(selfDestructSessionId));
        return;
      }

      const killSessionId = path.match(/^\/sessions\/([^/]+)\/kill$/)?.[1];
      if (method === "POST" && killSessionId) {
        const body = parseKillSessionRequest(await readJsonBody<unknown>(request));
        sendJson(response, 200, await service.kill(killSessionId, body));
        return;
      }

      const restoreSessionId = path.match(/^\/sessions\/([^/]+)\/restore$/)?.[1];
      if (method === "POST" && restoreSessionId) {
        let body: RestoreSessionRequest;
        try {
          body = parseRestoreSessionRequest(await readJsonBody<unknown>(request));
        } catch (error) {
          sendError(
            response,
            400,
            error instanceof Error ? error.message : "Invalid restore request",
          );
          return;
        }
        if (agentForcesQuota(body, origin, request.headers["x-spur-caller-session"])) {
          failRequest(response, 403, AGENT_QUOTA_OVERRIDE_ERROR, { method, path });
          return;
        }
        const controller = new AbortController();
        const abort = (): void => controller.abort();
        const close = (): void => {
          if (!response.writableFinished) abort();
        };
        request.once("aborted", abort);
        response.once("close", close);
        try {
          const restored = await service.restore(restoreSessionId, body, {
            signal: controller.signal,
          });
          if (!response.destroyed) sendJson(response, 200, restored);
        } finally {
          request.off("aborted", abort);
          response.off("close", close);
        }
        return;
      }

      const reopenSessionId = path.match(/^\/sessions\/([^/]+)\/reopen$/)?.[1];
      if (method === "POST" && reopenSessionId) {
        let body: RestoreSessionRequest;
        try {
          body = parseRestoreSessionRequest(await readJsonBody<unknown>(request));
        } catch (error) {
          sendError(
            response,
            400,
            error instanceof Error ? error.message : "Invalid reopen request",
          );
          return;
        }
        if (agentForcesQuota(body, origin, request.headers["x-spur-caller-session"])) {
          failRequest(response, 403, AGENT_QUOTA_OVERRIDE_ERROR, { method, path });
          return;
        }
        sendJson(response, 200, await service.reopen(reopenSessionId, body));
        return;
      }

      const handoffSessionId = path.match(/^\/sessions\/([^/]+)\/handoff$/)?.[1];
      if (method === "POST" && handoffSessionId) {
        const body = await readJsonBody<HandoffSessionRequest>(request);
        const callerHeader = request.headers["x-spur-caller-session"];
        const todoOptions = callerHeader
          ? {
              todoActor: await resolveTodoMutationActor({
                origin,
                callerHeader,
                targetSessionId: handoffSessionId,
                lookup: (callerSessionId) => service.getSessionIdentity(callerSessionId),
                anyTarget: true,
              }),
            }
          : humanTodoOptions(origin, callerHeader);
        const successor = await service.handoff(handoffSessionId, body, todoOptions);
        if (!response.destroyed) sendJson(response, 200, successor);
        return;
      }

      const respawnSessionId = path.match(/^\/sessions\/([^/]+)\/respawn$/)?.[1];
      if (method === "POST" && respawnSessionId) {
        const body = await readJsonBody<RespawnSessionRequest>(request, 15_000_000);
        assertHostAuthRequest(body.useHostAuth, origin, request.headers["x-spur-caller-session"]);
        const accountId = parseRequestedAuthAccount(body.authAccountId);
        if (hasInvalidForceQuota(body)) {
          failRequest(response, 400, "forceQuota must be a boolean", { method, path });
          return;
        }
        if (agentForcesQuota(body, origin, request.headers["x-spur-caller-session"])) {
          failRequest(response, 403, AGENT_QUOTA_OVERRIDE_ERROR, { method, path });
          return;
        }
        const respawned = await service.respawn(respawnSessionId, {
          ...body,
          ...(accountId !== undefined ? { authAccountId: accountId } : {}),
        });
        sendJson(response, 200, respawned);
        const terminateSessionId = body.terminateSessionId?.trim();
        if (
          terminateSessionId &&
          terminateSessionId !== respawned.id &&
          terminateSessionId !== respawnSessionId
        ) {
          queueMicrotask(() => {
            void service
              .complete(terminateSessionId, { prAction: "leave_open" }, { retainInList: true })
              .catch((error) => {
                const message = error instanceof Error ? error.message : String(error);
                logger.warn?.(
                  `Respawned ${respawnSessionId} as ${respawned.id}, but failed to complete ${terminateSessionId}: ${message}`,
                );
              });
          });
        }
        return;
      }

      const switchAuthSessionId = path.match(/^\/sessions\/([^/]+)\/switch-auth$/)?.[1];
      if (method === "POST" && switchAuthSessionId) {
        const body = await readJsonBody<{ accountId?: unknown; force?: unknown }>(request);
        const account = z.string().trim().min(1).nullable().safeParse(body.accountId);
        if (!account.success) {
          sendJson(response, 400, { error: "accountId must be a non-empty string or null" });
          return;
        }
        sendJson(
          response,
          200,
          await service.switchAuth(switchAuthSessionId, account.data, {
            reason: "manual",
            force: body.force === true,
          }),
        );
        return;
      }

      const branchSessionId = path.match(/^\/sessions\/([^/]+)\/branch\/rename$/)?.[1];
      if (method === "POST" && branchSessionId) {
        const caller = request.headers["x-spur-caller-session"];
        if (origin !== "cli" || (caller !== undefined && caller !== branchSessionId))
          throw new SessionBranchRenameError("Branch rename requires the target CLI caller", 403);
        const parsed = z
          .object({
            name: z.string().refine((name) => name.trim().length > 0),
            project: z.string().trim().min(1),
            cwdRoot: z.string().refine((cwdRoot) => cwdRoot.trim().length > 0),
          })
          .strict()
          .safeParse(await readJsonBody<unknown>(request));
        if (!parsed.success)
          throw new SessionBranchRenameError("Expected name, project and cwdRoot strings", 400);
        sendJson(response, 200, await service.renameBranch(branchSessionId, parsed.data));
        return;
      }

      const slotsSessionId = path.match(/^\/sessions\/([^/]+)\/slots$/)?.[1];
      if (method === "POST" && slotsSessionId) {
        const body = await readJsonBody<UpdateSessionSlotsRequest>(request);
        sendJson(response, 200, await service.updateSlots(slotsSessionId, body));
        return;
      }

      const sidecarMatch = path.match(/^\/sessions\/([^/]+)\/sidecars\/([^/]+)\/start$/);
      if (method === "POST" && sidecarMatch?.[1] && sidecarMatch[2]) {
        const body = parseStartSidecarRequest(await readJsonBody<unknown>(request));
        sendJson(response, 200, await service.startSidecar(sidecarMatch[1], sidecarMatch[2], body));
        return;
      }

      const stopSidecarMatch = path.match(/^\/sessions\/([^/]+)\/sidecars\/([^/]+)\/stop$/);
      if (method === "POST" && stopSidecarMatch?.[1] && stopSidecarMatch[2]) {
        sendJson(
          response,
          200,
          await service.stopSidecar(stopSidecarMatch[1], stopSidecarMatch[2]),
        );
        return;
      }

      if (method === "POST" && path === "/sidecars/sweep") {
        const { reap } = parseSweepSidecarsRequest(await readJsonBody<unknown>(request));
        sendJson(response, 200, await service.sweepSidecarProcesses(reap));
        return;
      }

      const listServicesSessionId = path.match(/^\/sessions\/([^/]+)\/services$/)?.[1];
      if (method === "GET" && listServicesSessionId) {
        sendJson(response, 200, await service.listServices(listServicesSessionId));
        return;
      }

      const serviceMatch = path.match(/^\/sessions\/([^/]+)\/services\/([^/]+)$/);
      if (method === "GET" && serviceMatch) {
        const sessionId = serviceMatch[1];
        const serviceId = serviceMatch[2];
        if (!sessionId || !serviceId) {
          throw new Error("service route is invalid");
        }
        sendJson(response, 200, await service.getService(sessionId, serviceId));
        return;
      }

      const runServiceMatch = path.match(/^\/sessions\/([^/]+)\/services\/([^/]+)\/run$/);
      if (method === "POST" && runServiceMatch) {
        const sessionId = runServiceMatch[1];
        const serviceId = runServiceMatch[2];
        if (!sessionId || !serviceId) {
          throw new Error("service run route is invalid");
        }
        const body = await readJsonBody<RunServiceRequest>(request);
        sendJson(response, 200, await service.runService(sessionId, serviceId, body));
        return;
      }

      if (method === "GET" && path === "/tasks") {
        sendJson(response, 200, await tasks.list(url.searchParams));
        return;
      }
      if (method === "POST" && path === "/tasks") {
        sendJson(
          response,
          201,
          await tasks.create(await readJsonBody<unknown>(request), request.headers.authorization),
        );
        return;
      }
      const taskQueueMatch = path.match(/^\/tasks\/([^/]+)\/queue$/);
      if (method === "GET" && taskQueueMatch?.[1]) {
        sendJson(
          response,
          200,
          await dispatcher.list(decodeTaskSegment(taskQueueMatch[1]), url.searchParams),
        );
        return;
      }
      const taskQueuePolicyMatch = path.match(/^\/tasks\/([^/]+)\/queue\/policy$/);
      if (method === "GET" && taskQueuePolicyMatch?.[1]) {
        sendJson(
          response,
          200,
          await dispatcher.policy(decodeTaskSegment(taskQueuePolicyMatch[1])),
        );
        return;
      }
      if (method === "PUT" && taskQueuePolicyMatch?.[1]) {
        sendJson(
          response,
          200,
          await dispatcher.setPolicy(
            decodeTaskSegment(taskQueuePolicyMatch[1]),
            await readJsonBody<unknown>(request),
            request.headers.authorization,
          ),
        );
        return;
      }
      const taskQueuePreviewMatch = path.match(/^\/tasks\/([^/]+)\/queue\/preview$/);
      if (method === "POST" && taskQueuePreviewMatch?.[1]) {
        sendJson(
          response,
          200,
          await dispatcher.preview(
            decodeTaskSegment(taskQueuePreviewMatch[1]),
            await readJsonBody<unknown>(request),
            request.headers.authorization,
          ),
        );
        return;
      }
      const taskQueueActivateMatch = path.match(/^\/tasks\/([^/]+)\/queue\/activate$/);
      if (method === "POST" && taskQueueActivateMatch?.[1]) {
        sendJson(
          response,
          200,
          await dispatcher.activate(
            decodeTaskSegment(taskQueueActivateMatch[1]),
            await readJsonBody<unknown>(request),
            request.headers.authorization,
          ),
        );
        return;
      }
      const taskQueueDisableMatch = path.match(/^\/tasks\/([^/]+)\/queue\/disable$/);
      if (method === "POST" && taskQueueDisableMatch?.[1]) {
        sendJson(
          response,
          200,
          await dispatcher.disable(
            decodeTaskSegment(taskQueueDisableMatch[1]),
            await readJsonBody<unknown>(request),
            request.headers.authorization,
          ),
        );
        return;
      }
      const taskQueueOrderMatch = path.match(/^\/tasks\/([^/]+)\/([^/]+)\/queue-order$/);
      if (method === "PUT" && taskQueueOrderMatch?.[1] && taskQueueOrderMatch[2]) {
        sendJson(
          response,
          200,
          await dispatcher.promote(
            decodeTaskSegment(taskQueueOrderMatch[1]),
            decodeTaskSegment(taskQueueOrderMatch[2]),
            await readJsonBody<unknown>(request),
            request.headers.authorization,
          ),
        );
        return;
      }
      const taskQueueEnrollmentMatch = path.match(/^\/tasks\/([^/]+)\/([^/]+)\/queue-enrollment$/);
      if (method === "PUT" && taskQueueEnrollmentMatch?.[1] && taskQueueEnrollmentMatch[2]) {
        sendJson(
          response,
          200,
          await dispatcher.enroll(
            decodeTaskSegment(taskQueueEnrollmentMatch[1]),
            decodeTaskSegment(taskQueueEnrollmentMatch[2]),
            await readJsonBody<unknown>(request),
            request.headers.authorization,
          ),
        );
        return;
      }
      const taskAssigneeMatch = path.match(/^\/tasks\/([^/]+)\/([^/]+)\/assignee$/);
      if (method === "PUT" && taskAssigneeMatch?.[1] && taskAssigneeMatch[2]) {
        sendJson(
          response,
          200,
          await tasks.assign(
            decodeTaskSegment(taskAssigneeMatch[1]),
            decodeTaskSegment(taskAssigneeMatch[2]),
            await readJsonBody<unknown>(request),
            request.headers.authorization,
          ),
        );
        return;
      }
      const taskAssignedToMeMatch = path.match(/^\/tasks\/([^/]+)\/assigned-to-me$/);
      if (method === "GET" && taskAssignedToMeMatch?.[1]) {
        sendJson(
          response,
          200,
          await tasks.assignedToMe(
            decodeTaskSegment(taskAssignedToMeMatch[1]),
            url.searchParams,
            request.headers.authorization,
          ),
        );
        return;
      }
      const taskStatusesMatch = path.match(/^\/tasks\/([^/]+)\/statuses$/);
      if (method === "GET" && taskStatusesMatch?.[1]) {
        sendJson(response, 200, await tasks.getStatuses(decodeTaskSegment(taskStatusesMatch[1])));
        return;
      }
      if (method === "POST" && taskStatusesMatch?.[1]) {
        const body = await readJsonBody<unknown>(request);
        sendJson(
          response,
          200,
          await tasks.setStatuses(decodeTaskSegment(taskStatusesMatch[1]), body),
        );
        return;
      }
      const taskAgentsMatch = path.match(/^\/tasks\/([^/]+)\/agents$/);
      if (method === "GET" && taskAgentsMatch?.[1]) {
        sendJson(response, 200, await taskAgents.list(decodeTaskSegment(taskAgentsMatch[1])));
        return;
      }
      const taskAgentMatch = path.match(/^\/tasks\/([^/]+)\/agents\/([^/]+)$/);
      if (method === "GET" && taskAgentMatch?.[1] && taskAgentMatch[2]) {
        sendJson(
          response,
          200,
          await taskAgents.get(
            decodeTaskSegment(taskAgentMatch[1]),
            decodeTaskSegment(taskAgentMatch[2]),
          ),
        );
        return;
      }
      if (method === "PUT" && taskAgentMatch?.[1] && taskAgentMatch[2]) {
        const body = await readJsonBody<unknown>(request);
        const { created, agent } = await taskAgents.put(
          decodeTaskSegment(taskAgentMatch[1]),
          decodeTaskSegment(taskAgentMatch[2]),
          body,
        );
        sendJson(response, created ? 201 : 200, { agent });
        return;
      }
      if (method === "DELETE" && taskAgentMatch?.[1] && taskAgentMatch[2]) {
        sendJson(
          response,
          200,
          await taskAgents.delete(
            decodeTaskSegment(taskAgentMatch[1]),
            decodeTaskSegment(taskAgentMatch[2]),
            url.searchParams,
          ),
        );
        return;
      }
      const taskRunsMatch = path.match(/^\/tasks\/([^/]+)\/([^/]+)\/runs$/);
      if (method === "POST" && taskRunsMatch?.[1] && taskRunsMatch[2]) {
        const body = await readJsonBody<unknown>(request);
        sendJson(
          response,
          201,
          await taskAgents.run(
            decodeTaskSegment(taskRunsMatch[1]),
            decodeTaskSegment(taskRunsMatch[2]),
            body,
          ),
        );
        return;
      }
      const taskStatusChangeMatch = path.match(/^\/tasks\/([^/]+)\/([^/]+)\/status$/);
      if (method === "POST" && taskStatusChangeMatch?.[1] && taskStatusChangeMatch[2]) {
        const body = await readJsonBody<unknown>(request);
        sendJson(
          response,
          200,
          await tasks.changeStatus(
            decodeTaskSegment(taskStatusChangeMatch[1]),
            decodeTaskSegment(taskStatusChangeMatch[2]),
            body,
            request.headers.authorization,
          ),
        );
        return;
      }
      // Task views: the task service checks project and task first, then the session service
      // reads the data.
      const taskSnapshotsMatch = path.match(/^\/tasks\/([^/]+)\/([^/]+)\/snapshots$/);
      if (method === "GET" && taskSnapshotsMatch?.[1] && taskSnapshotsMatch[2]) {
        const project = decodeTaskSegment(taskSnapshotsMatch[1]);
        const taskId = decodeTaskSegment(taskSnapshotsMatch[2]);
        await tasks.get(project, taskId);
        sendJson(
          response,
          200,
          await service.listTaskSnapshots(
            project,
            taskId,
            parseTaskSnapshotsLimit(url.searchParams),
          ),
        );
        return;
      }
      const taskTodoMatch = path.match(/^\/tasks\/([^/]+)\/([^/]+)\/todo$/);
      if (method === "GET" && taskTodoMatch?.[1] && taskTodoMatch[2]) {
        const project = decodeTaskSegment(taskTodoMatch[1]);
        const taskId = decodeTaskSegment(taskTodoMatch[2]);
        await tasks.get(project, taskId);
        sendJson(response, 200, await service.readTaskTodo(project, taskId));
        return;
      }
      const taskJournalMatch = path.match(/^\/tasks\/([^/]+)\/([^/]+)\/journal$/);
      if (method === "GET" && taskJournalMatch?.[1] && taskJournalMatch[2]) {
        sendJson(
          response,
          200,
          await tasks.listJournal(
            decodeTaskSegment(taskJournalMatch[1]),
            decodeTaskSegment(taskJournalMatch[2]),
            url.searchParams,
          ),
        );
        return;
      }
      if (method === "POST" && taskJournalMatch?.[1] && taskJournalMatch[2]) {
        const body = await readJsonBody<unknown>(request);
        sendJson(
          response,
          201,
          await tasks.appendNote(
            decodeTaskSegment(taskJournalMatch[1]),
            decodeTaskSegment(taskJournalMatch[2]),
            body,
          ),
        );
        return;
      }
      const taskKnowledgeMatch = path.match(/^\/tasks\/([^/]+)\/([^/]+)\/knowledge$/);
      if (method === "GET" && taskKnowledgeMatch?.[1] && taskKnowledgeMatch[2]) {
        sendJson(
          response,
          200,
          await tasks.getKnowledge(
            decodeTaskSegment(taskKnowledgeMatch[1]),
            decodeTaskSegment(taskKnowledgeMatch[2]),
            url.searchParams,
          ),
        );
        return;
      }
      if (method === "PUT" && taskKnowledgeMatch?.[1] && taskKnowledgeMatch[2]) {
        const body = await readJsonBody<unknown>(request);
        sendJson(
          response,
          200,
          await tasks.putKnowledge(
            decodeTaskSegment(taskKnowledgeMatch[1]),
            decodeTaskSegment(taskKnowledgeMatch[2]),
            body,
          ),
        );
        return;
      }
      const taskArtifactsMatch = path.match(/^\/tasks\/([^/]+)\/([^/]+)\/artifacts$/);
      if (method === "GET" && taskArtifactsMatch?.[1] && taskArtifactsMatch[2]) {
        const project = decodeTaskSegment(taskArtifactsMatch[1]);
        const taskId = decodeTaskSegment(taskArtifactsMatch[2]);
        await tasks.get(project, taskId);
        sendJson(response, 200, await service.listTaskArtifacts(project, taskId));
        return;
      }
      const taskArtifactMatch = path.match(/^\/tasks\/([^/]+)\/([^/]+)\/artifacts\/([^/]+)\/(.+)$/);
      if (
        method === "GET" &&
        taskArtifactMatch?.[1] &&
        taskArtifactMatch[2] &&
        taskArtifactMatch[3] &&
        taskArtifactMatch[4]
      ) {
        const project = decodeTaskSegment(taskArtifactMatch[1]);
        const taskId = decodeTaskSegment(taskArtifactMatch[2]);
        await tasks.get(project, taskId);
        let deskId: string;
        let artifactId: string;
        try {
          deskId = decodeURIComponent(taskArtifactMatch[3]);
          artifactId = decodeArtifactPath(taskArtifactMatch[4]);
        } catch {
          sendError(response, 404, "Artifact not found");
          return;
        }
        sendArtifact(response, await service.getTaskArtifact(project, taskId, deskId, artifactId));
        return;
      }
      const taskRetentionMatch = path.match(/^\/tasks\/([^/]+)\/([^/]+)\/retention$/);
      if (method === "PATCH" && taskRetentionMatch?.[1] && taskRetentionMatch[2]) {
        if (!isTaskRetentionOperator(origin, request.headers["x-spur-caller-session"])) {
          sendError(
            response,
            403,
            "Task retention writes require CLI or UI origin without an agent caller",
          );
          return;
        }
        const project = decodeTaskSegment(taskRetentionMatch[1]);
        const taskId = decodeTaskSegment(taskRetentionMatch[2]);
        const body = await readJsonBody<unknown>(request);
        sendJson(
          response,
          200,
          await tasks.updateRetention(project, taskId, body, request.headers.authorization),
        );
        return;
      }
      const taskCleanupMatch = path.match(/^\/tasks\/([^/]+)\/([^/]+)\/cleanup$/);
      if (method === "POST" && taskCleanupMatch?.[1] && taskCleanupMatch[2]) {
        const body = parseBody(
          taskCleanupSchema,
          await readJsonBody<unknown>(request),
          "invalid_task",
        );
        if (
          body.apply !== undefined &&
          !isTaskRetentionOperator(origin, request.headers["x-spur-caller-session"])
        ) {
          sendError(
            response,
            403,
            "Applying task cleanup requires CLI or UI origin without an agent caller",
          );
          return;
        }
        const project = decodeTaskSegment(taskCleanupMatch[1]);
        const taskId = decodeTaskSegment(taskCleanupMatch[2]);
        await tasks.get(project, taskId);
        sendJson(response, 200, await service.cleanupTaskArtifacts(project, taskId, body.apply));
        return;
      }
      const taskMatch = path.match(/^\/tasks\/([^/]+)\/([^/]+)$/);
      if (method === "GET" && taskMatch?.[1] && taskMatch[2]) {
        sendJson(
          response,
          200,
          await tasks.get(decodeTaskSegment(taskMatch[1]), decodeTaskSegment(taskMatch[2])),
        );
        return;
      }
      if (method === "PATCH" && taskMatch?.[1] && taskMatch[2]) {
        const body = await readJsonBody<unknown>(request);
        sendJson(
          response,
          200,
          await tasks.update(
            decodeTaskSegment(taskMatch[1]),
            decodeTaskSegment(taskMatch[2]),
            body,
            request.headers.authorization,
          ),
        );
        return;
      }

      const storeCollectionMatch = path.match(/^\/stores\/([^/]+)\/docs\/([^/]+)$/);
      if (method === "GET" && storeCollectionMatch?.[1] && storeCollectionMatch[2]) {
        const storeId = decodeURIComponent(storeCollectionMatch[1]);
        const collection = decodeURIComponent(storeCollectionMatch[2]);
        await expireBeforeActionsRead(storeId, collection);
        const docs = await stores.query(storeId, collection, parseStoreListQuery(url.searchParams));
        sendJson(response, 200, { docs });
        return;
      }
      if (method === "POST" && storeCollectionMatch?.[1] && storeCollectionMatch[2]) {
        const body = await readJsonBody<StoreWriteRequest>(request);
        sendJson(
          response,
          201,
          await stores.add(
            decodeURIComponent(storeCollectionMatch[1]),
            decodeURIComponent(storeCollectionMatch[2]),
            body.data,
          ),
        );
        return;
      }

      const storeDocMatch = path.match(/^\/stores\/([^/]+)\/docs\/([^/]+)\/([^/]+)$/);
      if (method === "GET" && storeDocMatch?.[1] && storeDocMatch[2] && storeDocMatch[3]) {
        const storeId = decodeURIComponent(storeDocMatch[1]);
        const collection = decodeURIComponent(storeDocMatch[2]);
        await expireBeforeActionsRead(storeId, collection);
        sendJson(
          response,
          200,
          await stores.get(storeId, collection, decodeURIComponent(storeDocMatch[3])),
        );
        return;
      }
      if (method === "POST" && storeDocMatch?.[1] && storeDocMatch[2] && storeDocMatch[3]) {
        const body = await readJsonBody<StoreWriteRequest>(request);
        sendJson(
          response,
          200,
          await stores.set(
            decodeURIComponent(storeDocMatch[1]),
            decodeURIComponent(storeDocMatch[2]),
            decodeURIComponent(storeDocMatch[3]),
            body.data,
            parseExpectedRev(body.expectedRev),
          ),
        );
        return;
      }
      if (method === "PATCH" && storeDocMatch?.[1] && storeDocMatch[2] && storeDocMatch[3]) {
        const body = await readJsonBody<StoreWriteRequest>(request);
        sendJson(
          response,
          200,
          await stores.update(
            decodeURIComponent(storeDocMatch[1]),
            decodeURIComponent(storeDocMatch[2]),
            decodeURIComponent(storeDocMatch[3]),
            body.data,
            parseExpectedRev(body.expectedRev),
          ),
        );
        return;
      }
      if (method === "DELETE" && storeDocMatch?.[1] && storeDocMatch[2] && storeDocMatch[3]) {
        const expectedRev = url.searchParams.get("expectedRev");
        await stores.delete(
          decodeURIComponent(storeDocMatch[1]),
          decodeURIComponent(storeDocMatch[2]),
          decodeURIComponent(storeDocMatch[3]),
          parseExpectedRev(
            expectedRev === null ? undefined : parseQueryInteger(expectedRev, "expectedRev"),
          ),
        );
        sendJson(response, 200, { deleted: true });
        return;
      }

      const storeQueryMatch = path.match(/^\/stores\/([^/]+)\/query\/([^/]+)$/);
      if (method === "POST" && storeQueryMatch?.[1] && storeQueryMatch[2]) {
        const body = await readJsonBody<StoreQuery>(request);
        const storeId = decodeURIComponent(storeQueryMatch[1]);
        const collection = decodeURIComponent(storeQueryMatch[2]);
        await expireBeforeActionsRead(storeId, collection);
        const docs = await stores.query(storeId, collection, body);
        sendJson(response, 200, { docs });
        return;
      }

      const storeChangesId = path.match(/^\/stores\/([^/]+)\/changes$/)?.[1];
      if (method === "GET" && storeChangesId) {
        const since = url.searchParams.get("since");
        const limit = url.searchParams.get("limit");
        const storeId = decodeURIComponent(storeChangesId);
        await storeActions.expire(storeId);
        sendJson(
          response,
          200,
          await stores.changes(
            storeId,
            since === null ? 0 : parseQueryInteger(since, "since"),
            limit === null ? undefined : parseQueryInteger(limit, "limit"),
          ),
        );
        return;
      }

      const storeActionsId = path.match(/^\/stores\/([^/]+)\/actions$/)?.[1];
      if (method === "POST" && storeActionsId) {
        const body = await readJsonBody<unknown>(request);
        sendJson(
          response,
          200,
          await storeActions.invoke(decodeURIComponent(storeActionsId), body),
        );
        return;
      }

      const storeActionCompleteMatch = path.match(
        /^\/stores\/([^/]+)\/actions\/([^/]+)\/complete$/,
      );
      if (method === "POST" && storeActionCompleteMatch?.[1] && storeActionCompleteMatch[2]) {
        const body = await readJsonBody<unknown>(request);
        sendJson(
          response,
          200,
          await storeActions.complete(
            decodeURIComponent(storeActionCompleteMatch[1]),
            decodeURIComponent(storeActionCompleteMatch[2]),
            body,
          ),
        );
        return;
      }

      if (method === "GET" && path === "/pages") {
        sendJson(response, 200, {
          pages: listPages(service.config.dataDir).map((page) => pageSources.summarize(page)),
        });
        return;
      }
      if (method === "POST" && path === "/pages") {
        const body = await readJsonBody<CreatePageRequest>(request);
        if (typeof body.id === "string") {
          assertPagePrefixFree(
            body.id,
            service.listProjects().map((project) => project.prefix),
          );
        }
        sendJson(response, 201, await pageSources.create(body));
        return;
      }

      const sourcePageId = path.match(/^\/pages\/([^/]+)\/source$/)?.[1];
      if (method === "PATCH" && sourcePageId) {
        const body: unknown = await readJsonBody(request);
        if (typeof body !== "object" || body === null || Array.isArray(body)) {
          throw new StoreError(400, "source requires path: an absolute path or null");
        }
        const sourcePath = (body as { path?: unknown }).path;
        if (sourcePath !== null && typeof sourcePath !== "string") {
          throw new StoreError(400, "source requires path: an absolute path or null");
        }
        sendJson(
          response,
          200,
          await pageSources.bind(decodeURIComponent(sourcePageId), sourcePath),
        );
        return;
      }

      const pageId = path.match(/^\/pages\/([^/]+)$/)?.[1];
      if (method === "DELETE" && pageId) {
        const id = decodeURIComponent(pageId);
        await pageSources.remove(id, (dataDir) =>
          storeAgent.deletePage(id, () => {
            pageEvents.closePage(id);
            removePageDir(dataDir, id);
          }),
        );
        sendJson(response, 200, { deleted: true, id });
        return;
      }

      const pageFileMatch = path.match(/^\/pages\/([^/]+)\/files\/(.+)$/);
      if (method === "GET" && pageFileMatch?.[1] && pageFileMatch[2]) {
        let file: ReturnType<typeof resolvePageFile>;
        try {
          file = resolvePageFile(
            service.config.dataDir,
            decodeURIComponent(pageFileMatch[1]),
            pageFileMatch[2]
              .split("/")
              .map((segment) => decodeURIComponent(segment))
              .join("/"),
          );
        } catch (error) {
          if (error instanceof URIError) throw new StoreError(404, "Page file not found");
          throw error;
        }
        response.writeHead(200, {
          "content-type": file.contentType,
          "content-length": String(file.size),
          "cache-control": "no-store",
        });
        const stream = createReadStream(file.path);
        stream.on("error", () => response.destroy());
        stream.pipe(response);
        return;
      }

      const pageEventsId = path.match(/^\/pages\/([^/]+)\/events$/)?.[1];
      if (method === "GET" && pageEventsId) {
        if (!acceptsEventStream(request)) {
          sendError(response, 406, "This route serves text/event-stream only");
          return;
        }
        // A reconnecting EventSource repeats the original URL; its Last-Event-ID wins.
        const since = request.headers["last-event-id"] ?? url.searchParams.get("since");
        const eventsPageId = decodeURIComponent(pageEventsId);
        await pageEvents.open(
          eventsPageId,
          typeof since === "string" ? parseQueryInteger(since, "since") : null,
          request,
          response,
        );
        void storeAgent
          .status(`page:${eventsPageId}`)
          .then((status) => pageEvents.broadcast(eventsPageId, "agent", status))
          .catch(() => undefined);
        return;
      }

      const storeAgentSendId = path.match(/^\/stores\/([^/]+)\/agent\/send$/)?.[1];
      if (method === "POST" && storeAgentSendId) {
        const body = await readJsonBody<{ message?: unknown; userGesture?: unknown }>(request);
        sendJson(
          response,
          200,
          await storeAgent.deliverChat(
            decodeURIComponent(storeAgentSendId),
            parseAgentMessage(body.message),
            body.userGesture === true,
          ),
        );
        return;
      }

      const storeAgentMessagesId = path.match(/^\/stores\/([^/]+)\/agent\/messages$/)?.[1];
      if (method === "GET" && storeAgentMessagesId) {
        const from = url.searchParams.get("from");
        const limit = url.searchParams.get("limit");
        const pageSize = limit === null ? 50 : parseQueryInteger(limit, "limit");
        if (pageSize < 1 || pageSize > 100) {
          throw new StoreError(400, "limit must be an integer from 1 to 100");
        }
        sendJson(
          response,
          200,
          await storeAgent.messages(decodeURIComponent(storeAgentMessagesId), {
            ...(from === null ? {} : { from: parseQueryInteger(from, "from") }),
            limit: pageSize,
          }),
        );
        return;
      }

      const storeAgentStatusId = path.match(/^\/stores\/([^/]+)\/agent\/status$/)?.[1];
      if (method === "GET" && storeAgentStatusId) {
        sendJson(response, 200, await storeAgent.status(decodeURIComponent(storeAgentStatusId)));
        return;
      }

      logEvent("http.route.not_found", {
        level: "warn",
        method,
        path,
        message: `Route not found: ${method} ${path}`,
      });
      sendError(response, 404, `Route not found: ${method} ${path}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errorMessage = message;
      const sendOutcome = sendErrorOutcome(error);
      if (sendOutcome) sendErrors.set(response, sendOutcome);
      const lifecycle = lifecycleErrorReceipt(error);
      if (lifecycle) lifecycleErrors.set(response, lifecycle);
      if (error instanceof SessionLifecycleError) {
        failRequest(response, error.statusCode, message, {
          method,
          path,
          payload: { error: message, ...error.payload },
        });
        return;
      }
      if (error instanceof RestoreOperationError) {
        if (!response.destroyed) {
          failRequest(response, error.statusCode, message, {
            method,
            path,
            payload: { error: message, code: error.code },
          });
        }
        return;
      }
      if (error instanceof AutoPingError) {
        failRequest(response, error.status, message, {
          method,
          path,
          payload: { error: { code: error.code, message } },
        });
        return;
      }
      if (error instanceof PreflightPreviewError) {
        failRequest(response, error.statusCode, message, {
          method,
          path,
          payload: {
            error: message,
            preflightBatchId: error.preflightBatchId,
            preflightTokenUsageView: error.preflightTokenUsageView,
          },
        });
        return;
      }
      if (error instanceof RateLimitClearError) {
        failRequest(response, error.statusCode, message, {
          method,
          path,
          payload: { error: message, resetAt: error.resetAt },
        });
        return;
      }
      if (error instanceof AuthorizationCooldownError || error instanceof SessionRateLimitedError) {
        failRequest(response, error.statusCode, message, {
          method,
          path,
          payload: error.payload,
        });
        return;
      }
      if (
        error instanceof AuthorizationError ||
        error instanceof AgentReasoningEffortError ||
        error instanceof AgentModelError ||
        error instanceof SessionResourceNotFoundError ||
        error instanceof SessionBranchRenameError ||
        error instanceof InvalidClearPortError ||
        error instanceof InvalidConfigPathError ||
        error instanceof InvalidSourceReplyInputError ||
        error instanceof TelegramDefaultSourceError ||
        error instanceof InvalidSessionMemoryInputError ||
        error instanceof InvalidSessionSubscriptionInputError ||
        error instanceof InvalidWakeRequestError ||
        error instanceof InvalidJsonBodyError ||
        error instanceof InvalidIdempotencyKeyError ||
        error instanceof WakeTargetMissingError ||
        error instanceof WakeDispatchConflictError ||
        error instanceof SessionAdmissionDeniedError ||
        error instanceof BacklogTakeConflictError ||
        error instanceof SessionNotReopenableError ||
        error instanceof QueueDeliveryInFlightError ||
        error instanceof AgentExitedBeforeSendError ||
        error instanceof SessionStartingError ||
        error instanceof SessionEndedError ||
        error instanceof ForeignAgentProcessError ||
        error instanceof LaunchPromptPendingError ||
        error instanceof SidecarProbeUnresponsiveError ||
        error instanceof StoreError
      ) {
        failRequest(response, error.statusCode, message, { method, path });
        return;
      }
      if (
        error instanceof SidecarPortConflictError ||
        error instanceof NativePromptActiveError ||
        error instanceof OpenPrActionRequiredError ||
        error instanceof GithubPrCheckUnavailableError ||
        error instanceof SessionNotRestorableError ||
        error instanceof HandoffTargetNotStalledError ||
        error instanceof SpawnBatchConflictError ||
        error instanceof IdempotencyKeyConflictError ||
        error instanceof PrAlertOwnerRequestError ||
        error instanceof TaskError
      ) {
        failRequest(response, error.statusCode, message, {
          method,
          path,
          payload: error.payload,
        });
        return;
      }
      if (error instanceof TodoOpenWorkError) {
        failRequest(response, error.statusCode, message, {
          method,
          path,
          payload: {
            code: error.code,
            sessions: error.sessions,
            error: error.message,
          },
        });
        return;
      }
      if (error instanceof TodoEmptyLedgerError) {
        failRequest(response, error.statusCode, message, {
          method,
          path,
          payload: {
            code: error.code,
            ...(error.sessionIds.length === 1
              ? { sessionId: error.sessionIds[0] }
              : { sessionIds: error.sessionIds }),
            error: error.message,
          },
        });
        return;
      }
      if (error instanceof WorkSnapshotRequiredError) {
        failRequest(response, error.statusCode, message, {
          method,
          path,
          payload: {
            code: error.code,
            ...(error.sessionIds.length === 1
              ? { sessionId: error.sessionIds[0] }
              : { sessionIds: error.sessionIds }),
            required: error.required,
            error: error.message,
          },
        });
        return;
      }
      if (error instanceof SnapshotTooLargeError) {
        failRequest(response, error.statusCode, message, {
          method,
          path,
          payload: {
            code: error.code,
            limitBytes: error.limitBytes,
            actualBytes: error.actualBytes,
            error: error.message,
          },
        });
        return;
      }
      if (error instanceof CloseoutCorruptError) {
        failRequest(response, error.statusCode, message, {
          method,
          path,
          payload: { code: error.code, sessionId: error.sessionId, error: error.message },
        });
        return;
      }
      if (error instanceof SnapshotCorruptError) {
        failRequest(response, error.statusCode, message, {
          method,
          path,
          payload: {
            code: error.code,
            sessionId: error.sessionId,
            version: error.version,
            error: error.message,
          },
        });
        return;
      }
      if (error instanceof InvalidSnapshotRequestError || error instanceof SnapshotConflictError) {
        failRequest(response, error.statusCode, message, {
          method,
          path,
          payload: { code: error.code, error: error.message },
        });
        return;
      }
      if (error instanceof ConsentRejectedError && error.reason === "policy-unavailable") {
        failRequest(response, 503, message, {
          method,
          path,
          payload: {
            code: "consent_policy_unavailable",
            reason: error.reason,
            error: `Interface approval policy unavailable: ${error.message}. Retry the answer.`,
          },
        });
        return;
      }
      if (error instanceof ConsentRejectedError) {
        failRequest(response, 409, message, {
          method,
          path,
          payload: { code: "request_superseded", reason: error.reason, error: error.message },
        });
        return;
      }
      if (
        error instanceof TaskStatusError ||
        error instanceof InvalidTodoRequestError ||
        error instanceof RequestSupersededError ||
        error instanceof InvalidRequestAnswerError
      ) {
        failRequest(response, error.statusCode, message, {
          method,
          path,
          payload: {
            code: error.code,
            ...(error instanceof RequestSupersededError ? { reason: error.reason } : {}),
            error: error.message,
          },
        });
        return;
      }
      if (error instanceof TodoTransitionConflictError) {
        failRequest(response, error.statusCode, message, {
          method,
          path,
          payload: {
            code: error.code,
            sessionId: error.sessionId,
            itemId: error.itemId,
            error: error.message,
          },
        });
        return;
      }
      if (error instanceof TodoLedgerCorruptError) {
        failRequest(response, error.statusCode, message, {
          method,
          path,
          payload: {
            code: error.code,
            sessionId: error.sessionId,
            error: error.message,
            ...(error.line ? { line: error.line } : {}),
          },
        });
        return;
      }
      failRequest(response, 500, message, { method, path });
    } finally {
      const latencyMs = Math.round(performance.now() - startedAt);
      // Kept as `method && path` alone: the daemon-contract route walker reads any
      // other condition naming `method` as a route method predicate.
      if (method && path) {
        if (latencyMs > HTTP_REQUEST_SLOW_MS)
          logSpurEventUncollapsed(service.config.dataDir, {
            event: "http.request.slow",
            level: "warn",
            method,
            path,
            message: `${method} ${path} took ${latencyMs} ms`,
            // A handler that returns after the client left never sent a status.
            details: {
              durationMs: latencyMs,
              ...(response.headersSent ? { statusCode: response.statusCode } : {}),
            },
          });
      }
      try {
        if (method && path) {
          const record = buildUserActionRecord({
            method,
            path,
            origin,
            body: readParsedBody(request),
            statusCode: response.statusCode,
            ...(errorMessage ? { error: errorMessage } : {}),
            latencyMs,
            ...(typeof request.headers["x-spur-caller-session"] === "string"
              ? { callerSession: request.headers["x-spur-caller-session"] }
              : {}),
          });
          if (record) {
            appendUserAction(service.info().dataDir, record);
          }
        }
      } catch {
        // User-action logging must never block request handling.
      }
    }
  };
  const server = createServer((request, response) => {
    void handleRequest(request, response);
  });

  const closeServer = async (): Promise<void> => {
    // Open event streams never end on their own; end them so close() does not wait out the grace.
    clearInterval(agentStatusSampler);
    await pageSources.stop();
    sseHub.closeAll();
    await new Promise<void>((resolve) => {
      // server.closeAllConnections() destroys every tracked socket, including
      // in-flight requests, so a stuck handler can't block shutdown past the grace period.
      const forceTimer = setTimeout(() => server.closeAllConnections(), SHUTDOWN_GRACE_MS);
      server.close(() => {
        clearTimeout(forceTimer);
        resolve();
      });
    });
  };

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(service.config.server.port, service.config.server.host, () => {
        server.off("error", reject);
        resolve();
      });
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logEvent("daemon.startup.failed", {
      level: "error",
      message: `Spur daemon failed during startup: ${message}`,
    });
    service.dispose();
    autoPing.dispose();
    await closeServer();
    throw error;
  }

  pageSources.start();

  let driftedSessions: { id: string; project: string }[] = [];
  try {
    const {
      scanned,
      alive,
      drifted,
      driftedSessions: drifteds,
    } = await service.reconcileStoppedSessions();
    driftedSessions = drifteds;
    for (const { id, project } of drifteds) rebootRestoreProjects.set(id, project);
    logEvent("daemon.startup.reconciled", {
      level: "info",
      message: `Reconciled sessions at boot: scanned=${scanned}, alive=${alive}, drifted=${drifted}`,
      details: { scanned, alive, drifted },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logEvent("daemon.startup.reconcile.failed", {
      level: "warn",
      message: `Reconcile at boot failed: ${message}`,
    });
  }

  try {
    await startAutomation();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logEvent("daemon.startup.failed", {
      level: "error",
      message: `Spur daemon failed during startup: ${message}`,
    });
    service.dispose();
    autoPing.dispose();
    await closeServer();
    throw error;
  }

  try {
    const { enabled, cap, liveCount } = service.getAdmissionStartupSummary();
    const atOrOverCap = liveCount >= cap.global;
    logEvent("daemon.admission.startup", {
      level: atOrOverCap ? "warn" : "info",
      message: `Admission at boot: enabled=${enabled}, cap=${cap.global} (${cap.source}), live=${liveCount}`,
      details: {
        enabled,
        cap: cap.global,
        capSource: cap.source,
        live: liveCount,
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logEvent("daemon.admission.startup", {
      level: "warn",
      message: `Admission headroom check at boot failed: ${message}`,
    });
  }

  const memoryCeilingWarning = service.getMemoryCeilingWarning();
  if (memoryCeilingWarning) {
    const message = `Spur fleet cgroup ${memoryCeilingWarning.cgroupPath} has unlimited memory.max and systemd-oomd is absent`;
    logEvent("daemon.memory.unbounded", {
      level: "warn",
      message,
      details: memoryCeilingWarning,
    });
    runtimeLog("warn", writeStderr)(message);
  }

  ready = true;
  dispatcher.start();
  logEvent("daemon.started", {
    level: "info",
    message: `Spur daemon listening on ${service.config.server.host}:${service.config.server.port}`,
    details: {
      host: service.config.server.host,
      port: service.config.server.port,
    },
  });

  let shutdownPromise: Promise<void> | null = null;
  // Holder, not a later const: a signal during startup can run shutdown before the subscription.
  const projectConfigSubscription: { unsubscribe?: () => void } = {};
  const shutdown = (exitProcess: boolean): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shuttingDown = true;
    activeAutomation = null;
    shutdownPromise = (async () => {
      // No fast-forward reload starts after shutdown begins; an already running reload still
      // races shutdown (#1749).
      projectConfigSubscription.unsubscribe?.();
      ready = false;
      logEvent("daemon.stopping", {
        level: "info",
        message: "Stopping Spur daemon",
      });
      const deadline = Date.now() + SHUTDOWN_DEADLINE_MS;
      const remainingBudgetMs = (): number => Math.max(0, deadline - Date.now());
      // Every teardown await goes through here: a step that never settles costs its
      // slice of the budget and a warning, never the whole stop window.
      const awaitBounded = async (
        event: string,
        label: string,
        task: Promise<unknown>,
        timeoutMs = remainingBudgetMs(),
      ): Promise<void> => {
        try {
          await withTimeout(task, timeoutMs, `${label} timeout`);
        } catch (error) {
          logEvent(event, {
            level: "warn",
            message: `Shutdown step ${label} did not finish: ${
              error instanceof Error ? error.message : String(error)
            }`,
            details: { step: label, timeoutMs },
          });
        }
      };
      // Armed before the first await so a step that wedges inside its own bound still
      // ends the process well under the service manager's stop timeout.
      const disarmBackstop = exitProcess
        ? armShutdownBackstop(SHUTDOWN_FORCE_EXIT_MS, (activeResources) =>
            forceShutdownExit(() =>
              logEvent("daemon.shutdown.forced_exit", {
                level: "error",
                message: `Graceful shutdown did not finish within ${SHUTDOWN_FORCE_EXIT_MS}ms; exiting with active resources: ${JSON.stringify(
                  activeResources,
                )}`,
                details: { timeoutMs: SHUTDOWN_FORCE_EXIT_MS, activeResources },
              }),
            ),
          )
        : null;
      try {
        // dispose() clears every owned interval — attention monitor, 1s scheduled-wake
        // poll, sidecar reaper, session reaper, 2s dashboard tick — before the first
        // await, so no tick can re-enter teardown or hold the loop open behind it.
        // It also retires the per-session delivery loops, which park on their own
        // poll sleep and would otherwise keep typing into panes after shutdown.
        const dispatchStopped = dispatcher.stop();
        service.dispose();
        await awaitBounded("daemon.shutdown.dispatch_timeout", "dispatcher.stop", dispatchStopped);
        autoPing.dispose();
        const closePromise = closeServer();
        const sourceController = sources;
        if (sourceController) {
          await awaitBounded(
            "daemon.shutdown.sources_stop_timeout",
            "sources.stop",
            // SourceGroupController.stop() is sync-or-async by contract.
            Promise.resolve(sourceController.stop()),
          );
        }
        backlogs?.stop();
        runtimeLogs?.stop();
        const triggerController = triggers;
        if (triggerController) {
          await stopBounded(
            { stop: () => triggerController.stop({ drainAdmissions: true }) },
            remainingBudgetMs(),
            "triggers.stop",
            (message) => logEvent("daemon.shutdown.stop_timeout", { level: "warn", message }),
          );
        }
        if (sendAdmissions.size > 0) {
          logEvent("trigger.send.failed", {
            level: "warn",
            message: "Stopping with trigger updates that could not be persisted",
            details: {
              reason: "admission_not_persisted",
              count: [...sendAdmissions.values()].reduce(
                (count, staged) => count + staged.length,
                0,
              ),
            },
          });
        }
        await awaitBounded(
          "daemon.shutdown.spawn_drain_timeout",
          "settleBackgroundSpawns",
          service.settleBackgroundSpawns(),
          Math.min(BACKGROUND_SPAWN_DRAIN_TIMEOUT_MS, remainingBudgetMs()),
        );
        await awaitBounded("daemon.shutdown.server_close_timeout", "server.close", closePromise);
        flushEventLogCollapse(service.config.dataDir);
        logEvent("daemon.stopped", {
          level: "info",
          message: "Stopped Spur daemon",
        });
      } finally {
        // Reached even when a teardown step throws, so a failed cleanup costs the signal
        // path nothing: it still exits here instead of waiting out the backstop or
        // systemd's SIGKILL. Note the awaits above swallow their own failures by design —
        // awaitBounded and stopBounded log and continue, because a best-effort
        // teardown must not abandon the steps behind it. Only a synchronous throw
        // (dispose(), the sync stops) escapes, and only programmatic stop() sees it.
        //
        // Flushed here, last, rather than before dispose(): dispose() only clears the
        // owned intervals, it does not cancel or await an already in-flight
        // runGhPollCycle (e.g. the attention monitor's fire-and-forget call). That
        // call's own `finally` in gh.ts writes into pollCycleRuns whenever it settles,
        // which can happen during any of the awaits above (sources.stop,
        // settleBackgroundSpawns, server.close) or be skipped over entirely by an
        // uncaught synchronous throw from backlogs?.stop() / runtimeLogs?.stop() —
        // both unbounded, unlike the awaitBounded steps around them. A flush placed
        // before dispose() or mid-try misses that write; finally is the one place
        // guaranteed to run after every one of those paths. ghEventSinkDataDir is a
        // module-level value set once at startup and never cleared during teardown, so
        // the sink this flush writes through is still live here.
        flushGhPollCycles();
        disarmBackstop?.();
        if (exitProcess) {
          process.exit(0);
        }
      }
    })();
    return shutdownPromise;
  };

  // Registered with `on` (not `once`): a repeat SIGTERM/SIGINT arriving during the
  // in-flight shutdown must re-enter `shutdown` and get the same shared promise
  // rather than falling through to Node's default terminate-the-process action,
  // which would cut off connection drain / trigger stop mid-teardown. Only the
  // programmatic `stop()` path below removes these listeners.
  const onShutdownSignal = () => {
    void shutdown(true);
  };
  process.on("SIGINT", onShutdownSignal);
  process.on("SIGTERM", onShutdownSignal);

  // Run reboot-restore after shutdown handlers register so mass restore stays interruptible.
  try {
    await service.restoreRebootedSessions(driftedSessions);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logEvent("daemon.startup.reboot-restore.failed", {
      level: "warn",
      message: `Reboot restore at boot failed: ${message}`,
    });
  } finally {
    rebootRestoreProjects.clear();
  }

  // Fire-and-forget: the emitter is a background tick and must not wait on a reload. A queued
  // entry that reaches the gate after shutdown began does nothing.
  projectConfigSubscription.unsubscribe = service.projectConfigChanges.subscribe(
    ({ configPath, acknowledge }) => {
      void withReloadGate(async () => {
        if (shutdownPromise) return;
        acknowledge(await reloadChangedConfig(configPath, "fast-forward"));
      });
    },
  );

  return Object.assign(service, {
    async stop(): Promise<void> {
      process.off("SIGINT", onShutdownSignal);
      process.off("SIGTERM", onShutdownSignal);
      await shutdown(false);
    },
  });
}
