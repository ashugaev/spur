import { extractBareUserTask } from "./handoff-prompt.js";
import { wrapTelegramSpawnPrompt } from "./event-sources/telegram.js";
import {
  isSessionState,
  isTerminalSessionStatus,
  type DashboardSessionView,
  type SessionState,
  type SessionStatus,
} from "./types.js";

export const SESSION_SUMMARY_DEFAULT_LIMIT = 20;
export const SESSION_SUMMARY_MAX_LIMIT = 100;
export const SESSION_SUMMARY_PAGE_BYTES = 256 * 1024;
export const SESSION_SUMMARY_SCOPES = ["active", "history", "all"] as const;

interface SummaryPosition {
  createdAt: string;
  id: string;
}

export interface SessionSummaryQuery {
  projects: readonly string[];
  states: readonly SessionState[];
  scope: (typeof SESSION_SUMMARY_SCOPES)[number];
  limit: number;
  after: SummaryPosition | null;
  search: string;
  checkHistory: boolean;
}

export function parseSessionSummaryQuery(params: URLSearchParams): SessionSummaryQuery {
  const limitText = params.get("limit") ?? String(SESSION_SUMMARY_DEFAULT_LIMIT);
  const limit = Number(limitText);
  if (!/^\d+$/.test(limitText) || limit < 1 || limit > SESSION_SUMMARY_MAX_LIMIT) {
    throw new Error(`limit must be 1-${SESSION_SUMMARY_MAX_LIMIT}`);
  }
  const scope = SESSION_SUMMARY_SCOPES.find((value) => value === (params.get("scope") ?? "active"));
  if (!scope) throw new Error("scope must be active, history, or all");
  const projects = [...new Set(params.getAll("project"))];
  if (projects.length > 64 || projects.some((id) => !id.trim() || id.length > 256)) {
    throw new Error("Expected at most 64 project IDs of 1-256 characters");
  }
  const states = params.getAll("state").map((state) => {
    if (!isSessionState(state)) throw new Error("Invalid session state");
    return state;
  });
  const search = (params.get("search") ?? "").trim().toLowerCase();
  if (search.length > 512) throw new Error("search must be at most 512 characters");
  const cursor = params.get("cursor");
  let after: SummaryPosition | null = null;
  if (cursor !== null) {
    try {
      if (cursor.length > 2048 || !/^[\w-]+$/.test(cursor)) throw new Error();
      const tuple: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
      if (
        !Array.isArray(tuple) ||
        tuple.length !== 2 ||
        typeof tuple[0] !== "string" ||
        typeof tuple[1] !== "string" ||
        !tuple[1]
      )
        throw new Error();
      after = { createdAt: tuple[0], id: tuple[1] };
      if (summaryCursor(after) !== cursor) throw new Error();
    } catch {
      throw new Error("Invalid session summary cursor");
    }
  }
  const checkHistory = scope !== "history" && after === null && params.get("checkHistory") === "1";
  return { projects, states, scope, limit, after, search, checkHistory };
}

export function summaryCursor({ createdAt, id }: SummaryPosition): string {
  return Buffer.from(JSON.stringify([createdAt, id])).toString("base64url");
}

export function compareSummaryPosition(left: SummaryPosition, right: SummaryPosition): number {
  if (left.createdAt !== right.createdAt) return left.createdAt > right.createdAt ? -1 : 1;
  if (left.id === right.id) return 0;
  return left.id < right.id ? -1 : 1;
}

export function matchesSummaryScope(
  { status, retainInList }: { status: SessionStatus; retainInList?: boolean | undefined },
  scope: SessionSummaryQuery["scope"],
) {
  if (status === "killed" && !retainInList) return false;
  const terminal = isTerminalSessionStatus(status);
  return scope === "all" || terminal === (scope === "history");
}

function preview(text: string | undefined, limit: number): string | undefined {
  if (text === undefined || text.length <= limit) return text;
  return text.slice(0, limit) + "…";
}

function isActionLink(label: string): boolean {
  return (
    label === "pr" ||
    label === "github-pr" ||
    label === "github_pr" ||
    label === "gitlab-pr" ||
    label === "tracker" ||
    label === "jira"
  );
}

function summaryLinks(links: NonNullable<DashboardSessionView["slots"]>["links"]) {
  const eligible = links.filter(({ label, url }) => label.length <= 128 && url.length <= 2048);
  const actions = eligible.filter(({ label }) => isActionLink(label));
  const other = eligible.filter(({ label }) => !isActionLink(label));
  return [...actions, ...other.slice(0, Math.max(0, 24 - actions.length))].slice(0, 24);
}

