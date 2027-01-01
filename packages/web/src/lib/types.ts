import type { AgentName } from "./agents";
import type { StatusTone } from "../design/tone";

export type SpurSessionStatus =
  | "spawning"
  | "running"
  | "stopped"
  | "budget_limited"
  | "paused"
  | "errored"
  | "completed"
  | "killed";

export type SpurSessionState =
  | "working"
  | "waiting"
  | "completed"
  | "needs_input"
  | "rate_limited"
  | "stale"
  | "stopped"
  | "budget_limited"
  | "error"
  | "killed";

export interface BranchExistsResponse {
  exists: boolean;
  remote: boolean;
  checkedOutAt: string | null;
}

export type ProviderReasoningEffort =
  | "none"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max"
  | "ultra";

export interface AgentModel {
  id: string;
  label: string;
  isDefault?: boolean;
  reasoningEfforts?: ProviderReasoningEffort[];
}

export interface AgentModelsResponse {
  models: AgentModel[];
  defaultReasoningEfforts?: ProviderReasoningEffort[];
  reasoningError?: string;
}

// What a spawn would resolve to for this project+agent if the request named
// neither field. `model` is null when the agent has no configured or built-in
// default.
export interface SpawnDefaultsResponse {
  model: string | null;
  worktree: boolean;
  reasoningEffort?: ProviderReasoningEffort | null;
}

// Mirrors the GET /projects/cron DTOs in v2/src/types.ts.
export type CronDiskState = "same" | "changed" | "added" | "removed" | "unknown";

export type CronOwnerState =
  | { state: "loaded"; path: string; revision: string; changed: boolean }
  | { state: "invalid"; path: string; revision: string; error: string }
  | { state: "ambiguous"; failedFiles: CronFailedConfigFile[] }
  | { state: "project_removed" };

export interface CronFailedConfigFile {
  file: string;
  reason: "parse_error" | "unreadable";
  message: string;
}

export type CronActionEventName =
  | "trigger.spawn.completed"
  | "trigger.spawn.failed"
  | "trigger.spawn.suppressed"
  | "trigger.send.ignored";

export interface CronActionEvent {
  at: string;
  event: CronActionEventName;
  sessionId: string | null;
  message: string | null;
}

export interface CronSpawnBlockView {
  prompt: string;
  agent: AgentName | null;
  model: string | null;
  reasoningEffort: ProviderReasoningEffort | null;
  mode: string | null;
}

export interface CronTriggerView {
  triggerId: string;
  event: string;
  disk: CronDiskState;
  action: { kind: "spawn"; blocks: CronSpawnBlockView[] } | { kind: "send"; prompt: string | null };
  recentActions: CronActionEvent[];
}

export interface CronSourceView {
  sourceId: string;
  schedule: string;
  enabled: boolean;
  runOnStart: boolean;
  disk: CronDiskState;
  recentTicks: string[];
  triggers: CronTriggerView[];
}

export interface CronProjectView {
  projectId: string;
  projectName: string;
  owner: CronOwnerState;
  sources: CronSourceView[];
}

export interface CronJobsResponse {
  projects: CronProjectView[];
  eventsSince: string | null;
}

export type QuotaProvider = "claude" | "codex";

export interface QuotaWindow {
  label: string;
  usedPercent: number;
  remainingPercent: number;
  resetsAt: string | null;
}

export type QuotaErrorKind =
  | "no_credentials"
  | "expired"
  | "unauthorized"
  | "rate_limited"
  | "http_error"
  | "network_error"
  | "unparsable"
  | "pending";

interface QuotaSourceBase {
  provider: QuotaProvider;
  source: string;
  label: string;
  fetchedAt: string;
}

export type QuotaSourceResult =
  | (QuotaSourceBase & { status: "ok"; plan: string | null; windows: QuotaWindow[] })
  | (QuotaSourceBase & {
      status: "error";
      error: QuotaErrorKind;
      message: string;
      httpStatus: number | null;
    });

export interface TokenUsageTotals {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheReadInputTokens?: number;
  cacheWriteInputTokens?: number;
  reasoningOutputTokens?: number;
  cacheWrite5mInputTokens?: number;
  cacheWrite1hInputTokens?: number;
}

export type TokenUsageWindow = "today" | "7d" | "30d";

export interface TokenUsageBucket {
  sessionCount: number;
  totals: TokenUsageTotals;
}

export interface ModelTokenUsage extends TokenUsageBucket {
  model: string | null;
}

export interface ProviderTokenUsage extends TokenUsageBucket {
  provider: "claude" | "codex" | "cursor" | "opencode";
  byModel: ModelTokenUsage[];
}

export interface TokenUsageWindowSummary {
  window: TokenUsageWindow;
  since: string;
  byProvider: ProviderTokenUsage[];
}

export interface UsageReport {
  generatedAt: string;
  quotas: QuotaSourceResult[];
  tokens: TokenUsageWindowSummary[];
}

export interface CronJobEditBlock {
  prompt: string;
  agent: AgentName | null;
  model: string | null;
  reasoningEffort: ProviderReasoningEffort | null;
}

export interface CronJobEditUpdate {
  revision: string;
  schedule: string;
  blocks: CronJobEditBlock[];
  enabled?: boolean;
}

export interface CronJobEditDraft extends CronJobEditUpdate {
  projectId: string;
  sourceId: string;
  triggerId?: string;
  ownerPath: string;
  sourceTriggerIds: string[];
  enabled: boolean;
}

export interface CronJobEditResult extends CronJobEditDraft {
  saved: true;
  activation: "applied" | "failed";
}

export interface SpurServiceView {
  serviceId: string;
  status: "running" | "stopped" | "errored";
  state: "running" | "problem" | "stopped" | "error";
  command: string;
  cwd: string;
  lastActivityAt: string;
  runtimeAlive: boolean;
  port?: number;
}

export interface SpurSessionLink {
  label: string;
  url: string;
}

export interface SpurTagDefinition {
  name: string;
  description: string;
  color: string;
}

export type SpurSessionTitleSource = "manual" | "agent";

export type SpurSessionArtifactKind = "image" | "video" | "text" | "download";
export type SpurSessionArtifactOrigin = "intentional" | "automatic";

export type AuthProvider = "claude" | "codex";

export type AuthAccountStatus = "ready" | "sign_in_required" | "pending" | "error";

