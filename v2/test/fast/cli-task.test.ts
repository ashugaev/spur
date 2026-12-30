import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type * as RuntimeTmuxModule from "../../src/runtime-tmux.js";
import { createTempDir } from "../helpers/common.js";

const getJsonMock = vi.fn();
const postJsonMock = vi.fn();
const putJsonMock = vi.fn();
const patchJsonMock = vi.fn();
const writeStdoutMock = vi.fn();

vi.mock("../../src/client.js", () => ({
  connectProjectConfig: vi.fn(),
  disconnectProjectConfig: vi.fn(),
  getJson: getJsonMock,
  listProjects: vi.fn(),
  patchJson: patchJsonMock,
  postJson: postJsonMock,
  postPreflight: vi.fn(),
  putJson: putJsonMock,
  restartDaemonIfRunning: vi.fn(),
  stopDaemonIfRunning: vi.fn(),
}));

vi.mock("../../src/config.js", () => ({
  defaultVoiceModelPath: vi.fn(),
  createProjectConfigScaffold: vi.fn(),
  ensureInstanceConfig: vi.fn(() => ({ configPath: "/tmp/spur.yaml", initialized: false })),
  findProjectConfigPath: vi.fn(),
  loadConfig: vi.fn(() => ({ tmux: { socketName: "spur-test" } })),
  loadProjectConfig: vi.fn(),
  writeProjectConfigScaffold: vi.fn(),
}));

vi.mock("../../src/io.js", () => ({
  writeStderr: vi.fn(),
  writeStdout: writeStdoutMock,
}));

vi.mock("../../src/runtime-tmux.js", async (importOriginal) => ({
  TmuxProbeUnknownError: (await importOriginal<typeof RuntimeTmuxModule>()).TmuxProbeUnknownError,
  setTmuxSocketName: vi.fn(),
  sidecarTmuxSession: vi.fn((id: string, name: string) => `${id}--${name}`),
  withTmuxSocketArgs: vi.fn((args: string[]) => args),
}));

async function run(args: string[]): Promise<void> {
  const { createProgram } = await import("../../src/cli.js");
  await createProgram("/tmp/dist/cli.js").parseAsync(["node", "spur", ...args]);
}

const ENTRY = "/tmp/dist/cli.js";
const CONFIG = "/tmp/spur.yaml";
const task = (overrides: Record<string, unknown> = {}) => ({
  task: {
    project: "api",
    id: "7",
    revision: 3,
    title: "Fix",
    status: "review",
    priority: "high",
    paused: false,
    ...overrides,
  },
});
const output = () => writeStdoutMock.mock.calls.map(([text]) => String(text)).join("\n");

