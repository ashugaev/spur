import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type * as RuntimeTmuxModule from "../../src/runtime-tmux.js";
import { createTempDir } from "../helpers/common.js";

const getJsonMock = vi.fn();
const postJsonMock = vi.fn();
const putJsonMock = vi.fn();
const patchJsonMock = vi.fn();
const deleteJsonMock = vi.fn();
const writeStdoutMock = vi.fn();

vi.mock("../../src/client.js", () => ({
  connectProjectConfig: vi.fn(),
  deleteJson: deleteJsonMock,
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
    for (const mock of [
      getJsonMock,
      postJsonMock,
      patchJsonMock,
      putJsonMock,
      deleteJsonMock,
      writeStdoutMock,
    ])
      mock.mockReset();
    delete process.env["SPUR_PROJECT"];
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    if (savedProject === undefined) delete process.env["SPUR_PROJECT"];
    else process.env["SPUR_PROJECT"] = savedProject;
  });

  it("archives at the read revision and sends explicit retention and cleanup options", async () => {
    getJsonMock.mockResolvedValue(task());
    patchJsonMock.mockResolvedValue(task({ status: "done", archivedAt: "2026-01-01T00:00:00Z" }));
    await run(["task", "archive", "7", "--project", "api"]);
    expect(patchJsonMock).toHaveBeenLastCalledWith(
      ENTRY,
      "/tasks/api/7/retention",
      { expectedRevision: 3, archived: true },
      CONFIG,
    );
    expect(output()).toContain("Archived: 2026-01-01T00:00:00Z");
    await run(["task", "retention", "7", "--project", "api", "--days", "30", "--revision", "5"]);
    expect(patchJsonMock).toHaveBeenLastCalledWith(
      ENTRY,
      "/tasks/api/7/retention",
      { expectedRevision: 5, retentionDays: 30 },
      CONFIG,
    );
    await run(["task", "retention", "7", "--project", "api", "--keep", "--revision", "6"]);
    expect(patchJsonMock).toHaveBeenLastCalledWith(
      ENTRY,
      "/tasks/api/7/retention",
      { expectedRevision: 6, retentionDays: null },
      CONFIG,
    );
    await expect(
      run(["task", "retention", "7", "--project", "api", "--days", "0"]),
    ).rejects.toThrow("--days");
    const token = "a".repeat(64);
    postJsonMock.mockResolvedValue({
      token,
      candidates: [],
      candidateBytes: 0,
      skipped: [],
      more: false,
    });
    await run(["task", "cleanup", "7", "--project", "api"]);
    expect(postJsonMock).toHaveBeenLastCalledWith(ENTRY, "/tasks/api/7/cleanup", {}, CONFIG);
    expect(output()).toContain(`Apply: --apply ${token}`);
    postJsonMock.mockResolvedValue({
      removed: [],
      removedBytes: 0,
      skipped: [],
      errors: [],
      more: false,
    });
    await run(["task", "cleanup", "7", "--project", "api", "--apply", token, "--json"]);
    expect(postJsonMock).toHaveBeenLastCalledWith(
      ENTRY,
      "/tasks/api/7/cleanup",
      { apply: token },
      CONFIG,
    );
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
    expect(output()).toBe("api/7 review rev 3\nUnarchived\nAutomatic history expiry off");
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

  const agent = (overrides: Record<string, unknown> = {}) => ({
    project: "api",
    id: "dev",
    revision: 2,
    name: "Dev",
    runtime: "claude",
    prompt: "Work",
    readOnly: false,
    maxCopies: 1,
    onDone: [],
    ...overrides,
  });

  it("agents set sends the whole definition at the fetched revision, 0 when absent", async () => {
    getJsonMock.mockResolvedValueOnce({ project: "api", agents: [] });
    putJsonMock.mockResolvedValue({ agent: agent({ revision: 1 }) });
    await run([
      "task",
      "agents",
      "set",
      "dev",
      "--project",
      "api",
      "--runtime",
      "codex",
      "--prompt",
      "Do {{taskId}}",
      "--model",
      "gpt-x",
      "--mode",
      "manager",
      "--read-only",
      "--max-copies",
      "3",
      "--on-done",
      "in_progress=review",
      "--on-done",
      "review=done",
    ]);
    expect(getJsonMock).toHaveBeenCalledWith(ENTRY, "/tasks/api/agents", CONFIG);
    expect(putJsonMock).toHaveBeenCalledWith(
      ENTRY,
      "/tasks/api/agents/dev",
      {
        expectedRevision: 0,
        name: "dev",
        runtime: "codex",
        model: "gpt-x",
        mode: "manager",
        prompt: "Do {{taskId}}",
        readOnly: true,
        maxCopies: 3,
        onDone: [
          { from: "in_progress", to: "review" },
          { from: "review", to: "done" },
        ],
      },
      CONFIG,
    );
    expect(output()).toContain("api/dev rev 1");

    getJsonMock.mockResolvedValueOnce({ project: "api", agents: [agent()] });
    const file = join(await createTempDir("spur-cli-agent-"), "prompt.md");
    await writeFile(file, "From file\n");
    await run([
      "task",
      "agents",
      "set",
      "dev",
      "--project",
      "api",
      "--runtime",
      "claude",
      "--prompt-file",
      file,
      "--name",
      "Developer",
    ]);
    expect(putJsonMock).toHaveBeenLastCalledWith(
      ENTRY,
      "/tasks/api/agents/dev",
      {
        expectedRevision: 2,
        name: "Developer",
        runtime: "claude",
        prompt: "From file\n",
        readOnly: false,
        onDone: [],
      },
      CONFIG,
    );
    await run([
      "task",
      "agents",
      "set",
      "dev",
      "--project",
      "api",
      "--runtime",
      "claude",
      "--prompt",
      "p",
      "--revision",
      "7",
    ]);
    expect(getJsonMock).toHaveBeenCalledTimes(2);
    expect(putJsonMock.mock.lastCall?.[2]).toMatchObject({ expectedRevision: 7 });
  });

  it("agents set rejects prompt flag misuse and malformed rules before any request", async () => {
    const base = ["task", "agents", "set", "dev", "--project", "api", "--runtime", "claude"];
    await expect(run(base)).rejects.toThrow("Pass exactly one of --prompt or --prompt-file");
    await expect(run([...base, "--prompt", "a", "--prompt-file", "-"])).rejects.toThrow(
      "Pass exactly one of --prompt or --prompt-file",
    );
    await expect(run([...base, "--prompt", "a", "--on-done", "review"])).rejects.toThrow(
      "--on-done must be <from>=<to>",
    );
    await expect(run([...base, "--prompt", "a", "--on-done", "=done"])).rejects.toThrow(
      "--on-done must be <from>=<to>",
    );
    await expect(run([...base, "--prompt", "a", "--max-copies", "two"])).rejects.toThrow(
      "--max-copies",
    );
    expect(getJsonMock).not.toHaveBeenCalled();
    expect(putJsonMock).not.toHaveBeenCalled();
  });

  it("agents list, show and delete read the documented routes", async () => {
    getJsonMock.mockResolvedValueOnce({
      project: "api",
      agents: [agent({ readOnly: true }), agent({ id: "qa", runtime: "codex", name: "QA" })],
    });
    await run(["task", "agents", "list", "--project", "api"]);
    expect(output()).toBe("dev  claude  copies 1  read-only  Dev\nqa  codex  copies 1  QA");
    writeStdoutMock.mockReset();
    getJsonMock.mockResolvedValueOnce({
      agent: agent({ model: "m", onDone: [{ from: "in_progress", to: "review" }] }),
    });
    await run(["task", "agents", "show", "dev", "--project", "api"]);
    expect(getJsonMock).toHaveBeenLastCalledWith(ENTRY, "/tasks/api/agents/dev", CONFIG);
    expect(output()).toContain("on done in_progress -> review");
    getJsonMock.mockResolvedValueOnce({ agent: agent() });
    deleteJsonMock.mockResolvedValue({ project: "api", id: "dev", deleted: true });
    await run(["task", "agents", "delete", "dev", "--project", "api"]);
    expect(deleteJsonMock).toHaveBeenCalledWith(
      ENTRY,
      "/tasks/api/agents/dev?expectedRevision=2",
      CONFIG,
    );
    expect(output()).toContain("api/dev deleted");
  });

  it("task run posts the agent and idempotency key and prints the run and session", async () => {
    postJsonMock.mockResolvedValue({
      run: { project: "api", taskId: "7", runId: "r-1" },
      session: { id: "api-s1" },
    });
    await run(["task", "run", "7", "--project", "api", "--agent", "dev"]);
    expect(postJsonMock).toHaveBeenCalledWith(ENTRY, "/tasks/api/7/runs", { agent: "dev" }, CONFIG);
    expect(output()).toBe("api/7 run r-1 session api-s1");
    await run([
      "task",
      "run",
      "7",
      "--project",
      "api",
      "--agent",
      "dev",
      "--idempotency-key",
      "k1",
    ]);
    expect(postJsonMock).toHaveBeenLastCalledWith(
      ENTRY,
      "/tasks/api/7/runs",
      { agent: "dev", idempotencyKey: "k1" },
      CONFIG,
    );
    await expect(run(["task", "run", "x7", "--project", "api", "--agent", "dev"])).rejects.toThrow(
      "Invalid task id",
    );
  });

  it("sets a queue policy at the current revision and refuses malformed JSON", async () => {
    const file = join(await createTempDir("spur-cli-queue-"), "policy.json");
    const policy = {
      order: "oldest",
      rules: [
        {
          id: "iteration",
          statuses: ["backlog"],
          agents: ["dev"],
          trigger: { kind: "interval", intervalSeconds: 60 },
        },
      ],
    };
    await writeFile(file, JSON.stringify(policy));
    getJsonMock.mockResolvedValue({ policy: { revision: 4 }, activation: null });
    putJsonMock.mockResolvedValue({ policy: { revision: 5 } });
    await run(["task", "queue", "set", "--project", "api", "--file", file]);
    expect(getJsonMock).toHaveBeenCalledExactlyOnceWith(ENTRY, "/tasks/api/queue/policy", CONFIG);
    expect(putJsonMock).toHaveBeenCalledExactlyOnceWith(
      ENTRY,
      "/tasks/api/queue/policy",
      { ...policy, expectedRevision: 4 },
      CONFIG,
    );
    expect(output()).toContain("Queue policy rev 5 in shadow");

    await writeFile(file, "[");
    putJsonMock.mockClear();
    await expect(run(["task", "queue", "set", "--project", "api", "--file", file])).rejects.toThrow(
      "Queue policy must be valid JSON",
    );
    expect(putJsonMock).not.toHaveBeenCalled();
  });

  it("previews and activates the exact revision with explicit attestation", async () => {
    vi.stubEnv("SPUR_PROJECT", "api");
    postJsonMock.mockResolvedValueOnce({
      revision: 4,
      previewId: "fixture-preview",
      selectedNext: null,
    });
    await run(["task", "queue", "preview", "--revision", "4"]);
    expect(postJsonMock).toHaveBeenLastCalledWith(
      ENTRY,
      "/tasks/api/queue/preview",
      { expectedRevision: 4 },
      CONFIG,
    );
    expect(output()).toContain("Queue policy rev 4 preview fixture-preview");
    const activation = [
      "task",
      "queue",
      "activate",
      "--revision",
      "4",
      "--preview",
      "fixture-preview",
    ];
    postJsonMock.mockResolvedValue({ revision: 4, epoch: 1 });
    await run([...activation, "--attest-trusted-control-plane"]);
    expect(postJsonMock).toHaveBeenLastCalledWith(
      ENTRY,
      "/tasks/api/queue/activate",
      { expectedRevision: 4, previewId: "fixture-preview", trustedControlPlaneAttested: true },
      CONFIG,
    );
    await run(activation);
    expect(postJsonMock).toHaveBeenLastCalledWith(
      ENTRY,
      "/tasks/api/queue/activate",
      { expectedRevision: 4, previewId: "fixture-preview", trustedControlPlaneAttested: false },
      CONFIG,
    );
    await run(["task", "queue", "disable", "--revision", "4"]);
    expect(postJsonMock).toHaveBeenLastCalledWith(
      ENTRY,
      "/tasks/api/queue/disable",
      { expectedRevision: 4 },
      CONFIG,
    );
  });

  it("shows queue blockers, assignment and next activation without changing task status", async () => {
    getJsonMock.mockResolvedValue({
      rows: [
        {
          taskId: "7",
          status: "backlog",
          assignee: { kind: "member", id: "operator" },
          position: 1,
          state: "waiting_for_operator",
          reason: "operator",
          nextAt: Date.parse("2026-12-31T08:03:00Z"),
        },
      ],
      selectedNext: null,
      nextCursor: "next-page",
    });
    await run(["task", "queue", "list", "--project", "api", "--limit", "1", "--cursor", "last/+"]);
    expect(getJsonMock).toHaveBeenCalledExactlyOnceWith(
      ENTRY,
      "/tasks/api/queue?limit=1&cursor=last%2F%2B",
      CONFIG,
    );
    expect(output()).toContain("#1 task 7 backlog");
    expect(output()).toContain("assignee member:operator");
    expect(output()).toContain("waiting_for_operator (operator)");
    expect(output()).toContain("2026-12-31T08:03:00.000Z");
    expect(output()).toContain("next: next-page");
    expect(putJsonMock).not.toHaveBeenCalled();
    expect(postJsonMock).not.toHaveBeenCalled();
  });

  it.each([
    ["raise", "queue-order", { promoted: true }],
    ["clear", "queue-order", { promoted: false }],
    ["enroll", "queue-enrollment", { enrolled: true }],
    ["unenroll", "queue-enrollment", { enrolled: false }],
  ] as const)("routes task queue %s with a task revision", async (verb, route, fields) => {
    vi.stubEnv("SPUR_TASK", "7");
    getJsonMock.mockResolvedValue(task());
    putJsonMock.mockResolvedValue({ taskId: "7", revision: 4, ...fields });
    await run(["task", "queue", verb, "--project", "api"]);
    expect(getJsonMock).toHaveBeenCalledExactlyOnceWith(ENTRY, "/tasks/api/7", CONFIG);
    expect(putJsonMock).toHaveBeenCalledExactlyOnceWith(
      ENTRY,
      `/tasks/api/7/${route}`,
      { ...fields, expectedRevision: 3 },
      CONFIG,
    );
  });

  it("assigns and clears one member, then lists the authenticated member's tasks", async () => {
    await expect(
      run(["task", "assign", "7", "--project", "api", "--agent", "dev", "--member", "operator"]),
    ).rejects.toThrow("Pass exactly one");
    expect(putJsonMock).not.toHaveBeenCalled();
    putJsonMock.mockResolvedValueOnce(task({ assignee: { kind: "member", id: "operator" } }));
    await run([
      "task",
      "assign",
      "7",
      "--project",
      "api",
      "--member",
      "operator",
      "--revision",
      "3",
    ]);
    expect(putJsonMock).toHaveBeenLastCalledWith(
      ENTRY,
      "/tasks/api/7/assignee",
      { expectedRevision: 3, assignee: { kind: "member", id: "operator" } },
      CONFIG,
    );
    expect(output()).toContain("member:operator");
    putJsonMock.mockResolvedValueOnce(task({ assignee: null }));
    await run(["task", "assign", "--task", "7", "--project", "api", "--clear", "--revision", "4"]);
    expect(putJsonMock).toHaveBeenLastCalledWith(
      ENTRY,
      "/tasks/api/7/assignee",
      { expectedRevision: 4, assignee: null },
      CONFIG,
    );
    expect(getJsonMock).not.toHaveBeenCalled();
    getJsonMock.mockResolvedValueOnce({ tasks: [task().task] });
    await run(["task", "mine", "--project", "api", "--limit", "3", "--json"]);
    expect(getJsonMock).toHaveBeenCalledExactlyOnceWith(
      ENTRY,
      "/tasks/api/assigned-to-me?limit=3",
      CONFIG,
    );
    expect(output()).toContain('"tasks"');
  });
});
