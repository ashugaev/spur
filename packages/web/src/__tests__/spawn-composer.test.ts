import { describe, expect, it } from "vitest";
import {
  buildDeskSpawnPayload,
  buildRespawnSessionPayload,
  buildSpawnSessionPayload,
  type SpawnPayloadFields,
} from "@/lib/spawn-payload";

function composer(overrides: Partial<SpawnPayloadFields>): SpawnPayloadFields {
  return {
    agent: "claude",
    attachments: [],
    branch: "",
    defaultBranch: "",
    model: null,
    mode: null,
    planMode: false,
    projectId: "api",
    prompt: "  Fix auth  ",
    selfDestruct: false,
    selfDestructConditions: "",
    steps: [],
    trackerUrl: null,
    workspaceMode: "worktree",
    preflightBatchId: null,
    authAccountId: null,
    ...overrides,
  };
}

describe("spawn composer payload builders", () => {
  it("builds spawn payload with only enabled optional fields", () => {
    expect(
      buildSpawnSessionPayload(
        composer({
          branch: "?*:",
          model: null,
          steps: [{ id: 1, value: " " }],
        }),
      ),
    ).toEqual({
      projectId: "api",
      prompt: "Fix auth",
      agent: "claude",
      overrides: { worktree: true },
    });
  });

  it("builds full spawn payload with normalized branch and overrides", () => {
    expect(
      buildSpawnSessionPayload(
        composer({
          attachments: [
            { file: new File(["x"], "bad name.png"), preview: "data:image/png;base64,abc" },
          ],
          branch: "Feature: Auth!",
          defaultBranch: " main ",
          model: "opus",
          mode: "manager",
          planMode: true,
          selfDestruct: true,
          selfDestructConditions: " after tests ",
          steps: [
            { id: 1, value: " research " },
            { id: 2, value: "" },
          ],
          trackerUrl: "https://example.com/issues/42",
          workspaceMode: "worktree",
          authAccountId: "acc-work",
        }),
      ),
    ).toEqual({
      projectId: "api",
      prompt: "Fix auth",
      agent: "claude",
      model: "opus",
      mode: "manager",
      authAccountId: "acc-work",
      attachments: [{ name: "bad_name.png", data: "abc" }],
      branch: "Feature-Auth!",
      planMode: true,
      selfDestruct: { enabled: true, conditions: "after tests" },
      slots: { links: [{ label: "tracker", url: "https://example.com/issues/42" }] },
      overrides: { worktree: true, defaultBranch: "main" },
    });
  });

  it("keeps a git-valid branch verbatim in the spawn payload", () => {
    expect(buildSpawnSessionPayload(composer({ branch: "claude-PROJ-5542" })).branch).toBe(
      "claude-PROJ-5542",
    );
    expect(buildSpawnSessionPayload(composer({ branch: "feature/PROJ_123" })).branch).toBe(
      "feature/PROJ_123",
    );
  });

  it("builds respawn payload without agent unless changed", () => {
    expect(
      buildRespawnSessionPayload(
        {
          agent: "codex",
          attachments: [],
          model: "gpt-5.5",
          prompt: "  Fix auth  ",
          startupAttachmentIds: ["img-1"],
        },
        "claude",
        true,
      ),
    ).toEqual({
      prompt: "Fix auth",
      startupAttachmentIds: ["img-1"],
      forceKillSource: true,
      agent: "codex",
      model: "gpt-5.5",
    });
  });

  it("builds desk payload with fixed session context and selected model", () => {
    expect(
      buildDeskSpawnPayload(
        {
          agent: "cursor",
          attachments: [],
          branch: "helper/auth",
          model: "auto",
          planMode: true,
          prompt: "  Fix auth  ",
          steps: [{ id: 1, value: " test " }],
        },
        { id: "api-a1", projectId: "api", worktree: true },
      ),
    ).toEqual({
      projectId: "api",
      prompt: "Fix auth",
      agent: "cursor",
      model: "auto",
      reuseWorkspaceSessionId: "api-a1",
      overrides: { worktree: true },
      branch: "helper/auth",
      planMode: true,
    });
  });

  it.each([
    { planMode: false, prompt: "Draft", expectedSteps: ["first", "last"] },
    { planMode: false, prompt: "  ", expectedSteps: undefined },
    { planMode: true, prompt: "Draft", expectedSteps: undefined },
  ])(
    "gates ordered follow-ups for fresh and Desk spawn when plan is $planMode and task is '$prompt'",
    ({ planMode, prompt, expectedSteps }) => {
      const drafts = composer({
        planMode,
        prompt,
        steps: [
          { id: 10, value: " first " },
          { id: 5, value: "  " },
          { id: 4, value: "last" },
        ],
      });
      expect(buildSpawnSessionPayload(drafts).steps).toEqual(expectedSteps);
      expect(
        buildDeskSpawnPayload(drafts, { id: "source", projectId: "api", worktree: true }).steps,
      ).toEqual(expectedSteps);
    },
  );
});
