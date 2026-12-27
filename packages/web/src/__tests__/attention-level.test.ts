import { describe, expect, it } from "vitest";
import {
  ATTENTION_ZONE_ORDER,
  ATTENTION_LANE_META,
  getAttentionLevel,
  isRestorable,
  toDashboardSession,
  type SpurSessionView,
} from "@/lib/types.js";

function baseView(overrides: Partial<SpurSessionView> = {}): SpurSessionView {
  return {
    id: "attention-session",
    project: "p",
    agent: "claude",
    prompt: "task",
    branch: "main",
    worktree: true,
    tmuxSession: "attention-session",
    status: "running",
    state: "working",
    createdAt: "2026-01-02T10:00:00.000Z",
    updatedAt: "2026-01-02T10:00:00.000Z",
    lastActivityAt: "2026-01-02T10:00:00.000Z",
    runtimeAlive: true,
    workspaceExists: true,
    worktreePath: "/tmp/attention-session",
    ...overrides,
  };
}

describe("getAttentionLevel", () => {
  it("separates completed live tasks from closed sessions", () => {
    expect(getAttentionLevel(toDashboardSession(baseView({ state: "completed" })))).toBe(
      "completed",
    );
    expect(
      getAttentionLevel(
        toDashboardSession(
          baseView({ state: "completed", status: "completed", runtimeAlive: false }),
        ),
      ),
    ).toBe("done");
    expect(ATTENTION_LANE_META.completed.label).toBe("Completed");
    expect(ATTENTION_LANE_META.done.label).toBe("Closed");
    expect(ATTENTION_ZONE_ORDER.indexOf("completed")).toBe(
      ATTENTION_ZONE_ORDER.indexOf("pending") + 1,
    );
  });

  it("keeps error and stopped evidence ahead of declared completion", () => {
    expect(
      getAttentionLevel(
        toDashboardSession(baseView({ state: "completed", error: "runtime error" })),
      ),
    ).toBe("error");
    expect(
      getAttentionLevel(toDashboardSession(baseView({ state: "completed", runtimeAlive: false }))),
    ).toBe("stopped");
  });
  it("puts a budget-limited session in the approval lane and allows restore", () => {
    const session = toDashboardSession(
      baseView({ status: "budget_limited", state: "budget_limited", runtimeAlive: false }),
    );
    expect(getAttentionLevel(session)).toBe("respond");
    expect(getAttentionLevel({ ...session, state: "error", error: "historical diagnostic" })).toBe(
      "respond",
    );
    expect(isRestorable(session)).toBe(true);
  });
  it("puts errored sessions in the error lane", () => {
    const session = toDashboardSession(
      baseView({
        status: "errored",
        state: "error",
        runtimeAlive: false,
        error: "Agent runtime exited unexpectedly.",
      }),
    );

    expect(getAttentionLevel(session)).toBe("error");
  });

  it.each(["stopped", "stale"] as const)(
    "keeps authoritative dead %s sessions with historical errors in Stopped",
    (state) => {
      const session = toDashboardSession(
        baseView({
          status: "stopped",
          state,
          runtimeAlive: false,
          error: "Session status detection failed: tmux probe aborted",
        }),
      );
      expect(getAttentionLevel(session)).toBe("stopped");
      expect(isRestorable(session)).toBe(true);
      expect(session.error).toBe("Session status detection failed: tmux probe aborted");
      expect(getAttentionLevel({ ...session, hasServiceIssues: true })).toBe("error");
      expect(getAttentionLevel({ ...session, runtimeAlive: true })).toBe("error");
      expect(getAttentionLevel({ ...session, state: "error" })).toBe("error");
    },
  );

  it.each(["stopped", "stale"] as const)(
    "keeps dead %s sessions with missing workspace in Respond unless errors remain",
    (state) => {
      const session = toDashboardSession(
        baseView({
          status: "stopped",
          state,
          runtimeAlive: false,
          workspaceExists: false,
        }),
      );
      expect(getAttentionLevel(session)).toBe("respond");
      expect(isRestorable(session)).toBe(false);
      expect(getAttentionLevel({ ...session, error: "historical diagnostic" })).toBe("error");
      expect(getAttentionLevel({ ...session, hasServiceIssues: true })).toBe("error");
      expect(getAttentionLevel({ ...session, status: "budget_limited" })).toBe("respond");
    },
  );

  it("puts stopped sessions with explicit errors in the error lane", () => {
    const session = toDashboardSession(
      baseView({
        status: "stopped",
        state: "error",
        runtimeAlive: false,
        error: "agent exited 1",
      }),
    );

    expect(getAttentionLevel(session)).toBe("error");
  });

  it("treats spawning sessions with missing workspace as working", () => {
    const session = toDashboardSession(
      baseView({
        status: "spawning",
        state: "working",
        runtimeAlive: false,
        workspaceExists: false,
      }),
    );

    expect(getAttentionLevel(session)).toBe("working");
  });

  it("treats running working sessions with missing workspace as needing response", () => {
    const session = toDashboardSession(
      baseView({
        status: "running",
        state: "working",
        workspaceExists: false,
      }),
    );

    expect(getAttentionLevel(session)).toBe("respond");
  });

  it("treats waiting sessions with a live shared workspace as pending", () => {
    const session = toDashboardSession(
      baseView({
        worktree: false,
        state: "waiting",
        workspaceExists: true,
      }),
    );

    expect(getAttentionLevel(session)).toBe("pending");
  });

  it("keeps spawning needs_input sessions in needs response", () => {
    const session = toDashboardSession(
      baseView({
        status: "spawning",
        state: "needs_input",
        runtimeAlive: false,
        workspaceExists: false,
      }),
    );

    expect(getAttentionLevel(session)).toBe("respond");
  });

  it("keeps needs_input separate from technical errors", () => {
    const session = toDashboardSession(
      baseView({
        status: "running",
        state: "needs_input",
      }),
    );

    expect(getAttentionLevel(session)).toBe("respond");
  });

  it("puts rate_limited sessions in the rate_limited lane", () => {
    const session = toDashboardSession(
      baseView({
        status: "running",
        state: "rate_limited",
      }),
    );

    expect(getAttentionLevel(session)).toBe("rate_limited");
  });

  it("lets hard error evidence outrank a rate_limited state", () => {
    const session = toDashboardSession(
      baseView({
        status: "errored",
        state: "rate_limited",
        error: "Agent runtime exited unexpectedly.",
      }),
    );

    expect(getAttentionLevel(session)).toBe("error");
  });

  it("puts a stale-parked session in the stopped lane and keeps it restorable", () => {
    const session = toDashboardSession(
      baseView({
        status: "stopped",
        state: "stale",
        runtimeAlive: false,
      }),
    );

    expect(getAttentionLevel(session)).toBe("stopped");
    expect(isRestorable(session)).toBe(true);
  });

  it("ranks the rate_limited zone directly under errors", () => {
    expect(ATTENTION_ZONE_ORDER.indexOf("rate_limited")).toBe(
      ATTENTION_ZONE_ORDER.indexOf("error") + 1,
    );
    expect(ATTENTION_ZONE_ORDER.indexOf("rate_limited")).toBeLessThan(
      ATTENTION_ZONE_ORDER.indexOf("respond"),
    );
  });
});

