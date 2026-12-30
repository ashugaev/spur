import { AGENT_OPTIONS, type AgentName } from "@/lib/agents";
import { readResponsePayload, responseErrorMessage } from "@/lib/json-payload";

export interface OnDoneRule {
  from: string;
  to: string;
}

export interface AgentDefinitionInput {
  name: string;
  runtime: AgentName;
  model?: string;
  mode?: string;
  prompt: string;
  readOnly: boolean;
  maxCopies: number;
  onDone: OnDoneRule[];
}

export interface AgentDefinition extends AgentDefinitionInput {
  id: string;
  revision: number;
}

export interface TaskStatusChoice {
  id: string;
  name: string;
}

export class AgentDefinitionRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStatusChoice(value: unknown): value is TaskStatusChoice {
  return isObject(value) && typeof value.id === "string" && typeof value.name === "string";
}

function isRule(value: unknown): value is OnDoneRule {
  return isObject(value) && typeof value.from === "string" && typeof value.to === "string";
}

function isDefinition(value: unknown): value is AgentDefinition & { project: string } {
  return (
    isObject(value) &&
    typeof value.project === "string" &&
    typeof value.id === "string" &&
    typeof value.revision === "number" &&
    Number.isSafeInteger(value.revision) &&
    value.revision > 0 &&
    typeof value.name === "string" &&
    AGENT_OPTIONS.some((agent) => agent === value.runtime) &&
    (value.model === undefined || typeof value.model === "string") &&
    (value.mode === undefined || typeof value.mode === "string") &&
    typeof value.prompt === "string" &&
    typeof value.readOnly === "boolean" &&
    typeof value.maxCopies === "number" &&
    Array.isArray(value.onDone) &&
    value.onDone.every(isRule)
  );
}

function projectPath(project: string): string {
  return `/api/tasks/${encodeURIComponent(project)}`;
}

async function taskRequest(path: string, init: RequestInit): Promise<unknown> {
  const response = await fetch(path, { ...init, cache: "no-store" });
  const payload = await readResponsePayload(response);
  if (!response.ok) {
    throw new AgentDefinitionRequestError(
      response.status,
      responseErrorMessage(payload, `Request failed (HTTP ${response.status}).`),
    );
  }
  return payload;
}

export async function readAgentDefinitions(project: string, signal: AbortSignal) {
  const payload = await taskRequest(`${projectPath(project)}/agents`, { signal });
  if (!isObject(payload) || payload.project !== project || !Array.isArray(payload.agents)) {
    throw new Error("Spur returned an unexpected definition list.");
  }
  const agents = payload.agents.filter(
    (agent): agent is AgentDefinition => isDefinition(agent) && agent.project === project,
  );
  if (agents.length !== payload.agents.length) {
    throw new Error("Spur returned an unexpected agent definition.");
  }
  return agents;
}

export async function readTaskStatusChoices(project: string, signal: AbortSignal) {
  const payload = await taskRequest(`${projectPath(project)}/statuses`, { signal });
  if (!isObject(payload) || payload.project !== project || !Array.isArray(payload.statuses)) {
    throw new Error("Spur returned an unexpected project status list.");
  }
  const statuses = payload.statuses.filter(isStatusChoice);
  if (statuses.length !== payload.statuses.length) {
    throw new Error("Spur returned an unexpected task status.");
  }
  return statuses;
}

export type AgentDefinitionWrite =
  | { kind: "save"; id: string; revision: number; input: AgentDefinitionInput }
  | { kind: "delete"; id: string; revision: number };

export async function writeAgentDefinition(project: string, write: AgentDefinitionWrite) {
  const path = `${projectPath(project)}/agents/${encodeURIComponent(write.id)}`;
  if (write.kind === "delete") {
    const payload = await taskRequest(`${path}?expectedRevision=${write.revision}`, {
      method: "DELETE",
    });
    if (
      !isObject(payload) ||
      payload.project !== project ||
      payload.id !== write.id ||
      payload.deleted !== true
    ) {
      throw new Error("Spur returned an unexpected delete acknowledgement.");
    }
    return null;
  }
  const payload = await taskRequest(path, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...write.input, expectedRevision: write.revision }),
  });
  if (
    !isObject(payload) ||
    !isDefinition(payload.agent) ||
    payload.agent.project !== project ||
    payload.agent.id !== write.id ||
    payload.agent.revision !== write.revision + 1
  ) {
    throw new Error("Spur returned an unexpected save acknowledgement.");
  }
  return payload.agent;
}
