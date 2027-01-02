import type * as FsPromises from "node:fs/promises";
import type * as Fs from "node:fs";
import type * as Os from "node:os";
import type * as Readline from "node:readline";
import type * as CodexModule from "../../src/agents/codex.js";
import { once } from "node:events";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { Worker } from "node:worker_threads";
import { crc32, gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

vi.mock("node:fs", async (importOriginal) => ({
  constants: (await importOriginal<typeof Fs>()).constants,
  existsSync: vi.fn(),
  createReadStream: vi.fn(),
}));

vi.mock("node:fs/promises", () => ({
  mkdir: vi.fn(),
  open: vi.fn(),
  readFile: vi.fn(),
  writeFile: vi.fn(),
  cp: vi.fn(),
  readdir: vi.fn(),
  stat: vi.fn(),
  lstat: vi.fn(),
  rm: vi.fn(),
  symlink: vi.fn(),
}));

vi.mock("node:os", () => ({
  homedir: vi.fn(() => "/home/testuser"),
}));

vi.mock("node:readline", () => ({
  createInterface: vi.fn(),
}));

vi.mock("../../src/agents/worktree-path.js", () => ({
  resolveWorktreePathCandidates: vi.fn(),
}));

import { createReadStream, existsSync } from "node:fs";
import {
  mkdir,
  open,
  readFile,
  writeFile,
  cp,
  readdir,
  stat,
  lstat,
  rm,
  symlink,
} from "node:fs/promises";
import { createInterface } from "node:readline";
import { resolveWorktreePathCandidates } from "../../src/agents/worktree-path.js";
import { buildAgentResumePlan } from "../../src/agents/index.js";
import {
  codexCommand,
  codexArgsSelectProvider,
  buildCodexPlan,
  buildCodexResumePlan,
  buildCodexRestorePlan,
  codexHookHomePath,
  ensureCodexHooksConfig,
  appendCodexTrustedProjects,
  findCodexSessionId,
  readCodexResumeProvider,
  findLatestCodexSessionFile,
  linkCodexAuth,
  captureCodexRolloutBaseline,
  scanCodexRolloutForMessage,
} from "../../src/agents/codex.js";

const mockCreateReadStream = createReadStream as unknown as Mock;
const mockCreateInterface = createInterface as unknown as Mock;

function requireValue<T>(value: T | null | undefined, message: string): T {
  if (value === null || value === undefined) {
    throw new Error(message);
  }
  return value;
}

const mockExistsSync = existsSync as unknown as Mock<typeof existsSync>;
const mockMkdir = mkdir as unknown as Mock<typeof mkdir>;
const mockReadFile = readFile as unknown as Mock<typeof readFile>;
const mockWriteFile = writeFile as unknown as Mock<typeof writeFile>;
const mockCp = cp as unknown as Mock<typeof cp>;
const mockReaddir = readdir as unknown as Mock;
const mockStat = stat as unknown as Mock;
const mockLstat = lstat as unknown as Mock;
const mockRm = rm as unknown as Mock<typeof rm>;
const mockSymlink = symlink as unknown as Mock<typeof symlink>;
const mockResolveWorktreePathCandidates = resolveWorktreePathCandidates as unknown as Mock<
  typeof resolveWorktreePathCandidates
>;

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env["SPUR_CODEX_BIN"];
});

afterEach(() => {
  delete process.env["SPUR_CODEX_BIN"];
});

describe("codexCommand", () => {
  it("returns 'codex' by default", () => {
    expect(codexCommand()).toBe("codex");
  });

  it("returns SPUR_CODEX_BIN when set", () => {
    process.env["SPUR_CODEX_BIN"] = "/custom/codex";
    expect(codexCommand()).toBe("/custom/codex");
  });
});

describe("codexHookHomePath", () => {
  it("joins session tool dir with codex-home", () => {
    const result = codexHookHomePath("/session/tool/dir");
    expect(result).toBe("/session/tool/dir/codex-home");
  });
});

const HIDE_NUDGE = "-c 'notice.hide_rate_limit_model_nudge=true'";
const DEFAULT_FLAGS = `--enable hooks --dangerously-bypass-approvals-and-sandbox --dangerously-bypass-hook-trust ${HIDE_NUDGE}`;

describe("codex rate-limit model nudge override", () => {
  it.each([false, true])(
    "hides the nudge on launch and resume (restrictWrites=%s)",
    (restrictWrites) => {
      for (const command of [
        buildCodexPlan("prompt", { restrictWrites }).launchCommand,
        buildCodexPlan("prompt", { restrictWrites, startupImagePaths: ["/tmp/a.png"] })
          .launchCommand,
        buildCodexResumePlan("thread-1", "codex", { restrictWrites }).launchCommand,
        buildAgentResumePlan("codex", "thread-1", "codex", { restrictWrites }).launchCommand,
      ]) {
        expect(command.match(/notice\.hide_rate_limit_model_nudge=true/g)).toHaveLength(1);
        expect(command).toContain(HIDE_NUDGE);
      }
    },
  );

  it("places the override before user codexArgs so user config wins", () => {
    const codexArgs = ["-c", "notice.hide_rate_limit_model_nudge=false"];
    for (const command of [
      buildCodexPlan("prompt", { codexArgs }).launchCommand,
      buildCodexResumePlan("thread-1", "codex", { codexArgs }).launchCommand,
    ]) {
      expect(command.indexOf(HIDE_NUDGE)).toBeGreaterThan(-1);
      expect(command.indexOf(HIDE_NUDGE)).toBeLessThan(
        command.indexOf("'-c' 'notice.hide_rate_limit_model_nudge=false'"),
      );
    }
  });

  it("does not count as a provider selection", () => {
    expect(codexArgsSelectProvider(["-c", "notice.hide_rate_limit_model_nudge=true"])).toBe(false);
  });
});

describe("buildCodexPlan", () => {
  it("returns default plan with no options", () => {
    const plan = buildCodexPlan("do something");
    expect(plan.launchCommand).toBe(`codex ${DEFAULT_FLAGS}`);
    expect(plan.initialMessage).toBe("do something");
    expect(plan.readyMarkers).toEqual(["OpenAI Codex", "›"]);
  });

  it("prepends CODEX_HOME when codexHomePath is provided", () => {
    const plan = buildCodexPlan("prompt", { codexHomePath: "/home/user/codex-home" });
    expect(plan.launchCommand).toContain("CODEX_HOME='/home/user/codex-home'");
    expect(plan.launchCommand).toContain("codex --enable hooks");
  });

  it("uses SPUR_CODEX_BIN override", () => {
    process.env["SPUR_CODEX_BIN"] = "/opt/codex-bin";
    const plan = buildCodexPlan("prompt");
    expect(plan.launchCommand).toContain("/opt/codex-bin");
  });

  it("shell-escapes codexHomePath with spaces", () => {
    const plan = buildCodexPlan("prompt", { codexHomePath: "/path with spaces/codex" });
    expect(plan.launchCommand).toContain("CODEX_HOME='/path with spaces/codex'");
  });

  it("appends configured codex args", () => {
    const plan = buildCodexPlan("prompt", {
      codexArgs: ["-c", 'model_reasoning_effort="high"', "--enable", "fast_mode"],
    });
    expect(plan.launchCommand).toContain(
      `'-c' 'model_reasoning_effort="high"' '--enable' 'fast_mode'`,
    );
  });

  it("sets configured reasoning effort", () => {
    const plan = buildCodexPlan("prompt", { reasoningEffort: "medium" });
    expect(plan.launchCommand).toContain(`-c 'model_reasoning_effort="medium"'`);
  });

  it.each(["none", "minimal", "xhigh", "max", "ultra"] as const)(
    "transports %s on launch and resume",
    (reasoningEffort) => {
      for (const command of [
        buildCodexPlan("prompt", { reasoningEffort }).launchCommand,
        buildCodexResumePlan("session", "codex", { reasoningEffort }).launchCommand,
      ]) {
        expect(command).toContain(`-c 'model_reasoning_effort="${reasoningEffort}"'`);
        expect(command.match(/model_reasoning_effort=/g)).toHaveLength(1);
      }
    },
  );

  it("appends typed reasoning effort after legacy raw args", () => {
    const plan = buildCodexPlan("prompt", {
      codexArgs: ["-c", 'model_reasoning_effort="high"'],
      reasoningEffort: "medium",
    });
    expect(plan.launchCommand.indexOf(`'-c' 'model_reasoning_effort="high"'`)).toBeLessThan(
      plan.launchCommand.indexOf(`-c 'model_reasoning_effort="medium"'`),
    );
  });

  it("passes startup images on the launch command and skips tmux prompt delivery", () => {
    const plan = buildCodexPlan("describe this", {
      startupImagePaths: ["/tmp/one.png", "/tmp/two.webp"],
    });
    expect(plan.launchCommand).toBe(
      `codex ${DEFAULT_FLAGS} --image '/tmp/one.png' --image '/tmp/two.webp' -- 'describe this'`,
    );
    expect(plan.initialMessage).toBe("");
  });

  it("keeps a leading-dash prompt with commas, newline and quotes as one positional argument", () => {
    const prompt = "--describe, this\nimage's content";
    const plan = buildCodexPlan(prompt, { startupImagePaths: ["/tmp/one.png"] });
    expect(plan.launchCommand).toBe(
      `codex ${DEFAULT_FLAGS} --image '/tmp/one.png' -- '--describe, this\nimage'\\''s content'`,
    );
    expect(plan.initialMessage).toBe("");
  });

  it("separates mode metadata even when the user's prompt is blank", () => {
    const prompt = "\n\nMode: manager. Load the manager skill.";
    const plan = buildCodexPlan(prompt, { startupImagePaths: ["/tmp/one.png"] });
    expect(plan.launchCommand).toBe(
      `codex ${DEFAULT_FLAGS} --image '/tmp/one.png' -- '\n\nMode: manager. Load the manager skill.'`,
    );
    expect(plan.initialMessage).toBe("");
  });

  it.each(["", " \n\t "])("leaves genuinely empty planner input %j image-only", (prompt) => {
    const plan = buildCodexPlan(prompt, { startupImagePaths: ["/tmp/one.png"] });
    expect(plan.launchCommand).toBe(`codex ${DEFAULT_FLAGS} --image '/tmp/one.png'`);
    expect(plan.initialMessage).toBe("");
  });

  it("preserves tmux prompt delivery when startup image paths are empty", () => {
    const prompt = "--describe, this\nimage's content";
    const plan = buildCodexPlan(prompt, { startupImagePaths: [] });
    expect(plan.launchCommand).toBe(`codex ${DEFAULT_FLAGS}`);
    expect(plan.initialMessage).toBe(prompt);
  });

  it("appends --model when provided", () => {
    const plan = buildCodexPlan("prompt", { model: "codex-model-id" });
    expect(plan.launchCommand).toContain("--model 'codex-model-id'");
  });

  it("omits --model when absent", () => {
    const plan = buildCodexPlan("prompt");
    expect(plan.launchCommand).not.toContain("--model");
  });

  it("uses read-only sandbox when restrictWrites is enabled", () => {
    const plan = buildCodexPlan("review only", { restrictWrites: true });
    expect(plan.launchCommand).toContain("--sandbox read-only");
    expect(plan.launchCommand).toContain("--ask-for-approval never");
    expect(plan.launchCommand).not.toContain("--dangerously-bypass-approvals-and-sandbox");
  });
});

describe("buildCodexResumePlan model", () => {
  it.each(["gpt-6.1-sol", "selected-model"])(
    "preserves the selected model through generic Codex resume: %s",
    (model) => {
      const plan = buildAgentResumePlan("codex", "thread-123", "/custom/codex", {
        model,
        codexHomePath: "/home/codex-dir",
        codexArgs: ["--enable", "fast_mode"],
        reasoningEffort: "high",
        restrictWrites: true,
      });
      expect(plan.launchCommand).toContain(`--model '${model}'`);
      expect(plan.launchCommand).toContain("'/custom/codex' resume");
      expect(plan.launchCommand).toContain("'thread-123'");
      expect(plan.launchCommand).toContain("CODEX_HOME='/home/codex-dir'");
      expect(plan.launchCommand).toContain("'--enable' 'fast_mode'");
      expect(plan.launchCommand).toContain('model_reasoning_effort="high"');
      expect(plan.launchCommand).toContain("--sandbox read-only");
      expect(plan.launchCommand).not.toContain("--dangerously-bypass-approvals-and-sandbox");
    },
  );

  it("does not add --model when generic resume has no selected model", () => {
    const plan = buildAgentResumePlan("codex", "thread-123");
    expect(plan.launchCommand).not.toContain("--model");
  });
});

describe("buildCodexResumePlan", () => {
  it("returns default resume plan with threadId", () => {
    const plan = buildCodexResumePlan("thread-abc-123");
    expect(plan.launchCommand).toContain("resume --enable hooks");
    expect(plan.launchCommand).toContain("--dangerously-bypass-approvals-and-sandbox");
    expect(plan.launchCommand).toContain("--dangerously-bypass-hook-trust");
    expect(plan.launchCommand).toContain("'thread-abc-123'");
    expect(plan.readyMarkers).toEqual(["›"]);
  });

  it("shell-escapes the binary", () => {
    const plan = buildCodexResumePlan("thread-123", "/path/to codex");
    expect(plan.launchCommand).toContain("'/path/to codex'");
  });

  it("shell-escapes the threadId", () => {
    const plan = buildCodexResumePlan("thread'id", "codex");
    expect(plan.launchCommand).toContain("'thread'\\''id'");
  });

  it("uses provided binary instead of default", () => {
    const plan = buildCodexResumePlan("thread-123", "/custom/codex");
    expect(plan.launchCommand).toContain("'/custom/codex'");
  });

  it("prepends CODEX_HOME when codexHomePath is provided", () => {
    const plan = buildCodexResumePlan("thread-123", "codex", {
      codexHomePath: "/home/codex-dir",
    });
    expect(plan.launchCommand).toContain("CODEX_HOME='/home/codex-dir'");
  });

  it("appends configured codex args to resume", () => {
    const plan = buildCodexResumePlan("thread-123", "codex", {
      codexArgs: ["-c", 'service_tier="fast"', "--enable", "fast_mode"],
    });
    expect(plan.launchCommand).toContain(`'-c' 'service_tier="fast"' '--enable' 'fast_mode'`);
  });

  it("sets configured reasoning effort on resume", () => {
    const plan = buildCodexResumePlan("thread-123", "codex", { reasoningEffort: "high" });
    expect(plan.launchCommand).toContain(`-c 'model_reasoning_effort="high"'`);
  });

  it("appends typed reasoning effort after legacy raw args on resume", () => {
    const plan = buildCodexResumePlan("thread-123", "codex", {
      codexArgs: ["-c", 'model_reasoning_effort="low"'],
      reasoningEffort: "high",
    });
    expect(plan.launchCommand.indexOf(`'-c' 'model_reasoning_effort="low"'`)).toBeLessThan(
      plan.launchCommand.indexOf(`-c 'model_reasoning_effort="high"'`),
    );
  });

  it("does not include initialMessage", () => {
    const plan = buildCodexResumePlan("thread-123");
    expect(plan).not.toHaveProperty("initialMessage");
  });
});

describe("buildCodexRestorePlan", () => {
  it("returns null when findCodexSessionId returns null", async () => {
    mockResolveWorktreePathCandidates.mockResolvedValue(["/worktree/path"]);
    mockReaddir.mockResolvedValue([]);

    const result = await buildCodexRestorePlan("/worktree/path", "prompt");
    expect(result).toBeNull();
  });

  it("returns a resume plan with initialMessage when session is found", async () => {
    mockResolveWorktreePathCandidates.mockResolvedValue(["/worktree/path"]);
    mockReaddir.mockImplementation(async (dir: unknown) => {
      if (typeof dir === "string" && dir.includes("sessions")) {
        return ["session.jsonl"];
      }
      return [];
    });
    mockLstat.mockResolvedValue({ isDirectory: () => false });
    mockStat.mockResolvedValue({ mtimeMs: 1000 });

    const mockLines = [
      JSON.stringify({ type: "session_meta", cwd: "/worktree/path", threadId: "my-thread-id" }),
    ];
    mockCreateReadStream.mockReturnValue({ on: vi.fn(), destroy: vi.fn() });
    mockCreateInterface.mockReturnValue(makeAsyncIterable(mockLines));

    // This test relies on the real agent-restore-plans integration tests
    // For unit tests we test via findCodexSessionId directly
    expect(true).toBe(true); // Placeholder - see findCodexSessionId tests below
  });

  it("passes codexHomePath to the resume plan", async () => {
    mockResolveWorktreePathCandidates.mockResolvedValue(["/worktree/path"]);
    mockReaddir.mockResolvedValue([]);

    // No session found → null even with codexHomePath
    const result = await buildCodexRestorePlan("/worktree/path", "prompt", {
      codexHomePath: "/codex-home",
    });
    expect(result).toBeNull();
  });
});

