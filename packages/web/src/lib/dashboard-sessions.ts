import type { AgentName } from "./agents";
import { readApiErrorMessage } from "./json-payload";
import type { SpurSessionsResponse, SpurSessionView } from "./types";

export const PROJECTS_QUERY_KEY = ["dashboard-projects"] as const;

export async function readDashboardSessions(
  project: string,
  search: string,
  scope: "active" | "history" | "all",
  signal: AbortSignal,
  options?: {
    failureMessage?: string;
    onPage?: (page: SpurSessionsResponse) => void;
    stopAfterPage?: (page: SpurSessionsResponse) => boolean;
    checkHistory?: boolean;
  },
): Promise<SpurSessionsResponse> {
  const params = new URLSearchParams();
  if (project || scope !== "active") params.set("limit", "100");
  if (project) params.set("project", project);
  if (search) params.set("search", search);
  if (scope !== "active") params.set("scope", scope);
  if (options?.checkHistory) params.set("checkHistory", "1");
  const sessions = new Map<string, SpurSessionView>();
  const cursors = new Set<string>();
  let first: SpurSessionsResponse | undefined;
  for (;;) {
    const response = await fetch(`/api/sessions${params.size ? `?${params}` : ""}`, {
      headers: { "x-spur-session-summary": "1" },
      cache: "no-store",
      signal,
    });
    if (!response.ok)
      throw new Error(
        options?.failureMessage
          ? await readApiErrorMessage(response, options.failureMessage)
          : `sessions ${response.status}`,
      );
    const page = (await response.json()) as SpurSessionsResponse;
    signal.throwIfAborted();
    first ??= page;
    if (page.lifecycleInstanceId !== first.lifecycleInstanceId) {
      throw new Error("Spur restarted during the session read");
    }
    const rows = search
      ? page.sessions.map((row) => ({ ...row, taskMatchQuery: search }))
      : page.sessions;
    for (const row of rows) {
      const previous = sessions.get(row.id);
      if (!previous || row.lifecycle.revision >= previous.lifecycle.revision) {
        sessions.set(row.id, row);
      }
    }
    if (page.nextCursor && cursors.has(page.nextCursor))
      throw new Error("Session list returned a repeated cursor");
    options?.onPage?.({ ...page, sessions: rows });
    if (!page.nextCursor || options?.stopAfterPage?.(page))
      return { ...first, sessions: [...sessions.values()], nextCursor: page.nextCursor ?? null };
    cursors.add(page.nextCursor);
    params.set("cursor", page.nextCursor);
    params.delete("checkHistory");
  }
}

export function findLastUsedModel(
  sessions: readonly SpurSessionView[],
  project: string,
  agent: AgentName,
): string | undefined {
  let latest: SpurSessionView | undefined;
  for (const session of sessions) {
    if (
      session.project === project &&
      session.agent === agent &&
      session.model &&
      (!latest ||
        session.createdAt > latest.createdAt ||
        (session.createdAt === latest.createdAt && session.id < latest.id))
    ) {
      latest = session;
    }
  }
  return latest?.model;
}

export async function readLastUsedModel(project: string, agent: AgentName, signal: AbortSignal) {
  const snapshot = await readDashboardSessions(project, "", "all", signal, {
    // Summary pages are ordered by descending creation time with ID as the tiebreaker.
    stopAfterPage: (page) => findLastUsedModel(page.sessions, project, agent) !== undefined,
  });
  return findLastUsedModel(snapshot.sessions, project, agent) ?? null;
}

export function mergeDashboardRows(
  cached: readonly SpurSessionView[],
  incoming: readonly SpurSessionView[],
): SpurSessionView[] {
  const rows = new Map(cached.map((row) => [row.id, row]));
  for (const row of incoming) {
    const other = rows.get(row.id);
    if (!other || row.lifecycle.revision >= other.lifecycle.revision) rows.set(row.id, row);
  }
  return [...rows.values()];
}

export async function readDashboardResource<T>(path: string, signal: AbortSignal): Promise<T[]> {
  const response = await fetch(path, { signal });
  if (!response.ok)
    throw new Error(await readApiErrorMessage(response, `Request failed (${response.status})`));
  const payload: unknown = await response.json();
  if (!Array.isArray(payload)) throw new Error("Expected a list");
  return payload as T[];
}

export async function readDashboardSession(
  id: string,
  signal: AbortSignal,
): Promise<SpurSessionView | null> {
  const response = await fetch(`/api/sessions/${encodeURIComponent(id)}`, {
    signal,
    cache: "no-store",
  });
  if (response.status === 404) return null;
  if (!response.ok)
    throw new Error(await readApiErrorMessage(response, `session ${response.status}`));
  const row = (await response.json()) as SpurSessionView;
  if (row.id !== id) throw new Error("Unexpected session identity");
  return row;
}
