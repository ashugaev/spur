import { existsSync } from "node:fs";
import type { JiraIssue } from "../jira.js";
import type { RequestAnswer } from "../session-request.js";
import {
  isStaleParked,
  type AgentName,
  type SelfDestructConfig,
  type SendMessageAttachment,
  type SendMessageRequest,
  type SessionRecord,
  type SessionLaunchOptions,
  type SessionState,
  type SessionStatus,
  type SourceConfig,
  type SourceType,
  type TelegramSpawnOrigin,
  type TelegramBotIdentity,
  type TelegramConversation,
} from "../types.js";

export interface SpurEvent<T = unknown> {
  name: string;
  occurrenceId: string;
  projectId: string;
  sourceId: string;
  data?: T;
}

export interface SourceLogger {
  info?: (message: string) => void;
  warn?: (message: string) => void;
}

export interface SourceSessionListItem {
  id: string;
  project: string;
  agent: string;
  state: string;
  title?: string;
  /** Present when a message sent to this session would be dropped (stopped, error, killed). */
  inactive?: true;
  /** Current question of a pending declared request; a typed reply answers it. */
  request?: {
    id: string;
    questionIndex: number;
    questionCount: number;
    /** Option values of the current question, in order; a typed number picks one. */
    optionValues: string[];
    multiSelect: boolean;
  };
}

export interface SourceSpawnSessionRequest {
  project: string;
  prompt?: string;
  attachments?: SendMessageAttachment[];
  agent?: AgentName;
  model?: string;
  mode?: string;
  selfDestruct?: SelfDestructConfig;
  /** Origin source selects the canonical forum; ingress chat remains manual. */
  telegramOrigin?: TelegramSpawnOrigin;
}

export type SourceLaunchOptions = SessionLaunchOptions;

export interface SourceWorkSessionItem extends SourceSessionListItem {
  agent: AgentName;
  state: SessionState;
  status: SessionStatus;
  lastActivityAt: string;
  runtimeAlive: boolean;
  canContinue: boolean;
  restorable: boolean;
  mode?: string;
  model: string | null;
  prUrl?: string;
}

export interface SourceWorkbench {
  launchOptions(request: {
    project: string;
    agent?: AgentName;
    mode?: string;
  }): Promise<SourceLaunchOptions>;
  listSessions(): Promise<SourceWorkSessionItem[]>;
  getSession(sessionId: string): Promise<SourceWorkSessionItem>;
  completeSession(sessionId: string): Promise<void>;
  killSession(sessionId: string): Promise<void>;
  restoreSession(request: {
    sessionId: string;
    expectedProject: string;
  }): Promise<SourceWorkSessionItem>;
}

export interface SourceProjectListItem {
  id: string;
  name: string;
}

export interface SourceStartDeps<TConfig extends SourceConfig = SourceConfig> {
  sourceId: string;
  projectId: string;
  dataDir: string;
  config: TConfig;
  deferInitialSync?: boolean;
  /** Configured GitHub CI success send routes for this source generation. */
  githubCiPassedRoutes?: readonly string[];
  githubCiPassedActivation?: Promise<boolean>;
  intakeJiraIssues?(issues: readonly JiraIssue[]): Promise<void>;
  listSessions?(): Promise<SourceSessionListItem[]>;
  /** One session by id, same inclusion as listSessions. */
  getSession?(sessionId: string): Promise<SourceSessionListItem | null>;
  workbench?: SourceWorkbench;
  telegramConversations?: {
    ensureTopic(sessionId: string, origin: TelegramSpawnOrigin): Promise<TelegramConversation>;
    unwatch(sessionId: string, origin: TelegramSpawnOrigin): Promise<boolean>;
  };
  emit<TEvent = unknown>(name: string, data?: TEvent): void;
  signal: AbortSignal;
  logger: SourceLogger;
  spawnSession?(request: SourceSpawnSessionRequest): Promise<SourceSessionListItem>;
  prepareSessionMessage?(
    sessionId: string,
    request: Pick<SendMessageRequest, "message" | "attachments">,
  ): Promise<string>;
  /** The daemon's one answer path; every source answers through it. */
  answerRequest?(sessionId: string, answer: RequestAnswer): Promise<void>;
  /**
   * Every configured, non-shepherd project this daemon knows about — the
   * spawnable-project list for a source's own project picker. Filtered at
   * the daemon boundary (see `spawnableProjects` in `event-sources/index.ts`)
   * so no source module needs to know about `ProjectListEntry.kind` or
   * `configured`.
   */
  listProjects?(): Promise<SourceProjectListItem[]>;
  /**
   * Resolves this instance's own web UI base URL, lazily — called at the
   * moment a source actually needs it (voice transcription today), not at
   * source start. Returns `null` when this instance's web UI port cannot yet
   * be determined (an isolated daemon whose `isolated-ui` sidecar has no
   * reservation yet — see `resolveWebBaseUrl` in `ports.ts`); a source must
   * treat that as "disabled for now", never fall back to a guessed or
   * default port. `event-sources/index.ts` caches the first successful
   * resolution so every source module reads the same value and this isn't
   * re-resolved on every call.
   */
  resolveWebBaseUrl(): Promise<string | null>;
}

export interface SourceHandle {
  telegramBotIdentity?: TelegramBotIdentity;
  stop(): void | Promise<void>;
  runOnStart?(): void;
  activateJiraIntake?(): void;
  /**
   * github-source-specific: drops sessionId's entry from the handle's
   * in-process pending-poll-disabled override (see github.ts
   * pendingPollDisabledOverrides), so a session whose disk-registry write
   * failed still resumes polling from `poll-enable` without waiting for a
   * rebind, the end-of-cycle sweep, or handle recreation. Returns the PR
   * number that was pending, or null when nothing was pending for that
   * session. No other source type implements this.
   */
  clearPollDisabledOverride?(sessionId: string): number | null;
}

export interface SourceModule<TConfig extends SourceConfig = SourceConfig> {
  type: SourceType;
  start(deps: SourceStartDeps<TConfig>): Promise<SourceHandle>;
}

export interface SourceGroupController {
  activateJiraIntake(): void;
  telegramBotIdentity(projectId: string, sourceId: string): TelegramBotIdentity | null;
  stop(): void | Promise<void>;
  /**
   * Reaches a single running source handle by projectId/sourceId and, if it
   * implements SourceHandle.clearPollDisabledOverride (github sources only),
   * calls it. Returns null when the source is not running, is a different
   * type, or had nothing pending for that session.
   */
  clearPollDisabledOverride(projectId: string, sourceId: string, sessionId: string): number | null;
}

/**
 * Whether a session is eligible for a per-project source poll: it belongs to
 * the project, is either actively running or stale-parked (so a queued
 * replay can still land on it), and its worktree still exists on disk.
 */
export function isEligibleForSourcePoll(
  session: Pick<SessionRecord, "project" | "status" | "stopReason" | "worktreePath">,
  projectId: string,
): boolean {
  return (
    session.project === projectId &&
    (session.status === "running" || isStaleParked(session)) &&
    Boolean(session.worktreePath) &&
    existsSync(session.worktreePath)
  );
}