export interface AuthIdentity {
  email?: string;
  organizationName?: string;
  organizationId?: string;
  plan?: string;
  /** Last 4 characters of an API key. */
  keyHint?: string;
}

export interface AuthQuotaWindow {
  label: string;
  usedPercent: number;
  remainingPercent: number;
  resetsAt: string | null;
}

export interface AuthQuota {
  leftPercent: number;
  resetsAt: string | null;
  windows: AuthQuotaWindow[];
  fetchedAt: string;
}

export interface AuthAccountSummary {
  id: string;
  provider: AuthProvider;
  /** Provider identity of the signed-in credential; never a secret. */
  identity?: AuthIdentity;
  /** The one server-computed name every surface shows. */
  displayName: string;
  /** Cached quota; ready OAuth accounts only. */
  quota?: AuthQuota;
  createdAt: string;
  authenticated: boolean;
  status: AuthAccountStatus;
  /** True while a shared quota cooldown is active. */
  limited: boolean;
  /** ISO end of the cooldown; present only while cooling. */
  cooldownUntil?: string;
  credential?: "oauth" | "api_key";
}

export interface AuthPool {
  defaultAccountId: string | null;
  defaultGeneration: number;
  autoRotate: boolean;
}

export interface AuthAccountsResponse {
  accounts: AuthAccountSummary[];
  pools: Partial<Record<AuthProvider, AuthPool>>;
  hostIdentities?: Partial<Record<AuthProvider, { email: string; organizationId?: string }>>;
}

/** Daemon login state; `url`/`userCode`/`prompt` drive the sign-in step. */
export interface AuthLogin {
  accountId: string;
  status: "ready" | "sign-in-required" | "pending" | "failed" | "busy";
  method?: "oauth" | "device" | "browser" | "api_key" | "import";
  stage?: "authorize" | "submitted" | "verifying";
  errorCode?: AuthLoginErrorCode;
  url?: string;
  userCode?: string;
  prompt?: string;
  error?: string;
}

export type AuthLoginErrorCode =
  | "input_rejected"
  | "expired"
  | "key_rejected"
  | "code_rejected"
  | "provider_blocked"
  | "not_confirmed"
  | "identity"
  | "duplicate"
  | "failed";

/** One broken managed account or host login from GET /auth-alerts. */
interface AuthAlertBase {
  id: string;
  provider: AuthProvider;
  label: string;
  since: string;
}

export type AuthAlert =
  | (AuthAlertBase & { kind: "managed"; accountId: string; sessionsWaiting?: number })
  | (AuthAlertBase & { kind: "host" });

export interface AuthAlertsResponse {
  alerts: AuthAlert[];
}

export type TerminalLoginTarget =
  | { accountId: string; provider: AuthProvider }
  | { host: AuthProvider };

export type TerminalLoginReason =
  | "exited"
  | "timed_out"
  | "stopped"
  | "identity"
  | "duplicate"
  | "not_confirmed"
  | "failed"
  | "another_sign_in_pending"
  | "companion_unavailable";

/** Native-CLI sign-in running in a daemon tmux session; `id` equals `tmuxSession`. */
export interface TerminalLogin {
  id: string;
  target: TerminalLoginTarget;
  tmuxSession: string;
  status: "running" | "verifying" | "ready" | "not_signed_in";
  reason?: TerminalLoginReason;
  /** Display string of the native login command, from the daemon. */
  command: string;
}

/** Managed authorization binding of one session. */
export interface SpurSessionAuth {
  sessionId: string;
  provider: AuthProvider;
  mode: "auto" | "pinned";
  accountId: string | null;
  effectiveAccountId: string;
  generation: number;
}

/** One choice of a request question. */
export interface RequestOption {
  text: string;
  value: string;
  description?: string;
}

/** One question of a request; mirrors daemon RequestQuestionView. */
export interface RequestQuestion {
  question: string;
  options: RequestOption[];
  /** Artifact-relative ids. */
  images: string[];
  /** Size of each images entry, null once the artifact is gone. */
  imageBytes: (number | null)[];
  multiSelect?: true;
}

/** A stored answer to one question. */
export type RequestAnswerValue =
  | { kind: "option"; value: string }
  | { kind: "options"; values: string[] }
  | { kind: "text"; text: string };

/** The one pending request a needs_input session shows; mirrors daemon SessionRequestView. */
export type SessionRequest =
  | {
      kind: "question";
      id: string;
      askedAt: string;
      questions: RequestQuestion[];
      /** answers.length === current: the first unanswered question. */
      answers: RequestAnswerValue[];
      current: number;
    }
  | {
      kind: "menu";
      id: string;
      question: string;
      options: { text: string; index: number; description?: string }[];
    }
  | {
      kind: "consent";
      /** The consent challenge. */
      id: string;
      askedAt: string;
      summary: string;
      surfaces: string[];
      manifestArtifact: string;
      images: string[];
      /** Size of each images entry, null once the artifact is gone. */
      imageBytes: (number | null)[];
    };

/** POST /api/sessions/:id/answer bodies for a request. */
export type SessionRequestAnswer =
  | { menuId: string; optionIndex: number }
  | { requestId: string; questionIndex: number; value: string }
  | { requestId: string; questionIndex: number; values: string[] }
  | { requestId: string; questionIndex: number; text: string }
  | { challenge: string; decision: "approved" | "rejected" };

/** Open questions of a request: unanswered questions, or 1 for a menu or consent. */
export function pendingQuestionCount(request: SessionRequest | undefined): number {
  if (!request) return 0;
  return request.kind === "question" ? request.questions.length - request.answers.length : 1;
}