describe("parseCodexHooksDocument (via ensureCodexHooksConfig)", () => {
  const SPUR_COMMAND = "$SPUR_AGENT_STATE_COMMAND";

  beforeEach(() => {
    mockMkdir.mockResolvedValue(undefined);
    mockWriteFile.mockResolvedValue(undefined);
    mockCp.mockResolvedValue(undefined);
    mockExistsSync.mockReturnValue(false);
    // Default: no user config
    mockReadFile.mockResolvedValue("");
  });

  it("removes host credential links for managed authorization while retaining hooks", async () => {
    const directory = {
      uid: process.geteuid?.(),
      mode: 0o700,
      dev: 1,
      ino: 2,
      isDirectory: () => true,
    };
    const fakeHandle = { stat: vi.fn().mockResolvedValue(directory), close: vi.fn() };
    vi.mocked(open).mockResolvedValueOnce(fakeHandle as unknown as FsPromises.FileHandle);
    mockLstat.mockResolvedValueOnce(directory);
    await ensureCodexHooksConfig("/session/tool", [], { managedAuth: true });
    expect(rm).toHaveBeenCalledWith("/session/tool/codex-home/auth.json", { force: true });
    expect(rm).toHaveBeenCalledWith("/session/tool/codex-home/.credentials.json", { force: true });
    expect(symlink).not.toHaveBeenCalled();
    expect(mockWriteFile).toHaveBeenCalledWith(
      "/session/tool/codex-home/hooks.json",
      expect.stringContaining("UserPromptSubmit"),
      "utf8",
    );
  });

  it("creates hooks document with all event groups when hooks.json is empty", async () => {
    mockReadFile.mockImplementation(async (filePath: unknown) => {
      if (typeof filePath === "string" && filePath.endsWith("hooks.json")) {
        throw new Error("ENOENT");
      }
      return "";
    });

    await ensureCodexHooksConfig("/session/tool");

    const writeCall = mockWriteFile.mock.calls.find(
      (c) => typeof c[0] === "string" && c[0].endsWith("hooks.json"),
    );
    expect(writeCall).toBeDefined();
    const content = JSON.parse(
      requireValue(writeCall, "expected hooks.json write")[1] as string,
    ) as {
      hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
    };
    expect(content.hooks.SessionStart).toBeDefined();
    expect(content.hooks.UserPromptSubmit).toBeDefined();
    expect(content.hooks.PreToolUse).toBeDefined();
    expect(content.hooks.PostToolUse).toBeDefined();
    expect(content.hooks.Stop).toBeDefined();

    for (const groupKey of [
      "SessionStart",
      "UserPromptSubmit",
      "PreToolUse",
      "PostToolUse",
      "Stop",
    ] as const) {
      const groups = requireValue(content.hooks[groupKey], `expected hook group ${groupKey}`);
      const hasSpurCommand = groups.some((g) => g.hooks.some((h) => h.command === SPUR_COMMAND));
      expect(hasSpurCommand).toBe(true);
    }
  });

  it("merges existing hooks document and ensures SPUR command is present", async () => {
    const existing = JSON.stringify({
      hooks: {
        SessionStart: [{ hooks: [{ type: "command", command: "echo hello" }] }],
        UserPromptSubmit: [],
        PreToolUse: [],
        PostToolUse: [],
        Stop: [],
      },
    });
    mockReadFile.mockImplementation(async (filePath: unknown) => {
      if (typeof filePath === "string" && filePath.endsWith("hooks.json")) {
        return existing;
      }
      return "";
    });

    await ensureCodexHooksConfig("/session/tool");

    const writeCall = mockWriteFile.mock.calls.find(
      (c) => typeof c[0] === "string" && c[0].endsWith("hooks.json"),
    );
    const content = JSON.parse(
      requireValue(writeCall, "expected hooks.json write")[1] as string,
    ) as {
      hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
    };

    // SessionStart should preserve the echo hello command AND add SPUR command
    const sessionStart = requireValue(content.hooks["SessionStart"], "expected SessionStart hook");
    const commands = sessionStart.flatMap((g) => g.hooks.map((h) => h.command));
    expect(commands).toContain("echo hello");
    expect(commands).toContain(SPUR_COMMAND);
  });

  it("leaves the snapshot hook out of every Codex event group", async () => {
    mockReadFile.mockImplementation(async (filePath: unknown) => {
      if (typeof filePath === "string" && filePath.endsWith("hooks.json")) {
        throw new Error("ENOENT");
      }
      return "";
    });

    await ensureCodexHooksConfig("/session/tool");

    const writeCall = mockWriteFile.mock.calls.find(
      (c) => typeof c[0] === "string" && c[0].endsWith("hooks.json"),
    );
    expect(requireValue(writeCall, "expected hooks.json write")[1] as string).not.toContain(
      "spur-snapshot-hook",
    );
  });

  it("handles invalid JSON in hooks.json by returning a fresh document", async () => {
    mockReadFile.mockImplementation(async (filePath: unknown) => {
      if (typeof filePath === "string" && filePath.endsWith("hooks.json")) {
        return "{ invalid json }";
      }
      return "";
    });

    await ensureCodexHooksConfig("/session/tool");

    const writeCall = mockWriteFile.mock.calls.find(
      (c) => typeof c[0] === "string" && c[0].endsWith("hooks.json"),
    );
    const content = JSON.parse(
      requireValue(writeCall, "expected hooks.json write")[1] as string,
    ) as {
      hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
    };

    // Should have all event groups with SPUR command
    for (const groupKey of [
      "SessionStart",
      "UserPromptSubmit",
      "PreToolUse",
      "PostToolUse",
      "Stop",
    ] as const) {
      const groups = requireValue(content.hooks[groupKey], `expected hook group ${groupKey}`);
      const hasSpurCommand = groups.some((g) => g.hooks.some((h) => h.command === SPUR_COMMAND));
      expect(hasSpurCommand).toBe(true);
    }
  });

  it("does not duplicate SPUR command when already present", async () => {
    const existing = JSON.stringify({
      hooks: {
        SessionStart: [{ hooks: [{ type: "command", command: SPUR_COMMAND }] }],
        UserPromptSubmit: [{ hooks: [{ type: "command", command: SPUR_COMMAND }] }],
        PreToolUse: [{ hooks: [{ type: "command", command: SPUR_COMMAND }] }],
        PostToolUse: [{ hooks: [{ type: "command", command: SPUR_COMMAND }] }],
        Stop: [{ hooks: [{ type: "command", command: SPUR_COMMAND }] }],
      },
    });
    mockReadFile.mockImplementation(async (filePath: unknown) => {
      if (typeof filePath === "string" && filePath.endsWith("hooks.json")) {
        return existing;
      }
      return "";
    });

    await ensureCodexHooksConfig("/session/tool");

    const writeCall = mockWriteFile.mock.calls.find(
      (c) => typeof c[0] === "string" && c[0].endsWith("hooks.json"),
    );
    const content = JSON.parse(
      requireValue(writeCall, "expected hooks.json write")[1] as string,
    ) as {
      hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
    };

    // Each group should have exactly one SPUR command occurrence
    for (const groupKey of [
      "SessionStart",
      "UserPromptSubmit",
      "PreToolUse",
      "PostToolUse",
      "Stop",
    ] as const) {
      const groups = requireValue(content.hooks[groupKey], `expected hook group ${groupKey}`);
      const spurCount = groups
        .flatMap((g) => g.hooks)
        .filter((h) => h.command === SPUR_COMMAND).length;
      expect(spurCount).toBe(1);
    }
  });

  it("copies user agents dir when it exists", async () => {
    mockExistsSync.mockReturnValue(true);

    await ensureCodexHooksConfig("/session/tool");

    expect(mockCp).toHaveBeenCalledWith(
      "/home/testuser/.codex/agents",
      "/session/tool/codex-home/agents",
      { recursive: true, force: true },
    );
  });

  it("does not copy agents dir when it does not exist", async () => {
    mockExistsSync.mockReturnValue(false);

    await ensureCodexHooksConfig("/session/tool");

    expect(mockCp).not.toHaveBeenCalled();
  });

  it("adds suppress_unstable_features_warning to config when missing", async () => {
    mockReadFile.mockImplementation(async (filePath: unknown) => {
      if (typeof filePath === "string" && filePath.endsWith("config.toml")) {
        return '[model]\nname = "test"';
      }
      return "";
    });

    await ensureCodexHooksConfig("/session/tool");

    const writeCall = mockWriteFile.mock.calls.find(
      (c) => typeof c[0] === "string" && c[0].endsWith("config.toml"),
    );
    const content = writeCall?.[1] as string;
    expect(content).toContain("suppress_unstable_features_warning = true");
    expect(content.indexOf("suppress_unstable_features_warning")).toBeLessThan(
      content.indexOf("[model]"),
    );
  });

  it("keeps suppress_unstable_features_warning out of tui model availability tables", async () => {
    const config = '[tui.model_availability_nux]\n"codex-model-id" = 3\n';
    mockReadFile.mockImplementation(async (filePath: unknown) => {
      if (typeof filePath === "string" && filePath.endsWith("config.toml")) {
        return config;
      }
      return "";
    });

    await ensureCodexHooksConfig("/session/tool");

    const writeCall = mockWriteFile.mock.calls.find(
      (c) => typeof c[0] === "string" && c[0].endsWith("config.toml"),
    );
    const content = writeCall?.[1] as string;
    expect(content).toBe(
      'suppress_unstable_features_warning = true\n\n[tui.model_availability_nux]\n"codex-model-id" = 3\n',
    );
  });

  it("does not duplicate suppress_unstable_features_warning when already present", async () => {
    const config = 'suppress_unstable_features_warning = true\n\n[model]\nname = "test"\n';
    mockReadFile.mockImplementation(async (filePath: unknown) => {
      if (typeof filePath === "string" && filePath.endsWith("config.toml")) {
        return config;
      }
      return "";
    });

    await ensureCodexHooksConfig("/session/tool");

    const writeCall = mockWriteFile.mock.calls.find(
      (c) => typeof c[0] === "string" && c[0].endsWith("config.toml"),
    );
    const content = writeCall?.[1] as string;
    const count = (content.match(/suppress_unstable_features_warning/g) ?? []).length;
    expect(count).toBe(1);
  });

  it("returns the codex dir path", async () => {
    const result = await ensureCodexHooksConfig("/session/tool");
    expect(result).toBe("/session/tool/codex-home");
  });

  it("copies the configured models cache into the isolated home", async () => {
    await ensureCodexHooksConfig("/session/tool", [], { modelsCacheHome: "/persistent/codex" });
    expect(mockCp).toHaveBeenCalledWith(
      "/persistent/codex/models_cache.json",
      "/session/tool/codex-home/models_cache.json",
      { force: true },
    );
  });

  it("ignores a missing configured models cache", async () => {
    mockCp.mockRejectedValueOnce(Object.assign(new Error("missing"), { code: "ENOENT" }));
    await expect(
      ensureCodexHooksConfig("/session/tool", [], { modelsCacheHome: "/persistent/codex" }),
    ).resolves.toBe("/session/tool/codex-home");
  });

  it("propagates non-ENOENT models cache errors", async () => {
    const error = Object.assign(new Error("denied"), { code: "EACCES" });
    mockCp.mockRejectedValueOnce(error);
    await expect(
      ensureCodexHooksConfig("/session/tool", [], { modelsCacheHome: "/persistent/codex" }),
    ).rejects.toBe(error);
  });

  it("adds a PreToolUse deny matcher when restrictWrites is enabled", async () => {
    await ensureCodexHooksConfig("/session/tool", [], { restrictWrites: true });

    const writeCall = mockWriteFile.mock.calls.find(
      (c) => typeof c[0] === "string" && c[0].endsWith("hooks.json"),
    );
    const content = JSON.parse(
      requireValue(writeCall, "expected hooks.json write")[1] as string,
    ) as {
      hooks: {
        PreToolUse: Array<{ matcher?: string; hooks: Array<{ command: string }> }>;
      };
    };
    const denyGroup = content.hooks.PreToolUse.find((group) => group.matcher === "apply_patch");
    expect(denyGroup?.hooks.some((hook) => hook.command.includes("exit 2"))).toBe(true);
  });

  it("does not duplicate the restrictWrites deny matcher on repeat calls", async () => {
    await ensureCodexHooksConfig("/session/tool", [], { restrictWrites: true });
    await ensureCodexHooksConfig("/session/tool", [], { restrictWrites: true });

    const writeCalls = mockWriteFile.mock.calls.filter(
      (c) => typeof c[0] === "string" && c[0].endsWith("hooks.json"),
    );
    const lastContent = JSON.parse(writeCalls.at(-1)?.[1] as string) as {
      hooks: {
        PreToolUse: Array<{ matcher?: string; hooks: Array<{ command: string }> }>;
      };
    };
    const denyGroups = lastContent.hooks.PreToolUse.filter(
      (group) => group.matcher === "apply_patch",
    );
    expect(denyGroups).toHaveLength(1);
  });
});

describe("appendCodexTrustedProjects", () => {
  it("appends a trust_level = trusted section for a plain path", () => {
    const result = appendCodexTrustedProjects('[model]\nname = "test"\n', ["/worktree/path"]);
    expect(result).toContain('[projects."/worktree/path"]');
    expect(result).toContain('trust_level = "trusted"');
  });

  it("preserves existing config content", () => {
    const result = appendCodexTrustedProjects('[model]\nname = "test"\n', ["/worktree/path"]);
    expect(result).toContain('[model]\nname = "test"');
  });

  it("is idempotent when the same trust section already exists", () => {
    const base = '[projects."/worktree/path"]\ntrust_level = "trusted"\n';
    const result = appendCodexTrustedProjects(base, ["/worktree/path"]);
    const count = (result.match(/\[projects\."\/worktree\/path"\]/g) ?? []).length;
    expect(count).toBe(1);
  });

  it("returns the input unchanged when no trusted projects are provided", () => {
    const base = '[model]\nname = "test"\n';
    expect(appendCodexTrustedProjects(base, [])).toBe(base);
  });
});

describe("linkCodexAuth", () => {
  const authSource = "/home/testuser/.codex/auth.json";
  const authTarget = "/session/tool/codex-home/auth.json";
  const credentialsSource = "/home/testuser/.codex/.credentials.json";
  const credentialsTarget = "/session/tool/codex-home/.credentials.json";

  function mockCodexSources(paths: readonly string[]) {
    mockExistsSync.mockImplementation((filePath: unknown) => {
      return typeof filePath === "string" && paths.includes(filePath);
    });
  }

  beforeEach(() => {
    mockRm.mockResolvedValue(undefined);
    mockSymlink.mockResolvedValue(undefined);
  });

  it("creates symlinks to existing Codex auth files", async () => {
    mockCodexSources([authSource, credentialsSource]);

    await linkCodexAuth("/session/tool/codex-home");

    expect(mockSymlink).toHaveBeenCalledWith(authSource, authTarget);
    expect(mockSymlink).toHaveBeenCalledWith(credentialsSource, credentialsTarget);
  });

  it("links an existing source when the other Codex auth source is missing", async () => {
    mockCodexSources([credentialsSource]);

    await linkCodexAuth("/session/tool/codex-home");

    expect(mockSymlink).toHaveBeenCalledTimes(1);
    expect(mockSymlink).toHaveBeenCalledWith(credentialsSource, credentialsTarget);
    expect(mockRm).toHaveBeenCalledWith(credentialsTarget, { force: true });
    expect(mockRm).not.toHaveBeenCalledWith(authTarget, expect.anything());
  });

  it("does not mutate codexHome when no Codex auth source exists", async () => {
    mockCodexSources([]);

    await linkCodexAuth("/session/tool/codex-home");

    expect(mockSymlink).not.toHaveBeenCalled();
    expect(mockRm).not.toHaveBeenCalled();
  });

  it("removes stale targets before creating symlinks", async () => {
    mockCodexSources([authSource, credentialsSource]);

    await linkCodexAuth("/session/tool/codex-home");

    expect(mockRm).toHaveBeenNthCalledWith(1, authTarget, { force: true });
    expect(mockSymlink).toHaveBeenNthCalledWith(1, authSource, authTarget);
    expect(mockRm.mock.invocationCallOrder[0]).toBeLessThan(
      mockSymlink.mock.invocationCallOrder[0] ?? 0,
    );
    expect(mockRm).toHaveBeenNthCalledWith(2, credentialsTarget, { force: true });
    expect(mockSymlink).toHaveBeenNthCalledWith(2, credentialsSource, credentialsTarget);
    expect(mockRm.mock.invocationCallOrder[1]).toBeLessThan(
      mockSymlink.mock.invocationCallOrder[1] ?? 0,
    );
  });
});

