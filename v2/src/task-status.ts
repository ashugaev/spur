import type {
  SessionRecord,
  SessionState,
  TaskStatusDeclaration,
  TaskStatusRequest,
  TaskStatusView,
} from "./types.js";
import {
  parseRequestDeclaration,
  requestAnswerValue,
  type QuestionRequest,
  type RequestAnswerValue,
  type RequestQuestion,
} from "./session-request.js";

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
      'Expected state, nonnegative integer revision and agentLaunchId; retain the revision "$SPUR_STATUS_COMMAND" --json reads at task start',
      400,
      "invalid_task_status",
    );
  }
  const request = parseRequestDeclaration(value, (message) => {
    throw new TaskStatusError(message, 400, "invalid_task_status");
  });
  if (value.state === "needs_input" && !request) {
    throw new TaskStatusError(
      "needs_input requires a question. Pass --question (API: questions) with the blocker and the specific human input needed.",
      400,
      "invalid_task_status",
    );
  }
  return {
    state: value.state,
    revision: value.revision,
    agentLaunchId: value.agentLaunchId,
    ...(request
      ? {
          questions: request.questions,
          ...(request.interfaceManifest !== undefined
            ? { interfaceManifest: request.interfaceManifest }
            : {}),
        }
      : {}),
  };
}

function normalizeAnswer(
  question: RequestQuestion,
  value: unknown,
): RequestAnswerValue | undefined {
  if (!isRecord(value)) return undefined;
  try {
    if (value.kind === "text" && typeof value.text === "string" && value.text)
      return requestAnswerValue(question, {
        kind: "text",
        requestId: "",
        questionIndex: 0,
        text: value.text,
      });
    if (value.kind === "option" && typeof value.value === "string")
      return requestAnswerValue(question, {
        kind: "option",
        requestId: "",
        questionIndex: 0,
        value: value.value,
      });
    if (
      value.kind === "options" &&
      Array.isArray(value.values) &&
      value.values.length > 0 &&
      value.values.every((entry) => typeof entry === "string")
    )
      return requestAnswerValue(question, {
        kind: "options",
        requestId: "",
        questionIndex: 0,
        values: value.values,
      });
  } catch {
    return undefined;
  }
  return undefined;
}

function normalizeQuestionRequest(value: unknown): QuestionRequest | undefined {
  if (
    !isRecord(value) ||
    typeof value.id !== "string" ||
    !value.id ||
    typeof value.askedAt !== "string" ||
    !Number.isFinite(Date.parse(value.askedAt)) ||
    !Array.isArray(value.answers)
  )
    return undefined;
  try {
    const parsed = parseRequestDeclaration(
      { state: "needs_input", questions: value.questions },
      (message): never => {
        throw new Error(message);
      },
    );
    if (!parsed || value.answers.length >= parsed.questions.length) return undefined;
    const answers: RequestAnswerValue[] = [];
    for (const [index, raw] of value.answers.entries()) {
      const question = parsed.questions[index];
      const answer = question ? normalizeAnswer(question, raw) : undefined;
      if (!answer) return undefined;
      answers.push(answer);
    }
    return { id: value.id, askedAt: value.askedAt, questions: parsed.questions, answers };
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
  if (value.state === "needs_input" && !request && !consentChallenge) return undefined;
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
  "status" | "agentLaunchId" | "taskStatusRevision" | "taskStatus" | "taskStatusWriteSeq"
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

/** Automated input never retires a pending needs_input declaration; human input and every other declaration state does. */
export function inputRetiresTaskStatus(session: TaskStatusRecord, human: boolean): boolean {
  return human || currentDeclaration(session)?.state !== "needs_input";
}

/** Identity of the current needs_input declaration, stable across no-op re-declares and partial answers. */
export function declarationKey(session: TaskStatusRecord): string | undefined {
  const declaration = currentDeclaration(session);
  if (declaration?.state !== "needs_input") return undefined;
  const subject = declaration.request?.id ?? declaration.consentChallenge ?? "bare";
  const { agentLaunchId, revision, updatedAt } = declaration;
  return `${agentLaunchId}:${revision}:${session.taskStatusWriteSeq ?? 0}:${updatedAt}:${subject}`;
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