export interface SpurSessionArtifact {
  id: string;
  name: string;
  size: number;
  mimeType: string;
  kind: SpurSessionArtifactKind;
  origin: SpurSessionArtifactOrigin;
  addedByUser?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface SpurSessionWorkspaceAccess {
  items: Array<{
    label: string;
    kind: "copy" | "link";
    value: string;
  }>;
}

export interface SpurSidecarPort {
  id: string;
  env: string;
  port: number;
  listening: boolean | null;
}

// `tmuxSession` is the daemon's own name for the sidecar's pane — for a
// desk-shared sidecar that is the desk anchor's, not this session's, so it
// must never be reconstructed client-side.
export interface SpurSessionSidecarView {
  name: string;
  alive: boolean;
  /** Configured listening port URL with a current live launcher; independent of tmux liveness. */
  url?: string;
  ports?: SpurSidecarPort[];
  tmuxSession: string;
  /** Elapsed seconds since the recorded identity's process start; absent when unresolvable. */
  ageSeconds?: number;
  /** True once ageSeconds has reached the backend's sidecarGc.maxAgeWarnMinutes threshold. */
  ageWarn?: boolean;
  /** True when the sidecar's tmux session exists but its pane has exited
   * (remain-on-exit); absent otherwise. */
  deadPane?: boolean;
}

export interface SpurSidecarPortConflictCandidate {
  portId: string;
  env: string;
  port: number;
  owner?: string;
  reservedBy?: string;
  holder?: { pid: number; cwd: string | null };
  clearable?: boolean;
}

export interface SpurSidecarPortConflict {
  code: "sidecar_port_busy";
  sidecarName: string;
  candidates: SpurSidecarPortConflictCandidate[];
}

export type OpenPrAction = "leave_open" | "close";

export function isOpenPrAction(value: unknown): value is OpenPrAction {
  return value === "leave_open" || value === "close";
}

export interface OpenPrActionRequiredPayload {
  code: "open_pr_action_required";
  sessionId: string;
  pr: {
    number: number;
    title: string;
    url: string;
  };
}

export function isOpenPrActionRequiredPayload(
  value: unknown,
): value is OpenPrActionRequiredPayload {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  const pr = record["pr"];
  if (typeof pr !== "object" || pr === null || Array.isArray(pr)) {
    return false;
  }
  const prRecord = pr as Record<string, unknown>;
  return (
    record["code"] === "open_pr_action_required" &&
    typeof record["sessionId"] === "string" &&
    typeof prRecord["number"] === "number" &&
    typeof prRecord["title"] === "string" &&
    typeof prRecord["url"] === "string"
  );
}

export interface GithubPrCheckUnavailablePayload {
  code: "github_pr_check_unavailable";
  sessionId: string;
  pr: {
    number: number;
    repo: string;
    url: string;
  } | null;
  rateLimited: boolean;
}

export function isGithubPrCheckUnavailablePayload(
  value: unknown,
): value is GithubPrCheckUnavailablePayload {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (
    record["code"] !== "github_pr_check_unavailable" ||
    typeof record["sessionId"] !== "string" ||
    typeof record["rateLimited"] !== "boolean"
  ) {
    return false;
  }
  const pr = record["pr"];
  if (pr === null) {
    return true;
  }
  if (typeof pr !== "object" || Array.isArray(pr)) {
    return false;
  }
  const prRecord = pr as Record<string, unknown>;
  return (
    typeof prRecord["number"] === "number" &&
    typeof prRecord["repo"] === "string" &&
    typeof prRecord["url"] === "string"
  );
}

export interface TodoOpenWorkPayload {
  code: "todo_open_work";
  sessions: Array<{ sessionId: string; openItemIds: string[]; heldItemIds: string[] }>;
}

export function isTodoOpenWorkPayload(value: unknown): value is TodoOpenWorkPayload {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (record["code"] !== "todo_open_work" || !Array.isArray(record["sessions"])) {
    return false;
  }
  return record["sessions"].every((entry) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      return false;
    }
    const entryRecord = entry as Record<string, unknown>;
    return (
      typeof entryRecord["sessionId"] === "string" &&
      Array.isArray(entryRecord["openItemIds"]) &&
      entryRecord["openItemIds"].every((id) => typeof id === "string") &&
      Array.isArray(entryRecord["heldItemIds"]) &&
      entryRecord["heldItemIds"].every((id) => typeof id === "string")
    );
  });
}

export interface TodoLedgerEmptyPayload {
  code: "todo_ledger_empty";
}

export function isTodoLedgerEmptyPayload(value: unknown): value is TodoLedgerEmptyPayload {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return record["code"] === "todo_ledger_empty";
}

export interface SessionNotRestorablePayload {
  code: "session_not_restorable";
  sessionId: string;
  reason: string;
  availableActions: ("force_kill" | "respawn")[];
}

export function isSessionNotRestorablePayload(
  value: unknown,
): value is SessionNotRestorablePayload {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  const availableActions = record["availableActions"];
  return (
    record["code"] === "session_not_restorable" &&
    typeof record["sessionId"] === "string" &&
    typeof record["reason"] === "string" &&
    Array.isArray(availableActions) &&
    availableActions.every((item) => item === "force_kill" || item === "respawn")
  );
}

/** 409 from spawn, restore, reopen, respawn: every candidate account is in quota cooldown. */
export interface AccountCooldownPayload {
  code: "account_cooldown";
  error: string;
  provider: "claude" | "codex" | null;
  cooldownUntil: string | null;
}

/** 409 from send: the session is latched on a usage limit. */
export interface SessionRateLimitedPayload {
  code: "session_rate_limited";
  error: string;
  sessionId: string;
  resetAt: string | null;
}

export type QuotaBlockedPayload = AccountCooldownPayload | SessionRateLimitedPayload;

export function isQuotaBlockedPayload(value: unknown): value is QuotaBlockedPayload {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (typeof record["error"] !== "string") return false;
  if (record["code"] === "account_cooldown") {
    return record["cooldownUntil"] === null || typeof record["cooldownUntil"] === "string";
  }
  return (
    record["code"] === "session_rate_limited" &&
    typeof record["sessionId"] === "string" &&
    (record["resetAt"] === null || typeof record["resetAt"] === "string")
  );
}

/** The instant a quota-blocked payload names: cooldown end or session reset, when known. */
export function quotaBlockedUntil(payload: QuotaBlockedPayload): string | null {
  return payload.code === "account_cooldown" ? payload.cooldownUntil : payload.resetAt;
}

export interface SessionDeskMember {
  id: string;
  agent: AgentName;
  status: SpurSessionStatus;
  state: SpurSessionState;
  runtimeAlive: boolean;
}

export interface SessionWakeState {
  dueAt: string;
  message: string;
}

export interface SessionIntervalWakeState {
  nextDueAt: string;
  intervalMs: number;
  message: string;
  stopCondition: string;
}