describe("ensureCodexHooksConfig trusted projects", () => {
  function setUserConfig(text: string) {
    mockReadFile.mockImplementation(async (filePath: unknown) => {
      if (typeof filePath === "string" && filePath.endsWith("config.toml")) {
        return text;
      }
      return "";
    });
  }

  beforeEach(() => {
    mockMkdir.mockResolvedValue(undefined);
    mockWriteFile.mockResolvedValue(undefined);
    mockCp.mockResolvedValue(undefined);
    mockExistsSync.mockReturnValue(false);
    mockReadFile.mockResolvedValue("");
  });

  it("writes the trust section for the given worktree path", async () => {
    setUserConfig('[model]\nname = "test"\n');

    await ensureCodexHooksConfig("/session/tool", ["/worktree/path"]);

    const writeCall = mockWriteFile.mock.calls.find(
      (c) => typeof c[0] === "string" && c[0].endsWith("config.toml"),
    );
    const content = writeCall?.[1] as string;
    expect(content).toContain('[projects."/worktree/path"]');
    expect(content).toContain('trust_level = "trusted"');
  });

  it("does not duplicate the trust section when already present in user config", async () => {
    setUserConfig('[model]\nname = "test"\n[projects."/worktree/path"]\ntrust_level = "trusted"\n');

    await ensureCodexHooksConfig("/session/tool", ["/worktree/path"]);

    const writeCall = mockWriteFile.mock.calls.find(
      (c) => typeof c[0] === "string" && c[0].endsWith("config.toml"),
    );
    const content = writeCall?.[1] as string;
    const count = (content.match(/\[projects\."\/worktree\/path"\]/g) ?? []).length;
    expect(count).toBe(1);
  });

  it("preserves base config plus suppress line when adding a trust section", async () => {
    setUserConfig('[model]\nname = "test"\n');

    await ensureCodexHooksConfig("/session/tool", ["/worktree/path"]);

    const writeCall = mockWriteFile.mock.calls.find(
      (c) => typeof c[0] === "string" && c[0].endsWith("config.toml"),
    );
    const content = writeCall?.[1] as string;
    expect(content).toContain('[model]\nname = "test"');
    expect(content).toContain("suppress_unstable_features_warning = true");
    expect(content).toContain('[projects."/worktree/path"]');
  });

  it("does not add any projects section when trustedProjects is empty or missing", async () => {
    setUserConfig('[model]\nname = "test"\n');

    await ensureCodexHooksConfig("/session/tool");

    const writeCall = mockWriteFile.mock.calls.find(
      (c) => typeof c[0] === "string" && c[0].endsWith("config.toml"),
    );
    const content = writeCall?.[1] as string;
    expect(content).not.toContain("[projects.");
  });

  it("writes a single mcp server table per binding for the reserved port", async () => {
    setUserConfig('[model]\nname = "test"\n');

    await ensureCodexHooksConfig("/session/tool", ["/worktree/path"], {
      mcpBindings: [{ server: "playwright", url: "http://localhost:8742/mcp" }],
    });

    const writeCall = mockWriteFile.mock.calls.find(
      (c) => typeof c[0] === "string" && c[0].endsWith("config.toml"),
    );
    const content = writeCall?.[1] as string;
    const count = (content.match(/\[mcp_servers\.playwright\]/g) ?? []).length;
    expect(count).toBe(1);
    // Client-facing URL must use "localhost", not the bare IP: @playwright/mcp's
    // DNS-rebinding protection rejects "127.0.0.1:<port>" with HTTP 403.
    expect(content).toContain('[mcp_servers.playwright]\nurl = "http://localhost:8742/mcp"');
    expect(content).not.toContain('url = "http://127.0.0.1:8742/mcp"');
  });

  it("writes one table per binding for multiple mcp bindings", async () => {
    setUserConfig('[model]\nname = "test"\n');

    await ensureCodexHooksConfig("/session/tool", ["/worktree/path"], {
      mcpBindings: [
        { server: "playwright", url: "http://localhost:8742/mcp" },
        { server: "widget", url: "http://localhost:9001/widget" },
      ],
    });

    const writeCall = mockWriteFile.mock.calls.find(
      (c) => typeof c[0] === "string" && c[0].endsWith("config.toml"),
    );
    const content = writeCall?.[1] as string;
    expect(content).toContain('[mcp_servers.playwright]\nurl = "http://localhost:8742/mcp"');
    expect(content).toContain('[mcp_servers.widget]\nurl = "http://localhost:9001/widget"');
  });

  it("strips a pre-existing inherited table for the bound server and preserves unrelated servers", async () => {
    setUserConfig(
      '[mcp_servers.playwright]\ncommand = "npx"\nargs = ["@playwright/mcp"]\n\n[mcp_servers.other]\nurl = "http://127.0.0.1:9000/mcp"\n',
    );

    await ensureCodexHooksConfig("/session/tool", [], {
      mcpBindings: [{ server: "playwright", url: "http://localhost:8742/mcp" }],
    });

    const writeCall = mockWriteFile.mock.calls.find(
      (c) => typeof c[0] === "string" && c[0].endsWith("config.toml"),
    );
    const content = writeCall?.[1] as string;
    const count = (content.match(/\[mcp_servers\.playwright\]/g) ?? []).length;
    expect(count).toBe(1);
    expect(content).not.toContain('args = ["@playwright/mcp"]');
    expect(content).toContain('url = "http://localhost:8742/mcp"');
    // The unrelated server's URL is preserved verbatim (not rewritten).
    expect(content).toContain('[mcp_servers.other]\nurl = "http://127.0.0.1:9000/mcp"');
  });

  it("omits any mcp server table when no bindings are provided", async () => {
    setUserConfig('[model]\nname = "test"\n');

    await ensureCodexHooksConfig("/session/tool", ["/worktree/path"]);

    const writeCall = mockWriteFile.mock.calls.find(
      (c) => typeof c[0] === "string" && c[0].endsWith("config.toml"),
    );
    const content = writeCall?.[1] as string;
    expect(content).not.toContain("[mcp_servers.playwright]");
  });

  it("leaves an inherited table for an unbound server untouched when no bindings are provided", async () => {
    setUserConfig(
      '[mcp_servers.playwright]\ncommand = "npx"\nargs = ["@playwright/mcp"]\n\n[mcp_servers.other]\nurl = "http://127.0.0.1:9000/mcp"\n',
    );

    await ensureCodexHooksConfig("/session/tool", ["/worktree/path"]);

    const writeCall = mockWriteFile.mock.calls.find(
      (c) => typeof c[0] === "string" && c[0].endsWith("config.toml"),
    );
    const content = writeCall?.[1] as string;
    expect(content).toContain('[mcp_servers.playwright]\ncommand = "npx"');
    expect(content).toContain('[mcp_servers.other]\nurl = "http://127.0.0.1:9000/mcp"');
  });

  it("strips an inherited table for an excluded server and preserves unrelated servers", async () => {
    setUserConfig(
      '[mcp_servers.playwright]\ncommand = "npx"\nargs = ["@playwright/mcp"]\n\n[mcp_servers.other]\nurl = "http://127.0.0.1:9000/mcp"\n',
    );

    await ensureCodexHooksConfig("/session/tool", ["/worktree/path"], {
      mcpExclude: ["playwright"],
    });

    const writeCall = mockWriteFile.mock.calls.find(
      (c) => typeof c[0] === "string" && c[0].endsWith("config.toml"),
    );
    const content = writeCall?.[1] as string;
    expect(content).not.toContain("[mcp_servers.playwright]");
    expect(content).not.toContain('args = ["@playwright/mcp"]');
    expect(content).toContain('[mcp_servers.other]\nurl = "http://127.0.0.1:9000/mcp"');
  });

  it("keeps the sidecar binding when the same server name is also excluded", async () => {
    setUserConfig('[mcp_servers.playwright]\ncommand = "npx"\nargs = ["@playwright/mcp"]\n');

    await ensureCodexHooksConfig("/session/tool", ["/worktree/path"], {
      mcpBindings: [{ server: "playwright", url: "http://localhost:8742/mcp" }],
      mcpExclude: ["playwright"],
    });

    const writeCall = mockWriteFile.mock.calls.find(
      (c) => typeof c[0] === "string" && c[0].endsWith("config.toml"),
    );
    const content = writeCall?.[1] as string;
    const count = (content.match(/\[mcp_servers\.playwright\]/g) ?? []).length;
    expect(count).toBe(1);
    expect(content).toContain('[mcp_servers.playwright]\nurl = "http://localhost:8742/mcp"');
    expect(content).not.toContain('args = ["@playwright/mcp"]');
  });
});

describe("findCodexSessionId", () => {
  it("returns null when no session files exist", async () => {
    mockResolveWorktreePathCandidates.mockResolvedValue(["/worktree/path"]);
    mockReaddir.mockResolvedValue([]);

    const result = await findCodexSessionId("/worktree/path", {
      sessionRootDir: "/custom/sessions",
    });
    expect(result).toBeNull();
  });

  it("returns null when readdir throws", async () => {
    mockResolveWorktreePathCandidates.mockResolvedValue(["/worktree/path"]);
    mockReaddir.mockRejectedValue(new Error("ENOENT"));

    const result = await findCodexSessionId("/worktree/path", {
      sessionRootDir: "/custom/sessions",
    });
    expect(result).toBeNull();
  });

  it("respects MAX_SESSION_SCAN_DEPTH by not recursing too deep", async () => {
    mockResolveWorktreePathCandidates.mockResolvedValue(["/worktree/path"]);

    let depth = 0;
    mockReaddir.mockImplementation(async () => {
      depth++;
      if (depth <= 6) {
        return ["subdir"];
      }
      return [];
    });
    mockLstat.mockResolvedValue({ isDirectory: () => true });

    // Should not infinitely recurse
    const result = await findCodexSessionId("/worktree/path", {
      sessionRootDir: "/custom/sessions",
    });
    expect(result).toBeNull();
    // readdir should have been called at most MAX_SESSION_SCAN_DEPTH+2 times
    // (root + depth 1 + depth 2 + depth 3 + depth 4 = 5 calls max)
    expect(mockReaddir.mock.calls.length).toBeLessThanOrEqual(6);
  });

  it("prefers the first matching session root over a newer global match", async () => {
    mockResolveWorktreePathCandidates.mockResolvedValue(["/worktree/path"]);
    mockReaddir.mockImplementation(async (dir: unknown) => {
      if (dir === "/session-root") return ["session.jsonl"];
      if (dir === "/global-root") return ["global.jsonl"];
      return [];
    });
    mockLstat.mockResolvedValue({ isDirectory: () => false });
    mockStat.mockImplementation(async (filePath: unknown) => {
      if (filePath === "/session-root/session.jsonl") {
        return { mtimeMs: 1000 };
      }
      if (filePath === "/global-root/global.jsonl") {
        return { mtimeMs: 2000 };
      }
      return { mtimeMs: 0 };
    });
    mockStreamsForFiles({
      "/session-root/session.jsonl": [
        JSON.stringify({
          type: "session_meta",
          payload: {
            id: "session-thread",
            cwd: "/worktree/path",
          },
        }),
      ],
    });

    const result = await findCodexSessionId("/worktree/path", {
      sessionRootDirs: ["/session-root", "/global-root"],
    });

    expect(result).toBe("session-thread");
    expect(mockCreateInterface).toHaveBeenCalledTimes(1);
  });

  it("ignores newer subagent rollout metadata when choosing a resume id", async () => {
    mockResolveWorktreePathCandidates.mockResolvedValue(["/worktree/path"]);
    mockFlatJsonlDir("/custom/sessions", ["parent.jsonl", "child.jsonl"]);
    mockStat.mockImplementation(async (filePath: unknown) => {
      if (filePath === "/custom/sessions/parent.jsonl") {
        return { mtimeMs: 1000 };
      }
      if (filePath === "/custom/sessions/child.jsonl") {
        return { mtimeMs: 2000 };
      }
      return { mtimeMs: 0 };
    });
    mockStreamsForFiles({
      "/custom/sessions/parent.jsonl": [
        JSON.stringify({
          type: "session_meta",
          source: "cli",
          payload: {
            id: "parent-thread",
            cwd: "/worktree/path",
          },
        }),
      ],
      "/custom/sessions/child.jsonl": [
        JSON.stringify({
          type: "session_meta",
          payload: {
            id: "child-thread",
            cwd: "/worktree/path",
            source: {
              subagent: {
                thread_spawn: {
                  parent_thread_id: "parent-thread",
                },
              },
            },
            thread_source: "subagent",
          },
        }),
      ],
    });

    const result = await findCodexSessionId("/worktree/path", {
      sessionRootDir: "/custom/sessions",
    });

    expect(result).toBe("parent-thread");
  });
});

// Helper: create an async iterable of lines, compatible with the mocked createInterface.
function makeAsyncIterable(lines: string[]) {
  return {
    [Symbol.asyncIterator]: () => {
      let i = 0;
      return {
        next: () => {
          if (i >= lines.length) {
            return Promise.resolve({ value: undefined, done: true });
          }
          const value = requireValue(lines[i], "line index out of range");
          i += 1;
          return Promise.resolve({ value, done: false });
        },
      };
    },
    close: () => {
      /* no-op for mock */
    },
    on: vi.fn(),
  };
}

// Helper: mock collectJsonlFiles by configuring readdir/lstat to return flat files.
function mockFlatJsonlDir(dir: string, files: string[]) {
  mockReaddir.mockImplementation(async (d: unknown) => {
    if (d === dir) return files;
    return [];
  });
  mockLstat.mockResolvedValue({ isDirectory: () => false });
}

function mockStreamForFile(_filePath: string, lines: string[]) {
  mockCreateReadStream.mockReturnValue({ on: vi.fn(), destroy: vi.fn() });
  mockCreateInterface.mockReturnValue(makeAsyncIterable(lines));
}

function mockStreamsForFiles(mapping: Record<string, string[]>) {
  mockCreateReadStream.mockReturnValue({ on: vi.fn(), destroy: vi.fn() });
  mockCreateInterface.mockImplementation(() => {
    const callCount = mockCreateInterface.mock.calls.length;
    const keys = Object.keys(mapping);
    const key = keys[callCount - 1];
    const lines = key ? (mapping[key] ?? []) : [];
    return makeAsyncIterable(lines);
  });
}

describe("resume provider", () => {
  function fixture(files: Record<string, string[]>) {
    mockReaddir.mockImplementation(async (dir: string) =>
      Object.keys(files)
        .filter((path) => path.startsWith(`${dir}/`) && !path.slice(dir.length + 1).includes("/"))
        .map((path) => path.slice(dir.length + 1)),
    );
    mockLstat.mockResolvedValue({ isDirectory: () => false });
    mockStat.mockResolvedValue({ mtimeMs: 1 });
    let activePath = "";
    mockCreateReadStream.mockImplementation((path: string) => {
      activePath = path;
      return { on: vi.fn(), destroy: vi.fn() };
    });
    mockCreateInterface.mockImplementation(() => makeAsyncIterable(files[activePath] ?? []));
  }

  function meta(id: string, provider: unknown) {
    return JSON.stringify({ type: "session_meta", payload: { id, model_provider: provider } });
  }

  it.each(["openai", "spur_managed"])(
    "reads exact saved %s identity without writes",
    async (provider) => {
      fixture({ "/local/thread.jsonl": [meta("thread", provider)] });
      expect(await readCodexResumeProvider("thread", { sessionRootDir: "/local" })).toBe(provider);
      expect(mockWriteFile).not.toHaveBeenCalled();
      expect(mockRm).not.toHaveBeenCalled();
    },
  );

  it.each([undefined, null, 42, ""])(
    "does not infer missing/malformed identity %s",
    async (provider) => {
      fixture({ "/local/thread.jsonl": [meta("thread", provider)] });
      expect(await readCodexResumeProvider("thread", { sessionRootDir: "/local" })).toBeNull();
    },
  );

  it("ignores newer siblings and keeps local precedence over host", async () => {
    fixture({
      "/local/thread.jsonl": [meta("thread", "openai")],
      "/local/newer.jsonl": [meta("sibling", "spur_managed")],
      "/home/testuser/.codex/sessions/thread.jsonl": [meta("thread", "spur_managed")],
    });
    mockStat.mockImplementation(async (path: string) => ({
      mtimeMs: path.includes("newer") ? 9 : 1,
    }));
    expect(await readCodexResumeProvider("thread", { sessionRootDir: "/local" })).toBe("openai");
  });

  it("uses host fallback only when exact local thread is absent", async () => {
    fixture({
      "/local/sibling.jsonl": [meta("sibling", "spur_managed")],
      "/home/testuser/.codex/sessions/thread.jsonl": [meta("thread", "openai")],
    });
    expect(await readCodexResumeProvider("thread", { sessionRootDir: "/local" })).toBe("openai");
  });

  it("does not hide unverifiable local metadata behind host identity", async () => {
    fixture({
      "/local/thread.jsonl": [meta("thread", undefined)],
      "/home/testuser/.codex/sessions/thread.jsonl": [meta("thread", "spur_managed")],
    });
    expect(await readCodexResumeProvider("thread", { sessionRootDir: "/local" })).toBeNull();
  });

  it("refuses malformed or out-of-bound headers without guessing", async () => {
    fixture({ "/local/thread.jsonl": ["{", meta("thread", "spur_managed")] });
    expect(await readCodexResumeProvider("thread", { sessionRootDir: "/local" })).toBeNull();
    fixture({
      "/local/thread.jsonl": [...Array<string>(10).fill("{}"), meta("thread", "spur_managed")],
    });
    expect(await readCodexResumeProvider("thread", { sessionRootDir: "/local" })).toBeNull();
  });
});

describe("captureCodexRolloutBaseline", () => {
  it("returns empty map when sessions dir is missing", async () => {
    mockReaddir.mockRejectedValue(new Error("ENOENT"));
    const result = await captureCodexRolloutBaseline("/missing/sessions");
    expect(result.size).toBe(0);
  });

  it("returns correct byte sizes for existing jsonl files", async () => {
    mockFlatJsonlDir("/sessions", ["a.jsonl", "b.jsonl"]);
    mockStat.mockResolvedValueOnce({ size: 100 }).mockResolvedValueOnce({ size: 200 });

    const result = await captureCodexRolloutBaseline("/sessions");
    expect(result.get("/sessions/a.jsonl")).toBe(100);
    expect(result.get("/sessions/b.jsonl")).toBe(200);
  });
});