describe("task CLI", { timeout: 30_000 }, () => {
  const savedProject = process.env["SPUR_PROJECT"];
  beforeEach(() => {
    vi.resetModules();
    for (const mock of [getJsonMock, postJsonMock, patchJsonMock, putJsonMock, writeStdoutMock])
      mock.mockReset();
    delete process.env["SPUR_PROJECT"];
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    if (savedProject === undefined) delete process.env["SPUR_PROJECT"];
    else process.env["SPUR_PROJECT"] = savedProject;
  });

  it("uses task and author defaults for journal notes and queries", async () => {
    vi.stubEnv("SPUR_TASK", "7");
    vi.stubEnv("SPUR_SESSION", "api-author");
    postJsonMock.mockResolvedValue({ entry: { seq: 1 } });
    await run(["task", "note", "Record", "this", "--project", "api"]);
    expect(postJsonMock).toHaveBeenCalledWith(
      ENTRY,
      "/tasks/api/7/journal",
      { text: "Record this", sessionId: "api-author" },
      CONFIG,
    );
    expect(output()).toContain("api/7 journal #1");
    getJsonMock.mockResolvedValue({ entries: [], nextAfter: 2 });
    await run(["task", "journal", "--project", "api", "--after", "1", "--limit", "2"]);
    expect(getJsonMock).toHaveBeenCalledWith(ENTRY, "/tasks/api/7/journal?after=1&limit=2", CONFIG);
  });

  it("writes knowledge at the revision read when --revision is omitted", async () => {
    vi.stubEnv("SPUR_SESSION", undefined);
    const file = join(await createTempDir("spur-cli-knowledge-"), "knowledge.md");
    await writeFile(file, "content\n");
    getJsonMock.mockResolvedValue({ revision: 2 });
    putJsonMock.mockResolvedValue({ project: "api", taskId: "7", revision: 3 });
    await run(["task", "knowledge", "set", "--project", "api", "--task", "7", "--file", file]);
    expect(getJsonMock).toHaveBeenCalledWith(ENTRY, "/tasks/api/7/knowledge", CONFIG);
    expect(putJsonMock).toHaveBeenCalledWith(
      ENTRY,
      "/tasks/api/7/knowledge",
      { expectedRevision: 2, content: "content\n" },
      CONFIG,
    );
    expect(output()).toContain("api/7 knowledge rev 3");
  });

  it("requires task selection and resolves done through the configured final statuses", async () => {
    vi.stubEnv("SPUR_TASK", undefined);
    await expect(run(["task", "done", "--project", "api"])).rejects.toThrow("Pass --task");
    vi.stubEnv("SPUR_TASK", "7");
    getJsonMock.mockResolvedValueOnce({ finalStatuses: ["closed", "done"] });
    await expect(run(["task", "done", "--project", "api"])).rejects.toThrow(
      "Several final statuses",
    );
    getJsonMock.mockResolvedValueOnce({ finalStatuses: ["closed", "done"] });
    await expect(run(["task", "done", "--project", "api", "--to", "review"])).rejects.toThrow(
      "Status review is not final",
    );
    getJsonMock.mockResolvedValueOnce({ finalStatuses: ["done"] }).mockResolvedValueOnce(task());
    postJsonMock.mockResolvedValue(task({ status: "done", revision: 4 }));
    await run(["task", "done", "--project", "api"]);
    expect(postJsonMock).toHaveBeenCalledExactlyOnceWith(
      ENTRY,
      "/tasks/api/7/status",
      { expectedRevision: 3, status: "done" },
      CONFIG,
    );
  });

  it("creates with parsed links, repeatable flags and the SPUR_PROJECT fallback", async () => {
    process.env["SPUR_PROJECT"] = "api";
    postJsonMock.mockResolvedValue(task({ id: "1", revision: 1, status: "backlog" }));
    await run([
      "task",
      "create",
      "--title",
      "Fix login",
      "--description",
      "d",
      "--priority",
      "high",
      "--link",
      "pr=https://example.com/pull/1",
      "--link",
      "branch=feature/x",
      "--assign",
      "claude",
      "--depends-on",
      "2",
      "--depends-on",
      "3",
      "--paused",
    ]);
    expect(postJsonMock).toHaveBeenCalledWith(
      ENTRY,
      "/tasks",
      {
        project: "api",
        title: "Fix login",
        description: "d",
        priority: "high",
        links: [
          { kind: "pr", url: "https://example.com/pull/1" },
          { kind: "branch", name: "feature/x" },
        ],
        assignedAgent: "claude",
        dependsOn: ["2", "3"],
        paused: true,
      },
      CONFIG,
    );
    expect(output()).toContain("api/1 backlog rev 1");
  });

  it("errors before any request without a project or with a bad link", async () => {
    await expect(run(["task", "create", "--title", "x"])).rejects.toThrow("--project");
    await expect(
      run(["task", "create", "--title", "x", "--project", "api", "--link", "oops"]),
    ).rejects.toThrow("--link");
    await expect(
      run(["task", "create", "--title", "x", "--project", "api", "--link", "wiki=https://x"]),
    ).rejects.toThrow("kind");
    expect(postJsonMock).not.toHaveBeenCalled();
    expect(getJsonMock).not.toHaveBeenCalled();
  });

  it("status without --revision reads the task then posts the fetched revision", async () => {
    getJsonMock.mockResolvedValue(task({ revision: 4 }));
    postJsonMock.mockResolvedValue(task({ revision: 5, status: "done" }));
    await run(["task", "status", "7", "done", "--project", "api"]);
    expect(getJsonMock).toHaveBeenCalledWith(ENTRY, "/tasks/api/7", CONFIG);
    expect(postJsonMock).toHaveBeenCalledWith(
      ENTRY,
      "/tasks/api/7/status",
      { expectedRevision: 4, status: "done" },
      CONFIG,
    );
    expect(output()).toContain("api/7 done rev 5");

    getJsonMock.mockClear();
    await run(["task", "status", "7", "done", "--project", "api", "--revision", "9", "--json"]);
    expect(getJsonMock).not.toHaveBeenCalled();
    expect(postJsonMock).toHaveBeenLastCalledWith(
      ENTRY,
      "/tasks/api/7/status",
      { expectedRevision: 9, status: "done" },
      CONFIG,
    );
    await expect(
      run(["task", "status", "7", "done", "--project", "api", "--revision", "x"]),
    ).rejects.toThrow("--revision");
  });

  it("update maps flags to the patch body and rejects exclusive or missing flags", async () => {
    patchJsonMock.mockResolvedValue(task());
    await run([
      "task",
      "update",
      "7",
      "--project",
      "api",
      "--revision",
      "3",
      "--title",
      "New",
      "--clear-links",
      "--unassign",
      "--clear-depends-on",
      "--resume",
      "--priority",
      "low",
    ]);
    expect(patchJsonMock).toHaveBeenCalledWith(
      ENTRY,
      "/tasks/api/7",
      {
        expectedRevision: 3,
        title: "New",
        priority: "low",
        links: [],
        assignedAgent: null,
        dependsOn: [],
        paused: false,
      },
      CONFIG,
    );
    patchJsonMock.mockClear();
    for (const [first, second] of [
      [["--link", "url=https://x.y"], ["--clear-links"]],
      [["--assign", "a"], ["--unassign"]],
      [["--depends-on", "1"], ["--clear-depends-on"]],
      [["--pause"], ["--resume"]],
    ] as const) {
      await expect(
        run(["task", "update", "7", "--project", "api", ...first, ...second]),
      ).rejects.toThrow("cannot be used together");
    }
    await expect(run(["task", "update", "7", "--project", "api"])).rejects.toThrow("field flag");
    expect(patchJsonMock).not.toHaveBeenCalled();
    expect(getJsonMock).not.toHaveBeenCalled();
  });

  it("update without --revision reads the current revision first", async () => {
    getJsonMock.mockResolvedValue(task({ revision: 6 }));
    patchJsonMock.mockResolvedValue(task({ revision: 7 }));
    await run(["task", "update", "7", "--project", "api", "--pause"]);
    expect(patchJsonMock).toHaveBeenCalledWith(
      ENTRY,
      "/tasks/api/7",
      { expectedRevision: 6, paused: true },
      CONFIG,
    );
  });

  it("lists with limit and cursor and prints the next cursor", async () => {
    getJsonMock.mockResolvedValue({
      tasks: [
        task().task,
        task({ id: "6", status: "todo", priority: "normal", paused: true }).task,
      ],
      nextCursor: "Ng",
    });
    await run(["task", "list", "--project", "api", "--limit", "2", "--cursor", "Nw"]);
    expect(getJsonMock).toHaveBeenCalledWith(ENTRY, "/tasks?project=api&limit=2&cursor=Nw", CONFIG);
    expect(output().split("\n")).toEqual([
      "7  review  high  Fix",
      "6  todo  normal  paused  Fix",
      "next: Ng",
    ]);
  });

  it("shows one task", async () => {
    getJsonMock.mockResolvedValue(task());
    await run(["task", "show", "7", "--project", "api"]);
    expect(getJsonMock).toHaveBeenCalledWith(ENTRY, "/tasks/api/7", CONFIG);
    expect(output()).toBe("api/7 review rev 3");
  });

  it("rejects noncanonical task ids before issuing a request", async () => {
    for (const args of [
      ["show", "statuses"],
      ["status", "..", "done"],
      ["update", "007", "--title", "Fix"],
    ]) {
      await expect(run(["task", ...args, "--project", "api", "--json"])).rejects.toThrow(
        "Invalid task id",
      );
    }
    expect(getJsonMock).not.toHaveBeenCalled();
    expect(postJsonMock).not.toHaveBeenCalled();
    expect(patchJsonMock).not.toHaveBeenCalled();
  });

  const set = {
    project: "api",
    custom: false,
    revision: 0,
    statuses: [
      { id: "todo", name: "To do", order: 1 },
      { id: "done", name: "Done", color: "#22aa55", order: 2 },
    ],
    initialStatus: "todo",
    finalStatuses: ["done"],
  };

  it("lists statuses with the custom or default header", async () => {
    getJsonMock.mockResolvedValue(set);
    await run(["task", "statuses", "list", "--project", "api"]);
    expect(getJsonMock).toHaveBeenCalledWith(ENTRY, "/tasks/api/statuses", CONFIG);
    expect(output().split("\n")).toEqual([
      "default",
      "1 todo To do initial",
      "2 done Done #22aa55 final",
    ]);
  });

  it("statuses set builds order from position, parses colors and fetches the revision", async () => {
    getJsonMock.mockResolvedValue({ ...set, custom: true, revision: 2 });
    postJsonMock.mockResolvedValue({ ...set, custom: true, revision: 3 });
    await run([
      "task",
      "statuses",
      "set",
      "--project",
      "api",
      "--status",
      "todo=To do, then more",
      "--status",
      "done=Done,#22aa55",
      "--initial",
      "todo",
      "--final",
      "done",
    ]);
    expect(postJsonMock).toHaveBeenCalledWith(
      ENTRY,
      "/tasks/api/statuses",
      {
        expectedRevision: 2,
        statuses: [
          { id: "todo", name: "To do, then more", order: 1 },
          { id: "done", name: "Done", color: "#22aa55", order: 2 },
        ],
        initialStatus: "todo",
        finalStatuses: ["done"],
      },
      CONFIG,
    );
    expect(output().split("\n")[0]).toBe("custom");
  });

  it("statuses set errors before any request on a malformed or missing flag", async () => {
    await expect(
      run([
        "task",
        "statuses",
        "set",
        "--project",
        "api",
        "--status",
        "todo",
        "--initial",
        "todo",
        "--final",
        "todo",
      ]),
    ).rejects.toThrow("--status");
    await expect(
      run(["task", "statuses", "set", "--project", "api", "--status", "a=A", "--initial", "a"]),
    ).rejects.toThrow();
    expect(postJsonMock).not.toHaveBeenCalled();
    expect(getJsonMock).not.toHaveBeenCalled();
  });
});