export interface SessionDailyWakeState {
  dailyAt: string[];
  nextDueAt: string;
  message: string;
  stopCondition: string;
}
export type SpurSessionTokenUsageView =
  | {
      status: "available";
      inputTokens: number;
      outputTokens: number;
      totalTokens: number;
      cacheReadInputTokens?: number;
      cacheWriteInputTokens?: number;
      reasoningOutputTokens?: number;
      cacheWrite5mInputTokens?: number;
      cacheWrite1hInputTokens?: number;
      provider: "claude" | "codex" | "opencode" | "cursor";
      budget?: number;
      exhausted: boolean;
    }
  | {
      status: "waiting";
      provider: "claude" | "codex" | "opencode" | "cursor";
      budget?: number;
      exhausted: false;
    }
  | {
      status: "unavailable";
      budget?: number;
      exhausted: false;
      unenforced: boolean;
      provider: "cursor";
      reason: "structured_usage_unavailable";
    };

export type SpurPreflightTokenUsageView =
  | {
      status: "measured" | "partial";
      inputTokens: number;
      outputTokens: number;
      totalTokens: number;
      cacheReadInputTokens?: number;
      cacheWriteInputTokens?: number;
      reasoningOutputTokens?: number;
      cacheWrite5mInputTokens?: number;
      cacheWrite1hInputTokens?: number;
      attemptCount: number;
      unknownAttemptCount: number;
      providerIterationCount: number;
      byProvider: Partial<
        Record<"claude" | "codex" | "cursor" | "opencode", { totalTokens: number }>
      >;
    }
  | {
      status: "unknown" | "legacy_unknown";
      attemptCount: number;
      unknownAttemptCount: number;
      providerIterationCount: number;
    };

export interface SpurTokenBudgetView {
  overridden?: boolean;
  budget?: number;
  warnOnly?: boolean;
  knownTotalTokens: number;
  exhausted: boolean;
  enforced: boolean;
  reason?: "legacy_unknown" | "preflight_unknown" | "main_usage_unavailable";
}

export function isTokenBudgetBlocked(
  session: Pick<SpurSessionView, "tokenBudgetView" | "tokenUsageView">,
): boolean {
  const budget = session.tokenBudgetView;
  if (budget?.overridden) return false;
  if (budget) return budget.exhausted === true && budget.warnOnly !== true;
  return session.tokenUsageView?.exhausted === true;
}

export type SpurSidecarStopReport =
  | { outcome: "reaped" }
  | { outcome: "partial"; survivors: readonly number[]; unverifiedPorts?: readonly number[] }
  | { outcome: "nothing-to-stop" };

export type LifecycleAction = "complete" | "restore" | "reopen";
/** Daemon lifecycle operation, or a client-only transition held until a read confirms it. */
export type SessionTransition = LifecycleAction | "pause" | "kill";
export type LifecyclePhase = "pending" | "succeeded" | "failed";
export interface LifecycleOperation {
  operationId: string;
  action: LifecycleAction;
  phase: LifecyclePhase;
  targetIds: string[];
  outcomes: { sessionId: string; phase: "succeeded" | "failed" }[];
}
export interface SessionLifecycleSnapshot {
  instanceId: string;
  revision: number;
  operation: LifecycleOperation | null;
}

export interface SpurSessionView {
  lifecycle: SessionLifecycleSnapshot;
  lifecyclePending?: SessionTransition;
  recoveryRestriction?: SessionNotRestorablePayload;
  id: string;
  project: string;
  agent: AgentName;
  model?: string;
  reasoningEffort?: ProviderReasoningEffort;
  prompt: string;
  taskMatches?: boolean;
  taskMatchQuery?: string;
  bootstrapTask?: boolean;
  requestNeedsDetail?: boolean;
  originalTaskPrompt?: string;
  startupAttachmentIds?: string[];
  branch: string;
  worktree: boolean;
  tmuxSession: string | null;
  status: SpurSessionStatus;
  state: SpurSessionState;
  hasUnseenAttention?: boolean;
  request?: SessionRequest;
  createdAt: string;
  updatedAt: string;
  lastOpenedAt?: string;
  lastActivityAt: string;
  runtimeAlive: boolean;
  coldPromptAvailable?: true;
  workspaceExists: boolean;
  worktreePath: string;
  services?: SpurServiceView[];
  queuedMessages?: {
    messages: string[];
    awaitingPrompt: boolean;
    pipelineMessages?: string[];
    coldInputPending?: true;
    coldInputUnconfirmed?: true;
  };
  /** Set while the agent has not confirmed the last prompt; sends are held. */
  submitUnconfirmedAt?: string;
  submitInputUnknown?: true;
  queuedMessageTyped?: { message: string; typedAt: string };
  /** A send the agent never confirmed after its retry; shown until retried or dismissed. */
  submitFailedMessage?: { message: string; at: string };
  scheduledWake?: SessionWakeState;
  intervalWake?: SessionIntervalWakeState;
  dailyWake?: SessionDailyWakeState;
  artifacts?: SpurSessionArtifact[];
  /** True only when a nested-artifact budget cut the daemon's walk short. */
  artifactsTruncated?: boolean;
  sidecars?: SpurSessionSidecarView[];
  runningSidecarNames?: string[];
  slots?: {
    title?: string;
    titleSource?: SpurSessionTitleSource;
    links: SpurSessionLink[];
    tags?: string[];
  };
  hasServiceIssues?: boolean;
  workspaceAccess?: SpurSessionWorkspaceAccess;
  // The workspace (shared worktree) this session lives in; equals its own id
  // when it shares with nobody. `deskId` is the legacy alias for the same
  // fact, still sent for one release.
  workspaceId?: string;
  deskId?: string;
  deskGroupMembers?: SessionDeskMember[];
  auth?: SpurSessionAuth;
  error?: string;
  selfDestruct?: {
    enabled: boolean;
    conditions?: string;
  };
  tokenUsageView?: SpurSessionTokenUsageView;
  preflightTokenUsageView?: SpurPreflightTokenUsageView;
  tokenBudgetView?: SpurTokenBudgetView;
}

/** `POST /sessions/:id/sidecars/:name/stop`'s response: the session view
 * plus the real stop outcome (`sidecarStop`), never claiming a clean reap
 * when survivors were left behind. */
export type SpurSidecarStopResponse = SpurSessionView & { sidecarStop: SpurSidecarStopReport };

