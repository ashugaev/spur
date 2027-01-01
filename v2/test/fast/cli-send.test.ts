import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as RuntimeTmuxModule from "../../src/runtime-tmux.js";
import type { SessionView } from "../../src/types.js";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
const getJsonMock = vi.fn();
const postJsonMock = vi.fn();
const writeStdoutMock = vi.fn();
const writeStderrMock = vi.fn();
const setTmuxSocketNameMock = vi.fn();

vi.mock("../../src/client.js", () => ({
  connectProjectConfig: vi.fn(),
  disconnectProjectConfig: vi.fn(),
  getJson: getJsonMock,
  listProjects: vi.fn(),
  postJson: postJsonMock,
  postPreflight: vi.fn(),
  restartDaemonIfRunning: vi.fn(),
  stopDaemonIfRunning: vi.fn(),
}));

vi.mock("../../src/config.js", () => ({
  defaultVoiceModelPath: vi.fn(),
  createProjectConfigScaffold: vi.fn(),
  ensureInstanceConfig: vi.fn(() => ({
    configPath: "/tmp/spur.yaml",
    initialized: false,
  })),
  findProjectConfigPath: vi.fn(),
  loadConfig: vi.fn(() => ({
    tmux: { socketName: "spur-test" },
  })),
  loadProjectConfig: vi.fn(),
  writeProjectConfigScaffold: vi.fn(),
}));

vi.mock("../../src/io.js", () => ({
  writeStderr: writeStderrMock,
  writeStdout: writeStdoutMock,
}));

vi.mock("../../src/runtime-tmux.js", async (importOriginal) => ({
  TmuxProbeUnknownError: (await importOriginal<typeof RuntimeTmuxModule>()).TmuxProbeUnknownError,
  setTmuxSocketName: setTmuxSocketNameMock,
  sidecarTmuxSession: vi.fn((id: string, name: string) => `${id}--${name}`),
  withTmuxSocketArgs: vi.fn((args: string[]) => args),
}));

async function parseSend(args: string[]): Promise<void> {
  const { createProgram } = await import("../../src/cli.js");
  await createProgram("/tmp/dist/cli.js").parseAsync(["node", "spur", ...args]);
}

function baseSession(overrides: Partial<SessionView> = {}): SessionView {
  return {
    lifecycle: { instanceId: "test-instance", revision: 0, operation: null },
    id: "api-1",
    project: "api",
    agent: "claude",
    prompt: "ship it",
    branch: "api-1",
    worktree: true,
    worktreePath: "/tmp/spur-worktrees/api/api-1",
    tmuxSession: "api-1",
    launchCommand: "claude --dangerously-skip-permissions",
    status: "running",
    state: "waiting",
    runtimeAlive: true,
    workspaceExists: true,
    createdAt: "2026-06-15T10:00:00.000Z",
    updatedAt: "2026-06-15T10:00:00.000Z",
    lastActivityAt: "2026-06-15T10:00:00.000Z",
    artifacts: [],
    services: [],
    sidecars: [],
    ...overrides,
  };
}

function outputText(): string {
  return writeStdoutMock.mock.calls.map((call) => String(call[0])).join("\n");
}