describe("toDashboardSession", () => {
  it("defaults running sidecars to an empty array", () => {
    expect(toDashboardSession(baseView()).runningSidecars).toEqual([]);
  });

  it("derives running sidecars from daemon names", () => {
    expect(
      toDashboardSession(baseView({ runningSidecarNames: ["isolated-ui"] })).runningSidecars,
    ).toEqual([{ name: "isolated-ui" }]);
  });

  it("uses ready sidecar URLs without tmux and ignores stale slot links", () => {
    expect(
      toDashboardSession(
        baseView({
          runningSidecarNames: ["isolated-ui", "worker"],
          sidecars: [
            {
              name: "isolated-ui",
              alive: true,
              tmuxSession: "ui",
              url: "https://ui.example.com/",
              ageSeconds: 7,
              ageWarn: false,
            },
            {
              name: "detached",
              alive: false,
              tmuxSession: "detached",
              url: "https://detached.example.com/",
            },
          ],
          slots: {
            links: [
              { label: "isolated-ui", url: "http://127.0.0.1:5625/" },
              { label: "tracker", url: "https://tracker.example.com/TASK-1" },
            ],
          },
        }),
      ).runningSidecars,
    ).toEqual([
      { name: "isolated-ui", url: "https://ui.example.com/", ageSeconds: 7, ageWarn: false },
      { name: "worker" },
      { name: "detached", url: "https://detached.example.com/" },
    ]);
  });

  it("preserves ordinary sidecar-labelled slots without treating them as ready", () => {
    const links = [{ label: "isolated-ui", url: "https://stale.example.com/" }];
    const session = toDashboardSession(
      baseView({ runningSidecarNames: ["isolated-ui"], slots: { links } }),
    );
    expect(session.runningSidecars).toEqual([{ name: "isolated-ui" }]);
    expect(session.links).toEqual(links);
  });
});