// Mirrors v2/src/types.ts UpdateSessionSlotsResponse — the daemon's reply to
// POST /sessions/:id/slots.
export interface SpurUpdateSessionSlotsResponse extends SpurSessionView {
  slotUpdate: {
    titleResult: "updated" | "cleared" | "unchanged" | "blocked";
    message?: string;
  };
}

export type SpurTodoActor =
  | { kind: "agent"; agent: AgentName; sessionId: string }
  | { kind: "human"; origin: "cli" | "ui" | "mcp" | "telegram" }
  | { kind: "system"; source: "spawn" | "legacy_migration" | "handoff" };

export interface SpurTodoHistoryEvent {
  eventId: string;
  type: "item_added" | "item_completed" | "item_cancelled" | "item_held" | "item_resumed";
  at: string;
  actor: SpurTodoActor;
  reason?: string;
  blocker?: { kind: "external" } | { kind: "human"; requiredAction: string };
}

export interface SpurTodoHandoffRef {
  sessionId: string;
  itemId: string;
}

export interface SpurTodoProjection {
  revision: string;
  status: "active" | "held" | "resolved";
  counts: { total: number; open: number; held: number; completed: number; cancelled: number };
  items: Array<{
    id: string;
    text: string;
    status: "open" | "held" | "completed" | "cancelled";
    added: { reason: string; actor: SpurTodoActor; at: string };
    handoffFrom?: SpurTodoHandoffRef;
    handoffTo?: SpurTodoHandoffRef;
    latestTransition?: {
      type: "completed" | "cancelled" | "held" | "resumed";
      reason?: string;
      blocker?: { kind: "external" } | { kind: "human"; requiredAction: string };
      actor: SpurTodoActor;
      at: string;
    };
    history: SpurTodoHistoryEvent[];
  }>;
  finishOverrides: Array<{
    eventId: string;
    type: "finish_override_recorded";
    reason: string;
    unfinishedItemIds: string[];
    actor: SpurTodoActor;
    at: string;
  }>;
}

function todoRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function todoActor(value: unknown): value is SpurTodoActor {
  if (!todoRecord(value)) return false;
  if (value.kind === "agent") {
    return (
      (value.agent === "claude" ||
        value.agent === "codex" ||
        value.agent === "cursor" ||
        value.agent === "opencode") &&
      typeof value.sessionId === "string"
    );
  }
  if (value.kind === "human")
    return (
      value.origin === "cli" ||
      value.origin === "ui" ||
      value.origin === "mcp" ||
      value.origin === "telegram"
    );
  return (
    value.kind === "system" &&
    (value.source === "spawn" || value.source === "legacy_migration" || value.source === "handoff")
  );
}

function todoBlocker(value: unknown): boolean {
  if (!todoRecord(value)) return false;
  return (
    value.kind === "external" ||
    (value.kind === "human" && typeof value.requiredAction === "string")
  );
}

function todoOptionalTransition(value: unknown): boolean {
  if (value === undefined) return true;
  return (
    todoRecord(value) &&
    (value.type === "completed" ||
      value.type === "cancelled" ||
      value.type === "held" ||
      value.type === "resumed") &&
    (value.reason === undefined || typeof value.reason === "string") &&
    (value.blocker === undefined || todoBlocker(value.blocker)) &&
    todoActor(value.actor) &&
    typeof value.at === "string"
  );
}

function todoOptionalHandoffRef(value: unknown): boolean {
  if (value === undefined) return true;
  return (
    todoRecord(value) && typeof value.sessionId === "string" && typeof value.itemId === "string"
  );
}

export function isSpurTodoProjection(value: unknown): value is SpurTodoProjection {
  if (!todoRecord(value) || !todoRecord(value.counts)) return false;
  const counts = value.counts;
  const countKeys = ["total", "open", "held", "completed", "cancelled"] as const;
  if (countKeys.some((key) => !Number.isInteger(counts[key]) || Number(counts[key]) < 0)) {
    return false;
  }
  if (
    typeof value.revision !== "string" ||
    (value.status !== "active" && value.status !== "held" && value.status !== "resolved") ||
    !Array.isArray(value.items) ||
    !Array.isArray(value.finishOverrides)
  ) {
    return false;
  }
  const itemsValid = value.items.every(
    (item) =>
      todoRecord(item) &&
      typeof item.id === "string" &&
      typeof item.text === "string" &&
      (item.status === "open" ||
        item.status === "held" ||
        item.status === "completed" ||
        item.status === "cancelled") &&
      todoRecord(item.added) &&
      typeof item.added.reason === "string" &&
      typeof item.added.at === "string" &&
      todoActor(item.added.actor) &&
      todoOptionalTransition(item.latestTransition) &&
      todoOptionalHandoffRef(item.handoffFrom) &&
      todoOptionalHandoffRef(item.handoffTo) &&
      Array.isArray(item.history) &&
      item.history.every(
        (event) =>
          todoRecord(event) &&
          typeof event.eventId === "string" &&
          (event.type === "item_added" ||
            event.type === "item_completed" ||
            event.type === "item_cancelled" ||
            event.type === "item_held" ||
            event.type === "item_resumed") &&
          typeof event.at === "string" &&
          (event.reason === undefined || typeof event.reason === "string") &&
          (event.blocker === undefined || todoBlocker(event.blocker)) &&
          todoActor(event.actor),
      ),
  );
  return (
    itemsValid &&
    value.finishOverrides.every(
      (event) =>
        todoRecord(event) &&
        typeof event.eventId === "string" &&
        event.type === "finish_override_recorded" &&
        typeof event.reason === "string" &&
        Array.isArray(event.unfinishedItemIds) &&
        event.unfinishedItemIds.every((itemId) => typeof itemId === "string") &&
        typeof event.at === "string" &&
        todoActor(event.actor),
    )
  );
}

export interface AutoPingMuteItem {
  subject: string;
  kind: string;
  label: string;
  changeKey?: string;
}

export interface AutoPingMute {
  suppressionId: string;
  mode: "until_change" | "for" | "forever";
  items: AutoPingMuteItem[];
  reason?: string;
  createdAt: string;
  expiresAt?: string;
  endedAt?: string;
  endReason?: "resumed" | "changed" | "expired" | "route_removed";
}

export interface AutoPingMuteProjection {
  records: AutoPingMute[];
  history: AutoPingMute[];
}

