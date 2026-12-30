"use client";

import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AgentDefinitionRequestError,
  readAgentDefinitions,
  writeAgentDefinition,
  type AgentDefinition,
  type AgentDefinitionWrite,
} from "@/lib/agent-definitions-client";

type RequestIdentity = { token: symbol; id: string; kind: AgentDefinitionWrite["kind"] };
type Recovery = RequestIdentity & {
  phase: "recovery";
  reason: "conflict" | "unconfirmed";
  fresh: boolean;
  checking: boolean;
  readFailed: boolean;
};
type ProjectWrite = (RequestIdentity & { phase: "writing" }) | Recovery;

function replaceRow(rows: AgentDefinition[], id: string, agent: AgentDefinition | null) {
  const rest = rows.filter((row) => row.id !== id);
  if (!agent) return rest;
  const index = rest.findIndex((row) => row.id > id);
  if (index < 0) return [...rest, agent];
  return [...rest.slice(0, index), agent, ...rest.slice(index)];
}

export function useAgentDefinitionWrites(project: string) {
  const client = useQueryClient();
  const definitionsKey = ["agent-definitions", project] as const;
  const writeKey = ["agent-definition-write", project] as const;
  const { data: write } = useQuery<ProjectWrite | null>({
    queryKey: writeKey,
    queryFn: skipToken,
    initialData: null,
    enabled: false,
    // Keep the request or recovery gate if its originating route unmounts.
    gcTime: Infinity,
  });
  const currentWrite = () => client.getQueryData<ProjectWrite | null>(writeKey);
  const owned = (identity: RequestIdentity) => currentWrite()?.token === identity.token;
  const queryFn = ({ signal }: { signal: AbortSignal }) => readAgentDefinitions(project, signal);
  const definitions = useQuery({
    queryKey: definitionsKey,
    queryFn,
    enabled: Boolean(project) && !write,
    retry: false,
  });

  async function refresh(): Promise<AgentDefinition[] | null> {
    const current = currentWrite();
    if (current?.phase !== "recovery" || current.checking) return null;
    const check = { ...current, checking: true, fresh: false, readFailed: false };
    client.setQueryData(writeKey, check);
    let latest: AgentDefinition[] | null = null;
    try {
      latest = await client.fetchQuery({
        queryKey: definitionsKey,
        queryFn,
        staleTime: 0,
        retry: false,
      });
    } catch {
      // Keep writes blocked until an authoritative read succeeds.
    }
    if (!owned(check)) return null;
    client.setQueryData(writeKey, {
      ...check,
      checking: false,
      fresh: latest !== null,
      readFailed: latest === null,
    });
    return latest;
  }

  function finishReview(token: symbol) {
    const current = currentWrite();
    if (
      current?.phase !== "recovery" ||
      current.token !== token ||
      !current.fresh ||
      current.checking ||
      client.getQueryData(definitionsKey) === undefined
    )
      return false;
    client.setQueryData(writeKey, null);
    return true;
  }

  async function submit(request: AgentDefinitionWrite) {
    if (currentWrite()) return { kind: "blocked" } as const;
    const identity = { token: Symbol(), id: request.id, kind: request.kind };
    client.setQueryData<ProjectWrite>(writeKey, { ...identity, phase: "writing" });
    await client.cancelQueries({ queryKey: definitionsKey, exact: true });
    const previous = client
      .getQueryData<AgentDefinition[]>(definitionsKey)
      ?.find((row) => row.id === request.id);
    const projectRow = (agent: AgentDefinition | null) =>
      client.setQueryData<AgentDefinition[]>(
        definitionsKey,
        (rows) => rows && replaceRow(rows, request.id, agent),
      );

    projectRow(
      request.kind === "save"
        ? { ...request.input, id: request.id, revision: request.revision }
        : null,
    );
    try {
      const agent = await writeAgentDefinition(project, request);
      if (!owned(identity)) return { kind: "blocked" } as const;
      projectRow(agent);
      client.setQueryData(writeKey, null);
      return { kind: "saved", agent } as const;
    } catch (error) {
      if (!owned(identity)) return { kind: "blocked" } as const;
      if (
        error instanceof AgentDefinitionRequestError &&
        error.status >= 400 &&
        error.status < 500 &&
        error.status !== 408
      ) {
        projectRow(previous ?? null);
        if (error.status !== 409 && !(error.status === 404 && request.kind === "delete")) {
          client.setQueryData(writeKey, null);
          return { kind: "rejected", message: error.message } as const;
        }
      }
      const reason =
        error instanceof AgentDefinitionRequestError &&
        (error.status === 409 || (error.status === 404 && request.kind === "delete"))
          ? "conflict"
          : "unconfirmed";
      client.setQueryData<Recovery>(writeKey, {
        ...identity,
        phase: "recovery",
        reason,
        fresh: false,
        checking: false,
        readFailed: false,
      });
      if (reason === "unconfirmed" && !(await refresh()) && owned(identity)) {
        projectRow(previous ?? null);
      }
      return { kind: "recovery" } as const;
    }
  }

  return {
    definitions,
    write,
    isLocked: () => Boolean(currentWrite()),
    submit,
    refresh,
    finishReview,
  };
}
