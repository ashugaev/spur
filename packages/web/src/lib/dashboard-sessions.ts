import { readApiErrorMessage } from "./json-payload";
import type { SpurSessionsResponse, SpurSessionView } from "./types";

export async function readDashboardSessions(
  project: string,
  search: string,
  scope: "active" | "history",
  signal: AbortSignal,
  failureMessage?: string,
): Promise<SpurSessionsResponse> {
  const params = new URLSearchParams();
  if (project || scope === "history") params.set("limit", "100");
  if (project) params.set("project", project);
  if (search) params.set("search", search);
  if (scope === "history") params.set("scope", scope);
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
        failureMessage
          ? await readApiErrorMessage(response, failureMessage)
          : `sessions ${response.status}`,
      );
    const page = (await response.json()) as SpurSessionsResponse;
    signal.throwIfAborted();
    first ??= page;
    if (page.lifecycleInstanceId !== first.lifecycleInstanceId) {
      throw new Error("Spur restarted during the session read");
    }
    for (const row of page.sessions) {
      const previous = sessions.get(row.id);
      if (!previous || row.lifecycle.revision >= previous.lifecycle.revision) {
        sessions.set(row.id, search ? { ...row, taskMatchQuery: search } : row);
      }
    }
    if (!page.nextCursor) return { ...first, sessions: [...sessions.values()], nextCursor: null };
    if (cursors.has(page.nextCursor)) throw new Error("Session list returned a repeated cursor");
    cursors.add(page.nextCursor);
    params.set("cursor", page.nextCursor);
  }
}

export async function readDashboardBoard(
  project: string,
  search: string,
  history: boolean,
  signal: AbortSignal,
  failureMessage?: string,
): Promise<SpurSessionsResponse> {
  const [active, closed] = await Promise.all([
    readDashboardSessions(project, search, "active", signal, failureMessage),
    history ? readDashboardSessions(project, search, "history", signal, failureMessage) : undefined,
  ]);
  if (!closed) return active;
  if (active.lifecycleInstanceId !== closed.lifecycleInstanceId) {
    throw new Error("Spur restarted during the session read");
  }
  const rows = new Map(closed.sessions.map((row) => [row.id, row]));
  for (const row of active.sessions) {
    const other = rows.get(row.id);
    if (!other || row.lifecycle.revision >= other.lifecycle.revision) rows.set(row.id, row);
  }
  return { ...active, sessions: [...rows.values()] };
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
