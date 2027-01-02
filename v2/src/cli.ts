#!/usr/bin/env node

import {
  checkGitHubPollDisabled,
  collectHostInstallChecks,
  hasErrorSeverity,
  renderHostInstallChecks,
  resolveSystemdScope,
  runNpmInit,
  type ConfigRegistryPathEntry,
  type NpmInitTailscaleMode,
  type HostInstallCheck,
} from "./host-install.js";
import {
  byEntrySizeDesc,
  executePrune,
  formatCacheSizeGb,
  planCachePrune,
  prunableCandidates,
  type CachePlan,
  type CacheCandidate,
  type PruneOutcome,
} from "./cache-retention.js";
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { readJson } from "./github-app.js";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { emitKeypressEvents } from "node:readline";
import { createInterface as createPromptInterface } from "node:readline/promises";
import { setTimeout as sleep } from "node:timers/promises";
import type { AuthLogin } from "./auth-proxy.js";
import {
  AuthorizationCooldownError,
  authProviderSchema,
  type AuthAccountSummary,
  type AuthPool,
  type AuthProvider,
} from "./auth-accounts.js";
import { fileURLToPath, pathToFileURL } from "node:url";
import { cancel, isCancel, log, text } from "@clack/prompts";
import { Command, Option, type Help } from "commander";
import { registerReviewApp } from "./review-app.js";
import type { TaskKnowledge } from "./task-data.js";
import type { QueueRow, TaskDispatcher, TaskQueueView } from "./task-dispatcher.js";
import { TASK_ID_PATTERN } from "./task-id.js";
import { parseTaskStatusRequest } from "./task-status.js";
import type { AgentDefinitionView, TaskRunResult } from "./task-agents.js";
import type { OnDoneRule, TaskJournalEntry, TaskLink, TaskStatusDef } from "./task-store.js";
import type { TaskCleanupPreview, TaskCleanupReport } from "./task-retention.js";
import type { StatusSetView, TaskView } from "./tasks.js";
import {
  currentQuestion,
  type RequestQuestion,
  type SessionRequestView,
} from "./session-request.js";
import { parseSourceInfoDiagnostics } from "./source-info-diagnostics.js";
import {
  connectProjectConfig,
  deleteJson,
  disconnectProjectConfig,
  getBytes,
  getJson,
  getExistingJson,
  listProjects,
  patchJson,
  postJson,
  postPreflight,
  putJson,
  restartDaemonIfRunning,
  stopDaemonIfRunning,
  type RestartDaemonResult,
  type StopDaemonResult,
} from "./client.js";
import {
  defaultVoiceModelPath,
  assertConfigMayUseProdSlot,
  createProjectConfigScaffold,
  ensureInstanceConfig,
  findProjectConfigPath,
  findProjectConfigPathInDirectory,
  isDefaultInstanceConfigPath,
  loadConfig,
  loadInstanceConfigReadOnly,
  loadProjectConfig,
  writeProjectConfigScaffold,
} from "./config.js";
import { checkAgentProcessOwnership } from "./agent-processes.js";
import { recordReviewCommentsSeen } from "./comment-seen.js";
import { readSessionEventLog, type SpurLogEntry } from "./event-log.js";
import type { UsageReport } from "./usage-report.js";
import { appendAgentIssue, readAgentIssueLog, type AgentIssueRecord } from "./agent-issue-log.js";
import type { UserActionRecord } from "./user-action-log.js";
import type { StoreDoc } from "./stores.js";
import type { PageSummary } from "./pages.js";
import {
  accent,
  brandMark,
  brandLine,
  boldText,
  dimText,
  renderSessionDashboard,
  renderServiceCard,
  renderServiceList,
  renderRuntimeInfo,
  renderSessionCard,
  renderInteractiveSessionList,
  renderWaitingInputAlert,
  withSpinner,
  queuedMessageCount,
} from "./cli-view.js";
import { installHostSkillsForDaemonStart, renderHostSkillWarnings } from "./host-skills.js";
import { writeStderr, writeStdout } from "./io.js";
import { ensureNpmPinFile } from "./npm-prefix.js";
import { sortSessionsForList } from "./session-display.js";
import {
  isForeignAgentProcessMessage,
  isKillConfirmationRequiredMessage,
  isRestorableSession,
} from "./session-service.js";
import { normalizeSlotLinks } from "./session-slots.js";
import { sendErrorOutcome } from "./send-outcome.js";
import { writeFileAtomic } from "./session-memory.js";
import { sidecarCallerContextFromEnv, startSidecarRequestFromEnv } from "./sidecar-runtime.js";
import type { SidecarSweepResult } from "./sidecars/reap.js";
import { setTmuxSocketName, withTmuxSocketArgs } from "./runtime-tmux.js";
import { assertBranchNameMatches } from "./branch-name.js";
import { assertValidSharedMemoryScope } from "./shared-memory.js";
import { reinitUnits, runUpdate, runUpdateMonitor } from "./update.js";
import { readWebUnitOptions } from "./update-health.js";
import {
  buildMergedConfig,
  dropWorktreeInternalPaths,
  isInsideWorktreeDir,
  readConfigRegistryFile,
} from "./registry.js";
import { listSessions } from "./metadata.js";
import {
  createArtifactRetentionDeps,
  executeArtifactRetention,
  listAnchorArtifacts,
  planArtifactRetention,
  type ArtifactRetentionReport,
} from "./artifact-retention.js";
import { createGcDeps, executeSessionGc, planSessionGc, type GcReport } from "./session-gc.js";
import {
  measureDiskBudget,
  realDu,
  writeDiskBudgetReport,
  type DiskBudgetReport,
} from "./disk-budget.js";
import {
  containmentRel,
  createDiskGcDeps,
  executeDiskGc,
  measureBytes as measureDiskGcBytes,
  planBrowserRevisionCandidates,
  planBuildCacheGc,
  planNpmCap,
  planProfileGc,
  singletonLockLivePid,
  type DiskGcPlan,
  type DiskGcReport,
  type DiskGcReportCandidate,
} from "./disk-gc.js";
import { findBuildCacheDirs } from "./build-cache-scan.js";
import { snapshotProcesses } from "./process-tree.js";
import { sharedCheckoutSessionIds } from "./project-checkout.js";
import {
  readdir as readdirAsync,
  lstat as lstatAsync,
  readFile as readFileAsync,
} from "node:fs/promises";
import { homedir } from "node:os";
import { startServer } from "./server.js";
import {
  SESSION_STATES,
  isRespawnableStatus,
  isSessionState,
  type AppConfig,
  type AutoPingMuteItem,
  type AutoPingMuteRequest,
  type AutoPingMuteResponse,
  type AutoPingMuteView,
  type AutoPingResumeRequest,
  type AutoPingResumeResponse,
  type AutoPingSuppressionListResponse,
  type OpenPrAction,
  type ProjectConfigMutationResponse,
  type ProviderReasoningEffort,
  type RateLimitClearResult,
  type RespawnSessionRequest,
  type RuntimeInfo,
  type RunServiceRequest,
  type ScheduleSessionWakeRequest,
  type SendMessageRequest,
  type StartSidecarRequest,
  type SessionLink,
  type SessionMemoryListResponse,
  type SessionMemoryRecord,
  type SessionMemoryRecordResponse,
  type SessionGcStatus,
  type SessionState,
  type SessionTransitionsResponse,
  type SessionStateSubscription,
  type SessionStateSubscriptionListResponse,
  type SessionStateSubscriptionRecordResponse,
  type ServiceInstanceView,
  type SessionListItemView,
  type SessionView,
  type SidecarStartView,
  type SidecarStopView,
  type SharedMemoryEntryResponse,
  type SharedMemoryListResponse,
  type SharedMemoryRemoveResponse,
  type SharedMemoryScope,
  type SourcePollEnableResponse,
  type SourceSettleResponse,
  type SourceInfoResponse,
  type SourceReplyButton,
  type SourceReplyRequest,
  type SourceReplyResponse,
  type SpawnSessionRequest,
  type SpawnSessionResponse,
  type SubscribeSessionStatesRequest,
  type SetSessionMemoryRequest,
  type SetSharedMemoryRequest,
  type UpdateSessionSlotsRequest,
  type UpdateSessionSlotsResponse,
  type HandoffSessionRequest,
  type HandoffSessionResponse,
  type TodoMutationRequest,
  type TodoWaitTarget,
  type TodoProjection,
  type CloseoutEntry,
  type CloseoutManifestView,
  type CompleteSessionResult,
  type LatestSnapshotEntry,
  type WorkSnapshotMeta,
  type WorkSnapshotRead,
  type WriteSnapshotRequest,
  type TaskStatusView,
  AGENT_NAMES,
} from "./types.js";
import { getVersion } from "./version.js";
import {
  checkProjectWorkspace,
  readDoctorBranchHint,
  readGitWorkspaceIdentity,
  resolveDoctorRepoRoot,
  workspaceExists,
} from "./workspace.js";

const LIVE_LIST_REFRESH_MS = 2_000;
// Debounces the detail-pane refetch behind arrow-key repeats: holding an
// arrow key issues one GET /sessions/:id, not one per keypress.
const DETAIL_FETCH_DEBOUNCE_MS = 150;
const LIST_FIXED_ROWS = 9;
const LIST_MIN_SESSION_ROWS = 4;
const LIST_MAX_DETAIL_ROWS = 6;
const ENTER_ALT_SCREEN = "\u001b[?1049h\u001b[H\u001b[?25l";
const EXIT_ALT_SCREEN = "\u001b[?25h\u001b[?1049l";
const RESELECT_MESSAGE = "No session selected. Use ↑↓ to reselect first.";
const SESSION_LOG_EVENT_LIMIT = 16;
const SESSION_LOG_LOCAL_LIMIT = 8;
const RUNTIME_LOGS_UNAVAILABLE = "(runtime log capture unavailable)";

/**
 * LEFT column of `auth accounts`: "" without quota, "62%", "limited HH:MM" (local, cooldown end)
 * when limited with quota left, or "0% HH:MM" when limited or empty.
 */
function authQuotaLeft(account: AuthAccountSummary): string {
  const pad = (value: number): string => String(value).padStart(2, "0");
  const clock = (iso: string | null | undefined): string => {
    const at = iso ? new Date(iso) : undefined;
    return at && !Number.isNaN(at.getTime())
      ? ` ${pad(at.getHours())}:${pad(at.getMinutes())}`
      : "";
  };
  if (account.limited && (account.quota?.leftPercent ?? 0) > 0)
    return `limited${clock(account.cooldownUntil)}`;
  const exhausted = account.limited || account.quota?.leftPercent === 0;
  if (!exhausted) return account.quota ? `${Math.round(account.quota.leftPercent)}%` : "";
  return `0%${clock(account.quota?.resetsAt ?? account.cooldownUntil)}`;
}

function enableTmuxMouse(sessionName: string): void {
  try {
    execFileSync("tmux", withTmuxSocketArgs(["set-option", "-t", sessionName, "mouse", "on"]), {
      stdio: "ignore",
    });
  } catch {
    // Best effort only.
  }
}

function isInsideTmuxSession(): boolean {
  return Boolean(process.env["TMUX"]);
}