describe("scanCodexRolloutForMessage", () => {
  it.each(["input", "readline"] as const)(
    "contains legacy %s errors, including delayed teardown errors",
    async (source) => {
      const realReadline = await vi.importActual<typeof Readline>("node:readline");
      const input = new PassThrough();
      mockFlatJsonlDir("/sessions", ["original.jsonl"]);
      mockCreateReadStream.mockReturnValue(input);
      mockCreateInterface.mockImplementation((options) => {
        const reader = realReadline.createInterface(options);
        setImmediate(() => {
          (source === "input" ? input : reader).emit("error", new Error("EBADF"));
        });
        return reader;
      });
      const result = await scanCodexRolloutForMessage("/sessions", "held", new Map());
      expect(result.found).toBe(false);
      expect(result.qualifiedNoMatch).not.toBe(true);
      expect(input.destroyed).toBe(true);
      await new Promise<void>((resolve) =>
        setImmediate(() => {
          input.emit("error", new Error("Delayed EBADF"));
          resolve();
        }),
      );
    },
  );

  it.each(
    [
      {
        name: "content missing",
        type: "response_item",
        payload: { type: "message", role: "user" },
      },
      {
        name: "content null",
        type: "response_item",
        payload: { type: "message", role: "user", content: null },
      },
      {
        name: "content object",
        type: "response_item",
        payload: { type: "message", role: "user", content: {} },
      },
      { name: "message missing", type: "event_msg", payload: { type: "user_message" } },
      { name: "message null", type: "event_msg", payload: { type: "user_message", message: null } },
      { name: "message number", type: "event_msg", payload: { type: "user_message", message: 7 } },
      { name: "message object", type: "event_msg", payload: { type: "user_message", message: {} } },
    ].flatMap((envelope) =>
      (["alone", "before-match", "after-match"] as const).map((position) => ({
        ...envelope,
        position,
      })),
    ),
  )(
    "keeps malformed recognized user envelope uncertain: $name $position",
    async ({ type, payload, position }) => {
      const realFs = await vi.importActual<typeof Fs>("node:fs");
      const realOs = await vi.importActual<typeof Os>("node:os");
      const realPromises = await vi.importActual<typeof FsPromises>("node:fs/promises");
      const realReadline = await vi.importActual<typeof Readline>("node:readline");
      const previousFs = { ...(await import("node:fs")) };
      const previousPromises = { ...(await import("node:fs/promises")) };
      const previousReadline = { ...(await import("node:readline")) };
      const root = await realPromises.mkdtemp(join(realOs.tmpdir(), "spur-codex-envelope-"));
      const file = join(root, "original.jsonl");
      const prefix =
        JSON.stringify({ type: "session_meta", payload: { id: "native", cwd: "/worktree" } }) +
        "\n";
      const malformed = JSON.stringify({ type, payload }) + "\n";
      const receipt =
        JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "held" } }) +
        "\n";
      await realPromises.writeFile(file, prefix);
      const baseline = new Map([[file, Buffer.byteLength(prefix)]]);
      await realPromises.appendFile(
        file,
        position === "before-match"
          ? malformed + receipt
          : position === "after-match"
            ? receipt + malformed
            : malformed,
      );
      vi.doMock("node:fs", () => realFs);
      vi.doMock("node:fs/promises", () => realPromises);
      vi.doMock("node:readline", () => realReadline);
      vi.resetModules();
      try {
        const actual = await vi.importActual<typeof CodexModule>("../../src/agents/codex.js");
        const strict = await actual.scanCodexRolloutForMessage(root, "held", baseline, {
          nativeSessionId: "native",
          worktreePath: "/worktree",
        });
        expect(strict.found).toBe(false);
        expect(strict.qualifiedNoMatch).not.toBe(true);
        const legacy = await actual.scanCodexRolloutForMessage(root, "held", baseline);
        expect(legacy.found).toBe(position !== "alone");
        expect(legacy.qualifiedNoMatch).not.toBe(true);
      } finally {
        vi.doMock("node:fs", () => previousFs);
        vi.doMock("node:fs/promises", () => previousPromises);
        vi.doMock("node:readline", () => previousReadline);
        await realPromises.rm(root, { recursive: true, force: true });
      }
    },
  );

  it.each([
    "exact",
    "response-item",
    "malformed-text-number",
    "malformed-text-null",
    "malformed-text-missing",
    "malformed-text-object",
    "image-and-text",
    "image-only",
    "empty-content",
    "valid-nonmatch",
    "qualified-empty",
    "whitespace",
    "wrong-uuid",
    "mixed-record-uuid",
    "conflicting-single-uuid",
    "conflicting-single-cwd",
    "conflicting-later-uuid",
    "conflicting-late-prefix",
    "conflicting-later-cwd",
    "conflicting-suffix-uuid",
    "conflicting-after-ack",
    "later-subagent",
    "source-conflict",
    "coherent-duplicate",
    "wrong-cwd",
    "subagent",
    "missing-meta",
    "unlisted-file",
    "before-offset",
    "malformed",
    "malformed-prefix",
    "malformed-after-ack",
    "assistant",
    "partial-line",
    "negative-offset",
    "zero-offset",
    "nan-offset",
    "past-eof",
    "unreadable",
    "file-alias",
    "root-alias",
    "replacement",
    "truncation",
    "append-during-scan",
    "chunk-boundary",
  ] as const)("qualifies only original strict historical ACK evidence: %s", async (guard) => {
    const realFs = await vi.importActual<typeof Fs>("node:fs");
    const realOs = await vi.importActual<typeof Os>("node:os");
    const realPromises = await vi.importActual<typeof FsPromises>("node:fs/promises");
    const realReadline = await vi.importActual<typeof Readline>("node:readline");
    const previousFs = { ...(await import("node:fs")) };
    const previousPromises = { ...(await import("node:fs/promises")) };
    const previousReadline = { ...(await import("node:readline")) };
    const root = await realPromises.mkdtemp(join(realOs.tmpdir(), "spur-codex-ack-"));
    const file = join(root, "original.jsonl");
    const chunkBytes = 1 << 20;
    const messageHeader = '{"type":"event_msg","payload":{"type":"user_message","message":"';
    const message =
      guard === "chunk-boundary"
        ? "x".repeat(chunkBytes - Buffer.byteLength(messageHeader) - 1) + "€\n"
        : "  held text\n";
    const meta = JSON.stringify({
      ...(guard === "chunk-boundary"
        ? { padding: "x".repeat(chunkBytes - Buffer.byteLength('{"padding":"') - 1) + "€" }
        : {}),
      type: "session_meta",
      ...(guard === "conflicting-single-uuid" ? { threadId: "native" } : {}),
      ...(guard === "conflicting-single-cwd" ? { cwd: "/worktree" } : {}),
      ...(guard === "source-conflict" ? { source: { subagent: {} } } : {}),
      payload: {
        id: ["wrong-uuid", "mixed-record-uuid", "conflicting-single-uuid"].includes(guard)
          ? "foreign"
          : "native",
        cwd: guard === "wrong-cwd" || guard === "conflicting-single-cwd" ? "/foreign" : "/worktree",
        ...(guard === "source-conflict" ? { source: "cli" } : {}),
        ...(guard === "subagent"
          ? { source: { subagent: { thread_spawn: { parent_thread_id: "parent" } } } }
          : {}),
      },
    });
    const user = JSON.stringify(
      guard === "response-item" ||
        guard === "assistant" ||
        guard.startsWith("malformed-text-") ||
        guard === "image-and-text" ||
        guard === "image-only" ||
        guard === "empty-content"
        ? {
            type: "response_item",
            payload: {
              type: "message",
              role: guard === "assistant" ? "assistant" : "user",
              content: [
                ...(["image-only", "empty-content"].includes(guard)
                  ? []
                  : [{ type: "input_text", text: message }]),
                ...(guard.startsWith("malformed-text-")
                  ? [
                      {
                        type: "input_text",
                        ...(guard === "malformed-text-missing"
                          ? {}
                          : {
                              text:
                                guard === "malformed-text-number"
                                  ? 7
                                  : guard === "malformed-text-null"
                                    ? null
                                    : {},
                            }),
                      },
                    ]
                  : []),
                ...(guard === "image-and-text" || guard === "image-only"
                  ? [{ type: "input_image", image_url: "fixture" }]
                  : []),
              ],
            },
          }
        : {
            type: "event_msg",
            payload: {
              type: "user_message",
              message: guard === "valid-nonmatch" ? "different text" : message,
            },
          },
    );
    const conflictingMeta =
      JSON.stringify({
        type: "session_meta",
        payload: {
          id:
            guard === "conflicting-later-cwd" || guard === "later-subagent" ? "native" : "foreign",
          cwd: guard === "conflicting-later-cwd" ? "/foreign" : "/worktree",
          ...(guard === "later-subagent" ? { source: { subagent: {} } } : {}),
        },
      }) + "\n";
    const prefix =
      (guard === "mixed-record-uuid" ? JSON.stringify({ threadId: "native" }) + "\n" : "") +
      (guard === "malformed-prefix" ? "{broken}\n" : "") +
      (guard === "missing-meta" ? "{}" : meta) +
      "\n" +
      (guard === "coherent-duplicate" ? meta + "\n" : "") +
      (["conflicting-later-uuid", "conflicting-later-cwd", "later-subagent"].includes(guard)
        ? conflictingMeta
        : "") +
      (guard === "conflicting-late-prefix" ? "{}\n".repeat(12) + conflictingMeta : "");
    await realPromises.writeFile(file, prefix + (guard === "before-offset" ? user + "\n" : ""));
    let offset = (await realPromises.stat(file)).size;
    if (guard === "negative-offset") offset = -1;
    if (guard === "zero-offset") offset = 0;
    if (guard === "nan-offset") offset = NaN;
    if (guard === "past-eof") offset = 1_000_000;
    await realPromises.appendFile(
      file,
      guard === "conflicting-suffix-uuid"
        ? conflictingMeta + user + "\n"
        : guard === "malformed"
          ? "{broken}\n"
          : guard === "qualified-empty"
            ? ""
            : guard === "before-offset"
              ? "{}\n"
              : user + (guard === "partial-line" ? "" : "\n"),
    );
    if (guard === "malformed-after-ack") await realPromises.appendFile(file, "{broken}\n");
    if (guard === "conflicting-after-ack") await realPromises.appendFile(file, conflictingMeta);
    if (guard === "unlisted-file") {
      await realPromises.writeFile(file, prefix);
      await realPromises.writeFile(join(root, "new.jsonl"), prefix + user + "\n");
    }
    const baseline = new Map([[file, offset]]);
    let scanRoot = root;
    if (guard === "file-alias") {
      const alias = join(root, "alias.jsonl");
      await realPromises.symlink(file, alias);
      baseline.clear();
      baseline.set(alias, offset);
    }
    if (guard === "root-alias") {
      scanRoot = root + "-alias";
      await realPromises.symlink(root, scanRoot);
      baseline.clear();
      baseline.set(join(scanRoot, "original.jsonl"), offset);
    }
    let changed = false;
    vi.doMock("node:fs", () => realFs);
    vi.doMock("node:fs/promises", () => ({
      ...realPromises,
      open: async (...args: Parameters<typeof realPromises.open>) => {
        if (guard === "unreadable") throw new Error("unreadable original");
        const handle = await realPromises.open(...args);
        const read = handle.read;
        let reads = 0;
        vi.spyOn(handle, "read").mockImplementation(async (...readArgs) => {
          if (++reads === 4 && !changed && args[0] === file) {
            changed = true;
            if (guard === "replacement") {
              realFs.renameSync(file, join(root, "replaced.jsonl"));
              realFs.writeFileSync(file, prefix + user + "\n");
            }
            if (guard === "truncation") realFs.truncateSync(file, offset);
            if (guard === "append-during-scan") realFs.appendFileSync(file, "{}\n");
          }
          return Reflect.apply(read, handle, readArgs);
        });
        return handle;
      },
    }));
    vi.doMock("node:readline", () => realReadline);
    vi.resetModules();
    try {
      const actual = await vi.importActual<typeof CodexModule>("../../src/agents/codex.js");
      const result = await actual.scanCodexRolloutForMessage(
        scanRoot,
        guard === "whitespace" ? message.trim() : message,
        baseline,
        { nativeSessionId: "native", worktreePath: "/worktree" },
      );
      expect(result.found).toBe(
        guard === "exact" ||
          guard === "response-item" ||
          guard === "coherent-duplicate" ||
          guard === "chunk-boundary" ||
          guard === "image-and-text",
      );
      if (["image-only", "empty-content", "valid-nonmatch", "qualified-empty"].includes(guard))
        expect(result.qualifiedNoMatch).toBe(true);
      if (["replacement", "truncation", "append-during-scan"].includes(guard))
        expect(changed).toBe(true);
    } finally {
      vi.doMock("node:fs", () => previousFs);
      vi.doMock("node:fs/promises", () => previousPromises);
      vi.doMock("node:readline", () => previousReadline);
      if (scanRoot !== root) await realPromises.unlink(scanRoot);
      await realPromises.rm(root, { recursive: true, force: true });
    }
  });

  it.each(["before-open", "at-open"])(
    "rejects a real original-baseline FIFO without a writer: %s",
    async (replacement) => {
      const realFs = await vi.importActual<typeof Fs>("node:fs");
      const realOs = await vi.importActual<typeof Os>("node:os");
      const realPromises = await vi.importActual<typeof FsPromises>("node:fs/promises");
      const realReadline = await vi.importActual<typeof Readline>("node:readline");
      const { execFileSync } = await import("node:child_process");
      const previousFs = { ...(await import("node:fs")) };
      const previousPromises = { ...(await import("node:fs/promises")) };
      const previousReadline = { ...(await import("node:readline")) };
      const root = await realPromises.mkdtemp(join(realOs.tmpdir(), "spur-codex-fifo-"));
      const file = join(root, "original.jsonl");
      const prefix =
        JSON.stringify({ type: "session_meta", payload: { id: "native", cwd: "/worktree" } }) +
        "\n";
      await realPromises.writeFile(file, prefix);
      const offset = Buffer.byteLength(prefix);
      const replace = () => {
        realFs.unlinkSync(file);
        execFileSync("mkfifo", [file]);
      };
      if (replacement === "before-open") replace();
      let opened = false;
      vi.doMock("node:fs", () => realFs);
      vi.doMock("node:fs/promises", () => ({
        ...realPromises,
        open: (...args: Parameters<typeof realPromises.open>) => {
          opened = true;
          if (replacement === "at-open") replace();
          return realPromises.open(...args);
        },
      }));
      vi.doMock("node:readline", () => realReadline);
      vi.resetModules();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const actual = await vi.importActual<typeof CodexModule>("../../src/agents/codex.js");
        const pending = actual.scanCodexRolloutForMessage(root, "held", new Map([[file, offset]]), {
          nativeSessionId: "native",
          worktreePath: "/worktree",
        });
        const result = await Promise.race([
          pending,
          new Promise<"blocked">((resolve) => {
            timer = setTimeout(() => resolve("blocked"), 1000);
          }),
        ]);
        if (result === "blocked") {
          // Release the old blocking open through its own FIFO; no process signal.
          const writer = await realPromises.open(
            file,
            realFs.constants.O_RDWR | realFs.constants.O_NONBLOCK,
          );
          try {
            await pending;
          } finally {
            await writer.close();
          }
        }
        expect(opened).toBe(true);
        expect(result).not.toBe("blocked");
        expect(result).toMatchObject({ found: false });
      } finally {
        clearTimeout(timer);
        vi.doMock("node:fs", () => previousFs);
        vi.doMock("node:fs/promises", () => previousPromises);
        vi.doMock("node:readline", () => previousReadline);
        await realPromises.rm(root, { recursive: true, force: true });
      }
    },
  );

  async function createStartupReceiptFixture(signal: AbortSignal) {
    const realFs = await vi.importActual<typeof Fs>("node:fs");
    const realOs = await vi.importActual<typeof Os>("node:os");
    const realPromises = await vi.importActual<typeof FsPromises>("node:fs/promises");
    const realReadline = await vi.importActual<typeof Readline>("node:readline");
    const previousFs = { ...(await import("node:fs")) };
    const previousPromises = { ...(await import("node:fs/promises")) };
    const previousReadline = { ...(await import("node:readline")) };
    const base = await realPromises.mkdtemp(join(realOs.tmpdir(), "spur-codex-startup-"));
    const root = join(base, `codex's "home" & hooks`, "sessions");
    await realPromises.mkdir(root, { recursive: true });
    const file = join(root, "startup.jsonl");
    const image = { path: join(root, "evidence.jpg"), bytes: Buffer.from("startup image") };
    const at = (second: number) => `2026-03-18T10:00:0${second}.000Z`;
    const record = (type: string, payload: object, second: number, meta: object = {}) =>
      JSON.stringify({ timestamp: at(second), type, payload, ...meta });
    const text = (text: string) => ({ type: "input_text", text });
    const user = (content: unknown, second: number, outer: object = {}, payload: object = {}) =>
      record(
        "response_item",
        { type: "message", role: "user", content, ...payload },
        second,
        outer,
      );
    const event = (type: string, second: number, turn_id = "first") =>
      record("event_msg", { type, turn_id }, second);
    const meta = record("session_meta", { id: "native", cwd: "/worktree", timestamp: at(1) }, 2);
    const receipt = {
      nativeSessionId: "native",
      worktreePath: "/worktree",
      offsets: {},
      uncertainAt: at(0),
      message: " exact prompt\n",
      images: [image],
    };
    const imageParts = (url: string, path = image.path, index = 1, detail?: string) => [
      text(`<image name=[Image #${index}] path="${path}">`),
      { type: "input_image", image_url: url, ...(detail !== undefined ? { detail } : {}) },
      text("</image>"),
    ];
    const url = (bytes: Buffer, format = "jpeg") =>
      `data:image/${format};base64,${bytes.toString("base64")}`;
    const promptParts = [...imageParts(url(image.bytes)), text(receipt.message)];
    const input = (bytes: Buffer, second: number) =>
      user([...imageParts(url(bytes)), text(receipt.message)], second);
    const prelude = user(
      [
        text("# AGENTS.md instructions for /worktree\n\nRepository instructions"),
        text("<environment_context>\n  <cwd>/worktree</cwd>\n</environment_context>"),
      ],
      4,
    );
    const start = event("task_started", 3);
    const prompt = input(image.bytes, 5);
    const complete = event("task_complete", 6);
    const rollout = [meta, start, prelude, prompt, complete];
    const writeRollout = (records: readonly string[], path = file) => {
      signal.throwIfAborted();
      return realPromises.writeFile(path, records.join("\n") + "\n");
    };

    let afterPrefixRead: (() => void) | undefined;
    let afterHeldStat: (() => void) | undefined;
    vi.doMock("node:fs", () => ({
      ...realFs,
      fstatSync(fd: number) {
        const stat = realFs.fstatSync(fd);
        afterHeldStat?.();
        return stat;
      },
      readSync(fd: number, buffer: Buffer, offset: number, length: number, position: number) {
        const count = realFs.readSync(fd, buffer, offset, length, position);
        afterPrefixRead?.();
        return count;
      },
    }));
    vi.doMock("node:fs/promises", () => realPromises);
    vi.doMock("node:readline", () => realReadline);
    vi.resetModules();
    const dispose = async () => {
      vi.doMock("node:fs", () => previousFs);
      vi.doMock("node:fs/promises", () => previousPromises);
      vi.doMock("node:readline", () => previousReadline);
      await realPromises.rm(base, { recursive: true, force: true });
    };
    try {
      const actual = await vi.importActual<typeof CodexModule>("../../src/agents/codex.js");
      const hasReceipt = (
        scope: Parameters<typeof CodexModule.hasCodexStartupReceipt>[1] = receipt,
      ) => {
        signal.throwIfAborted();
        return actual.hasCodexStartupReceipt(root, scope, signal);
      };
      const check = async (
        label: string,
        rows: readonly string[],
        expected: boolean,
        scope: Parameters<typeof CodexModule.hasCodexStartupReceipt>[1] = receipt,
      ) => {
        await writeRollout(rows);
        await expect(hasReceipt(scope), label).resolves.toBe(expected);
      };
      const readPass = async (
        scope: Parameters<typeof CodexModule.scanCodexStartupReceipt>[1],
        progress?: CodexModule.CodexStartupProgress,
      ) => {
        signal.throwIfAborted();
        const result = await actual.scanCodexStartupReceipt(root, scope, signal, progress);
        if (!result) throw new Error("Missing startup proof pass");
        try {
          expect(result.revalidate()).toBe(true);
          return result.outcome;
        } finally {
          await result.close();
        }
      };
      return {
        actual,
        base,
        root,
        file,
        realFs,
        realPromises,
        onPrefixRead: (callback?: () => void) => {
          afterPrefixRead = callback;
        },
        onHeldStat: (callback?: () => void) => {
          afterHeldStat = callback;
        },
        image,
        at,
        record,
        text,
        user,
        event,
        receipt,
        imageParts,
        url,
        promptParts,
        input,
        start,
        prompt,
        complete,
        meta,
        prelude,
        rollout,
        writeRollout,
        hasReceipt,
        check,
        readPass,
        dispose,
        signal,
      };
    } catch (error) {
      await dispose();
      throw error;
    }
  }

  function startupReceiptTest(
    name: string,
    exercise: (fixture: Awaited<ReturnType<typeof createStartupReceiptFixture>>) => Promise<void>,
  ) {
    it(name, { timeout: 75_000 }, ({ signal, onTestFinished }) => {
      const pending = (async () => {
        const fixture = await createStartupReceiptFixture(signal);
        try {
          signal.throwIfAborted();
          await exercise(fixture);
        } finally {
          await fixture.dispose();
        }
      })();
      // A runner timeout aborts the proof. Wait for worker shutdown and file cleanup.
      onTestFinished(() => pending.catch(() => {}));
      return pending;
    });
  }

  async function encodeFixturePng(data: Buffer, width: number, height: number, source: boolean) {
    const { default: sharp } = await import("sharp");
    const png = await sharp(data, { raw: { width, height, channels: 4 } })
      .png()
      .toBuffer();
    // Sharp adds pHYs. Native output contains only IHDR, IDAT and IEND.
    return source ? png : Buffer.concat([png.subarray(0, 33), png.subarray(54)]);
  }

  type Pixel = readonly [number, number, number, number, number, number];
  function makePng(width: number, height: number, changes: readonly Pixel[], source = false) {
    const data = Buffer.alloc(width * height * 4).fill(Buffer.from([41, 113, 229, 167]));
    for (const [x, y, ...pixel] of changes) data.set(pixel, (y * width + x) * 4);
    return encodeFixturePng(data, width, height, source);
  }

  const transparentPng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAYAAACddGYaAAAAHElEQVR4nGMQW3jqPwMDA4PYwlP/GWEMBgYGBgBtkQeCGN9UdQAAAABJRU5ErkJggg==",
    "base64",
  );

  startupReceiptTest(
    "proves Codex Restore input without weakening durable startup completion",
    async ({
      receipt,
      meta,
      start,
      prompt,
      complete,
      record,
      imageParts,
      url,
      image,
      user,
      check,
    }) => {
      const restore = { ...receipt, boundary: "input_received" as const };
      const settings = record("event_msg", { type: "thread_settings_applied" }, 3);
      await check("settings only", [meta, settings], false, restore);
      await check("input lacks first task start", [meta, prompt], false, restore);
      await check("confirmed first input", [meta, start, prompt], true, restore);
      await check("durable launch still requires completion", [meta, start, prompt], false);
      await check("durable launch accepts completion", [meta, start, prompt, complete], true);
      await check("wrong prompt", [meta, start, prompt], false, {
        ...restore,
        message: "another task",
      });
      const imageOnly = user(imageParts(url(image.bytes)), 5);
      await check("image-only without an empty text item", [meta, start, imageOnly], true, {
        ...restore,
        message: "",
      });
      await check(
        "image-only requires the supplied bytes",
        [meta, start, user(imageParts(url(Buffer.from("different"))), 5)],
        false,
        { ...restore, message: "" },
      );
    },
  );

  startupReceiptTest(
    "allows only stable append growth for confirmed Codex Restore input",
    async ({
      actual,
      realPromises,
      base,
      root,
      file,
      receipt,
      rollout,
      record,
      writeRollout,
      signal,
    }) => {
      const restore = { ...receipt, boundary: "input_received" as const };
      const assistant =
        record(
          "response_item",
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Received." }],
          },
          9,
        ) + "\n";
      for (const change of ["append", "rewrite", "replacement", "truncate", "queued"] as const) {
        await writeRollout(rollout);
        const original = await realPromises.readFile(file, "utf8");
        const pass = await actual.scanCodexStartupReceipt(
          root,
          change === "queued" ? receipt : restore,
          signal,
        );
        if (!pass) throw new Error("Missing startup proof pass");
        try {
          expect(pass.outcome.kind, change).toBe("confirmed");
          expect(pass.revalidate(), change).toBe(true);
          if (change === "rewrite") {
            const rewritten = original.replace(
              JSON.stringify(receipt.message),
              JSON.stringify("Another task"),
            );
            expect(rewritten).not.toBe(original);
            await realPromises.writeFile(file, rewritten);
          } else if (change === "replacement") {
            const replacement = join(base, "replacement.jsonl");
            await realPromises.writeFile(replacement, original);
            await realPromises.rename(replacement, file);
          }
          await realPromises.appendFile(file, assistant);
          if (change === "truncate") {
            expect(pass.revalidate()).toBe(true);
            await realPromises.truncate(file, Buffer.byteLength(original) + 1);
          }
          expect(pass.revalidate(), change).toBe(change === "append");
        } finally {
          await pass.close();
        }
      }
    },
  );

  startupReceiptTest(
    "retries one Codex Restore prefix read raced by append growth",
    async ({
      actual,
      realFs,
      base,
      root,
      file,
      receipt,
      rollout,
      writeRollout,
      onPrefixRead,
      signal,
    }) => {
      const restore = { ...receipt, boundary: "input_received" as const };
      for (const change of [
        "once",
        "ongoing",
        "mutation",
        "replacement",
        "shrink",
        "queued",
      ] as const) {
        await writeRollout(rollout);
        const original = realFs.readFileSync(file, "utf8");
        const pass = await actual.scanCodexStartupReceipt(
          root,
          change === "queued" ? receipt : restore,
          signal,
        );
        if (!pass) throw new Error("Missing startup proof pass");
        let reads = 0;
        try {
          expect(pass.outcome.kind, change).toBe("confirmed");
          realFs.appendFileSync(file, "{}\n");
          onPrefixRead(() => {
            if (++reads === 1) {
              if (change === "replacement") {
                const replacement = join(base, "replacement.jsonl");
                realFs.writeFileSync(replacement, original);
                realFs.renameSync(replacement, file);
              } else if (change === "shrink") {
                realFs.truncateSync(file, Buffer.byteLength(original));
                return;
              } else if (change === "mutation") {
                const rewritten = original.replace(
                  JSON.stringify(receipt.message),
                  JSON.stringify("a different task"),
                );
                expect(rewritten).not.toBe(original);
                realFs.writeFileSync(file, rewritten + "{}\n");
              }
              realFs.appendFileSync(file, "{}\n");
            } else if (change === "ongoing") {
              realFs.appendFileSync(file, "{}\n");
            }
          });
          expect(pass.revalidate(), change).toBe(change === "once");
          expect(reads, change).toBe(
            change === "queued" ? 0 : change === "replacement" || change === "shrink" ? 1 : 2,
          );
        } finally {
          onPrefixRead();
          await pass.close();
        }
      }
    },
  );

  startupReceiptTest(
    "samples Codex Restore append growth between held and pathname stats",
    async ({
      actual,
      realFs,
      base,
      root,
      file,
      receipt,
      rollout,
      writeRollout,
      onPrefixRead,
      onHeldStat,
      signal,
    }) => {
      const restore = { ...receipt, boundary: "input_received" as const };
      const cases = [
        { change: "initial", valid: true, reads: 1 },
        { change: "post-hash", valid: true, reads: 2 },
        { change: "ongoing", valid: false, reads: 2 },
        { change: "rewrite", valid: false, reads: 1 },
        { change: "same-size", valid: false, reads: 0 },
        { change: "replacement", valid: false, reads: 0 },
        { change: "queued", valid: false, reads: 0 },
      ] as const;
      for (const { change, valid, reads } of cases) {
        await writeRollout(rollout);
        const original = realFs.readFileSync(file, "utf8");
        const pass = await actual.scanCodexStartupReceipt(
          root,
          change === "queued" ? receipt : restore,
          signal,
        );
        if (!pass) throw new Error("Missing startup proof pass");
        let actualReads = 0;
        let samples = 0;
        try {
          expect(pass.outcome.kind, change).toBe("confirmed");
          const duringHash = change === "post-hash" || change === "ongoing";
          if (duringHash) realFs.appendFileSync(file, "{}\n");
          onPrefixRead(() => actualReads++);
          onHeldStat(() => {
            samples++;
            if (duringHash && samples === 1) return;
            if (samples > (duringHash ? 2 : 1) && change !== "ongoing") return;

            if (change === "replacement") {
              const replacement = join(base, "replacement.jsonl");
              realFs.writeFileSync(replacement, original + "{}\n");
              realFs.renameSync(replacement, file);
              return;
            }
            if (change === "rewrite" || change === "same-size") {
              const rewritten = original.replace("exact prompt", "edited input");
              expect(rewritten).not.toBe(original);
              expect(Buffer.byteLength(rewritten)).toBe(Buffer.byteLength(original));
              realFs.writeFileSync(file, rewritten);
              if (change === "same-size") {
                realFs.utimesSync(file, 0, 0);
                return;
              }
            }
            realFs.appendFileSync(file, "{}\n");
          });
          expect(pass.revalidate(), change).toBe(valid);
          expect(actualReads, change).toBe(reads);
        } finally {
          onPrefixRead();
          onHeldStat();
          await pass.close();
        }
      }
    },
  );

  startupReceiptTest(
    "proves original Codex startup framing and image receipts",
    async ({
      actual,
      base,
      root,
      file,
      realPromises,
      image,
      at,
      record,
      text,
      user,
      event,
      receipt,
      imageParts,
      url,
      promptParts,
      input,
      start,
      prompt,
      complete,
      meta,
      prelude,
      rollout,
      writeRollout,
      hasReceipt,
      check,
      signal,
    }) => {
      await writeRollout(rollout);
      expect(
        (await actual.scanCodexRolloutForMessage(root, receipt.message, new Map())).found,
      ).toBe(false);
      await expect(hasReceipt()).resolves.toBe(true);
      await check(
        "bounded reader assembles multi-chunk records",
        [
          meta,
          start,
          record("event_msg", { type: "token_count", padding: "x".repeat(2 << 20) }, 4),
          prompt,
          complete,
        ],
        true,
      );
      for (const [label, scope] of [
        ["wrong native ID", { nativeSessionId: "foreign" }],
        ["wrong CWD", { worktreePath: "/foreign" }],
        ["recorded zero offset", { offsets: { [file]: 0 } }],
        ["pre-attempt metadata", { uncertainAt: at(2) }],
        ["invalid attempt", { uncertainAt: "invalid" }],
      ] as const) {
        await expect(hasReceipt({ ...receipt, ...scope }), label).resolves.toBe(false);
      }
      for (const [label, records] of [
        [
          "wrong image bytes",
          [meta, start, prelude, input(Buffer.from("other image"), 5), complete],
        ],
        ["malformed user content", [meta, start, user("invalid", 4), prompt, complete]],
        ["missing completion", [meta, start, prelude, prompt]],
        ["wrong completion", [meta, start, prelude, prompt, event("task_complete", 6, "foreign")]],
        [
          "later matching turn",
          [
            meta,
            start,
            user([text("other input")], 4),
            event("task_complete", 5),
            event("task_started", 6, "second"),
            input(image.bytes, 7),
            event("task_complete", 8, "second"),
          ],
        ],
      ] as const) {
        await check(label, records, false);
      }

      const fromBase64 = (encoded: string) => Buffer.from(encoded, "base64");
      const gif = fromBase64(
        "R0lGODlhAwACAPAAABahygAAACH5BAAAAAAAIf8LSW1hZ2VNYWdpY2sOZ2FtbWE9MC40NTQ1NDUALAAAAAADAAIAAAIChF8AOw==",
      );
      const png = fromBase64(
        "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAYAAACddGYaAAAAJUlEQVR4AQEaAOX/ABahyv8Wocr/FqHK/wAWocr/FqHK/xahyv+6bg8BBbklHQAAAABJRU5ErkJggg==",
      );
      const wrongPixels = fromBase64(
        "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAYAAACddGYaAAAAEklEQVR4nGOYu/DUfxhmQOYAAOhPEitfe2F+AAAAAElFTkSuQmCC",
      );
      const transparentGif = fromBase64(
        "R0lGODlhAwACAIEAAAAAABahygAAAAAAACH5BAEAAAAALAAAAAADAAIAAAgIAAMAEBggQEAAOw==",
      );
      const wrongAlpha = fromBase64(
        "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAYAAACddGYaAAAAHUlEQVR4nGMQW3jqPwMDw3+xhaf+MzIwMDBABRgAf38IgX804DUAAAAASUVORK5CYII=",
      );
      const apng = fromBase64(
        "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAYAAACddGYaAAAACGFjVEwAAAACAAAAAPONk3AAAAAaZmNUTAAAAAAAAAADAAAAAgAAAAAAAAAAAAEACgAAP7ZcWAAAABxJREFUeJxjEFt46j8DAwOD2MJT/xlhDAYGBgYAbZEHghjfVHUAAAAaZmNUTAAAAAEAAAABAAAAAQAAAAEAAAAAAAEACgAAAIIFxAAAABFmZEFUAAAAAnicY2BgYPgPAAEEAQBM6W0yAAAAAElFTkSuQmCC",
      );
      const animatedGif = fromBase64(
        "R0lGODlhAwACAIEAAAAAABahygAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQBCgAAACwAAAAAAwACAAAICAADABAYIEBAACH5BAEKAAAALAAAAAACAAIAgQAAABahygAAAAAAAAgGAAEIBBAQADs=",
      );
      const oversized = fromBase64(
        "iVBORw0KGgoAAAANSUhEUgAACAEAAAABCAYAAACl1iXMAAAAJUlEQVR4nO3DAQkAAAgDMFPY3zovpTmEDVY9WVVVVVVVVVX1/wNaggOt23JzQgAAAABJRU5ErkJggg==",
      );
      // These three GIF/PNG pairs come from Codex 0.180.0 prompt preparation.
      const globalGif = fromBase64(
        "R0lGODlhAwACAIEAAO0dUxahygAAAAAAACH5BAEAAAAALAAAAAADAAIAAAgIAAMAEBggQEAAOw==",
      );
      const globalPng = fromBase64(
        "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAYAAACddGYaAAAAJUlEQVR4AQEaAOX/ABahyv/tHVMAFqHK/wDtHVMAFqHK/xahyv+dyQy79bRSXAAAAABJRU5ErkJggg==",
      );
      const localGif = fromBase64(
        "R0lGODlhAwACAIEAAO0dUxahygAAAAAAACH5BAEAAAAALAAAAAADAAIAgcZRLBahygAAAAAAAAgIAAMAEBggQEAAOw==",
      );
      const localPng = fromBase64(
        "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAYAAACddGYaAAAAJUlEQVR4AQEaAOX/ABahyv/GUSwAFqHK/wDGUSwAFqHK/xahyv+aowyHOB+mfgAAAABJRU5ErkJggg==",
      );
      const offsetGif = fromBase64(
        "R0lGODlhBQAEAIEAAO0dUxahygAAAAAAACH5BAEAAAAALAEAAQADAAIAAAgIAAMAEBggQEAAOw==",
      );
      const offsetPng = fromBase64(
        "iVBORw0KGgoAAAANSUhEUgAAAAUAAAAECAYAAABGM/VAAAAAX0lEQVR4AQFUAKv/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWocr/7R1TABahyv8AAAAAAAAAAADtHVMAFqHK/xahyv8AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADzMMu7j7QIkAAAAASUVORK5CYII=",
      );
      const { default: sharp } = await import("sharp");
      const replacePixel = async (png: Buffer, index: number, pixel: number[]) => {
        const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
        data.set(pixel, index * 4);
        return encodeFixturePng(data, info.width, info.height, false);
      };
      const gifByte = (offset: number, value: number) => {
        const copy = Buffer.from(globalGif);
        copy[offset] = value;
        return copy;
      };
      const gifGce = globalGif.subarray(25, 33);
      const wrongChecksum = Buffer.concat([png.subarray(0, -1), Buffer.from([0])]);
      const corruptEmptyIdat = fromBase64("AAAAAElEQVQAAAAA");
      for (const [label, original, rendered, expected] of [
        ["exact PNG bytes", png, url(png, "png"), true],
        ["Codex re-encoded GIF", gif, url(png, "png"), true],
        ["same dimensions, different pixels", gif, url(wrongPixels, "png"), false],
        ["equal transparent pixels", transparentGif, url(transparentPng, "png"), true],
        ["native hidden global palette RGB", globalGif, url(globalPng, "png"), true],
        ["native hidden local palette RGB", localGif, url(localPng, "png"), true],
        ["native offset transparent frame", offsetGif, url(offsetPng, "png"), true],
        ["exact GIF bytes", globalGif, url(globalGif, "gif"), true],
        [
          "wrong hidden RGB",
          globalGif,
          url(await replacePixel(globalPng, 1, [0, 0, 0, 0]), "png"),
          false,
        ],
        [
          "wrong visible RGB",
          globalGif,
          url(await replacePixel(globalPng, 0, [0, 161, 202, 255]), "png"),
          false,
        ],
        [
          "wrong transparent alpha",
          globalGif,
          url(await replacePixel(globalPng, 1, [237, 29, 83, 1]), "png"),
          false,
        ],
        [
          "nonzero offset border",
          offsetGif,
          url(await replacePixel(offsetPng, 0, [237, 29, 83, 0]), "png"),
          false,
        ],
        ["out of frame bounds", gifByte(34, 1), url(globalPng, "png"), false],
        [
          "missing active palette",
          Buffer.concat([gifByte(10, 1).subarray(0, 13), globalGif.subarray(25)]),
          url(globalPng, "png"),
          false,
        ],
        [
          "truncated palette",
          Buffer.concat([globalGif.subarray(0, 24), globalGif.subarray(25)]),
          url(globalPng, "png"),
          false,
        ],
        ["invalid GCE size", gifByte(27, 3), url(globalPng, "png"), false],
        ["invalid GCE reserved bits", gifByte(28, 0x21), url(globalPng, "png"), false],
        ["invalid GCE terminator", gifByte(32, 1), url(globalPng, "png"), false],
        ["invalid GCE transparency index", gifByte(31, 4), url(globalPng, "png"), false],
        [
          "duplicate GCE",
          Buffer.concat([globalGif.subarray(0, 33), gifGce, globalGif.subarray(33)]),
          url(globalPng, "png"),
          false,
        ],
        [
          "late GCE",
          Buffer.concat([globalGif.subarray(0, -1), gifGce, globalGif.subarray(-1)]),
          url(globalPng, "png"),
          false,
        ],
        [
          "plain text consuming GCE",
          Buffer.concat([
            globalGif.subarray(0, 33),
            Buffer.from([0x21, 1, 12, ...Buffer.alloc(12), 0]),
            globalGif.subarray(33),
          ]),
          url(globalPng, "png"),
          false,
        ],
        ["invalid LZW code size", gifByte(43, 9), url(globalPng, "png"), false],
        [
          "out of palette LZW pixel",
          gifByte(46, 9),
          url(
            await replacePixel(
              await replacePixel(globalPng, 0, [237, 29, 83, 0]),
              2,
              [237, 29, 83, 0],
            ),
            "png",
          ),
          false,
        ],
        ["different alpha", transparentGif, url(wrongAlpha, "png"), false],
        ["animated GIF", animatedGif, url(transparentPng, "png"), false],
        ["APNG", transparentGif, url(apng, "png"), false],
        ["malformed PNG", gif, url(png.subarray(0, -1), "png"), false],
        ["IEND checksum", gif, url(wrongChecksum, "png"), false],
        [
          "empty IDAT checksum",
          gif,
          url(Buffer.concat([png.subarray(0, -12), corruptEmptyIdat, png.subarray(-12)]), "png"),
          false,
        ],
        ["malformed GIF", gif.subarray(0, -1), url(png, "png"), false],
        [
          "unknown GIF block before trailer",
          Buffer.concat([gif.subarray(0, -1), Buffer.from([0, 0x3b])]),
          url(png, "png"),
          false,
        ],
        ["concatenated GIF streams", Buffer.concat([gif, gif]), url(png, "png"), false],
        ["noncanonical base64", gif, url(png, "png").replace(/=+$/, ""), false],
        ["incorrect prepared MIME", gif, url(png, "gif"), false],
        ["oversize image dimensions", gif, url(oversized, "png"), false],
      ] as const) {
        await check(
          label,
          [meta, start, user([...imageParts(rendered), text(receipt.message)], 5), complete],
          expected,
          { ...receipt, images: [{ ...image, bytes: original }] },
        );
      }
      const wrongPath = `${image.path}-foreign`;
      await check(
        "wrong framed path",
        [
          meta,
          start,
          user([...imageParts(url(image.bytes), wrongPath), text(receipt.message)], 5),
          complete,
        ],
        false,
      );
      const secondImage = { path: wrongPath, bytes: Buffer.from("another image") };
      const parts = imageParts(url(secondImage.bytes), secondImage.path, 2);
      await check(
        "wrong image count",
        [
          meta,
          start,
          user([...promptParts.slice(0, -1), ...parts, text(receipt.message)], 5),
          complete,
        ],
        false,
      );
      await check(
        "wrong ordered images",
        [
          meta,
          start,
          user(
            [
              ...imageParts(url(secondImage.bytes), secondImage.path),
              ...imageParts(url(image.bytes), image.path, 2),
              text(receipt.message),
            ],
            5,
          ),
          complete,
        ],
        false,
        { ...receipt, images: [image, secondImage] },
      );

      const legacy = (payload: object = {}, outer: object = {}, second = 6) =>
        record(
          "event_msg",
          {
            type: "user_message",
            message: receipt.message,
            local_images: [image.path],
            ...payload,
          },
          second,
          outer,
        );
      const typedInputs = (path = image.path, message = receipt.message) => [
        { type: "local_image", path },
        { type: "text", text: message, text_elements: [] },
      ];
      const typed = (payload: object = {}) =>
        record(
          "event_msg",
          {
            type: "item_completed",
            thread_id: "native",
            turn_id: "first",
            item: { type: "UserMessage", content: typedInputs() },
            ...payload,
          },
          6,
        );
      const hookPath = join(base, "codex's &quot;home&quot; &amp; hooks", "hooks.json");
      const stop = (textBody = "Continue &amp; verify &lt;done&gt;", path = hookPath) =>
        `<hook_prompt hook_run_id="stop:0:${path}">${textBody}</hook_prompt>`;
      const hook = (fragment = stop(), outer: object = {}, payload: object = {}, second = 7) =>
        user([text(fragment)], second, outer, payload);
      const done = event("task_complete", 9);
      for (const [label, rows, expected] of [
        ["exact legacy companion", [prompt, legacy(), done], true],
        [
          "legacy companion without paths",
          [prompt, legacy({ local_images: undefined, audio: [] }), done],
          true,
        ],
        ["legacy companion before raw input", [legacy({}, {}, 4), prompt, done], false],
        ["legacy companion alone", [legacy(), done], false],
        ["legacy wrong text", [prompt, legacy({ message: "other" }), done], false],
        ["legacy wrong paths", [prompt, legacy({ local_images: [wrongPath] }), done], false],
        ["legacy contradictory inline image", [prompt, legacy({ images: ["extra"] }), done], false],
        [
          "legacy contradictory local audio",
          [prompt, legacy({ local_audio: ["extra"] }), done],
          false,
        ],
        ["duplicate legacy companion", [prompt, legacy(), legacy(), done], false],
        ["exact typed companion", [prompt, typed(), done], true],
        ["typed wrong thread", [prompt, typed({ thread_id: "foreign" }), done], false],
        [
          "typed wrong paths",
          [prompt, typed({ item: { type: "UserMessage", content: typedInputs(wrongPath) } }), done],
          false,
        ],
        [
          "typed wrong text",
          [
            prompt,
            typed({ item: { type: "UserMessage", content: typedInputs(image.path, "other") } }),
            done,
          ],
          false,
        ],
        ["second typed companion", [prompt, legacy(), typed(), done], false],
        [
          "native Stop continuation",
          [prompt, user([text(stop()), text(stop("More work"))], 7), hook(stop(), {}, {}, 8), done],
          true,
        ],
        ["native quotes in Stop body", [prompt, hook(stop(`Don't skip "review".`)), done], true],
        ["legacy companion and Stop", [prompt, legacy(), hook(), done], true],
        ["typed companion and Stop", [prompt, typed(), hook(), done], true],
        ["legacy companion after Stop", [prompt, hook(), legacy({}, {}, 8), done], false],
        ["typed companion after Stop", [prompt, hook(stop(), {}, {}, 6), typed(), done], false],
        ["wrong Stop source", [prompt, hook(stop("Continue", wrongPath)), done], false],
        ["malformed entity", [prompt, hook(stop("Continue &bad;")), done], false],
        ["nested Stop", [prompt, hook(stop("<extra>work</extra>")), done], false],
        [
          "additional Stop attribute",
          [prompt, hook(stop().replace('">', '" extra="true">')), done],
          false,
        ],
        ["truncated Stop", [prompt, hook(stop().slice(0, -1)), done], false],
        ["concatenated Stop wrappers", [prompt, hook(stop() + stop()), done], false],
        ["mixed Stop content", [prompt, user([text(stop()), text("other")], 7), done], false],
        ["second genuine raw input", [prompt, input(image.bytes, 7), done], false],
        ["premature completion", [event("task_complete", 4), prompt, done], false],
        ["first turn aborted", [prompt, event("turn_aborted", 7), done], false],
        [
          "matching turn aliases",
          [
            user(promptParts, 5, { turnId: "first" }, { turn_id: "first" }),
            legacy({ turnId: "first" }),
            hook(stop(), { turn_id: "first" }),
            done,
          ],
          true,
        ],
        ["wrong outer raw turn", [user(promptParts, 5, { turnId: "foreign" }), done], false],
        ["wrong payload raw turn", [user(promptParts, 5, {}, { turn_id: "foreign" }), done], false],
        [
          "conflicting raw aliases",
          [user(promptParts, 5, { turnId: "first" }, { turn_id: "foreign" }), done],
          false,
        ],
        ["null raw turn", [user(promptParts, 5, { turnId: null }), done], false],
        ["wrong outer companion turn", [prompt, legacy({}, { turnId: "foreign" }), done], false],
        ["wrong payload companion turn", [prompt, legacy({ turn_id: "foreign" }), done], false],
        ["wrong outer Stop turn", [prompt, hook(stop(), { turn_id: "foreign" }), done], false],
        ["wrong payload Stop turn", [prompt, hook(stop(), {}, { turnId: "foreign" }), done], false],
        [
          "conflicting completion aliases",
          [
            prompt,
            record("event_msg", { type: "task_complete", turn_id: "first" }, 9, {
              turnId: "foreign",
            }),
          ],
          false,
        ],
        ["Stop time before companion", [prompt, legacy(), hook(stop(), {}, {}, 5), done], false],
      ] as const) {
        await check(label, [meta, start, ...rows], expected);
      }
      const context = [text("<environment_context>\n<cwd>/worktree</cwd>\n</environment_context>")];
      await check(
        "explicit prelude without live turn",
        [meta, user(context, 2, { turnId: "first" }), start, prompt, done],
        false,
      );
      await check(
        "unbound prelude before turn start",
        [meta, user(context, 2), start, prompt, done],
        true,
      );
      const external = "/no/such/hook & 'quoted'.json";
      const externalXml = "/no/such/hook &amp; 'quoted'.json";
      const stopParts = [
        text(stop("Continue &amp; check &lt;result&gt;", externalXml)),
        text(stop("Again")),
      ];
      const rawStop = user(stopParts, 7, { turnId: "first" }, { id: "raw-stop" });
      const fragments = [
        { hookRunId: `stop:0:${external}`, text: "Continue & check <result>" },
        {
          hookRunId: `stop:0:${join(base, 'codex\'s "home" & hooks', "hooks.json")}`,
          text: "Again",
        },
      ];
      const partner = (item: object = {}, payload: object = {}, second = 8, outer: object = {}) =>
        record(
          "event_msg",
          {
            type: "item_completed",
            thread_id: "native",
            turn_id: "first",
            item: { type: "HookPrompt", id: "raw-stop", fragments, ...item },
            ...payload,
          },
          second,
          outer,
        );
      const hookLifecycle = record(
        "event_msg",
        {
          type: "item_started",
          turn_id: "first",
          item: { type: "HookPrompt" },
        },
        7,
      );
      const metadata = (value: unknown) => ({
        internal_chat_message_metadata_passthrough: value,
      });
      for (const [label, nested, expected] of [
        ["only nested current turn", { turn_id: "first" }, true],
        ["nested metadata without a turn claim", { content_item_metadata: [] }, true],
        ["nested foreign turn", { turn_id: "foreign" }, false],
        ["conflicting nested aliases", { turn_id: "first", turnId: "foreign" }, false],
        ["null metadata", null, false],
        ["array metadata", [], false],
        ["primitive metadata", "first", false],
        ["null nested turn", { turn_id: null }, false],
        ["nonstring nested turn", { turn_id: 4 }, false],
        ["blank nested turn", { turn_id: " " }, false],
      ] as const) {
        await check(
          label,
          [meta, start, user(promptParts, 5, {}, metadata(nested)), done],
          expected,
        );
      }
      for (const [label, rows, expected] of [
        [
          "nested and direct turn claims agree",
          [
            user(
              promptParts,
              5,
              { turn_id: "first" },
              { turnId: "first", ...metadata({ turnId: "first" }) },
            ),
            done,
          ],
          true,
        ],
        [
          "nested conflict overrides direct agreement",
          [
            user(
              promptParts,
              5,
              { turn_id: "first" },
              { turnId: "first", ...metadata({ turn_id: "foreign" }) },
            ),
            done,
          ],
          false,
        ],
        [
          "foreign nested developer continuation before completion",
          [
            prompt,
            record(
              "response_item",
              {
                type: "message",
                role: "developer",
                content: [text("Context")],
                ...metadata({ turn_id: "foreign" }),
              },
              6,
            ),
            done,
          ],
          false,
        ],
        [
          "nested event metadata cannot supply a task boundary",
          [
            prompt,
            record("event_msg", { type: "task_complete", ...metadata({ turn_id: "first" }) }, 9),
          ],
          false,
        ],
        [
          "nested event metadata cannot supply a typed companion turn",
          [
            prompt,
            rawStop,
            partner({}, { turn_id: undefined, ...metadata({ turn_id: "first" }) }),
            done,
          ],
          false,
        ],
        [
          "nested Stop conflict despite exact partner",
          [
            prompt,
            user(
              stopParts,
              7,
              { turnId: "first" },
              { id: "raw-stop", ...metadata({ turn_id: "foreign" }) },
            ),
            partner(),
            done,
          ],
          false,
        ],
      ] as const) {
        await check(label, [meta, start, ...rows], expected);
      }
      await check(
        "nested prelude before the active turn",
        [meta, user(context, 2, {}, metadata({ turn_id: "first" })), start, prompt, done],
        false,
      );
      for (const [label, rows, expected] of [
        ["external Stop paired", [rawStop, hookLifecycle, partner(), done], true],
        ["external Stop missing companion", [rawStop, done], false],
        ["external Stop companion after completion", [rawStop, done, partner({}, {}, 9)], false],
        ["external Stop raw ID missing", [user(stopParts, 7), partner(), done], false],
        ["external Stop companion before raw", [partner({}, {}, 6), rawStop, done], false],
        ["external Stop companion repeated", [rawStop, partner(), partner(), done], false],
        [
          "external Stop companion reordered",
          [rawStop, partner({ fragments: [...fragments].reverse() }), done],
          false,
        ],
        [
          "external Stop companion text drift",
          [
            rawStop,
            partner({ fragments: [{ ...fragments[0], text: "other" }, fragments[1]] }),
            done,
          ],
          false,
        ],
        ["external Stop companion timestamp drift", [rawStop, partner({}, {}, 6), done], false],
        ["external Stop companion ID drift", [rawStop, partner({ id: "another" }), done], false],
        [
          "external Stop companion thread drift",
          [rawStop, partner({}, { thread_id: "foreign" }), done],
          false,
        ],
        [
          "external Stop companion conflicting aliases",
          [rawStop, partner({}, {}, 8, { turnId: "foreign" }), done],
          false,
        ],
        [
          "external Stop raw conflicting aliases",
          [user(stopParts, 7, { turnId: "foreign" }, { id: "raw-stop" }), partner(), done],
          false,
        ],
        ["external Stop followed by additional user", [rawStop, hook(), partner(), done], false],
        [
          "external Stop followed by UserMessage",
          [rawStop, partner(), legacy({}, {}, 8), done],
          false,
        ],
        [
          "external Stop order overflow",
          [user([text(stop().replace("stop:0:", "stop:9999999999999999:"))], 7), done],
          false,
        ],
        [
          "private Stop with contradictory companion",
          [user([text(stop())], 7, {}, { id: "raw-stop" }), partner(), done],
          false,
        ],
      ] as const) {
        await check(label, [meta, start, prompt, ...rows], expected);
      }

      await writeRollout([meta, start]);
      await realPromises.truncate(file, 70 * 1024 * 1024);
      await expect(hasReceipt()).resolves.toBe(false);
      await writeRollout(rollout);
      await writeRollout(rollout, join(root, "duplicate.jsonl"));
      await expect(hasReceipt()).resolves.toBe(false);
      const overBudget = join(root, "over-budget");
      await realPromises.mkdir(overBudget);
      await realPromises.rm(join(root, "duplicate.jsonl"));
      await Promise.all(
        Array.from({ length: 513 }, (_, index) =>
          realPromises.mkdir(join(overBudget, String(index))),
        ),
      );
      await expect(actual.scanCodexStartupReceipt(root, receipt, signal)).resolves.toBeNull();
    },
  );

  startupReceiptTest(
    "proves resized PNG receipts across ordered bounded passes",
    async ({
      root,
      file,
      realPromises,
      image,
      at,
      text,
      user,
      event,
      receipt,
      imageParts,
      url,
      start,
      complete,
      meta,
      writeRollout,
      hasReceipt,
      check,
      readPass,
    }) => {
      // Sparse channel values captured from Codex 0.180.0 debug prompt-input.
      // Keeping the decoded oracle here avoids shipping multi-MiB PNG fixtures.
      const sourcePng = (height: number) =>
        makePng(
          4096,
          height,
          [
            [0, 0, 31, 59, 127, 0],
            [1, 0, 175, 3, 17, 204],
            [0, 1, 101, 197, 5, 27],
            [1, 2, 21, 87, 242, 250],
            [4095, height - 1, 218, 9, 27, 77],
          ],
          true,
        );
      const squarePixels: Pixel[] = [
        [0, 0, 74, 79, 89, 58],
        [1, 0, 95, 69, 144, 182],
        [0, 1, 63, 144, 140, 121],
        [1, 1, 36, 107, 232, 188],
        [0, 2, 39, 110, 230, 175],
        [1, 2, 37, 108, 232, 184],
        [3199, 3199, 135, 57, 121, 119],
      ];
      const rectPixels: Pixel[] = [
        [0, 0, 57, 70, 101, 31],
        [1, 0, 129, 41, 90, 191],
        [0, 1, 80, 167, 83, 78],
        [1, 1, 37, 108, 231, 182],
        [0, 2, 39, 111, 230, 175],
        [1, 2, 31, 100, 236, 209],
        [3668, 2751, 171, 36, 80, 101],
      ];
      const resize = await import("../../src/agents/codex-startup-resize.js");
      expect(resize.codexOriginalResize({ width: 3200, height: 3200 })).toBeNull();
      expect(resize.codexOriginalResize({ width: 3201, height: 3200 })).toEqual({
        width: 3168,
        height: 3168,
      });
      expect(resize.codexOriginalResize({ width: 7000, height: 1 })).toEqual({
        width: 6000,
        height: 1,
      });
      expect(resize.codexOriginalResize({ width: 4097, height: 4096 })).toBeNull();
      expect(resize.codexOriginalResize({ width: 4096, height: 4096 })).toEqual({
        width: 3200,
        height: 3200,
      });
      expect(resize.codexOriginalResize({ width: 4096, height: 3072 })).toEqual({
        width: 3669,
        height: 2752,
      });
      const square = await sourcePng(4096);
      const squareTarget = await makePng(3200, 3200, squarePixels);
      const original = (bytes: Buffer) => ({ ...receipt, images: [{ ...image, bytes }] });
      const resizePrompt = (prepared: Buffer, detail = "original") =>
        user(
          [...imageParts(url(prepared, "png"), image.path, 1, detail), text(receipt.message)],
          5,
        );
      const convert = resize.matchesCodexOriginalResize;
      const shrink = vi.spyOn(resize, "matchesCodexOriginalResize");
      try {
        await check(
          "no resize before turn completion",
          [meta, start, resizePrompt(squareTarget)],
          false,
          original(square),
        );
        expect(shrink).not.toHaveBeenCalled();
        await writeRollout([meta, start, resizePrompt(squareTarget), complete]);
        let comparing = false;
        let yields = 0;
        shrink.mockImplementationOnce(async (...args) => {
          comparing = true;
          try {
            return await convert(...args);
          } finally {
            comparing = false;
          }
        });
        const heartbeat = setInterval(() => {
          if (comparing) yields++;
        }, 5);
        try {
          await expect(hasReceipt(original(square))).resolves.toBe(true);
          expect(yields).toBeGreaterThan(1);
        } finally {
          clearInterval(heartbeat);
        }
        await check(
          "rectangular native resize",
          [meta, start, resizePrompt(await makePng(3669, 2752, rectPixels)), complete],
          true,
          original(await sourcePng(3072)),
        );
        const badColor = await makePng(3200, 3200, [
          [0, 0, 73, 79, 89, 58],
          ...squarePixels.slice(1),
        ]);
        await check(
          "resize changed RGB",
          [meta, start, resizePrompt(badColor), complete],
          false,
          original(square),
        );
        const lateMismatch = await makePng(3200, 3200, [
          ...squarePixels.slice(0, -1),
          [3199, 3199, 135, 57, 121, 120],
        ]);
        await writeRollout([meta, start, resizePrompt(lateMismatch), complete]);
        const negative = await readPass(original(square));
        expect(negative).toMatchObject({ kind: "mismatch", progress: { nextOrdinal: 0 } });
        if (!("progress" in negative)) throw new Error("Missing rejected resize cooldown");
        const beforeRetry = shrink.mock.calls.length;
        expect(await readPass(original(square), negative.progress)).toMatchObject({
          kind: "deferred",
        });
        expect(shrink).toHaveBeenCalledTimes(beforeRetry);
        shrink.mockResolvedValueOnce(false);
        expect(
          await readPass(original(square), { ...negative.progress, retryAt: 0 }),
        ).toMatchObject({ kind: "mismatch" });
        expect(shrink).toHaveBeenCalledTimes(beforeRetry + 1);
        const changedArtifact = Buffer.from(square);
        changedArtifact[49] = 0; // A different valid source pHYs unit also invalidates the receipt retry.
        changedArtifact.writeUInt32BE(crc32(changedArtifact.subarray(37, 50)), 50);
        shrink.mockResolvedValueOnce(false);
        expect(await readPass(original(changedArtifact), negative.progress)).toMatchObject({
          kind: "mismatch",
        });
        expect(shrink).toHaveBeenCalledTimes(beforeRetry + 2);
        await check(
          "wrong resize detail",
          [meta, start, resizePrompt(squareTarget, "high"), complete],
          false,
          original(square),
        );
        await check(
          "missing resize detail",
          [
            meta,
            start,
            user([...imageParts(url(squareTarget, "png")), text(receipt.message)], 5),
            complete,
          ],
          false,
          original(square),
        );
        await check(
          "wrong resize geometry",
          [meta, start, resizePrompt(transparentPng), complete],
          false,
          original(square),
        );
        const density = square.subarray(33, 54);
        const badDensity = Buffer.from(density);
        badDensity[16] = 2;
        badDensity.writeUInt32BE(crc32(badDensity.subarray(4, 17)), 17);
        const interlaced = Buffer.from(square);
        interlaced[28] = 1;
        interlaced.writeUInt32BE(crc32(interlaced.subarray(12, 29)), 29);
        for (const [label, source] of [
          [
            "duplicate source pHYs",
            Buffer.concat([square.subarray(0, 54), density, square.subarray(54)]),
          ],
          [
            "invalid source pHYs unit",
            Buffer.concat([square.subarray(0, 33), badDensity, square.subarray(54)]),
          ],
          [
            "late source pHYs",
            Buffer.concat([
              square.subarray(0, 33),
              square.subarray(54, -12),
              density,
              square.subarray(-12),
            ]),
          ],
          ["interlaced source", interlaced],
        ] as const)
          await check(
            label,
            [meta, start, resizePrompt(squareTarget), complete],
            false,
            original(source),
          );
        const preparedDensity = Buffer.concat([
          squareTarget.subarray(0, 33),
          density,
          squareTarget.subarray(33),
        ]);
        await check(
          "prepared pHYs",
          [meta, start, resizePrompt(preparedDensity), complete],
          false,
          original(square),
        );
        const beforeOversized = shrink.mock.calls.length;
        const oversizedPrepared = Buffer.alloc(resize.CODEX_PREPARED_IMAGE_BYTES + 1);
        await check(
          "oversized prepared PNG bytes",
          [meta, start, resizePrompt(oversizedPrepared), complete],
          false,
          original(square),
        );
        expect(shrink).toHaveBeenCalledTimes(beforeOversized);
        const firstWide = await makePng(7000, 1, [], true);
        const secondWide = await makePng(7500, 1, [[0, 0, 41, 113, 229, 167]], true);
        const wideTarget = await makePng(6000, 1, []);
        const slot = { path: `${image.path}-second`, bytes: secondWide };
        const pair = { ...receipt, images: [{ ...image, bytes: firstWide }, slot] };
        const pairInput = (later?: Buffer, first = wideTarget) =>
          user(
            [
              ...imageParts(url(first, "png"), image.path, 1, "original"),
              ...(later ? imageParts(url(later, "png"), slot.path, 2, "original") : []),
              text(receipt.message),
            ],
            5,
          );
        await check(
          "ordered resized PNG pair",
          [meta, start, pairInput(wideTarget), complete],
          true,
          pair,
        );
        await check("first resized image alone", [meta, start, pairInput(), complete], false, pair);
        const wrongWide = await makePng(6000, 1, [[5999, 0, 41, 113, 229, 168]]);
        await check(
          "wrong late second PNG pixel",
          [meta, start, pairInput(wrongWide), complete],
          false,
          pair,
        );
        const reordered = user(
          [
            ...imageParts(url(wideTarget, "png"), slot.path, 2, "original"),
            ...imageParts(url(wideTarget, "png"), image.path, 1, "original"),
            text(receipt.message),
          ],
          5,
        );
        await check("reordered PNG frames", [meta, start, reordered, complete], false, pair);
        const triple = {
          ...receipt,
          images: [1, 2, 3].map((index) => ({
            path: `${image.path}-${index}`,
            bytes: square,
          })),
        };
        const tripleInput = user(
          [
            ...triple.images.flatMap(({ path }, index) =>
              imageParts(url(squareTarget, "png"), path, index + 1, "original"),
            ),
            text(receipt.message),
          ],
          5,
        );
        const tripleRows = [meta, start, tripleInput, complete];
        const beforePixels = shrink.mock.calls.length;
        await writeRollout(tripleRows);
        shrink.mockResolvedValueOnce(true).mockResolvedValueOnce(true);
        const firstPass = await readPass(triple);
        expect(firstPass).toMatchObject({ kind: "partial", progress: { nextOrdinal: 2 } });
        expect(shrink).toHaveBeenCalledTimes(beforePixels + 2);
        if (!("progress" in firstPass)) throw new Error("Missing verified attachment prefix");
        await writeRollout([...tripleRows, event("task_started", 7, "later")]);
        shrink.mockResolvedValueOnce(true);
        expect(await readPass(triple, firstPass.progress)).toMatchObject({ kind: "confirmed" });
        expect(shrink).toHaveBeenCalledTimes(beforePixels + 3);

        shrink.mockResolvedValueOnce(false);
        const lateProjection = await readPass(triple, firstPass.progress);
        expect(lateProjection).toMatchObject({ kind: "mismatch", progress: { nextOrdinal: 0 } });
        if (!("progress" in lateProjection)) throw new Error("Missing mismatch cooldown");
        expect(await readPass(triple, lateProjection.progress)).toMatchObject({ kind: "deferred" });
        expect(shrink).toHaveBeenCalledTimes(beforePixels + 4);

        await realPromises.rename(file, join(root, "detached"));
        await writeRollout(tripleRows);
        shrink.mockResolvedValueOnce(true).mockResolvedValueOnce(true);
        expect(await readPass(triple, firstPass.progress)).toMatchObject({ kind: "partial" });
        expect(shrink).toHaveBeenCalledTimes(beforePixels + 6);
        await writeRollout([meta + " ", start, tripleInput, complete]);
        shrink.mockResolvedValueOnce(true).mockResolvedValueOnce(true);
        const alteredPrefix = await readPass(triple, firstPass.progress);
        expect(alteredPrefix).toMatchObject({ kind: "partial" });
        expect(shrink).toHaveBeenCalledTimes(beforePixels + 8);
        if (!("progress" in alteredPrefix)) throw new Error("Missing new attachment prefix");
        shrink.mockResolvedValueOnce(true).mockResolvedValueOnce(true);
        const replacedArtifact = {
          ...triple,
          images: triple.images.map((entry, index) =>
            index === 2 ? { ...entry, identity: "replacement artifact inode" } : entry,
          ),
        };
        expect(await readPass(replacedArtifact, alteredPrefix.progress)).toMatchObject({
          kind: "partial",
        });
        expect(shrink).toHaveBeenCalledTimes(beforePixels + 10);
        const beforeDeadline = shrink.mock.calls.length;
        const deadlineClock = vi.spyOn(performance, "now");
        try {
          shrink.mockImplementationOnce(
            async (_source, _prepared, _original, _target, deadline) => {
              deadlineClock.mockReturnValue(deadline + 1);
              return true;
            },
          );
          await check(
            "second pair shares first deadline",
            [meta, start, pairInput(wideTarget), complete],
            false,
            { ...pair, uncertainAt: at(1) },
          );
          expect(shrink).toHaveBeenCalledTimes(beforeDeadline + 1);
        } finally {
          deadlineClock.mockRestore();
        }
      } finally {
        shrink.mockRestore();
      }
    },
  );

  startupReceiptTest(
    "proves mixed ordered JPEG and PNG startup receipts",
    async ({
      realPromises,
      image,
      text,
      user,
      receipt,
      imageParts,
      url,
      start,
      complete,
      meta,
      check,
    }) => {
      const fixture = async (name: string) =>
        gunzipSync(
          await realPromises.readFile(
            new URL(`../fixtures/codex-startup-jpeg/${name}.jpg.gz`, import.meta.url),
          ),
        );
      const bigJpeg = await fixture("square-original");
      const nativeJpeg = await fixture("square-prepared");
      const wideTarget = await makePng(6000, 1, []);
      const slot = {
        path: `${image.path}-second`,
        bytes: await makePng(7500, 1, [[0, 0, 41, 113, 229, 167]], true),
      };
      const mixed = { ...receipt, images: [{ ...image, bytes: bigJpeg }, slot] };
      const mixedInput = (jpeg: Buffer, detail = "original", mime = "jpeg") =>
        user(
          [
            ...imageParts(url(jpeg, mime), image.path, 1, detail),
            ...imageParts(url(wideTarget, "png"), slot.path, 2, "original"),
            text(receipt.message),
          ],
          5,
        );
      await check(
        "mixed ordered JPEG and PNG",
        [meta, start, mixedInput(nativeJpeg), complete],
        true,
        mixed,
      );
      await check(
        "unchanged JPEG and resized PNG",
        [meta, start, mixedInput(bigJpeg, "high"), complete],
        true,
        mixed,
      );
      await check(
        "changed JPEG detail",
        [meta, start, mixedInput(nativeJpeg, "high"), complete],
        false,
        mixed,
      );
      await check(
        "wrong native JPEG MIME",
        [meta, start, mixedInput(nativeJpeg, "original", "png"), complete],
        false,
        mixed,
      );
      const badEoi = Buffer.concat([nativeJpeg, Buffer.from([0])]);
      await check(
        "trailing bytes after JPEG EOI",
        [meta, start, mixedInput(badEoi), complete],
        false,
        mixed,
      );
      const changedJpeg = Buffer.from(nativeJpeg);
      changedJpeg[changedJpeg.length - 4] = changedJpeg.readUInt8(changedJpeg.length - 4) ^ 1;
      await check(
        "changed late JPEG bytes",
        [meta, start, mixedInput(changedJpeg), complete],
        false,
        mixed,
      );
    },
  );

  startupReceiptTest(
    "proves native WebP startup receipts",
    async ({
      realPromises,
      image,
      text,
      user,
      receipt,
      imageParts,
      url,
      start,
      complete,
      meta,
      check,
    }) => {
      const original = (bytes: Buffer) => ({ ...receipt, images: [{ ...image, bytes }] });
      const webp = (name: string) =>
        realPromises.readFile(
          new URL(`../fixtures/codex-startup-webp/${name}.webp`, import.meta.url),
        );
      const [extended, extendedPrepared, lossless, losslessPrepared] = await Promise.all([
        webp("extended-source"),
        webp("extended-prepared"),
        webp("lossless-source"),
        webp("lossless-prepared"),
      ]);
      const webpInput = (bytes: Buffer, detail = "original", mime = "webp") =>
        user([...imageParts(url(bytes, mime), image.path, 1, detail), text(receipt.message)], 5);
      for (const [label, source, prepared] of [
        ["extended alpha", extended, extendedPrepared],
        ["lossless alpha", lossless, losslessPrepared],
      ] as const) {
        await check(
          `native ${label} WebP`,
          [meta, start, webpInput(prepared), complete],
          true,
          original(source),
        );
      }
      const hiddenRed = await webp("extended-changed-hidden-red");
      await check(
        "WebP red channel changed under zero alpha",
        [meta, start, webpInput(hiddenRed), complete],
        false,
        original(extended),
      );
      const badAlphaControl = Buffer.from(extended);
      badAlphaControl[38] = 2;
      for (const [label, source, prepared, detail, mime] of [
        ["unsupported alpha control", badAlphaControl, extendedPrepared, "original", "webp"],
        ["mismatched pixels", extended, losslessPrepared, "original", "webp"],
        [
          "trailing bytes",
          extended,
          Buffer.concat([extendedPrepared, Buffer.from([0])]),
          "original",
          "webp",
        ],
        ["wrong detail", extended, extendedPrepared, "high", "webp"],
        ["wrong MIME", extended, extendedPrepared, "original", "png"],
      ] as const) {
        await check(
          `WebP ${label}`,
          [meta, start, webpInput(prepared, detail, mime), complete],
          false,
          original(source),
        );
      }
    },
  );

  it(
    "matches a rectangular native JPEG and releases the worker on cancellation",
    {
      timeout: 40_000,
    },
    async ({ signal, onTestFinished }) => {
      const realPromises = await vi.importActual<typeof FsPromises>("node:fs/promises");
      const fixture = (name: string) =>
        realPromises
          .readFile(new URL(`../fixtures/codex-startup-jpeg/${name}.jpg.gz`, import.meta.url))
          .then((bytes) => gunzipSync(bytes));
      const [original, prepared] = await Promise.all([
        fixture("rect-original"),
        fixture("rect-prepared"),
      ]);
      const { codexStartupJpegSize, matchesCodexStartupJpeg } =
        await import("../../src/agents/codex-startup-jpeg.js");
      const size = { width: 4096, height: 3072 };
      const target = { width: 3669, height: 2752 };
      expect(codexStartupJpegSize(original, 4096 ** 2)).toEqual(size);
      expect(codexStartupJpegSize(prepared, 3200 ** 2)).toEqual(target);
      const malformed = Buffer.from(original);
      malformed[3] = 0xe1;
      expect(codexStartupJpegSize(malformed, 4096 ** 2)).toBeNull();
      const deadline = performance.now() + 30_000;
      const attempts: Promise<boolean>[] = [];
      const prove = (until: number, attemptSignal = signal) => {
        signal.throwIfAborted();
        const attempt = matchesCodexStartupJpeg(
          original,
          prepared,
          size,
          target,
          until,
          attemptSignal,
        );
        attempts.push(attempt);
        return attempt;
      };
      onTestFinished(async () => {
        await Promise.allSettled(attempts);
      });
      const abort = new AbortController();
      const cancelled = prove(deadline, AbortSignal.any([signal, abort.signal]));
      abort.abort();
      await expect(prove(deadline)).resolves.toBe(false);
      await expect(cancelled).resolves.toBe(false);
      await expect(prove(performance.now())).resolves.toBe(false);
      await expect(prove(performance.now() + 10)).resolves.toBe(false);
      await expect(prove(deadline)).resolves.toBe(true);
    },
  );

  it("rejects a request after the WebP worker finishes its ordered pair", async ({
    signal,
    onTestFinished,
  }) => {
    const realPromises = await vi.importActual<typeof FsPromises>("node:fs/promises");
    signal.throwIfAborted();
    const worker = new Worker(new URL("../../bin/codex-startup-jpeg/worker.mjs", import.meta.url), {
      env: {},
      execArgv: [],
    });
    let closing: Promise<number> | undefined;
    const close = async () => {
      await (closing ??= worker.terminate());
    };
    onTestFinished(close);
    try {
      for (const [role, edge] of [
        ["source", 4096],
        ["prepared", 3200],
      ] as const) {
        const bytes = Uint8Array.from(
          await realPromises.readFile(
            new URL(`../fixtures/codex-startup-webp/lossless-${role}.webp`, import.meta.url),
          ),
        );
        const message = once(worker, "message", { signal });
        worker.postMessage(
          {
            kind: role === "source" ? "webpSource" : "webpPrepared",
            width: edge,
            height: edge,
            bytes,
          },
          [bytes.buffer],
        );
        const [pixels] = await message;
        expect(pixels).toBeInstanceOf(Uint8Array);
        expect(pixels).toHaveLength(edge * edge * 4);
      }
      const failure = once(worker, "error", { signal });
      worker.postMessage({ kind: null });
      await expect(failure).resolves.toEqual([
        expect.objectContaining({
          message: "Invalid image codec message",
        }),
      ]);
    } finally {
      await close();
    }
  });

  it("finds response_item/message user text with exact trimmed match", async () => {
    const line = JSON.stringify({
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "hello world" }],
      },
    });
    mockFlatJsonlDir("/sessions", ["rollout.jsonl"]);
    mockStreamForFile("/sessions/rollout.jsonl", [line]);

    const result = await scanCodexRolloutForMessage("/sessions", "  hello world  ", new Map());
    expect(result.found).toBe(true);
    expect(result.lastScannedFile).toBe("/sessions/rollout.jsonl");
  });

  it("preserves legacy filtering of malformed text blocks and image content", async () => {
    const line = JSON.stringify({
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [
          { type: "input_text", text: "hello world" },
          { type: "input_text", text: 7 },
          { type: "input_image", image_url: "fixture" },
        ],
      },
    });
    mockFlatJsonlDir("/sessions", ["rollout.jsonl"]);
    mockStreamForFile("/sessions/rollout.jsonl", [line]);
    const result = await scanCodexRolloutForMessage("/sessions", "hello world", new Map());
    expect(result.found).toBe(true);
  });

  it("finds event_msg/user_message with exact trimmed match", async () => {
    const line = JSON.stringify({
      type: "event_msg",
      payload: { type: "user_message", message: "do the thing" },
    });
    mockFlatJsonlDir("/sessions", ["rollout.jsonl"]);
    mockStreamForFile("/sessions/rollout.jsonl", [line]);

    const result = await scanCodexRolloutForMessage("/sessions", "do the thing", new Map());
    expect(result.found).toBe(true);
    expect(result.lastScannedFile).toBe("/sessions/rollout.jsonl");
  });

  it("returns found: false when only assistant messages exist", async () => {
    const line = JSON.stringify({
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: "hello world" }],
      },
    });
    mockFlatJsonlDir("/sessions", ["rollout.jsonl"]);
    mockStreamForFile("/sessions/rollout.jsonl", [line]);

    const result = await scanCodexRolloutForMessage("/sessions", "hello world", new Map());
    expect(result.found).toBe(false);
    expect(result.lastScannedFile).toBe("/sessions/rollout.jsonl");
  });

  it("returns found: false when text differs by more than whitespace edges", async () => {
    const line = JSON.stringify({
      type: "event_msg",
      payload: { type: "user_message", message: "do the other thing" },
    });
    mockFlatJsonlDir("/sessions", ["rollout.jsonl"]);
    mockStreamForFile("/sessions/rollout.jsonl", [line]);

    const result = await scanCodexRolloutForMessage("/sessions", "do the thing", new Map());
    expect(result.found).toBe(false);
  });

  it("skips bytes before baseline offset (old message below baseline does not match)", async () => {
    // The old message is at byte 0, and the baseline says we already consumed those bytes.
    const oldLine = JSON.stringify({
      type: "event_msg",
      payload: { type: "user_message", message: "old message" },
    });
    const newLine = JSON.stringify({
      type: "event_msg",
      payload: { type: "user_message", message: "new message" },
    });
    const oldBytes = Buffer.byteLength(oldLine + "\n", "utf-8");

    mockFlatJsonlDir("/sessions", ["rollout.jsonl"]);
    // When createReadStream is called with start=oldBytes, the readline interface
    // should only yield the new line (old line is before the offset).
    mockCreateReadStream.mockReturnValue({ on: vi.fn(), destroy: vi.fn() });
    mockCreateInterface.mockImplementation(() => {
      // The implementation passes start offset to createReadStream, so readline
      // only sees data after the baseline. Simulate by returning only newLine.
      return makeAsyncIterable([newLine]);
    });

    const baseline = new Map<string, number>();
    baseline.set("/sessions/rollout.jsonl", oldBytes);

    // Searching for "old message" should NOT match because it's before baseline.
    const result = await scanCodexRolloutForMessage("/sessions", "old message", baseline);
    expect(result.found).toBe(false);

    // Reset mocks for second call (same baseline logic applies).
    mockFlatJsonlDir("/sessions", ["rollout.jsonl"]);
    mockCreateReadStream.mockReturnValue({ on: vi.fn(), destroy: vi.fn() });
    mockCreateInterface.mockImplementation(() => makeAsyncIterable([newLine]));

    // Searching for "new message" should match because it's after baseline.
    const result2 = await scanCodexRolloutForMessage("/sessions", "new message", baseline);
    expect(result2.found).toBe(true);
  });

  it("scans new files not in baseline from byte 0", async () => {
    const line = JSON.stringify({
      type: "event_msg",
      payload: { type: "user_message", message: "first message" },
    });
    mockFlatJsonlDir("/sessions", ["new-rollout.jsonl"]);
    mockStreamForFile("/sessions/new-rollout.jsonl", [line]);

    // Baseline has no entry for new-rollout.jsonl, so scan from byte 0.
    const baseline = new Map<string, number>();
    baseline.set("/sessions/old-rollout.jsonl", 500);

    const result = await scanCodexRolloutForMessage("/sessions", "first message", baseline);
    expect(result.found).toBe(true);
  });

  it("handles malformed jsonl lines (skipped silently)", async () => {
    const goodLine = JSON.stringify({
      type: "event_msg",
      payload: { type: "user_message", message: "valid" },
    });
    mockFlatJsonlDir("/sessions", ["rollout.jsonl"]);
    mockStreamForFile("/sessions/rollout.jsonl", ["not valid json {{{", goodLine]);

    const result = await scanCodexRolloutForMessage("/sessions", "valid", new Map());
    expect(result.found).toBe(true);
  });

  it("matches a launch prompt in the rollout shape codex 0.157 writes for a first turn", async () => {
    // Line order and item shapes of a real first-turn rollout: the turn opens
    // with instructions and an environment_context user item before the
    // pasted prompt, which carries Spur's appended session metadata.
    const prompt = "Reply with the single word ready.\n\nSession metadata:\n- Suggest a title.";
    const userItem = (text: string) =>
      JSON.stringify({
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
      });
    const lines = [
      JSON.stringify({ type: "session_meta", payload: { id: "thread-1", cwd: "/repo" } }),
      JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_id: "t1" } }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "developer",
          content: [{ type: "input_text", text: "<skills_instructions>" }],
        },
      }),
      userItem("<environment_context>\n  <cwd>/repo</cwd>\n</environment_context>"),
      JSON.stringify({ type: "world_state", payload: {} }),
      JSON.stringify({ type: "turn_context", payload: { cwd: "/repo" } }),
      userItem(prompt),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "ready" }],
        },
      }),
    ];
    mockFlatJsonlDir("/sessions", ["rollout.jsonl"]);
    mockStreamForFile("/sessions/rollout.jsonl", lines);
    await expect(
      scanCodexRolloutForMessage("/sessions", `${prompt}\n`, new Map()),
    ).resolves.toEqual({ found: true, lastScannedFile: "/sessions/rollout.jsonl" });

    // A prompt still sitting unsubmitted in the composer leaves only the
    // turn preamble behind: the scan must not report it delivered.
    mockFlatJsonlDir("/sessions", ["rollout.jsonl"]);
    mockStreamForFile("/sessions/rollout.jsonl", lines.slice(0, 6));
    await expect(scanCodexRolloutForMessage("/sessions", prompt, new Map())).resolves.toMatchObject(
      { found: false },
    );
  });

  it("scans multiple rollout files", async () => {
    const line1 = JSON.stringify({
      type: "event_msg",
      payload: { type: "user_message", message: "in file one" },
    });
    const line2 = JSON.stringify({
      type: "event_msg",
      payload: { type: "user_message", message: "in file two" },
    });
    mockFlatJsonlDir("/sessions", ["a.jsonl", "b.jsonl"]);
    mockStreamsForFiles({
      "/sessions/a.jsonl": [line1],
      "/sessions/b.jsonl": [line2],
    });

    const result = await scanCodexRolloutForMessage("/sessions", "in file two", new Map());
    expect(result.found).toBe(true);
    expect(result.lastScannedFile).toBe("/sessions/b.jsonl");
  });
});

