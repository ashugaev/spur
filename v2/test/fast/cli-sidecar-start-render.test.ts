import { describe, expect, it } from "vitest";
import { _renderSidecarStartMessageForTests as renderSidecarStartMessage } from "../../src/cli.js";
import type { SidecarStartView } from "../../src/types.js";

function startView(configRejected?: SidecarStartView["configRejected"]): SidecarStartView {
  return {
    lifecycle: { instanceId: "test-instance", revision: 0, operation: null },
    id: "api-1",
    project: "api",
    agent: "claude",
    prompt: "hello",
    branch: "api-1",
    worktree: true,
    worktreePath: "/tmp/spur-worktrees/api/api-1",
    tmuxSession: "api-1",
    launchCommand: "",
    status: "running",
    state: "waiting",
    runtimeAlive: true,
    workspaceExists: true,
    createdAt: "2026-04-15T00:00:00.000Z",
    updatedAt: "2026-04-15T00:00:00.000Z",
    lastActivityAt: "2026-04-15T00:00:00.000Z",
    artifacts: [],
    services: [],
    sidecars: [],
    ...(configRejected ? { configRejected } : {}),
  } satisfies SidecarStartView;
}

describe("renderSidecarStartMessage", () => {
  it("prints only Started without a rejection", () => {
    expect(renderSidecarStartMessage("ui", startView())).toBe("Started sidecar ui for api-1.");
  });

  it("names the rejected config and the config in effect", () => {
    const message = renderSidecarStartMessage(
      "ui",
      startView({
        path: "/tmp/spur-worktrees/api/api-1/spur.yaml",
        error: "projects.api.sidecars.ui.autoStart must be a boolean",
      }),
    );

    expect(message.split("\n")).toEqual([
      "Started sidecar ui for api-1.",
      "Config /tmp/spur-worktrees/api/api-1/spur.yaml: projects.api.sidecars.ui.autoStart must be a boolean. Daemon project config is in effect.",
    ]);
  });

  it("names a missing project id the same way", () => {
    const message = renderSidecarStartMessage(
      "ui",
      startView({ path: "/w/spur.yaml", error: "does not define projects.api" }),
    );

    expect(message).toContain(
      "Config /w/spur.yaml: does not define projects.api. Daemon project config is in effect.",
    );
  });
});
