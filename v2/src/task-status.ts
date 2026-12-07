import type {
  SessionRecord,
  SessionState,
  TaskStatusDeclaration,
  TaskStatusRequest,
  TaskStatusView,
} from "./types.js";
import { parseRequestDeclaration, type QuestionRequest } from "./session-request.js";

export class TaskStatusError extends Error {
  constructor(
    message: string,
    readonly statusCode: 400 | 403 | 409,
    readonly code: "invalid_task_status" | "task_status_forbidden" | "stale_task_status",
  ) {
    super(message);
  }
}

export function isTaskStatusRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseTaskStatusRequest(value: unknown): TaskStatusRequest {
  if (
    !isRecord(value) ||
    (value.state !== "completed" && value.state !== "needs_input" && value.state !== "clear") ||
    !isTaskStatusRevision(value.revision) ||
    typeof value.agentLaunchId !== "string" ||
    !value.agentLaunchId.trim()
  ) {
    throw new TaskStatusError(
      "Expected state, nonnegative integer revision and agentLaunchId",
      400,
      "invalid_task_status",
    );
  }
  const request = parseRequestDeclaration(value, (message) => {
    throw new TaskStatusError(message, 400, "invalid_task_status");
  });
  return {
    state: value.state,
    revision: value.revision,
    agentLaunchId: value.agentLaunchId,
    ...(request
      ? {
          question: request.question,
          ...(request.options.length > 0 ? { options: request.options } : {}),
          ...(request.images.length > 0 ? { images: request.images } : {}),
          ...(request.interfaceManifest !== undefined
            ? { interfaceManifest: request.interfaceManifest }
            : {}),
        }
      : {}),
  };
}

function normalizeQuestionRequest(value: unknown): QuestionRequest | undefined {
  if (!isRecord(value) || typeof value.id !== "string" || !value.id) return undefined;
  try {
    const parsed = parseRequestDeclaration({ state: "needs_input", ...value }, (message): never => {
      throw new Error(message);
    });
    if (!parsed || parsed.interfaceManifest !== undefined) return undefined;
    return {
      id: value.id,
      question: parsed.question,
      options: parsed.options,
      images: parsed.images,
    };
  } catch {
    return undefined;
  }
}

export function normalizeTaskStatus(value: unknown): TaskStatusDeclaration | undefined {
  if (
    !isRecord(value) ||
    (value.state !== "completed" && value.state !== "needs_input") ||
    !isTaskStatusRevision(value.revision) ||
    typeof value.agentLaunchId !== "string" ||
    !value.agentLaunchId.trim() ||
    typeof value.updatedAt !== "string" ||
    !Number.isFinite(Date.parse(value.updatedAt))
  )
    return undefined;
  const request =
    value.state === "needs_input" ? normalizeQuestionRequest(value.request) : undefined;
  const consentChallenge =
    value.state === "needs_input" &&
    !request &&
    typeof value.consentChallenge === "string" &&
    value.consentChallenge
      ? value.consentChallenge
      : undefined;
  return {
    state: value.state,
    revision: value.revision,
    agentLaunchId: value.agentLaunchId,
    updatedAt: value.updatedAt,
    ...(request ? { request } : {}),
    ...(consentChallenge ? { consentChallenge } : {}),
  };
}

type TaskStatusRecord = Pick<
  SessionRecord,
  "status" | "agentLaunchId" | "taskStatusRevision" | "taskStatus"
>;

/** The declaration while it binds the running launch at the current revision. */
function currentDeclaration(session: TaskStatusRecord): TaskStatusDeclaration | undefined {
  const declaration = session.taskStatus;
  return session.status === "running" &&
    declaration &&
    declaration.agentLaunchId === session.agentLaunchId &&
    declaration.revision === (session.taskStatusRevision ?? 0)
    ? declaration
    : undefined;
}

export function readTaskStatus(session: TaskStatusRecord): TaskStatusView {
  const declaration = currentDeclaration(session);
  return {
    revision: session.taskStatusRevision ?? 0,
    ...(declaration
      ? {
          state: declaration.state,
          ...(declaration.request ? { request: declaration.request } : {}),
        }
      : {}),
  };
}

/** Challenge of the interface consent the current needs_input declaration requested. */
export function currentConsentChallenge(session: TaskStatusRecord): string | undefined {
  const declaration = currentDeclaration(session);
  return declaration?.state === "needs_input" ? declaration.consentChallenge : undefined;
}

export function clearTaskStatus(session: SessionRecord, advanceRevision = false): SessionRecord {
  const { taskStatus: _taskStatus, ...record } = session;
  if (!advanceRevision) return record;
  const revision = (session.taskStatusRevision ?? 0) + 1;
  if (!isTaskStatusRevision(revision))
    throw new TaskStatusError("Task revision exhausted", 409, "stale_task_status");
  return { ...record, taskStatusRevision: revision };
}

export function projectTaskStatus(
  session: TaskStatusRecord,
  raw: SessionState,
  stabilized: SessionState,
  runtimeAlive: boolean,
  workspacePresent: boolean,
): SessionState {
  const declaration = readTaskStatus(session).state;
  if (!declaration || !runtimeAlive || !workspacePresent) return stabilized;
  // An idle-state hold must never let a task declaration hide new native work.
  if (raw !== "waiting") return raw;
  return stabilized === "waiting" ? declaration : stabilized;
}
