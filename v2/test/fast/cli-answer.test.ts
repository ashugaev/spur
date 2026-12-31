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
  ensureInstanceConfig: vi.fn(() => ({ configPath: "/tmp/answer.yaml", initialized: false })),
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
  await createProgram("/tmp/dist/cli.js").parseAsync(["node", "spur", "answer", ...args]);
}

const question = {
  kind: "question",
  id: "req-1",
  askedAt: "2026-12-08T00:00:00.000Z",
  questions: [
    { question: "Ship it?", options: [{ text: "Yes", value: "yes" }], images: [] },
    {
      question: "Targets?",
      multiSelect: true,
      options: [
        { text: "Web", value: "web" },
        { text: "CLI", value: "cli" },
      ],
      images: [],
    },
  ],
  answers: [],
  current: 0,
};
const consent = {
  kind: "consent",
  id: "chal-1",
  summary: "Adds answer",
  surfaces: ["CLI spur answer"],
  manifestArtifact: "interface-manifest-g1.md",
  images: [],
};

describe("answer CLI", () => {
  beforeEach(() => {
    vi.resetModules();
    getJsonMock.mockReset();
    postJsonMock.mockReset();
    stdout.mockReset();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("posts the current request id with an option value", async () => {
    getJsonMock.mockResolvedValue({ id: "api-1", request: question });
    postJsonMock.mockResolvedValue({ ok: true });
    await run("--session", "api-1", "--option", "yes");
    expect(getJsonMock).toHaveBeenCalledWith(
      "/tmp/dist/cli.js",
      "/sessions/api-1",
      "/tmp/answer.yaml",
    );
    expect(postJsonMock).toHaveBeenCalledWith(
      "/tmp/dist/cli.js",
      "/sessions/api-1/answer",
      { requestId: "req-1", questionIndex: 0, value: "yes" },
      "/tmp/answer.yaml",
    );
    expect(stdout).toHaveBeenCalledWith("Answered question 1/2 for api-1\n");
    await expect(run("--session", "api-1", "--option", "yes", "--option", "no")).rejects.toThrow(
      "multi-select",
    );
  });

  it("posts the current question's index and every picked value of a multi-select", async () => {
    getJsonMock.mockResolvedValue({
      id: "api-1",
      request: { ...question, answers: [{ kind: "option", value: "yes" }], current: 1 },
    });
    postJsonMock.mockResolvedValue({ ok: true });
    await run("--session", "api-1", "--option", "web", "--option", "cli");
    expect(postJsonMock).toHaveBeenCalledWith(
      "/tmp/dist/cli.js",
      "/sessions/api-1/answer",
      { requestId: "req-1", questionIndex: 1, values: ["web", "cli"] },
      "/tmp/answer.yaml",
    );
  });

  it("posts free text and defaults the session to SPUR_SESSION", async () => {
    vi.stubEnv("SPUR_SESSION", "api-2");
    getJsonMock.mockResolvedValue({ id: "api-2", request: question });
    postJsonMock.mockResolvedValue({ ok: true });
    await run("ship", "tomorrow");
    expect(postJsonMock).toHaveBeenCalledWith(
      "/tmp/dist/cli.js",
      "/sessions/api-2/answer",
      { requestId: "req-1", questionIndex: 0, text: "ship tomorrow" },
      "/tmp/answer.yaml",
    );
  });

  it("fails without a pending question", async () => {
    getJsonMock.mockResolvedValue({ id: "api-1" });
    await expect(run("--session", "api-1", "yes")).rejects.toThrow("No pending question");
    expect(postJsonMock).not.toHaveBeenCalled();
  });

  it("answers a Claude menu by option label", async () => {
    getJsonMock.mockResolvedValue({
      id: "api-1",
      request: {
        kind: "menu",
        id: "toolu_1",
        question: "Deploy?",
        options: [
          { text: "Yes", index: 0 },
          { text: "No", index: 1 },
        ],
      },
    });
    postJsonMock.mockResolvedValue({ ok: true });
    await run("--session", "api-1", "--option", "No");
    expect(postJsonMock).toHaveBeenCalledWith(
      "/tmp/dist/cli.js",
      "/sessions/api-1/answer",
      { menuId: "toolu_1", optionIndex: 1 },
      "/tmp/answer.yaml",
    );
    await expect(run("--session", "api-1", "free text")).rejects.toThrow("--option");
  });

  it("approves or rejects interface consent like any other source", async () => {
    getJsonMock.mockResolvedValue({ id: "api-1", request: consent });
    postJsonMock.mockResolvedValue({ ok: true });
    await run("--session", "api-1", "--option", "approved");
    expect(postJsonMock).toHaveBeenCalledWith(
      "/tmp/dist/cli.js",
      "/sessions/api-1/answer",
      { challenge: "chal-1", decision: "approved" },
      "/tmp/answer.yaml",
    );
    await expect(run("--session", "api-1", "--option", "revoked")).rejects.toThrow(
      "approved or --option rejected",
    );
  });

  it("posts the approved decision with the supplied reviewed challenge", async () => {
    getJsonMock.mockResolvedValue({ id: "api-1", request: consent });
    postJsonMock.mockResolvedValue({ ok: true });
    await run("--session", "api-1", "--option", "approved", "--challenge", "chal-1");
    expect(postJsonMock).toHaveBeenCalledExactlyOnceWith(
      "/tmp/dist/cli.js",
      "/sessions/api-1/answer",
      { challenge: "chal-1", decision: "approved" },
      "/tmp/answer.yaml",
    );
    expect(stdout).toHaveBeenCalledWith("Answered consent for api-1\n");
  });

  it.each([
    ["replacement consent", { ...consent, id: "chal-2" }],
    ["no request", undefined],
    ["question with the same id", { ...question, id: "chal-1" }],
    ["menu with the same id", { kind: "menu", id: "chal-1", options: [] }],
  ])("refuses a reviewed challenge against %s without posting", async (_label, request) => {
    getJsonMock.mockResolvedValue({ id: "api-1", request });
    await expect(
      run("--session", "api-1", "--option", "approved", "--challenge", "chal-1"),
    ).rejects.toThrow("No pending interface approval for api-1 matches --challenge");
    expect(postJsonMock).not.toHaveBeenCalled();
    expect(stdout).not.toHaveBeenCalled();
  });

  it.each(["", " "])("refuses an empty challenge %j without looking up a request", async (id) => {
    await expect(
      run("--session", "api-1", "--option", "approved", "--challenge", id),
    ).rejects.toThrow("--challenge requires a nonempty interface approval challenge");
    expect(getJsonMock).not.toHaveBeenCalled();
    expect(postJsonMock).not.toHaveBeenCalled();
  });

  it("reports a daemon conflict after lookup without retrying or acknowledging approval", async () => {
    getJsonMock.mockResolvedValue({ id: "api-1", request: consent });
    const superseded = Object.assign(new Error("Interface approval challenge was superseded"), {
      statusCode: 409,
    });
    postJsonMock.mockRejectedValue(superseded);
    await expect(
      run("--session", "api-1", "--option", "approved", "--challenge", "chal-1"),
    ).rejects.toBe(superseded);
    expect(getJsonMock).toHaveBeenCalledTimes(1);
    expect(postJsonMock).toHaveBeenCalledExactlyOnceWith(
      "/tmp/dist/cli.js",
      "/sessions/api-1/answer",
      { challenge: "chal-1", decision: "approved" },
      "/tmp/answer.yaml",
    );
    expect(stdout).not.toHaveBeenCalled();
  });

  it("requires exactly one of text or --option", async () => {
    await expect(run("--session", "api-1")).rejects.toThrow("either text or --option");
    await expect(run("--session", "api-1", "x", "--option", "yes")).rejects.toThrow(
      "either text or --option",
    );
    expect(getJsonMock).not.toHaveBeenCalled();
  });
});
