import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as RuntimeTmuxModule from "../../src/runtime-tmux.js";

const getJsonMock = vi.fn();
const postJsonMock = vi.fn();
const stdout = vi.fn();

vi.mock("../../src/client.js", () => ({
  connectProjectConfig: vi.fn(),
  disconnectProjectConfig: vi.fn(),
  getJson: getJsonMock,
  postJson: postJsonMock,
  listProjects: vi.fn(),
  postPreflight: vi.fn(),
  restartDaemonIfRunning: vi.fn(),
  stopDaemonIfRunning: vi.fn(),
}));
vi.mock("../../src/config.js", () => ({
  defaultVoiceModelPath: vi.fn(),
  createProjectConfigScaffold: vi.fn(),
  ensureInstanceConfig: vi.fn(() => ({ configPath: "/tmp/todo-hold.yaml", initialized: false })),
  findProjectConfigPath: vi.fn(),
  loadConfig: vi.fn(() => ({ tmux: { socketName: "spur-test" } })),
  loadProjectConfig: vi.fn(),
  writeProjectConfigScaffold: vi.fn(),
}));
vi.mock("../../src/io.js", () => ({ writeStderr: vi.fn(), writeStdout: stdout }));
vi.mock("../../src/runtime-tmux.js", async (importOriginal) => ({
  ...(await importOriginal<typeof RuntimeTmuxModule>()),
  setTmuxSocketName: vi.fn(),
  sidecarTmuxSession: vi.fn(),
  withTmuxSocketArgs: (args: string[]) => args,
}));

async function hold(...args: string[]) {
  const { createProgram } = await import("../../src/cli.js");
  await createProgram("/tmp/dist/cli.js").parseAsync([
    "node",
    "spur",
    "todo",
    "hold",
    "item-1",
    "--session",
    "api-1",
    "--reason",
    "waiting",
    "--json",
    ...args,
  ]);
}

describe("todo hold CLI wait flags", () => {
  beforeEach(() => {
    vi.resetModules();
    postJsonMock.mockReset();
    stdout.mockReset();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("posts waitFor", async () => {
    postJsonMock.mockResolvedValue({ items: [] });
    await hold("--wait-pr", "https://github.com/o/r/pull/5", "--wait-session", "s-2");
    expect(postJsonMock).toHaveBeenCalledWith(
      "/tmp/dist/cli.js",
      "/sessions/api-1/todo",
      {
        action: "hold",
        itemId: "item-1",
        reason: "waiting",
        blocker: "external",
        waitFor: [
          { kind: "pr", url: "https://github.com/o/r/pull/5" },
          { kind: "session", sessionId: "s-2" },
        ],
      },
      "/tmp/todo-hold.yaml",
    );
  });

  it("omits waitFor without wait flags", async () => {
    postJsonMock.mockResolvedValue({ items: [] });
    await hold();
    expect(postJsonMock.mock.calls[0]?.[2]).toEqual({
      action: "hold",
      itemId: "item-1",
      reason: "waiting",
      blocker: "external",
    });
  });

  it("rejects wait flags with --human-action", async () => {
    await expect(hold("--human-action", "approve", "--wait-session", "s-2")).rejects.toThrow(
      "--human-action",
    );
    expect(postJsonMock).not.toHaveBeenCalled();
  });
});
