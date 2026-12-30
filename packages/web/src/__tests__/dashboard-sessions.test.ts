import { afterEach, describe, expect, it, vi } from "vitest";
import {
  findLastUsedModel,
  mergeDashboardRows,
  readDashboardSessions,
  readLastUsedModel,
} from "@/lib/dashboard-sessions";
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
    const published: string[] = [];
    const result = await readDashboardSessions("api", "", "active", signal, {
      checkHistory: true,
      onPage: (page) => {
        published.push(page.sessions[0]!.id);
        expect(fetch).toHaveBeenCalledTimes(published.length);
      },
    });
    expect(result.sessions.map(({ id }) => id)).toEqual(["one", "two"]);
    expect(published).toEqual(["one", "two"]);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "/api/sessions?limit=100&project=api&checkHistory=1",
      "/api/sessions?limit=100&project=api&cursor=next",
    ]);
    expect(fetch.mock.calls.every(([, init]) => init?.signal === signal)).toBe(true);
  });

  it("keeps the newest receipt for a row moving between scopes", () => {
    const active = row("active");
    const closed = { ...row("closed", "first", 2), status: "completed" as const };
    expect(mergeDashboardRows([closed], [active, row("closed")])).toEqual([closed, active]);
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

describe("last used spawn model history", () => {
  it("reads past unrelated pages and stops at the newest retained model for the agent", async () => {
    const signal = new AbortController().signal;
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        page(
          [
            { ...row("claude"), agent: "claude", model: "other-agent" },
            { ...row("web"), project: "web", model: "other-project" },
            row("no-model"),
          ],
          "next",
        ),
      )
      .mockResolvedValueOnce(
        page(
          [
            { ...row("recent"), status: "completed", model: "latest" },
            { ...row("old"), createdAt: "2026-12-20T00:00:00.000Z", model: "old" },
          ],
          "older",
        ),
      );

    await expect(readLastUsedModel("api", "codex", signal)).resolves.toBe("latest");
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "/api/sessions?limit=100&project=api&scope=all",
      "/api/sessions?limit=100&project=api&scope=all&cursor=next",
    ]);
    expect(fetch.mock.calls.every(([, init]) => init?.signal === signal)).toBe(true);
  });

  it("uses creation time and the daemon's ID tiebreaker when reusing complete history", () => {
    expect(
      findLastUsedModel(
        [
          { ...row("b"), model: "other-tie" },
          { ...row("c"), createdAt: "2026-12-20T00:00:00.000Z", model: "old" },
          { ...row("a"), model: "latest" },
        ],
        "api",
        "codex",
      ),
    ).toBe("latest");
  });
});
