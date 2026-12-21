import { afterEach, describe, expect, it, vi } from "vitest";
import { readDashboardBoard, readDashboardSessions } from "@/lib/dashboard-sessions";
import type { SpurSessionView } from "@/lib/types";

function row(id: string, instanceId = "first", revision = 0): SpurSessionView {
  return {
    id,
    lifecycle: { instanceId, revision, operation: null },
    project: "api",
    agent: "codex",
    prompt: "Test",
    branch: "feature/test",
    worktree: true,
    tmuxSession: id,
    status: "stopped",
    state: "stopped",
    createdAt: "2026-12-21T00:00:00.000Z",
    updatedAt: "2026-12-21T00:00:00.000Z",
    lastActivityAt: "2026-12-21T00:00:00.000Z",
    runtimeAlive: false,
    workspaceExists: true,
    worktreePath: "/tmp/test",
  };
}

function page(
  sessions: SpurSessionView[],
  nextCursor: string | null,
  lifecycleInstanceId = "first",
) {
  return new Response(JSON.stringify({ sessions, nextCursor, lifecycleInstanceId }));
}

afterEach(() => vi.restoreAllMocks());

describe("dashboard session traversal", () => {
  it("starts within the requested project and follows the same scope to the last page", async () => {
    const signal = new AbortController().signal;
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(page([row("one")], "next"))
      .mockResolvedValueOnce(page([row("two")], null));
    const result = await readDashboardBoard("api", "", false, signal);
    expect(result.sessions.map(({ id }) => id)).toEqual(["one", "two"]);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "/api/sessions?limit=100&project=api",
      "/api/sessions?limit=100&project=api&cursor=next",
    ]);
    expect(fetch.mock.calls.every(([, init]) => init?.signal === signal)).toBe(true);
  });

  it("loads Closed separately and uses the newest receipt for a row moving between scopes", async () => {
    const active = row("active");
    const closed = { ...row("closed", "first", 2), status: "completed" as const };
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(page([active, row("closed")], null))
      .mockResolvedValueOnce(page([closed], null));
    const result = await readDashboardBoard("api", "", true, new AbortController().signal);
    expect(result.sessions).toEqual(expect.arrayContaining([active, closed]));
    expect(result.sessions).toHaveLength(2);
    expect(fetch.mock.calls[1]?.[0]).toBe("/api/sessions?limit=100&project=api&scope=history");
  });

  it("rejects pages straddling a daemon restart", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(page([row("one")], "next"))
      .mockResolvedValueOnce(page([row("two", "second")], null, "second"));
    await expect(
      readDashboardSessions("api", "", "active", new AbortController().signal),
    ).rejects.toThrow("Spur restarted during the session read");
  });
});