function tmuxOutput(args: string[]): string {
  return execFileSync("tmux", withTmuxSocketArgs(args), {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function captureTmuxTarget(sessionName: string, lines = 200): string {
  return execFileSync(
    "tmux",
    withTmuxSocketArgs(["capture-pane", "-t", `=${sessionName}:`, "-p", "-S", `-${lines}`]),
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  ).trimEnd();
}

function sessionLogAgentPane(session: SessionListItemView): string {
  return session.runtimeAlive ? dimText(RUNTIME_LOGS_UNAVAILABLE) : dimText("(agent is not live)");
}

function currentTmuxSessionHasAttachedClient(): boolean {
  return tmuxOutput(["display-message", "-p", "#{session_attached}"]) !== "0";
}

function attachTmuxTargetFromList(targetSession: string): void {
  const target = `=${targetSession}`;
  if (!isInsideTmuxSession()) {
    execFileSync("tmux", withTmuxSocketArgs(["attach-session", "-t", target]), {
      stdio: "inherit",
    });
    return;
  }

  const controllerSession = tmuxOutput(["display-message", "-p", "#{session_name}"]);
  const suffix = `${process.pid}-${Date.now().toString(36)}`;
  const returnTable = `spur-return-${suffix}`;
  const returnSignal = `spur-return-${suffix}`;
  try {
    execFileSync(
      "tmux",
      withTmuxSocketArgs([
        "bind-key",
        "-T",
        returnTable,
        "C-g",
        "set-option",
        "key-table",
        "root",
        "\\;",
        "switch-client",
        "-t",
        `=${controllerSession}`,
        "\\;",
        "wait-for",
        "-S",
        returnSignal,
      ]),
      {
        stdio: "ignore",
      },
    );
    execFileSync("tmux", withTmuxSocketArgs(["set-option", "key-table", returnTable]), {
      stdio: "ignore",
    });
    execFileSync("tmux", withTmuxSocketArgs(["switch-client", "-t", target]), {
      stdio: "inherit",
    });
    execFileSync("tmux", withTmuxSocketArgs(["wait-for", returnSignal]), {
      stdio: "ignore",
    });
  } finally {
    try {
      execFileSync("tmux", withTmuxSocketArgs(["set-option", "key-table", "root"]), {
        stdio: "ignore",
      });
    } catch {
      // Best effort only.
    }
    try {
      execFileSync("tmux", withTmuxSocketArgs(["unbind-key", "-T", returnTable, "C-g"]), {
        stdio: "ignore",
      });
    } catch {
      // Best effort only.
    }
  }
}

function printJson(value: unknown): void {
  writeStdout(JSON.stringify(value, null, 2));
}

function parseDurationMs(value: string, optionName = "--in"): number {
  const match = value.trim().match(/^(\d+)(ms|s|m|h|d)?$/);
  if (!match?.[1]) {
    throw new Error(`${optionName} must be a duration like 30s, 10m, 2h, or 1d`);
  }
  const amount = Number.parseInt(match[1], 10);
  const unit = match[2] ?? "ms";
  const multipliers: Record<string, number> = {
    ms: 1,
    s: 1_000,
    m: 60_000,
    h: 3_600_000,
    d: 86_400_000,
  };
  const multiplier = multipliers[unit];
  if (multiplier === undefined) {
    throw new Error(`${optionName} must be a duration like 30s, 10m, 2h, or 1d`);
  }
  return amount * multiplier;
}

export function matchesCliEntrypoint(importMetaUrl: string, argvPath: string | undefined): boolean {
  if (!argvPath) {
    return false;
  }
  const normalizePath = (value: string): string => {
    try {
      return realpathSync(value);
    } catch {
      return value;
    }
  };
  const resolvedArgvPath = normalizePath(argvPath);
  const resolvedImportPath = normalizePath(fileURLToPath(importMetaUrl));
  return pathToFileURL(resolvedImportPath).href === pathToFileURL(resolvedArgvPath).href;
}

function renderStoppedDaemon(baseUrl: string): string {
  return dimText(`daemon ${baseUrl} is stopped`);
}

function renderDaemonStopResult(result: StopDaemonResult): string {
  return renderStoppedDaemon(result.baseUrl);
}

function renderDaemonRestartResult(result: RestartDaemonResult): string {
  return result.runtime ? renderRuntimeInfo(result.runtime) : renderStoppedDaemon(result.baseUrl);
}

function renderSessionMemoryRecord(record: SessionMemoryRecord): string {
  const lines = [
    `${boldText(record.key)} ${record.status}`,
    dimText(`kind ${record.kind} · updated ${record.updatedAt}`),
  ];
  if (record.tags.length > 0) {
    lines.push(dimText(`tags ${record.tags.join(", ")}`));
  }
  if (record.resolvedAt) {
    lines.push(dimText(`resolved ${record.resolvedAt}`));
  }
  lines.push(record.body);
  return lines.join("\n");
}

function submitHoldLine(session: SessionView): string | undefined {
  const heldAt = session.submitUnconfirmedAt;
  if (
    session.submitInputUnknown ||
    (heldAt &&
      (session.sendOutcome?.kind === "unknown" || session.queuedMessageTyped?.typedAt !== heldAt))
  )
    return "Delivery is unconfirmed; inspect the session before sending or submitting input again.";
  if (!heldAt) {
    return undefined;
  }
  const hold = `Held behind an unconfirmed message typed at ${heldAt}`;
  return session.runtimeAlive
    ? `${hold}; press Submit prompt in the web view to submit it.`
    : `${hold}.`;
}

// 1-based numbered queue: real entries only (the ones remove/flush can act
// on); pipeline steps render separately, unnumbered, since they are not a
// valid remove/flush target.
function renderQueuedMessages(sessionId: string, session: SessionView): string {
  const holdLine = submitHoldLine(session);
  const withHold = (body: string): string => (holdLine ? `${holdLine}\n${body}` : body);
  const messages = session.queuedMessages?.messages ?? [];
  const pipelineMessages = session.queuedMessages?.pipelineMessages ?? [];
  if (messages.length === 0 && pipelineMessages.length === 0) {
    return withHold(dimText(`No queued messages for ${sessionId}.`));
  }
  const lines: string[] = [];
  messages.forEach((message, index) => {
    lines.push(`${boldText(`#${index + 1}`)} ${message}`);
  });
  if (pipelineMessages.length > 0) {
    if (lines.length > 0) {
      lines.push("");
    }
    lines.push(dimText("Auto steps (not selectable):"));
    for (const stepMessage of pipelineMessages) {
      lines.push(dimText(`- ${stepMessage}`));
    }
  }
  return withHold(lines.join("\n"));
}

function resolveQueuedMessageByIndex(
  sessionId: string,
  session: SessionView,
  index: number,
): string {
  const messages = session.queuedMessages?.messages ?? [];
  const message = index >= 1 ? messages[index - 1] : undefined;
  if (message === undefined) {
    throw new Error(
      `Index ${index} is out of range: ${sessionId} has ${messages.length} queued message(s)`,
    );
  }
  return message;
}

function renderSessionMemoryList(sessionId: string, response: SessionMemoryListResponse): string {
  if (response.records.length === 0) {
    return dimText(`No session memory for ${sessionId}.`);
  }
  return response.records.map(renderSessionMemoryRecord).join("\n\n");
}

function renderSessionMemoryRecordResponse(response: SessionMemoryRecordResponse): string {
  return renderSessionMemoryRecord(response.record);
}

function renderSharedMemoryList(
  scope: SharedMemoryScope,
  response: SharedMemoryListResponse,
): string {
  if (response.keys.length === 0) {
    return dimText(`No ${scope} memory.`);
  }
  return response.keys.map((key) => `- ${key}`).join("\n");
}

function renderSharedMemoryEntryResponse(response: SharedMemoryEntryResponse): string {
  return `${boldText(response.entry.key)}\n${response.entry.body}`;
}

function renderSharedMemoryRemoveResponse(response: SharedMemoryRemoveResponse): string {
  return `Removed ${response.key}.`;
}

function parseSharedMemoryScope(value: unknown): SharedMemoryScope {
  const scope = typeof value === "string" ? value : "";
  try {
    assertValidSharedMemoryScope(scope);
  } catch {
    throw new Error("--scope must be task, project, or global");
  }
  return scope;
}

function parseDbInteger(value: unknown, flag: string): number {
  const text = String(value);
  if (!/^\d+$/.test(text)) {
    throw new Error(`${flag} must be a non-negative integer`);
  }
  return Number.parseInt(text, 10);
}

function parseCliJson(text: string, what: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`${what} must be valid JSON`);
  }
}

function renderSourceInfo(response: SourceInfoResponse): string {
  if (response.source === null) return `No source association for ${response.sessionId}.`;
  const topic = response.messageThreadId !== undefined ? `, topic ${response.messageThreadId}` : "";
  const bot = response.bot
    ? `${response.bot.username ? `@${response.bot.username} ` : ""}(${response.bot.id})`
    : "identity unavailable";
  return `Telegram ${response.projectId}/${response.sourceId}: chat ${response.chatId}${topic}; bot ${bot}.`;
}

function renderSourceReplyResponse(response: SourceReplyResponse): string {
  const parts = [
    ...(response.buttons ? [`${response.buttons} button(s)`] : []),
    ...(response.images ? [`${response.images} image(s)`] : []),
  ];
  const extras = parts.length > 0 ? ` with ${parts.join(" and ")}` : "";
  return `Sent ${response.source} reply for ${response.sessionId}${extras}.`;
}

/** `<label>` or `<label>=<value>`; the value defaults to the label. */
function parseChoiceFlag(flag: "--button" | "--option", raw: string): SourceReplyButton {
  const separator = raw.indexOf("=");
  const text = (separator === -1 ? raw : raw.slice(0, separator)).trim();
  const value = (separator === -1 ? raw : raw.slice(separator + 1)).trim();
  if (!text || !value) {
    throw new Error(`${flag} takes <label> or <label>=<value>`);
  }
  return { text, value };
}

function choiceFlag(
  flag: "--button" | "--option",
): (raw: string, previous: SourceReplyButton[] | undefined) => SourceReplyButton[] {
  return (raw, previous) => [...(previous ?? []), parseChoiceFlag(flag, raw)];
}

/**
 * Repeatable --question groups: commander runs option parsers in argv order,
 * so each --option, --option-desc, --image and --multi binds to the nearest
 * preceding --question (and --option-desc to its nearest --option).
 */
function questionFlags(): {
  questions: RequestQuestion[];
  question: (raw: string) => true;
  option: (raw: string) => true;
  optionDesc: (raw: string) => true;
  image: (raw: string) => true;
  multi: () => true;
} {
  const questions: RequestQuestion[] = [];
  const last = (flag: string): RequestQuestion => {
    const current = questions.at(-1);
    if (!current) throw new Error(`${flag} follows a --question`);
    return current;
  };
  return {
    questions,
    question: (raw) => {
      questions.push({ question: raw, options: [], images: [] });
      return true;
    },
    option: (raw) => {
      last("--option").options.push(parseChoiceFlag("--option", raw));
      return true;
    },
    optionDesc: (raw) => {
      const options = last("--option-desc").options;
      const option = options.at(-1);
      if (!option) throw new Error("--option-desc follows an --option of the same --question");
      if (option.description !== undefined)
        throw new Error("--option-desc is given once per --option");
      options[options.length - 1] = { ...option, description: raw };
      return true;
    },
    image: (raw) => {
      last("--image").images.push(raw);
      return true;
    },
    multi: () => {
      const current = last("--multi");
      questions[questions.length - 1] = { ...current, multiSelect: true };
      return true;
    },
  };
}

/** An image path under $SPUR_SESSION_ARTIFACTS_DIR as an artifact-relative id. */
function requestImageId(path: string): string {
  const root = process.env["SPUR_SESSION_ARTIFACTS_DIR"]?.trim();
  if (!root) throw new Error("--image requires SPUR_SESSION_ARTIFACTS_DIR");
  const id = relative(resolve(root), resolve(path));
  if (!id || id.startsWith("..") || isAbsolute(id))
    throw new Error(`--image must be under $SPUR_SESSION_ARTIFACTS_DIR: ${path}`);
  return id.split(sep).join("/");
}

function renderSourcePollEnableResponse(response: SourcePollEnableResponse): string {
  if (response.cleared.length === 0) {
    return `Source polling was not disabled for ${response.sessionId}`;
  }
  return response.cleared
    .map((entry) => `${entry.sourceId}: re-enabled polling for PR #${entry.prNumber}`)
    .join("\n");
}

function renderSourceSettleResponse(response: SourceSettleResponse): string {
  return response.settled
    ? `Settled Telegram topic allocation for ${response.sessionId}`
    : `No unresolved Telegram topic allocation for ${response.sessionId}`;
}

function renderStateSubscription(record: SessionStateSubscription): string {
  const lines = [
    `${boldText(record.id)} -> ${record.targetSessionId}`,
    dimText(`states ${record.states.join(", ")} · updated ${record.updatedAt}`),
  ];
  if (record.message) {
    lines.push(record.message);
  }
  if (record.lastDeliveredTransitionId) {
    lines.push(dimText(`last delivered ${record.lastDeliveredAt ?? "unknown"}`));
  }
  return lines.join("\n");
}

function renderStateSubscriptionList(response: SessionStateSubscriptionListResponse): string {
  if (response.records.length === 0) {
    return dimText("No state subscriptions.");
  }
  return response.records.map(renderStateSubscription).join("\n\n");
}

function parseSubscriptionState(value: string): SessionState {
  const state = value.trim();
  if (!isSessionState(state)) {
    throw new Error(`state must be one of: ${SESSION_STATES.join(", ")}`);
  }
  return state;
}

function resolveSubscriberId(options: { session?: string }): string {
  const sessionId = options.session?.trim() || process.env["SPUR_SESSION"]?.trim();
  if (!sessionId) {
    throw new Error("subscriber session required: pass --session or set SPUR_SESSION");
  }
  return sessionId;
}

function getConfigPath(program: Command): string | undefined {
  const options = program.opts<{ config?: string }>();
  return options.config;
}

// In a normal session the instance config's own `projects` map is empty —
// every project is declared in a connected config the registry lists — so a
// projects lookup has to merge them in. `dataDir` stays on `base`: it equals
// the merged result by construction, but reading it off `base` keeps that
// guarantee independent of `registry.ts` internals (issue #715).
function loadProjectScope(configPath: string): Pick<AppConfig, "dataDir" | "projects"> {
  const base = loadConfig(configPath);
  const registry = readConfigRegistryFile(base.dataDir);
  const paths = dropWorktreeInternalPaths(registry.configPaths, base.worktreeDir);
  const { projects } = buildMergedConfig(configPath, paths, { skipInvalid: true }).config;
  return { dataDir: base.dataDir, projects };
}

export function assertBranchAllowed(configPath: string, projectId: string, branch: string): void {
  const project = loadProjectScope(configPath).projects[projectId];
  if (!project) {
    throw new Error(`Unknown project: ${projectId}`);
  }
  assertBranchNameMatches(branch, project.branchNaming, "branch");
}

function prepareInstanceConfig(program: Command): { configPath: string; initialized: boolean } {
  const ensured = ensureInstanceConfig(getConfigPath(program));
  setTmuxSocketName(loadConfig(ensured.configPath).tmux.socketName);
  return ensured;
}

export async function maybeAutoConnectProject(
  cliEntrypoint: string,
  configPath: string,
  explicitProjectConfigPath?: string,
): Promise<{ notice?: string; warning?: string }> {
  const candidates = new Set<string>();
  if (explicitProjectConfigPath) {
    try {
      const parsed = loadProjectConfig(explicitProjectConfigPath, loadConfig(configPath));
      if (Object.keys(parsed.projects).length > 0) {
        candidates.add(parsed.configPath);
      }
    } catch {
      // Explicit config may be instance-only; ignore for auto-connect.
    }
  }
  const discoveredProjectConfigPath = findProjectConfigPath();
  if (discoveredProjectConfigPath) {
    candidates.add(discoveredProjectConfigPath);
  }
  const projectConfigPath = [...candidates][0];
  if (!projectConfigPath) {
    return {};
  }
  if (isInsideWorktreeDir(projectConfigPath, loadConfig(configPath).worktreeDir)) {
    return {};
  }

  try {
    const result = await connectProjectConfig(cliEntrypoint, projectConfigPath, configPath);
    return result.changed ? { notice: `Connected project config from ${projectConfigPath}.` } : {};
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { warning: `Auto-connect skipped for ${projectConfigPath}: ${message}` };
  }
}

function printBootstrapNotice(initialized: boolean, json: boolean, configPath: string): void {
  if (initialized && !json) {
    writeStdout(brandLine(`Initialized Spur instance config at ${configPath}.`));
    writeStdout(brandLine(`Voice input is off until local dependencies are installed.`));
    writeStdout(
      brandLine(
        `Default voice uses \`whisper_cpp\`: install \`whisper-cli\`, \`ffmpeg\`, and a model at ${defaultVoiceModelPath()}.`,
      ),
    );
    writeStdout(
      brandLine(
        `Switch providers with \`voice.provider\`, or set \`voice.modelPath\` to override the model source.`,
      ),
    );
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function findSelectedIndex(
  sessions: SessionListItemView[],
  selectedSessionId: string | null,
): number | null {
  if (!selectedSessionId) return null;
  const index = sessions.findIndex((session) => session.id === selectedSessionId);
  return index === -1 ? null : index;
}

function moveSelection(
  sessions: SessionListItemView[],
  selectedSessionId: string | null,
  delta: number,
): string | null {
  if (sessions.length === 0) return null;
  const currentIndex = findSelectedIndex(sessions, selectedSessionId);
  if (currentIndex === null) {
    const fallback = delta < 0 ? sessions.at(-1) : sessions[0];
    return fallback ? fallback.id : null;
  }
  const next = sessions[clamp(currentIndex + delta, 0, sessions.length - 1)];
  return next ? next.id : null;
}

async function loadRawSessions(
  cliEntrypoint: string,
  configPath?: string,
  filters?: { all?: boolean; links?: string[] },
): Promise<SessionListItemView[]> {
  const query = new URLSearchParams();
  if (filters?.all) query.set("includeCompleted", "1");
  for (const link of filters?.links ?? []) query.append("link", link);
  return getJson<SessionListItemView[]>(
    cliEntrypoint,
    query.size ? `/sessions?${query}` : "/sessions",
    configPath,
  );
}

function visibleSessionsForHumanList(sessions: SessionListItemView[]): SessionListItemView[] {
  return sessions.filter(
    (session) => session.status !== "completed" && session.status !== "killed",
  );
}

async function loadServices(
  cliEntrypoint: string,
  sessionId: string,
  configPath?: string,
): Promise<ServiceInstanceView[]> {
  return getJson<ServiceInstanceView[]>(
    cliEntrypoint,
    `/sessions/${sessionId}/services`,
    configPath,
  );
}

async function loadSessionLogs(
  cliEntrypoint: string,
  sessionId: string,
  options?: { scope?: "runtime" | "service" | "sidecar"; name?: string; limit?: number },
  configPath?: string,
): Promise<SpurLogEntry[]> {
  const params = new URLSearchParams();
  if (options?.scope) {
    params.set("scope", options.scope);
  }
  if (options?.name) {
    params.set("name", options.name);
  }
  if (options?.limit !== undefined) {
    params.set("limit", String(options.limit));
  }
  const query = params.toString();
  return getJson<SpurLogEntry[]>(
    cliEntrypoint,
    `/sessions/${sessionId}/logs${query ? `?${query}` : ""}`,
    configPath,
  );
}

async function loadUserActions(
  cliEntrypoint: string,
  options: { sessionId?: string; global?: boolean; limit?: number },
  configPath?: string,
): Promise<UserActionRecord[]> {
  const params = new URLSearchParams();
  if (options.limit !== undefined) {
    params.set("limit", String(options.limit));
  }
  const query = params.toString();
  if (options.global || !options.sessionId) {
    return getJson<UserActionRecord[]>(
      cliEntrypoint,
      `/user-actions${query ? `?${query}` : ""}`,
      configPath,
    );
  }
  return getJson<UserActionRecord[]>(
    cliEntrypoint,
    `/sessions/${options.sessionId}/user-actions${query ? `?${query}` : ""}`,
    configPath,
  );
}

async function loadHumanListData(
  cliEntrypoint: string,
  configPath?: string,
): Promise<{ info: RuntimeInfo; sessions: SessionListItemView[] }> {
  const [info, sessions] = await Promise.all([
    getJson<RuntimeInfo>(cliEntrypoint, "/info", configPath),
    loadRawSessions(cliEntrypoint, configPath),
  ]);
  return { info, sessions: sortSessionsForList(visibleSessionsForHumanList(sessions)) };
}

function replaceListedSession(
  sessions: SessionListItemView[],
  updated: SessionView,
): SessionListItemView[] {
  return sortSessionsForList(sessions.map((entry) => (entry.id === updated.id ? updated : entry)));
}

function postSessionAction<T extends SessionView = SessionView>(
  cliEntrypoint: string,
  sessionId: string,
  action: "pause" | "complete" | "kill" | "reopen" | "restore",
  configPath?: string,
  body: object = {},
): Promise<T> {
  return postJson<T>(cliEntrypoint, `/sessions/${sessionId}/${action}`, body, configPath);
}

const FORCE_QUOTA_HELP =
  "Start or deliver past a usage limit: clears the account cooldown or session limit";

type SessionActionOptions = { force?: boolean; forceQuota?: boolean; json?: boolean };

/** Restore and reopen body: --force and --force-quota stay separate overrides. */
function sessionActionBody(options: SessionActionOptions): { force?: true; forceQuota?: true } {
  return {
    ...(options.force ? { force: true } : {}),
    ...(options.forceQuota ? { forceQuota: true } : {}),
  };
}

function resolveAutoPingSessionId(explicitSession: string | undefined): string {
  const explicit = explicitSession?.trim();
  const envSession = process.env["SPUR_SESSION"]?.trim();
  if (envSession) {
    if (explicit && explicit !== envSession) {
      throw new Error("--session cannot target a different session than SPUR_SESSION");
    }
    return envSession;
  }
  if (!explicit) {
    throw new Error("--session is required outside a Spur session");
  }
  return explicit;
}

const AUTO_PING_FOR_MAX_MS = 24 * 3_600_000;
const AUTO_PING_FOR_MIN_MS = 60_000;

function resolveAutoPingMute(args: {
  handle: string;
  for?: string;
  forever?: boolean;
  reason?: string;
}): AutoPingMuteRequest {
  const handle = args.handle.trim();
  const reason = args.reason?.trim();
  if (args.for !== undefined && args.forever) {
    throw new Error("Use only one of --for or --forever.");
  }
  if (args.forever) {
    if (!reason) throw new Error("--reason is required.");
    return { handle, mode: "forever", reason };
  }
  if (args.for !== undefined) {
    const durationMs = parseDurationMs(args.for, "--for");
    if (durationMs > AUTO_PING_FOR_MAX_MS) throw new Error("--for max is 24h.");
    if (durationMs < AUTO_PING_FOR_MIN_MS) throw new Error("--for min is 1m.");
    if (!reason) throw new Error("--reason is required.");
    return { handle, mode: "for", durationMs, reason };
  }
  return { handle, mode: "until_change", ...(reason ? { reason } : {}) };
}

function autoPingSubjectLabel(items: AutoPingMuteItem[]): string {
  const subjects = [...new Set(items.map((item) => item.subject))];
  if (subjects.length !== 1) return `${subjects.length} subjects`;
  const [subject = ""] = subjects;
  const pr = /^review:[^:]+:.*#(\d+)$/.exec(subject);
  return pr?.[1] ? `PR #${pr[1]}` : subject;
}

function autoPingUntilLabel(record: AutoPingMuteView): string {
  if (record.mode === "forever") return "forever";
  if (record.mode === "for") return `until ${record.expiresAt ?? "expiry"}`;
  if (record.endedAt) return "until it changes";
  const labels = [...new Set(record.items.map((item) => item.label).filter(Boolean))];
  return labels.length === 1 ? (labels[0] ?? "until it changes") : "until it changes";
}

function renderAutoPingMute(response: AutoPingMuteResponse, request: AutoPingMuteRequest): string {
  const { record } = response;
  const kinds = [...new Set(record.items.map((item) => item.kind))].join(", ");
  const when =
    request.mode === "for" && request.durationMs !== undefined
      ? `for ${formatAutoPingDuration(request.durationMs)}`
      : autoPingUntilLabel(record);
  const prefix = response.created ? "Muted" : "Already muted";
  return `${prefix} ${kinds} on ${autoPingSubjectLabel(record.items)} ${when}. Undo: "$SPUR_SESSION_TOOL_DIR/spur" auto-ping resume ${request.handle}`;
}

function formatAutoPingDuration(durationMs: number): string {
  return durationMs % 3_600_000 === 0
    ? `${durationMs / 3_600_000}h`
    : `${Math.round(durationMs / 60_000)}m`;
}

function renderAutoPingMuteRecord(record: AutoPingMuteView): string {
  const kinds = [...new Set(record.items.map((item) => item.kind))].join(",");
  const subjects = [...new Set(record.items.map((item) => item.subject))].join(",");
  const parts = [
    record.suppressionId,
    record.mode,
    kinds,
    subjects,
    autoPingUntilLabel(record),
    record.reason ?? "",
    record.createdAt,
    ...(record.endedAt ? [`ended ${record.endReason ?? ""} ${record.endedAt}`.trim()] : []),
  ];
  return parts.join("\t");
}

function renderAutoPingList(response: AutoPingSuppressionListResponse): string {
  const lines: string[] = [];
  if (response.records.length === 0) lines.push(dimText("No active auto-ping mutes."));
  else lines.push(...response.records.map(renderAutoPingMuteRecord));
  if (response.history) {
    lines.push("History:");
    if (response.history.length === 0) lines.push(dimText("No auto-ping mute history."));
    else lines.push(...response.history.map(renderAutoPingMuteRecord));
  }
  return lines.join("\n");
}

function renderAutoPingResume(response: AutoPingResumeResponse, target: string): string {
  const prefix = response.removed ? "Resumed" : "Already resumed";
  return `${prefix} auto-ping mute ${target}.`;
}

function parsePrActionOption(value: string): OpenPrAction {
  if (value === "leave_open" || value === "close") {
    return value;
  }
  throw new Error("pr-action must be leave_open or close");
}

type CompleteCommandOptions = {
  json?: boolean;
  prAction?: OpenPrAction;
  skipPrCheck?: boolean;
};

function renderTodoProjection(projection: TodoProjection): string {
  const rows = projection.items.map((item) => {
    const reason = item.latestTransition?.reason ?? item.added.reason;
    return `${item.id}\t${item.status}\t${item.text}\t${reason}`;
  });
  return [
    `${projection.counts.completed + projection.counts.cancelled}/${projection.counts.total} resolved`,
    ...rows,
  ].join("\n");
}

type KillCommandOptions = {
  force?: boolean;
  json?: boolean;
  prAction?: OpenPrAction;
  skipPrCheck?: boolean;
};

type SubscribeCommandOptions = {
  state?: string[];
  message?: string;
  session?: string;
  list?: boolean;
  remove?: string;
  json?: boolean;
};

function reasoningEffortOption(): Option {
  return new Option(
    "--reasoning-effort <level>",
    "Reasoning effort for the resolved agent and model",
  ).choices(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
}

function appendOptionValue(value: string, previous?: string[]): string[] {
  return [...(previous ?? []), value];
}

function renderLiveSessionList(args: {
  info: RuntimeInfo;
  sessions: SessionListItemView[];
  selectedSessionId: string | null;
  selectedDetail: SessionView | null;
  detailLoading: boolean;
  statusMessage?: string;
}): string {
  const rows = process.stdout.rows > 0 ? process.stdout.rows : 24;
  const waitingInputAlert = renderWaitingInputAlert({
    sessions: args.sessions,
    selectedSessionId: args.selectedSessionId,
  });
  const available = Math.max(
    1,
    rows - LIST_FIXED_ROWS - (waitingInputAlert ? 2 : 0) - (args.statusMessage ? 2 : 0),
  );
  const maxDetailLines = Math.max(
    0,
    Math.min(LIST_MAX_DETAIL_ROWS, available - LIST_MIN_SESSION_ROWS),
  );
  const maxVisible = Math.max(1, available - maxDetailLines);
  const selectedIndex = findSelectedIndex(args.sessions, args.selectedSessionId) ?? 0;
  const maxStart = Math.max(0, args.sessions.length - maxVisible);
  const windowStart = clamp(selectedIndex - Math.floor(maxVisible / 2), 0, maxStart);
  const visibleSessions = args.sessions.slice(windowStart, windowStart + maxVisible);
  const renderArgs = {
    info: args.info,
    sessions: visibleSessions,
    selectedSessionId: args.selectedSessionId,
    selectedDetail: args.selectedDetail,
    detailLoading: args.detailLoading,
    totalSessions: args.sessions.length,
    windowStart,
    maxDetailLines,
    ...(waitingInputAlert ? { waitingInputAlert } : {}),
    ...(args.statusMessage ? { statusMessage: args.statusMessage } : {}),
  };
  return renderInteractiveSessionList(renderArgs);
}

function renderAttachedPaneView(args: { title: string; content: string }): string {
  return [
    brandLine(args.title),
    "",
    args.content || dimText("(no output)"),
    "",
    dimText("Ctrl+G back"),
  ].join("\n");
}

interface SessionLogViewState {
  session: SessionListItemView;
  agentPane: string;
  eventLines: string[];
  localLines: string[];
}

function formatLogTime(input: string): string {
  const date = new Date(input);
  if (Number.isNaN(date.getTime())) {
    return "--:--:--";
  }
  return date.toISOString().slice(11, 19);
}

function eventSummary(entry: SpurLogEntry): string {
  const message = entry.message?.trim();
  if (message) {
    return message;
  }
  return entry.event;
}

function formatEventLine(entry: SpurLogEntry): string {
  const time = dimText(formatLogTime(entry.timestamp));
  const level =
    entry.level === "error"
      ? accent("error")
      : entry.level === "warn"
        ? accent("warn")
        : dimText("info");
  const summary = eventSummary(entry);
  return summary === entry.event
    ? `${time} ${level} ${entry.event}`
    : `${time} ${level} ${entry.event} ${summary}`;
}

function renderEventLines(entries: SpurLogEntry[]): string {
  if (entries.length === 0) {
    return dimText("(no log entries)");
  }
  return entries.map(formatEventLine).join("\n");
}

function formatUserActionLine(entry: UserActionRecord): string {
  const time = dimText(formatLogTime(entry.ts));
  const origin = dimText(entry.origin);
  const status = entry.outcome.ok
    ? dimText(String(entry.outcome.status))
    : accent(String(entry.outcome.status));
  const latency = dimText(`${entry.latencyMs}ms`);
  return `${time} ${origin} ${entry.action} ${status} ${latency}`;
}

function renderUserActionLines(entries: UserActionRecord[]): string {
  if (entries.length === 0) {
    return dimText("(no user actions)");
  }
  return entries.map(formatUserActionLine).join("\n");
}

function formatAgentIssueLine(entry: AgentIssueRecord): string {
  const time = dimText(formatLogTime(entry.ts));
  const session = entry.sessionId ? ` ${dimText(entry.sessionId)}` : "";
  return `${time}${session} ${entry.text}`;
}

function renderAgentIssueLines(entries: AgentIssueRecord[]): string {
  if (entries.length === 0) {
    return dimText("(no agent issues)");
  }
  return entries.map(formatAgentIssueLine).join("\n");
}

function readDisplaySessionEventLines(dataDir: string, sessionId: string): string[] {
  return readSessionEventLog(dataDir, sessionId)
    .filter((entry) => entry.event !== "session.state.classified")
    .slice(-SESSION_LOG_EVENT_LIMIT)
    .map(formatEventLine);
}

function buildStateChangeLine(
  previous: SessionListItemView,
  next: SessionListItemView,
): string | null {
  const changes: string[] = [];
  if (previous.status !== next.status) {
    changes.push(`status ${previous.status} -> ${next.status}`);
  }
  if (previous.state !== next.state) {
    changes.push(`state ${previous.state} -> ${next.state}`);
  }
  if (previous.runtimeAlive !== next.runtimeAlive) {
    changes.push(
      `tmux ${previous.runtimeAlive ? "live" : "dead"} -> ${next.runtimeAlive ? "live" : "dead"}`,
    );
  }
  if (previous.workspaceExists !== next.workspaceExists) {
    changes.push(
      `workspace ${previous.workspaceExists ? "live" : "missing"} -> ${next.workspaceExists ? "live" : "missing"}`,
    );
  }
  if ((previous.error ?? "") !== (next.error ?? "") && next.error) {
    changes.push(`error ${next.error}`);
  }
  if (changes.length === 0) {
    return null;
  }
  return `${dimText(formatLogTime(new Date().toISOString()))} ${accent("local")} ${changes.join(" • ")}`;
}

function renderSessionLogView(args: SessionLogViewState): string {
  const session = args.session;
  const summary = [
    `status ${session.status}`,
    `state ${session.state}`,
    session.runtimeAlive ? "tmux live" : "tmux dead",
    session.worktree
      ? session.workspaceExists
        ? "worktree live"
        : "worktree missing"
      : session.workspaceExists
        ? "shared workspace live"
        : "shared workspace missing",
    `updated ${session.lastActivityAt}`,
  ].join("  ");
  const sections = [
    brandLine(`Logs ${session.id}`),
    "",
    dimText("Ctrl+G back"),
    "",
    dimText(summary),
    dimText(`project ${session.project}  agent ${session.agent}  branch ${session.branch}`),
    "",
    boldText("Events"),
    ...(args.eventLines.length > 0 ? args.eventLines : [dimText("(no events yet)")]),
  ];
  if (args.localLines.length > 0) {
    sections.push("", boldText("Live Transitions"), ...args.localLines);
  }
  sections.push("", boldText("Agent Output"), args.agentPane || dimText("(agent is not live)"));
  return sections.join("\n");
}

interface HelpRow {
  term: string;
  description: string;
}

interface DoctorResult {
  hostChecks: HostInstallCheck[];
  configRegistryPaths: ConfigRegistryPathEntry[];
  configPath?: string;
  defaultBranch?: string;
  projectId?: string;
  sessionPrefix?: string;
  existingProjectConfigPath?: string;
}

function renderHelpLines(
  lines: string[],
  format: (line: string) => string = (line) => line,
): string {
  return lines.map((line) => `  ${format(line)}`).join("\n");
}

function renderHelpRows(rows: HelpRow[]): string {
  const width = Math.max(...rows.map((row) => row.term.length));
  return rows.map((row) => `  ${accent(row.term.padEnd(width))}  ${row.description}`).join("\n");
}

function displayPathFromCwd(path: string): string {
  const rendered = relative(process.cwd(), path) || ".";
  if (rendered === ".") {
    return "./";
  }
  return rendered.startsWith(".") ? rendered : `./${rendered}`;
}

function renderConfigRegistryPaths(paths: ConfigRegistryPathEntry[]): string[] {
  if (paths.length === 0) return [];
  return [
    dimText("Registered config paths:"),
    ...paths.map((entry) =>
      dimText(`  ${entry.state.padEnd("worktree-internal".length)}  ${entry.path}`),
    ),
    "",
  ];
}

function renderDoctorResult(result: DoctorResult): string {
  const lines = [
    renderHostInstallChecks(result.hostChecks),
    "",
    ...renderConfigRegistryPaths(result.configRegistryPaths),
  ];
  if (result.existingProjectConfigPath) {
    lines.push(
      dimText(
        `Project config already exists: ${displayPathFromCwd(result.existingProjectConfigPath)}`,
      ),
      dimText(
        `Next: \`spur connect ${displayPathFromCwd(result.existingProjectConfigPath)}\` or \`spur list\` from the repo.`,
      ),
    );
    return lines.join("\n");
  }
  if (result.configPath && result.projectId && result.defaultBranch && result.sessionPrefix) {
    lines.push(
      dimText(
        `project ${result.projectId}  branch ${result.defaultBranch}  prefix ${result.sessionPrefix}`,
      ),
      dimText("Next: `spur list` to auto-connect this repo."),
      dimText(`Or: \`spur spawn ${result.projectId} "your task"\`.`),
    );
    return lines.join("\n");
  }
  lines.push(
    dimText("No project config found. Rerun with `spur doctor --scaffold` to create one."),
  );
  const failed = result.hostChecks.filter((check) => !check.ok && check.severity === "error");
  if (failed.length > 0) {
    lines.push(dimText("Host install incomplete — run `spur init` after `npm install -g`."));
  }
  return lines.join("\n");
}

const MAX_LISTED_CANDIDATES = 20;

function formatProtectedReason(candidate: CacheCandidate): string {
  if (candidate.verdict.kind !== "protected") return "";
  const reason = candidate.verdict.reason;
  switch (reason.kind) {
    case "too-recent":
      return `too recent (${reason.ageDays}d < ${reason.floorDays}d floor)`;
    case "in-use":
      return `in use by pid ${reason.pid} (${reason.evidence})`;
    case "package-manager-active":
      return `package manager active (pid ${reason.pid})`;
    case "pinned-revision":
      return `pinned browser revision (${reason.dirName})`;
    case "pin-unresolved":
      return "no browsers.json pin sources resolved";
    case "referrer-unresolved":
      return "a .links referrer is unresolvable; every browser revision is protected";
    case "pin-source":
      return "npx-package is a browsers.json pin source";
    case "spur-owned":
      return "resolves inside Spur data directory";
    case "class-never-pruned":
      return "never pruned (this class is report-only)";
    case "process-tree-unreadable":
      return "process tree unreadable";
    case "process-list-unavailable":
      return "process listing unavailable";
    case "not-owned":
      return `not owned by this user (uid ${reason.uid})`;
    case "symlink":
      return "symlink";
  }
}

function renderCachePlan(plan: CachePlan): string {
  const lines: string[] = [boldText("Cache roots")];
  for (const root of plan.roots) {
    lines.push(
      `  ${accent(root.rootId.padEnd(20))}  ${root.status.padEnd(9)}  ${formatCacheSizeGb(root.totalKb).padStart(9)}  ${String(root.entryCount).padStart(5)} entries  ${dimText(root.path)}`,
    );
  }

  const prunable = prunableCandidates(plan);
  const protectedCandidates = plan.candidates
    .filter(
      (candidate): candidate is CacheCandidate & { verdict: { kind: "protected" } } =>
        candidate.verdict.kind === "protected",
    )
    .sort(byEntrySizeDesc);

  lines.push(
    "",
    boldText(
      `Prunable: ${prunable.length} entries, ${formatCacheSizeGb(plan.reclaimableKb)} reclaimable`,
    ),
  );
  for (const candidate of prunable.slice(0, MAX_LISTED_CANDIDATES)) {
    lines.push(
      `  ${formatCacheSizeGb(candidate.entry.sizeKb).padStart(9)}  age ${candidate.entry.ageDays}d  ${candidate.entry.path}`,
    );
  }
  if (prunable.length > MAX_LISTED_CANDIDATES) {
    lines.push(dimText(`  … and ${prunable.length - MAX_LISTED_CANDIDATES} more`));
  }

  lines.push("", boldText(`Protected: ${protectedCandidates.length} entries`));
  for (const candidate of protectedCandidates.slice(0, MAX_LISTED_CANDIDATES)) {
    lines.push(
      dimText(
        `  ${formatCacheSizeGb(candidate.entry.sizeKb).padStart(9)}  age ${candidate.entry.ageDays}d  ${candidate.entry.path}  — ${formatProtectedReason(candidate)}`,
      ),
    );
  }
  if (protectedCandidates.length > MAX_LISTED_CANDIDATES) {
    lines.push(dimText(`  … and ${protectedCandidates.length - MAX_LISTED_CANDIDATES} more`));
  }

  if (!plan.processTreeReadable) {
    lines.push("", dimText("Process tree unreadable — every candidate is protected."));
  }
  if (plan.pinSourceCount === 0) {
    lines.push(
      dimText(
        "No playwright browsers.json pin sources resolved — every browser revision is protected.",
      ),
    );
  }
  return lines.join("\n");
}

function renderPruneOutcome(outcome: PruneOutcome): string {
  const lines = [
    boldText(
      `Removed ${outcome.removed.length} entries, freed ${formatCacheSizeGb(outcome.freedKb)}`,
    ),
  ];
  if (outcome.failures.length > 0) {
    lines.push(dimText(`${outcome.failures.length} failures:`));
    for (const failure of outcome.failures.slice(0, MAX_LISTED_CANDIDATES)) {
      lines.push(dimText(`  ${failure.path}: ${failure.message}`));
    }
  }
  return lines.join("\n");
}

interface CacheActionResult {
  plan: CachePlan;
  outcome?: PruneOutcome;
  wouldPrune: boolean;
}

function renderCacheActionResult(result: CacheActionResult): string {
  const lines = [renderCachePlan(result.plan)];
  if (result.outcome) {
    lines.push("", renderPruneOutcome(result.outcome));
  } else if (result.wouldPrune) {
    const prunableCount = result.plan.candidates.filter(
      (c) => c.verdict.kind === "prunable",
    ).length;
    lines.push(
      "",
      dimText(
        `Would remove ${prunableCount} entries, ${formatCacheSizeGb(result.plan.reclaimableKb)} — re-run with --prune --yes to actually delete.`,
      ),
    );
  }
  return lines.join("\n");
}

interface SidecarPortRow {
  sidecar: string;
  id: string;
  env: string;
  port: number;
  alive: boolean;
  listening: boolean | null;
}

// Flattens a session's per-sidecar reserved ports into rows for the `sidecar
// ports` command. Read-through: no state of its own, just a reshape of the
// SessionView the daemon already owner-resolves per sidecar.
function sidecarPortRows(view: SessionView, name?: string): SidecarPortRow[] {
  if (name !== undefined && !view.sidecars.some((sidecar) => sidecar.name === name)) {
    throw new Error(`Session ${view.id} has no sidecar "${name}"`);
  }
  const sidecars =
    name === undefined ? view.sidecars : view.sidecars.filter((sidecar) => sidecar.name === name);
  const rows = sidecars.flatMap((sidecar) =>
    sidecar.ports.map((port) => ({
      sidecar: sidecar.name,
      id: port.id,
      env: port.env,
      port: port.port,
      alive: sidecar.alive,
      listening: port.listening ?? null,
    })),
  );
  // Plain string comparison, not localeCompare: this output is machine-read
  // and must not reorder under a non-C locale.
  rows.sort((a, b) => {
    if (a.sidecar !== b.sidecar) return a.sidecar < b.sidecar ? -1 : 1;
    if (a.id !== b.id) return a.id < b.id ? -1 : 1;
    return 0;
  });
  return rows;
}

function renderSidecarSweepResult(result: SidecarSweepResult): string {
  if (!result.supported) {
    return dimText("Process table or procfs unreadable on this host — sweep skipped.");
  }
  if (result.leaked.length === 0) {
    return dimText("No leaked sidecar process trees found.");
  }
  // Keyed by rootPid, not just presence: an outcome with survivors left
  // alive after the SIGKILL confirmation window is a partial kill, not a
  // clean reap — surfacing it as "[reaped]" would tell the operator nothing
  // is left running when something still is.
  const outcomeByRootPid = new Map(result.reaped.map((outcome) => [outcome.panePid, outcome]));
  const lines = result.leaked.map((tree) => {
    const ageMinutes = Math.floor(tree.ageSeconds / 60);
    const outcome = outcomeByRootPid.get(tree.rootPid);
    const status =
      outcome === undefined
        ? tree.reapable
          ? "reapable"
          : "report-only"
        : outcome.survivors.length === 0
          ? "reaped"
          : "partial";
    const survivorsSuffix =
      outcome && outcome.survivors.length > 0 ? `  survivors ${outcome.survivors.join(",")}` : "";
    // Tree total, not the root pid's own rss — the root alone understated
    // the measured 863333/863351 leak by 17x.
    const attribution =
      tree.kind === "orphan-daemon"
        ? tree.liveness === "serving"
          ? `daemon ${tree.configPath} — serving on ${tree.port} — stop it with 'spur --config ${tree.configPath} daemon stop'`
          : tree.liveness === "unknown"
            ? `daemon ${tree.configPath} — liveness unknown — verify manually before killing`
            : `daemon ${tree.configPath} — verify it is genuinely dead before killing`
        : (tree.sidecarName ?? "unattributed");
    return dimText(
      `[${status}] pid ${tree.rootPid}  pgid ${tree.pgid}  rss ${Math.round(tree.treeRssKb / 1024)}MB  age ${ageMinutes}m  ${tree.worktreePath}  ${attribution}  tree [${tree.tree.join(",")}]${survivorsSuffix}`,
    );
  });
  const totalRssKb = result.leaked.reduce((sum, tree) => sum + tree.treeRssKb, 0);
  const totalLine = dimText(`Total would-free: ${formatBytes(totalRssKb * 1024)}`);
  return [...lines, totalLine].join("\n");
}

// Test-only: exercises the sweep summary's status/survivors formatting
// without spinning up a live CLI command or the daemon route it calls.
export const _renderSidecarSweepResultForTests = renderSidecarSweepResult;

// `sidecar start`'s success text; a rejected session spur.yaml adds a second line.
function renderSidecarStartMessage(name: string, session: SidecarStartView): string {
  const started = `Started sidecar ${name} for ${session.id}.`;
  const { configRejected } = session;
  return configRejected
    ? `${started}\nConfig ${configRejected.path}: ${configRejected.error}. Daemon project config is in effect.`
    : started;
}

// Test-only: exercises the start message without a live CLI command or the daemon route it calls.
export const _renderSidecarStartMessageForTests = renderSidecarStartMessage;

// `sidecar stop`'s success line, per real outcome — never claims a reap that
// did not happen (`sidecarStop.outcome`, session-service.ts's stopSidecar).
function renderSidecarStopMessage(name: string, session: SidecarStopView): string {
  const { sidecarStop } = session;
  if (sidecarStop.outcome === "nothing-to-stop") {
    return `Sidecar ${name} on ${session.id} was not running; nothing to stop.`;
  }
  if (sidecarStop.outcome === "partial") {
    // ND-2: unverifiedPorts has two distinct causes (a probe that could not
    // run, or a port excluded as ambiguous against a non-terminal sibling —
    // see the sidecars/:name/stop route handler in server.ts) — this message
    // names neither, rather than misattributing an ambiguous-ownership
    // exclusion to a missing OS tool.
    const unverifiedPorts = sidecarStop.unverifiedPorts ?? [];
    if (sidecarStop.survivors.length === 0 && unverifiedPorts.length > 0) {
      return `Stopped sidecar ${name} for ${session.id}, but port(s) ${unverifiedPorts.join(",")} could not be confirmed clear. Report them: spur sidecar sweep`;
    }
    return `Stopped sidecar ${name} for ${session.id}, but ${sidecarStop.survivors.length} process(es) survived: ${sidecarStop.survivors.join(",")}. Report them: spur sidecar sweep`;
  }
  return `Stopped sidecar ${name} for ${session.id}.`;
}

// Test-only: exercises the stop message's per-outcome branching without a
// live CLI command or the daemon route it calls.
export const _renderSidecarStopMessageForTests = renderSidecarStopMessage;

// `sidecar stop`'s process exit code, per real outcome — only a `partial`
// reap (survivors left behind) is operator-actionable failure.
function sidecarStopExitCode(session: SidecarStopView): number | undefined {
  return session.sidecarStop.outcome === "partial" ? 1 : undefined;
}

// Test-only: exercises the stop exit-code mapping without a live CLI
// command or the daemon route it calls.
export const _sidecarStopExitCodeForTests = sidecarStopExitCode;

// Bounds one interactive `spur gc` run; the daemon sweep has its own
// sessionGc.maxGroupsPerSweep instead.
const DEFAULT_GC_CLI_LIMIT = 100;

const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB"] as const;

export function formatBytes(bytes: number | null): string {
  if (bytes === null) {
    return "-";
  }
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < BYTE_UNITS.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const unit = BYTE_UNITS[unitIndex] ?? "B";
  return unitIndex === 0 ? `${bytes} ${unit}` : `${value.toFixed(1)} ${unit}`;
}

export function renderSessionGcResult(report: GcReport): string {
  const lines = [
    dimText(
      `Scanned ${report.scanned.sessions} record(s) in ${report.scanned.groups} group(s); planned ${report.groups.length} (limit ${report.limit}, older than ${report.olderThanDays}d, statuses ${report.statuses.join(",")}).`,
    ),
    "",
  ];
  if (report.groups.length === 0) {
    lines.push(dimText("Nothing to collect."));
    return lines.join("\n");
  }
  for (const group of report.groups) {
    const records = `${group.sessionIds.length} record${group.sessionIds.length === 1 ? "" : "s"}`;
    const detail = group.error
      ? `error: ${group.error}`
      : group.action === "blocked"
        ? group.blockReasons.join(",")
        : group.action === "partial"
          ? `archive ${group.archiveSessionIds.length}, keep ${group.sessionIds.length - group.archiveSessionIds.length}: ${group.blockReasons.join(",")}`
          : group.worktreePath || "(no worktree)";
    lines.push(
      `  ${accent(group.action.padEnd(7))}  ${records.padEnd(10)}  ${`${group.ageDays}d`.padEnd(5)}  ${formatBytes(group.sizeBytes).padEnd(9)}  ${detail}`,
    );
    lines.push(dimText(`           ${group.sessionIds.join(" ")}`));
    if (group.heldByTask) {
      lines.push(
        dimText(`           held by task ${group.heldByTask.project}/${group.heldByTask.taskId}`),
      );
    }
  }
  lines.push("");
  lines.push(
    `Totals: ${report.totals.worktreesRemoved} worktree(s) removed, ${report.totals.recordsArchived} record(s) archived, ${formatBytes(report.totals.freedBytes)} freed, ${report.totals.errors} error(s).`,
  );
  const restoreLoss = report.groups.flatMap((group) => group.restoreLossSessionIds);
  if (restoreLoss.length > 0) {
    lines.push(
      dimText(
        `${restoreLoss.length} stopped session(s) lose \`spur restore\` once collected: ${restoreLoss.join(" ")}`,
      ),
    );
  }
  if (report.dryRun) {
    lines.push(dimText("Dry run — nothing removed. Re-run with --execute to apply."));
  }
  return lines.join("\n");
}

export function renderUsageReport(report: UsageReport): string {
  const lines = [boldText("Quota")];
  for (const quota of report.quotas) {
    const name = `${quota.provider} ${quota.label}`;
    if (quota.status === "error") {
      lines.push(`  ${accent(name)}  ${quota.error}  ${dimText(quota.message)}`);
      continue;
    }
    lines.push(`  ${accent(name)}${quota.plan ? `  ${dimText(quota.plan)}` : ""}`);
    if (quota.windows.length === 0) lines.push(`    ${dimText("no windows reported")}`);
    for (const window of quota.windows) {
      const used = `${Math.round(window.usedPercent)}% used`;
      const left = `${Math.round(window.remainingPercent)}% left`;
      lines.push(
        `    ${window.label.padEnd(18)}  ${used.padStart(9)}  ${left.padStart(8)}  ${dimText(window.resetsAt ? `resets ${window.resetsAt}` : "no reset time")}`,
      );
    }
  }
  lines.push("", boldText("Tokens"));
  for (const summary of report.tokens) {
    lines.push(`  ${accent(summary.window)}`);
    if (summary.byProvider.length === 0) lines.push(`    ${dimText("no sessions")}`);
    for (const provider of summary.byProvider) {
      lines.push(
        `    ${provider.provider}  ${provider.totals.totalTokens} tokens  ${provider.sessionCount} sessions`,
      );
      for (const entry of provider.byModel) {
        lines.push(
          `      ${(entry.model ?? "default").padEnd(24)}  ${entry.totals.totalTokens} tokens  ${entry.sessionCount} sessions`,
        );
      }
    }
  }
  return lines.join("\n");
}

export function renderDiskBudgetReport(report: DiskBudgetReport): string {
  const lines = [boldText("Disk budget roots")];
  for (const root of report.roots) {
    lines.push(
      `  ${accent(root.id.padEnd(24))}  ${root.status.padEnd(10)}  ${formatBytes(root.sizeBytes).padStart(10)}  reclaimedBy=${root.reclaimedBy}  ${dimText(root.path)}`,
    );
  }
  lines.push("");
  lines.push(`Total attributable: ${formatBytes(report.totals.attributableBytes)}`);
  return lines.join("\n");
}

function renderDiskGcCandidateLine(label: string, candidate: DiskGcReportCandidate): string {
  return `  ${accent(label.padEnd(11))}  ${formatBytes(candidate.sizeBytes).padStart(10)}  ${candidate.path}  ${dimText(candidate.reason)}`;
}

// B3: the operator reads this output to decide whether to run --execute, so
// it must name every candidate path and its bytes in BOTH dry-run and
// executed reports — a total with no paths does not meet "printing exactly
// what it would remove".
export function renderDiskGcReport(report: DiskGcReport): string {
  const lines = [boldText("Disk GC")];
  const removedBuildCache = new Set(report.buildCache.removed);
  const removedProfiles = new Set(report.profiles.removed);

  lines.push(
    dimText(
      `Build caches: ${report.buildCache.candidates.length} candidate(s), ${report.buildCache.removed.length} removed, ${report.buildCache.failures.length} failure(s). Profiles: ${report.profiles.candidates.length} candidate(s), ${report.profiles.removed.length} removed, ${report.profiles.failures.length} failure(s).`,
    ),
  );
  for (const candidate of report.buildCache.candidates) {
    const label = report.dryRun
      ? "build-cache"
      : removedBuildCache.has(candidate.path)
        ? "removed"
        : "blocked";
    lines.push(renderDiskGcCandidateLine(label, candidate));
  }
  for (const failure of report.buildCache.failures) {
    lines.push(dimText(`  blocked      ${failure.path}  (${failure.message})`));
  }
  for (const candidate of report.profiles.candidates) {
    const label = report.dryRun
      ? "mcp-profile"
      : removedProfiles.has(candidate.path)
        ? "removed"
        : "blocked";
    lines.push(renderDiskGcCandidateLine(label, candidate));
  }
  for (const failure of report.profiles.failures) {
    lines.push(dimText(`  blocked      ${failure.path}  (${failure.message})`));
  }
  if (report.browserRevisions.candidates.length > 0) {
    lines.push("");
    lines.push(boldText("Browser revisions (--browser-revisions)"));
    const removedRevisions = new Set(report.browserRevisions.removed);
    for (const candidate of report.browserRevisions.candidates) {
      const label = report.dryRun
        ? "revision"
        : removedRevisions.has(candidate.path)
          ? "removed"
          : "blocked";
      lines.push(renderDiskGcCandidateLine(label, candidate));
    }
    for (const failure of report.browserRevisions.failures) {
      lines.push(dimText(`  blocked      ${failure.path}  (${failure.message})`));
    }
  }

  lines.push("");
  lines.push(boldText("npm cache cap (~/.npm/_cacache)"));
  switch (report.npmCap.status) {
    case "not-over-cap":
      lines.push(dimText("  under diskBudget.npmCacheMaxGb — nothing to do."));
      break;
    case "skipped-package-manager-active":
      lines.push(
        dimText(
          `  over cap by ${formatBytes(report.npmCap.overCapBytes)} — skipped, a package manager process is running.`,
        ),
      );
      break;
    case "index-unreadable":
      lines.push(
        dimText(
          `  over cap by ${formatBytes(report.npmCap.overCapBytes)} — index-v5 unreadable, cap not enforced.`,
        ),
      );
      break;
    case "planned":
      lines.push(dimText(`  over cap by ${formatBytes(report.npmCap.overCapBytes)}.`));
      for (const victim of report.npmCap.victims) {
        lines.push(renderDiskGcCandidateLine("npm-key", victim));
      }
      for (const step of report.npmCap.ranSteps) {
        lines.push(`  ${step}`);
      }
      lines.push(
        dimText(
          `${report.npmCap.cleanedKeys} key(s), ${formatBytes(report.npmCap.freedBytes)} freed. The whole-root wipe stays owned by \`spur cache --prune --yes\`.`,
        ),
      );
      break;
    case "execution-failed":
      lines.push(
        dimText(
          `  over cap by ${formatBytes(report.npmCap.overCapBytes)} — npm step failed: ${report.npmCap.message}`,
        ),
      );
      for (const victim of report.npmCap.victims) {
        lines.push(renderDiskGcCandidateLine("npm-key", victim));
      }
      for (const step of report.npmCap.ranSteps) {
        lines.push(`  ${step}`);
      }
      lines.push(
        dimText(
          `  before the failure: ${report.npmCap.cleanedKeys} key(s) cleaned, ${formatBytes(report.npmCap.freedBytes)} freed.`,
        ),
      );
      break;
  }

  lines.push("");
  lines.push(`Total freed: ${formatBytes(report.freedBytes)}`);
  if (report.dryRun) {
    lines.push(dimText("Dry run — nothing removed. Re-run with --execute to apply."));
  }
  return lines.join("\n");
}

export function renderArtifactRetentionResult(report: ArtifactRetentionReport): string {
  const lines = [
    dimText(
      `Scanned ${report.scanned.files} artifact(s) across ${report.scanned.anchors} anchor(s); planned ${report.anchors.length} (limit ${report.limit}, older than ${report.olderThanDays}d, max ${formatBytes(report.maxBytesPerSession)}, max ${report.maxFilesPerSession} file(s) per anchor).`,
    ),
    "",
  ];
  if (report.anchors.length === 0) {
    lines.push(dimText("Nothing to prune."));
    return lines.join("\n");
  }
  for (const anchor of report.anchors) {
    const detail = anchor.error
      ? `error: ${anchor.error}`
      : anchor.blockReasons.length > 0
        ? anchor.blockReasons.join(",")
        : `${anchor.totalFiles} file(s), ${formatBytes(anchor.totalBytes)} on disk`;
    lines.push(
      `  ${accent(anchor.anchorId.padEnd(20))}  ${`${anchor.evictFiles} file(s)`.padEnd(14)}  ${formatBytes(anchor.evictBytes).padEnd(9)}  ${detail}`,
    );
  }
  lines.push("");
  lines.push(
    `Totals: ${report.totals.evictFiles} artifact(s) selected, ${formatBytes(report.totals.freedBytes)} ${report.dryRun ? "would be freed" : "freed"}, ${report.totals.errors} error(s).`,
  );
  if (report.dryRun) {
    lines.push(dimText("Dry run — nothing deleted. Re-run with --execute to apply."));
  }
  return lines.join("\n");
}

function parseSessionGcStatusesOption(value: string): SessionGcStatus[] {
  const parts = value
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length === 0) {
    throw new Error("--statuses must list at least one of completed,killed,stopped");
  }
  const statuses: SessionGcStatus[] = [];
  for (const part of parts) {
    if (part !== "completed" && part !== "killed" && part !== "stopped") {
      throw new Error(`--statuses only accepts completed,killed,stopped (got ${part})`);
    }
    statuses.push(part);
  }
  return [...new Set(statuses)];
}

function parseNonNegativeIntegerOption(value: string, flag: string): number {
  if (!/^\d+$/.test(value.trim())) {
    throw new Error(`${flag} must be a non-negative integer`);
  }
  return Number.parseInt(value.trim(), 10);
}

function parsePositiveIntegerOption(value: string, flag: string): number {
  const parsed = parseNonNegativeIntegerOption(value, flag);
  if (parsed === 0) {
    throw new Error(`${flag} must be a positive integer`);
  }
  return parsed;
}

function collectOptionValue(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

function parseTaskLink(value: string): TaskLink {
  const index = value.indexOf("=");
  const kind = value.slice(0, index);
  const target = value.slice(index + 1);
  if (index < 1 || !target) throw new Error(`--link must be <kind>=<value>, got "${value}"`);
  if (kind === "branch") return { kind, name: target };
  if (kind === "ticket" || kind === "pr" || kind === "url") return { kind, url: target };
  throw new Error(`--link kind must be ticket, pr, url or branch, got "${kind}"`);
}

/** `<id>=<name>[,#rrggbb]`; order comes from flag position. */
function parseStatusFlag(value: string, position: number): TaskStatusDef {
  const index = value.indexOf("=");
  const id = value.slice(0, index);
  const rest = value.slice(index + 1);
  if (index < 1 || !rest) throw new Error(`--status must be <id>=<name>[,#rrggbb], got "${value}"`);
  const color = rest.match(/,(#[0-9a-fA-F]{6})$/)?.[1];
  const name = color ? rest.slice(0, -(color.length + 1)) : rest;
  return { id, name, ...(color ? { color } : {}), order: position + 1 };
}

/** `<from>=<to>` ON DONE rule. */
function parseOnDoneFlag(value: string): OnDoneRule {
  const index = value.indexOf("=");
  const from = value.slice(0, index);
  const to = value.slice(index + 1);
  if (index < 1 || !to) throw new Error(`--on-done must be <from>=<to>, got "${value}"`);
  return { from, to };
}

function parseSlotLink(value: string): SessionLink {
  const index = value.indexOf("=");
  if (index <= 0 || index === value.length - 1) {
    throw new Error("--link must use label=url");
  }
  return {
    label: value.slice(0, index),
    url: value.slice(index + 1),
  };
}

// Guards against an older daemon replying with a plain SessionView (no
// slotUpdate) despite the compile-time UpdateSessionSlotsResponse type —
// this narrows the actual runtime value instead of trusting the cast.
function slotUpdateMessage(session: unknown): string | undefined {
  if (!session || typeof session !== "object" || !("slotUpdate" in session)) {
    return undefined;
  }
  const slotUpdate = (session as { slotUpdate?: unknown }).slotUpdate;
  if (!slotUpdate || typeof slotUpdate !== "object" || !("message" in slotUpdate)) {
    return undefined;
  }
  const message = (slotUpdate as { message?: unknown }).message;
  return typeof message === "string" ? message : undefined;
}

function currentSessionId(): string {
  const sessionId = runningSessionId();
  if (!sessionId) {
    throw new Error("service run requires a live Spur session");
  }
  return sessionId;
}

function runningSessionId(): string | undefined {
  const sessionId = process.env["SPUR_SESSION"]?.trim();
  return sessionId ? sessionId : undefined;
}

function currentSidecarName(): string | undefined {
  return sidecarCallerContextFromEnv(process.env).name;
}

function parseClearPortOption(value: unknown): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string" || !/^\d+$/.test(value.trim())) {
    throw new Error("--clear-port must be an integer port");
  }
  const port = Number.parseInt(value.trim(), 10);
  if (port < 1 || port > 65_535) {
    throw new Error("--clear-port must be between 1 and 65535");
  }
  return port;
}

function startSidecarRequest(clearPort?: number): StartSidecarRequest {
  return {
    ...startSidecarRequestFromEnv(process.env),
    ...(clearPort !== undefined ? { clearPort } : {}),
  };
}

function respawnParentSessionId(): string | undefined {
  const sessionId = runningSessionId();
  if (!sessionId) {
    return undefined;
  }
  if (currentSidecarName()) {
    return undefined;
  }
  const sessionToolDir = process.env["SPUR_SESSION_TOOL_DIR"]?.trim();
  return sessionToolDir ? sessionId : undefined;
}

function respawnRequestBody(options?: { forceKillSource?: boolean }): RespawnSessionRequest {
  const sessionId = respawnParentSessionId();
  return {
    ...(sessionId ? { terminateSessionId: sessionId } : {}),
    ...(options?.forceKillSource ? { forceKillSource: true } : {}),
  };
}

export function terminateRespawnParentProcess(): boolean {
  if (process.env["TEST"] || process.env["VITEST"]) {
    return false;
  }
  if (!process.env["TMUX"]) {
    return false;
  }
  if (!respawnParentSessionId()) {
    return false;
  }
  try {
    process.kill(process.ppid, "SIGTERM");
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") {
      return false;
    }
    throw error;
  }
}

function parsePortOption(value: string, label: string): number {
  const port = Number.parseInt(value, 10);
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
    throw new Error(`${label} must be an integer between 1 and 65535`);
  }
  return port;
}

function helpTitle(command: Command): string {
  return command.parent ? command.name() : "Spur";
}

function commandDisplayName(command: Command): string {
  const aliases = command.aliases();
  return aliases.length > 0 ? [command.name(), ...aliases].join("|") : command.name();
}

function helpNotes(command: Command): string[] {
  if (!command.parent) {
    return [
      "Use `spur <command> --help` for per-command details.",
      "Use `--json` on `doctor`, `cache`, `spawn`, `list`, `send`, `pause`, `complete`, `kill`, `session-memory`, `memory`, `service run`, and `service status` for scripts.",
      "After `npm install -g`, run `spur init` once to install systemd user units and start services.",
    ];
  }
  if (command.name() === "init") {
    return [
      "Run once per host after `npm install -g`. Installs user systemd units, enables linger, starts spur-daemon and spur-web. Installs Tailscale only with `--tailscale`.",
      "`npm install` alone does not register or start services.",
    ];
  }
  if (command.name() === "cache") {
    return [
      "Dry-run by default: no flags, or `--prune` alone, only report — never deletes. `--prune --yes` deletes prunable entries.",
      "Prunable classes: vendor-cache (~/.npm/_cacache), npx-package (~/.npm/_npx), browser-revision (~/.cache/ms-playwright(-mcp)). All other classes are report-only.",
      "`--prune --yes` requires a resolved instance config; aborts non-zero if the config is absent or invalid.",
      "Never deletes ~/.spur (dataDir/worktreeDir) or an npx-package hash that supplies a browsers.json pin source.",
    ];
  }
  if (command.name() === "doctor") {
    return [
      "Read-only by default: checks npm/systemd host install, PATH, core deps, project config, and daemon/web health.",
      "Pass `--scaffold` to write a local `spur.yaml` when no project config is found; never overwrites an existing one.",
      "Run `spur init` if host checks report missing units, linger, or inactive/unreachable services.",
      "Run `spur list` or `spur spawn` next so the normal auto-connect path can attach the repo.",
    ];
  }
  if (command.name() === "gc") {
    return [
      "Dry run by default: prints every group with its age, size, and the action it would take. Nothing is touched without `--execute`.",
      "Never collects a group with uncommitted changes, unpushed commits, an open PR, or any non-terminal member; blocked groups list their reason.",
      "Worktrees go through `git worktree remove` plus a repo prune; records move to `sessions-archive/` and leave the daemon's 2s tick; the daemon's hourly sweep deletes their `session-tools/<id>` once the dir's mtime is over 24h old.",
      "A collected `stopped` session can no longer be restored — `mv` its record back out of `sessions-archive/` to undo (Codex: only before its tool dir is deleted).",
    ];
  }
  if (command.name() === "disk") {
    return [
      "Read-only: reports every Spur-attributable store plus host caches and worktree build caches, and writes `<dataDir>/disk-budget.json` for the daemon's warn sweep.",
      "`reclaimedBy` names which command owns each root's deletion: `spur cache` owns ~/.npm/*, `disk-gc` owns playwright MCP profiles and worktree build caches, `artifacts-gc` owns `session-artifacts`, `spur gc` owns worktrees, `daemon` owns `session-tools` (its hourly sweep deletes a dir with no session record once the dir's mtime is over 24h old, not 24h after the record went; completed sessions keep only Codex conversation files; where process environments cannot be read, e.g. off Linux, nothing is trimmed or deleted), `none` is never reclaimed by this host.",
    ];
  }
  if (command.name() === "disk-gc") {
    return [
      "Dry run by default: no flags print the plan only. `--execute` removes stale playwright MCP profile dirs, worktree build caches in fully terminal worktrees, and cleans the oldest `~/.npm/_cacache` entries down to `diskBudget.npmCacheMaxGb`.",
      "Never deletes a build cache in a worktree with any non-terminal session, or one whose worktreePath resolves outside `worktreeDir` (a `worktree: false` session's real checkout).",
      "Never wipes `~/.npm/_cacache` itself — that stays `spur cache --prune --yes`'s job; this command only runs `npm cache clean <key>` on the oldest entries plus `npm cache verify`.",
      "`--browser-revisions` additionally prunes unpinned playwright browser revisions via `spur cache`'s pin resolver (an unresolvable `.links` referrer protects every revision).",
    ];
  }
  if (command.name() === "spawn") {
    return [
      "If the project enables spawn preflight, worktree spawns can derive a branch before worktree creation.",
      "`--branch` bypasses any configured preflight branch suggestion.",
      "`--shared` cannot be combined with `--worktree` or `--branch`.",
    ];
  }
  if (command.name() === "list") {
    return [
      "On a TTY, this opens the live selector instead of printing a one-shot list.",
      "TTY keys: ↑↓ move, Enter attach, l logs, d sidecar, p pause, c close, r restore, s respawn (again after dirty warning), k kill, Ctrl+G detach, Esc quit.",
      "Risky kill requires a second `k` when the worktree is dirty or has unpushed commits.",
    ];
  }
  if (command.name() === "kill") {
    return ["Use `--force` to kill a dirty worktree or unpushed commits."];
  }
  if (command.name() === "service") {
    return [
      "`service run` is intended to be called from inside a live Spur session workspace.",
      "Service sidecars stay session-bound; inspect session activity from `spur list` with `l`.",
    ];
  }
  if (command.name() === "session-memory") {
    return [
      "Exact forms: `spur session-memory <sessionId> list`, `get <key>`, `set <key> <body>`, `resolve <key>`.",
      "Session memory is daemon-managed and scoped to one existing session id.",
    ];
  }
  if (command.name() === "queue") {
    return [
      "Exact forms: `spur queue <sessionId> list`, `remove <index>`, `flush <index>`.",
      "`remove`/`flush` take a 1-based index from the most recent `list`; the CLI resolves it to exact text via a fresh read immediately before acting.",
      "A pipeline-derived auto step is never a valid index — only real queued messages are numbered.",
    ];
  }
  return [];
}

function formatHelp(command: Command, helper: Help): string {
  const sections: string[] = [brandLine(helpTitle(command))];
  const commandUsage = (target: Command): string =>
    target.parent
      ? [commandDisplayName(target), target.usage()].filter(Boolean).join(" ")
      : helper.commandUsage(target);
  const description = helper.commandDescription(command);
  if (description) {
    sections.push(dimText(description));
  }

  sections.push(`${boldText("Usage")}\n${renderHelpLines([commandUsage(command)])}`);

  const argumentsRows = helper.visibleArguments(command).map((argument) => ({
    term: helper.argumentTerm(argument),
    description: helper.argumentDescription(argument),
  }));
  if (argumentsRows.length > 0) {
    sections.push(`${boldText("Arguments")}\n${renderHelpRows(argumentsRows)}`);
  }

  const commandRows = helper.visibleCommands(command).map((entry) => ({
    term: commandUsage(entry),
    description: helper.subcommandDescription(entry),
  }));
  if (commandRows.length > 0) {
    sections.push(`${boldText("Commands")}\n${renderHelpRows(commandRows)}`);
  }

  const optionRows = helper.visibleOptions(command).map((option) => ({
    term: helper.optionTerm(option),
    description: helper.optionDescription(option),
  }));
  if (optionRows.length > 0) {
    sections.push(`${boldText("Options")}\n${renderHelpRows(optionRows)}`);
  }

  const globalOptionRows = helper.visibleGlobalOptions(command).map((option) => ({
    term: helper.optionTerm(option),
    description: helper.optionDescription(option),
  }));
  if (globalOptionRows.length > 0) {
    sections.push(`${boldText("Global Options")}\n${renderHelpRows(globalOptionRows)}`);
  }

  const notes = helpNotes(command);
  if (notes.length > 0) {
    sections.push(`${boldText("Notes")}\n${renderHelpLines(notes, dimText)}`);
  }

  return sections.join("\n\n");
}

// Refetches the selector's selected-session detail off GET /sessions/:id —
// the one route left doing the per-session artifact filesystem walk.
// Extracted so its single-flight and staleness guards are unit-testable
// without a TTY: `load()` is called both on selection change (debounced)
// and on every 2s refresh tick, since the pane renders fields that move
// under a stable id (`updated`, `queued`, service status), so the tick
// refetch can't simply be dropped. `inFlight` is a strict single-flight
// guard — a tick landing while a selection-change fetch is still
// outstanding (or vice versa) is dropped rather than issued, so two GETs
// for the same walk can never stack. `bumpToken()` invalidates any
// in-flight fetch for an abandoned selection so its resolve is dropped,
// never rendered, and never clears `detailLoading` out from under a newer
// fetch still in flight.
export function createSelectedDetailLoader(deps: {
  fetchDetail: (id: string) => Promise<SessionView>;
  getSelectedSessionId: () => string | null;
  setSelectedDetail: (detail: SessionView | null) => void;
  setDetailLoading: (loading: boolean) => void;
  setStatusMessage: (message: string) => void;
  render: () => void;
}): { load: () => Promise<void>; bumpToken: () => void } {
  let token = 0;
  let inFlight = false;
  const bumpToken = (): void => {
    token += 1;
  };
  const load = async (): Promise<void> => {
    const selectedSessionId = deps.getSelectedSessionId();
    if (selectedSessionId === null) {
      deps.setSelectedDetail(null);
      deps.setDetailLoading(false);
      return;
    }
    if (inFlight) return;
    token += 1;
    const myToken = token;
    const id = selectedSessionId;
    inFlight = true;
    try {
      const detail = await deps.fetchDetail(id);
      if (myToken !== token || id !== deps.getSelectedSessionId()) return;
      deps.setSelectedDetail(detail);
      deps.setDetailLoading(false);
      deps.render();
    } catch (error) {
      if (myToken !== token || id !== deps.getSelectedSessionId()) return;
      deps.setDetailLoading(false);
      deps.setSelectedDetail(null);
      const message = error instanceof Error ? error.message : String(error);
      deps.setStatusMessage(brandLine(message));
      deps.render();
    } finally {
      inFlight = false;
    }
  };
  return { load, bumpToken };
}

async function runInteractiveSessionList(
  cliEntrypoint: string,
  configPath?: string,
): Promise<void> {
  const { info, sessions: initialSessions } = await withSpinner("loading sessions", () =>
    loadHumanListData(cliEntrypoint, configPath),
  );
  let sessions = initialSessions;
  let selectedSessionId: string | null = sessions[0]?.id ?? null;
  let statusMessage: string | undefined;
  let closed = false;
  let busy = false;
  let refreshing = false;
  let pendingKillConfirmationSessionId: string | null = null;
  let pendingRespawnConfirmationSessionId: string | null = null;
  let pendingRestoreConfirmationSessionId: string | null = null;
  const clearPendingConfirmations = (): void => {
    pendingKillConfirmationSessionId = null;
    pendingRespawnConfirmationSessionId = null;
    pendingRestoreConfirmationSessionId = null;
  };
  let attachedPane: {
    tmuxSession: string;
    title: string;
  } | null = null;
  let logView: SessionLogViewState | null = null;
  let attachedPaneContent = "";
  let terminalActive = false;
  let refreshTimer: NodeJS.Timeout | undefined;
  // The selector's detail pane is fetched from GET /sessions/:id, never
  // sliced off the projected list row — the list no longer carries `prompt`
  // or `launchCommand`. See createSelectedDetailLoader for the staleness
  // and single-flight guards on that fetch.
  let selectedDetail: SessionView | null = null;
  let detailLoading = false;
  let detailDebounceTimer: NodeJS.Timeout | undefined;

  const render = (): void => {
    if (closed) return;
    if (logView) {
      process.stdout.write(`\u001b[2J\u001b[H${renderSessionLogView(logView)}\n`);
      return;
    }
    if (attachedPane) {
      process.stdout.write(
        `\u001b[2J\u001b[H${renderAttachedPaneView({
          title: attachedPane.title,
          content: attachedPaneContent,
        })}\n`,
      );
      return;
    }
    const listArgs = {
      info,
      sessions,
      selectedSessionId,
      selectedDetail,
      detailLoading,
      ...(statusMessage ? { statusMessage } : {}),
    };
    process.stdout.write(`\u001b[2J\u001b[H${renderLiveSessionList(listArgs)}\n`);
  };

  const detailLoader = createSelectedDetailLoader({
    fetchDetail: (id) => getJson<SessionView>(cliEntrypoint, `/sessions/${id}`, configPath),
    getSelectedSessionId: () => selectedSessionId,
    setSelectedDetail: (detail) => {
      selectedDetail = detail;
    },
    setDetailLoading: (loading) => {
      detailLoading = loading;
    },
    setStatusMessage: (message) => {
      statusMessage = message;
    },
    render,
  });
  const loadSelectedDetail = detailLoader.load;

  // The single path every selection change routes through — arrow keys, a
  // mutation response (restore/pause/respawn already return a full
  // SessionView, so no refetch is needed there), a vanished selection, and
  // a terminal action clearing the selection. Without this, the pane would
  // show the previous row's detail under a new id until the next tick, or
  // stay populated after a kill/complete cleared the selection.
  const setSelectedSession = (id: string | null, detail?: SessionView): void => {
    // Bumped first: an in-flight tick-issued fetch for the OLD selection
    // (same id, same pre-bump token) must read as stale once this call
    // supplies a fresh detail or re-arms its own fetch — otherwise a
    // pre-mutation response landing after `detail` is assigned here would
    // overwrite it.
    detailLoader.bumpToken();
    selectedSessionId = id;
    if (detailDebounceTimer) {
      clearTimeout(detailDebounceTimer);
      detailDebounceTimer = undefined;
    }
    if (detail) {
      selectedDetail = detail;
      detailLoading = false;
      return;
    }
    selectedDetail = null;
    if (id === null) {
      detailLoading = false;
      return;
    }
    detailLoading = true;
    detailDebounceTimer = setTimeout(() => {
      void loadSelectedDetail();
    }, DETAIL_FETCH_DEBOUNCE_MS);
  };

  const enableTerminal = (): void => {
    if (terminalActive) return;
    emitKeypressEvents(process.stdin);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdout.write(ENTER_ALT_SCREEN);
    terminalActive = true;
  };

  const disableTerminal = (): void => {
    if (!terminalActive) return;
    process.stdout.write(EXIT_ALT_SCREEN);
    process.stdin.setRawMode(false);
    process.stdin.pause();
    terminalActive = false;
  };

  const refresh = async (): Promise<void> => {
    if (closed || busy || refreshing) return;
    refreshing = true;
    try {
      if (logView) {
        const nextSession = await getJson<SessionView>(
          cliEntrypoint,
          `/sessions/${logView.session.id}`,
          configPath,
        );
        const line = buildStateChangeLine(logView.session, nextSession);
        if (line) {
          logView.localLines = [...logView.localLines, line].slice(-SESSION_LOG_LOCAL_LIMIT);
        }
        logView = {
          ...logView,
          session: nextSession,
          eventLines: readDisplaySessionEventLines(info.dataDir, logView.session.id),
          agentPane: sessionLogAgentPane(nextSession),
        };
        return;
      }
      if (attachedPane) {
        attachedPaneContent = captureTmuxTarget(attachedPane.tmuxSession);
        return;
      }
      const nextSessions = sortSessionsForList(
        visibleSessionsForHumanList(await loadRawSessions(cliEntrypoint, configPath)),
      );
      sessions = nextSessions;
      if (selectedSessionId && !nextSessions.some((session) => session.id === selectedSessionId)) {
        const vanishedId = selectedSessionId;
        setSelectedSession(null);
        clearPendingConfirmations();
        statusMessage = brandLine(`${vanishedId} disappeared. Use ↑↓ to reselect before acting.`);
      } else {
        await loadSelectedDetail();
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      statusMessage = brandLine(message);
    } finally {
      refreshing = false;
      render();
    }
  };

  const getSelectedSession = (): SessionListItemView | null =>
    sessions.find((session) => session.id === selectedSessionId) ?? null;

  const getSelectedSessionOrWarn = (): SessionListItemView | null => {
    const session = getSelectedSession();
    if (session) return session;
    statusMessage = brandLine(RESELECT_MESSAGE);
    render();
    return null;
  };

  const openAttachedPane = (tmuxSession: string, title: string): void => {
    attachedPane = { tmuxSession, title };
    attachedPaneContent = captureTmuxTarget(tmuxSession);
    logView = null;
    clearPendingConfirmations();
    statusMessage = undefined;
    render();
  };

  const openSelectedSessionLogs = (): void => {
    const session = getSelectedSessionOrWarn();
    if (!session) return;
    logView = {
      session,
      eventLines: readDisplaySessionEventLines(info.dataDir, session.id),
      localLines: [],
      agentPane: sessionLogAgentPane(session),
    };
    attachedPane = null;
    clearPendingConfirmations();
    statusMessage = undefined;
    render();
  };

  const restoreSelectedSession = async (): Promise<void> => {
    // Disarm the other verbs' confirmations up front, including on the early
    // returns below: pressing r must never leave a kill or respawn armed for
    // a later single keypress. Restore's own pending survives — that is the
    // latch forceRestore reads.
    pendingKillConfirmationSessionId = null;
    pendingRespawnConfirmationSessionId = null;
    const session = getSelectedSessionOrWarn();
    if (!session) return;
    if (!isRestorableSession(session)) {
      statusMessage = brandLine(`Session ${session.id} cannot be restored.`);
      render();
      return;
    }

    const forceRestore = pendingRestoreConfirmationSessionId === session.id;

    busy = true;
    statusMessage = brandLine(
      forceRestore ? `Restoring ${session.id} anyway...` : `Restoring ${session.id}...`,
    );
    render();

    try {
      const restored = await postJson<SessionView>(
        cliEntrypoint,
        `/sessions/${session.id}/restore`,
        forceRestore ? { force: true } : {},
        configPath,
      );
      sessions = replaceListedSession(sessions, restored);
      setSelectedSession(restored.id, restored);
      clearPendingConfirmations();
      statusMessage = brandLine(`Restored ${restored.id}.`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!forceRestore && isForeignAgentProcessMessage(message)) {
        pendingKillConfirmationSessionId = null;
        pendingRespawnConfirmationSessionId = null;
        pendingRestoreConfirmationSessionId = session.id;
        statusMessage = brandLine(`${message}. Press r again to restore anyway.`);
      } else {
        clearPendingConfirmations();
        statusMessage = brandLine(message);
      }
    } finally {
      busy = false;
      render();
      await refresh();
    }
  };

  const attachSelectedSession = async (): Promise<void> => {
    const session = getSelectedSessionOrWarn();
    if (!session) return;
    if (!session.runtimeAlive) {
      const message =
        session.state === "killed"
          ? `Session ${session.id} was killed and cannot be restored.`
          : `Session ${session.id} is not live.`;
      statusMessage = brandLine(message);
      render();
      return;
    }

    busy = true;
    statusMessage = brandLine(`Attaching to ${session.id}...`);
    render();

    if (isInsideTmuxSession() && !currentTmuxSessionHasAttachedClient()) {
      busy = false;
      openAttachedPane(session.tmuxSession, `Attached ${session.id}`);
      return;
    }

    disableTerminal();
    try {
      enableTmuxMouse(session.tmuxSession);
      attachTmuxTargetFromList(session.tmuxSession);
      clearPendingConfirmations();
      statusMessage = undefined;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      statusMessage = brandLine(message);
    } finally {
      if (!closed) {
        enableTerminal();
      }
      busy = false;
      await refresh();
    }
  };

  const startOrAttachSidecar = async (): Promise<void> => {
    const session = getSelectedSessionOrWarn();
    if (!session) return;

    const firstSidecar = session.sidecars[0];
    if (!firstSidecar) {
      statusMessage = brandLine(`No sidecars configured for ${session.id}`);
      render();
      return;
    }
    const scName = firstSidecar.name;

    busy = true;
    statusMessage = brandLine(`Starting sidecar ${scName} for ${session.id}...`);
    render();

    const scTmuxSession = firstSidecar.tmuxSession;
    try {
      if (!firstSidecar.alive) {
        await postJson<SessionView>(
          cliEntrypoint,
          `/sessions/${session.id}/sidecars/${scName}/start`,
          startSidecarRequest(),
          configPath,
        );
      }

      clearPendingConfirmations();
      statusMessage = undefined;

      if (isInsideTmuxSession() && !currentTmuxSessionHasAttachedClient()) {
        busy = false;
        openAttachedPane(scTmuxSession, `Sidecar ${scName} ${session.id}`);
        return;
      }

      disableTerminal();
      try {
        attachTmuxTargetFromList(scTmuxSession);
      } finally {
        if (!closed) {
          enableTerminal();
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      statusMessage = brandLine(message);
    } finally {
      busy = false;
      render();
      await refresh();
    }
  };

  const pauseSelectedSession = async (): Promise<void> => {
    const session = getSelectedSessionOrWarn();
    if (!session) return;

    busy = true;
    statusMessage = brandLine(`Stopping ${session.id}...`);
    render();

    try {
      const paused = await postSessionAction(cliEntrypoint, session.id, "pause", configPath);
      sessions = replaceListedSession(sessions, paused);
      setSelectedSession(paused.id, paused);
      clearPendingConfirmations();
      statusMessage = brandLine(`Stopped ${paused.id}.`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      statusMessage = brandLine(message);
    } finally {
      busy = false;
      render();
      await refresh();
    }
  };

  const completeSelectedSession = async (): Promise<void> => {
    const session = getSelectedSessionOrWarn();
    if (!session) return;

    busy = true;
    statusMessage = brandLine(`Completing ${session.id}...`);
    render();

    try {
      const completed = await postSessionAction(cliEntrypoint, session.id, "complete", configPath);
      sessions = sessions.filter((entry) => entry.id !== completed.id);
      setSelectedSession(null);
      clearPendingConfirmations();
      statusMessage = brandLine(`Closed ${completed.id}.`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      statusMessage = brandLine(message);
    } finally {
      busy = false;
      render();
      await refresh();
    }
  };

  const killSelectedSession = async (): Promise<void> => {
    const session = getSelectedSessionOrWarn();
    if (!session) return;
    const force = pendingKillConfirmationSessionId === session.id;

    busy = true;
    statusMessage = brandLine(
      force ? `Killing ${session.id} anyway...` : `Killing ${session.id}...`,
    );
    render();

    try {
      const killed = await postSessionAction(
        cliEntrypoint,
        session.id,
        "kill",
        configPath,
        force ? { force: true } : {},
      );
      sessions = sessions.filter((entry) => entry.id !== killed.id);
      setSelectedSession(null);
      clearPendingConfirmations();
      statusMessage = brandLine(`Killed ${killed.id}.`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!force && isKillConfirmationRequiredMessage(message)) {
        pendingRespawnConfirmationSessionId = null;
        pendingRestoreConfirmationSessionId = null;
        pendingKillConfirmationSessionId = session.id;
        statusMessage = brandLine(`${message}. Press k again to kill anyway.`);
      } else {
        clearPendingConfirmations();
        statusMessage = brandLine(message);
      }
    } finally {
      busy = false;
      render();
      await refresh();
    }
  };

  const respawnSelectedSession = async (): Promise<void> => {
    const session = getSelectedSessionOrWarn();
    if (!session) return;
    if (!isRespawnableStatus(session.status)) {
      statusMessage = brandLine(`Session ${session.id} is not in a terminal state.`);
      render();
      return;
    }

    const forceRespawn = pendingRespawnConfirmationSessionId === session.id;

    busy = true;
    statusMessage = brandLine(
      forceRespawn ? `Respawning ${session.id} anyway...` : `Respawning ${session.id}...`,
    );
    render();

    try {
      const respawned = await postJson<SessionView>(
        cliEntrypoint,
        `/sessions/${session.id}/respawn`,
        respawnRequestBody({ forceKillSource: forceRespawn }),
        configPath,
      );
      sessions = sortSessionsForList([...sessions, respawned]);
      setSelectedSession(respawned.id, respawned);
      clearPendingConfirmations();
      statusMessage = brandLine(`Respawned as ${respawned.id}.`);
      return;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!forceRespawn && isKillConfirmationRequiredMessage(message)) {
        pendingKillConfirmationSessionId = null;
        pendingRestoreConfirmationSessionId = null;
        pendingRespawnConfirmationSessionId = session.id;
        statusMessage = brandLine(`${message}. Press s again to respawn anyway.`);
      } else {
        clearPendingConfirmations();
        statusMessage = brandLine(message);
      }
    } finally {
      busy = false;
      render();
      await refresh();
    }
  };

  await new Promise<void>((resolve, reject) => {
    const finish = (): void => {
      cleanup();
      resolve();
    };
    const fail = (error: unknown): void => {
      cleanup();
      reject(error);
    };

    const onResize = (): void => {
      render();
    };

    const onKeypress = (
      _input: string,
      key: { ctrl?: boolean; name?: string; sequence?: string },
    ): void => {
      if (busy) return;
      if (key.ctrl && key.name === "c") {
        process.exitCode = 130;
        finish();
        return;
      }
      if (logView || attachedPane) {
        if (key.ctrl && key.name === "g") {
          logView = null;
          attachedPane = null;
          attachedPaneContent = "";
          render();
        }
        return;
      }
      if (key.name === "escape" || key.name === "q" || key.sequence === "q") {
        finish();
        return;
      }
      if (key.name === "up") {
        clearPendingConfirmations();
        setSelectedSession(moveSelection(sessions, selectedSessionId, -1));
        render();
        return;
      }
      if (key.name === "down") {
        clearPendingConfirmations();
        setSelectedSession(moveSelection(sessions, selectedSessionId, 1));
        render();
        return;
      }
      if (key.name === "return" || key.name === "enter") {
        clearPendingConfirmations();
        void attachSelectedSession().catch(fail);
        return;
      }
      if (key.name === "l" || key.sequence === "l") {
        clearPendingConfirmations();
        openSelectedSessionLogs();
        return;
      }
      if (key.name === "d" || key.sequence === "d") {
        clearPendingConfirmations();
        void startOrAttachSidecar().catch(fail);
        return;
      }
      if (key.name === "p" || key.sequence === "p") {
        clearPendingConfirmations();
        void pauseSelectedSession().catch(fail);
        return;
      }
      if (key.name === "c" || key.sequence === "c") {
        clearPendingConfirmations();
        void completeSelectedSession().catch(fail);
        return;
      }
      if (key.name === "r" || key.sequence === "r") {
        void restoreSelectedSession().catch(fail);
        return;
      }
      if (key.name === "k" || key.sequence === "k") {
        void killSelectedSession().catch(fail);
        return;
      }
      if (key.name === "s" || key.sequence === "s") {
        clearPendingConfirmations();
        void respawnSelectedSession().catch(fail);
      }
    };

    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      if (refreshTimer) {
        clearInterval(refreshTimer);
      }
      if (detailDebounceTimer) {
        clearTimeout(detailDebounceTimer);
      }
      process.stdin.off("keypress", onKeypress);
      process.stdout.off("resize", onResize);
      disableTerminal();
    };

    enableTerminal();
    setSelectedSession(selectedSessionId);
    render();
    refreshTimer = setInterval(() => {
      void refresh();
    }, LIVE_LIST_REFRESH_MS);
    process.stdin.on("keypress", onKeypress);
    process.stdout.on("resize", onResize);
  });
}

// Exported so the exit-code wiring (the only externally observable effect
// besides stdout) can be unit-tested directly, without driving the full
// commander parse + host/config seams doctor's action depends on.
export async function outputResult<T>(args: {
  json: boolean;
  label: string;
  action: () => Promise<T>;
  render: (value: T) => string;
  success?: (value: T) => string | undefined;
  exitCode?: (value: T) => number | undefined;
}): Promise<void> {
  const value = args.json ? await args.action() : await withSpinner(args.label, args.action);
  if (args.json) {
    printJson(value);
  } else {
    const successLine = args.success?.(value);
    if (successLine !== undefined) {
      writeStdout(brandLine(successLine));
    }
    writeStdout(args.render(value));
  }
  const code = args.exitCode?.(value);
  if (code !== undefined) {
    process.exitCode = code;
  }
}

function resolveCliSpawnOverrides(options: {
  worktree?: boolean | string;
  shared?: boolean;
}): SpawnSessionRequest["overrides"] {
  if (options.shared && options.worktree !== undefined) {
    throw new Error("--shared cannot be combined with --worktree");
  }
  if (options.shared) {
    return { worktree: false };
  }
  if (options.worktree === undefined || options.worktree === false) {
    return undefined;
  }
  if (options.worktree === true) {
    return { worktree: true };
  }
  const defaultBranch = options.worktree.trim();
  if (!defaultBranch) {
    throw new Error("--worktree base branch must be a non-empty string");
  }
  return { worktree: true, defaultBranch };
}

function buildSubscriptionRequest(
  targetSessionId: string,
  rawStates: string[] | undefined,
  rawMessage: string | undefined,
  emptyStatesError: string,
): SubscribeSessionStatesRequest {
  const states = (rawStates ?? []).map(parseSubscriptionState);
  if (states.length === 0) {
    throw new Error(emptyStatesError);
  }
  const message = rawMessage?.trim();
  return {
    targetSessionId,
    states,
    ...(message ? { message } : {}),
  };
}

function resolveCliSpawnSubscriptions(options: {
  subscribeTo?: string;
  subscribeState?: string[];
  subscribeMessage?: string;
}): SubscribeSessionStatesRequest[] | undefined {
  if (options.subscribeTo !== undefined && !options.subscribeTo.trim()) {
    throw new Error("--subscribe-to must be a non-empty session id");
  }
  const target = options.subscribeTo?.trim();
  if (!target) {
    if (options.subscribeState?.length || options.subscribeMessage !== undefined) {
      throw new Error("--subscribe-state and --subscribe-message require --subscribe-to");
    }
    return undefined;
  }
  return [
    buildSubscriptionRequest(
      target,
      options.subscribeState,
      options.subscribeMessage,
      "--subscribe-to requires at least one --subscribe-state",
    ),
  ];
}

// Spawn-time subscribe targets fail silently on the server (spawn stays
// non-fatal so a typo'd target never blocks the new session — see
// applyRequestedStateSubscriptions). Validate here instead, before any
// spawn side effect (tmux/worktree), so a bad --subscribe-to id is a clear
// CLI error rather than a session that never gets its wakeup.
async function ensureCliSpawnSubscriptionTargetsExist(
  cliEntrypoint: string,
  configPath: string,
  subscriptions: SubscribeSessionStatesRequest[] | undefined,
): Promise<void> {
  if (!subscriptions) {
    return;
  }
  for (const entry of subscriptions) {
    try {
      await getJson<SessionView>(
        cliEntrypoint,
        `/sessions/${encodeURIComponent(entry.targetSessionId)}`,
        configPath,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/session not found/i.test(message)) {
        // Not a 404 for this target — a daemon-start failure, 500, or
        // transport error shouldn't be relabeled as an unknown target.
        throw error;
      }
      throw new Error(
        `--subscribe-to target session not found: ${entry.targetSessionId} (${message})`,
        { cause: error },
      );
    }
  }
}

export function createProgram(cliEntrypoint: string): Command {
  const program = new Command();
  registerReviewApp(program);

  program
    .name("spur")
    .description("Lean v2 orchestrator.")
    .usage("<command> [options]")
    .helpCommand(false)
    .helpOption("-h, --help", "Show help")
    .configureHelp({ formatHelp, showGlobalOptions: true })
    .option("--config <path>", "Path to spur.yaml")
    .version(getVersion(), "-V, --version", "Show version");

  program
    .command("mcp")
    .description("Serve full Spur daemon MCP tools over stdio or loopback HTTP")
    .option("--http", "Serve Streamable HTTP on the instance MCP port")
    .action(async (options: { http?: boolean }) => {
      const configPath = program.opts<{ config?: string }>().config;
      if (options.http) {
        const { runMcpHttp } = await import("./mcp-http.js");
        await runMcpHttp(configPath);
      } else {
        const { runMcp } = await import("./mcp.js");
        await runMcp(configPath);
      }
    });

  program
    .command("mcp-tunnel")
    .description("Run the configured OpenAI transport for the local MCP endpoint")
    .action(async () => {
      const { runMcpTunnel } = await import("./mcp-tunnel.js");
      await runMcpTunnel(program.opts<{ config?: string }>().config);
    });

  const initTailscaleFlags = new Set<string>();
  program
    .command("init")
    .description("Install user systemd units and start Spur after npm install.")
    .option("--no-start", "Install units and linger only; do not start services")
    .option("--expose-web", "Bind web UI to 0.0.0.0 instead of 127.0.0.1")
    .option("--web-port <port>", "Web listen port (default 5555)")
    .option(
      "--tailscale",
      "Install Tailscale if missing (needs root or sudo) and bind the web UI to the tailnet IP",
    )
    .option(
      "--no-tailscale",
      "Skip Tailscale and drop an existing tailnet bind; the spur-web unit binds 127.0.0.1 only",
    )
    .on("option:tailscale", () => initTailscaleFlags.add("--tailscale"))
    .on("option:no-tailscale", () => initTailscaleFlags.add("--no-tailscale"))
    .action((options, command: Command) => {
      // commander cannot express this conflict: both flags share one attribute.
      if (initTailscaleFlags.size === 2) {
        command.error("spur init: --tailscale and --no-tailscale cannot be used together", {
          exitCode: 2,
        });
      }
      const tailscale: NpmInitTailscaleMode | undefined =
        options.tailscale === true
          ? "install"
          : options.tailscale === false
            ? "off"
            : readWebUnitOptions(resolveSystemdScope(homedir())).tailscale
              ? "keep"
              : undefined;
      runNpmInit(cliEntrypoint, {
        ...(program.opts<{ config?: string }>().config
          ? { configPath: program.opts<{ config?: string }>().config }
          : {}),
        noStart: Boolean(options.noStart),
        exposeWeb: Boolean(options.exposeWeb),
        webPort: options.webPort,
        ...(tailscale !== undefined ? { tailscale } : {}),
      });
    });

  program
    .command("update")
    .description("Update Spur to a release and auto-roll-back if it fails to stabilize.")
    .argument("[version]", "Pinned release version (default: latest)")
    .option("--force", "Supersede a live monitor and proceed even if preflight is unhealthy")
    .action(async (versionArg: string | undefined, options: { force?: boolean }) => {
      await runUpdate(cliEntrypoint, {
        ...(program.opts<{ config?: string }>().config
          ? { configPath: program.opts<{ config?: string }>().config }
          : {}),
        ...(versionArg !== undefined ? { version: versionArg } : {}),
        force: Boolean(options.force),
      });
    });

  program
    .command("update-monitor", { hidden: true })
    .description("Internal post-update health monitor and rollback executor.")
    .action(async () => {
      await runUpdateMonitor(
        cliEntrypoint,
        undefined,
        undefined,
        program.opts<{ config?: string }>().config,
      );
    });

  program
    .command("reinit", { hidden: true })
    .description(
      "Reinstall user systemd units preserving the live web port/exposure/Tailscale bind, then restart and health-check.",
    )
    .action(() => {
      reinitUnits(cliEntrypoint, program.opts<{ config?: string }>().config);
    });

  program
    .command("doctor")
    .description("Check host install and project config health (read-only).")
    .option("--json", "Print raw JSON")
    .option("--scaffold", "Write spur.yaml when no project config is found")
    .action(async (options, command) => {
      await outputResult({
        json: Boolean(options.json),
        label: "checking host and project config",
        action: async (): Promise<DoctorResult> => {
          const collectedChecks = await collectHostInstallChecks();
          // Read-only: never bootstrap-writes the instance config. "absent"
          // (never initialized) and "invalid" (unparsable) both skip the
          // check entirely — there is no dataDir to scan sessions under.
          const instanceConfig = loadInstanceConfigReadOnly(
            getConfigPath(command.parent as Command),
          );
          if (instanceConfig.status === "ok") {
            collectedChecks.push(await checkAgentProcessOwnership(instanceConfig.config.dataDir));
            collectedChecks.push(
              checkGitHubPollDisabled(loadProjectScope(instanceConfig.config.configPath)),
            );
          }
          // `configRegistryPaths` rides on the "config-registry" check purely
          // as an internal carrier from `collectHostInstallChecks` to here
          // (see the field's doc comment in host-install.ts). The documented
          // public shape only has it at the top level of `DoctorResult`, so
          // strip it off the check before `hostChecks` is JSON-serialized —
          // otherwise `--json` emits the same array twice.
          const configRegistryPaths =
            collectedChecks.find((check) => check.id === "config-registry")?.configRegistryPaths ??
            [];
          const hostChecks = collectedChecks.map((check) => {
            if (check.id !== "config-registry" || check.configRegistryPaths === undefined) {
              return check;
            }
            const { configRegistryPaths: _perPathEntries, ...checkWithoutPaths } = check;
            return checkWithoutPaths;
          });
          const workspaceRoot = await resolveDoctorRepoRoot(process.cwd());
          const existingProjectConfigPath = findProjectConfigPathInDirectory(workspaceRoot);
          if (existingProjectConfigPath) {
            try {
              const projectConfig = loadProjectConfig(existingProjectConfigPath);
              // Severity is the check's static importance if it fails (an
              // invalid spur.yaml blocks connect/spawn — always "error"), not
              // a flag that flips with the outcome; the renderer only
              // surfaces it once `ok` is false.
              hostChecks.push({
                id: "project-config-valid",
                ok: true,
                severity: "error",
                detail: "spur.yaml parses and validates",
              });
              // D1-D3: per-project path/git/branch validation — only ever
              // runs against the project(s) this repo's spur.yaml actually
              // defines, config-conditional by construction (never fires on a
              // bare host with no project config, since this whole branch is
              // already gated on `existingProjectConfigPath`).
              const sessions =
                instanceConfig.status === "ok" ? listSessions(instanceConfig.config.dataDir) : [];
              for (const [projectId, project] of Object.entries(projectConfig.projects)) {
                hostChecks.push(
                  ...(await checkProjectWorkspace({
                    projectId,
                    path: project.path,
                    defaultBranch: project.defaultBranch,
                    worktree: project.worktree,
                    sharedSessionIds: sharedCheckoutSessionIds(sessions, projectId, project.path),
                  })),
                );
              }
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              hostChecks.push({
                id: "project-config-valid",
                ok: false,
                severity: "error",
                detail: message,
                fix: "Fix the reported error in spur.yaml",
              });
            }
            return { hostChecks, configRegistryPaths, existingProjectConfigPath };
          }
          if (!options.scaffold) {
            return { hostChecks, configRegistryPaths };
          }
          const scaffold = createProjectConfigScaffold(
            workspaceRoot,
            await readDoctorBranchHint(workspaceRoot),
          );
          writeProjectConfigScaffold(scaffold);
          return {
            hostChecks,
            configRegistryPaths,
            configPath: scaffold.configPath,
            defaultBranch: scaffold.defaultBranch,
            projectId: scaffold.projectId,
            sessionPrefix: scaffold.sessionPrefix,
          };
        },
        success: (result) =>
          result.existingProjectConfigPath
            ? `Project config exists at ${displayPathFromCwd(result.existingProjectConfigPath)}.`
            : result.configPath
              ? `Created ${displayPathFromCwd(result.configPath)}.`
              : "Host and project checks complete.",
        render: renderDoctorResult,
        exitCode: (result) => (hasErrorSeverity(result.hostChecks) ? 1 : undefined),
      });
    });

  program
    .command("cache")
    .description(
      "Report host caches outside ~/.spur (npm, browser MCP, ~/.cache, /tmp) and optionally prune them. Dry-run by default.",
    )
    .option("--json", "Print raw JSON")
    .option("--prune", "Preview or execute deletion of prunable entries (dry-run without --yes)")
    .option("--yes", "Confirm --prune non-interactively; required to actually delete anything")
    .action(async (options: { json?: boolean; prune?: boolean; yes?: boolean }, command) => {
      const instanceConfig = loadInstanceConfigReadOnly(getConfigPath(command.parent as Command));
      if (options.prune && options.yes && instanceConfig.status !== "ok") {
        throw new Error(
          `--prune --yes requires a resolved instance config (status: ${instanceConfig.status}); run \`spur init\` first`,
        );
      }
      await outputResult({
        json: Boolean(options.json),
        label: "measuring host caches",
        action: async (): Promise<CacheActionResult> => {
          const plan = await planCachePrune({ instanceConfig });
          if (options.prune && options.yes && instanceConfig.status === "ok") {
            const outcome = await executePrune(plan.candidates, instanceConfig);
            return { plan, outcome, wouldPrune: false };
          }
          return { plan, wouldPrune: Boolean(options.prune) };
        },
        render: renderCacheActionResult,
      });
    });

  program
    .command("gc")
    .description(
      "Reclaim stale session worktrees and archive terminal session records (dry run unless --execute).",
    )
    .option("--execute", "Apply the plan; without this flag nothing is removed or archived")
    .option(
      "--older-than <days>",
      "Minimum age in days of a record; the whole group for worktree removal",
    )
    .option("--statuses <list>", "Statuses to collect, comma-separated: completed,killed,stopped")
    .option("--project <id>", "Only consider sessions of one configured project")
    .option("--limit <number>", "Maximum groups to act on in one run")
    .option("--no-sizes", "Skip `du` size measurement (no freed-byte reporting)")
    .option("--json", "Print raw JSON")
    .action(async (options, command) => {
      const configPath = prepareInstanceConfig(command.parent as Command).configPath;
      const base = loadConfig(configPath);
      const registry = readConfigRegistryFile(base.dataDir);
      const config = buildMergedConfig(configPath, registry.configPaths, {
        skipInvalid: true,
      }).config;
      const projectFilter = options.project?.trim();
      if (projectFilter && !config.projects[projectFilter]) {
        throw new Error(`Unknown project: ${projectFilter}`);
      }
      const olderThanDays =
        options.olderThan === undefined
          ? config.sessionGc.olderThanDays
          : parseNonNegativeIntegerOption(String(options.olderThan), "--older-than");
      const statuses =
        options.statuses === undefined
          ? config.sessionGc.statuses
          : parseSessionGcStatusesOption(String(options.statuses));
      const limit =
        options.limit === undefined
          ? DEFAULT_GC_CLI_LIMIT
          : parsePositiveIntegerOption(String(options.limit), "--limit");
      const dryRun = !options.execute;
      const sizes = options.sizes !== false;
      await outputResult({
        json: Boolean(options.json),
        label: dryRun ? "planning session gc" : "running session gc",
        action: async () => {
          const deps = createGcDeps(config);
          // An unreadable task store fails the command before anything is planned or removed.
          const holds = await deps.readTaskHolds();
          const plan = planSessionGc({
            sessions: listSessions(config.dataDir),
            worktreeDir: config.worktreeDir,
            now: new Date(),
            olderThanDays,
            statuses,
            limit,
            ...(projectFilter ? { projectFilter } : {}),
            pathExists: (path) => workspaceExists(path),
            taskHoldOf: holds.holdOf,
          });
          return executeSessionGc(plan, deps, { dryRun, sizes });
        },
        render: renderSessionGcResult,
        exitCode: (report) => (report.totals.errors > 0 ? 1 : undefined),
      });
    });

  program
    .command("usage")
    .description(
      "Show provider quota windows (Claude accounts, Codex) and session token totals for today, 7 days, 30 days. Read-only; never refreshes saved logins.",
    )
    .option("--json", "Print raw JSON")
    .action(async (options: { json?: boolean }, command) => {
      const configPath = prepareInstanceConfig(command.parent as Command).configPath;
      await outputResult({
        json: Boolean(options.json),
        label: "loading usage",
        action: () => getJson<UsageReport>(cliEntrypoint, "/usage", configPath),
        render: renderUsageReport,
      });
    });

  program
    .command("rate-limit")
    .description("Manage a live session's rate-limit episode.")
    .command("clear")
    .description("Clear a stale rate limit after checking provider quota.")
    .argument("<sessionId>", "Session id")
    .option("--force", "Skip the provider quota check")
    .option("--json", "Print raw JSON")
    .action(async (sessionId: string, options: { force?: boolean; json?: boolean }, command) => {
      const configPath = prepareInstanceConfig(command.parent?.parent as Command).configPath;
      await outputResult({
        json: Boolean(options.json),
        label: "clearing rate limit",
        action: () =>
          postJson<RateLimitClearResult>(
            cliEntrypoint,
            `/sessions/${encodeURIComponent(sessionId)}/rate-limit/clear`,
            options.force ? { force: true } : {},
            configPath,
          ),
        render: (result) =>
          `Rate limit cleared for ${result.sessionId}: ${result.state}; delivery ${result.deliveryScheduled ? "scheduled" : "held"}.`,
      });
    });

  program
    .command("disk")
    .description(
      "Report Spur-attributable disk usage: report-only stores, host caches, and worktree build caches. Read-only; writes <dataDir>/disk-budget.json.",
    )
    .option("--json", "Print raw JSON")
    .action(async (options: { json?: boolean }, command) => {
      const configPath = prepareInstanceConfig(command.parent as Command).configPath;
      const config = loadConfig(configPath);
      await outputResult({
        json: Boolean(options.json),
        label: "measuring disk budget",
        action: async () => {
          const sessions = listSessions(config.dataDir);
          const worktreePaths = [
            ...new Set(
              sessions
                .map((s) => s.worktreePath.trim())
                .filter(Boolean)
                .filter((path) => containmentRel(config.worktreeDir, path) !== undefined),
            ),
          ];
          const report = await measureDiskBudget(
            { du: realDu },
            { dataDir: config.dataDir, worktreeDir: config.worktreeDir, worktreePaths },
          );
          await writeDiskBudgetReport(config.dataDir, report);
          return report;
        },
        render: renderDiskBudgetReport,
      });
    });

  program
    .command("artifacts-gc")
    .description(
      "Prune oversized agent-history artifacts per session workspace (dry run unless --execute).",
    )
    .option("--execute", "Apply the plan; without this flag nothing is deleted")
    .option("--older-than <days>", "Age prune cutoff; applies only to completed/killed/stopped")
    .option("--max-bytes <bytes>", "Agent-history bytes kept per workspace")
    .option("--max-files <number>", "Agent-history files kept per workspace")
    .option("--project <id>", "Only consider sessions of one configured project")
    .option("--limit <number>", "Maximum workspaces to act on in one run")
    .option("--json", "Print raw JSON")
    .action(async (options, command) => {
      const configPath = prepareInstanceConfig(command.parent as Command).configPath;
      const base = loadConfig(configPath);
      const registry = readConfigRegistryFile(base.dataDir);
      const config = buildMergedConfig(configPath, registry.configPaths, {
        skipInvalid: true,
      }).config;
      const projectFilter = options.project?.trim();
      if (projectFilter && !config.projects[projectFilter]) {
        throw new Error(`Unknown project: ${projectFilter}`);
      }
      const retention = config.artifactRetention;
      const olderThanDays =
        options.olderThan === undefined
          ? retention.olderThanDays
          : parseNonNegativeIntegerOption(String(options.olderThan), "--older-than");
      const maxBytesPerSession =
        options.maxBytes === undefined
          ? retention.maxBytesPerSession
          : parsePositiveIntegerOption(String(options.maxBytes), "--max-bytes");
      const maxFilesPerSession =
        options.maxFiles === undefined
          ? retention.maxFilesPerSession
          : parsePositiveIntegerOption(String(options.maxFiles), "--max-files");
      const limit =
        options.limit === undefined
          ? DEFAULT_GC_CLI_LIMIT
          : parsePositiveIntegerOption(String(options.limit), "--limit");
      const dryRun = !options.execute;
      await outputResult({
        json: Boolean(options.json),
        label: dryRun ? "planning artifact retention" : "running artifact retention",
        action: () => {
          const plan = planArtifactRetention({
            sessions: listSessions(config.dataDir),
            now: new Date(),
            olderThanDays,
            maxBytesPerSession,
            maxFilesPerSession,
            limit,
            ...(projectFilter ? { projectFilter } : {}),
            listArtifacts: listAnchorArtifacts(config.dataDir),
          });
          return Promise.resolve(
            executeArtifactRetention(plan, createArtifactRetentionDeps(config), { dryRun }),
          );
        },
        render: renderArtifactRetentionResult,
        exitCode: (report) => (report.totals.errors > 0 ? 1 : undefined),
      });
    });

  program
    .command("disk-gc")
    .description(
      "Reclaim stale browser MCP profile dirs and worktree build caches in terminal worktrees, and cap ~/.npm/_cacache with npm-native per-key `npm cache clean`. Dry run unless --execute.",
    )
    .option("--execute", "Apply the plan; without this flag nothing is removed")
    .option(
      "--browser-revisions",
      "Also prune unpinned playwright browser revisions (delegates to `spur cache`'s pin resolver)",
    )
    .option("--older-than <days>", "Minimum age in days of a build-cache dir's newest file")
    .option("--limit <number>", "Maximum worktrees to consider in one run")
    .option("--json", "Print raw JSON")
    .action(
      async (
        options: {
          execute?: boolean;
          browserRevisions?: boolean;
          olderThan?: string;
          limit?: string;
          json?: boolean;
        },
        command,
      ) => {
        const configPath = prepareInstanceConfig(command.parent as Command).configPath;
        const config = loadConfig(configPath);
        const instanceConfig = loadInstanceConfigReadOnly(configPath);
        if (instanceConfig.status !== "ok") {
          throw new Error(
            `disk-gc requires a resolved instance config (status: ${instanceConfig.status}); run \`spur init\` first`,
          );
        }
        const dryRun = !options.execute;
        const olderThanDays =
          options.olderThan === undefined
            ? config.diskBudget.buildCacheOlderThanDays
            : parseNonNegativeIntegerOption(String(options.olderThan), "--older-than");
        const maxWorktrees =
          options.limit === undefined
            ? config.diskBudget.maxWorktreesPerSweep
            : parsePositiveIntegerOption(String(options.limit), "--limit");
        const home = homedir();
        await outputResult({
          json: Boolean(options.json),
          label: dryRun ? "planning disk gc" : "running disk gc",
          action: async () => {
            const sessions = listSessions(config.dataDir);
            const buildCache = await planBuildCacheGc({
              sessions,
              worktreeDir: config.worktreeDir,
              now: new Date(),
              olderThanDays,
              maxWorktrees,
              listBuildCacheDirs: findBuildCacheDirs,
              measureBytes: measureDiskGcBytes,
            });

            const snapshot = await snapshotProcesses();
            const processListReadable = snapshot.status === "ok" && snapshot.processes.length > 0;
            const processes = snapshot.status === "ok" ? snapshot.processes : [];
            const profiles = await planProfileGc({
              roots: [
                { rootId: "playwright-browsers", path: join(home, ".cache", "ms-playwright") },
                {
                  rootId: "playwright-mcp-profiles",
                  path: join(home, ".cache", "ms-playwright-mcp"),
                },
              ],
              now: new Date(),
              processes,
              myUid: process.getuid?.(),
              listProfileDirs: async (rootPath) => {
                try {
                  return await readdirAsync(rootPath);
                } catch {
                  return [];
                }
              },
              statProfile: async (path) => {
                const st = await lstatAsync(path);
                return { uid: st.uid, isSymlink: st.isSymbolicLink(), mtimeMs: st.mtimeMs };
              },
              measureBytes: measureDiskGcBytes,
              singletonLockLivePid,
            });

            const browserRevisions = options.browserRevisions
              ? await planBrowserRevisionCandidates(instanceConfig)
              : [];

            // B2: a destructive path must never trust a cached, possibly
            // stale-or-absent measurement (disk-budget.json has no
            // freshness check at all, unlike the daemon's warn sweep) — it
            // measures `_cacache` itself via the same `du` the report uses.
            const cacacheBytes = await realDu(join(home, ".npm", "_cacache"));
            const npmCap =
              cacacheBytes !== null
                ? await planNpmCap(
                    home,
                    cacacheBytes,
                    config.diskBudget.npmCacheMaxGb * 1024 * 1024 * 1024,
                    processes,
                    processListReadable,
                  )
                : ({ kind: "not-over-cap" } as const);

            const plan: DiskGcPlan = {
              generatedAt: new Date().toISOString(),
              buildCache,
              profiles,
              browserRevisions,
              npmCap,
            };
            const deps = await createDiskGcDeps(config, instanceConfig);
            return executeDiskGc(plan, deps, {
              dryRun,
              browserRevisions: Boolean(options.browserRevisions),
              npmCap: true,
            });
          },
          render: renderDiskGcReport,
        });
      },
    );

  const auth = program.command("auth").description("Manage saved provider authorization.");
  auth
    .command("accounts")
    .description("List saved Claude and Codex authorization profiles.")
    .option("--agent <name>", "claude or codex")
    .option("--json", "Print raw JSON")
    .action(async (options, command) => {
      const configPath = prepareInstanceConfig(command.parent?.parent as Command).configPath;
      const provider =
        options.agent !== undefined ? authProviderSchema.parse(options.agent) : undefined;
      const result = await getJson<{ accounts: AuthAccountSummary[] }>(
        cliEntrypoint,
        `/auth-accounts${provider ? `?agent=${provider}` : ""}`,
        configPath,
      );
      if (options.json) printJson(result);
      else
        for (const account of result.accounts) {
          writeStdout(
            `${account.id}\t${account.provider}\t${account.displayName}\t${account.status}\t${authQuotaLeft(account)}`,
          );
        }
    });
  auth
    .command("login")
    .description("Sign in to a saved authorization profile.")
    .argument("<accountId>")
    .option("--json", "Start login and print its status without waiting")
    .action(async (accountId: string, options, command) => {
      const configPath = prepareInstanceConfig(command.parent?.parent as Command).configPath;
      await runAuthLogin(accountId, options.json === true, configPath);
    });
  auth
    .command("add")
    .description("Add a Claude or Codex authorization profile and sign in to it.")
    .requiredOption("--agent <name>", "claude or codex")
    .option("--json", "Start login and print the profile and login status without waiting")
    .action(async (options, command) => {
      const configPath = prepareInstanceConfig(command.parent?.parent as Command).configPath;
      const { account } = await postJson<{ account: AuthAccountSummary }>(
        cliEntrypoint,
        "/auth-accounts",
        { provider: authProviderSchema.parse(options.agent) },
        configPath,
      );
      if (!options.json) writeStdout(`Added ${account.provider} profile ${account.id}`);
      await runAuthLogin(account.id, options.json === true, configPath, account);
    });
  auth
    .command("pool")
    .description("Show or change a provider pool's default profile and auto-rotation.")
    .argument("<agent>", "claude or codex")
    .option("--auto-rotate <state>", "on or off")
    .option("--default <accountId>", "Default profile for Auto sessions")
    .option("--json", "Print raw JSON")
    .action(async (agent: string, options, command) => {
      const configPath = prepareInstanceConfig(command.parent?.parent as Command).configPath;
      const provider = authProviderSchema.parse(agent);
      if (options.autoRotate !== undefined && !["on", "off"].includes(options.autoRotate)) {
        throw new Error("--auto-rotate must be on or off");
      }
      const update = {
        ...(options.autoRotate !== undefined ? { autoRotate: options.autoRotate === "on" } : {}),
        ...(options.default !== undefined ? { defaultAccountId: options.default } : {}),
      };
      const pool =
        Object.keys(update).length > 0
          ? (
              await patchJson<{ pool: AuthPool }>(
                cliEntrypoint,
                `/auth-pools/${provider}`,
                update,
                configPath,
              )
            ).pool
          : ((
              await getJson<{ pools: Partial<Record<AuthProvider, AuthPool>> }>(
                cliEntrypoint,
                `/auth-accounts?agent=${provider}`,
                configPath,
              )
            ).pools[provider] ?? null);
      if (options.json) printJson({ provider, pool });
      else if (!pool) writeStdout(`${provider}: no pool; sessions use host authorization`);
      else
        writeStdout(
          `${provider}\tdefault=${pool.defaultAccountId ?? "none"}\tauto-rotate=${pool.autoRotate ? "on" : "off"}`,
        );
    });
  auth
    .command("switch")
    .description("Select a session's managed profile, or Auto, for its next request.")
    .argument("<sessionId>")
    .argument("<accountId>", "Profile id, or auto")
    .option("--json", "Print raw JSON")
    .action(async (sessionId: string, accountId: string, options, command) => {
      const configPath = prepareInstanceConfig(command.parent?.parent as Command).configPath;
      const session = await postJson<SessionView>(
        cliEntrypoint,
        `/sessions/${encodeURIComponent(sessionId)}/switch-auth`,
        { accountId: accountId === "auto" ? null : accountId },
        configPath,
      );
      if (options.json) printJson(session);
      else
        writeStdout(
          `${sessionId}\t${session.auth?.mode ?? "direct"}\t${session.auth?.effectiveAccountId ?? "host"}`,
        );
    });
  auth
    .command("clear-limit")
    .description("Clear a managed profile's usage-limit cooldown by hand.")
    .argument("<accountId>")
    .option("--json", "Print raw JSON")
    .action(async (accountId: string, options, command) => {
      const configPath = prepareInstanceConfig(command.parent?.parent as Command).configPath;
      const result = await postJson<{ accountId: string; cleared: boolean }>(
        cliEntrypoint,
        `/auth-accounts/${encodeURIComponent(accountId)}/clear-limit`,
        {},
        configPath,
      );
      if (options.json) printJson(result);
      else
        writeStdout(
          result.cleared
            ? `Cleared usage limit of ${accountId}`
            : `${accountId} had no usage limit`,
        );
    });

  async function runAuthLogin(
    accountId: string,
    json: boolean,
    configPath: string,
    account?: AuthAccountSummary,
  ): Promise<void> {
    const path = `/auth-accounts/${encodeURIComponent(accountId)}`;
    let status = await postJson<AuthLogin>(cliEntrypoint, `${path}/login`, {}, configPath);
    if (json) {
      printJson(account ? { account, login: status } : status);
      return;
    }
    // Interruption cancels the pending sign-in; the companion bounds an orphaned one at 16 minutes.
    const abort = new AbortController();
    const interrupt = () => abort.abort();
    const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
    for (const signal of signals) process.once(signal, interrupt);
    const prompt = createPromptInterface({ input: process.stdin, output: process.stdout });
    // A TTY Ctrl-C reaches readline, not the process, while the interface is open.
    prompt.on("SIGINT", interrupt);
    const displayed = new Set<string>();
    let submittedPrompt: string | undefined;
    try {
      while (status.status !== "ready") {
        if (status.status === "failed" || status.status === "sign-in-required") {
          throw new Error(status.error ?? "Authorization sign-in did not complete");
        }
        for (const value of [status.url, status.userCode]) {
          if (value && !displayed.has(value)) {
            displayed.add(value);
            writeStdout(value);
          }
        }
        if (status.prompt && !status.userCode && submittedPrompt !== status.prompt) {
          const input = await prompt.question(`${status.prompt} `, { signal: abort.signal });
          submittedPrompt = status.prompt;
          status = await postJson<AuthLogin>(
            cliEntrypoint,
            `${path}/login-input`,
            { input },
            configPath,
          );
        } else {
          await sleep(1_000, undefined, { signal: abort.signal });
          status = await getJson<AuthLogin>(cliEntrypoint, `${path}/login-status`, configPath);
        }
      }
      writeStdout("Authorization ready");
    } finally {
      for (const signal of signals) process.removeListener(signal, interrupt);
      prompt.close();
      if (status.status !== "ready") {
        await postJson(cliEntrypoint, `${path}/login-input`, { cancel: true }, configPath).catch(
          () => {},
        );
      }
    }
  }

  program
    .command("spawn")
    .description("Start a session for a configured project.")
    .argument("<project>", "Configured project id")
    .argument("[prompt...]", "Optional task prompt")
    .option("--agent <name>", "Agent to start: claude, codex, cursor, or opencode")
    .option("--auth-account <id>", "Pin a saved authorization account for this session")
    .addOption(reasoningEffortOption())
    .option(
      "--model <id>",
      "Model id for the resolved agent (from --agent, else the default agent); must be valid for that agent",
    )
    .option(
      "--mode <name>",
      "Session mode from projects.<id>.modes; overrides the project default mode",
    )
    .option(
      "--plan",
      "Start in plan mode (adds a planning-only prompt, disables spawn steps; Claude startup uses --permission-mode plan; Cursor uses --plan; Codex launch is unchanged)",
    )
    .option(
      "--restrict-writes",
      "Block file writes while allowing GitHub comments and MCP calls (Claude/Codex deny hooks; Cursor uses --plan; keeps spawn steps)",
    )
    .option("--branch <name>", "Branch name to use")
    .option("--step <label>", "Add a pipeline step; repeatable", appendOptionValue)
    .option(
      "--worktree [defaultBranch]",
      "Use an owned worktree; optionally override the base branch",
    )
    .option("--shared", "Use the project path directly for this session (no worktree)")
    .option(
      "--subscribe-to <sessionId>",
      "Subscribe the new session to another session's state transitions",
    )
    .option(
      "--subscribe-state <state>",
      "State to watch for --subscribe-to; repeatable",
      appendOptionValue,
    )
    .option("--subscribe-message <message>", "Message delivered when the subscription fires")
    .option(
      "--link <label=url>",
      "Session link set at creation; repeatable",
      collectOptionValue,
      [],
    )
    .option("--prompt-file <path|->", "Read the task prompt from a file, or stdin with -")
    .option("--task <id>", "Start the session on an existing task of the project")
    .option(
      "--idempotency-key <key>",
      "Retry-safe key: a repeat with the same key and request returns the existing session",
    )
    .option("--force", FORCE_QUOTA_HELP)
    .option("--force-quota", FORCE_QUOTA_HELP)
    .option("--json", "Print raw JSON")
    .action(async (project: string, promptParts: string[] | undefined, options, command) => {
      const parentProgram = command.parent as Command;
      const explicitConfigPath = getConfigPath(parentProgram);
      const instance = prepareInstanceConfig(parentProgram);
      printBootstrapNotice(instance.initialized, Boolean(options.json), instance.configPath);
      const autoConnect = await maybeAutoConnectProject(
        cliEntrypoint,
        instance.configPath,
        explicitConfigPath,
      );
      if (autoConnect.notice && !options.json) {
        writeStdout(brandLine(autoConnect.notice));
      }
      if (autoConnect.warning && !options.json) {
        writeStdout(brandLine(autoConnect.warning));
      }
      const overrides = resolveCliSpawnOverrides(options);
      const subscriptions = resolveCliSpawnSubscriptions(options);
      const positionalPrompt = (promptParts ?? []).join(" ").trim();
      if (options.promptFile !== undefined && positionalPrompt) {
        throw new Error("use either [prompt...] or --prompt-file");
      }
      const promptFile = options.promptFile as string | undefined;
      const prompt =
        promptFile === undefined
          ? positionalPrompt
          : readFileSync(promptFile === "-" ? 0 : promptFile, "utf-8").trim();
      const links = normalizeSlotLinks((options.link as string[]).map(parseSlotLink));
      const repeatedLabel = links.find(
        (link, index) => links.findIndex((other) => other.label === link.label) !== index,
      );
      if (repeatedLabel) {
        throw new Error(`--link label repeated: ${repeatedLabel.label}`);
      }
      const idempotencyKey = options.idempotencyKey as string | undefined;
      const configPath = instance.configPath;
      const availableProjects = await listProjects(cliEntrypoint, configPath);
      if (!availableProjects.some((entry) => entry.id === project)) {
        throw new Error(
          `Unknown project: ${project}. Run \`spur connect\` in the project directory or add it to the global registry first.`,
        );
      }
      await ensureCliSpawnSubscriptionTargetsExist(cliEntrypoint, configPath, subscriptions);

      let branch: string | undefined = options.branch;
      const forceQuota = Boolean(options.force || options.forceQuota);

      // Interactive branch confirmation: TTY, no --json, no explicit --branch
      // A model-generated branch would differ between retries of one idempotency key.
      // --task spawns keep the task worktree's branch: a confirmed suggestion would be refused.
      const interactive =
        !options.json &&
        !branch &&
        options.task === undefined &&
        idempotencyKey === undefined &&
        process.stdin.isTTY &&
        process.stdout.isTTY;
      if (interactive && prompt) {
        const preflight = await withSpinner("running preflight", () =>
          postPreflight(
            cliEntrypoint,
            project,
            {
              prompt,
              agent: options.agent,
              authAccountId: (options.authAccount as string | undefined) ?? null,
              ...(overrides !== undefined ? { overrides } : {}),
            },
            configPath,
          ).catch((error: unknown) => {
            if (forceQuota && error instanceof AuthorizationCooldownError) return { branch: null };
            throw error;
          }),
        );
        if (preflight.branch) {
          const confirmed = await text({
            message: "Branch name",
            defaultValue: preflight.branch,
            placeholder: preflight.branch,
          });
          if (isCancel(confirmed)) {
            cancel("spawn cancelled");
            process.exit(0);
          }
          branch = confirmed.trim() || preflight.branch;
        }
      }

      const payload: SpawnSessionRequest = {
        project,
        prompt,
        ...(options.step !== undefined ? { steps: options.step as string[] } : {}),
        agent: options.agent,
        ...(options.authAccount !== undefined
          ? { authAccountId: options.authAccount as string }
          : {}),
        ...(options.model !== undefined ? { model: options.model as string } : {}),
        ...(options.reasoningEffort !== undefined
          ? { reasoningEffort: options.reasoningEffort as ProviderReasoningEffort }
          : {}),
        ...(options.mode !== undefined ? { mode: options.mode as string } : {}),
        ...(options.plan ? { planMode: true } : {}),
        ...(options.restrictWrites ? { restrictWrites: true } : {}),
        ...(branch !== undefined ? { branch } : {}),
        ...(overrides !== undefined ? { overrides } : {}),
        ...(subscriptions ? { subscriptions } : {}),
        ...(links.length > 0 ? { slots: { links } } : {}),
        ...(options.task !== undefined ? { taskId: options.task as string } : {}),
        ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
        ...(forceQuota ? { forceQuota: true } : {}),
      };
      await outputResult({
        json: Boolean(options.json),
        label: "starting session",
        action: () =>
          postJson<SpawnSessionResponse>(cliEntrypoint, "/sessions", payload, configPath),
        success: (session) =>
          session.replayed ? `existing session ${session.id} (same idempotency key)` : undefined,
        render: renderSessionCard,
      });
    });

  program
    .command("shepherd")
    .description("Start or reopen the built-in Spur Shepherd.")
    .argument("[prompt...]", "Optional Shepherd instruction")
    .option("--json", "Print raw JSON")
    .action(async (promptParts: string[] | undefined, options, command) => {
      const configPath = prepareInstanceConfig(command.parent as Command).configPath;
      const prompt = (promptParts ?? []).join(" ").trim();
      const body = prompt ? { prompt } : {};
      await outputResult({
        json: Boolean(options.json),
        label: "starting Shepherd",
        action: () => postJson<SessionView>(cliEntrypoint, "/shepherd/spawn", body, configPath),
        success: (session) => `Shepherd ready in ${session.id}.`,
        render: renderSessionCard,
      });
    });

  program
    .command("list")
    .alias("ls")
    .description("Show sessions; on a TTY, open the live selector.")
    .option("--json", "Print raw JSON")
    .option("--all", "Include completed sessions in JSON output")
    .option("--link <label[=url]>", "Filter JSON output by link", collectOptionValue, [])
    .action(async (options, command) => {
      if (!options.json && (options.all || options.link.length > 0)) {
        throw new Error("list --all and --link require --json");
      }
      const parentProgram = command.parent as Command;
      const explicitConfigPath = getConfigPath(parentProgram);
      const instance = prepareInstanceConfig(parentProgram);
      printBootstrapNotice(instance.initialized, Boolean(options.json), instance.configPath);
      const autoConnect = await maybeAutoConnectProject(
        cliEntrypoint,
        instance.configPath,
        explicitConfigPath,
      );
      if (autoConnect.notice && !options.json) {
        writeStdout(brandLine(autoConnect.notice));
      }
      if (autoConnect.warning && !options.json) {
        writeStdout(brandLine(autoConnect.warning));
      }
      const configPath = instance.configPath;
      if (options.json) {
        await outputResult({
          json: true,
          label: "loading sessions",
          action: () =>
            loadRawSessions(cliEntrypoint, configPath, {
              all: Boolean(options.all),
              links: options.link,
            }),
          render: () => "",
        });
        return;
      }
      if (process.stdin.isTTY && process.stdout.isTTY) {
        await runInteractiveSessionList(cliEntrypoint, configPath);
        return;
      }
      const data = await withSpinner("loading sessions", () =>
        loadHumanListData(cliEntrypoint, configPath),
      );
      writeStdout(renderSessionDashboard(data));
    });

  program
    .command("transitions")
    .description("Poll retained session lifecycle transitions.")
    .option("--since <cursor>", "Resume after an opaque cursor")
    .option(
      "--link <label[=url]>",
      "Filter by event-time link; repeated filters use AND",
      collectOptionValue,
      [],
    )
    .option("--limit <n>", "Maximum matching entries (1..1000; default 200)")
    .option("--kinds <kinds>", "Comma-separated status,state; omit for lifecycle events")
    .option("--json", "Print the response envelope")
    .action(async (options, command) => {
      const configPath = prepareInstanceConfig(command.parent as Command).configPath;
      const query = new URLSearchParams();
      if (options.since !== undefined) query.set("since", options.since);
      if (options.limit !== undefined) query.set("limit", options.limit);
      if (options.kinds !== undefined) query.set("kinds", options.kinds);
      for (const link of options.link) query.append("link", link);
      const suffix = query.size > 0 ? `?${query.toString()}` : "";
      await outputResult({
        json: Boolean(options.json),
        label: "loading transitions",
        action: () =>
          getJson<SessionTransitionsResponse>(
            cliEntrypoint,
            `/sessions/transitions${suffix}`,
            configPath,
          ),
        render: (result) =>
          [
            ...result.entries.map(
              (entry) =>
                `${entry.at} ${entry.sessionId} ${entry.kind} ${entry.from ?? "∅"} -> ${entry.to}`,
            ),
            `nextCursor: ${result.nextCursor}`,
            `hasMore: ${result.hasMore}`,
          ].join("\n"),
      });
    });

  program
    .command("connect")
    .description("Connect a local Spur project config to the running instance.")
    .argument("[path]", "Path to a project spur.yaml")
    .option("--json", "Print raw JSON")
    .action(async (path: string | undefined, options, command) => {
      const instance = prepareInstanceConfig(command.parent as Command);
      printBootstrapNotice(instance.initialized, Boolean(options.json), instance.configPath);
      const projectConfigPath = path ? resolve(path) : findProjectConfigPath();
      if (!projectConfigPath) {
        throw new Error("No local spur.yaml or spur.yml found to connect");
      }
      await outputResult({
        json: Boolean(options.json),
        label: "connecting project config",
        action: () => connectProjectConfig(cliEntrypoint, projectConfigPath, instance.configPath),
        success: (result: ProjectConfigMutationResponse) =>
          result.changed
            ? `Connected ${projectConfigPath}.`
            : `${projectConfigPath} already connected.`,
        render: (result: ProjectConfigMutationResponse) =>
          brandLine(`${result.projects.length} projects available.`),
      });
    });

  program
    .command("disconnect")
    .description("Disconnect a local Spur project config from the running instance.")
    .argument("[path]", "Path to a project spur.yaml")
    .option("--json", "Print raw JSON")
    .action(async (path: string | undefined, options, command) => {
      const instance = prepareInstanceConfig(command.parent as Command);
      printBootstrapNotice(instance.initialized, Boolean(options.json), instance.configPath);
      const projectConfigPath = path ? resolve(path) : findProjectConfigPath();
      if (!projectConfigPath) {
        throw new Error("No local spur.yaml or spur.yml found to disconnect");
      }
      await outputResult({
        json: Boolean(options.json),
        label: "disconnecting project config",
        action: () =>
          disconnectProjectConfig(cliEntrypoint, projectConfigPath, instance.configPath),
        success: (result: ProjectConfigMutationResponse) =>
          result.changed
            ? `Disconnected ${projectConfigPath}.`
            : `${projectConfigPath} was not changing the active registry.`,
        render: (result: ProjectConfigMutationResponse) =>
          brandLine(`${result.projects.length} projects available.`),
      });
    });

  program
    .command("wake")
    .description("Schedule a wake-up message for a session.")
    .argument("<sessionId>", "Session id")
    .argument("[message...]", "Wake-up message")
    .option("--in <duration>", "Delay before wake-up, e.g. 10m or 2h")
    .option("--at <iso>", "Absolute wake-up time")
    .option("--every <duration>", "Repeat wake-up at this interval")
    .option("--daily-at <times>", "Repeat wake-up at local HH:MM time(s), comma-separated")
    .option("--until <condition>", "Condition that ends a recurring wake")
    .option("--cancel", "Cancel recurring wakes for this session")
    .option("--json", "Print raw JSON")
    .action(async (sessionId: string, messageParts: string[] | undefined, options, command) => {
      const configPath = prepareInstanceConfig(command.parent as Command).configPath;
      if (options.cancel === true) {
        if (
          typeof options.in === "string" ||
          typeof options.at === "string" ||
          typeof options.every === "string" ||
          typeof options.dailyAt === "string" ||
          typeof options.until === "string" ||
          (messageParts ?? []).length > 0
        ) {
          throw new Error("--cancel cannot be combined with wake scheduling options");
        }
        await outputResult({
          json: Boolean(options.json),
          label: "cancelling recurring wake",
          action: () =>
            postJson<SessionView>(
              cliEntrypoint,
              `/sessions/${sessionId}/wake/cancel`,
              {},
              configPath,
            ),
          success: (session) => `Cancelled recurring wake for ${session.id}.`,
          render: renderSessionCard,
        });
        return;
      }
      const payload: ScheduleSessionWakeRequest = {
        message: (messageParts ?? []).join(" ").trim(),
      };
      if (typeof options.in === "string") {
        payload.delayMs = parseDurationMs(options.in);
      }
      if (typeof options.at === "string") {
        payload.at = options.at.trim();
      }
      if (typeof options.every === "string") {
        payload.intervalMs = parseDurationMs(options.every, "--every");
      }
      if (typeof options.dailyAt === "string") {
        payload.dailyAt = options.dailyAt.split(",");
      }
      if (typeof options.until === "string") {
        payload.stopCondition = options.until.trim();
      }
      if (
        payload.dailyAt !== undefined &&
        (payload.delayMs !== undefined ||
          payload.at !== undefined ||
          payload.intervalMs !== undefined)
      ) {
        throw new Error("--daily-at cannot be combined with --in, --at, or --every");
      }
      if (payload.dailyAt !== undefined && payload.stopCondition === undefined) {
        throw new Error("--daily-at requires --until");
      }
      if (
        payload.intervalMs === undefined &&
        payload.dailyAt === undefined &&
        payload.stopCondition !== undefined
      ) {
        throw new Error("--until requires --every or --daily-at");
      }
      await outputResult({
        json: Boolean(options.json),
        label: "scheduling wake",
        action: () =>
          postJson<SessionView>(cliEntrypoint, `/sessions/${sessionId}/wake`, payload, configPath),
        success: (session) =>
          payload.intervalMs === undefined && payload.dailyAt === undefined
            ? `Scheduled wake for ${session.id}.`
            : `Scheduled recurring wake for ${session.id}.`,
        render: renderSessionCard,
      });
    });

  program
    .command("send")
    .description("Send a follow-up message to a session.")
    .argument("<sessionId>", "Session id")
    .argument("<message...>", "Message to send")
    .option("--interrupt", "Interrupt active work; kills the tool call in flight")
    .option("--force-quota", FORCE_QUOTA_HELP)
    .option("--hold-for-consent <key>", "Queue plain text during pending consent with a retry key")
    .option("--receipt-file <path>", "Write the held send receipt atomically after acceptance")
    .option("--json", "Print raw JSON")
    .action(async (sessionId: string, messageParts: string[], options, command) => {
      const configPath = prepareInstanceConfig(command.parent as Command).configPath;
      const payload: SendMessageRequest = { message: messageParts.join(" ") };
      const holdForConsent: string | undefined = options.holdForConsent;
      const receiptFile: string | undefined = options.receiptFile;
      if (receiptFile !== undefined && holdForConsent === undefined)
        throw new Error("--receipt-file requires --hold-for-consent");
      if (holdForConsent !== undefined) {
        if (options.interrupt || options.forceQuota)
          throw new Error(
            "--hold-for-consent cannot be combined with --interrupt or --force-quota",
          );
        const message = payload.message.trim();
        await outputResult({
          json: Boolean(options.json),
          label: "queueing message",
          action: async () => {
            const response = await postJson<unknown>(
              cliEntrypoint,
              `/sessions/${sessionId}/send-held`,
              { message, holdForConsent },
              configPath,
            );
            if (
              typeof response !== "object" ||
              response === null ||
              !("sessionId" in response) ||
              response.sessionId !== sessionId ||
              !("queued" in response) ||
              response.queued !== true ||
              !("holdForConsent" in response) ||
              response.holdForConsent !== holdForConsent
            )
              throw new Error(
                `Held send receipt did not match ${sessionId}; retry with the same key`,
              );
            const receipt = { sessionId, queued: true as const, holdForConsent };
            if (receiptFile !== undefined)
              writeFileAtomic(receiptFile, `${JSON.stringify({ ...receipt, message })}\n`);
            return receipt;
          },
          render: () => `Queued message for ${sessionId}.`,
        });
        return;
      }
      if (options.interrupt) {
        payload.queue = false;
        payload.interrupt = true;
      }
      if (options.forceQuota) payload.forceQuota = true;
      await outputResult({
        json: Boolean(options.json),
        label: "sending message",
        action: () =>
          postJson<SessionView>(cliEntrypoint, `/sessions/${sessionId}/send`, payload, configPath),
        success: (session) => {
          const pending = queuedMessageCount(session);
          const outcome = session.sendOutcome;
          const line =
            outcome?.kind === "queued"
              ? outcome.reason === "interrupt_guard"
                ? `Queued message for ${session.id} (${pending} pending); interrupt guard suppressed a repeat.`
                : outcome.reason === "no_interrupt"
                  ? `Queued message for ${session.id} at the head; the agent has no interrupt key.`
                  : `Queued message for ${session.id} (${pending} pending).`
              : outcome?.kind === "sent"
                ? outcome.confirmed !== true
                  ? `Sent message to ${session.id}${outcome.interrupted ? " after interrupting the turn" : " without interrupting"}; the agent has not confirmed it yet.`
                  : outcome.interrupted
                    ? `Interrupted turn and delivered message to ${session.id}.`
                    : `Delivered message to ${session.id} without interrupting.`
                : outcome?.kind === "unknown"
                  ? `Message confirmation unavailable for ${session.id}; check the session before sending again.`
                  : pending > 0
                    ? `Queued message for ${session.id} (${pending} pending).`
                    : session.submitUnconfirmedAt
                      ? `Sent message to ${session.id}; the agent has not confirmed it yet.`
                      : `Message confirmation unavailable for ${session.id}; check the session before sending again.`;
          const failed = session.submitFailedMessage;
          const historyCanResolve =
            !session.submitInputUnknown &&
            (session.submitUnconfirmedAt === undefined ||
              (session.queuedMessageTyped?.typedAt === session.submitUnconfirmedAt &&
                session.queuedMessageTyped.message !== failed?.message));
          return [
            line,
            submitHoldLine(session),
            failed &&
            outcome?.kind !== "unknown" &&
            (historyCanResolve || session.submitInputUnknown)
              ? `Agent did not confirm: "${failed.message}".${historyCanResolve ? " Retry or dismiss it in the web view." : ""}`
              : undefined,
          ]
            .filter((part) => part !== undefined)
            .join("\n");
        },
        render: renderSessionCard,
      });
    });

  program
    .command("subscribe")
    .description("Manage session state subscriptions.")
    .argument("[targetSessionId]", "Session id to watch")
    .option("--state <state>", "State to watch; repeatable", appendOptionValue)
    .option("--message <message>", "Message sent when subscription fires")
    .option("--session <sessionId>", "Subscriber session id; defaults to SPUR_SESSION")
    .option("--list", "List subscriptions for the subscriber")
    .option("--remove <subscriptionId>", "Remove a subscription")
    .option("--json", "Print raw JSON")
    .action(
      async (targetSessionId: string | undefined, options: SubscribeCommandOptions, command) => {
        const configPath = prepareInstanceConfig(command.parent as Command).configPath;
        const subscriberId = resolveSubscriberId(options);
        if (options.list === true) {
          if (targetSessionId || options.remove || options.state || options.message) {
            throw new Error(
              "--list cannot be combined with target, --remove, --state, or --message",
            );
          }
          await outputResult({
            json: Boolean(options.json),
            label: "loading subscriptions",
            action: () =>
              getJson<SessionStateSubscriptionListResponse>(
                cliEntrypoint,
                `/sessions/${encodeURIComponent(subscriberId)}/subscriptions`,
                configPath,
              ),
            render: renderStateSubscriptionList,
          });
          return;
        }
        if (options.remove) {
          if (targetSessionId || options.state || options.message) {
            throw new Error("--remove cannot be combined with target, --state, or --message");
          }
          await outputResult({
            json: Boolean(options.json),
            label: "removing subscription",
            action: () =>
              postJson<SessionStateSubscriptionListResponse>(
                cliEntrypoint,
                `/sessions/${encodeURIComponent(subscriberId)}/subscriptions/${encodeURIComponent(
                  options.remove ?? "",
                )}/remove`,
                {},
                configPath,
              ),
            success: () => "Removed subscription.",
            render: renderStateSubscriptionList,
          });
          return;
        }
        const target = targetSessionId?.trim();
        if (!target) {
          throw new Error("subscribe requires a targetSessionId, --list, or --remove");
        }
        const payload = buildSubscriptionRequest(
          target,
          options.state,
          options.message,
          "subscribe requires at least one --state",
        );
        await outputResult({
          json: Boolean(options.json),
          label: "subscribing",
          action: () =>
            postJson<SessionStateSubscriptionRecordResponse>(
              cliEntrypoint,
              `/sessions/${encodeURIComponent(subscriberId)}/subscriptions`,
              payload,
              configPath,
            ),
          success: (response) => `Subscribed ${subscriberId} with ${response.record.id}.`,
          render: (response) => renderStateSubscription(response.record),
        });
      },
    );

  program
    .command("pause")
    .description("Stop a session but keep its worktree.")
    .argument("<sessionId>", "Session id")
    .option("--json", "Print raw JSON")
    .action(async (sessionId: string, options, command) => {
      const configPath = prepareInstanceConfig(command.parent as Command).configPath;
      await outputResult({
        json: Boolean(options.json),
        label: "pausing session",
        action: () => postSessionAction(cliEntrypoint, sessionId, "pause", configPath),
        success: (session) => `Stopped ${session.id}.`,
        render: renderSessionCard,
      });
    });

  program
    .command("complete")
    .description("Close a session and clean up its runtime artifacts.")
    .argument("<sessionId>", "Session id")
    .option(
      "--pr-action <action>",
      "Handle open PR before cleanup (leave_open or close)",
      parsePrActionOption,
    )
    .option("--skip-pr-check", "Close without any GitHub PR check (no gh calls)")
    .option("--json", "Print raw JSON")
    .action(async (sessionId: string, options: CompleteCommandOptions, command) => {
      const configPath = prepareInstanceConfig(command.parent as Command).configPath;
      const body: { prAction?: OpenPrAction; skipPrCheck?: true } = {};
      if (options.prAction) {
        body.prAction = options.prAction;
      }
      if (options.skipPrCheck) {
        body.skipPrCheck = true;
      }
      await outputResult({
        json: Boolean(options.json),
        label: "closing session",
        action: () =>
          postSessionAction<CompleteSessionResult>(
            cliEntrypoint,
            sessionId,
            "complete",
            configPath,
            body,
          ),
        success: (session) => `Closed ${session.id}.`,
        render: (session) =>
          session.closeout
            ? `${renderSessionCard(session)}\ncloseout: ${session.closeout.unverified} files not archived: path verification needs Linux (see manifest skipped)`
            : renderSessionCard(session),
      });
    });

  const questionFlag = questionFlags();
  program
    .command("task-status")
    .description("Read or declare the current task outcome without closing its session.")
    .argument("[state]", "Task outcome: completed, needs_input, or clear")
    .requiredOption("--session <id>", "Session id")
    .option("--revision <integer>", "Revision retained at task start")
    .option(
      "--question <text>",
      "Required for needs_input: explain the blocker and ask for specific input; repeat to batch questions",
      questionFlag.question,
    )
    .option(
      "--option <label[=value]>",
      "Answer option of the preceding --question; repeatable. The value defaults to the label.",
      questionFlag.option,
    )
    .option(
      "--option-desc <text>",
      "Description of the preceding --option, up to 120 characters",
      questionFlag.optionDesc,
    )
    .option("--multi", "The preceding --question accepts several options", questionFlag.multi)
    .option(
      "--image <path>",
      "Image under $SPUR_SESSION_ARTIFACTS_DIR shown with the preceding --question; repeatable",
      questionFlag.image,
    )
    .option(
      "--request-interface-approval <manifest-file>",
      "With one --question as summary: ask for Approve/Reject of an interface manifest",
    )
    .option("--json", "Print raw JSON")
    .action(async (state: string | undefined, options, command) => {
      const configPath = prepareInstanceConfig(command.parent as Command).configPath;
      const path = `/sessions/${encodeURIComponent(options.session as string)}/task-status`;
      const questions = questionFlag.questions.map((question) => ({
        ...question,
        images: question.images.map(requestImageId),
      }));
      const manifestFile = options.requestInterfaceApproval as string | undefined;
      const interfaceManifest =
        manifestFile === undefined ? undefined : await readJson(manifestFile);
      const view =
        state === undefined
          ? await getJson<TaskStatusView>(cliEntrypoint, path, configPath)
          : await postJson<TaskStatusView>(
              cliEntrypoint,
              path,
              parseTaskStatusRequest({
                state,
                revision: options.revision === undefined ? undefined : Number(options.revision),
                agentLaunchId: process.env["SPUR_AGENT_LAUNCH_ID"],
                ...(questions.length > 0 ? { questions } : {}),
                ...(interfaceManifest !== undefined ? { interfaceManifest } : {}),
              }),
              configPath,
            );
      if (options.json) printJson(view);
      else
        writeStdout(
          `revision ${view.revision}${view.state ? ` ${view.state}` : ""}${view.request ? ` request ${view.request.id}` : ""}\n`,
        );
    });

  program
    .command("answer")
    .description("Answer the session's pending question, Claude menu or interface approval.")
    .argument("[text...]", "Free-text answer to a question")
    .option("--session <id>", "Session id; defaults to SPUR_SESSION")
    .option("--challenge <id>", "Require this exact pending interface approval challenge")
    .option(
      "--option <value>",
      "Option value of the current question (repeat on a multi-select question), menu option label, or approved/rejected for interface approval",
      (value: string, previous: string[] | undefined) => [...(previous ?? []), value],
    )
    .option("--json", "Print raw JSON")
    .action(
      async (
        words: string[],
        options: { session?: string; option?: string[]; challenge?: string; json?: boolean },
        command: Command,
      ) => {
        const configPath = prepareInstanceConfig(command.parent as Command).configPath;
        const sessionId = options.session?.trim() || process.env["SPUR_SESSION"]?.trim();
        if (!sessionId) throw new Error("answer requires --session or SPUR_SESSION");
        const text = words.join(" ").trim();
        if ((options.option === undefined) === !text)
          throw new Error("answer takes either text or --option <value>");
        const challenge = options.challenge;
        if (challenge !== undefined && !challenge.trim())
          throw new Error("--challenge requires a nonempty interface approval challenge");
        const path = `/sessions/${encodeURIComponent(sessionId)}`;
        let kind: SessionRequestView["kind"];
        let current = 0;
        let total = 1;
        let body: Record<string, string | number | string[]>;
        if (challenge !== undefined) {
          const [decision, ...extra] = options.option ?? [];
          if (extra.length > 0 || (decision !== "approved" && decision !== "rejected"))
            throw new Error("Interface approval takes --option approved or --option rejected");
          kind = "consent";
          body = { challenge, decision };
        } else {
          const { request } = await getJson<SessionView>(cliEntrypoint, path, configPath);
          if (!request) throw new Error(`No pending question for ${sessionId}`);
          const picked = options.option ?? [];
          const question = request.kind === "question" ? currentQuestion(request) : undefined;
          if (!question?.multiSelect && picked.length > 1)
            throw new Error("--option repeats only on a multi-select question");
          const [option] = picked;
          kind = request.kind;
          if (request.kind === "question") {
            current = request.current;
            total = request.questions.length;
            const target = { requestId: request.id, questionIndex: request.current };
            body =
              option === undefined
                ? { ...target, text }
                : question?.multiSelect
                  ? { ...target, values: picked }
                  : { ...target, value: option };
          } else if (option === undefined) {
            throw new Error(`${sessionId} waits on a ${request.kind}; answer with --option`);
          } else if (request.kind === "menu") {
            const match = request.options.find((entry) => entry.text === option);
            if (!match) throw new Error(`No menu option labeled ${option}`);
            body = { menuId: request.id, optionIndex: match.index };
          } else {
            if (option !== "approved" && option !== "rejected")
              throw new Error("Interface approval takes --option approved or --option rejected");
            body = { challenge: request.id, decision: option };
          }
        }
        const result = await postJson<{ ok: true }>(
          cliEntrypoint,
          `${path}/answer`,
          body,
          configPath,
        );
        if (options.json) printJson(result);
        else
          writeStdout(
            kind === "question" && total > 1
              ? `Answered question ${current + 1}/${total} for ${sessionId}\n`
              : `Answered ${kind} for ${sessionId}\n`,
          );
      },
    );

  const todoCommand = program
    .command("todo")
    .description("Read or mutate a session's Spur ToDo ledger.");
  const runTodo = async (args: {
    session: string;
    json?: boolean;
    request?: TodoMutationRequest;
    configPath?: string;
  }): Promise<void> => {
    const projection = args.request
      ? await postJson<TodoProjection>(
          cliEntrypoint,
          `/sessions/${encodeURIComponent(args.session)}/todo`,
          args.request,
          args.configPath,
        )
      : await getJson<TodoProjection>(
          cliEntrypoint,
          `/sessions/${encodeURIComponent(args.session)}/todo`,
          args.configPath,
        );
    if (args.json) printJson(projection);
    else writeStdout(renderTodoProjection(projection));
  };
  todoCommand
    .command("list")
    .requiredOption("--session <id>", "Session id")
    .option("--json", "Print raw JSON")
    .action(async (options, command) => {
      await runTodo({
        session: options.session as string,
        json: Boolean(options.json),
        configPath: prepareInstanceConfig(command.parent?.parent as Command).configPath,
      });
    });
  todoCommand
    .command("add")
    .requiredOption("--session <id>", "Session id")
    .requiredOption("--text <text>", "Item text")
    .requiredOption("--reason <reason>", "Reason for adding the item")
    .option("--json", "Print raw JSON")
    .action(async (options, command) => {
      await runTodo({
        session: options.session as string,
        json: Boolean(options.json),
        request: { action: "add", text: options.text as string, reason: options.reason as string },
        configPath: prepareInstanceConfig(command.parent?.parent as Command).configPath,
      });
    });
  for (const action of ["complete", "cancel"] as const) {
    todoCommand
      .command(action)
      .argument("<itemId>", "Item id")
      .requiredOption("--session <id>", "Session id")
      .requiredOption("--reason <reason>", "Resolution reason")
      .option("--json", "Print raw JSON")
      .action(async (itemId: string, options, command) => {
        await runTodo({
          session: options.session as string,
          json: Boolean(options.json),
          request: { action, itemId, reason: options.reason as string },
          configPath: prepareInstanceConfig(command.parent?.parent as Command).configPath,
        });
      });
  }
  todoCommand
    .command("hold")
    .argument("<itemId>", "Item id")
    .requiredOption("--session <id>", "Session id")
    .requiredOption("--reason <reason>", "Hold reason")
    .option("--human-action <action>", "Required human action")
    .option("--wait-pr <url>", "Wake this session once when the GitHub PR merges or closes")
    .option("--wait-session <id>", "Wake this session once when the session ends")
    .option("--json", "Print raw JSON")
    .action(async (itemId: string, options, command) => {
      const humanAction = options.humanAction as string | undefined;
      const waitPr = options.waitPr as string | undefined;
      const waitSession = options.waitSession as string | undefined;
      if (humanAction && (waitPr || waitSession))
        throw new Error("--wait-pr and --wait-session cannot combine with --human-action");
      const waitFor: TodoWaitTarget[] = [
        ...(waitPr ? [{ kind: "pr" as const, url: waitPr }] : []),
        ...(waitSession ? [{ kind: "session" as const, sessionId: waitSession }] : []),
      ];
      await runTodo({
        session: options.session as string,
        json: Boolean(options.json),
        request: {
          action: "hold",
          itemId,
          reason: options.reason as string,
          blocker: humanAction ? "human" : "external",
          ...(humanAction ? { requiredHumanAction: humanAction } : {}),
          ...(waitFor.length > 0 ? { waitFor } : {}),
        },
        configPath: prepareInstanceConfig(command.parent?.parent as Command).configPath,
      });
    });
  todoCommand
    .command("resume")
    .argument("<itemId>", "Item id")
    .requiredOption("--session <id>", "Session id")
    .option("--json", "Print raw JSON")
    .action(async (itemId: string, options, command) => {
      await runTodo({
        session: options.session as string,
        json: Boolean(options.json),
        request: { action: "resume", itemId },
        configPath: prepareInstanceConfig(command.parent?.parent as Command).configPath,
      });
    });

  const taskCommand = program
    .command("task")
    .description(
      "Create, read and update project tasks and their statuses. Not `spur task-status`, which declares a session outcome.",
    );
  const taskConfigPath = (command: Command): string => {
    let root = command;
    while (root.parent) root = root.parent;
    return prepareInstanceConfig(root).configPath;
  };
  const taskProject = (options: { project?: string }): string => {
    const project = options.project?.trim() || process.env["SPUR_PROJECT"]?.trim();
    if (!project)
      throw new Error("Pass --project <id> or run inside a Spur session ($SPUR_PROJECT)");
    return project;
  };
  const taskPath = (project: string, taskId: string, suffix = ""): string => {
    if (!TASK_ID_PATTERN.test(taskId)) throw new Error(`Invalid task id: ${taskId}`);
    return `/tasks/${encodeURIComponent(project)}/${taskId}${suffix}`;
  };
  const statusesPath = (project: string): string =>
    `/tasks/${encodeURIComponent(project)}/statuses`;
  const parseTaskRevision = (value: string | undefined): number | undefined => {
    if (value === undefined) return undefined;
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
      throw new Error("--revision must be a non-negative integer");
    }
    return Number(value);
  };
  const renderTaskLine = ({ task }: { task: TaskView }): string =>
    `${task.project}/${task.id} ${task.status} rev ${task.revision}`;
  const renderTaskPage = (page: { tasks: TaskView[]; nextCursor?: string }): string =>
    [
      ...page.tasks.map(
        (task) =>
          `${task.id}  ${task.status}  ${task.priority}${task.paused ? "  paused" : ""}  ${task.title}`,
      ),
      ...(page.nextCursor ? [`next: ${page.nextCursor}`] : []),
    ].join("\n") || "No tasks.";
  const renderTaskRetention = ({ task }: { task: TaskView }): string =>
    [
      renderTaskLine({ task }),
      task.archivedAt ? `Archived: ${task.archivedAt}` : "Unarchived",
      task.retentionDays
        ? `Automatic history expiry: ${task.retentionDays} days`
        : "Automatic history expiry off",
    ].join("\n");
  const renderStatusSet = (set: StatusSetView): string =>
    [
      set.custom ? "custom" : "default",
      ...set.statuses.map(
        (status) =>
          `${status.order} ${status.id} ${status.name}${status.color ? ` ${status.color}` : ""}${
            status.id === set.initialStatus ? " initial" : ""
          }${set.finalStatuses.includes(status.id) ? " final" : ""}`,
      ),
    ].join("\n");
  const runTask = async <T>(
    options: { json?: boolean },
    label: string,
    action: () => Promise<T>,
    render: (value: T) => string,
  ): Promise<void> => {
    await outputResult({ json: Boolean(options.json), label, action, render });
  };
  const linkOption = [
    "--link <kind=value>",
    "Link as ticket=<url>, pr=<url>, url=<url> or branch=<name>; repeatable",
    collectOptionValue,
  ] as const;
  const dependsOption = [
    "--depends-on <taskId>",
    "Task id this task depends on; repeatable",
    collectOptionValue,
  ] as const;
  const priorityOption = (description: string): Option =>
    new Option("--priority <priority>", description).choices(["low", "normal", "high", "urgent"]);
  const projectOption = "--project <id>";
  const projectDescription = "Project id; default $SPUR_PROJECT";
  const revisionDescription = "Expected revision; default the current revision";
  const taskDataPath = (options: { project?: string; task?: string }, suffix = ""): string => {
    const taskId = options.task?.trim() || process.env["SPUR_TASK"]?.trim();
    if (!taskId)
      throw new Error("Pass --task <id> or run inside a task-bound Spur session ($SPUR_TASK)");
    return taskPath(taskProject(options), taskId, suffix);
  };
  const taskDataOptions = (command: Command): Command =>
    command
      .option(projectOption, projectDescription)
      .option("--task <id>", "Task id; default $SPUR_TASK")
      .option("--json", "Print raw JSON");
  const journalAuthor = (): { sessionId?: string } => {
    const sessionId = process.env["SPUR_SESSION"]?.trim();
    return sessionId ? { sessionId } : {};
  };

  taskDataOptions(taskCommand.command("note"))
    .argument("<text...>", "Note for the task journal")
    .description("Append a note to the task journal.")
    .action(async (words: string[], options, command) => {
      const path = taskDataPath(options, "/journal");
      const configPath = taskConfigPath(command);
      await runTask(
        options,
        "adding task note",
        () =>
          postJson<{ entry: TaskJournalEntry }>(
            cliEntrypoint,
            path,
            {
              text: words.join(" "),
              ...journalAuthor(),
            },
            configPath,
          ),
        ({ entry }) => `${taskDataPath(options).slice("/tasks/".length)} journal #${entry.seq}`,
      );
    });

  taskDataOptions(taskCommand.command("journal"))
    .option("--after <seq>", "Exclusive lower sequence bound")
    .option("--limit <n>", "Page size 1..200; default 100")
    .description("Read the task journal, oldest first.")
    .action(async (options, command) => {
      const path = taskDataPath(options, "/journal");
      const configPath = taskConfigPath(command);
      const query = new URLSearchParams();
      if (options.after !== undefined) query.set("after", options.after as string);
      if (options.limit !== undefined) query.set("limit", options.limit as string);
      await runTask(
        options,
        "reading task journal",
        () =>
          getJson<{ entries: TaskJournalEntry[]; nextAfter?: number }>(
            cliEntrypoint,
            query.size ? `${path}?${query}` : path,
            configPath,
          ),
        ({ entries, nextAfter }) =>
          [
            ...entries.map(
              (entry) =>
                `${entry.seq} ${entry.at} ${entry.kind} ${entry.sessionId ?? "-"} ${JSON.stringify(entry.details)}`,
            ),
            ...(nextAfter === undefined ? [] : [`next: ${nextAfter}`]),
          ].join("\n"),
      );
    });

  const taskKnowledge = taskCommand
    .command("knowledge")
    .description("Read or replace a task's revisioned knowledge.");
  taskDataOptions(taskKnowledge.command("get"))
    .option("--revision <n>", "Read this revision; default latest")
    .action(async (options, command) => {
      const path = taskDataPath(options, "/knowledge");
      const revision = parseTaskRevision(options.revision as string | undefined);
      const result = await getJson<TaskKnowledge>(
        cliEntrypoint,
        revision === undefined ? path : `${path}?revision=${revision}`,
        taskConfigPath(command),
      );
      if (options.json) printJson(result);
      else {
        process.stdout.write(result.content);
        writeStderr(`rev ${result.revision}`);
      }
    });
  taskDataOptions(taskKnowledge.command("set"))
    .requiredOption("--file <path|->", "Knowledge content file or - for stdin")
    .option("--revision <n>", revisionDescription)
    .action(async (options, command) => {
      const path = taskDataPath(options, "/knowledge");
      const configPath = taskConfigPath(command);
      const revision = parseTaskRevision(options.revision as string | undefined);
      const file = options.file as string;
      const content = readFileSync(file === "-" ? 0 : file, "utf8");
      await runTask(
        options,
        "writing task knowledge",
        async () => {
          const expectedRevision =
            revision ?? (await getJson<TaskKnowledge>(cliEntrypoint, path, configPath)).revision;
          return putJson<TaskKnowledge>(
            cliEntrypoint,
            path,
            { expectedRevision, content, ...journalAuthor() },
            configPath,
          );
        },
        (result) => `${result.project}/${result.taskId} knowledge rev ${result.revision}`,
      );
    });

  taskDataOptions(taskCommand.command("done"))
    .option("--to <status>", "Final status id")
    .option("--revision <n>", revisionDescription)
    .description("Move a task to a final status.")
    .action(async (options, command) => {
      const path = taskDataPath(options);
      const project = taskProject(options);
      const configPath = taskConfigPath(command);
      const revision = parseTaskRevision(options.revision as string | undefined);
      await runTask(
        options,
        "finishing task",
        async () => {
          const { finalStatuses } = await getJson<StatusSetView>(
            cliEntrypoint,
            statusesPath(project),
            configPath,
          );
          const status = (options.to as string | undefined) ?? finalStatuses[0];
          if (options.to === undefined && finalStatuses.length !== 1) {
            throw new Error(`Several final statuses: ${finalStatuses.join(", ")}; pass --to`);
          }
          if (status === undefined || !finalStatuses.includes(status)) {
            throw new Error(`Status ${status} is not final; final: ${finalStatuses.join(", ")}`);
          }
          const expectedRevision =
            revision ??
            (await getJson<{ task: TaskView }>(cliEntrypoint, path, configPath)).task.revision;
          return postJson<{ task: TaskView }>(
            cliEntrypoint,
            `${path}/status`,
            { expectedRevision, status },
            configPath,
          );
        },
        renderTaskLine,
      );
    });

  taskCommand
    .command("create")
    .requiredOption("--title <text>", "Task title")
    .option(projectOption, projectDescription)
    .option("--description <text>", "Task description")
    .addOption(priorityOption("Task priority; default normal"))
    .option(...linkOption)
    .option("--assign <agent>", "Assigned agent id")
    .option(...dependsOption)
    .option("--paused", "Create the task paused")
    .option("--json", "Print raw JSON")
    .description("Create a task in the project's initial status.")
    .action(async (options, command) => {
      const configPath = taskConfigPath(command);
      const request = {
        project: taskProject(options),
        title: options.title as string,
        ...(options.description !== undefined
          ? { description: options.description as string }
          : {}),
        ...(options.priority ? { priority: options.priority as string } : {}),
        ...(options.link ? { links: (options.link as string[]).map(parseTaskLink) } : {}),
        ...(options.assign !== undefined ? { assignedAgent: options.assign as string } : {}),
        ...(options.dependsOn ? { dependsOn: options.dependsOn as string[] } : {}),
        ...(options.paused ? { paused: true } : {}),
      };
      await runTask(
        options,
        "creating task",
        () => postJson<{ task: TaskView }>(cliEntrypoint, "/tasks", request, configPath),
        renderTaskLine,
      );
    });
  taskCommand
    .command("list")
    .option(projectOption, projectDescription)
    .option("--limit <n>", "Page size 1..100; default 50")
    .option("--cursor <cursor>", "nextCursor of the previous page")
    .option("--json", "Print raw JSON")
    .description("List a project's tasks, newest first.")
    .action(async (options, command) => {
      const configPath = taskConfigPath(command);
      const query = new URLSearchParams({ project: taskProject(options) });
      if (options.limit !== undefined) query.set("limit", options.limit as string);
      if (options.cursor !== undefined) query.set("cursor", options.cursor as string);
      await runTask(
        options,
        "loading tasks",
        () =>
          getJson<{ tasks: TaskView[]; nextCursor?: string }>(
            cliEntrypoint,
            `/tasks?${query.toString()}`,
            configPath,
          ),
        renderTaskPage,
      );
    });
  taskCommand
    .command("show")
    .argument("<taskId>", "Task id")
    .option(projectOption, projectDescription)
    .option("--json", "Print raw JSON")
    .description("Show one task.")
    .action(async (taskId: string, options, command) => {
      const configPath = taskConfigPath(command);
      const project = taskProject(options);
      await runTask(
        options,
        "loading task",
        () => getJson<{ task: TaskView }>(cliEntrypoint, taskPath(project, taskId), configPath),
        renderTaskRetention,
      );
    });
  const taskRetentionCommand = (
    name: string,
    description: string,
    fields: (options: { days?: string; keep?: boolean }) => {
      archived?: boolean;
      retentionDays?: number | null;
    },
  ): Command =>
    taskCommand
      .command(name)
      .argument("<taskId>", "Task id")
      .option(projectOption, projectDescription)
      .option("--revision <n>", revisionDescription)
      .option("--json", "Print raw JSON")
      .description(description)
      .action(async (taskId: string, options, command) => {
        const configPath = taskConfigPath(command);
        const path = taskPath(taskProject(options), taskId);
        const revision = parseTaskRevision(options.revision as string | undefined);
        const change = fields(options);
        await runTask(
          options,
          "updating task retention",
          async () =>
            patchJson<{ task: TaskView }>(
              cliEntrypoint,
              `${path}/retention`,
              {
                expectedRevision:
                  revision ??
                  (await getJson<{ task: TaskView }>(cliEntrypoint, path, configPath)).task
                    .revision,
                ...change,
              },
              configPath,
            ),
          renderTaskRetention,
        );
      });
  taskRetentionCommand("archive", "Archive a final task.", () => ({ archived: true }));
  taskRetentionCommand("unarchive", "Clear a task's archive.", () => ({ archived: false }));
  taskRetentionCommand(
    "retention",
    "Set or clear automatic history expiry based on archive and file age.",
    (options) => {
      if (options.keep && options.days === undefined) return { retentionDays: null };
      const days = Number(options.days);
      if (
        options.keep ||
        !/^\d+$/.test(options.days ?? "") ||
        !Number.isSafeInteger(days) ||
        days < 1
      ) {
        throw new Error("Pass --days with a positive integer or --keep");
      }
      return { retentionDays: days };
    },
  )
    .option("--days <n>", "Retention days")
    .option("--keep", "Disable automatic task expiry");
  taskCommand
    .command("cleanup")
    .argument("<taskId>", "Task id")
    .option(projectOption, projectDescription)
    .option("--apply <preview-token>", "Delete the selected history from this preview")
    .option("--json", "Print raw JSON")
    .description("Preview cleanup of an archived task's automatic agent history.")
    .action(async (taskId: string, options, command) => {
      const configPath = taskConfigPath(command);
      const path = taskPath(taskProject(options), taskId, "/cleanup");
      await runTask(
        options,
        "cleaning task history",
        () =>
          postJson<TaskCleanupPreview | TaskCleanupReport>(
            cliEntrypoint,
            path,
            options.apply === undefined ? {} : { apply: options.apply },
            configPath,
          ),
        (result) =>
          [
            ...("token" in result
              ? [
                  `${result.candidates.length} selected, ${result.candidateBytes} bytes`,
                  ...result.candidates.map(
                    (file) => `${file.deskId}/${file.artifactId} ${file.bytes} bytes`,
                  ),
                  `Apply: --apply ${result.token}`,
                ]
              : [
                  `${result.removed.length} removed, ${result.removedBytes} bytes`,
                  ...result.errors.map((issue) => `Error ${issue.deskId}: ${issue.reason}`),
                ]),
            ...result.skipped.map((issue) => `Skipped ${issue.deskId}: ${issue.reason}`),
            ...(result.more
              ? ["More eligible history remains. Preview again after applying."]
              : []),
          ].join("\n"),
      );
    });
  taskCommand
    .command("status")
    .argument("<taskId>", "Task id")
    .argument("<statusId>", "Status id in the project's status set")
    .option(projectOption, projectDescription)
    .option("--revision <n>", revisionDescription)
    .option("--json", "Print raw JSON")
    .description("Move a task to any status of the project's status set.")
    .action(async (taskId: string, statusId: string, options, command) => {
      const configPath = taskConfigPath(command);
      const project = taskProject(options);
      const expectedRevision = parseTaskRevision(options.revision as string | undefined);
      await runTask(
        options,
        "changing task status",
        async () =>
          postJson<{ task: TaskView }>(
            cliEntrypoint,
            taskPath(project, taskId, "/status"),
            {
              expectedRevision:
                expectedRevision ??
                (
                  await getJson<{ task: TaskView }>(
                    cliEntrypoint,
                    taskPath(project, taskId),
                    configPath,
                  )
                ).task.revision,
              status: statusId,
            },
            configPath,
          ),
        renderTaskLine,
      );
    });
  taskCommand
    .command("update")
    .argument("<taskId>", "Task id")
    .option(projectOption, projectDescription)
    .option("--revision <n>", revisionDescription)
    .option("--title <text>", "New title")
    .option("--description <text>", "New description")
    .addOption(priorityOption("New priority"))
    .option(...linkOption)
    .option("--clear-links", "Remove all links")
    .option("--assign <agent>", "Assigned agent id")
    .option("--unassign", "Clear the assigned agent")
    .option(...dependsOption)
    .option("--clear-depends-on", "Remove all dependencies")
    .option("--pause", "Set the pause flag")
    .option("--resume", "Clear the pause flag")
    .option("--json", "Print raw JSON")
    .description("Edit task fields under a revision check.")
    .action(async (taskId: string, options, command) => {
      const configPath = taskConfigPath(command);
      const project = taskProject(options);
      const exclusive: [string, string][] = [
        ["link", "clearLinks"],
        ["assign", "unassign"],
        ["dependsOn", "clearDependsOn"],
        ["pause", "resume"],
      ];
      const flag = (name: string): string =>
        `--${name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
      for (const [first, second] of exclusive) {
        if (options[first] !== undefined && options[second] !== undefined) {
          throw new Error(`${flag(first)} and ${flag(second)} cannot be used together`);
        }
      }
      const fields = {
        ...(options.title !== undefined ? { title: options.title as string } : {}),
        ...(options.description !== undefined
          ? { description: options.description as string }
          : {}),
        ...(options.priority ? { priority: options.priority as string } : {}),
        ...(options.link ? { links: (options.link as string[]).map(parseTaskLink) } : {}),
        ...(options.clearLinks ? { links: [] } : {}),
        ...(options.assign !== undefined ? { assignedAgent: options.assign as string } : {}),
        ...(options.unassign ? { assignedAgent: null } : {}),
        ...(options.dependsOn ? { dependsOn: options.dependsOn as string[] } : {}),
        ...(options.clearDependsOn ? { dependsOn: [] } : {}),
        ...(options.pause ? { paused: true } : {}),
        ...(options.resume ? { paused: false } : {}),
      };
      if (Object.keys(fields).length === 0) {
        throw new Error("Pass at least one field flag, for example --title");
      }
      const expectedRevision = parseTaskRevision(options.revision as string | undefined);
      await runTask(
        options,
        "updating task",
        async () =>
          patchJson<{ task: TaskView }>(
            cliEntrypoint,
            taskPath(project, taskId),
            {
              expectedRevision:
                expectedRevision ??
                (
                  await getJson<{ task: TaskView }>(
                    cliEntrypoint,
                    taskPath(project, taskId),
                    configPath,
                  )
                ).task.revision,
              ...fields,
            },
            configPath,
          ),
        renderTaskLine,
      );
    });

  const taskStatusesCommand = taskCommand
    .command("statuses")
    .description("Read or replace a project's task status set.");
  taskStatusesCommand
    .command("list")
    .option(projectOption, projectDescription)
    .option("--json", "Print raw JSON")
    .description("Show the effective status set: custom if stored, else the default.")
    .action(async (options, command) => {
      const configPath = taskConfigPath(command);
      const project = taskProject(options);
      await runTask(
        options,
        "loading statuses",
        () => getJson<StatusSetView>(cliEntrypoint, statusesPath(project), configPath),
        renderStatusSet,
      );
    });
  taskStatusesCommand
    .command("set")
    .requiredOption(
      "--status <id=name[,#rrggbb]>",
      "Status; repeatable, order is flag position",
      collectOptionValue,
    )
    .requiredOption("--initial <id>", "Status id for new tasks")
    .requiredOption("--final <id>", "Final status id; repeatable", collectOptionValue)
    .option(projectOption, projectDescription)
    .option("--revision <n>", "Expected revision; default the current revision (0 when default)")
    .option("--json", "Print raw JSON")
    .description("Replace the status set; rejected while a task uses a removed status.")
    .action(async (options, command) => {
      const configPath = taskConfigPath(command);
      const project = taskProject(options);
      const statuses = (options.status as string[]).map(parseStatusFlag);
      const expectedRevision = parseTaskRevision(options.revision as string | undefined);
      await runTask(
        options,
        "replacing statuses",
        async () =>
          postJson<StatusSetView>(
            cliEntrypoint,
            statusesPath(project),
            {
              expectedRevision:
                expectedRevision ??
                (await getJson<StatusSetView>(cliEntrypoint, statusesPath(project), configPath))
                  .revision,
              statuses,
              initialStatus: options.initial as string,
              finalStatuses: options.final as string[],
            },
            configPath,
          ),
        renderStatusSet,
      );
    });

  const agentsPath = (project: string, agentId?: string): string =>
    `/tasks/${encodeURIComponent(project)}/agents${
      agentId === undefined ? "" : `/${encodeURIComponent(agentId)}`
    }`;
  const renderAgent = (agent: AgentDefinitionView): string =>
    [
      `${agent.project}/${agent.id} rev ${agent.revision} ${agent.name}`,
      `runtime ${agent.runtime}${agent.model ? ` model ${agent.model}` : ""}${
        agent.mode ? ` mode ${agent.mode}` : ""
      }`,
      `copies ${agent.maxCopies}${agent.readOnly ? " read-only" : ""}`,
      ...agent.onDone.map((rule) => `on done ${rule.from} -> ${rule.to}`),
      "",
      agent.prompt,
    ].join("\n");
  const taskAgentsCommand = taskCommand
    .command("agents")
    .description("Manage a project's agent definitions for task runs.");
  taskAgentsCommand
    .command("list")
    .option(projectOption, projectDescription)
    .option("--json", "Print raw JSON")
    .description("List agent definitions by id.")
    .action(async (options, command) => {
      const configPath = taskConfigPath(command);
      const project = taskProject(options);
      await runTask(
        options,
        "loading agents",
        () =>
          getJson<{ project: string; agents: AgentDefinitionView[] }>(
            cliEntrypoint,
            agentsPath(project),
            configPath,
          ),
        ({ agents }) =>
          agents
            .map(
              (agent) =>
                `${agent.id}  ${agent.runtime}  copies ${agent.maxCopies}${agent.readOnly ? "  read-only" : ""}  ${agent.name}`,
            )
            .join("\n") || "No agents.",
      );
    });
  taskAgentsCommand
    .command("show")
    .argument("<agentId>", "Agent definition id")
    .option(projectOption, projectDescription)
    .option("--json", "Print raw JSON")
    .description("Show one agent definition.")
    .action(async (agentId: string, options, command) => {
      const configPath = taskConfigPath(command);
      const project = taskProject(options);
      await runTask(
        options,
        "loading agent",
        () =>
          getJson<{ agent: AgentDefinitionView }>(
            cliEntrypoint,
            agentsPath(project, agentId),
            configPath,
          ),
        ({ agent }) => renderAgent(agent),
      );
    });
  const currentAgentRevision = async (
    project: string,
    agentId: string,
    configPath: string,
  ): Promise<number> =>
    (
      await getJson<{ agents: AgentDefinitionView[] }>(
        cliEntrypoint,
        agentsPath(project),
        configPath,
      )
    ).agents.find((agent) => agent.id === agentId)?.revision ?? 0;
  taskAgentsCommand
    .command("set")
    .argument("<agentId>", "Agent definition id, ^[a-zA-Z0-9_-]{1,64}$")
    .addOption(
      new Option("--runtime <runtime>", "Session agent runtime")
        .choices(AGENT_NAMES)
        .makeOptionMandatory(),
    )
    .option("--prompt <text>", "Session prompt; placeholders in docs/commands.md")
    .option("--prompt-file <path|->", "Prompt file or - for stdin")
    .option("--name <text>", "Display name; default the agent id")
    .option("--model <id>", "Model id")
    .option("--mode <name>", "Session mode")
    .option("--read-only", "Spawn sessions with write restriction")
    .option("--max-copies <n>", "Live copies across the project, 1..50; default 1")
    .option("--on-done <from=to>", "ON DONE rule; repeatable", collectOptionValue)
    .option(projectOption, projectDescription)
    .option("--revision <n>", "Expected revision; default the current revision (0 when absent)")
    .option("--json", "Print raw JSON")
    .description("Create or replace an agent definition; replaces every field.")
    .action(async (agentId: string, options, command) => {
      const configPath = taskConfigPath(command);
      const project = taskProject(options);
      const promptFile = options.promptFile as string | undefined;
      if ((options.prompt === undefined) === (promptFile === undefined)) {
        throw new Error("Pass exactly one of --prompt or --prompt-file");
      }
      const prompt =
        promptFile === undefined
          ? (options.prompt as string)
          : readFileSync(promptFile === "-" ? 0 : promptFile, "utf8");
      const maxCopies = options.maxCopies as string | undefined;
      if (maxCopies !== undefined && !/^\d+$/.test(maxCopies)) {
        throw new Error("--max-copies must be a positive integer");
      }
      const revision = parseTaskRevision(options.revision as string | undefined);
      const definition = {
        name: (options.name as string | undefined) ?? agentId,
        runtime: options.runtime as string,
        ...(options.model !== undefined ? { model: options.model as string } : {}),
        ...(options.mode !== undefined ? { mode: options.mode as string } : {}),
        prompt,
        readOnly: options.readOnly === true,
        ...(maxCopies !== undefined ? { maxCopies: Number(maxCopies) } : {}),
        onDone: ((options.onDone as string[] | undefined) ?? []).map(parseOnDoneFlag),
      };
      await runTask(
        options,
        "saving agent",
        async () =>
          putJson<{ agent: AgentDefinitionView }>(
            cliEntrypoint,
            agentsPath(project, agentId),
            {
              expectedRevision:
                revision ?? (await currentAgentRevision(project, agentId, configPath)),
              ...definition,
            },
            configPath,
          ),
        ({ agent }) => `${agent.project}/${agent.id} rev ${agent.revision}`,
      );
    });
  taskAgentsCommand
    .command("delete")
    .argument("<agentId>", "Agent definition id")
    .option(projectOption, projectDescription)
    .option("--revision <n>", revisionDescription)
    .option("--json", "Print raw JSON")
    .description("Delete an agent definition; started runs keep their snapshot.")
    .action(async (agentId: string, options, command) => {
      const configPath = taskConfigPath(command);
      const project = taskProject(options);
      const revision = parseTaskRevision(options.revision as string | undefined);
      await runTask(
        options,
        "deleting agent",
        async () => {
          const expectedRevision =
            revision ??
            (
              await getJson<{ agent: AgentDefinitionView }>(
                cliEntrypoint,
                agentsPath(project, agentId),
                configPath,
              )
            ).agent.revision;
          return deleteJson<{ project: string; id: string; deleted: true }>(
            cliEntrypoint,
            `${agentsPath(project, agentId)}?expectedRevision=${expectedRevision}`,
            configPath,
          );
        },
        (result) => `${result.project}/${result.id} deleted`,
      );
    });
  taskCommand
    .command("run")
    .argument("<taskId>", "Task id")
    .requiredOption("--agent <id>", "Agent definition id")
    .option("--idempotency-key <key>", "Replay key: a repeat returns the same run and session")
    .option(projectOption, projectDescription)
    .option("--json", "Print raw JSON")
    .description("Start a background session for the task from an agent definition.")
    .action(async (taskId: string, options, command) => {
      const configPath = taskConfigPath(command);
      const project = taskProject(options);
      const key = options.idempotencyKey as string | undefined;
      await runTask(
        options,
        "starting task run",
        () =>
          postJson<TaskRunResult>(
            cliEntrypoint,
            taskPath(project, taskId, "/runs"),
            {
              agent: options.agent as string,
              ...(key !== undefined ? { idempotencyKey: key } : {}),
            },
            configPath,
          ),
        ({ run, session }) => `${run.project}/${run.taskId} run ${run.runId} session ${session.id}`,
      );
    });

  const taskQueue = taskCommand.command("queue").description("Manage a project's task dispatch.");
  const queueOptions = (command: Command): Command =>
    command.option(projectOption, projectDescription).option("--json", "Print raw JSON");
  const queuePageOptions = (command: Command): Command =>
    queueOptions(command)
      .option("--limit <n>", "Page size")
      .option("--cursor <cursor>", "nextCursor of the previous page");
  const pageQuery = (options: { limit?: string; cursor?: string }): string => {
    const query = new URLSearchParams();
    if (options.limit !== undefined) query.set("limit", options.limit);
    if (options.cursor !== undefined) query.set("cursor", options.cursor);
    return query.size ? `?${query}` : "";
  };
  const queuePath = (options: { project?: string }, suffix = ""): string =>
    `/tasks/${encodeURIComponent(taskProject(options))}/queue${suffix}`;
  const renderQueueRow = (row: QueueRow): string =>
    [
      `#${row.position} task ${row.taskId} ${row.status}`,
      row.assignee ? `assignee ${row.assignee.kind}:${row.assignee.id}` : "unassigned",
      row.reason ? `${row.state} (${row.reason})` : row.state,
      row.ruleId ? `rule ${row.ruleId}` : undefined,
      row.agentId ? `agent ${row.agentId}` : undefined,
      row.nextAt === undefined ? undefined : `at ${new Date(row.nextAt).toISOString()}`,
    ]
      .filter((part) => part !== undefined)
      .join("  ");
  const renderQueueNext = (row: QueueRow | null): string =>
    row ? `Next eligible: ${renderQueueRow(row)}` : "No eligible task.";
  queuePageOptions(taskQueue.command("list"))
    .description("Show queue position, dispatch state and blockers.")
    .action(async (options, command) => {
      const configPath = taskConfigPath(command);
      const path = queuePath(options) + pageQuery(options);
      await runTask(
        options,
        "loading task queue",
        () => getJson<TaskQueueView>(cliEntrypoint, path, configPath),
        ({ rows, selectedNext, nextCursor }) =>
          [
            renderQueueNext(selectedNext),
            ...rows.map(renderQueueRow),
            ...(nextCursor ? [`next: ${nextCursor}`] : []),
          ].join("\n"),
      );
    });

  type PolicyView = Awaited<ReturnType<TaskDispatcher["policy"]>>;
  queueOptions(taskQueue.command("policy"))
    .description("Show the current dispatch policy.")
    .action(async (options, command) => {
      const configPath = taskConfigPath(command);
      const path = queuePath(options, "/policy");
      await runTask(
        options,
        "loading task queue policy",
        () => getJson<PolicyView>(cliEntrypoint, path, configPath),
        ({ policy, activation }) =>
          policy
            ? [
                activation ? `Active epoch ${activation.epoch}` : "Shadow",
                JSON.stringify(policy, null, 2),
              ].join("\n")
            : "No queue policy.",
      );
    });

  queueOptions(taskQueue.command("set"))
    .requiredOption("--file <path|->", "JSON policy file or - for stdin")
    .option("--revision <n>", "Expected policy revision; default current, or 0 without a policy")
    .description("Replace dispatch policy and start shadow observation.")
    .action(async (options, command) => {
      const configPath = taskConfigPath(command);
      const path = queuePath(options, "/policy");
      const file = options.file as string;
      const policy = parseCliJson(readFileSync(file === "-" ? 0 : file, "utf8"), "Queue policy");
      if (!policy || typeof policy !== "object" || Array.isArray(policy)) {
        throw new Error("Queue policy must be a JSON object");
      }
      const revision = parseTaskRevision(options.revision as string | undefined);
      await runTask(
        options,
        "saving task queue policy",
        async () => {
          const expectedRevision =
            revision ??
            (await getJson<PolicyView>(cliEntrypoint, path, configPath)).policy?.revision ??
            0;
          return putJson<Awaited<ReturnType<TaskDispatcher["setPolicy"]>>>(
            cliEntrypoint,
            path,
            { ...policy, expectedRevision },
            configPath,
          );
        },
        (result) => `Queue policy rev ${result.policy.revision} in shadow`,
      );
    });

  const queueRevisionOptions = (command: Command): Command =>
    queueOptions(command).requiredOption(
      "--revision <n>",
      "Expected policy revision",
      parseTaskRevision,
    );
  queueRevisionOptions(taskQueue.command("preview"))
    .description("Preview the exact policy revision before activation.")
    .action(async (options, command) => {
      const configPath = taskConfigPath(command);
      const path = queuePath(options, "/preview");
      await runTask(
        options,
        "previewing task queue",
        () =>
          postJson<Awaited<ReturnType<TaskDispatcher["preview"]>>>(
            cliEntrypoint,
            path,
            { expectedRevision: options.revision as number },
            configPath,
          ),
        ({ revision, previewId, selectedNext }) =>
          `Queue policy rev ${revision} preview ${previewId}\n${renderQueueNext(selectedNext)}`,
      );
    });
  queueRevisionOptions(taskQueue.command("activate"))
    .requiredOption("--preview <id>", "Preview id for this policy revision")
    .option(
      "--attest-trusted-control-plane",
      "Attest that the legacy daemon control plane is confined to trusted callers",
    )
    .description("Activate future dispatch for a previewed policy.")
    .action(async (options, command) => {
      const configPath = taskConfigPath(command);
      const path = queuePath(options, "/activate");
      await runTask(
        options,
        "activating task queue",
        () =>
          postJson<Awaited<ReturnType<TaskDispatcher["activate"]>>>(
            cliEntrypoint,
            path,
            {
              expectedRevision: options.revision as number,
              previewId: options.preview as string,
              trustedControlPlaneAttested: Boolean(options.attestTrustedControlPlane),
            },
            configPath,
          ),
        ({ revision, epoch }) => `Queue policy rev ${revision} active epoch ${epoch}`,
      );
    });
  queueRevisionOptions(taskQueue.command("disable"))
    .description("Stop new dispatch under the current policy.")
    .action(async (options, command) => {
      const configPath = taskConfigPath(command);
      const path = queuePath(options, "/disable");
      await runTask(
        options,
        "disabling task queue",
        () =>
          postJson<Awaited<ReturnType<TaskDispatcher["disable"]>>>(
            cliEntrypoint,
            path,
            { expectedRevision: options.revision as number },
            configPath,
          ),
        ({ revision }) => `Queue policy rev ${revision} disabled`,
      );
    });

  interface QueueTaskOptions {
    project?: string;
    task?: string;
    revision?: string;
    json?: boolean;
  }
  const queueTaskOptions = (command: Command): Command =>
    taskDataOptions(command)
      .argument("[taskId]", "Task id; default --task or $SPUR_TASK")
      .option("--revision <n>", revisionDescription);
  const putQueueTask = async <T>(
    taskId: string | undefined,
    options: QueueTaskOptions,
    command: Command,
    route: string,
    fields: { promoted: boolean } | { enrolled: boolean } | { assignee: TaskView["assignee"] },
  ): Promise<T> => {
    if (taskId !== undefined && options.task !== undefined) {
      throw new Error("Pass the task id as an argument or with --task");
    }
    const path = taskDataPath(taskId === undefined ? options : { ...options, task: taskId });
    const configPath = taskConfigPath(command);
    const expectedRevision =
      parseTaskRevision(options.revision) ??
      (await getJson<{ task: TaskView }>(cliEntrypoint, path, configPath)).task.revision;
    return putJson<T>(
      cliEntrypoint,
      `${path}/${route}`,
      { ...fields, expectedRevision },
      configPath,
    );
  };
  for (const [verb, promoted] of [
    ["raise", true],
    ["clear", false],
  ] as const) {
    queueTaskOptions(taskQueue.command(verb))
      .description(
        promoted ? "Promote a task to the front of the queue." : "Clear a task's queue promotion.",
      )
      .action(async (taskId: string | undefined, options, command) => {
        await runTask(
          options,
          "changing task queue order",
          () =>
            putQueueTask<Awaited<ReturnType<TaskDispatcher["promote"]>>>(
              taskId,
              options,
              command,
              "queue-order",
              { promoted },
            ),
          (result) =>
            `${result.taskId} ${result.promoted ? "promoted" : "promotion cleared"} rev ${result.revision}`,
        );
      });
  }
  for (const [verb, enrolled] of [
    ["enroll", true],
    ["unenroll", false],
  ] as const) {
    queueTaskOptions(taskQueue.command(verb))
      .description(
        enrolled ? "Verify a task for future dispatch." : "Remove a task from automatic dispatch.",
      )
      .action(async (taskId: string | undefined, options, command) => {
        await runTask(
          options,
          "changing task queue enrollment",
          () =>
            putQueueTask<Awaited<ReturnType<TaskDispatcher["enroll"]>>>(
              taskId,
              options,
              command,
              "queue-enrollment",
              { enrolled },
            ),
          (result) =>
            `${result.taskId} ${result.enrolled ? "enrolled" : "unenrolled"} rev ${result.revision}`,
        );
      });
  }
  queueTaskOptions(taskCommand.command("assign"))
    .option("--agent <id>", "Agent definition id")
    .option("--member <id>", "Verified project member id")
    .option("--clear", "Clear the assignee")
    .description("Set or clear a task's single assignee.")
    .action(async (taskId: string | undefined, options, command) => {
      const { agent, member, clear } = options as {
        agent?: string;
        member?: string;
        clear?: boolean;
      };
      if (
        [agent !== undefined, member !== undefined, Boolean(clear)].filter(Boolean).length !== 1
      ) {
        throw new Error("Pass exactly one of --agent, --member or --clear");
      }
      const assignee =
        agent !== undefined
          ? { kind: "agent" as const, id: agent }
          : member !== undefined
            ? { kind: "member" as const, id: member }
            : null;
      await runTask(
        options,
        "assigning task",
        () => putQueueTask<{ task: TaskView }>(taskId, options, command, "assignee", { assignee }),
        ({ task }) =>
          `${renderTaskLine({ task })} ${task.assignee ? `${task.assignee.kind}:${task.assignee.id}` : "unassigned"}`,
      );
    });
  queuePageOptions(taskCommand.command("mine"))
    .description("List tasks assigned to the authenticated project member.")
    .action(async (options, command) => {
      const configPath = taskConfigPath(command);
      const path = `/tasks/${encodeURIComponent(taskProject(options))}/assigned-to-me${pageQuery(options)}`;
      await runTask(
        options,
        "loading assigned tasks",
        () => getJson<{ tasks: TaskView[]; nextCursor?: string }>(cliEntrypoint, path, configPath),
        renderTaskPage,
      );
    });

  const snapshotCommand = program
    .command("snapshot")
    .description("Write, list, show or find work snapshots by link.");
  const snapshotsPath = (sessionId: string): string =>
    `/sessions/${encodeURIComponent(sessionId)}/snapshots`;
  snapshotCommand
    .command("write")
    .argument("<sessionId>", "Session id")
    .requiredOption("--file <path>", "Markdown file; - reads stdin")
    .option("--final", "Mark as the final snapshot")
    .option("--json", "Print raw JSON")
    .action(async (sessionId: string, options, command) => {
      const configPath = prepareInstanceConfig(command.parent?.parent as Command).configPath;
      const filePath = (options.file as string).trim();
      const request: WriteSnapshotRequest = {
        content: readFileSync(filePath === "-" ? 0 : filePath, "utf-8"),
        ...(options.final ? { final: true } : {}),
      };
      await outputResult({
        json: Boolean(options.json),
        label: "writing snapshot",
        action: () =>
          postJson<WorkSnapshotMeta>(cliEntrypoint, snapshotsPath(sessionId), request, configPath),
        render: (meta) =>
          `Wrote snapshot ${meta.version} for ${meta.sessionId}${meta.final ? " (final)" : ""}.`,
      });
    });
  const snapshotFreshnessLine = (snapshot: WorkSnapshotRead): string => {
    const { freshness } = snapshot;
    return `v${snapshot.version} ${snapshot.at} age ${freshness.ageSeconds}s stale ${freshness.stale ? "yes" : "no"} commits ${freshness.commitsSince ?? "?"} activity ${freshness.activitySince ?? "none"}`;
  };
  const snapshotDoneLines = (done: WorkSnapshotRead["done"]): string[] =>
    done === undefined
      ? []
      : done === null
        ? ["done: unreadable ledger"]
        : done.map((item) => `done: ${item.text}`);
  snapshotCommand
    .command("list")
    .argument("<sessionId>", "Session id")
    .option("--limit <n>", "Maximum versions (1..100); default all")
    .option("--before <version>", "Only versions below this one")
    .option("--json", "Print raw JSON")
    .action(async (sessionId: string, options, command) => {
      const configPath = prepareInstanceConfig(command.parent?.parent as Command).configPath;
      const query = new URLSearchParams({ order: "desc" });
      if (options.limit !== undefined) query.set("limit", options.limit);
      if (options.before !== undefined) query.set("before", options.before);
      await outputResult({
        json: Boolean(options.json),
        label: "loading snapshots",
        action: () =>
          getJson<WorkSnapshotMeta[]>(
            cliEntrypoint,
            `${snapshotsPath(sessionId)}?${query.toString()}`,
            configPath,
          ),
        render: (snapshots) =>
          snapshots
            .map(
              (meta) =>
                `${meta.version}\t${meta.at}\t${meta.trigger}\t${meta.branch ?? "-"}\t${meta.headSha?.slice(0, 8) ?? "-"}`,
            )
            .join("\n"),
      });
    });
  snapshotCommand
    .command("show")
    .argument("<sessionId>", "Session id")
    .argument("[version]", "Snapshot version; defaults to the latest")
    .option("--include-done", "List the completed ToDo items")
    .option("--json", "Print the full snapshot with freshness as JSON")
    .action(async (sessionId: string, versionArg: string | undefined, options, command) => {
      const configPath = prepareInstanceConfig(command.parent?.parent as Command).configPath;
      const version = versionArg?.trim() ?? "latest";
      if (version !== "latest" && !/^[1-9][0-9]*$/.test(version)) {
        throw new Error("version must be a positive integer");
      }
      await outputResult({
        json: Boolean(options.json),
        label: "loading snapshot",
        action: () =>
          getJson<WorkSnapshotRead>(
            cliEntrypoint,
            `${snapshotsPath(sessionId)}/${version}${options.includeDone ? "?includeDone=1" : ""}`,
            configPath,
          ),
        // Freshness goes to stderr so stdout stays the stored content.
        render: (snapshot) => {
          writeStderr(
            [snapshotFreshnessLine(snapshot), ...snapshotDoneLines(snapshot.done)].join("\n"),
          );
          return snapshot.content;
        },
      });
    });
  snapshotCommand
    .command("latest")
    .description("Latest snapshot of every session whose links match.")
    .option("--link <label[=url]>", "Session link; repeat to require all", collectOptionValue, [])
    .option("--include-done", "List the completed ToDo items")
    .option("--json", "Print the entries as JSON")
    .action(async (options, command) => {
      const configPath = prepareInstanceConfig(command.parent?.parent as Command).configPath;
      if (options.link.length === 0) throw new Error("snapshot latest requires --link");
      const query = new URLSearchParams();
      for (const link of options.link) query.append("link", link);
      if (options.includeDone) query.set("includeDone", "1");
      await outputResult({
        json: Boolean(options.json),
        label: "loading snapshots",
        action: () =>
          getJson<LatestSnapshotEntry[]>(
            cliEntrypoint,
            `/snapshots/latest?${query.toString()}`,
            configPath,
          ),
        render: (entries) =>
          entries
            .map((entry) =>
              [
                `## ${entry.sessionId} (${entry.status}, ${entry.state ?? "-"})`,
                snapshotFreshnessLine(entry.snapshot),
                ...snapshotDoneLines(entry.snapshot.done),
                "",
                entry.snapshot.content,
              ].join("\n"),
            )
            .join("\n"),
      });
    });

  const closeoutCommand = program
    .command("closeout")
    .description("Read the archive complete keeps: show, get a file, or find by link.");
  const closeoutPath = (sessionId: string): string =>
    `/sessions/${encodeURIComponent(sessionId)}/closeout`;
  const closeoutVersionQuery = (versionArg: string | undefined): string =>
    versionArg === undefined ? "" : `?version=${encodeURIComponent(versionArg.trim())}`;
  const closeoutLines = (manifest: CloseoutManifestView): string[] => [
    `version ${manifest.version} of ${manifest.versions.join(",")} completed ${manifest.completedAt} snapshot ${manifest.snapshotVersion ?? "-"} head ${manifest.headSha ?? "-"}`,
    ...(manifest.error ? [`error ${manifest.error}`] : []),
    ...(manifest.expiredAt ? [`expired ${manifest.expiredAt}`] : []),
    ...manifest.files.map((file) => `${file.root}/${file.path}\t${file.bytes}`),
    ...manifest.skipped.map(
      (file) => `skipped ${file.root}/${file.path}\t${file.bytes}\t${file.reason}`,
    ),
  ];
  closeoutCommand
    .command("show")
    .argument("<sessionId>", "Session id")
    .argument("[version]", "Archive version; defaults to the latest")
    .option("--json", "Print the manifest as JSON")
    .action(async (sessionId: string, versionArg: string | undefined, options, command) => {
      const configPath = prepareInstanceConfig(command.parent?.parent as Command).configPath;
      const query = closeoutVersionQuery(versionArg);
      await outputResult({
        json: Boolean(options.json),
        label: "loading closeout",
        action: () =>
          getJson<CloseoutManifestView>(
            cliEntrypoint,
            `${closeoutPath(sessionId)}${query}`,
            configPath,
          ),
        render: (manifest) => closeoutLines(manifest).join("\n"),
      });
    });
  closeoutCommand
    .command("get")
    .argument("<sessionId>", "Session id")
    .argument("<file>", "<root>/<path> as printed by closeout show")
    .argument("[version]", "Archive version; defaults to the latest")
    .option("--out <file>", "Write to a file instead of stdout")
    .action(
      async (sessionId: string, file: string, versionArg: string | undefined, options, command) => {
        const configPath = prepareInstanceConfig(command.parent?.parent as Command).configPath;
        const query = closeoutVersionQuery(versionArg);
        const encoded = file
          .split("/")
          .map((segment) => encodeURIComponent(segment))
          .join("/");
        const bytes = await withSpinner("downloading closeout file", () =>
          getBytes(
            cliEntrypoint,
            `${closeoutPath(sessionId)}/files/${encoded}${query}`,
            configPath,
          ),
        );
        if (options.out) {
          writeFileSync(options.out as string, bytes);
          writeStdout(`Wrote ${bytes.length} bytes to ${options.out as string}`);
        } else {
          process.stdout.write(bytes);
        }
      },
    );
  closeoutCommand
    .command("list")
    .description("Latest closeout archive of every session whose links match.")
    .option("--link <label[=url]>", "Session link; repeat to require all", collectOptionValue, [])
    .option("--json", "Print the entries as JSON")
    .action(async (options, command) => {
      const configPath = prepareInstanceConfig(command.parent?.parent as Command).configPath;
      if (options.link.length === 0) throw new Error("closeout list requires --link");
      const query = new URLSearchParams();
      for (const link of options.link) query.append("link", link);
      await outputResult({
        json: Boolean(options.json),
        label: "loading closeouts",
        action: () =>
          getJson<CloseoutEntry[]>(cliEntrypoint, `/closeouts?${query.toString()}`, configPath),
        render: (entries) =>
          entries
            .map((entry) =>
              [`## ${entry.sessionId} (${entry.status})`, ...closeoutLines(entry.manifest)].join(
                "\n",
              ),
            )
            .join("\n"),
      });
    });

  const autoPingCommand = program
    .command("auto-ping")
    .description("Mute automatic trigger pings for a session.");
  autoPingCommand
    .command("mute")
    .argument("<handle>", "Handle printed in the ping")
    .option("--for <duration>", "Mute for a while, max 24h; needs --reason")
    .option("--forever", "Mute the whole trigger route for this session; needs --reason")
    .option("--reason <why>", "Why the mute is needed")
    .option("--session <id>", "Session id")
    .option("--json", "Print raw JSON")
    .action(async (handle: string, options, command) => {
      const configPath = prepareInstanceConfig(command.parent?.parent as Command).configPath;
      const sessionId = resolveAutoPingSessionId(options.session as string | undefined);
      const request = resolveAutoPingMute({
        handle,
        ...(typeof options.for === "string" ? { for: options.for } : {}),
        forever: Boolean(options.forever),
        ...(typeof options.reason === "string" ? { reason: options.reason } : {}),
      });
      await outputResult({
        json: Boolean(options.json),
        label: "muting auto-ping",
        action: () =>
          postJson<AutoPingMuteResponse>(
            cliEntrypoint,
            `/sessions/${encodeURIComponent(sessionId)}/auto-ping-suppressions/mute`,
            request,
            configPath,
          ),
        render: (response) => renderAutoPingMute(response, request),
      });
    });
  autoPingCommand
    .command("list")
    .option("--session <id>", "Session id")
    .option("--all", "Include mute history")
    .option("--json", "Print raw JSON")
    .action(async (options, command) => {
      const configPath = prepareInstanceConfig(command.parent?.parent as Command).configPath;
      const sessionId = resolveAutoPingSessionId(options.session as string | undefined);
      await outputResult({
        json: Boolean(options.json),
        label: "loading auto-ping mutes",
        action: () =>
          getJson<AutoPingSuppressionListResponse>(
            cliEntrypoint,
            `/sessions/${encodeURIComponent(sessionId)}/auto-ping-suppressions${options.all ? "?all=1" : ""}`,
            configPath,
          ),
        render: renderAutoPingList,
      });
    });
  autoPingCommand
    .command("resume")
    .argument("<handleOrId>", "Handle printed in the ping, or mute id from list")
    .option("--session <id>", "Session id")
    .option("--json", "Print raw JSON")
    .action(async (handleOrId: string, options, command) => {
      const configPath = prepareInstanceConfig(command.parent?.parent as Command).configPath;
      const sessionId = resolveAutoPingSessionId(options.session as string | undefined);
      const target = handleOrId.trim();
      const request: AutoPingResumeRequest = target.startsWith("ap1_")
        ? { handle: target }
        : { suppressionId: target };
      await outputResult({
        json: Boolean(options.json),
        label: "resuming auto-ping mute",
        action: () =>
          postJson<AutoPingResumeResponse>(
            cliEntrypoint,
            `/sessions/${encodeURIComponent(sessionId)}/auto-ping-suppressions/resume`,
            request,
            configPath,
          ),
        render: (response) => renderAutoPingResume(response, target),
      });
    });

  program
    .command("kill")
    .description("Stop a session and discard its artifacts without marking it complete.")
    .argument("<sessionId>", "Session id")
    .option("--force", "Skip dirty-worktree and unpushed-commit confirmation")
    .option(
      "--pr-action <action>",
      "Handle open PR before cleanup (leave_open or close)",
      parsePrActionOption,
    )
    .option("--skip-pr-check", "Kill without any GitHub PR check (no gh calls)")
    .option("--json", "Print raw JSON")
    .action(async (sessionId: string, options: KillCommandOptions, command) => {
      const configPath = prepareInstanceConfig(command.parent as Command).configPath;
      const body: { force?: true; prAction?: OpenPrAction; skipPrCheck?: true } = {};
      if (options.force) {
        body.force = true;
      }
      if (options.prAction) {
        body.prAction = options.prAction;
      }
      if (options.skipPrCheck) {
        body.skipPrCheck = true;
      }
      await outputResult({
        json: Boolean(options.json),
        label: "killing session",
        action: () => postSessionAction(cliEntrypoint, sessionId, "kill", configPath, body),
        success: (session) => `Killed ${session.id}.`,
        render: renderSessionCard,
      });
    });

  program
    .command("respawn")
    .description("Spawn a new session with the same config as a terminal session.")
    .argument("<sessionId>", "Session id")
    .addOption(reasoningEffortOption())
    .option("--force", "Replace respawn source even with dirty worktree or unpushed commits")
    .option("--force-quota", FORCE_QUOTA_HELP)
    .option("--json", "Print raw JSON")
    .action(async (sessionId: string, options, command) => {
      const configPath = prepareInstanceConfig(command.parent as Command).configPath;
      await outputResult({
        json: Boolean(options.json),
        label: "respawning session",
        action: () =>
          postJson<SessionView>(
            cliEntrypoint,
            `/sessions/${sessionId}/respawn`,
            {
              ...respawnRequestBody({ forceKillSource: options.force === true }),
              ...(options.reasoningEffort !== undefined
                ? { reasoningEffort: options.reasoningEffort as ProviderReasoningEffort }
                : {}),
              ...(options.forceQuota ? { forceQuota: true } : {}),
            },
            configPath,
          ),
        success: (session) => `Respawned as ${session.id}.`,
        render: renderSessionCard,
      });
      terminateRespawnParentProcess();
    });

  program
    .command("restore")
    .description("Resume the existing conversation of a stopped or errored session.")
    .argument("<sessionId>", "Session id")
    .option(
      "--force",
      "Restore even if a live agent process for this session id already exists outside its pane",
    )
    .option("--force-quota", FORCE_QUOTA_HELP)
    .option("--json", "Print raw JSON")
    .action(async (sessionId: string, options: SessionActionOptions, command) => {
      const configPath = prepareInstanceConfig(command.parent as Command).configPath;
      const body = sessionActionBody(options);
      await outputResult({
        json: Boolean(options.json),
        label: "restoring session",
        action: () => postSessionAction(cliEntrypoint, sessionId, "restore", configPath, body),
        success: (session) => `Restored ${session.id}.`,
        render: renderSessionCard,
      });
    });

  program
    .command("reopen")
    .description("Restart a closed session in place, keeping its id and history.")
    .argument("<sessionId>", "Session id")
    .option(
      "--force",
      "Reopen even if a live agent process for this session id already exists outside its pane",
    )
    .option("--force-quota", FORCE_QUOTA_HELP)
    .option("--json", "Print raw JSON")
    .action(async (sessionId: string, options: SessionActionOptions, command) => {
      const configPath = prepareInstanceConfig(command.parent as Command).configPath;
      const body = sessionActionBody(options);
      await outputResult({
        json: Boolean(options.json),
        label: "reopening session",
        action: () => postSessionAction(cliEntrypoint, sessionId, "reopen", configPath, body),
        success: (session) => `Reopened ${session.id}.`,
        render: renderSessionCard,
      });
    });

  program
    .command("handoff")
    .description("Hand off a session to another agent in the same workspace.")
    .argument("<sessionId>", "Session id")
    .requiredOption("--agent <name>", "Target agent: claude, codex, cursor, or opencode")
    .option("--model <id>", "Model id for the target agent")
    .addOption(reasoningEffortOption())
    .option("--notes <text>", "Optional handoff notes for the next agent")
    .option(
      "--idempotency-key <key>",
      "Retry-safe key: a repeat with the same key and request returns the existing successor",
    )
    .option("--json", "Print raw JSON")
    .action(async (sessionId: string, options, command) => {
      const configPath = prepareInstanceConfig(command.parent as Command).configPath;
      const payload: HandoffSessionRequest = {
        agent: options.agent,
        ...(options.reasoningEffort !== undefined
          ? { reasoningEffort: options.reasoningEffort as ProviderReasoningEffort }
          : {}),
        ...(typeof options.model === "string" && options.model.trim()
          ? { model: options.model.trim() }
          : {}),
        ...(typeof options.notes === "string" && options.notes.trim()
          ? { notes: options.notes.trim() }
          : {}),
        ...(typeof options.idempotencyKey === "string"
          ? { idempotencyKey: options.idempotencyKey }
          : {}),
      };
      await outputResult({
        json: Boolean(options.json),
        label: "handing off session",
        action: () =>
          // An older daemon omits the count.
          postJson<
            SessionView & Partial<Pick<HandoffSessionResponse, "movedTodoItems" | "replayed">>
          >(cliEntrypoint, `/sessions/${sessionId}/handoff`, payload, configPath),
        success: (session) =>
          session.replayed
            ? `existing session ${session.id} (same idempotency key)`
            : `Handed off to ${session.id} (${session.agent})${
                typeof session.movedTodoItems === "number"
                  ? `; moved ${session.movedTodoItems} ToDo items`
                  : ""
              }.`,
        render: renderSessionCard,
      });
    });

  program
    .command("session-memory")
    .description("Manage memory scoped to one session.")
    .usage("<sessionId> <list|get|set|resolve> [key] [body]")
    .argument("<sessionId>", "Session id")
    .argument("<action>", "list, get, set, or resolve")
    .argument("[values...]", "Key and optional body")
    .option("--json", "Print raw JSON")
    .action(async (sessionId: string, action: string, values: string[], options, command) => {
      const configPath = prepareInstanceConfig(command.parent as Command).configPath;
      if (action === "list") {
        if (values.length !== 0) {
          throw new Error("session-memory list does not accept extra arguments");
        }
        await outputResult({
          json: Boolean(options.json),
          label: `loading memory for ${sessionId}`,
          action: () =>
            getJson<SessionMemoryListResponse>(
              cliEntrypoint,
              `/sessions/${encodeURIComponent(sessionId)}/session-memory`,
              configPath,
            ),
          render: (response) => renderSessionMemoryList(sessionId, response),
        });
        return;
      }

      const key = values[0];
      if (!key) {
        throw new Error(`session-memory ${action} requires a key`);
      }

      if (action === "get") {
        if (values.length !== 1) {
          throw new Error("session-memory get accepts exactly one key");
        }
        await outputResult({
          json: Boolean(options.json),
          label: `loading memory ${key}`,
          action: () =>
            getJson<SessionMemoryRecordResponse>(
              cliEntrypoint,
              `/sessions/${encodeURIComponent(sessionId)}/session-memory/${encodeURIComponent(key)}`,
              configPath,
            ),
          render: renderSessionMemoryRecordResponse,
        });
        return;
      }

      if (action === "set") {
        const body = values[1];
        if (values.length !== 2 || body === undefined) {
          throw new Error("session-memory set requires exactly a key and body");
        }
        const payload: SetSessionMemoryRequest = { body };
        await outputResult({
          json: Boolean(options.json),
          label: `saving memory ${key}`,
          action: () =>
            postJson<SessionMemoryRecordResponse>(
              cliEntrypoint,
              `/sessions/${encodeURIComponent(sessionId)}/session-memory/${encodeURIComponent(key)}`,
              payload,
              configPath,
            ),
          success: (response) => `Saved ${response.record.key}.`,
          render: renderSessionMemoryRecordResponse,
        });
        return;
      }

      if (action === "resolve") {
        if (values.length !== 1) {
          throw new Error("session-memory resolve accepts exactly one key");
        }
        await outputResult({
          json: Boolean(options.json),
          label: `resolving memory ${key}`,
          action: () =>
            postJson<SessionMemoryRecordResponse>(
              cliEntrypoint,
              `/sessions/${encodeURIComponent(sessionId)}/session-memory/${encodeURIComponent(key)}/resolve`,
              {},
              configPath,
            ),
          success: (response) => `Resolved ${response.record.key}.`,
          render: renderSessionMemoryRecordResponse,
        });
        return;
      }

      throw new Error("session-memory action must be list, get, set, or resolve");
    });

  program
    .command("queue")
    .description("Manage a session's message queue.")
    .usage("<sessionId> <list|remove|flush> [index]")
    .argument("<sessionId>", "Session id")
    .argument("<action>", "list, remove, or flush")
    .argument("[index]", "1-based queue index (remove/flush only)")
    .option("--json", "Print raw JSON")
    .action(
      async (sessionId: string, action: string, index: string | undefined, options, command) => {
        const configPath = prepareInstanceConfig(command.parent as Command).configPath;
        if (action === "list") {
          if (index !== undefined) {
            throw new Error("queue list does not accept an index");
          }
          await outputResult({
            json: Boolean(options.json),
            label: `loading queue for ${sessionId}`,
            action: () =>
              getJson<SessionView>(
                cliEntrypoint,
                `/sessions/${encodeURIComponent(sessionId)}`,
                configPath,
              ),
            render: (session) => renderQueuedMessages(sessionId, session),
          });
          return;
        }

        if (action !== "remove" && action !== "flush") {
          throw new Error("queue action must be list, remove, or flush");
        }

        const parsedIndex = index === undefined ? NaN : Number(index);
        if (!Number.isInteger(parsedIndex)) {
          throw new Error(`queue ${action} requires a 1-based index`);
        }

        // Resolved text is captured here so the success line can echo what
        // was acted on: the GET -> POST window is one round trip wide, so
        // this may act on a slightly different queue than an earlier `list`
        // printed, and the caller must see which text actually moved.
        let resolvedMessage = "";
        await outputResult({
          json: Boolean(options.json),
          label: `${action === "remove" ? "removing" : "flushing"} queued message #${parsedIndex}`,
          action: async () => {
            const session = await getJson<SessionView>(
              cliEntrypoint,
              `/sessions/${encodeURIComponent(sessionId)}`,
              configPath,
            );
            resolvedMessage = resolveQueuedMessageByIndex(sessionId, session, parsedIndex);
            return postJson<SessionView>(
              cliEntrypoint,
              `/sessions/${encodeURIComponent(sessionId)}/queue/${action}`,
              { message: resolvedMessage },
              configPath,
            );
          },
          success: () =>
            action === "remove"
              ? `Removed queued message: ${resolvedMessage}`
              : `Flushed queued message: ${resolvedMessage}`,
          render: renderSessionCard,
        });
      },
    );

  program
    .command("memory")
    .description("Manage shared markdown memory across task, project, and global scopes.")
    .usage("<set|get|list|rm> [key] [body] --scope <task|project|global>")
    .argument("<action>", "set, get, list, or rm")
    .argument("[key]", "Memory key")
    .argument("[body]", "Body for set (or use --file)")
    .requiredOption("--scope <scope>", "task, project, or global")
    .option("--session <id>", "Session id; defaults to SPUR_SESSION")
    .option("--file <path>", "Read the set body from a file instead of the body argument")
    .option("--json", "Print raw JSON")
    .action(
      async (
        action: string,
        key: string | undefined,
        body: string | undefined,
        options,
        command,
      ) => {
        const configPath = prepareInstanceConfig(command.parent as Command).configPath;
        const scope = parseSharedMemoryScope(options.scope);
        const sessionId = options.session?.trim() || runningSessionId();
        if (!sessionId) {
          throw new Error("memory requires --session or SPUR_SESSION");
        }

        if (action === "list") {
          if (key !== undefined || body !== undefined) {
            throw new Error("memory list does not accept extra arguments");
          }
          await outputResult({
            json: Boolean(options.json),
            label: `loading ${scope} memory`,
            action: () =>
              getJson<SharedMemoryListResponse>(
                cliEntrypoint,
                `/sessions/${encodeURIComponent(sessionId)}/shared-memory/${encodeURIComponent(scope)}`,
                configPath,
              ),
            render: (response) => renderSharedMemoryList(scope, response),
          });
          return;
        }

        if (!key) {
          throw new Error(`memory ${action} requires a key`);
        }

        if (action === "get") {
          if (body !== undefined) {
            throw new Error("memory get accepts exactly one key");
          }
          await outputResult({
            json: Boolean(options.json),
            label: `loading memory ${key}`,
            action: () =>
              getJson<SharedMemoryEntryResponse>(
                cliEntrypoint,
                `/sessions/${encodeURIComponent(sessionId)}/shared-memory/${encodeURIComponent(scope)}/${encodeURIComponent(key)}`,
                configPath,
              ),
            render: renderSharedMemoryEntryResponse,
          });
          return;
        }

        if (action === "set") {
          const filePath = options.file?.trim();
          if (body !== undefined && filePath) {
            throw new Error("memory set accepts a body argument or --file, not both");
          }
          if (body === undefined && !filePath) {
            throw new Error("memory set requires a body argument or --file");
          }
          const resolvedBody = filePath ? readFileSync(filePath, "utf-8") : (body as string);
          const payload: SetSharedMemoryRequest = { body: resolvedBody };
          await outputResult({
            json: Boolean(options.json),
            label: `saving memory ${key}`,
            action: () =>
              postJson<SharedMemoryEntryResponse>(
                cliEntrypoint,
                `/sessions/${encodeURIComponent(sessionId)}/shared-memory/${encodeURIComponent(scope)}/${encodeURIComponent(key)}`,
                payload,
                configPath,
              ),
            success: (response) => `Saved ${response.entry.key}.`,
            render: renderSharedMemoryEntryResponse,
          });
          return;
        }

        if (action === "rm") {
          if (body !== undefined) {
            throw new Error("memory rm accepts exactly one key");
          }
          await outputResult({
            json: Boolean(options.json),
            label: `removing memory ${key}`,
            action: () =>
              deleteJson<SharedMemoryRemoveResponse>(
                cliEntrypoint,
                `/sessions/${encodeURIComponent(sessionId)}/shared-memory/${encodeURIComponent(scope)}/${encodeURIComponent(key)}`,
                configPath,
              ),
            render: renderSharedMemoryRemoveResponse,
          });
          return;
        }

        throw new Error("memory action must be set, get, list, or rm");
      },
    );

  program
    .command("db")
    .description("Read and write a page or session document store.")
    .usage(
      "<store> <get|list|query|add|set|update|rm> <collection> [doc-id] [json] [options] | <store> <done|fail> <action-id>",
    )
    .argument("<store>", "page:<id> or session:<sid>")
    .argument("<op>", "get, list, query, add, set, update, rm, done, or fail")
    .argument("[args...]", "Collection, document id and JSON, per op; action id for done|fail")
    .option("--rev <number>", "Expected revision for set, update, or rm")
    .option("--limit <number>", "Page size for list")
    .option("--start-after <docId>", "Document id cursor for list")
    .option("--result <json>", "Action result for done")
    .option("--error <text>", "Action error for fail")
    .option("--json", "Print raw JSON")
    .action(async (store: string, op: string, args: string[], options, command) => {
      const configPath = prepareInstanceConfig(command.parent as Command).configPath;
      const json = Boolean(options.json);
      const expected =
        options.rev === undefined ? {} : { expectedRev: parseDbInteger(options.rev, "--rev") };
      const take = (count: number, usage: string): string[] => {
        if (args.length !== count) {
          throw new Error(`Usage: spur db <store> ${op} ${usage}`);
        }
        return args;
      };
      const base = `/stores/${encodeURIComponent(store)}`;
      const docPath = (collection: string, docId: string) =>
        `${base}/docs/${encodeURIComponent(collection)}/${encodeURIComponent(docId)}`;
      const collectionPath = (collection: string) =>
        `${base}/docs/${encodeURIComponent(collection)}`;
      const renderDoc = (doc: StoreDoc) => JSON.stringify(doc, null, 2);
      const renderDocs = (response: { docs: StoreDoc[] }) =>
        response.docs.length === 0
          ? "No documents."
          : response.docs
              .map((doc) => JSON.stringify({ id: doc.id, rev: doc.rev, data: doc.data }))
              .join("\n");

      if (op === "get") {
        const [collection, docId] = take(2, "<collection> <doc-id>") as [string, string];
        await outputResult({
          json,
          label: `loading ${collection}/${docId}`,
          action: () => getJson<StoreDoc>(cliEntrypoint, docPath(collection, docId), configPath),
          render: renderDoc,
        });
        return;
      }
      if (op === "list") {
        const [collection] = take(1, "<collection>") as [string];
        const search = new URLSearchParams();
        if (options.limit !== undefined)
          search.set("limit", String(parseDbInteger(options.limit, "--limit")));
        if (options.startAfter !== undefined) search.set("startAfter", String(options.startAfter));
        const query = search.size > 0 ? `?${search}` : "";
        await outputResult({
          json,
          label: `listing ${collection}`,
          action: () =>
            getJson<{ docs: StoreDoc[] }>(
              cliEntrypoint,
              `${collectionPath(collection)}${query}`,
              configPath,
            ),
          render: renderDocs,
        });
        return;
      }
      if (op === "query") {
        const [collection, queryJson] = take(2, "<collection> '<query-json>'") as [string, string];
        const query = parseCliJson(queryJson, "query");
        await outputResult({
          json,
          label: `querying ${collection}`,
          action: () =>
            postJson<{ docs: StoreDoc[] }>(
              cliEntrypoint,
              `${base}/query/${encodeURIComponent(collection)}`,
              query,
              configPath,
            ),
          render: renderDocs,
        });
        return;
      }
      if (op === "add") {
        const [collection, dataJson] = take(2, "<collection> '<json>'") as [string, string];
        const data = parseCliJson(dataJson, "document");
        await outputResult({
          json,
          label: `adding to ${collection}`,
          action: () =>
            postJson<StoreDoc>(cliEntrypoint, collectionPath(collection), { data }, configPath),
          success: (doc) => `Added ${collection}/${doc.id}.`,
          render: renderDoc,
        });
        return;
      }
      if (op === "set" || op === "update") {
        const [collection, docId, dataJson] = take(3, "<collection> <doc-id> '<json>'") as [
          string,
          string,
          string,
        ];
        const payload = { data: parseCliJson(dataJson, "document"), ...expected };
        await outputResult({
          json,
          label: `${op === "set" ? "writing" : "updating"} ${collection}/${docId}`,
          action: () =>
            op === "set"
              ? postJson<StoreDoc>(cliEntrypoint, docPath(collection, docId), payload, configPath)
              : patchJson<StoreDoc>(cliEntrypoint, docPath(collection, docId), payload, configPath),
          success: (doc) => `Saved ${collection}/${doc.id} at rev ${doc.rev}.`,
          render: renderDoc,
        });
        return;
      }
      if (op === "rm") {
        const [collection, docId] = take(2, "<collection> <doc-id>") as [string, string];
        const query =
          expected.expectedRev === undefined ? "" : `?expectedRev=${expected.expectedRev}`;
        await outputResult({
          json,
          label: `removing ${collection}/${docId}`,
          action: () =>
            deleteJson<{ deleted: true }>(
              cliEntrypoint,
              `${docPath(collection, docId)}${query}`,
              configPath,
            ),
          render: () => `Removed ${collection}/${docId}.`,
        });
        return;
      }
      if (op === "done" || op === "fail") {
        const [actionId] = take(
          1,
          op === "done" ? "<action-id> [--result '<json>']" : "<action-id> --error '<text>'",
        ) as [string];
        let payload: { status: "done"; result?: unknown } | { status: "failed"; error: string };
        if (op === "done") {
          if (options.error !== undefined) throw new Error("db done takes --result, not --error");
          payload = {
            status: "done",
            ...(options.result !== undefined
              ? { result: parseCliJson(String(options.result), "--result") }
              : {}),
          };
        } else {
          if (options.result !== undefined) throw new Error("db fail takes --error, not --result");
          if (typeof options.error !== "string" || options.error.trim() === "") {
            throw new Error("db fail requires --error '<text>'");
          }
          payload = { status: "failed", error: options.error };
        }
        await outputResult({
          json,
          label: `closing action ${actionId}`,
          action: () =>
            postJson<StoreDoc>(
              cliEntrypoint,
              `${base}/actions/${encodeURIComponent(actionId)}/complete`,
              payload,
              configPath,
            ),
          render: (doc) => `Action ${doc.id} ${String(doc.data["status"])}.`,
        });
        return;
      }
      throw new Error("db op must be get, list, query, add, set, update, rm, done, or fail");
    });

  program
    .command("page")
    .description("Create, list, bind sources, locate, or remove Spur pages.")
    .usage("<create|list|source|path|rm> [id] [source-path] [options]")
    .argument("<action>", "create, list, source, path, or rm")
    .argument("[id]", "Page id")
    .argument(
      "[source-path]",
      "Site folder or HTML file; HTML publishes its parent folder including siblings",
    )
    .option(
      "--source <path>",
      "Create from a site folder or HTML file (publishes its parent folder including siblings)",
    )
    .option("--detach", "Detach source; retain published files and native SQL")
    .option("--title <title>", "Page title for create; defaults to the id")
    .option("--runtime <agent>", "Page agent runtime for create: claude, codex, cursor, opencode")
    .option("--model <model>", "Page agent model for create")
    .option("--template <name>", "Starter files for create", "blank")
    .option("--json", "Print raw JSON")
    .action(
      async (
        action: string,
        id: string | undefined,
        sourcePath: string | undefined,
        options,
        command,
      ) => {
        const configPath = prepareInstanceConfig(command.parent as Command).configPath;
        const json = Boolean(options.json);
        if (sourcePath !== undefined && action !== "source")
          throw new Error("source-path requires page source");
        if (options.source !== undefined && action !== "create")
          throw new Error("--source requires page create");
        if (options.detach && action !== "source") throw new Error("--detach requires page source");
        const renderPage = (page: PageSummary) =>
          `${page.id}  ${page.title}  ${page.url}  ${page.path}${
            page.source
              ? `  ${page.source.path}  ${page.sync?.state ?? "pending"}${page.sync?.error ? `: ${page.sync.error}` : ""}`
              : ""
          }`;
        if (action === "list") {
          if (id !== undefined) throw new Error("page list takes no id");
          await outputResult({
            json,
            label: "loading pages",
            action: () => getJson<{ pages: PageSummary[] }>(cliEntrypoint, "/pages", configPath),
            render: (response) =>
              response.pages.length === 0 ? "No pages." : response.pages.map(renderPage).join("\n"),
          });
          return;
        }
        if (!id) throw new Error(`page ${action} requires an id`);
        if (action === "create") {
          const body = {
            id,
            template: options.template,
            ...(options.title !== undefined ? { title: options.title } : {}),
            ...(options.runtime !== undefined ? { runtime: options.runtime } : {}),
            ...(options.model !== undefined ? { model: options.model } : {}),
            ...(options.source !== undefined ? { source: { path: resolve(options.source) } } : {}),
          };
          await outputResult({
            json,
            label: `creating page ${id}`,
            action: () => postJson<PageSummary>(cliEntrypoint, "/pages", body, configPath),
            success: (page) =>
              `Created page ${page.id}. Open ${page.url} on the Spur web UI.${page.sync ? ` Source: ${page.sync.state}.` : ""}`,
            render: (page) => (page.source ? renderPage(page) : page.path),
          });
          return;
        }
        if (action === "source") {
          if (Boolean(sourcePath) === Boolean(options.detach)) {
            throw new Error("page source requires a path or --detach, but not both");
          }
          const path = sourcePath ? resolve(sourcePath) : null;
          await outputResult({
            json,
            label: `updating page ${id} source`,
            action: () =>
              patchJson<PageSummary>(
                cliEntrypoint,
                `/pages/${encodeURIComponent(id)}/source`,
                { path },
                configPath,
              ),
            render: renderPage,
          });
          return;
        }
        if (action === "path") {
          await outputResult({
            json,
            label: `locating page ${id}`,
            action: async () => {
              const { pages } = await getJson<{ pages: PageSummary[] }>(
                cliEntrypoint,
                "/pages",
                configPath,
              );
              const page = pages.find((entry) => entry.id === id);
              if (!page) throw new Error(`Page not found: ${id}`);
              return page;
            },
            render: (page) => page.path,
          });
          return;
        }
        if (action === "rm") {
          await outputResult({
            json,
            label: `removing page ${id}`,
            action: () =>
              deleteJson<{ deleted: true; id: string }>(
                cliEntrypoint,
                `/pages/${encodeURIComponent(id)}`,
                configPath,
              ),
            render: () => `Removed page ${id}.`,
          });
          return;
        }
        throw new Error("page action must be create, list, source, path, or rm");
      },
    );

  program
    .command("actions")
    .description("Show logged user actions (mutating requests) for a session or globally.")
    .option("--session <id>", "Session id; defaults to SPUR_SESSION")
    .option("--global", "Show the global user-action log across all sessions")
    .option("--limit <number>", "Maximum number of entries", "200")
    .option("--json", "Print raw JSON")
    .action(async (options, command) => {
      const configPath = prepareInstanceConfig(command.parent as Command).configPath;
      const limit = Number.parseInt(String(options.limit), 10);
      if (!Number.isInteger(limit) || limit <= 0) {
        throw new Error("--limit must be a positive integer");
      }
      const global = Boolean(options.global);
      const sessionId = global ? undefined : options.session?.trim() || runningSessionId();
      if (!global && !sessionId) {
        throw new Error("actions requires --session, SPUR_SESSION, or --global");
      }
      await outputResult({
        json: Boolean(options.json),
        label: global ? "loading user actions" : `loading user actions for ${sessionId}`,
        action: () =>
          loadUserActions(
            cliEntrypoint,
            { ...(sessionId ? { sessionId } : {}), global, limit },
            configPath,
          ),
        render: renderUserActionLines,
      });
    });

  const service = program
    .command("service")
    .description("Run and inspect session-bound sidecar services.");

  service
    .command("run")
    .description("Run a service command bound to the current Spur session.")
    .argument(
      "<serviceId>",
      "Logical service id declared as a project source with type: service and service: <id>",
    )
    .argument("<command...>", "Shell command to run")
    .option("--port <number>", "Port held by this service")
    .option("--json", "Print raw JSON")
    .action(async (serviceId: string, commandParts: string[], options, command) => {
      const configPath = prepareInstanceConfig(command.parent?.parent as Command).configPath;
      const sessionId = currentSessionId();
      const shellCommand = commandParts.join(" ").trim();
      if (!shellCommand) {
        throw new Error("service run requires a non-empty command");
      }
      const payload: RunServiceRequest = {
        command: shellCommand,
        cwd: process.cwd(),
        ...(options.port !== undefined ? { port: parsePortOption(options.port, "--port") } : {}),
      };
      await outputResult({
        json: Boolean(options.json),
        label: `starting service ${serviceId}`,
        action: () =>
          postJson<ServiceInstanceView>(
            cliEntrypoint,
            `/sessions/${sessionId}/services/${serviceId}/run`,
            payload,
            configPath,
          ),
        success: (service) => `Started ${service.serviceId} for ${service.sessionId}.`,
        render: renderServiceCard,
      });
    });

  service
    .command("logs")
    .description("Show session-bound service and sidecar logs.")
    .argument("[sessionId]", "Session id; defaults to SPUR_SESSION")
    .argument("[name]", "Optional service or sidecar id")
    .option("--sidecar", "Only show sidecar logs")
    .option("--limit <number>", "Maximum number of log entries", "200")
    .option("--json", "Print raw JSON")
    .action(async (sessionId: string | undefined, name: string | undefined, options, command) => {
      const configPath = prepareInstanceConfig(command.parent?.parent as Command).configPath;
      const resolvedSessionId = sessionId?.trim() || runningSessionId();
      if (!resolvedSessionId) {
        throw new Error("service logs requires a session id or SPUR_SESSION");
      }
      const limit = Number.parseInt(String(options.limit), 10);
      if (!Number.isInteger(limit) || limit <= 0) {
        throw new Error("--limit must be a positive integer");
      }
      await outputResult({
        json: Boolean(options.json),
        label: `loading logs for ${resolvedSessionId}`,
        action: () =>
          loadSessionLogs(
            cliEntrypoint,
            resolvedSessionId,
            {
              scope: options.sidecar ? "sidecar" : "runtime",
              ...(name ? { name } : {}),
              limit,
            },
            configPath,
          ),
        render: renderEventLines,
      });
    });

  service
    .command("status")
    .description("Show services bound to a session.")
    .argument("<sessionId>", "Session id")
    .argument("[serviceId]", "Optional service id")
    .option("--json", "Print raw JSON")
    .action(async (sessionId: string, serviceId: string | undefined, options, command) => {
      const configPath = prepareInstanceConfig(command.parent?.parent as Command).configPath;
      if (serviceId) {
        await outputResult({
          json: Boolean(options.json),
          label: `loading service ${serviceId}`,
          action: () =>
            getJson<ServiceInstanceView>(
              cliEntrypoint,
              `/sessions/${sessionId}/services/${serviceId}`,
              configPath,
            ),
          render: renderServiceCard,
        });
        return;
      }

      await outputResult({
        json: Boolean(options.json),
        label: `loading services for ${sessionId}`,
        action: () => loadServices(cliEntrypoint, sessionId, configPath),
        render: renderServiceList,
      });
    });

  program
    .command("slots", { hidden: true })
    .description("Internal session slot updates.")
    .option("--session <id>", "Session id (required unless --list-tags is set)")
    .option("--title <text>", "Set task title")
    .option("--title-if-absent <text>", "Set title only if not already set")
    .option("--clear-title", "Remove task title")
    .option("--link <label=url>", "Add or replace a named link", collectOptionValue, [])
    .option(
      "--unlink <label>",
      "Remove a named link. When `pr` exists as both a generic link and a native GitHub PR binding, the generic link is removed first.",
      collectOptionValue,
      [],
    )
    .option("--tag <name>", "Apply a configured tag to this session", collectOptionValue, [])
    .option("--untag <name>", "Remove a tag from this session", collectOptionValue, [])
    .option("--list-tags", "Print the configured tag catalog and exit")
    .option("--json", "Print raw JSON")
    .action(async (options, command) => {
      const configPath = prepareInstanceConfig(command.parent as Command).configPath;
      if (options.listTags) {
        const hasMutation =
          options.title !== undefined ||
          options.titleIfAbsent !== undefined ||
          Boolean(options.clearTitle) ||
          (options.link as string[]).length > 0 ||
          (options.unlink as string[]).length > 0 ||
          (options.tag as string[]).length > 0 ||
          (options.untag as string[]).length > 0;
        if (hasMutation) {
          throw new Error(
            "--list-tags cannot be combined with --title, --title-if-absent, --clear-title, --link, --unlink, --tag, or --untag",
          );
        }
        await outputResult({
          json: Boolean(options.json),
          label: "loading tags",
          action: async () => {
            const info = await getJson<RuntimeInfo>(cliEntrypoint, "/info", configPath);
            return { tags: info.tags };
          },
          render: ({ tags }) =>
            tags.length > 0
              ? tags.map((tag) => `${tag.name} — ${tag.description}`).join("\n")
              : "No tags configured.",
        });
        return;
      }
      const sessionId = options.session as string | undefined;
      if (!sessionId) {
        throw new Error("--session is required unless --list-tags is set");
      }
      const titleIfAbsent = options.titleIfAbsent as string | undefined;
      const title = options.title as string | undefined;
      if (titleIfAbsent !== undefined && (title !== undefined || options.clearTitle)) {
        throw new Error("--title-if-absent cannot be combined with --title or --clear-title");
      }
      const titleFields: Pick<UpdateSessionSlotsRequest, "title" | "setTitleIfAbsent"> = {};
      if (titleIfAbsent !== undefined) {
        titleFields.title = titleIfAbsent;
        titleFields.setTitleIfAbsent = true;
      } else if (title !== undefined) {
        titleFields.title = title;
      }
      const payload: UpdateSessionSlotsRequest = {
        ...titleFields,
        ...(options.clearTitle ? { clearTitle: true } : {}),
        ...((options.link as string[]).length > 0
          ? { links: (options.link as string[]).map(parseSlotLink) }
          : {}),
        ...((options.unlink as string[]).length > 0
          ? { unlinkLabels: options.unlink as string[] }
          : {}),
        ...((options.tag as string[]).length > 0 ? { tags: options.tag as string[] } : {}),
        ...((options.untag as string[]).length > 0 ? { untags: options.untag as string[] } : {}),
      };
      await outputResult({
        json: Boolean(options.json),
        label: "updating slots",
        action: () =>
          postJson<UpdateSessionSlotsResponse>(
            cliEntrypoint,
            `/sessions/${sessionId}/slots`,
            payload,
            configPath,
          ),
        success: (session) => slotUpdateMessage(session) ?? `Updated slots for ${session.id}.`,
        render: renderSessionCard,
      });
    });

  program
    .command("self-destruct", { hidden: true })
    .description("Internal self-destruct helper.")
    .argument("<sessionId>", "Session id")
    .option("--json", "Print raw JSON")
    .action(async (sessionId: string, options, command) => {
      const configPath = prepareInstanceConfig(command.parent as Command).configPath;
      await outputResult({
        json: Boolean(options.json),
        label: "self-destructing session",
        action: () =>
          postJson<SessionView>(
            cliEntrypoint,
            `/sessions/${sessionId}/self-destruct`,
            {},
            configPath,
          ),
        success: (session) => `Completed ${session.id}.`,
        render: renderSessionCard,
      });
    });

  const sidecar = program
    .command("sidecar", { hidden: true })
    .description("Internal sidecar management.");

  sidecar
    .command("start")
    .requiredOption("--session <id>", "Session id")
    .requiredOption("--name <name>", "Sidecar name")
    .option("--clear-port <port>", "Clear a daemon-validated occupied sidecar port")
    .option("--json", "Print raw JSON")
    .action(async (options, command) => {
      const configPath = prepareInstanceConfig(
        (command.parent as Command).parent as Command,
      ).configPath;
      const clearPort = parseClearPortOption(options.clearPort);
      await outputResult({
        json: Boolean(options.json),
        label: "starting sidecar",
        action: () =>
          postJson<SidecarStartView>(
            cliEntrypoint,
            `/sessions/${options.session as string}/sidecars/${options.name as string}/start`,
            startSidecarRequest(clearPort),
            configPath,
          ),
        success: (session) => renderSidecarStartMessage(options.name as string, session),
        render: renderSessionCard,
      });
    });

  sidecar
    .command("stop")
    .requiredOption("--session <id>", "Session id")
    .requiredOption("--name <name>", "Sidecar name")
    .option("--json", "Print raw JSON")
    .action(async (options, command) => {
      const configPath = prepareInstanceConfig(
        (command.parent as Command).parent as Command,
      ).configPath;
      await outputResult({
        json: Boolean(options.json),
        label: "stopping sidecar",
        action: () =>
          postJson<SidecarStopView>(
            cliEntrypoint,
            `/sessions/${options.session as string}/sidecars/${options.name as string}/stop`,
            {},
            configPath,
          ),
        success: (session) => renderSidecarStopMessage(options.name as string, session),
        exitCode: sidecarStopExitCode,
        render: renderSessionCard,
      });
    });

  sidecar
    .command("ports")
    .description("Print this session's reserved sidecar ports.")
    .requiredOption("--session <id>", "Session id")
    .option("--name <name>", "Only this sidecar")
    .option("--json", "Print raw JSON")
    .action(async (options, command) => {
      const configPath = prepareInstanceConfig(
        (command.parent as Command).parent as Command,
      ).configPath;
      const session = options.session as string;
      const name = options.name as string | undefined;
      if (options.json) {
        await outputResult({
          json: true,
          label: "loading sidecar ports",
          action: async () =>
            sidecarPortRows(
              await getJson<SessionView>(cliEntrypoint, `/sessions/${session}`, configPath),
              name,
            ),
          render: () => "",
        });
        return;
      }
      const rows = sidecarPortRows(
        await withSpinner("loading sidecar ports", () =>
          getJson<SessionView>(cliEntrypoint, `/sessions/${session}`, configPath),
        ),
        name,
      );
      for (const row of rows) {
        writeStdout(
          `${row.sidecar}\t${row.id}\t${row.env}\t${row.port}\t${row.alive ? "alive" : "dead"}\t${row.listening === null ? "unknown" : row.listening ? "listening" : "not-listening"}`,
        );
      }
    });

  sidecar
    .command("sweep")
    .description("Report sidecar process trees no live session claims; --reap to kill them.")
    .option("--reap", "Signal reapable leaked trees instead of only reporting them")
    .option("--json", "Print raw JSON")
    .action(async (options, command) => {
      const configPath = prepareInstanceConfig(
        (command.parent as Command).parent as Command,
      ).configPath;
      await outputResult({
        json: Boolean(options.json),
        label: "sweeping sidecar process trees",
        action: () =>
          postJson<SidecarSweepResult>(
            cliEntrypoint,
            "/sidecars/sweep",
            { reap: Boolean(options.reap) },
            configPath,
          ),
        success: (result) =>
          result.leaked.length === 0
            ? "No leaked sidecar process trees found."
            : `Found ${result.leaked.length} leaked sidecar process tree(s).`,
        render: renderSidecarSweepResult,
      });
    });

  const branch = program
    .command("branch", { hidden: true })
    .description("Internal branch policy helpers.");

  branch
    .command("check")
    .requiredOption("--project <id>", "Project id")
    .argument("<name>", "Branch name")
    .action((name: string, options, command) => {
      const configPath = prepareInstanceConfig(
        (command.parent as Command).parent as Command,
      ).configPath;
      assertBranchAllowed(configPath, options.project as string, name);
    });

  branch
    .command("create")
    .requiredOption("--project <id>", "Project id")
    .argument("<name>", "Branch name")
    .action((name: string, options, command) => {
      const configPath = prepareInstanceConfig(
        (command.parent as Command).parent as Command,
      ).configPath;
      assertBranchAllowed(configPath, options.project as string, name);
      execFileSync("git", ["switch", "-c", name], { stdio: "inherit" });
    });

  branch
    .command("rename")
    .requiredOption("--project <id>", "Project id")
    .option("--session <id>", "Session id; defaults to SPUR_SESSION")
    .argument("<name>", "Branch name")
    .action(async (name: string, options: { project: string; session?: string }, command) => {
      const explicitSession = options.session?.trim();
      if (options.session !== undefined && !explicitSession)
        throw new Error("branch rename --session must be non-empty");
      const ambientSession = process.env["SPUR_SESSION"];
      if (ambientSession !== undefined && ambientSession.length > 0 && !ambientSession.trim())
        throw new Error("branch rename SPUR_SESSION must not be whitespace-only");
      const configPath = prepareInstanceConfig(
        (command.parent as Command).parent as Command,
      ).configPath;
      assertBranchAllowed(configPath, options.project, name);
      const sessionId = explicitSession ?? ambientSession?.trim();
      if (!sessionId) {
        execFileSync("git", ["branch", "-m", name], { stdio: "inherit" });
        return;
      }
      const { root: cwdRoot } = await readGitWorkspaceIdentity(process.cwd());
      await postJson<SessionView>(
        cliEntrypoint,
        `/sessions/${encodeURIComponent(sessionId)}/branch/rename`,
        { name, project: options.project, cwdRoot },
        configPath,
      );
    });

  const source = program
    .command("source")
    .description("Read source routing and send through configured Telegram.");

  source
    .command("info")
    .description("Read the associated chat and cached bot identity without sending.")
    .option("--session <id>", "Session id; defaults to SPUR_SESSION")
    .option("--diagnostics", "Read redacted routing diagnostics instead of topic identity")
    .option("--json", "Print raw JSON")
    .action(
      async (
        options: { session?: string; json?: boolean; diagnostics?: boolean },
        command: Command,
      ) => {
        const sessionId = options.session?.trim() || process.env["SPUR_SESSION"]?.trim();
        if (!sessionId) throw new Error("source info requires --session or SPUR_SESSION");
        const path = `/sessions/${encodeURIComponent(sessionId)}/source-info`;
        const configPath = getConfigPath(command.parent?.parent as Command);
        if (options.diagnostics) {
          await outputResult({
            json: Boolean(options.json),
            label: "reading source diagnostics",
            action: async () => {
              try {
                return parseSourceInfoDiagnostics(
                  await getExistingJson<unknown>(`${path}?diagnostics=1`, configPath),
                );
              } catch {
                throw new Error("Source diagnostics unavailable");
              }
            },
            render: (diagnostics) => JSON.stringify(diagnostics, null, 2),
          });
          return;
        }
        await outputResult({
          json: Boolean(options.json),
          label: "reading source association",
          action: () => getExistingJson<SourceInfoResponse>(path, configPath),
          render: renderSourceInfo,
        });
      },
    );

  source
    .command("reply")
    .description("Send in the session-owned Telegram topic using its binding or instance default.")
    .argument("<message...>", "Message to send")
    .option("--session <id>", "Session id; defaults to SPUR_SESSION")
    .option(
      "--button <label[=value]>",
      "Inline choice button; repeatable. A click arrives as a user message carrying the value.",
      choiceFlag("--button"),
    )
    .option(
      "--image <path>",
      "PNG/JPEG/WebP posted as a photo before the text; repeatable, up to 4, 10 MB total",
      collectOptionValue,
    )
    .option("--json", "Print raw JSON")
    .action(
      async (
        messageParts: string[],
        options: {
          session?: string;
          json?: boolean;
          button?: SourceReplyButton[];
          image?: string[];
        },
        command: Command,
      ) => {
        const configPath = prepareInstanceConfig(
          (command.parent as Command).parent as Command,
        ).configPath;
        const sessionId = options.session?.trim() || process.env["SPUR_SESSION"]?.trim();
        if (!sessionId) {
          throw new Error("source reply requires --session or SPUR_SESSION");
        }
        const buttons = options.button ?? [];
        const images = await Promise.all(
          (options.image ?? []).map(async (path) => ({
            name: basename(path),
            data: (await readFileAsync(path)).toString("base64"),
          })),
        );
        const payload: SourceReplyRequest = {
          message: messageParts.join(" "),
          ...(buttons.length > 0 ? { buttons } : {}),
          ...(images.length > 0 ? { images } : {}),
        };
        await outputResult({
          json: Boolean(options.json),
          label: "sending source reply",
          action: () =>
            postJson<SourceReplyResponse>(
              cliEntrypoint,
              `/sessions/${encodeURIComponent(sessionId)}/source-reply`,
              payload,
              configPath,
            ),
          render: renderSourceReplyResponse,
        });
      },
    );

  source
    .command("poll-enable")
    .description("Re-enable GitHub signal polling for a session disabled by a not-found PR.")
    .option("--session <id>", "Session id; defaults to SPUR_SESSION")
    .option("--json", "Print raw JSON")
    .action(async (options: { session?: string; json?: boolean }, command: Command) => {
      const configPath = prepareInstanceConfig(
        (command.parent as Command).parent as Command,
      ).configPath;
      const sessionId = options.session?.trim() || process.env["SPUR_SESSION"]?.trim();
      if (!sessionId) {
        throw new Error("source poll-enable requires --session or SPUR_SESSION");
      }
      await outputResult({
        json: Boolean(options.json),
        label: "re-enabling source polling",
        action: () =>
          postJson<SourcePollEnableResponse>(
            cliEntrypoint,
            `/sessions/${encodeURIComponent(sessionId)}/source-poll-enable`,
            {},
            configPath,
          ),
        render: renderSourcePollEnableResponse,
      });
    });

  source
    .command("settle")
    .description(
      "Human only: clear an unknown Telegram topic create so the next notice creates one topic.",
    )
    .requiredOption("--session <id>", "Session id")
    .option("--json", "Print raw JSON")
    .action(async (options: { session: string; json?: boolean }, command: Command) => {
      const configPath = prepareInstanceConfig(
        (command.parent as Command).parent as Command,
      ).configPath;
      const sessionId = options.session.trim();
      if (!sessionId) throw new Error("source settle requires --session");
      await outputResult({
        json: Boolean(options.json),
        label: "settling Telegram topic allocation",
        action: () =>
          postJson<SourceSettleResponse>(
            cliEntrypoint,
            `/sessions/${encodeURIComponent(sessionId)}/source-settle`,
            {},
            configPath,
          ),
        render: renderSourceSettleResponse,
      });
    });

  const daemon = program
    .command("daemon", { hidden: true })
    .description("Internal daemon commands.");

  daemon
    .command("start")
    .description("Start the local daemon.")
    .option("--json", "Print raw JSON")
    .action(async (options: { json?: boolean }, command: Command) => {
      assertConfigMayUseProdSlot(getConfigPath(command.parent?.parent as Command));
      const instance = prepareInstanceConfig(command.parent?.parent as Command);
      printBootstrapNotice(instance.initialized, Boolean(options.json), instance.configPath);
      const configPath = instance.configPath;
      // Detached update helpers inherit the CLI selection over daemon.env.
      process.env["SPUR_CONFIG"] = configPath;
      // MUST FIX 1: a source-install / main-deploy host that never runs
      // `spur init`/`update`/`reinit` (`runNpmInit`) never gets the pin file
      // every agent session's `NPM_CONFIG_GLOBALCONFIG` points at, and npm
      // silently ignores a missing globalconfig file. Every default-instance
      // daemon boot writes it instead (see npm-prefix.ts). A read-only filesystem or a
      // permissions error writing into `<home>/.spur/` must never abort
      // daemon boot, so failures are reported and swallowed, not thrown.
      // Default instance config only: a non-default `--config` (isolated
      // daemon, sidecar, worktree daemon) must not touch the host pin file.
      if (isDefaultInstanceConfigPath(configPath)) {
        try {
          ensureNpmPinFile();
        } catch (error) {
          writeStderr(
            `spur: failed to write npm global-prefix pin file: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      // Own try/catch, kept separate from the pin-file one above: a skill
      // failure must stay distinguishable in stderr from a pin-file failure,
      // and must still run even if `ensureNpmPinFile` throws first. Only
      // fires for the default instance config (see
      // `installHostSkillsForDaemonStart`), so an isolated-daemon/sidecar/
      // worktree-daemon `--config` never touches these paths.
      try {
        for (const line of renderHostSkillWarnings(installHostSkillsForDaemonStart(configPath))) {
          writeStderr(line);
        }
      } catch (error) {
        writeStderr(
          `spur: failed to install host skill symlinks: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      await outputResult({
        json: Boolean(options.json),
        label: "starting daemon",
        action: async () => {
          const service = await startServer(
            configPath,
            options.json
              ? {
                  info: writeStderr,
                  warn: writeStderr,
                }
              : undefined,
          );
          return service.info();
        },
        success: () => "Daemon started.",
        render: renderRuntimeInfo,
      });
    });

  daemon
    .command("stop")
    .description("Stop the local daemon if it is running.")
    .option("--json", "Print raw JSON")
    .action(async (options: { json?: boolean }, command: Command) => {
      assertConfigMayUseProdSlot(getConfigPath(command.parent?.parent as Command));
      const configPath = prepareInstanceConfig(command.parent?.parent as Command).configPath;
      await outputResult({
        json: Boolean(options.json),
        label: "stopping daemon",
        action: () => stopDaemonIfRunning(configPath),
        success: (result) => (result.stopped ? "Daemon stopped." : "Daemon already stopped."),
        render: renderDaemonStopResult,
      });
    });

  daemon
    .command("restart")
    .description("Restart the local daemon if it is already running.")
    .option("--json", "Print raw JSON")
    .action(async (options: { json?: boolean }, command: Command) => {
      assertConfigMayUseProdSlot(getConfigPath(command.parent?.parent as Command));
      const configPath = prepareInstanceConfig(command.parent?.parent as Command).configPath;
      await outputResult({
        json: Boolean(options.json),
        label: "restarting daemon",
        action: () => restartDaemonIfRunning(cliEntrypoint, configPath),
        success: (result) => (result.restarted ? "Daemon restarted." : "Daemon already stopped."),
        render: renderDaemonRestartResult,
      });
    });

  const agentIssue = program
    .command("agent-issue")
    .description("Log and review Spur-operation friction hit by agents in a session.");

  agentIssue
    .command("log")
    .description("Log a Spur-operation friction hit while working in this session.")
    .argument("<text...>", "Friction description")
    .action((parts: string[], _options, command) => {
      const configPath = prepareInstanceConfig(command.parent?.parent as Command).configPath;
      const { dataDir, projects } = loadProjectScope(configPath);
      const projectId = process.env["SPUR_PROJECT"]?.trim();
      if (!projectId) {
        writeStderr("agent-issue log: SPUR_PROJECT is not set; not in a Spur session.\n");
        process.exitCode = 1;
        return;
      }
      if (!projects[projectId]) {
        writeStderr(`agent-issue log: unknown project ${projectId}.\n`);
        process.exitCode = 1;
        return;
      }
      const sessionId = runningSessionId();
      const record: AgentIssueRecord = {
        ts: new Date().toISOString(),
        text: parts.join(" "),
        ...(sessionId ? { sessionId } : {}),
        projectId,
      };
      try {
        appendAgentIssue(dataDir, record);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        writeStderr(`agent-issue log: failed to write friction record: ${message}\n`);
        process.exitCode = 1;
        return;
      }
      writeStdout(brandLine("Logged agent issue."));
    });

  agentIssue
    .command("list")
    .description("Show logged agent issues, newest first.")
    .option("--project <id>", "Filter by project id")
    .option("--session <id>", "Filter by session id")
    .option("--limit <number>", "Maximum entries", "200")
    .option("--json", "Print raw JSON")
    .action(async (options, command) => {
      const configPath = prepareInstanceConfig(command.parent?.parent as Command).configPath;
      const limit = Number.parseInt(String(options.limit), 10);
      if (!Number.isInteger(limit) || limit <= 0) {
        throw new Error("--limit must be a positive integer");
      }
      const { dataDir } = loadConfig(configPath);
      const project = options.project?.trim();
      const session = options.session?.trim();
      await outputResult({
        json: Boolean(options.json),
        label: "loading agent issues",
        action: async () =>
          readAgentIssueLog(dataDir, {
            limit,
            ...(project ? { projectId: project } : {}),
            ...(session ? { sessionId: session } : {}),
          }),
        render: renderAgentIssueLines,
      });
    });

  const commentSeen = program
    .command("comment-seen")
    .description("Manage the seen-comment registry for the current Spur project.");

  commentSeen
    .command("record")
    .description("Record inline-review-reply ids as seen so they never re-trigger the poll loop.")
    .argument("<id...>", "Raw numeric review-comment ids")
    .action((ids: string[], _options, command) => {
      const configPath = prepareInstanceConfig(command.parent?.parent as Command).configPath;
      const { dataDir, projects } = loadProjectScope(configPath);
      const projectId = process.env["SPUR_PROJECT"]?.trim();
      if (!projectId) {
        writeStderr("comment-seen record: SPUR_PROJECT is not set; not in a Spur session.\n");
        process.exitCode = 1;
        return;
      }
      if (!projects[projectId]) {
        writeStderr(`comment-seen record: unknown project ${projectId}.\n`);
        process.exitCode = 1;
        return;
      }
      recordReviewCommentsSeen({ dataDir, projects }, projectId, ids);
    });

  return program;
}

/**
 * Commander checks for -h/--help before it checks for an unknown command, so
 * `spur bogus --help` prints root help and exits 0 instead of reporting the
 * unknown command. Strip stray help flags placed AFTER an unrecognized
 * command word so commander's own unknownCommand() handler runs instead,
 * exiting 1 with its did-you-mean suggestion. A help flag placed BEFORE the
 * command word (`spur --help bogus`, `spur -h bogus`) is a root-help request
 * and is left untouched, matching commander's own precedence. Known commands
 * and help requests for them are left untouched too.
 */
export function argvWithoutStrayHelpFlags(program: Command, argv: string[]): string[] {
  const knownCommands = new Set(
    program.commands.flatMap((command) => [command.name(), ...command.aliases()]),
  );
  // Required-arg top-level options consume their next argv entry so its
  // value is never mistaken for the command word — derived from
  // program.options rather than hardcoding "--config" so a future top-level
  // option is covered automatically. Matched by exact token only: the equals
  // form (`--config=/p`) carries its own value and must not consume the
  // following entry. No top-level optional-arg option exists today (an
  // optional-arg option's own value can start with "-", so consuming it
  // unconditionally would be wrong) — add that distinction here if one is
  // ever registered, not before.
  const requiredArgFlags = new Set(
    program.options
      .filter((option) => option.required)
      .flatMap((option) => [option.short, option.long].filter((flag): flag is string => !!flag)),
  );
  let commandWord: string | undefined;
  let commandIndex = -1;
  for (let index = 2; index < argv.length; index += 1) {
    const token = argv[index];
    if (token !== undefined && requiredArgFlags.has(token)) {
      index += 1;
      continue;
    }
    if (token?.startsWith("-")) {
      continue;
    }
    commandWord = token;
    commandIndex = index;
    break;
  }
  if (commandWord === undefined || knownCommands.has(commandWord)) {
    return argv;
  }
  const strayHelpIndices = new Set(
    argv
      .map((token, index) => ({ token, index }))
      .filter(({ token, index }) => index > commandIndex && (token === "-h" || token === "--help"))
      .map(({ index }) => index),
  );
  if (strayHelpIndices.size === 0) {
    return argv;
  }
  return argv.filter((_token, index) => !strayHelpIndices.has(index));
}

export async function run(argv = process.argv): Promise<void> {
  const cliEntrypoint = argv[1] ?? "";
  const program = createProgram(cliEntrypoint);

  try {
    await program.parseAsync(argvWithoutStrayHelpFlags(program, argv));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const separator = argv.indexOf("--");
    const json = (separator === -1 ? argv : argv.slice(0, separator)).includes("--json");
    // --json callers parse output; errors use the daemon's `{ "error": message }` body shape.
    const sendOutcome = sendErrorOutcome(error);
    if (json)
      writeStderr(
        `${JSON.stringify({ error: message, ...(sendOutcome ? { sendOutcome } : {}) })}\n`,
      );
    else {
      const pending =
        sendOutcome?.kind === "queued"
          ? "Message accepted in queue; confirmation pending. "
          : sendOutcome?.kind === "sent"
            ? sendOutcome.confirmed === true
              ? "Message acknowledged; status refresh failed. "
              : "Message written; agent confirmation pending. "
            : sendOutcome
              ? "Message delivery is unconfirmed; check the session before sending again. "
              : "";
      log.error(`${pending}${message}`, {
        output: process.stderr,
        symbol: brandMark(),
        withGuide: false,
      });
    }
    process.exitCode = 1;
  }
}

if (matchesCliEntrypoint(import.meta.url, process.argv[1])) {
  void run();
}