export function projectSessionSummary(view: DashboardSessionView, search: string) {
  const task = summaryTask(view);
  const bootstrapTask =
    view.spawnIntent?.request.bootstrap === true ||
    (task.startsWith('You are configuring a new Spur project named "') &&
      task.includes("Inputs (do not change these values):\n- project id:") &&
      task.endsWith("- Keep total output under 40 lines."));
  const { lifecycle } = view;
  const operation = lifecycle.operation;
  return {
    id: view.id,
    project: view.project,
    agent: view.agent,
    model: preview(view.model, 128),
    branch: preview(view.branch, 256),
    prompt: preview(task, 512) ?? "",
    ...(bootstrapTask ? { bootstrapTask: true } : {}),
    worktree: view.worktree,
    tmuxSession: view.tmuxSession,
    status: view.status,
    state: view.state,
    createdAt: view.createdAt,
    updatedAt: view.updatedAt,
    lastActivityAt: view.lastActivityAt,
    lastOpenedAt: view.lastOpenedAt,
    runtimeAlive: view.runtimeAlive,
    workspaceExists: view.workspaceExists,
    ...(view.recoveryRestriction && { recoveryRestriction: view.recoveryRestriction }),
    workspaceId: view.workspaceId ?? view.deskId ?? view.id,
    worktreePath: view.worktreePath,
    lifecycle: {
      ...lifecycle,
      operation: operation && {
        ...operation,
        targetIds: [view.id],
        outcomes: operation.outcomes.filter((outcome) => outcome.sessionId === view.id),
      },
    },
    hasUnseenAttention: view.hasUnseenAttention,
    hasServiceIssues: view.hasServiceIssues,
    error: preview(view.error, 256),
    request: view.request,
    requestNeedsDetail: false,
    auth: view.auth && {
      sessionId: view.auth.sessionId,
      provider: view.auth.provider,
      mode: view.auth.mode,
      accountId: view.auth.accountId,
      effectiveAccountId: view.auth.effectiveAccountId,
      generation: view.auth.generation,
    },
    tokenBudgetView: view.tokenBudgetView,
    scheduledWake: view.scheduledWake && {
      dueAt: view.scheduledWake.dueAt,
      message: preview(view.scheduledWake.message, 512),
    },
    intervalWake: view.intervalWake && {
      nextDueAt: view.intervalWake.nextDueAt,
      intervalMs: view.intervalWake.intervalMs,
      message: preview(view.intervalWake.message, 512),
      stopCondition: preview(view.intervalWake.stopCondition, 256),
    },
    dailyWake: view.dailyWake && {
      dailyAt: view.dailyWake.dailyAt,
      nextDueAt: view.dailyWake.nextDueAt,
      message: preview(view.dailyWake.message, 512),
      stopCondition: preview(view.dailyWake.stopCondition, 256),
    },
    slots: view.slots && {
      title: preview(view.slots.title, 256),
      links: summaryLinks(view.slots.links),
      tags: view.slots.tags?.filter((tag) => tag.length <= 128).slice(0, 32),
    },
    runningSidecarNames: view.runningSidecarNames
      ?.filter((name) => name.length <= 128)
      .slice(0, 16),
    sidecars: view.sidecars
      ?.filter((sidecar) => sidecar.url && sidecar.url.length <= 2048)
      .slice(0, 16)
      .map((sidecar) => ({
        name: sidecar.name,
        url: sidecar.url,
        alive: sidecar.alive,
        tmuxSession: sidecar.tmuxSession,
        ports: [],
        ageSeconds: sidecar.ageSeconds,
        ageWarn: sidecar.ageWarn,
      })),
    ...(search && {
      taskMatches:
        (!bootstrapTask && task.toLowerCase().includes(search)) ||
        view.slots?.title?.toLowerCase().includes(search) === true ||
        view.branch.toLowerCase().includes(search),
    }),
  };
}

const telegramSuffix = wrapTelegramSpawnPrompt("").split("\n");
const telegramHead = telegramSuffix.slice(0, 3).join("\n");
const telegramTail = telegramSuffix.at(-1);

function summaryTask(view: DashboardSessionView): string {
  const task = view.originalTaskPrompt?.trim() || extractBareUserTask(view.prompt);
  if (telegramTail && task.endsWith(telegramTail)) {
    const index = task.lastIndexOf(telegramHead);
    if (index !== -1) return task.slice(0, index).trimEnd();
  }
  return task;
}

export type SessionSummaryPage = {
  sessions: ReturnType<typeof projectSessionSummary>[];
  nextCursor: string | null;
  historyRevision?: string;
};
