import type { HostMemory } from "./host-memory.js";
import type { CursorPersistedSubmitBaseline } from "./agents/cursor-submit-ack.js";
import type { AuthSession } from "./auth-proxy.js";
import type { QuestionRequest, RequestQuestion, SessionRequestView } from "./session-request.js";

export const AGENT_NAMES = ["claude", "codex", "cursor", "opencode"] as const;
export type AgentName = (typeof AGENT_NAMES)[number];
export const SPUR_DAEMON_API_VERSION = 3;
export const AUTOMATIC_REMINDER_MAX_ATTEMPTS = 3;
export const AUTH_CHANGE_PING_MAX_ATTEMPTS = 2;

export const SESSION_STATUSES = [
  "spawning",
  "running",
  "stopped",
  "budget_limited",
  "paused",
  "errored",
  "completed",
  "killed",
] as const;
export type SessionStatus = (typeof SESSION_STATUSES)[number];
export const SESSION_STATES = [
  "working",
  "waiting",
  "completed",
  "needs_input",
  "rate_limited",
  "stale",
  "stopped",
  "error",
  "killed",
] as const;
export type SessionState = (typeof SESSION_STATES)[number];

export function isSessionState(value: unknown): value is SessionState {
  return typeof value === "string" && SESSION_STATES.includes(value as SessionState);
}

export function isStaleParked(session: Pick<SessionRecord, "status" | "stopReason">): boolean {
  return session.status === "stopped" && session.stopReason === "stale_timeout";
}

export type StateSource =
  | "jsonl"
  | "codex_stale"
  | "hook"
  | "claude_status"
  | "status"
  | "task_status";

export interface TaskStatusDeclaration {
  state: "completed" | "needs_input";
  revision: number;
  agentLaunchId: string;
  updatedAt: string;
  /** Present only with state needs_input. */
  request?: QuestionRequest;
  /** Challenge of the interface consent this needs_input declaration requested. */
  consentChallenge?: string;
}

export interface TaskStatusView {
  revision: number;
  state?: TaskStatusDeclaration["state"];
  request?: QuestionRequest;
}

export interface TaskStatusRequest {
  state: TaskStatusDeclaration["state"] | "clear";
  revision: number;
  agentLaunchId: string;
  /** Ordered questions of one request; images are artifact-relative ids. */
  questions?: RequestQuestion[];
  /** Interface manifest: the one question becomes an Approve/Reject interface consent request. */
  interfaceManifest?: unknown;
}

export interface SessionStateTransition {
  state: SessionState;
  at: string;
  source: StateSource;
}
export type BranchSource = "explicit" | "preflight" | "shared_workspace";
export type ServiceInstanceStatus = "running" | "stopped" | "errored";
export type ServiceInstanceState = "running" | "problem" | "stopped" | "error";
export type RuntimeLogKind = "service" | "sidecar";
export type SessionLogScope = "all" | "runtime" | "service" | "sidecar";
export interface SessionLink {
  label: string;
  url: string;
}
export interface SessionLinkFilter {
  label: string;
  url?: string;
}

interface SessionTransitionFields {
  cursor: string;
  sessionId: string;
  project: string;
  at: string;
  links: SessionLink[];
  reason?: string;
  stopReason?: string;
  error?: string;
  rateLimitResetAt?: string;
  successorId?: string;
}
export type SessionTransition = SessionTransitionFields &
  (
    | { kind: "status"; from: SessionStatus | null; to: SessionStatus }
    | { kind: "state"; from: SessionState | null; to: SessionState }
  );
export interface SessionTransitionsQuery {
  since?: string;
  links?: SessionLinkFilter[];
  limit?: number;
  kinds?: ("status" | "state")[];
}
export interface SessionTransitionsResponse {
  entries: SessionTransition[];
  nextCursor: string;
  hasMore: boolean;
}
export type SessionSlotTitleSource = "manual" | "agent";
export interface SessionPrBinding {
  number: number;
  repo: string;
  url: string;
}

export type SessionArtifactKind = "image" | "video" | "text" | "download";
export type SessionArtifactOrigin = "intentional" | "automatic";

export interface SessionArtifact {
  id: string;
  name: string;
  size: number;
  mimeType: string;
  kind: SessionArtifactKind;
  origin: SessionArtifactOrigin;
  addedByUser?: boolean;
  createdAt: string;
  updatedAt: string;
}

export type SessionMemoryStatus = "active" | "resolved";
export type SessionMemoryKind = "note";

export interface SessionMemoryRecord {
  key: string;
  kind: SessionMemoryKind;
  body: string;
  status: SessionMemoryStatus;
  tags: string[];
  createdAt: string;
  updatedAt: string;
  resolvedAt?: string;
}

export interface SetSessionMemoryRequest {
  body: string;
  kind?: SessionMemoryKind;
  tags?: string[];
}

export interface SessionMemoryListResponse {
  records: SessionMemoryRecord[];
}

export interface SessionMemoryRecordResponse {
  record: SessionMemoryRecord;
}

export type SharedMemoryScope = "task" | "project" | "global";

export interface SharedMemoryEntry {
  key: string;
  body: string;
}

export interface SetSharedMemoryRequest {
  body: string;
}

export interface SharedMemoryListResponse {
  scope: SharedMemoryScope;
  keys: string[];
}

export interface SharedMemoryEntryResponse {
  scope: SharedMemoryScope;
  entry: SharedMemoryEntry;
}

export interface SharedMemoryRemoveResponse {
  scope: SharedMemoryScope;
  key: string;
}

export type SessionPipelineStatus = "running" | "completed" | "errored";

export interface SessionSlots {
  title?: string;
  titleSource?: SessionSlotTitleSource;
  links: SessionLink[];
  tags?: string[];
}

export type PrAlertOwner =
  | { state: "owned"; sessionId: string; ownerRollbackId?: string }
  | { state: "retired"; successorWorkspaceId: string; successorSessionId: string };

export interface PrAlertTransfer {
  kind: "owner" | "suppressed";
  predecessorWorkspaceId: string;
  predecessorSessionId: string;
}

export interface TagDefinition {
  name: string;
  description: string;
  color: string;
}

export type ReviewProviderId = "github" | "gitlab";
export type SourceType =
  | "cron"
  | "script"
  | ReviewProviderId
  | "sentry"
  | "service"
  | "telegram"
  | "webhook"
  | "jira"
  | "github-ci";

export type ReviewDecision = "approved" | "changes_requested" | "pending" | "none";
export const REVIEW_SIGNAL_KINDS = [
  "changes_requested",
  "ci_failed",
  "comment",
  "merge_conflict",
] as const;
export type ReviewSignalKind = (typeof REVIEW_SIGNAL_KINDS)[number];

// GitHub-only signal kinds that report an occurrence, not a lifecycle state.
// They are exempt from the lifecycle filter a session's first poll applies, so
// an occurrence already pending when the session is first baselined still
// emits. A poll with no prior snapshot at all emits nothing unless the source
// asks for it (`runOnStart`), same as every other kind.
export const GITHUB_PR_OCCURRENCE_KINDS = ["review_requested"] as const;
export type GitHubPrOccurrenceKind = (typeof GITHUB_PR_OCCURRENCE_KINDS)[number];

// GitHub-only signal kinds, one per PR timeline label event. Event id is the
// identity, so a remove plus re-add inside one poll window still emits twice.
export const GITHUB_PR_LABEL_KINDS = ["label_added", "label_removed"] as const;
export type GitHubPrLabelKind = (typeof GITHUB_PR_LABEL_KINDS)[number];

// GitHub-only signal kinds that report a PR state, not a lifecycle transition.
export const GITHUB_PR_STATE_KINDS = ["out_of_date"] as const;
export type GitHubPrStateKind = (typeof GITHUB_PR_STATE_KINDS)[number];

export const GITHUB_PR_LIFECYCLE_KINDS = [
  "ready_for_review",
  "approved",
  "merged",
  "closed",
] as const;
export type GitHubLifecycleKind = (typeof GITHUB_PR_LIFECYCLE_KINDS)[number];

export const GITHUB_WORK_ITEM_NEW_EVENT = "github:work_item.new" as const;
export const SENTRY_ISSUE_NEW_EVENT = "sentry:issue.new" as const;
export const TELEGRAM_MESSAGE_EVENT = "telegram:message" as const;
export const WEBHOOK_RECEIVED_EVENT = "webhook:received" as const;
/** Callback-data prefix for an agent-offered inline button. */
export const TELEGRAM_CHOICE_CALLBACK_PREFIX = "spur_choice:" as const;
/** Lifetime of a plain (not request-bound) inline-button offer: agent `--button`, voice retry. */
export const TELEGRAM_CHOICE_TTL_MS = 30 * 24 * 60 * 60_000;
export const GITHUB_CI_RUN_COMPLETED_EVENT = "github-ci:run.completed" as const;
export const JIRA_WORK_ITEM_NEW_EVENT = "jira:work_item.new" as const;
export const SCRIPT_ITEM_NEW_EVENT = "script:item.new" as const;

export const WORK_ITEM_NEW_EVENT_NAMES: ReadonlySet<string> = new Set<string>([
  GITHUB_WORK_ITEM_NEW_EVENT,
  SENTRY_ISSUE_NEW_EVENT,
  GITHUB_CI_RUN_COMPLETED_EVENT,
  JIRA_WORK_ITEM_NEW_EVENT,
  SCRIPT_ITEM_NEW_EVENT,
]);

export interface WorkItemEventData {
  externalId: string;
  url: string;
  number: number;
  title: string;
  repo: string;
}