function isAutoPingMute(value: unknown): value is AutoPingMute {
  return (
    todoRecord(value) &&
    typeof value.suppressionId === "string" &&
    (value.mode === "until_change" || value.mode === "for" || value.mode === "forever") &&
    Array.isArray(value.items) &&
    value.items.every(
      (item) =>
        todoRecord(item) &&
        typeof item.subject === "string" &&
        typeof item.kind === "string" &&
        typeof item.label === "string",
    ) &&
    typeof value.createdAt === "string" &&
    (value.reason === undefined || typeof value.reason === "string") &&
    (value.expiresAt === undefined || typeof value.expiresAt === "string") &&
    (value.endedAt === undefined || typeof value.endedAt === "string") &&
    (value.endReason === undefined ||
      value.endReason === "resumed" ||
      value.endReason === "changed" ||
      value.endReason === "expired" ||
      value.endReason === "route_removed")
  );
}

export function isAutoPingMuteProjection(value: unknown): value is AutoPingMuteProjection {
  return (
    todoRecord(value) &&
    Array.isArray(value.records) &&
    value.records.every(isAutoPingMute) &&
    Array.isArray(value.history) &&
    value.history.every(isAutoPingMute)
  );
}

export interface SessionModeInfo {
  skill: string;
  default?: boolean;
}

export interface ProjectInfo {
  id: string;
  name: string;
  configured: boolean;
  prefix: string;
  path: string;
  kind?: "project" | "shepherd";
  modes?: Record<string, SessionModeInfo>;
}

export interface CreateProjectRequest {
  displayName: string;
  prefix: string;
  path?: string;
  createMissing?: boolean;
}

export interface CreateProjectResponse {
  id: string;
  entry: ProjectInfo;
  projects: ProjectInfo[];
}

export interface UpdateProjectRequest {
  displayName: string;
  prefix: string;
  path: string;
}

export interface UpdateProjectResponse {
  id: string;
  entry: ProjectInfo;
  projects: ProjectInfo[];
}

export interface DeleteProjectResponse {
  removedKind: "configured" | "unconfigured";
  projects: ProjectInfo[];
}

export type AgentSuggestionKind = "command" | "skill" | "agent";

export interface AgentSuggestionEntry {
  id: string;
  label: string;
  insertText: string;
  detail: string;
  source: "built-in" | "project" | "user" | "plugin" | "session";
  kind: AgentSuggestionKind;
}

export interface AgentSuggestionsResponse {
  agent: AgentName;
  commands: AgentSuggestionEntry[];
  skills: AgentSuggestionEntry[];
  agents: AgentSuggestionEntry[];
}

export interface SpurSessionsResponse {
  lifecycleInstanceId: string;
  sessions: SpurSessionView[];
  nextCursor?: string | null;
  historyRevision?: string;
  projects?: ProjectInfo[];
  backlog?: AvailableBacklogItem[];
  daemonAlive?: boolean;
}

export type BacklogProviderId = "jira";

export interface AvailableBacklogItem {
  provider: BacklogProviderId;
  projectId: string;
  backlogId: string;
  externalId: string;
  key: string;
  title: string;
  url: string;
  fetchedAt: string;
  position: number;
}

export type AttentionLevel =
  | "error"
  | "rate_limited"
  | "respond"
  | "working"
  | "pending"
  | "completed"
  | "stopped"
  | "done";

export const ATTENTION_ZONE_ORDER: AttentionLevel[] = [
  "error",
  "rate_limited",
  "respond",
  "working",
  "pending",
  "completed",
  "stopped",
  "done",
];

export interface AttentionLaneMeta {
  label: string;
  tone: StatusTone;
}

// Single source of truth for lane label/tone pairs — shared by the
// AttentionZone section header and the Filters modal Status section so
// renaming or recoloring a lane can't leave the two views disagreeing.
export const ATTENTION_LANE_META: Record<AttentionLevel, AttentionLaneMeta> = {
  error: { label: "Errors", tone: "error" },
  rate_limited: { label: "Rate Limited", tone: "attention" },
  respond: { label: "Needs Input", tone: "error" },
  working: { label: "Working", tone: "working" },
  pending: { label: "Waiting", tone: "attention" },
  completed: { label: "Completed", tone: "ready" },
  stopped: { label: "Stopped", tone: "inactive" },
  done: { label: "Closed", tone: "inactive" },
};

export function worstAttentionLevel(levels: readonly AttentionLevel[]): AttentionLevel {
  let bestRank = ATTENTION_ZONE_ORDER.length;
  let result: AttentionLevel = "done";
  for (const level of levels) {
    const rank = ATTENTION_ZONE_ORDER.indexOf(level);
    if (rank !== -1 && rank < bestRank) {
      bestRank = rank;
      result = level;
    }
  }
  return result;
}

export interface DashboardRunningSidecar {
  name: string;
  url?: string;
  /** Elapsed seconds since the recorded identity's process start; absent when unresolvable. */
  ageSeconds?: number;
  /** True once ageSeconds has reached the backend's sidecarGc.maxAgeWarnMinutes threshold. */
  ageWarn?: boolean;
}

export interface DashboardSession {
  lifecycle?: SessionLifecycleSnapshot;
  lifecyclePending?: SessionTransition;
  recoveryRestriction?: SessionNotRestorablePayload;
  id: string;
  projectId: string;
  projectName: string;
  agent: AgentName;
  model?: string;
  reasoningEffort?: ProviderReasoningEffort;
  title: string | null;
  prompt: string;
  taskMatches?: boolean;
  taskMatchQuery?: string;
  bootstrapTask?: boolean;
  requestNeedsDetail?: boolean;
  originalTaskPrompt: string | null;
  startupAttachmentIds: string[];
  branch: string | null;
  worktree: boolean;
  tmuxSession: string | null;
  status: SpurSessionStatus;
  state: SpurSessionState;
  hasUnseenAttention?: boolean;
  request?: SessionRequest;
  createdAt: string;
  updatedAt: string;
  lastOpenedAt?: string;
  lastActivityAt: string;
  runtimeAlive: boolean;
  workspaceExists: boolean;
  worktreePath: string;
  services: SpurServiceView[];
  coldPromptAvailable?: true;
  artifacts: SpurSessionArtifact[];
  /** True only when a nested-artifact budget cut the daemon's walk short. */
  artifactsTruncated?: boolean;
  queuedMessages: {
    messages: string[];
    awaitingPrompt: boolean;
    pipelineMessages?: string[];
    coldInputPending?: true;
    coldInputUnconfirmed?: true;
  };
  submitUnconfirmedAt?: string;
  submitInputUnknown?: true;
  queuedMessageTyped?: { message: string; typedAt: string };
  submitFailedMessage?: { message: string; at: string };
  scheduledWake?: SessionWakeState;
  intervalWake?: SessionIntervalWakeState;
  dailyWake?: SessionDailyWakeState;
  sidecars: SpurSessionSidecarView[];
  runningSidecars: DashboardRunningSidecar[];
  links: SpurSessionLink[];
  tags: string[];
  hasServiceIssues: boolean;
  workspaceAccess?: SpurSessionWorkspaceAccess;
  deskId?: string;
  deskKey: string;
  deskGroupMembers?: SessionDeskMember[];
  auth?: SpurSessionAuth;
  error?: string;
  selfDestruct?: {
    enabled: boolean;
    conditions?: string;
  };
  tokenUsageView?: SpurSessionTokenUsageView;
  preflightTokenUsageView?: SpurPreflightTokenUsageView;
  tokenBudgetView?: SpurTokenBudgetView;
}

