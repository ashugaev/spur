import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  ensureInstanceConfig: vi.fn(() => ({ configPath: "/tmp/task-status.yaml", initialized: false })),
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

async function run(...args: string[]) {
  const { createProgram } = await import("../../src/cli.js");
  await createProgram("/tmp/dist/cli.js").parseAsync([
    "node",
    "spur",
    "task-status",
    "--session",
    "api-1",
    ...args,
  ]);
}

describe("task-status CLI", () => {
  beforeEach(() => {
    vi.resetModules();
    getJsonMock.mockReset();
    postJsonMock.mockReset();
    stdout.mockReset();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("reads the task revision without requiring a launch identity", async () => {
    getJsonMock.mockResolvedValue({ revision: 3 });
    await run("--json");
    expect(getJsonMock).toHaveBeenCalledWith(
      "/tmp/dist/cli.js",
      "/sessions/api-1/task-status",
      "/tmp/task-status.yaml",
    );
    expect(stdout).toHaveBeenCalledWith(JSON.stringify({ revision: 3 }, null, 2));
    expect(postJsonMock).not.toHaveBeenCalled();
  });

  it("posts the retained revision with the process launch identity", async () => {
    vi.stubEnv("SPUR_AGENT_LAUNCH_ID", "launch-a");
    postJsonMock.mockResolvedValue({ revision: 3, state: "completed" });
    await run("completed", "--revision", "3", "--json");
    expect(postJsonMock).toHaveBeenCalledWith(
      "/tmp/dist/cli.js",
      "/sessions/api-1/task-status",
      { state: "completed", revision: 3, agentLaunchId: "launch-a" },
      "/tmp/task-status.yaml",
    );
  });

  it.each([
    { options: [] },
    { options: ["--revision", "-1"] },
    { options: ["--revision", "oops"] },
  ])("rejects a missing/invalid revision before sending $options", async ({ options }) => {
    vi.stubEnv("SPUR_AGENT_LAUNCH_ID", "launch-a");
    await expect(run("needs_input", ...options)).rejects.toThrow("revision");
    expect(postJsonMock).not.toHaveBeenCalled();
  });

  it.each([
    { options: [], error: "needs_input requires a question" },
    { options: ["--question", " "], error: "question must be" },
  ])("rejects a missing or blank question before sending $options", async ({ options, error }) => {
    vi.stubEnv("SPUR_AGENT_LAUNCH_ID", "launch-a");
    await expect(run("needs_input", "--revision", "3", ...options)).rejects.toThrow(error);
    expect(postJsonMock).not.toHaveBeenCalled();
  });

  it("posts a question with options and artifact-relative images", async () => {
    vi.stubEnv("SPUR_AGENT_LAUNCH_ID", "launch-a");
    vi.stubEnv("SPUR_SESSION_ARTIFACTS_DIR", "/tmp/artifacts/api-1");
    postJsonMock.mockResolvedValue({ revision: 3, state: "needs_input" });
    await run(
      "needs_input",
      "--revision",
      "3",
      "--question",
      "Ship it?",
      "--option",
      "Yes=yes",
      "--option",
      "Later",
      "--image",
      "/tmp/artifacts/api-1/shots/a.png",
    );
    expect(postJsonMock).toHaveBeenCalledWith(
      "/tmp/dist/cli.js",
      "/sessions/api-1/task-status",
      {
        state: "needs_input",
        revision: 3,
        agentLaunchId: "launch-a",
        questions: [
          {
            question: "Ship it?",
            options: [
              { text: "Yes", value: "yes" },
              { text: "Later", value: "Later" },
            ],
            images: ["shots/a.png"],
          },
        ],
      },
      "/tmp/task-status.yaml",
    );
  });

  it("binds each --option, --option-desc, --multi and --image to the preceding --question", async () => {
    vi.stubEnv("SPUR_AGENT_LAUNCH_ID", "launch-a");
    vi.stubEnv("SPUR_SESSION_ARTIFACTS_DIR", "/tmp/artifacts/api-1");
    postJsonMock.mockResolvedValue({ revision: 3, state: "needs_input" });
    await run(
      "needs_input",
      "--revision",
      "3",
      "--question",
      "Which targets?",
      "--multi",
      "--option",
      "Web=web",
      "--option-desc",
      "Next.js UI",
      "--option",
      "CLI=cli",
      "--question",
      "Ship it?",
      "--image",
      "/tmp/artifacts/api-1/b.png",
      "--option",
      "Yes",
    );
    expect(postJsonMock.mock.calls[0]?.[2]).toMatchObject({
      questions: [
        {
          question: "Which targets?",
          multiSelect: true,
          options: [
            { text: "Web", value: "web", description: "Next.js UI" },
            { text: "CLI", value: "cli" },
          ],
          images: [],
        },
        { question: "Ship it?", options: [{ text: "Yes", value: "Yes" }], images: ["b.png"] },
      ],
    });
  });

  it.each([
    [["--option", "Yes", "--question", "Q"], "--option follows a --question"],
    [["--image", "a.png", "--question", "Q"], "--image follows a --question"],
    [["--multi", "--question", "Q"], "--multi follows a --question"],
    [["--question", "Q", "--option-desc", "d"], "--option-desc follows an --option"],
    [
      ["--question", "A", "--option", "x", "--question", "B", "--option-desc", "d"],
      "--option-desc follows an --option",
    ],
    [
      ["--question", "Q", "--option", "x", "--option-desc", "d", "--option-desc", "e"],
      "--option-desc is given once",
    ],
  ])("rejects a misplaced flag %j", async (flags, message) => {
    vi.stubEnv("SPUR_AGENT_LAUNCH_ID", "launch-a");
    await expect(run("needs_input", "--revision", "3", ...flags)).rejects.toThrow(message);
    expect(postJsonMock).not.toHaveBeenCalled();
  });

  it("rejects an image outside the artifacts dir before sending", async () => {
    vi.stubEnv("SPUR_AGENT_LAUNCH_ID", "launch-a");
    vi.stubEnv("SPUR_SESSION_ARTIFACTS_DIR", "/tmp/artifacts/api-1");
    await expect(
      run("needs_input", "--revision", "3", "--question", "Q", "--image", "/tmp/elsewhere.png"),
    ).rejects.toThrow("SPUR_SESSION_ARTIFACTS_DIR");
    expect(postJsonMock).not.toHaveBeenCalled();
  });

  it("posts an interface approval request with its summary", async () => {
    vi.stubEnv("SPUR_AGENT_LAUNCH_ID", "launch-a");
    const directory = await mkdtemp(join(tmpdir(), "spur-interface-cli-"));
    const path = join(directory, "manifest.json");
    const manifest = { version: 1, repository: "owner/repo", baseBranch: "main", surfaces: [] };
    postJsonMock.mockResolvedValue({ revision: 3, state: "needs_input" });
    try {
      await writeFile(path, JSON.stringify(manifest));
      await run(
        "needs_input",
        "--revision",
        "3",
        "--question",
        "Adds spur answer",
        "--request-interface-approval",
        path,
      );
      expect(postJsonMock).toHaveBeenCalledWith(
        "/tmp/dist/cli.js",
        "/sessions/api-1/task-status",
        {
          state: "needs_input",
          revision: 3,
          agentLaunchId: "launch-a",
          questions: [{ question: "Adds spur answer", options: [], images: [] }],
          interfaceManifest: manifest,
        },
        "/tmp/task-status.yaml",
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects a question on a completed declaration", async () => {
    vi.stubEnv("SPUR_AGENT_LAUNCH_ID", "launch-a");
    await expect(run("completed", "--revision", "3", "--question", "Q")).rejects.toThrow(
      "needs_input",
    );
    expect(postJsonMock).not.toHaveBeenCalled();
  });
});