export interface JiraWorkItemEventData extends WorkItemEventData {
  key: string;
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

export type WorkItemLifecycleState = "pending" | "running" | "failed" | "completed";

interface WorkItemLifecycleBase extends WorkItemEventData {
  autoClose: boolean;
  createdAt: string;
}

export type WorkItemLifecycleRecord = WorkItemLifecycleBase &
  (
    | {
        state: "pending";
        spawnWorkId?: string;
      }
    | {
        state: "running";
        sessionId: string;
      }
    | {
        state: "failed";
        error: string;
        retryExhausted?: true;
      }
    | {
        state: "completed";
        sessionId: string;
        completedAt: string;
      }
  );

export type PersistedSpawnBlock =
  | { birthKey: string; state: "pending" }
  | { birthKey: string; state: "succeeded"; sessionId: string }
  | {
      birthKey: string;
      state: "failed";
      error: string;
      sessionId?: string;
      attempts?: number;
      retryAt?: number;
    };

export interface PersistedSpawnWork {
  workId: string;
  revision: number;
  projectId: string;
  triggerId: string;
  sourceId: string;
  eventName: string;
  occurrenceId: string;
  routeFingerprint: string;
  eventData: unknown;
  createdAt: string;
  nextBlockIndex: number;
  blocks: PersistedSpawnBlock[];
  anchorSessionId?: string;
  lastSessionId?: string;
  failures: string[];
  admissionDenials: number;
  notBeforeAt: number;
}

interface BaseSourceConfig {
  runOnStart: boolean;
}

export interface CronSourceConfig extends BaseSourceConfig {
  type: "cron";
  schedule: string;
  enabled: boolean;
}

export interface ScriptSourceConfig extends BaseSourceConfig {
  type: "script";
  command: string[];
  schedule: string;
  timeoutMs: number;
  env: Record<string, string>;
  cwd: string;
  emitExisting: boolean;
}

interface ReviewSourceConfigBase<TType extends ReviewProviderId> extends BaseSourceConfig {
  type: TType;
  intervalMs: number;
  emitExisting: boolean;
  query?: string;
  // Applies only to the query-based work-item poll: restricts results to draft PRs; default (unset) excludes drafts.
  draft?: boolean;
}

export interface GitHubAdaptivePollConfig {
  slowIntervalMs: number;
  activeGraceMs: number;
}

export type GitHubSourceConfig = ReviewSourceConfigBase<"github"> &
  (
    | { selfMarker?: string; signPosts?: never }
    // signPosts: the launch prompt tells the agent to sign its posts with selfMarker.
    | { selfMarker: string; signPosts: true }
  ) & {
    adaptivePoll?: GitHubAdaptivePollConfig;
    // Caps how many sessions one review poll batches into a single GraphQL call.
    // Clamped by the query's node budget (48 bound / 9 unbound targets per call, see
    // review-providers/github.ts reviewBatchTargetLimit), so it can only lower it.
    maxReviewBatchTargets?: number;
    // How often a durably poll-disabled session (bound PR permanently not found) gets
    // one bounded recheck request. Default 86400000 (24h, see
    // event-sources/github.ts POLL_DISABLED_RECHECK_INTERVAL_MS).
    pollDisabledRecheckMs?: number;
    // Exact, case-sensitive check names excluded from github:ci_failed.
    ignoreChecks?: string[];
  };
export type GitLabSourceConfig = ReviewSourceConfigBase<"gitlab">;
export type ReviewSourceConfig = GitHubSourceConfig | GitLabSourceConfig;

export interface SentrySourceConfig extends BaseSourceConfig {
  type: "sentry";
  authToken: string;
  org: string;
  project: string;
  baseUrl: string;
  query: string;
  intervalMs: number;
  emitExisting: boolean;
}

export interface JiraSourceConfig extends BaseSourceConfig {
  type: "jira";
  baseUrl: string;
  email: string;
  token: string;
  query?: string;
  intervalMs: number;
  emitExisting: boolean;
  maxResults: number;
  taskIntake?: boolean;
}

export interface BacklogConfig {
  source: string;
  provider: BacklogProviderId;
  query: string;
  intervalMs: number;
  runOnStart: boolean;
  hideLinkedTasksAfterClose?: boolean;
}

export interface GitHubCiSourceConfig extends BaseSourceConfig {
  type: "github-ci";
  repo: string;
  conclusion: string; // "success" | "any"
  branch?: string;
  intervalMs: number;
  emitExisting: boolean;
}

export interface ServiceRuleConfig {
  match: string;
  clear?: string;
  cooldownMs: number;
}

export interface ServiceSourceConfig extends BaseSourceConfig {
  type: "service";
  service: string;
  intervalMs: number;
  tailLines: number;
  rules: Record<string, ServiceRuleConfig>;
}

export interface TelegramSourceConfig extends BaseSourceConfig {
  type: "telegram";
  token: string;
  allowedUsers?: number[];
  allowedChats?: number[];
  /** Canonical forum for agent conversations; absent or positive disables the stream. */
  chatId?: number;
  autoSpawn?: TelegramAutoSpawnConfig;
}

export interface WebhookSourceConfig {
  type: "webhook";
  host: string;
  port: number;
  path: string;
  secret: string;
}

export interface TelegramAutoSpawnConfig {
  enabled: boolean;
  project: string;
  agent: AgentName;
  model?: string;
  selfDestruct?: SelfDestructConfig;
}

export interface TelegramBinding {
  chatId: number;
  messageThreadId?: number;
  sessionId: string;
}

/** One pending inline-button choice offered by an agent, awaiting a click. */
export interface TelegramChoice {
  token: string;
  /** All choices from one agent send share this; a click consumes the whole offer. */
  offerId: string;
  sessionId: string;
  chatId: number;
  messageThreadId?: number;
  text: string;
  value: string;
  expiresAt: string;
  /** At most one of interfaceConsent, requestId, menu, voiceRetry binds the choice. */
  interfaceConsent?: { challenge: string; decision: "approved" | "rejected" | "revoked" };
  /** Declared request id; a click answers question `questionIndex` with `value`. */
  requestId?: string;
  /** Present with requestId: the question of the request this choice answers. */
  questionIndex?: number;
  /** Claude menu; a click selects `optionIndex`. */
  menu?: { id: string; optionIndex: number };
  /**
   * Telegram voice note whose delivery failed after retries; a click re-runs
   * it. `stage` "transcription": the original audio already reached the session.
   */
  voiceRetry?: {
    stage: "download" | "transcription";
    fileId: string;
    messageId: number;
    fileSize?: number;
  };
}

/** A bot message and the session that sent it, so a user reply routes back there. */
export interface TelegramMessageOwner {
  chatId: number;
  messageId: number;
  sessionId: string;
  /** "<requestId>:<questionIndex>" when the message posted a declared question. */
  question?: string;
  /** Original route of a question posted in General before its topic was settled. */
  generalRoute?: TelegramRouteSnapshot;
}

export interface TelegramNoticeAttempt {
  kind: "menu" | "consent";
  id: string;
}

export interface TelegramReplyTarget extends TelegramBinding {
  projectId: string;
  sourceId: string;
  statusMessageId?: number;
  /** Last confirmed forum-topic name. */
  topicName?: string;
  /** Requested forum-topic name awaiting confirmation. Retried only by explicit title edits. */
  pendingTopicName?: string;
  /** "<requestId>:<questionIndex>" of the last declared question posted; claimed before the send. */
  lastPostedQuestion?: string;
  /** Automatic request identities claimed before transport; retained after uncertain sends. */
  attemptedNotices?: TelegramNoticeAttempt[];
  lastInboundAt?: string;
  lastReplyAt?: string;
  updatedAt: string;
}

export type TelegramConversation =
  | { kind: "disabled" }
  | { kind: "topic"; projectId: string; sourceId: string; chatId: number; messageThreadId: number };

/** Routing custody, independent of inbound Telegram context. */
export interface TelegramRouteSnapshot {
  projectId: string;
  sourceId: string;
  chatId: number;
  credentialHash: string;
  provenance: "retained" | "default";
}

export type TelegramTopicAllocation = {
  sessionId: string;
  attemptId: string;
  handoffSourceId?: string;
  route: TelegramRouteSnapshot;
} & (
  | { phase: "creating"; fallbackNotices?: string[] }
  | { phase: "unknown"; fallbackNotices?: string[] }
  | { phase: "allocated"; messageThreadId: number; topicName: string }
  | { phase: "cleanup_pending"; messageThreadId: number; topicName: string }
);

export type SourceConfig =
  | CronSourceConfig
  | ScriptSourceConfig
  | ReviewSourceConfig
  | SentrySourceConfig
  | ServiceSourceConfig
  | TelegramSourceConfig
  | WebhookSourceConfig
  | JiraSourceConfig
  | GitHubCiSourceConfig;

export interface TelegramMessageEventData {
  sessionId: string;
  chatId: number;
  messageThreadId?: number;
  userId: number;
  username?: string;
  messageId: number;
  text: string;
}

export interface WebhookReceivedEventData {
  body: string;
  receivedAt: string;
}

export interface SpawnOverrides {
  worktree?: boolean;
  defaultBranch?: string;
}

export interface ProjectPreflightConfig {
  prompt: string;
}

export interface ProjectBranchNamingConfig {
  regex: string;
}

export interface SidecarConfig {
  command: string;
  autoStart: boolean;
  dependsOn?: string[];
  env?: Record<string, string>;
  ports?: Record<string, SidecarPortConfig>;
  /** Agents allowed to use this sidecar. Undefined = all agents. */
  agents?: AgentName[];
  /** Present when this sidecar exposes an MCP server to the launching agent. */
  mcp?: SidecarMcpConfig;
  /** Overrides sidecarGc.idleTtlMinutes for this sidecar only. */
  idleTtlMinutes?: number;
  /** Shell command run before Spur signals this sidecar's pane on stop, reap and session teardown. */
  stopCommand?: string;
}

export interface SidecarPortConfig {
  env: string;
  start: number;
  end: number;
  url?: string;
}

export interface SidecarMcpConfig {
  server: string;
  /** Selects which `ports` entry carries the reserved port for this MCP server. */
  portId: string;
  path: string;
  clientHost?: string;
}

export interface SidecarMcpBinding {
  server: string;
  url: string;
}

export type WorkspaceAccessItemKind = "copy" | "link";

export interface WorkspaceAccessItemConfig {
  label: string;
  kind: WorkspaceAccessItemKind;
  value: string;
}

export interface WorkspaceAccessConfig {
  items: WorkspaceAccessItemConfig[];
}

export interface ProjectSpawnConfig {
  steps?: string[];
}

export interface SelfDestructConfig {
  enabled: boolean;
  conditions?: string;
}

export interface TriggerSpawnBlockConfig {
  prompt: string;
  steps?: string[];
  agent?: AgentName;
  model?: string;
  reasoningEffort?: ProviderReasoningEffort;
  mode?: string;
  branch?: string;
  overrides?: SpawnOverrides;
  selfDestruct?: SelfDestructConfig;
  /** Overrides the spawn-level restrictWrites default for this block. */
  restrictWrites?: boolean;
}

export interface TriggerSpawnConfig {
  blocks: TriggerSpawnBlockConfig[];
  autoClose?: boolean;
  restrictWrites?: boolean;
  allowedTriggers?: string[];
}

export interface TriggerSendConfig {
  interrupt: boolean;
  prompt?: string;
}

export interface SpawnTriggerConfig {
  source: string;
  event: string;
  spawnDeskGroup?: boolean;
  spawn: TriggerSpawnConfig;
}

export interface SendTriggerConfig {
  source: string;
  event: string;
  /** Label events only: deliver just the listed label names (case-insensitive). */
  labels?: string[];
  send: TriggerSendConfig;
}

export type TriggerConfig = SpawnTriggerConfig | SendTriggerConfig;

export interface ReviewSignal {
  key: string;
  kind:
    | ReviewSignalKind
    | GitHubLifecycleKind
    | GitHubPrOccurrenceKind
    | GitHubPrLabelKind
    | GitHubPrStateKind;
  text: string;
  /** Label name of a label_added / label_removed signal. */
  label?: string;
  providerThreadTarget?: AutoPingThreadTarget;
  /** Until-change mute key: a different value means the subject changed. */
  changeKey?: string;
  /** Occurrence identity: joins the snapshot diff and the retry fingerprint. */
  revision?: string;
  /** Review comment in a resolved thread: a root never fires, a reply only when new to the snapshot. */
  resolvedThread?: "root" | "reply";
  /** Head commit and failing check names of a ci_failed signal. */
  ciRun?: { head: string; checks: string[] };
}

export type AutoPingDestination = { kind: "session"; sessionId: string };

export type AutoPingThreadTarget =
  | { kind: "github-review-thread"; threadId: string }
  | { kind: "gitlab-discussion"; mergeRequestIid: number; discussionId: string }
  | { kind: "telegram-topic"; chatId: number; messageThreadId: number };

export interface AutoPingRouteDescriptor {
  version: 1;
  projectId: string;
  triggerId: string;
  sourceId: string;
  sourceType: SourceType;
  eventName: string;
  actionKind: "send";
  destination: AutoPingDestination;
  spawnDeskGroup: boolean;
}

export type AutoPingMuteMode = "until_change" | "for" | "forever";
export type AutoPingMuteEndReason = "resumed" | "changed" | "expired" | "route_removed";

export interface AutoPingMuteItem {
  subject: string;
  kind: string;
  label: string;
  changeKey?: string;
}

export interface AutoPingMuteView {
  suppressionId: string;
  mode: AutoPingMuteMode;
  routeFingerprint: string;
  destination: AutoPingDestination;
  actorSessionId: string;
  items: AutoPingMuteItem[];
  reason?: string;
  createdAt: string;
  expiresAt?: string;
  endedAt?: string;
  endReason?: AutoPingMuteEndReason;
}

export interface AutoPingSuppressionListResponse {
  records: AutoPingMuteView[];
  history?: AutoPingMuteView[];
}

export interface AutoPingMuteRequest {
  handle: string;
  mode: AutoPingMuteMode;
  durationMs?: number;
  reason?: string;
}

export interface AutoPingMuteResponse {
  record: AutoPingMuteView;
  created: boolean;
}

export interface AutoPingResumeRequest {
  handle?: string;
  suppressionId?: string;
}

export interface AutoPingResumeResponse {
  records: AutoPingMuteView[];
  removed: boolean;
}

// The PR/MR the snapshot's signals were collected from. `null` covers legacy
// on-disk snapshots (bare array, no PR identity) so callers cannot mistake
// "unknown" for a real number via `=== undefined`.
export interface ReviewSnapshot {
  prNumber: number | null;
  signals: Map<string, ReviewSignal>;
  mergeConflictClearId?: string;
  ownerRollbackId?: string;
  /**
   * Canonical PR identity (`reviewPrIdentity`: host, owner/repo, number) whose label history the
   * snapshot covers; set on every written snapshot. Absent or for another PR, the next diff stays
   * silent for label kinds.
   */
  labelEventsBaselined?: string;
}

// The baseline to diff the next poll's signals against: the stored snapshot's
// signals when it was collected from the same PR/MR, otherwise `undefined` so
// the caller takes the existing first-observation path. A rebind (or a legacy
// snapshot with no recorded PR) must never diff against a different PR's
// signals — `changes_requested`, `ready_for_review`, `approved:<login>`, etc.
// are not PR-unique text, so a stale match would silently suppress the new
// PR's identical-text signal.
export function reviewSnapshotBaseline(
  stored: ReviewSnapshot | undefined,
  prNumber: number,
): Map<string, ReviewSignal> | undefined {
  return stored && stored.prNumber === prNumber ? stored.signals : undefined;
}

export interface ReviewEventData {
  sessionId: string;
  repo?: string;
  prUrl?: string;
  prNumber: number;
  prTitle: string;
  signals: ReviewSignal[];
  mergeConflictClearId?: string;
}

export interface ReviewRequestSummary {
  number: number;
  title: string;
  url: string;
  reviewDecision: ReviewDecision;
  repo: string;
  mergeable: string;
  mergeStateStatus: string;
  /** Head and base commit ids when the provider returns them (until-change mute keys). */
  headSha?: string;
  baseSha?: string;
}

export interface ReviewCheck {
  name: string;
  state: string;
  conclusion?: string | null;
}

export type GitHubReviewDecision = ReviewDecision;
export type GitHubSignalKind = ReviewSignalKind;
export type GitHubSignal = ReviewSignal;
export type GitHubEventData = ReviewEventData;
export type GitHubPrSummary = ReviewRequestSummary;
export type GitHubCheck = ReviewCheck;

export interface ServiceProblemEventData {
  sessionId: string;
  serviceId: string;
  ruleId: string;
}

export type PersistedSendBatch =
  | {
      kind: "review";
      providerId: ReviewProviderId;
      projectId: string;
      sourceId: string;
      prompt?: string;
      sessionId: string;
      repo?: string;
      prUrl?: string;
      prNumber: number;
      prTitle: string;
      signals: ReviewSignal[];
      mergeConflictClearId?: string;
    }
  | {
      kind: "service";
      prompt?: string;
      sessionId: string;
      serviceId: string;
      ruleIds: string[];
    }
  | {
      kind: "telegram";
      prompt?: string;
      sessionId: string;
      messages: TelegramMessageEventData[];
    };

export interface PersistedPendingBatch {
  queueKey: string;
  workId?: string;
  revision?: number;
  claim?: {
    controllerId: string;
    routeLeaseId: string;
    claimId: string;
    claimedAt: string;
  };
  projectId: string;
  triggerId: string;
  sourceId: string;
  /** Route the batch was queued under; a restore under a changed route is skipped. */
  routeFingerprint?: string;
  batch: PersistedSendBatch;
  retryAccounting?: SendBatchRetryEntry[];
  admissionCapRetryAt?: number | undefined;
  admissionCapDenials?: number | undefined;
  /** Session hold (`submitUnconfirmedAt`) this batch already logged a suppression for. */
  suppressedHoldAt?: string;
}

export interface SendBatchRetryEntry {
  itemKey: string;
  fingerprint: string;
  deliveryAttempts: number;
  nextAttemptAt: number;
}

export const DELIVERY_MAX_ATTEMPTS = 8;

export interface SessionModeConfig {
  skill: string;
  default?: boolean;
}

/**
 * Host/global MCP servers suppressed for this project's sessions. Spur's launch
 * plan is authoritative: an excluded server is dropped from the generated agent
 * MCP config, so a project pays no RAM for a globally-configured server it does
 * not use.
 */
export interface ProjectMcpConfig {
  exclude: string[];
}

/** Verified Linear Backlog scope for manual Task binding. */
export interface LinearBacklogConfig {
  token: string;
  organizationId: string;
  teamId: string;
  trackerProjectId: string;
  stateIds: string[];
}

export interface ProjectConfig {
  name?: string;
  path: string;
  defaultBranch: string;
  sessionPrefix: string;
  worktree: boolean;
  restoreAfterReboot: boolean;
  symlinks: string[];
  codexArgs?: string[];
  reasoningEffort?: AgentReasoningEffortConfig;
  spawn?: ProjectSpawnConfig;
  preflight?: ProjectPreflightConfig;
  branchNaming?: ProjectBranchNamingConfig;
  defaultAgent?: AgentName;
  defaultModels?: Partial<Record<AgentName, string>>;
  workspaceAccess?: WorkspaceAccessConfig;
  modes?: Record<string, SessionModeConfig>;
  sidecars: Record<string, SidecarConfig>;
  mcp?: ProjectMcpConfig;
  sources: Record<string, SourceConfig>;
  backlog: Record<string, BacklogConfig>;
  linearBacklog?: LinearBacklogConfig;
  triggers: Record<string, TriggerConfig>;
  maxLiveSessions?: number;
  tokenBudget?: number;
  tokenBudgetWarnOnly?: boolean;
  staleAfterMinutes?: number;
  snapshots?: ProjectSnapshotsConfig;
  closeout?: ProjectCloseoutConfig;
}

export interface ProjectSnapshotsConfig {
  enabled?: boolean;
  maxBytes?: number;
  requireFinal?: boolean;
  freshnessMinutes?: number;
}

export type CloseoutRoot = "artifacts" | "work" | "workspace";

export interface ProjectCloseoutConfig {
  enabled?: boolean;
  include?: string[];
  maxBytes?: number;
  retentionDays?: number;
}

export interface CloseoutManifest {
  version: number;
  sessionId: string;
  project: string;
  completedAt: string;
  links: SessionLink[];
  snapshotVersion: number | null;
  headSha: string | null;
  files: { root: CloseoutRoot; path: string; bytes: number; sha256: string }[];
  skipped: {
    root: CloseoutRoot;
    path: string;
    bytes: number;
    reason: "max_bytes" | "unreadable" | "changed" | "unverified";
  }[];
  missingRoots: CloseoutRoot[];
  error?: string;
  expiredAt?: string;
}

export interface CloseoutManifestView extends CloseoutManifest {
  /** Every archive version of the session, ascending. */
  versions: number[];
}

/** Added to a complete result when the archive listed files it could not verify. */
export interface CloseoutReport {
  unverified: number;
}
export type CompleteSessionResult = SessionView & { closeout?: CloseoutReport };

export interface CloseoutEntry {
  sessionId: string;
  status: SessionStatus;
  manifest: CloseoutManifestView;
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
export type AgentReasoningEffortConfig = Partial<Record<AgentName, ProviderReasoningEffort>>;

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

export interface SessionTokenUsageRecord extends TokenUsageTotals {
  provider: "claude" | "codex" | "cursor" | "opencode";
  generations: Record<string, TokenUsageTotals>;
}

export type PreflightUsageProvider = "claude" | "codex" | "cursor" | "opencode";

export interface PreflightTokenUsageRecord extends TokenUsageTotals {
  status: "measured" | "partial" | "unknown";
  attemptCount: number;
  unknownAttemptCount: number;
  providerIterationCount: number;
  byProvider: Partial<Record<PreflightUsageProvider, TokenUsageTotals>>;
}

export type PreflightTokenUsageView =
  | (PreflightTokenUsageRecord & { status: "measured" | "partial" })
  | {
      status: "unknown" | "legacy_unknown";
      attemptCount: number;
      unknownAttemptCount: number;
      providerIterationCount: number;
    };

export interface TokenBudgetView {
  budget?: number;
  overridden?: boolean;
  warnOnly: boolean;
  knownTotalTokens: number;
  exhausted: boolean;
  enforced: boolean;
  reason?: "legacy_unknown" | "preflight_unknown" | "main_usage_unavailable";
}

export type SessionTokenUsageView =
  | ({
      status: "available";
      provider: "claude" | "codex" | "cursor" | "opencode";
      budget?: number;
      exhausted: boolean;
    } & TokenUsageTotals)
  | {
      status: "waiting";
      provider: "claude" | "codex" | "cursor" | "opencode";
      budget?: number;
      exhausted: false;
    }
  | {
      status: "unavailable";
      provider: "cursor";
      budget?: number;
      exhausted: false;
      unenforced: boolean;
      reason: "structured_usage_unavailable";
    };

export type AdmissionCapSource = "default" | "config" | "derived";

// Instance-only (see config.ts's parseConfigFile): a project spur.yaml's
// `admission` block is ignored before semantic parsing, same footgun as
// rateLimitReactivation/authRotation/tags. All fields are resolved
// (defaults already applied) so callers never re-derive them.
export interface AdmissionConfig {
  enabled: boolean;
  maxLiveSessions: number;
  // Set once at the config boundary (parseAdmission), never re-derived downstream.
  maxLiveSessionsSource: AdmissionCapSource;
  perSessionBytes: number;
  reserveFraction: number;
  memoryGuard: {
    enforce: boolean;
    enforceFloors: boolean;
    shedEnabled: boolean;
    minAvailableBytes: number;
    minFreeSwapBytes: number;
    admissionFloorBytes: number;
    shedCriticalFloorBytes: number;
    restoreFloorBytes: number;
    pressureSomeAvg10Refuse: number;
    shedSwapUsedFraction: number;
  };
}

export interface HeadroomReport {
  cap: {
    global: number;
    source: AdmissionCapSource;
    perSessionBytes: number;
    reserveFraction: number;
  };
  projectCaps: Record<string, number>;
  live: {
    count: number;
    byProject: Record<string, number>;
  };
  projectedRoom: number;
  sessions: Array<{
    id: string;
    project: string;
    status: SessionStatus;
    rssBytes: number;
  }>;
  memory: HostMemory | null;
  guard: {
    enforce: boolean;
    enforceFloors: boolean;
    minAvailableBytes: number;
    minFreeSwapBytes: number;
    admissionFloorBytes: number;
    shedCriticalFloorBytes: number;
    restoreFloorBytes: number;
    pressureSomeAvg10Refuse: number;
    crossed: boolean;
  };
}

export interface AppConfig {
  configPath: string;
  telegram?: {
    defaultSource?: Pick<TelegramSpawnOrigin, "projectId" | "sourceId">;
  };
  server: {
    host: string;
    port: number;
  };
  dataDir: string;
  worktreeDir: string;
  projectsRoot: string;
  defaultAgent: AgentName;
  tmux: {
    socketName: string;
  };
  ui: {
    port: number;
  };
  mcp: {
    port: number;
  };
  models: {
    codexHome: string;
  };
  voice:
    | {
        provider: "whisper_cpp" | "faster_whisper";
        language: string;
        model: string;
        modelPath?: string;
      }
    | {
        provider: "azure_openai";
        language: string;
        model: string;
        endpoint?: string;
        apiKey?: string;
        apiVersion?: string;
      }
    | {
        provider: "openai_compatible";
        language: string;
        model: string;
        baseUrl: string;
        apiKey: string;
      }
    | {
        provider: "openai_realtime";
        language: string;
        model: string;
      };
  eventLog?: {
    hotBytes: number;
    shardHotBytes: number;
    retainArchives: number;
    collapseWindowMs: number;
  };
  userActionLog?: {
    hotBytes: number;
    shardHotBytes: number;
    retainArchives: number;
  };
  rateLimitReactivation: {
    afterHours: number;
  };
  authRotation: {
    autoRotateOnRateLimit: boolean;
    cooldownMinutes: number;
    maxRotationsPerEpisode: number;
    // Legacy Claude session-menu visibility; managed selection is always available.
    switchAuth: boolean;
    // Loopback daemon whose Codex pool this instance leases from.
    leaseUrl?: string;
  };
  diskRetention: {
    warnFreeGb: number;
  };
  sessionGc: {
    enabled: boolean;
    olderThanDays: number;
    intervalMinutes: number;
    maxGroupsPerSweep: number;
    statuses: SessionGcStatus[];
  };
  // Prunes agent-history artifacts only. Disjoint from sessionGc, which owns
  // worktrees and session records.
  artifactRetention: {
    enabled: boolean;
    olderThanDays: number;
    intervalMinutes: number;
    maxAnchorsPerSweep: number;
    maxBytesPerSession: number;
    maxFilesPerSession: number;
  };
  sidecarGc: {
    enabled: boolean;
    idleTtlMinutes: number;
    maxAgeWarnMinutes: number;
  };
  runtimeRecovery: { enabled: boolean };
  diskBudget: {
    enabled: boolean;
    intervalMinutes: number;
    warnAttributableGb: number;
    npmCacheMaxGb: number;
    buildCacheOlderThanDays: number;
    maxWorktreesPerSweep: number;
  };
  admission: AdmissionConfig;
  staleAfterMinutes: number;
  // Never decide off this snapshot: `readAutoUpdateFlag` in
  // `auto-update-config.ts` re-reads the key from disk, and says why.
  autoUpdate: boolean;
  projects: Record<string, ProjectConfig>;
  tags: TagDefinition[];
}

// The only statuses session GC ever reclaims: a session still `running`,
// `spawning`, `paused`, or `errored` may resume work in its worktree, so GC
// must never treat it as a candidate regardless of age.
export type SessionGcStatus = "completed" | "killed" | "stopped";

/** Consecutive pipeline step pastes that did not reach the agent composer. */
export interface SessionPipelineStepNotLanded {
  attempts: number;
  /** ISO time of the first miss in the streak. */
  since: string;
  /** Hash of the pane's bottom rows after the last pasted miss. */
  fingerprint: string;
  /** The step text or a paste placeholder was already visible at that miss. */
  signalAtMiss: boolean;
}

export interface SessionPipelineState {
  steps: string[];
  nextStepIndex: number;
  awaitingStepIndex?: number;
  nextStepNotBefore?: string;
  stepNotLanded?: SessionPipelineStepNotLanded;
  status: SessionPipelineStatus;
  error?: string;
}

export interface SessionQueuedMessagesState {
  messages: string[];
  awaitingPrompt: boolean;
  consentHeld?: string[];
  coldInput?: ColdQueuedInput;
  todoResumeWakes?: Array<{ message: string; origin: TodoResumeWakeOrigin }>;
}

export interface TodoResumeWakeOrigin {
  itemId: string;
  eventId: string;
  /** "wait": daemon wake or reminder bound to the item_held event `eventId`. */
  kind?: "wait";
}

/** Per held item: free-text reminder budget and the one dependency wake of the current hold. */
export interface TodoHoldWakeState {
  itemId: string;
  reminders?: { count: number; at: string };
  wake?: { holdEventId: string; attempts: number; at: string; delivered?: true };
}

export interface ColdQueuedInput {
  agentSessionId: string;
  messages: string[];
  restoreAttempted?: true;
  attempt?: NonNullable<SessionRecord["queuedMessageTyped"]> & { queueMessage?: string };
}

/** Ownership of one accepted final-question bundle, through queue/submit/ack. */
export interface FinalQuestionAnswerBinding {
  message: string;
  requestId: string;
  revision: number;
  owner: Pick<
    SessionRecord,
    "id" | "agent" | "agentSessionId" | "tmuxSession" | "launchCommand" | "worktreePath" | "project"
  > & { workspaceId: string; agentLaunchId: string };
}

// View-only shape: `messages` carries only real queued entries (the ones a
// remove/flush control can act on), `pipelineMessages` carries derived future
// pipeline step text separately and is omitted when empty. Kept distinct
// from SessionQueuedMessagesState (the persisted record shape, whitelisted
// by metadata.ts's normalizeQueuedMessagesState) so a
// pipeline-derived string can never be mistaken for a real queued message at
// the type level.
export interface SessionQueuedMessagesView {
  messages: string[];
  awaitingPrompt: boolean;
  pipelineMessages?: string[];
  coldInputPending?: true;
  coldInputUnconfirmed?: true;
}

export interface SessionScheduledWakeState {
  dueAt: string;
  message: string;
}

export interface SessionIntervalWakeState {
  nextDueAt: string;
  intervalMs: number;
  message: string;
  stopCondition: string;
  dispatchClaimId?: string;
}

export interface SessionDailyWakeState {
  dailyAt: string[];
  nextDueAt: string;
  message: string;
  stopCondition: string;
}

export interface SessionStateSubscription {
  id: string;
  targetSessionId: string;
  states: SessionState[];
  message?: string;
  createdAt: string;
  updatedAt: string;
  lastDeliveredTransitionId?: string;
  /** declarationKey of the target's needs_input declaration last pinged: one ping per declaration. */
  lastDeliveredDeclaration?: string;
  lastDeliveredAt?: string;
}

export interface SubscribeSessionStatesRequest {
  targetSessionId: string;
  states: SessionState[];
  message?: string;
}

export interface SessionStateSubscriptionListResponse {
  records: SessionStateSubscription[];
}

export interface SessionStateSubscriptionRecordResponse {
  record: SessionStateSubscription;
}

export interface SidecarProcessIdentity {
  /** tmux pane pid at start. On Linux this is also the pane's pgid and sid. */
  pid: number;
  /** Process group id of the pane at start. Signal target for a leaked tree. */
  pgid: number;
  /**
   * /proc/<pid>/stat field 22 (starttime, clock ticks since boot). The only
   * pid-reuse guard: a wall-clock timestamp cannot distinguish a reused pid.
   */
  starttime: number;
}

export interface CursorRestoreBoundary {
  filePath: string;
  offset: number;
}

export interface ClaudeStatusOwner {
  agentLaunchId: string;
  agentSessionId: string;
  pid: number;
  procStart?: string;
}

export interface RuntimeRecoveryRecord {
  lostAt: string;
  lostLaunchId?: string;
  attempts: number;
  lastAttemptAt?: string;
  contextSentAt?: string;
  exhaustedAt?: string;
  refundedAt?: string;
}

export interface SessionRecord {
  id: string;
  project: string;
  /** Internal durable trigger birth identity and original request. */
  triggerBirthKey?: string;
  triggerBirthRequest?: SpawnSessionRequest;
  /** Internal: last keyed handoff of this source. */
  handoffIdempotency?: HandoffIdempotencyReceipt;
  /** Internal: exact Telegram successor whose handoff completed with this source. */
  telegramHandoffCompletion?: Pick<TelegramTopicAllocation, "sessionId" | "attemptId">;
  /** Internal: source session of the handoff that created this one; set at placeholder write. */
  handoffSourceId?: string;
  /** Internal: a successor may have launched, but the handoff did not commit. */
  handoffLaunchUnconfirmed?: true;
  // The id of the workspace (shared git worktree) this session lives in.
  // Equals the session's own id for a session that does not share a
  // workspace; otherwise the id of the session whose workspace it joined
  // (desk sibling, handoff). Written once at session creation, and filled in
  // for every record by normalizeSessionRecord on write.
  //
  // Optional because this is the on-disk shape and a record written before
  // this field existed genuinely lacks it. Never read it directly — go
  // through `workspaceIdOf` in session-desk.ts, the one accessor that
  // resolves the legacy shapes.
  workspaceId?: string;
  // Legacy input field: the pre-workspaceId name for the same fact. Read
  // for back-compat by normalizeSessionRecord/workspaceIdOf; no longer
  // written by any code path.
  deskId?: string;
  /** Id of the task, in tasks.sqlite under this session's project, the session works on. */
  taskId?: string;
  taskDataVersion?: 1;
  agent: AgentName;
  model?: string;
  reasoningEffort?: ProviderReasoningEffort;
  /** Effective effort held for deferred validation, or the resulting launch outcome. */
  claudeEffort?: {
    state: "deferred" | "applied" | "native_default";
    effort: ProviderReasoningEffort;
  };
  mode?: string;
  planMode?: boolean;
  restrictWrites?: boolean;
  closeoutOwner?: boolean;
  prAlertTransfer?: PrAlertTransfer;
  claudeAccountId?: string;
  auth?: AuthSession;
  /** Native authorization explicitly selected at launch. */
  useHostAuth?: true;
  allowedTriggers?: string[];
  /** Send trigger ids already announced to the owner; one notice per id. */
  blockedTriggerNotices?: string[];
  agentSessionId?: string;
  /** Cursor transcript position before the latest restore; excludes earlier activity from state. */
  cursorRestoreBoundary?: CursorRestoreBoundary;
  /** Start of the latest Codex restore generation for rollout state classification. */
  codexRestoreStartedAt?: string;
  prompt: string;
  originalTaskPrompt?: string;
  startupAttachmentIds?: string[];
  spawnIntent?: DurableSpawnIntent & { keepClaudePreflightAuthorization?: boolean };
  spawnReceipt?: DurableSpawnReceipt;
  /** A completed source whose successor has yet to launch. */
  pendingCompletedRespawnSource?: CompletedRespawnSource;
  /** A successor may have received its startup input on the launch command line. */
  pendingRespawnArgvLaunch?: { agentLaunchId: string; launchCommand: string; auth?: AuthSession };
  taskDispatchReceipt?: TaskDispatchReceipt;
  branch: string;
  branchSource?: BranchSource;
  pr?: SessionPrBinding;
  worktree: boolean;
  worktreePath: string;
  tmuxSession: string;
  launchCommand: string;
  /** Opaque identity shared only by one agent launch and its process tree. */
  agentLaunchId?: string;
  taskStatusRevision?: number;
  taskStatus?: TaskStatusDeclaration;
  /** declarationKey of the needs_input declaration whose attention was last notified. */
  notifiedDeclaration?: string;
  /** Count of real task-status writes; keys a declaration even when two writes share a timestamp. */
  taskStatusWriteSeq?: number;
  status: SessionStatus;
  /** "memory_shed" is written only by the critical memory shed's session stop. */
  stopReason?: "manual_pause" | "stale_timeout" | "memory_shed" | "token_budget" | "runtime_lost";
  tokenBudgetOverride?: boolean;
  tokenUsage?: SessionTokenUsageRecord;
  preflightTokenUsage?: PreflightTokenUsageRecord;
  createdAt: string;
  updatedAt: string;
  /** Latest successful restore; restarts the stale-parking idle window. */
  restoredAt?: string;
  lastOpenedAt?: string;
  retainInList?: boolean;
  slots?: SessionSlots;
  /** Distinguishes a captured empty terminal slot state from a legacy record. */
  terminalSlotsCaptured?: true;
  selfDestruct?: SelfDestructConfig;
  sidecarNames?: string[];
  // Sidecar names that were tmux-alive at park time (stale_timeout), replayed
  // on wake by finishStaleWake. Absent once the session has woken.
  staleSidecars?: string[];
  sidecarPorts?: Record<string, Record<string, number>>;
  /**
   * Pane identity of each sidecar's CURRENT instance, keyed by sidecar name.
   * Written on the sidecar OWNER's record (the workspace anchor for a
   * desk-shared sidecar, the session itself for an mcp sidecar).
   */
  sidecarProcs?: Record<string, SidecarProcessIdentity>;
  /** Restore-owned sidecar launches not yet acknowledged as configured commands. */
  sidecarLaunches?: Record<string, string>;
  pipeline?: SessionPipelineState;
  queuedMessages?: SessionQueuedMessagesState;
  /** Durable held-send retry stamps. Null prevents replay of unreadable stamps. */
  heldSendStamps?: Array<{ keyDigest: string; messageDigest: string }> | null;
  /** Internal final-answer fences; null retains malformed metadata fail-closed. */
  finalQuestionAnswers?: FinalQuestionAnswerBinding[] | null;
  /**
   * ISO time of a launch or send whose submit never confirmed. Every typed
   * send holds while set. A launch hold clears on the first transcript
   * activity after it; a send's hold (with `queuedMessageTyped`) clears only
   * on the agent's ack of that text, or releases once it has stood past
   * `SUBMIT_HOLD_CEILING_MS` with the agent at its prompt. Read from the legacy
   * `launchUnconfirmedAt` on older records.
   */
  submitUnconfirmedAt?: string;
  /**
   * Internal association between the active hold and its requested input.
   * Null retains malformed metadata fail-closed as unresolved input.
   */
  submitInputReceipt?: {
    message: string;
    at: string;
    matchingFailedAt?: string;
    restoreGenerationUnknown?: true;
  } | null;
  /**
   * A message already typed into the pane (and so off the queue) whose
   * submit ack is still pending, or never came (with `submitUnconfirmedAt`).
   * `ackBaseline` is the ack scan's pre-send transcript position. Restart can
   * requeue an ordinary message without a hold or positive ack. A ToDo resume
   * wake holds for reconciliation and never requeues automatically.
   */
  queuedMessageTyped?: {
    message: string;
    typedAt: string;
    ackBaseline?: SubmitAckBaseline;
    todoResumeWake?: TodoResumeWakeOrigin;
    consentHeld?: true;
  };
  /**
   * Text an unconfirmed send already put back at the queue head once. Its
   * next unconfirmed submit releases the hold instead of re-queuing it again.
   */
  submitRequeuedMessage?: string;
  /**
   * A send the agent never acked, after its one re-queue or past the hold
   * ceiling: the hold is released, the text shown with Retry and Dismiss until the user acts.
   */
  submitFailedMessage?: {
    message: string;
    at: string;
    todoResumeWake?: TodoResumeWakeOrigin;
    consentHeld?: true;
  };
  scheduledWake?: SessionScheduledWakeState;
  intervalWake?: SessionIntervalWakeState;
  dailyWake?: SessionDailyWakeState;
  /**
   * Pid (and start time) of the pane's interactive claude that last reported
   * agentSessionId for agentLaunchId; a session-id change is accepted only from
   * it. Ignored when agentLaunchId differs.
   */
  claudeStatusOwner?: ClaudeStatusOwner;
  rateLimitedAt?: string;
  /** Known active provider reset instant, ISO UTC; absent when unknown or cleared. */
  rateLimitResetAt?: string;
  rateLimitClearFence?: {
    agentLaunchId: string | null;
    /** Source key -> captured occurrence count; unkeyed readers use the file path. */
    sourceOrdinals: Record<string, number>;
    paneLatched: boolean;
  };
  /** One continue ping per account change: key is `generation:effectiveAccountId`, written before the send. */
  authChangePing?: {
    key: string;
    attempts: number;
    pinged: boolean;
    /** Quota release has not completed its clear; no provider delivery has started. */
    clearPending?: boolean;
  };
  serverErrorAt?: string;
  serverErrorReactivationAttempts?: number;
  todoNudge?: { fingerprint: string; attempts: number };
  snapshotNudge?: { fingerprint: string; attempts: number };
  /** Internal automatic restore budget for this loss episode. */
  runtimeRecovery?: RuntimeRecoveryRecord;
  /** Daemon Waiting automation for one task revision. */
  taskReminder?: {
    revision: number;
    attempts: number;
    attemptedAt: string;
    clarified?: true;
    escalated?: true;
  };
  todoHoldWakes?: TodoHoldWakeState[];
  stateSubscriptions?: SessionStateSubscription[];
  error?: string;
  /** Internal provenance for a retained session error; absent on legacy records. */
  errorSource?: "inferred_runtime_exit" | "runtime_probe" | "other";
  /** Presence distinguishes initialized ledgers from pre-ToDo records. */
  todoLedgerVersion?: 1;
}

export interface RateLimitClearResult {
  sessionId: string;
  state: SessionState;
  deliveryScheduled: boolean;
}

// Terminal-for-lifecycle predicate. Gates ~16 session-service.ts call sites
// and reap.ts's sidecar-claims sweep — one definition, never two copies.
export function isTerminalSessionStatus(
  status: SessionRecord["status"],
): status is "completed" | "killed" {
  return status === "completed" || status === "killed";
}

export function hasRetainedSessionError(
  session: Pick<SessionRecord, "status" | "error">,
  state?: SessionState,
): boolean {
  return (
    !isTerminalSessionStatus(session.status) &&
    (session.status === "errored" || Boolean(session.error?.trim()) || state === "error")
  );
}

// respawn()'s own gate. One definition consumed by the hint builders in
// session-service.ts and cli.ts so a hint can never name respawn for a
// status respawn's own throw would reject.
export function isRespawnableStatus(
  status: SessionRecord["status"],
): status is "completed" | "killed" | "errored" {
  return status === "completed" || status === "killed" || status === "errored";
}

export interface ServiceInstanceRecord {
  sessionId: string;
  project: string;
  serviceId: string;
  port?: number;
  command: string;
  cwd: string;
  tmuxSession: string;
  status: ServiceInstanceStatus;
  createdAt: string;
  updatedAt: string;
  error?: string;
}

export interface SessionDeskMember {
  id: string;
  agent: AgentName;
  status: SessionStatus;
  state: SessionState;
  runtimeAlive: boolean;
}

export interface CompleteDeskResponse {
  completedIds: string[];
  /** Summed over members; present when the archives listed unverified files. */
  closeout?: CloseoutReport;
  lifecycle: SessionLifecycleSnapshot;
}

export type LifecycleAction = "complete" | "restore" | "reopen";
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

export interface SidecarPortView {
  id: string;
  env: string;
  port: number;
  /** Host TCP listener presence; null when observation is unavailable or invalidated. */
  listening: boolean | null;
}

// A desk-shared (non-mcp) project sidecar's `tmuxSession` is
// `${anchorId}--${name}`; a per-session (mcp) sidecar's is
// `${sessionId}--${name}` — this is the sole source of the pane name outside
// the daemon (web terminal attach, CLI `spur sidecar` commands).
export interface SessionSidecarView {
  name: string;
  alive: boolean;
  /** Configured URL with a live recorded launcher and reserved TCP listener. */
  url?: string;
  ports: SidecarPortView[];
  tmuxSession: string;
  /** Elapsed seconds since the recorded identity's process start; omitted when unresolvable. */
  ageSeconds?: number;
  /** True once ageSeconds has reached sidecarGc.maxAgeWarnMinutes; omitted (falsy) otherwise. */
  ageWarn?: boolean;
  /** True when the sidecar's tmux session exists but its pane has exited
   * (remain-on-exit); omitted otherwise. */
  deadPane?: boolean;
}

export interface SessionView extends Omit<
  SessionRecord,
  | "queuedMessages"
  | "heldSendStamps"
  | "queuedMessageTyped"
  | "submitFailedMessage"
  | "finalQuestionAnswers"
  | "submitInputReceipt"
  | "prAlertTransfer"
  | "agentLaunchId"
  | "claudeEffort"
  | "claudeStatusOwner"
  | "taskStatusRevision"
  | "taskStatus"
  | "notifiedDeclaration"
  | "taskStatusWriteSeq"
  | "triggerBirthKey"
  | "triggerBirthRequest"
  | "handoffIdempotency"
  | "telegramHandoffCompletion"
  | "handoffSourceId"
  | "handoffLaunchUnconfirmed"
  | "blockedTriggerNotices"
  | "spawnIntent"
  | "pendingCompletedRespawnSource"
  | "pendingRespawnArgvLaunch"
  | "taskDispatchReceipt"
  | "sidecarLaunches"
  | "tokenUsage"
  | "preflightTokenUsage"
  | "cursorRestoreBoundary"
  | "codexRestoreStartedAt"
  | "restoredAt"
  | "errorSource"
  | "terminalSlotsCaptured"
  | "snapshotNudge"
  | "runtimeRecovery"
  | "taskReminder"
  | "todoHoldWakes"
  | "authChangePing"
  | "useHostAuth"
  | "pipeline"
> {
  queuedMessageTyped?: Omit<
    NonNullable<SessionRecord["queuedMessageTyped"]>,
    "todoResumeWake" | "consentHeld"
  >;
  submitFailedMessage?: Omit<
    NonNullable<SessionRecord["submitFailedMessage"]>,
    "todoResumeWake" | "consentHeld"
  >;
  authChangePing?: Omit<NonNullable<SessionRecord["authChangePing"]>, "clearPending">;
  spawnIntent?: Omit<
    DurableSpawnIntent,
    "closeoutTakenFrom" | "telegramRoute" | "completedRespawnSource"
  >;
  /** The stored pipeline without its retry bookkeeping (`stepNotLanded`). */
  pipeline?: Omit<SessionPipelineState, "stepNotLanded">;
  lifecycle: SessionLifecycleSnapshot;
  runtimeAlive: boolean;
  coldPromptAvailable?: true;
  workspaceExists: boolean;
  recoveryRestriction?: SessionNotRestorablePayload;
  state: SessionState;
  stateSource?: StateSource;
  /** The current input hold cannot safely be submitted. */
  submitInputUnknown?: true;
  /** Pending question, Claude menu or interface consent the session waits on. */
  request?: SessionRequestView;
  /** Detected native dialog a human message cancels before delivery. */
  nativePrompt?: "codex_mcp_permission";
  stateHistory?: SessionStateTransition[];
  hasUnseenAttention?: boolean;
  lastActivityAt: string;
  artifacts: SessionArtifact[];
  /** True only when a nested-artifact budget cut the walk short; omitted otherwise. */
  artifactsTruncated?: boolean;
  services: ServiceInstanceView[];
  sidecars: SessionSidecarView[];
  workspaceAccess?: SessionWorkspaceAccess;
  deskGroupMembers?: SessionDeskMember[];
  claudeAccounts?: { id: string; label?: string; authenticated: boolean }[];
  activeClaudeAccountId?: string;
  authError?: string;
  queuedMessages?: SessionQueuedMessagesView;
  tokenUsageView?: SessionTokenUsageView;
  preflightTokenUsageView?: PreflightTokenUsageView;
  tokenBudgetView?: TokenBudgetView;
  /**
   * Send now / flush response only: the message was queued at the head
   * instead of typed. `no_interrupt`: the agent has no interrupt key and was
   * not waiting.
   */
  queuedAheadReason?: "no_interrupt";
  /** Request-local delivery evidence; never persisted. */
  sendOutcome?: SendOutcome;
}

export type SendOutcome =
  | { kind: "sent"; interrupted: boolean; confirmed?: boolean }
  | { kind: "queued"; reason?: "interrupt_guard" | "no_interrupt" }
  | { kind: "unknown" };

/**
 * Fields enrichDashboard strips: the runtime detail the dashboard listing never
 * renders. `launchCommand`, `stateSubscriptions`, `allowedTriggers`,
 * `agentSessionId` and `branchSource` are read only from the single-session
 * views, and together they were ~14% of the listing payload.
 */
export type DashboardOmittedField =
  | "queuedMessages"
  | "heldSendStamps"
  | "queuedMessageTyped"
  | "submitFailedMessage"
  | "finalQuestionAnswers"
  | "submitInputReceipt"
  | "prAlertTransfer"
  | "cursorRestoreBoundary"
  | "codexRestoreStartedAt"
  | "restoredAt"
  | "pipeline"
  | "sidecarNames"
  | "sidecarPorts"
  | "launchCommand"
  | "stateSubscriptions"
  | "allowedTriggers"
  | "agentSessionId"
  | "agentLaunchId"
  | "claudeEffort"
  | "claudeStatusOwner"
  | "taskStatusRevision"
  | "taskStatus"
  | "notifiedDeclaration"
  | "taskStatusWriteSeq"
  | "triggerBirthKey"
  | "triggerBirthRequest"
  | "handoffIdempotency"
  | "telegramHandoffCompletion"
  | "handoffSourceId"
  | "handoffLaunchUnconfirmed"
  | "blockedTriggerNotices"
  | "spawnIntent"
  | "pendingCompletedRespawnSource"
  | "pendingRespawnArgvLaunch"
  | "sidecarLaunches"
  | "branchSource"
  | "tokenUsage"
  | "preflightTokenUsage"
  | "errorSource"
  | "terminalSlotsCaptured"
  | "snapshotNudge"
  | "runtimeRecovery"
  | "taskReminder"
  | "todoHoldWakes"
  | "authChangePing"
  | "useHostAuth";

export interface DashboardSessionView extends Omit<SessionRecord, DashboardOmittedField> {
  queuedMessageTyped?: SessionView["queuedMessageTyped"];
  submitFailedMessage?: SessionView["submitFailedMessage"];
  authChangePing?: SessionView["authChangePing"];
  spawnIntent?: SessionView["spawnIntent"];
  lifecycle: SessionLifecycleSnapshot;
  runtimeAlive: boolean;
  workspaceExists: boolean;
  recoveryRestriction?: SessionNotRestorablePayload;
  state: SessionState;
  stateSource?: StateSource;
  submitInputUnknown?: true;
  request?: SessionRequestView;
  nativePrompt?: "codex_mcp_permission";
  hasUnseenAttention?: boolean;
  lastActivityAt: string;
  slots?: SessionSlots;
  hasServiceIssues?: boolean;
  runningSidecarNames?: string[];
  sidecars?: SessionSidecarView[];
  deskGroupMembers?: SessionDeskMember[];
  tokenUsageView?: SessionTokenUsageView;
  preflightTokenUsageView?: PreflightTokenUsageView;
  tokenBudgetView?: TokenBudgetView;
}

export type SidecarStopReport =
  | { outcome: "reaped" }
  | { outcome: "partial"; survivors: readonly number[]; unverifiedPorts?: readonly number[] }
  | { outcome: "nothing-to-stop" };

export type SidecarStopView = SessionView & { sidecarStop: SidecarStopReport };

export type SidecarStartView = SessionView & {
  configRejected?: { path: string; error: string };
};

// Dropped from the list projection because they are the byte-heavy or
// filesystem-walk-backed fields: `artifacts`/`artifactsTruncated` require a
// per-session recursive readdir+stat walk, `stateHistory` and the prompt
// bodies dominate the pretty-printed payload at production scale. Full
// detail for all six stays on GET /sessions/:id (SessionView via `get`).
// Not exported — no consumer outside this file needs the field-name union
// itself, only the resulting `SessionListItemView` shape.
type SessionListOmittedField =
  | "artifacts"
  | "artifactsTruncated"
  | "stateHistory"
  | "launchCommand"
  | "prompt"
  | "originalTaskPrompt";

export type SessionListItemView = Omit<SessionView, SessionListOmittedField>;

export type SessionListView = SessionListItemView | DashboardSessionView;

export interface SessionWorkspaceAccessItem {
  label: string;
  kind: WorkspaceAccessItemKind;
  value: string;
}

export interface SessionWorkspaceAccess {
  items: SessionWorkspaceAccessItem[];
}

export interface ServiceInstanceView extends ServiceInstanceRecord {
  runtimeAlive: boolean;
  state: ServiceInstanceState;
  lastActivityAt: string;
  problemRuleIds: string[];
}

export interface PreflightRequest {
  project: string;
  prompt: string;
  agent?: AgentName;
  authAccountId?: string | null;
  overrides?: SpawnOverrides;
  preflightBatchId?: string;
}

export interface PreflightResponse {
  branch: string | null;
  preflightBatchId: string;
  preflightTokenUsageView: PreflightTokenUsageView;
}

export interface BranchExistsResponse {
  exists: boolean;
  remote: boolean;
  checkedOutAt: string | null;
}

export interface SpawnSessionRequest {
  project: string;
  prompt?: string;
  attachments?: SendMessageAttachment[];
  steps?: string[];
  agent?: AgentName;
  model?: string;
  reasoningEffort?: ProviderReasoningEffort;
  mode?: string;
  planMode?: boolean;
  restrictWrites?: boolean;
  allowedTriggers?: string[];
  prAlertOwner?: boolean;
  branch?: string;
  overrides?: SpawnOverrides;
  reuseWorkspaceSessionId?: string;
  /** Existing task id in the same project; default: a new task, or the joined desk's task. */
  taskId?: string;
  originalTaskPrompt?: string;
  bareSpawnMessage?: boolean;
  configPath?: string;
  preflightBatchId?: string;
  slots?: { links?: SessionLink[] };
  /** Background spawn only: require this tracker item to be unworked in the selected project. */
  backlogUrl?: string;
  selfDestruct?: SelfDestructConfig;
  bootstrap?: boolean;
  /** Saved provider account; omitted or null selects the managed Auto pool. */
  authAccountId?: string | null;
  /** Human selection of a distinct native Claude or Codex login. */
  useHostAuth?: true;
  /** Compatibility alias for a Claude profile. */
  claudeAccountId?: string;
  subscriptions?: SubscribeSessionStatesRequest[];
  idempotencyKey?: string;
  /** Human override: start on an account in quota cooldown and clear that cooldown. Never persisted. */
  forceQuota?: boolean;
}

export interface SpawnSessionResponse extends SessionView {
  replayed?: true;
}

export interface DurableSpawnReceipt {
  version: 1;
  acceptedAt: string;
}

export type TaskDispatchWorktreePlan =
  | { kind: "fresh"; observed: string | null; homeId: string; branch: string }
  | {
      kind: "join";
      observed: string | null;
      homeId: string;
      workspacePath: string;
      checkoutIdentity: string;
      branch: string;
    };

export interface TaskDispatchReceipt {
  runId: string;
  project: string;
  taskId: string;
  sessionId: string;
  plan: TaskDispatchWorktreePlan;
}

export interface CompletedRespawnSource {
  id: string;
  project: string;
  workspaceId: string;
  tmuxSession: string;
  createdAt: string;
  agentLaunchId?: string;
  panes: { pid: number; starttime: number }[];
}

export interface DurableSpawnIntent {
  version: 1;
  phase: "queued" | "workspace_ready" | "launching" | "submitted";
  request: Omit<SpawnSessionRequest, "attachments" | "configPath" | "forceQuota">;
  mode?: { name: string; skill: string };
  defaultBranch: string;
  preflightBatchId: string;
  startupAttachments: { id: string; name: string }[];
  launchSelection: {
    model?: string;
    reasoningEffort?: ProviderReasoningEffort;
    reasoningVariantNames?: string[];
  };
  submission: {
    state: "pending" | "uncertain" | "confirmed";
    uncertainAt?: string;
    message?: string;
    ackBaseline?: SubmitAckBaseline;
  };
  pane?: { pid: number; starttime: number };
  telegramOrigin?: TelegramSpawnOrigin;
  telegramRoute?: TelegramRouteSnapshot;
  completedRespawnSource?: CompletedRespawnSource;
  /** Closeout owners this launch took; given back if the launch finally fails. */
  closeoutTakenFrom?: string[];
}

/**
 * Manual Telegram ingress and source provenance for canonical topic assignment.
 * Source adapter spawn options only; never accepted from the HTTP body.
 */
export type TelegramSpawnOrigin = Pick<
  TelegramReplyTarget,
  "projectId" | "sourceId" | "chatId" | "messageThreadId"
>;

export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export const MAX_ATTACHMENTS = 10;

export interface SendMessageAttachment {
  name: string;
  data: string; // base64
}

export interface SendMessageRequest {
  message: string;
  attachments?: SendMessageAttachment[];
  queue?: boolean;
  interrupt?: boolean;
  /** Human override: clear the session usage limit before delivery. */
  forceQuota?: boolean;
  /** Operator plain-text input that can be accepted before native resume. */
  wakeIfStopped?: boolean;
}

export interface ColdPromptReceipt {
  sessionId: string;
  queued: true;
}

export interface HeldSendReceipt extends ColdPromptReceipt {
  holdForConsent: string;
}

export interface TelegramBotIdentity {
  id: number;
  username?: string;
}

export type SourceInfoResponse =
  | { sessionId: string; source: null }
  | {
      sessionId: string;
      source: "telegram";
      projectId: string;
      sourceId: string;
      chatId: number;
      messageThreadId?: number;
      bot: TelegramBotIdentity | null;
    };

export const SOURCE_INFO_BINDING_REJECTIONS = [
  "none",
  "no-retained-target",
  "session-terminal",
  "source-unavailable",
  "not-telegram",
  "chat-unconfigured",
  "not-forum",
  "chat-mismatch",
  "topic-missing",
  "topic-deleting",
  "binding-mismatch",
] as const;
export type SourceInfoBindingRejection = (typeof SOURCE_INFO_BINDING_REJECTIONS)[number];

export interface SourceInfoDiagnostics {
  provenance: "retained" | "configured" | "none";
  projectConfigured: boolean;
  sourcePresent: boolean;
  sourceType: "telegram" | "other" | "absent";
  chatIdConfigured: boolean;
  forum: boolean;
  bindingValid: boolean;
  bindingRejection: SourceInfoBindingRejection;
  runtime: Pick<RuntimeInfo, "version" | "buildId">;
}

export interface SourceReplyButton {
  text: string;
  value: string;
}

export interface SourceReplyRequest {
  message: string;
  buttons?: SourceReplyButton[];
  images?: SendMessageAttachment[];
}

export interface SourceReplyResponse {
  ok: true;
  source: "telegram";
  sessionId: string;
  projectId: string;
  sourceId: string;
  chatId: number;
  messageThreadId?: number;
  buttons?: number;
  images?: number;
}

export interface SourceSettleResponse {
  ok: true;
  sessionId: string;
  settled: boolean;
}

export interface SourcePollEnableResponse {
  ok: true;
  sessionId: string;
  projectId: string;
  cleared: { sourceId: string; prNumber: number }[];
}

export type WakeTarget = "scheduled" | "interval" | "daily";

export interface ScheduleSessionWakeRequest {
  at?: string;
  delayMs?: number;
  intervalMs?: number;
  dailyAt?: string[];
  stopCondition?: string;
  message?: string;
}

export interface UpdateSessionWakeMessageRequest {
  target: WakeTarget;
  message: string;
}

export interface DispatchSessionWakeRequest {
  target: WakeTarget;
  dispatch: true;
}

export interface RunServiceRequest {
  command: string;
  cwd: string;
  port?: number;
}

export interface StartSidecarRequest {
  callerSidecarName?: string;
  callerSidecarDepth?: number;
  clearPort?: number;
}

export interface SidecarPortConflictCandidate {
  portId: string;
  env: string;
  port: number;
  owner?: string;
  /** Session/sidecar name that recorded a reservation for this port, when known. */
  reservedBy?: string;
  /** Attributed foreign listener, when the port is host-occupied by an untracked process. */
  holder?: { pid: number; cwd: string | null };
  /** False for a port already claimed by a sibling portId in this same attempt: clearing it would break that other reservation. */
  clearable?: boolean;
}

export interface SidecarPortConflictPayload {
  code: "sidecar_port_busy";
  sidecarName: string;
  candidates: SidecarPortConflictCandidate[];
}

export type OpenPrAction = "leave_open" | "close";

export interface CompleteSessionRequest {
  operationId?: string;
  scope?: "session" | "desk";
  prAction?: OpenPrAction;
  skipPrCheck?: boolean;
  skipRuntimeTeardown?: boolean;
}

export type TodoActor =
  | { kind: "agent"; agent: AgentName; sessionId: string }
  | { kind: "human"; origin: "cli" | "ui" | "mcp" | "telegram" }
  | { kind: "system"; source: "spawn" | "legacy_migration" | "handoff" };

export type TodoWaitTarget = { kind: "pr"; url: string } | { kind: "session"; sessionId: string };

export type TodoBlocker =
  | { kind: "external"; waitFor?: TodoWaitTarget[] }
  | { kind: "human"; requiredAction: string };

export interface TodoHandoffRef {
  sessionId: string;
  itemId: string;
}

interface TodoEventBase {
  version: 1;
  eventId: string;
  sessionId: string;
  at: string;
  actor: TodoActor;
}

export type TodoEvent =
  | (TodoEventBase & {
      type: "item_added";
      itemId: string;
      text: string;
      reason: string;
      handoffFrom?: TodoHandoffRef;
    })
  | (TodoEventBase & {
      type: "item_completed";
      itemId: string;
      reason: string;
    })
  | (TodoEventBase & {
      type: "item_cancelled";
      itemId: string;
      reason: string;
      handoffTo?: TodoHandoffRef;
    })
  | (TodoEventBase & {
      type: "item_held";
      itemId: string;
      reason: string;
      blocker: TodoBlocker;
    })
  | (TodoEventBase & {
      type: "item_resumed";
      itemId: string;
    })
  | (TodoEventBase & {
      type: "finish_override_recorded";
      reason: string;
      unfinishedItemIds: string[];
    });

export interface TodoItemProjection {
  id: string;
  text: string;
  status: "open" | "held" | "completed" | "cancelled";
  added: { reason: string; actor: TodoActor; at: string };
  handoffFrom?: TodoHandoffRef;
  handoffTo?: TodoHandoffRef;
  latestTransition?: {
    type: "completed" | "cancelled" | "held" | "resumed";
    reason?: string;
    blocker?: TodoBlocker;
    actor: TodoActor;
    at: string;
  };
  history: TodoEvent[];
}

export interface TodoProjection {
  revision: string;
  status: "active" | "held" | "resolved";
  counts: {
    total: number;
    open: number;
    held: number;
    completed: number;
    cancelled: number;
  };
  items: TodoItemProjection[];
  finishOverrides: TodoEvent[];
}

/** One ledger behind a task ToDo view: the shared task ledger per session, or a pre-task session's. */
export interface TaskTodoSource {
  sessionId: string;
  kind: "task" | "session";
  /** Last event id of the session's own events; null when its ledger is unreadable. */
  revision: string | null;
}

export interface TaskTodoView {
  project: string;
  taskId: string;
  sources: TaskTodoSource[];
  items: Array<TodoItemProjection & { sessionId: string }>;
}

export type TodoMutationRequest =
  | { action: "add"; text: string; reason: string }
  | { action: "complete"; itemId: string; reason: string }
  | { action: "cancel"; itemId: string; reason: string }
  | {
      action: "hold";
      itemId: string;
      reason: string;
      blocker: "external" | "human";
      requiredHumanAction?: string;
      waitFor?: TodoWaitTarget[];
    }
  | { action: "resume"; itemId: string };

export type WorkSnapshotTrigger = "manual" | "timer" | "hook" | "event" | "final";

export interface WorkSnapshotMeta {
  version: number;
  at: string;
  sessionId: string;
  taskId?: string;
  project: string;
  agent: AgentName;
  model: string | null;
  branch: string | null;
  headSha: string | null;
  dirty: boolean | null;
  todoRevision: string;
  links: SessionLink[];
  trigger: WorkSnapshotTrigger;
  final: boolean;
}

export interface WorkSnapshot extends WorkSnapshotMeta {
  content: string;
}

export interface WorkSnapshotFreshness {
  /** Whole seconds since the snapshot, never negative. */
  ageSeconds: number;
  /** ISO instant of the agent's first own work after `at`; null when none. */
  activitySince: string | null;
  /** Commits on HEAD after the snapshot's headSha; null when not countable. */
  commitsSince: number | null;
  /** The agent worked more than freshnessMinutes after `at`. */
  stale: boolean;
}

export interface WorkSnapshotRead extends WorkSnapshot {
  freshness: WorkSnapshotFreshness;
  /** Completed ToDo items; present only when requested. Null: ledger unreadable. */
  done?: TodoItemProjection[] | null;
}

export interface LatestSnapshotEntry {
  sessionId: string;
  status: SessionStatus;
  /** Last observed state, not re-checked; null when never observed. */
  state: SessionState | null;
  snapshot: WorkSnapshotRead;
}

export interface WriteSnapshotRequest {
  content: string;
  final?: boolean;
}

export interface KillSessionRequest {
  force?: boolean;
  prAction?: OpenPrAction;
  skipPrCheck?: boolean;
}

// `force`: bypass the P2 (env-rooted) duplicate-agent launch guard — see
// assertNoForeignAgentForSession in session-service.ts. Never bypasses the P1
// (pane-rooted) survivor check; a pid that survives SIGKILL always refuses.
export interface RestoreSessionRequest {
  operationId?: string;
  restart?: boolean;
  force?: boolean;
  overrideTokenBudget?: boolean;
  /** Human override: bind on an account in quota cooldown and clear that cooldown. */
  forceQuota?: boolean;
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

export interface GithubPrCheckUnavailablePayload {
  code: "github_pr_check_unavailable";
  sessionId: string;
  pr: SessionPrBinding | null;
  rateLimited: boolean;
}

export interface SessionNotRestorablePayload {
  code: "session_not_restorable";
  sessionId: string;
  reason: string;
  availableActions: ("force_kill" | "respawn")[];
}

export interface SpawnBatchConflictPayload {
  code: "spawn_in_progress" | "spawn_committed" | "spawn_failed";
  sessionId: string;
  error: string;
}

export interface IdempotencyKeyConflictPayload {
  code: "idempotency_key_conflict";
  sessionId: string;
  error: string;
}

/** 409: every candidate account of the provider is in quota cooldown. */
export interface AccountCooldownPayload {
  code: "account_cooldown";
  error: string;
  provider: "claude" | "codex" | null;
  cooldownUntil: string | null;
}

/** 409: the session is latched on a usage limit. */
export interface SessionRateLimitedPayload {
  code: "session_rate_limited";
  error: string;
  sessionId: string;
  resetAt: string | null;
}

export interface RespawnSessionRequest {
  prompt?: string;
  attachments?: SendMessageAttachment[];
  startupAttachmentIds?: string[];
  terminateSessionId?: string;
  forceKillSource?: boolean;
  agent?: AgentName;
  model?: string;
  reasoningEffort?: ProviderReasoningEffort | null;
  /** Saved account or null for Auto. Omission preserves the source choice. */
  authAccountId?: string | null;
  /** Human selection of a distinct native Claude or Codex login. */
  useHostAuth?: true;
  /** Human override: start on an account in quota cooldown and clear that cooldown. */
  forceQuota?: boolean;
}

export interface HandoffSessionRequest {
  agent: AgentName;
  model?: string;
  reasoningEffort?: ProviderReasoningEffort | null;
  notes?: string;
  idempotencyKey?: string;
}

export interface HandoffIdempotencyReceipt {
  key: string;
  request: Omit<HandoffSessionRequest, "idempotencyKey">;
  successorId: string;
  movedTodoItems: number;
}

export interface HandoffSessionResponse extends SessionView {
  movedTodoItems: number;
  replayed?: true;
}

export interface SessionBranchRenameRequest {
  name: string;
  project: string;
  cwdRoot: string;
}

export interface UpdateSessionSlotsRequest {
  title?: string;
  clearTitle?: boolean;
  setTitleIfAbsent?: boolean;
  source?: SessionSlotTitleSource;
  links?: SessionLink[];
  unlinkLabels?: string[];
  tags?: string[];
  untags?: string[];
}

export type SessionSlotTitleResult = "updated" | "cleared" | "unchanged" | "blocked";

export interface SessionSlotsUpdateResult {
  titleResult: SessionSlotTitleResult;
  message?: string;
}

export interface UpdateSessionSlotsResponse extends SessionView {
  slotUpdate: SessionSlotsUpdateResult;
}

export interface ProjectListEntry {
  id: string;
  name: string;
  configured: boolean;
  prefix: string;
  path: string;
  kind?: "project" | "shepherd";
  modes?: Record<string, SessionModeConfig>;
}

// What a spawn would resolve to for this project+agent if the request named
// neither field. Lets a client preselect a concrete option instead of a
// "server decides" sentinel; `model` is null when the agent has no configured
// or built-in default.
export interface SpawnDefaultsResponse {
  model: string | null;
  reasoningEffort: ProviderReasoningEffort | null;
  worktree: boolean;
}

// GET /projects/cron. Values come from the running config; "added" rows carry
// owner-file values. Built field by field, never spread from config.
export type CronDiskState = "same" | "changed" | "added" | "removed" | "unknown";

export type CronOwnerState =
  | { state: "loaded"; path: string; revision: string; changed: boolean }
  | { state: "invalid"; path: string; revision: string; error: string }
  | { state: "ambiguous"; failedFiles: CronFailedConfigFile[] }
  | { state: "project_removed" };

// A config file that failed to load; never claimed as a project's owner.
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

export interface SessionLaunchOptions {
  project: string;
  agent: AgentName;
  model: string | null;
  mode: string | null;
  modes: readonly string[];
}

export interface CreateProjectRequest {
  displayName: string;
  prefix: string;
  path?: string;
  createMissing?: boolean;
}

export interface CreateProjectResponse {
  id: string;
  entry: ProjectListEntry;
  projects: ProjectListEntry[];
}

export interface UpdateProjectRequest {
  displayName: string;
  prefix: string;
  path: string;
}

export interface UpdateProjectResponse {
  id: string;
  entry: ProjectListEntry;
  projects: ProjectListEntry[];
}

export interface DeleteProjectResponse {
  removedKind: "configured" | "unconfigured";
  projects: ProjectListEntry[];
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

export interface ConnectProjectConfigRequest {
  configPath: string;
}

export interface DisconnectProjectConfigRequest {
  configPath: string;
}

export interface ProjectConfigMutationResponse {
  ok: true;
  changed: boolean;
  configPath: string;
  projects: ProjectListEntry[];
}

export interface RuntimeInfo {
  buildId: string;
  lifecycleInstanceId: string;
  ok: true;
  apiVersion: number;
  version: string;
  pid: number;
  host: string;
  port: number;
  dataDir: string;
  worktreeDir: string;
  configPath: string;
  tmuxSocketName: string;
  uiPort: number;
  startedAt: string;
  tags: TagDefinition[];
}

export interface ServiceSourceRuleState {
  active: boolean;
  lastAlertAt?: string;
}

export interface ServiceSourceState {
  serviceId: string;
  lastTailLines: string[];
  rules: Record<string, ServiceSourceRuleState>;
}

export interface RuntimeLogCursorState {
  lastTailLines: string[];
}

export interface ConversationMessage {
  role: "user" | "assistant";
  text: string;
  timestampMs: number;
}

/**
 * JSON form of a submit-ack binding's pre-send transcript position. Persisted
 * with a typed queued message so a restarted daemon can rebind the same scan
 * (resumeAgentSubmitAckBinding) and see only turns recorded after the send.
 */
export type SubmitAckBaseline =
  | { agent: "claude"; file: string; size: number }
  | { agent: "codex"; offsets: Record<string, number> }
  | ({ agent: "cursor" } & CursorPersistedSubmitBaseline)
  | {
      agent: "opencode";
      sessionId: string;
      /** Newest user message at send time; null when the session had none. */
      after: { createdMs: number; id: string } | null;
    };

export type TranscriptEntry =
  | { kind: "message"; role: "user" | "assistant"; text: string; timestampMs?: number }
  | {
      kind: "tool";
      name: string;
      callId?: string;
      inputSummary?: string;
      output?: string;
      timestampMs?: number;
      /** Claude Bash call that touches the session's Spur tools; its input is not kept otherwise. */
      spurCall?: true;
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

export interface ConversationPage {
  sessionId: string;
  state: SessionState;
  messages: {
    index: number;
    role: "user" | "assistant";
    /** Store-agent chat view only: chat send, `[spur-action v1]` summary, or agent reply. */
    kind?: "chat" | "action" | "reply";
    text: string;
    timestampMs?: number;
    textTruncated?: boolean;
  }[];
  startIndex: number;
  totalEntries: number;
  nextFrom: number;
  hasMoreBefore: boolean;
  hasMoreAfter: boolean;
}

export interface ConversationResponse {
  messages: ConversationMessage[];
  entries: TranscriptEntry[];
  durationMs: number;
  state: SessionState;
  /** Absolute index of `entries[0]` within the full transcript. */
  startIndex: number;
  /** Total number of entries in the full transcript. */
  totalEntries: number;
  /** True when there are older entries before `startIndex` (startIndex > 0). */
  hasMore?: boolean;
}