export interface SpawnOverrides {
  worktree?: boolean;
  defaultBranch?: string;
}

export type WorkspaceMode = "worktree" | "shared";

export function sessionDeskKey(session: Pick<SpurSessionView, "workspaceId" | "deskId" | "id">) {
  return session.workspaceId?.trim() || session.deskId?.trim() || session.id;
}

export function toDashboardSession(
  session: SpurSessionView,
  projectName = session.project,
): DashboardSession {
  const links = session.slots?.links ?? [];
  const runningSidecarNames = [
    ...new Set([
      ...(session.runningSidecarNames ?? []),
      ...(session.sidecars ?? []).filter((sc) => sc.url).map((sc) => sc.name),
    ]),
  ];
  const sidecarViewsByName = new Map((session.sidecars ?? []).map((sc) => [sc.name, sc]));
  const runningSidecars = runningSidecarNames.map((name) => {
    const view = sidecarViewsByName.get(name);
    return {
      name,
      ...(view?.url ? { url: view.url } : {}),
      ...(view?.ageSeconds !== undefined ? { ageSeconds: view.ageSeconds } : {}),
      ...(view?.ageWarn !== undefined ? { ageWarn: view.ageWarn } : {}),
    };
  });
  const tags = session.slots?.tags ?? [];
  const queuedMessages = {
    messages: session.queuedMessages?.messages ?? [],
    awaitingPrompt: session.queuedMessages?.awaitingPrompt ?? false,
    ...(session.queuedMessages?.coldInputPending ? { coldInputPending: true as const } : {}),
    ...(session.queuedMessages?.coldInputUnconfirmed
      ? { coldInputUnconfirmed: true as const }
      : {}),
    ...(session.queuedMessages?.pipelineMessages !== undefined
      ? { pipelineMessages: session.queuedMessages.pipelineMessages }
      : {}),
  };
  return {
    id: session.id,
    lifecycle: session.lifecycle,
    lifecyclePending: session.lifecyclePending,
    ...(session.recoveryRestriction ? { recoveryRestriction: session.recoveryRestriction } : {}),
    projectId: session.project,
    projectName,
    agent: session.agent,
    ...(session.model !== undefined ? { model: session.model } : {}),
    ...(session.reasoningEffort !== undefined ? { reasoningEffort: session.reasoningEffort } : {}),
    title: session.slots?.title?.trim() || null,
    prompt: session.prompt,
    taskMatches: session.taskMatches,
    taskMatchQuery: session.taskMatchQuery,
    bootstrapTask: session.bootstrapTask,
    requestNeedsDetail: session.requestNeedsDetail,
    originalTaskPrompt: session.originalTaskPrompt?.trim() || null,
    startupAttachmentIds: session.startupAttachmentIds ?? [],
    branch: session.branch?.trim() || null,
    worktree: session.worktree,
    tmuxSession: session.tmuxSession ?? null,
    status: session.status,
    state: session.state,
    hasUnseenAttention: session.hasUnseenAttention,
    ...(session.request ? { request: session.request } : {}),
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    lastOpenedAt: session.lastOpenedAt,
    lastActivityAt: session.lastActivityAt,
    runtimeAlive: session.runtimeAlive,
    ...(session.coldPromptAvailable ? { coldPromptAvailable: true as const } : {}),
    workspaceExists: session.workspaceExists,
    worktreePath: session.worktreePath,
    services: session.services ?? [],
    artifacts: session.artifacts ?? [],
    ...(session.artifactsTruncated ? { artifactsTruncated: true } : {}),
    queuedMessages,
    ...(session.submitUnconfirmedAt ? { submitUnconfirmedAt: session.submitUnconfirmedAt } : {}),
    ...(session.submitInputUnknown === true ? { submitInputUnknown: true } : {}),
    ...(session.queuedMessageTyped ? { queuedMessageTyped: session.queuedMessageTyped } : {}),
    ...(session.submitFailedMessage ? { submitFailedMessage: session.submitFailedMessage } : {}),
    scheduledWake: session.scheduledWake,
    intervalWake: session.intervalWake,
    dailyWake: session.dailyWake,
    sidecars: session.sidecars ?? [],
    runningSidecars,
    links,
    tags,
    hasServiceIssues: session.hasServiceIssues === true,
    workspaceAccess: session.workspaceAccess,
    // `workspaceId` is the daemon's own name for the group; `deskId` is the
    // legacy alias it still sends for one release.
    deskKey: sessionDeskKey(session),
    deskId: session.deskId,
    deskGroupMembers: session.deskGroupMembers,
    ...(session.auth ? { auth: session.auth } : {}),
    error: session.error,
    ...(session.selfDestruct ? { selfDestruct: session.selfDestruct } : {}),
    ...(session.tokenUsageView ? { tokenUsageView: session.tokenUsageView } : {}),
    ...(session.preflightTokenUsageView
      ? { preflightTokenUsageView: session.preflightTokenUsageView }
      : {}),
    ...(session.tokenBudgetView ? { tokenBudgetView: session.tokenBudgetView } : {}),
  };
}

export function hasServiceProblems(
  session: Pick<DashboardSession, "hasServiceIssues" | "services">,
): boolean {
  return (
    session.hasServiceIssues ||
    session.services.some(
      (service) =>
        service.status === "errored" ||
        service.state === "problem" ||
        service.state === "error" ||
        !service.runtimeAlive,
    )
  );
}