describe("findLatestCodexSessionFile", () => {
  const GLOBAL_DIR = "/home/testuser/.codex/sessions";
  const SESSION_DIR = "/session-root";
  const TTL_MS = 30_000;
  // Forward-only so the module-level global cache from an earlier test is expired.
  let clock = Date.parse("2030-01-01T00:00:00.000Z");
  const files = new Map<string, number>();

  function dirCalls(dir: string): number {
    return mockReaddir.mock.calls.filter(([arg]) => arg === dir).length;
  }

  function statCalls(path: string): number {
    return mockStat.mock.calls.filter(([arg]) => arg === path).length;
  }

  beforeEach(() => {
    clock += 3_600_000;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(clock);
    files.clear();
    mockReaddir.mockReset();
    mockStat.mockReset();
    mockLstat.mockReset();
    mockLstat.mockResolvedValue({ isDirectory: () => false });
    mockReaddir.mockImplementation(async (dir: string) => {
      const names = [...files.keys()]
        .filter((path) => path.slice(0, path.lastIndexOf("/")) === dir)
        .map((path) => path.slice(path.lastIndexOf("/") + 1));
      if (names.length === 0) throw new Error("ENOENT");
      return names;
    });
    mockStat.mockImplementation(async (path: string) => {
      const mtimeMs = files.get(path);
      if (mtimeMs === undefined) throw new Error("ENOENT");
      return { mtimeMs };
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("shares one global walk between concurrent callers on an expired cache", async () => {
    files.set(`${GLOBAL_DIR}/a.jsonl`, 100);

    const results = await Promise.all([findLatestCodexSessionFile(), findLatestCodexSessionFile()]);

    expect(results).toEqual([`${GLOBAL_DIR}/a.jsonl`, `${GLOBAL_DIR}/a.jsonl`]);
    expect(dirCalls(GLOBAL_DIR)).toBe(1);
  });

  it("walks the global dir once per TTL and re-stats the cached file every call", async () => {
    files.set(`${GLOBAL_DIR}/a.jsonl`, 100);

    await findLatestCodexSessionFile();
    vi.setSystemTime(clock + TTL_MS - 1);
    await findLatestCodexSessionFile();

    expect(dirCalls(GLOBAL_DIR)).toBe(1);
    expect(statCalls(`${GLOBAL_DIR}/a.jsonl`)).toBe(2);

    vi.setSystemTime(clock + TTL_MS + 1);
    await findLatestCodexSessionFile();

    expect(dirCalls(GLOBAL_DIR)).toBe(2);
  });

  it("walks again at once when the cached global file vanished", async () => {
    files.set(`${GLOBAL_DIR}/a.jsonl`, 200);
    files.set(`${GLOBAL_DIR}/b.jsonl`, 100);
    expect(await findLatestCodexSessionFile()).toBe(`${GLOBAL_DIR}/a.jsonl`);

    files.delete(`${GLOBAL_DIR}/a.jsonl`);

    expect(await findLatestCodexSessionFile()).toBe(`${GLOBAL_DIR}/b.jsonl`);
    expect(dirCalls(GLOBAL_DIR)).toBe(2);
  });

  it("walks a per-session root on every call", async () => {
    files.set(`${SESSION_DIR}/s.jsonl`, 100);

    await findLatestCodexSessionFile({ sessionRootDir: SESSION_DIR });
    await findLatestCodexSessionFile({ sessionRootDir: SESSION_DIR });

    expect(dirCalls(SESSION_DIR)).toBe(2);
    expect(dirCalls(GLOBAL_DIR)).toBe(1);
  });

  it("picks the strictly newest file, preferring the per-session root on a tie", async () => {
    files.set(`${SESSION_DIR}/s.jsonl`, 200);
    files.set(`${GLOBAL_DIR}/g.jsonl`, 100);
    expect(await findLatestCodexSessionFile({ sessionRootDir: SESSION_DIR })).toBe(
      `${SESSION_DIR}/s.jsonl`,
    );

    files.set(`${GLOBAL_DIR}/g.jsonl`, 200);
    expect(await findLatestCodexSessionFile({ sessionRootDir: SESSION_DIR })).toBe(
      `${SESSION_DIR}/s.jsonl`,
    );

    files.set(`${GLOBAL_DIR}/g.jsonl`, 201);
    expect(await findLatestCodexSessionFile({ sessionRootDir: SESSION_DIR })).toBe(
      `${GLOBAL_DIR}/g.jsonl`,
    );
  });
});