describe("send CLI", () => {
  beforeEach(() => {
    vi.resetModules();
    getJsonMock.mockReset();
    postJsonMock.mockReset();
    writeStdoutMock.mockReset();
    writeStderrMock.mockReset();
    setTmuxSocketNameMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(["queued", "unknown"] as const)(
    "retains %s evidence in a nonzero JSON send error",
    async (kind) => {
      postJsonMock.mockRejectedValue(
        Object.assign(new Error("late response failure"), { sendOutcome: { kind } }),
      );
      const previousExitCode = process.exitCode;
      try {
        const { run } = await import("../../src/cli.js");
        await run(["node", "/tmp/dist/cli.js", "send", "api-1", "once", "--json"]);
        expect(process.exitCode).toBe(1);
        expect(writeStderrMock).toHaveBeenCalledWith(
          `${JSON.stringify({ error: "late response failure", sendOutcome: { kind } })}\n`,
        );
        expect(postJsonMock).toHaveBeenCalledTimes(1);
      } finally {
        process.exitCode = previousExitCode;
      }
    },
  );

  it("prints the queued line with the exact pending count for N=1 (A1 shape)", async () => {
    postJsonMock.mockResolvedValue(
      baseSession({ queuedMessages: { messages: ["hello"], awaitingPrompt: false } }),
    );

    await parseSend(["send", "api-1", "hello"]);

    expect(outputText()).toContain("Queued message for api-1 (1 pending).");
    expect(outputText()).not.toContain("Held behind");
  });

  it.each([false, true])(
    "reports ordinary send confirmation only with confirmed=%s",
    async (confirmed) => {
      postJsonMock.mockResolvedValue(
        baseSession({ sendOutcome: { kind: "sent", interrupted: false, confirmed } }),
      );
      await parseSend(["send", "api-1", "hello"]);
      expect(outputText().includes("Delivered")).toBe(confirmed);
      expect(outputText().includes("not confirmed")).toBe(!confirmed);
    },
  );

  it("reports ordinary queued outcome without inventing a no-interrupt reason", async () => {
    postJsonMock.mockResolvedValue(
      baseSession({
        sendOutcome: { kind: "queued" },
        queuedMessages: { messages: ["hello"], awaitingPrompt: true },
      }),
    );
    await parseSend(["send", "api-1", "hello"]);
    expect(outputText()).toContain("Queued message for api-1 (1 pending).");
    expect(outputText()).not.toContain("at the head");
  });

  it("replaces an empty receipt only after matching durable admission", async () => {
    const dir = await mkdtemp(join(tmpdir(), "spur-held-send-"));
    const marker = join(dir, "owner-notification.json");
    const message = "Review receipts in /receipts/1779";
    const holdForConsent = "code-1779-1";
    const receipt = { sessionId: "api-1", queued: true, holdForConsent };
    const send = () =>
      parseSend([
        "send",
        "api-1",
        message,
        "--hold-for-consent",
        holdForConsent,
        "--receipt-file",
        marker,
        "--json",
      ]);
    try {
      await writeFile(marker, "");
      postJsonMock.mockRejectedValueOnce(new Error("request rejected"));
      await expect(send()).rejects.toThrow("request rejected");
      for (const invalid of [
        null,
        baseSession(),
        { ...receipt, holdForConsent: "old" },
        { ...receipt, sessionId: "old" },
      ]) {
        postJsonMock.mockResolvedValueOnce(invalid);
        await expect(send()).rejects.toThrow("Held send receipt did not match");
        expect(await readFile(marker, "utf8")).toBe("");
      }
      await rm(marker);
      await mkdir(marker);
      postJsonMock.mockResolvedValue(receipt);
      await expect(send()).rejects.toThrow();
      await rm(marker, { recursive: true });
      await send();
      expect(JSON.parse(outputText())).toEqual(receipt);
      expect(JSON.parse(await readFile(marker, "utf8"))).toEqual({ ...receipt, message });
      expect(postJsonMock).toHaveBeenLastCalledWith(
        "/tmp/dist/cli.js",
        "/sessions/api-1/send-held",
        { message, holdForConsent },
        "/tmp/spur.yaml",
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ["--receipt-file", "owner.json"],
    ["--hold-for-consent", "key", "--interrupt"],
    ["--hold-for-consent", "key", "--force-quota"],
  ])("rejects incompatible held send options %s before posting", async (...flags) => {
    await expect(parseSend(["send", "api-1", "hello", ...flags])).rejects.toThrow();
    expect(postJsonMock).not.toHaveBeenCalled();
  });

  const holdAt = "2026-03-18T10:05:00.000Z";

  it("advises inspection while preserving historical failure text during unresolved input", async () => {
    postJsonMock.mockResolvedValue(
      baseSession({
        submitInputUnknown: true,
        submitUnconfirmedAt: holdAt,
        submitFailedMessage: { message: "previous prompt", at: holdAt },
        queuedMessages: { messages: ["hello"], awaitingPrompt: true },
      }),
    );

    await parseSend(["send", "api-1", "hello"]);

    const text = outputText();
    expect(text).toContain("Delivery is unconfirmed; inspect the session");
    expect(text).toContain('Agent did not confirm: "previous prompt".');
    expect(text).not.toMatch(/Submit prompt|Retry or dismiss/);
  });

  const typedHold = (): SessionView =>
    baseSession({
      queuedMessages: { messages: ["hello"], awaitingPrompt: true },
      submitUnconfirmedAt: holdAt,
      queuedMessageTyped: { message: "x", typedAt: holdAt },
    });
  const uncertainHoldLine =
    "Delivery is unconfirmed; inspect the session before sending or submitting input again.";

  it("prints the typed hold line after the queued line when a send is held", async () => {
    postJsonMock.mockResolvedValue(typedHold());

    await parseSend(["send", "api-1", "hello"]);

    const text = outputText();
    expect(text).toContain("Queued message for api-1 (1 pending).");
    expect(text).toContain(
      `Held behind an unconfirmed message typed at ${holdAt}; press Submit prompt in the web view to submit it.`,
    );
    expect(text.indexOf("Queued message")).toBeLessThan(text.indexOf("Held behind"));
  });

  it("ends the hold line with a period and no Submit prompt hint when the runtime is down", async () => {
    postJsonMock.mockResolvedValue({ ...typedHold(), runtimeAlive: false });

    await parseSend(["send", "api-1", "hello"]);

    const text = outputText();
    expect(text).toContain(`Held behind an unconfirmed message typed at ${holdAt}.`);
    expect(text).not.toContain("Submit prompt");
  });

  it("does not offer recovery when the daemon marks a matching typed hold uncertain", async () => {
    postJsonMock.mockResolvedValue({
      ...typedHold(),
      submitInputUnknown: true,
      submitFailedMessage: { message: "separate history", at: holdAt },
    });

    await parseSend(["send", "api-1", "hello"]);

    expect(outputText()).toContain(uncertainHoldLine);
    expect(outputText()).not.toContain("Submit prompt");
    expect(outputText()).not.toContain("Retry or dismiss");
  });

  it("reports request confirmation even while a separate input hold is present", async () => {
    postJsonMock.mockResolvedValue({
      ...typedHold(),
      sendOutcome: { kind: "sent", interrupted: false, confirmed: true },
    });

    await parseSend(["send", "api-1", "hello"]);

    expect(outputText()).toContain("Delivered message to api-1 without interrupting.");
    expect(outputText()).toContain(`Held behind an unconfirmed message typed at ${holdAt}`);
  });

  it("prints generic advice when no typed marker confirms the cause of the hold", async () => {
    postJsonMock.mockResolvedValue(
      baseSession({
        queuedMessages: { messages: ["hello"], awaitingPrompt: true },
        submitUnconfirmedAt: holdAt,
      }),
    );

    await parseSend(["send", "api-1", "hello"]);

    expect(outputText()).toContain(uncertainHoldLine);
    expect(outputText()).not.toContain("Submit prompt");
    expect(outputText()).not.toContain("Retry/Dismiss");
  });

  it("keeps overdue ambiguous holds generic", async () => {
    const overdueAt = new Date(Date.now() - 11 * 60_000).toISOString();
    postJsonMock.mockResolvedValue(
      baseSession({
        state: "needs_input",
        queuedMessages: { messages: ["hello"], awaitingPrompt: true },
        submitUnconfirmedAt: overdueAt,
      }),
    );

    await parseSend(["send", "api-1", "hello"]);

    expect(outputText()).toContain(uncertainHoldLine);
    expect(outputText()).not.toContain("Submit prompt");
  });

  it("does not infer the hold cause from an older typed marker", async () => {
    postJsonMock.mockResolvedValue(
      baseSession({
        queuedMessages: { messages: ["hello"], awaitingPrompt: true },
        submitUnconfirmedAt: holdAt,
        queuedMessageTyped: { message: "x", typedAt: "2026-03-18T10:00:00.000Z" },
        submitFailedMessage: { message: "separate history", at: "2026-03-18T09:00:00.000Z" },
      }),
    );

    await parseSend(["send", "api-1", "hello"]);

    expect(outputText()).toContain(uncertainHoldLine);
    expect(outputText()).not.toContain("Submit prompt");
    expect(outputText()).not.toContain("Retry or dismiss");
  });

  it("does not offer an older failure as the recovery action for an unknown send", async () => {
    postJsonMock.mockResolvedValue(
      baseSession({
        sendOutcome: { kind: "unknown" },
        submitFailedMessage: { message: "older failure", at: holdAt },
      }),
    );
    await parseSend(["send", "api-1", "hello"]);
    expect(outputText()).toContain("Message confirmation unavailable");
    expect(outputText()).not.toContain("older failure");
    expect(outputText()).not.toContain("Retry or dismiss");
  });

  it.each(["x", "separate history"])(
    "only offers historical recovery for text distinct from the placed hold (%s)",
    async (message) => {
      postJsonMock.mockResolvedValue({
        ...typedHold(),
        submitFailedMessage: { message, at: new Date(0).toISOString() },
      });
      await parseSend(["send", "api-1", "hello"]);
      const text = outputText();
      expect(text).toContain("Submit prompt");
      if (message === "x") expect(text).not.toContain("Retry or dismiss");
      else expect(text).toContain("Retry or dismiss");
    },
  );

  it("keeps --json output equal to the raw SessionView while the queue is held", async () => {
    const response = typedHold();
    postJsonMock.mockResolvedValue(response);

    await parseSend(["send", "api-1", "hello", "--json"]);

    expect(JSON.parse(outputText())).toEqual(response);
    expect(outputText()).not.toContain("Held behind");
  });

  it("prints the queued line with the exact pending count for N=2 (A1)", async () => {
    postJsonMock.mockResolvedValue(
      baseSession({ queuedMessages: { messages: ["hello", "world"], awaitingPrompt: false } }),
    );

    await parseSend(["send", "api-1", "hello"]);

    expect(outputText()).toContain("Queued message for api-1 (2 pending).");
  });

  it("does not infer native confirmation when queuedMessages is absent (A2)", async () => {
    postJsonMock.mockResolvedValue(baseSession());

    await parseSend(["send", "api-1", "hello"]);

    expect(outputText()).toContain("Message confirmation unavailable for api-1");
  });

  it("prints a sent-not-confirmed line, never delivered, when the agent has not confirmed the send", async () => {
    postJsonMock.mockResolvedValue(
      baseSession({ submitUnconfirmedAt: "2026-03-18T10:05:00.000Z" }),
    );

    await parseSend(["send", "api-1", "hello"]);

    expect(outputText()).toContain("Sent message to api-1; the agent has not confirmed it yet.");
    expect(outputText()).not.toContain("Delivered");
  });

  it("reports a prompt the agent never confirmed after its retry", async () => {
    postJsonMock.mockResolvedValue(
      baseSession({
        queuedMessages: { messages: ["hello"], awaitingPrompt: true },
        submitFailedMessage: { message: "/pr-comments-fix 986", at: "2026-03-18T10:05:00.000Z" },
      }),
    );

    await parseSend(["send", "api-1", "hello"]);

    expect(outputText()).toContain("Queued message for api-1 (1 pending).");
    expect(outputText()).toContain('Agent did not confirm: "/pr-comments-fix 986".');
  });

  it("does not infer native confirmation from pipelineMessages (A3)", async () => {
    postJsonMock.mockResolvedValue(
      baseSession({
        queuedMessages: { messages: [], awaitingPrompt: false, pipelineMessages: ["auto-step"] },
      }),
    );

    await parseSend(["send", "api-1", "hello"]);

    expect(outputText()).toContain("Message confirmation unavailable for api-1");
    expect(outputText()).not.toContain("pending");
  });

  it("prints no success line and posts an unchanged body under --json (A4, regression guard)", async () => {
    postJsonMock.mockResolvedValue(
      baseSession({ queuedMessages: { messages: ["hello"], awaitingPrompt: false } }),
    );

    await parseSend(["send", "api-1", "hello", "--json"]);

    expect(writeStdoutMock).not.toHaveBeenCalledWith(expect.stringContaining("Delivered"));
    expect(writeStdoutMock).not.toHaveBeenCalledWith(expect.stringContaining("Queued message"));
    expect(postJsonMock).toHaveBeenCalledWith(
      "/tmp/dist/cli.js",
      "/sessions/api-1/send",
      { message: "hello" },
      "/tmp/spur.yaml",
    );
  });

  it("does not infer native confirmation from an empty held queue (A9)", async () => {
    postJsonMock.mockResolvedValue(
      baseSession({ queuedMessages: { messages: [], awaitingPrompt: true } }),
    );

    await parseSend(["send", "api-1", "hello"]);

    expect(outputText()).toContain("Message confirmation unavailable for api-1");
    expect(outputText()).not.toContain("pending");
  });

  it("prints the queued line for a queue held while the agent is mid-turn (A12)", async () => {
    postJsonMock.mockResolvedValue(
      baseSession({ queuedMessages: { messages: ["a", "b"], awaitingPrompt: true } }),
    );

    await parseSend(["send", "api-1", "hello"]);

    expect(outputText()).toContain("Queued message for api-1 (2 pending).");
  });

  it("interrupt send posts immediate interrupt flags and reports this send before older queued messages", async () => {
    postJsonMock.mockResolvedValue(
      baseSession({
        queuedMessages: { messages: ["older"], awaitingPrompt: true },
        sendOutcome: { kind: "sent", interrupted: true, confirmed: true },
      }),
    );
    await parseSend(["send", "api-1", "change", "course", "--interrupt"]);
    expect(postJsonMock).toHaveBeenCalledWith(
      "/tmp/dist/cli.js",
      "/sessions/api-1/send",
      { message: "change course", queue: false, interrupt: true },
      "/tmp/spur.yaml",
    );
    expect(outputText()).toContain("Interrupted turn and delivered message to api-1.");
    expect(outputText()).not.toContain("Queued message");
  });

  it("interrupt send reports delivery without interrupting", async () => {
    postJsonMock.mockResolvedValue(
      baseSession({ sendOutcome: { kind: "sent", interrupted: false, confirmed: true } }),
    );
    await parseSend(["send", "api-1", "hello", "--interrupt"]);
    expect(outputText()).toContain("Delivered message to api-1 without interrupting.");
  });

  it.each([true, false])(
    "interrupt send preserves uncertain receipt with interrupted=%s",
    async (interrupted) => {
      postJsonMock.mockResolvedValue(
        baseSession({
          queuedMessages: { messages: ["older"], awaitingPrompt: true },
          submitUnconfirmedAt: "2026-03-18T10:05:00.000Z",
          sendOutcome: { kind: "sent", interrupted },
        }),
      );
      await parseSend(["send", "api-1", "hello", "--interrupt"]);
      expect(outputText()).toContain("the agent has not confirmed it yet.");
      expect(outputText()).not.toContain("delivered");
      expect(outputText()).not.toContain("Queued message");
    },
  );

  it.each([
    ["interrupt_guard", "interrupt guard suppressed a repeat"],
    ["no_interrupt", "at the head; the agent has no interrupt key"],
  ] as const)("interrupt send distinguishes %s queues", async (reason, text) => {
    postJsonMock.mockResolvedValue(
      baseSession({
        queuedMessages: { messages: ["older", "hello"], awaitingPrompt: true },
        sendOutcome: { kind: "queued", reason },
      }),
    );
    await parseSend(["send", "api-1", "hello", "--interrupt"]);
    expect(outputText()).toContain(text);
  });

  it("interrupt send JSON exposes outcome without a success line", async () => {
    const response = baseSession({ sendOutcome: { kind: "sent", interrupted: true } });
    postJsonMock.mockResolvedValue(response);
    await parseSend(["send", "api-1", "hello", "--interrupt", "--json"]);
    expect(JSON.parse(outputText())).toEqual(response);
  });

  it("interrupt send falls back without inventing interruption for an older daemon", async () => {
    postJsonMock.mockResolvedValue(baseSession());
    await parseSend(["send", "api-1", "hello", "--interrupt"]);
    expect(outputText()).toContain("Message confirmation unavailable for api-1");
    expect(outputText()).not.toContain("Interrupted");
  });

  it("interrupt send help names flag and tool-call cost", async () => {
    const { createProgram } = await import("../../src/cli.js");
    const help = createProgram("/tmp/dist/cli.js")
      .commands.find((command) => command.name() === "send")
      ?.helpInformation();
    expect(help).toContain("--interrupt");
    expect(help).toContain("tool call in flight");
  });
});