export function hasSessionErrorEvidence(
  session: Pick<DashboardSession, "status" | "state" | "error">,
): boolean {
  return (
    session.status === "errored" ||
    session.state === "error" ||
    (typeof session.error === "string" && session.error.trim().length > 0)
  );
}

export function isTerminalSession(session: { status: string }): boolean {
  return session.status === "completed" || session.status === "killed";
}

export function isRestorable(session: DashboardSession): boolean {
  if (session.lifecyclePending) return false;
  if (isTerminalSession(session)) return false;
  if (!session.workspaceExists) return false;
  if (
    session.status === "paused" ||
    session.status === "stopped" ||
    session.status === "budget_limited" ||
    (session.status === "errored" && session.state === "error")
  )
    return true;
  return !session.runtimeAlive;
}

export function canRecover(session: DashboardSession): boolean {
  return !isTerminalSession(session) && !isRestorable(session) && !session.workspaceExists;
}

export function canPause(session: DashboardSession): boolean {
  return session.status === "running" && session.runtimeAlive;
}

export function canComplete(session: DashboardSession): boolean {
  return !session.lifecyclePending && !isTerminalSession(session);
}

export function canRespawn(session: DashboardSession): boolean {
  return (
    (session.status === "completed" ||
      session.status === "killed" ||
      session.status === "errored") &&
    !session.runtimeAlive
  );
}

/** Only a managed (proxy-bound) session can switch accounts in place. */
export function canSwitchAuth(session: DashboardSession): boolean {
  return session.auth !== undefined;
}

export function canUseDeskCheckout(session: DashboardSession): boolean {
  return Boolean(session.workspaceExists && session.worktreePath.trim());
}

export function canReopen(session: DashboardSession): boolean {
  return session.status === "completed" && !session.runtimeAlive;
}

export function canHandoff(session: DashboardSession): boolean {
  return (
    !isTerminalSession(session) &&
    session.workspaceExists &&
    (session.status === "running" ||
      session.status === "spawning" ||
      session.status === "paused" ||
      session.status === "stopped")
  );
}

// A spawning session takes queued messages before its pane exists; the daemon
// holds them until the launch prompt is in.
export function canSendMessage(session: DashboardSession): boolean {
  return (session.runtimeAlive || session.status === "spawning") && !isTerminalSession(session);
}

export interface ConversationMessage {
  role: "user" | "assistant";
  text: string;
  timestampMs: number;
}

export type TranscriptEntry =
  | { kind: "message"; role: "user" | "assistant"; text: string; timestampMs?: number }
  | {
      kind: "tool";
      name: string;
      callId?: string;
      inputSummary?: string;
      output?: string;
      timestampMs?: number;
    }
  | { kind: "reasoning"; text: string; timestampMs?: number }
  | {
      kind: "question";
      header: string;
      prompt: string;
      options?: { label: string; index: number }[];
      multiSelect?: boolean;
      timestampMs?: number;
    };

export interface ConversationResponse {
  messages: ConversationMessage[];
  entries: TranscriptEntry[];
  durationMs: number;
  state: SpurSessionState;
  /** Absolute index of `entries[0]` within the full transcript. */
  startIndex: number;
  /** Total number of entries in the full transcript. */
  totalEntries: number;
  /** True when there are older entries before `startIndex` (startIndex > 0). */
  hasMore?: boolean;
}

export function getAttentionLevel(session: DashboardSession): AttentionLevel {
  if (session.lifecyclePending === "complete" || session.lifecyclePending === "kill") return "done";
  if (session.lifecyclePending === "restore" || session.lifecyclePending === "reopen")
    return "working";
  if (session.status === "budget_limited") return "respond";
  if (isTerminalSession(session)) {
    return "done";
  }

  if (hasServiceProblems(session)) {
    return "error";
  }

  if (
    !session.runtimeAlive &&
    session.workspaceExists &&
    (session.status === "paused" || session.status === "stopped") &&
    (session.state === "stopped" || session.state === "stale")
  ) {
    return "stopped";
  }

  if (hasSessionErrorEvidence(session)) {
    return "error";
  }

  if (session.state === "rate_limited") {
    return "rate_limited";
  }

  if (session.state === "needs_input") {
    return "respond";
  }

  if (session.status === "spawning") {
    return "working";
  }

  if (!session.workspaceExists) {
    return "respond";
  }

  if (
    session.status === "paused" ||
    session.status === "stopped" ||
    session.state === "stopped" ||
    !session.runtimeAlive
  ) {
    return "stopped";
  }

  if (session.state === "waiting") {
    return "pending";
  }

  if (session.state === "completed") {
    return "completed";
  }

  return "working";
}

export interface DeskCollapsedRow {
  session: DashboardSession;
  deskMemberCount: number;
  lane: AttentionLevel;
}

export function collapseDeskRows(sessions: readonly DashboardSession[]): DeskCollapsedRow[] {
  const byDesk = new Map<string, DashboardSession[]>();
  for (const s of sessions) {
    const group = byDesk.get(s.deskKey);
    if (group) {
      group.push(s);
    } else {
      byDesk.set(s.deskKey, [s]);
    }
  }

  const rows: DeskCollapsedRow[] = [];
  for (const [deskKey, members] of byDesk) {
    const activeMembers = members.filter((m) => !isTerminalSession(m));
    const anchor =
      activeMembers.sort((a, b) => {
        const byActivity = b.lastActivityAt.localeCompare(a.lastActivityAt);
        if (byActivity !== 0) return byActivity;
        const byCreated = b.createdAt.localeCompare(a.createdAt);
        if (byCreated !== 0) return byCreated;
        return a.id.localeCompare(b.id);
      })[0] ??
      members.find((m) => m.id === deskKey) ??
      [...members].sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
    if (!anchor) continue;
    rows.push({
      session: anchor,
      deskMemberCount: activeMembers.length,
      lane: worstAttentionLevel(members.map(getAttentionLevel)),
    });
  }

  rows.sort((a, b) => {
    const byActivity = b.session.lastActivityAt.localeCompare(a.session.lastActivityAt);
    if (byActivity !== 0) return byActivity;
    return a.session.id.localeCompare(b.session.id);
  });

  return rows;
}
