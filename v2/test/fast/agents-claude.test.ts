import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import type * as OsModule from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

vi.mock("node:fs/promises", () => ({
  readdir: vi.fn(),
  stat: vi.fn(),
  realpath: vi.fn(),
  mkdir: vi.fn(),
  writeFile: vi.fn(),
}));

vi.mock("../../src/agents/worktree-path.js", () => ({
  resolveWorktreePathCandidates: vi.fn(),
}));

vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof OsModule>()),
  homedir: vi.fn(() => "/home/testuser"),
}));

import { readdir, stat, mkdir, writeFile } from "node:fs/promises";
import { resolveWorktreePathCandidates } from "../../src/agents/worktree-path.js";
import {
  buildClaudePlan,
  buildClaudeResumePlan,
  buildClaudeRestorePlan,
  claudeCommand,
  claudeStartupDialog,
  ensureClaudeSettings,
  findLatestSessionFile,
  findClaudeSessionId,
  nativeClaudeConfigFromLaunchCommand,
  sessionFileForId,
} from "../../src/agents/claude.js";

const mockReaddir = readdir as unknown as Mock;
const mockStat = stat as unknown as Mock;
const mockMkdir = mkdir as unknown as Mock<typeof mkdir>;
const mockWriteFile = writeFile as unknown as Mock<typeof writeFile>;
const mockResolveWorktreePathCandidates = resolveWorktreePathCandidates as unknown as Mock<
  typeof resolveWorktreePathCandidates
>;

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env["SPUR_CLAUDE_BIN"];
});

afterEach(() => {
  delete process.env["SPUR_CLAUDE_BIN"];
});

describe("claudeCommand", () => {
  it("returns 'claude' by default", () => {
    expect(claudeCommand()).toBe("claude");
  });

  it("returns SPUR_CLAUDE_BIN when set", () => {
    process.env["SPUR_CLAUDE_BIN"] = "/custom/claude";
    expect(claudeCommand()).toBe("/custom/claude");
  });
});

describe("buildClaudePlan", () => {
  it("returns default plan with no options", () => {
    const plan = buildClaudePlan("do something");
    expect(plan.launchCommand).toBe("claude --dangerously-skip-permissions");
    expect(plan.initialMessage).toBe("do something");
    expect(plan.readyMarkers).toEqual(["Claude Code", "❯"]);
  });

  it("includes --settings when settingsPath is provided", () => {
    const plan = buildClaudePlan("prompt", { settingsPath: "/path/to/settings.json" });
    expect(plan.launchCommand).toContain("--settings '/path/to/settings.json'");
    expect(plan.launchCommand).toContain("--dangerously-skip-permissions");
  });

  it("includes --permission-mode plan when planMode is true", () => {
    const plan = buildClaudePlan("prompt", { planMode: true });
    expect(plan.launchCommand).toContain("--permission-mode plan");
    expect(plan.launchCommand).toContain("--dangerously-skip-permissions");
  });

  it("includes both settingsPath and planMode flags", () => {
    const plan = buildClaudePlan("prompt", {
      settingsPath: "/settings.json",
      planMode: true,
    });
    expect(plan.launchCommand).toContain("--permission-mode plan");
    expect(plan.launchCommand).toContain("--settings '/settings.json'");
    expect(plan.launchCommand).toContain("--dangerously-skip-permissions");
  });

  it("includes configured reasoning effort", () => {
    const plan = buildClaudePlan("prompt", { reasoningEffort: "medium" });
    expect(plan.launchCommand).toContain("--effort medium");
  });

  it.each(["xhigh", "max"] as const)("transports %s on launch and resume", (reasoningEffort) => {
    for (const command of [
      buildClaudePlan("prompt", { reasoningEffort }).launchCommand,
      buildClaudeResumePlan("session", "claude", { reasoningEffort }).launchCommand,
    ]) {
      expect(command).toContain(`--effort ${reasoningEffort}`);
      expect(command.match(/--effort/g)).toHaveLength(1);
    }
  });

  it("uses SPUR_CLAUDE_BIN override", () => {
    process.env["SPUR_CLAUDE_BIN"] = "/opt/claude-bin";
    const plan = buildClaudePlan("prompt");
    expect(plan.launchCommand).toContain("/opt/claude-bin");
    expect(plan.launchCommand).not.toContain("'claude'");
  });

  it.each([undefined, "/checked/custom claude"])(
    "uses native OAuth config %s after the interactive shell starts",
    (configDir) => {
      const dir = mkdtempSync(join(tmpdir(), "spur-native-claude-"));
      try {
        const binary = join(dir, "fake claude");
        const rc = join(dir, "shell.rc");
        writeFileSync(
          binary,
          '#!/bin/sh\nprintf "%s\\n" "$HOME" "${CLAUDE_CONFIG_DIR-unset}" "${ANTHROPIC_API_KEY-unset}" "${CLAUDE_CODE_OAUTH_TOKEN-unset}"\n',
          { mode: 0o700 },
        );
        writeFileSync(
          rc,
          "export HOME=/wrong-home CLAUDE_CONFIG_DIR=/wrong-config ANTHROPIC_API_KEY=fake CLAUDE_CODE_OAUTH_TOKEN=fake\n",
        );
        process.env["SPUR_CLAUDE_BIN"] = binary;
        const plan = buildClaudePlan("prompt", {
          nativeClaude: { homeDir: "/checked/home", ...(configDir ? { configDir } : {}) },
          sessionId: "pinned",
        });

        const output = execFileSync(
          "bash",
          ["--noprofile", "--rcfile", rc, "-ic", plan.launchCommand],
          {
            env: { PATH: process.env["PATH"], HOME: "/checked/home" },
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        expect(output.trim().split("\n")).toEqual([
          "/checked/home",
          configDir ?? "unset",
          "unset",
          "unset",
        ]);
        expect(plan.claudeRegistration).toEqual({
          sessionsDir: join(configDir ?? "/checked/home/.claude", "sessions"),
          sessionId: "pinned",
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("shell-escapes settingsPath with single quotes in the path", () => {
    const plan = buildClaudePlan("prompt", { settingsPath: "/path/with'quote/settings.json" });
    expect(plan.launchCommand).toContain("--settings '/path/with'\\''quote/settings.json'");
  });

  it("appends --mcp-config (escaped) and --strict-mcp-config when mcpConfigPath is provided", () => {
    const plan = buildClaudePlan("prompt", { mcpConfigPath: "/tools/mcp-config.json" });
    expect(plan.launchCommand).toContain("--mcp-config '/tools/mcp-config.json'");
    expect(plan.launchCommand).toContain("--strict-mcp-config");
  });

  it("omits --mcp-config and --strict-mcp-config when no mcpConfigPath", () => {
    const plan = buildClaudePlan("prompt");
    expect(plan.launchCommand).not.toContain("--mcp-config");
    expect(plan.launchCommand).not.toContain("--strict-mcp-config");
  });

  it("includes --model when model is provided", () => {
    const plan = buildClaudePlan("prompt", { model: "opus" });
    expect(plan.launchCommand).toContain("--model 'opus'");
  });

  it("omits --model when model is absent", () => {
    const plan = buildClaudePlan("prompt");
    expect(plan.launchCommand).not.toContain("--model");
  });

  it("adds --disallowed-tools when restrictWrites is enabled", () => {
    const plan = buildClaudePlan("review only", { restrictWrites: true });
    expect(plan.launchCommand).toContain("--disallowed-tools Edit");
    expect(plan.launchCommand).toContain("--disallowed-tools Write");
    expect(plan.launchCommand).not.toContain("--permission-mode plan");
  });

  it("prepends CLAUDE_CONFIG_DIR when claudeConfigDir is provided", () => {
    const plan = buildClaudePlan("prompt", { claudeConfigDir: "/home/user/claude-profile" });
    expect(plan.launchCommand).toContain("CLAUDE_CONFIG_DIR='/home/user/claude-profile'");
    expect(plan.launchCommand.startsWith("CLAUDE_CONFIG_DIR=")).toBe(true);
  });

  it("omits CLAUDE_CONFIG_DIR when claudeConfigDir is absent", () => {
    const plan = buildClaudePlan("prompt");
    expect(plan.launchCommand).not.toContain("CLAUDE_CONFIG_DIR");
  });

  it("shell-escapes claudeConfigDir with spaces", () => {
    const plan = buildClaudePlan("prompt", { claudeConfigDir: "/path with spaces/claude" });
    expect(plan.launchCommand).toContain("CLAUDE_CONFIG_DIR='/path with spaces/claude'");
  });

  it("pins the native session id with --session-id when sessionId is provided", () => {
    const plan = buildClaudePlan("prompt", {
      sessionId: "11111111-2222-3333-4444-555555555555",
    });
    expect(plan.launchCommand).toContain("--session-id '11111111-2222-3333-4444-555555555555'");
  });

  it("omits --session-id when sessionId is absent", () => {
    const plan = buildClaudePlan("prompt");
    expect(plan.launchCommand).not.toContain("--session-id");
  });
});

describe("buildClaudeResumePlan model", () => {
  it("does not add --model", () => {
    const plan = buildClaudeResumePlan("session-123");
    expect(plan.launchCommand).not.toContain("--model");
  });

  it("resumes with --resume and never pins --session-id (mutually exclusive)", () => {
    const plan = buildClaudeResumePlan("11111111-2222-3333-4444-555555555555");
    expect(plan.launchCommand).toContain("--resume '11111111-2222-3333-4444-555555555555'");
    expect(plan.launchCommand).not.toContain("--session-id");
  });
});

describe("sessionFileForId", () => {
  it("returns the <uuid>.jsonl path under the project dir when it exists", async () => {
    mockResolveWorktreePathCandidates.mockResolvedValue(["/worktree/path"]);
    mockStat.mockResolvedValue({ mtimeMs: 1000 });

    const result = await sessionFileForId("/worktree/path", "abc-123");
    expect(result).toBe("/home/testuser/.claude/projects/-worktree-path/abc-123.jsonl");
  });

  it("returns null when the pinned transcript does not exist", async () => {
    mockResolveWorktreePathCandidates.mockResolvedValue(["/worktree/path"]);
    mockStat.mockRejectedValue(new Error("ENOENT"));

    const result = await sessionFileForId("/worktree/path", "missing-id");
    expect(result).toBeNull();
  });

  it("tries the next candidate when the first has no matching transcript", async () => {
    mockResolveWorktreePathCandidates.mockResolvedValue([
      "/worktree/path",
      "/canonical/worktree/path",
    ]);
    mockStat.mockRejectedValueOnce(new Error("ENOENT")).mockResolvedValueOnce({ mtimeMs: 1 });

    const result = await sessionFileForId("/worktree/path", "abc-123");
    expect(result).toBe("/home/testuser/.claude/projects/-canonical-worktree-path/abc-123.jsonl");
  });

  it("maps two concurrent pinned ids in one worktree to their own transcripts", async () => {
    mockResolveWorktreePathCandidates.mockResolvedValue(["/shared/worktree"]);
    mockStat.mockResolvedValue({ mtimeMs: 1000 });

    const first = await sessionFileForId("/shared/worktree", "id-one");
    const second = await sessionFileForId("/shared/worktree", "id-two");

    expect(first).toBe("/home/testuser/.claude/projects/-shared-worktree/id-one.jsonl");
    expect(second).toBe("/home/testuser/.claude/projects/-shared-worktree/id-two.jsonl");
    expect(first).not.toBe(second);
  });
});

describe("ensureClaudeSettings", () => {
  beforeEach(() => {
    mockMkdir.mockResolvedValue(undefined);
    mockWriteFile.mockResolvedValue(undefined);
  });

  type Settings = {
    hooks: {
      PreToolUse?: Array<{ matcher: string; hooks: Array<{ command: string }> }>;
      UserPromptSubmit: Array<{ hooks: Array<{ type: string; command: string }> }>;
      PostToolUse: Array<{ hooks: Array<{ type: string; command: string }> }>;
      Stop: Array<{ hooks: Array<{ type: string; command: string }> }>;
    };
  };

  it("writes a PreToolUse deny hook for write tools when restrictWrites is on", async () => {
    const settingsPath = await ensureClaudeSettings("/session/tool", { restrictWrites: true });

    expect(settingsPath).toBe("/session/tool/claude/settings.json");
    const content = JSON.parse(mockWriteFile.mock.calls[0]?.[1] as string) as Settings;
    expect(content.hooks.PreToolUse?.[0]?.matcher).toBe("Write|Edit|MultiEdit|NotebookEdit");
    expect(content.hooks.PreToolUse?.[0]?.hooks[0]?.command).toContain("exit 2");
  });

  it("always wires the snapshot hook to UserPromptSubmit, PostToolUse and Stop, and omits the deny hook without restrictWrites", async () => {
    await ensureClaudeSettings("/session/tool", { restrictWrites: false });

    const content = JSON.parse(mockWriteFile.mock.calls[0]?.[1] as string) as Settings;
    const hook = { type: "command", command: "'/session/tool/spur-snapshot-hook'" };
    expect(content.hooks.UserPromptSubmit).toEqual([{ hooks: [hook] }]);
    expect(content.hooks.PostToolUse).toEqual([{ hooks: [hook] }]);
    expect(content.hooks.Stop).toEqual([{ hooks: [hook] }]);
    expect(content.hooks.PreToolUse).toBeUndefined();
  });

  it("resets the snapshot hook turn file on every call", async () => {
    await ensureClaudeSettings("/session/tool", { restrictWrites: false });

    expect(mockWriteFile).toHaveBeenCalledWith(
      "/session/tool/snapshot-hook-turn",
      '{"reminder":false,"worked":false}',
      "utf8",
    );
  });
});

describe("buildClaudeResumePlan", () => {
  it("returns default resume plan with sessionId", () => {
    const plan = buildClaudeResumePlan("session-abc-123");
    expect(plan.launchCommand).toContain("--resume 'session-abc-123'");
    expect(plan.launchCommand).toContain("--dangerously-skip-permissions");
    expect(plan.readyMarkers).toEqual(["❯"]);
  });

  it("shell-escapes the binary", () => {
    const plan = buildClaudeResumePlan("session-123", "/path/to claude");
    expect(plan.launchCommand).toContain("'/path/to claude'");
  });

  it("shell-escapes the sessionId", () => {
    const plan = buildClaudeResumePlan("session'id", "claude");
    expect(plan.launchCommand).toContain("'session'\\''id'");
  });

  it("uses provided binary instead of default", () => {
    const plan = buildClaudeResumePlan("session-123", "/custom/claude");
    expect(plan.launchCommand).toContain("'/custom/claude'");
  });

  it("includes --settings when settingsPath provided", () => {
    const plan = buildClaudeResumePlan("session-123", "claude", { settingsPath: "/s.json" });
    expect(plan.launchCommand).toContain("--settings '/s.json'");
  });

  it("includes --permission-mode plan when planMode is true", () => {
    const plan = buildClaudeResumePlan("session-123", "claude", { planMode: true });
    expect(plan.launchCommand).toContain("--permission-mode plan");
  });

  it("includes --effort when reasoningEffort is provided", () => {
    const plan = buildClaudeResumePlan("session-123", "claude", { reasoningEffort: "high" });
    expect(plan.launchCommand).toContain("--effort high");
  });

  it("does not include initialMessage", () => {
    const plan = buildClaudeResumePlan("session-123");
    expect(plan).not.toHaveProperty("initialMessage");
  });

  it("prepends CLAUDE_CONFIG_DIR when claudeConfigDir is provided", () => {
    const plan = buildClaudeResumePlan("session-123", "claude", {
      claudeConfigDir: "/home/user/claude-profile",
    });
    expect(plan.launchCommand).toContain("CLAUDE_CONFIG_DIR='/home/user/claude-profile'");
    expect(plan.launchCommand.startsWith("CLAUDE_CONFIG_DIR=")).toBe(true);
    expect(plan.launchCommand).toContain("--resume 'session-123'");
  });

  it("omits CLAUDE_CONFIG_DIR when claudeConfigDir is absent", () => {
    const plan = buildClaudeResumePlan("session-123");
    expect(plan.launchCommand).not.toContain("CLAUDE_CONFIG_DIR");
  });

  it("shell-escapes claudeConfigDir with spaces", () => {
    const plan = buildClaudeResumePlan("session-123", "claude", {
      claudeConfigDir: "/path with spaces/claude",
    });
    expect(plan.launchCommand).toContain("CLAUDE_CONFIG_DIR='/path with spaces/claude'");
  });

  it("appends --mcp-config and --strict-mcp-config when mcpConfigPath is provided", () => {
    const plan = buildClaudeResumePlan("session-123", "claude", {
      mcpConfigPath: "/tools/mcp-config.json",
    });
    expect(plan.launchCommand).toContain("--mcp-config '/tools/mcp-config.json'");
    expect(plan.launchCommand).toContain("--strict-mcp-config");
  });

  it("omits --mcp-config and --strict-mcp-config when no mcpConfigPath", () => {
    const plan = buildClaudeResumePlan("session-123");
    expect(plan.launchCommand).not.toContain("--mcp-config");
    expect(plan.launchCommand).not.toContain("--strict-mcp-config");
  });
});

describe("findLatestSessionFile", () => {
  it("returns null when no JSONL files exist", async () => {
    mockResolveWorktreePathCandidates.mockResolvedValue(["/worktree/path"]);
    mockReaddir.mockResolvedValue([]);

    const result = await findLatestSessionFile("/worktree/path");
    expect(result).toBeNull();
  });

  it("returns the most recent JSONL file by mtime", async () => {
    mockResolveWorktreePathCandidates.mockResolvedValue(["/worktree/path"]);
    mockReaddir.mockResolvedValue(["old.jsonl", "new.jsonl"]);
    mockStat.mockResolvedValueOnce({ mtimeMs: 1000 }).mockResolvedValueOnce({ mtimeMs: 2000 });

    const result = await findLatestSessionFile("/worktree/path");
    expect(result).toContain("new.jsonl");
  });

  it("skips agent-*.jsonl files", async () => {
    mockResolveWorktreePathCandidates.mockResolvedValue(["/worktree/path"]);
    mockReaddir.mockResolvedValue(["agent-state.jsonl", "session.jsonl"]);
    mockStat.mockResolvedValue({ mtimeMs: 1000 });

    const result = await findLatestSessionFile("/worktree/path");
    expect(result).toContain("session.jsonl");
    expect(result).not.toContain("agent-state.jsonl");
  });

  it("returns null when only agent-*.jsonl files exist", async () => {
    mockResolveWorktreePathCandidates.mockResolvedValue(["/worktree/path"]);
    mockReaddir.mockResolvedValue(["agent-state.jsonl"]);

    const result = await findLatestSessionFile("/worktree/path");
    expect(result).toBeNull();
  });

  it("tries next candidate when readdir throws", async () => {
    mockResolveWorktreePathCandidates.mockResolvedValue([
      "/worktree/path",
      "/canonical/worktree/path",
    ]);
    // First candidate's directory fails
    mockReaddir.mockRejectedValueOnce(new Error("ENOENT")).mockResolvedValueOnce(["session.jsonl"]);
    mockStat.mockResolvedValue({ mtimeMs: 1000 });

    const result = await findLatestSessionFile("/worktree/path");
    expect(result).not.toBeNull();
    expect(result).toContain("session.jsonl");
  });

  it("returns null when readdir throws for all candidates", async () => {
    mockResolveWorktreePathCandidates.mockResolvedValue(["/worktree/path"]);
    mockReaddir.mockRejectedValue(new Error("ENOENT"));

    const result = await findLatestSessionFile("/worktree/path");
    expect(result).toBeNull();
  });

  it("handles stat failure gracefully and still returns a file", async () => {
    mockResolveWorktreePathCandidates.mockResolvedValue(["/worktree/path"]);
    mockReaddir.mockResolvedValue(["session.jsonl"]);
    mockStat.mockRejectedValue(new Error("EACCES"));

    const result = await findLatestSessionFile("/worktree/path");
    // stat failure returns mtimeMs=0, still returns the path
    expect(result).toContain("session.jsonl");
  });

  it("uses toClaudeProjectPath transformation for the project dir", async () => {
    mockResolveWorktreePathCandidates.mockResolvedValue(["/home/user/project/path"]);
    mockReaddir.mockResolvedValue(["session.jsonl"]);
    mockStat.mockResolvedValue({ mtimeMs: 1000 });

    await findLatestSessionFile("/home/user/project/path");

    // The readdir should have been called with a path derived from the worktree path
    expect(mockReaddir).toHaveBeenCalledWith(expect.stringContaining("-home-user-project-path"));
  });
});

describe("findClaudeSessionId", () => {
  it("returns null when no session file exists", async () => {
    mockResolveWorktreePathCandidates.mockResolvedValue(["/worktree/path"]);
    mockReaddir.mockResolvedValue([]);

    const result = await findClaudeSessionId("/worktree/path");
    expect(result).toBeNull();
  });

  it("returns the session id (basename without .jsonl) when file exists", async () => {
    mockResolveWorktreePathCandidates.mockResolvedValue(["/worktree/path"]);
    mockReaddir.mockResolvedValue(["abc-def-123.jsonl"]);
    mockStat.mockResolvedValue({ mtimeMs: 1000 });

    const result = await findClaudeSessionId("/worktree/path");
    expect(result).toBe("abc-def-123");
  });
});

describe("buildClaudeRestorePlan", () => {
  it("returns null when findClaudeSessionId returns null", async () => {
    mockResolveWorktreePathCandidates.mockResolvedValue(["/worktree/path"]);
    mockReaddir.mockResolvedValue([]);

    const result = await buildClaudeRestorePlan("/worktree/path", "prompt");
    expect(result).toBeNull();
  });

  it("returns a resume plan with initialMessage when session is found", async () => {
    mockResolveWorktreePathCandidates.mockResolvedValue(["/worktree/path"]);
    mockReaddir.mockResolvedValue(["my-session-id.jsonl"]);
    mockStat.mockResolvedValue({ mtimeMs: 1000 });

    const result = await buildClaudeRestorePlan("/worktree/path", "restore me");
    expect(result).not.toBeNull();
    expect(result?.launchCommand).toContain("--resume 'my-session-id'");
    expect(result?.launchCommand).toContain("--dangerously-skip-permissions");
    expect(result?.initialMessage).toBe("restore me");
    expect(result?.readyMarkers).toEqual(["❯"]);
  });

  it("passes options to the resume plan", async () => {
    mockResolveWorktreePathCandidates.mockResolvedValue(["/worktree/path"]);
    mockReaddir.mockResolvedValue(["session-id.jsonl"]);
    mockStat.mockResolvedValue({ mtimeMs: 1000 });

    const result = await buildClaudeRestorePlan("/worktree/path", "prompt", {
      settingsPath: "/settings.json",
      planMode: true,
      reasoningEffort: "max",
    });
    expect(result?.launchCommand).toContain("--settings '/settings.json'");
    expect(result?.launchCommand).toContain("--permission-mode plan");
    expect(result?.launchCommand).toContain("--effort max");
  });

  it("looks up a pinned transcript in the selected native configuration", async () => {
    mockResolveWorktreePathCandidates.mockResolvedValue(["/worktree/path"]);
    mockStat.mockResolvedValue({ mtimeMs: 1000 });

    const result = await buildClaudeRestorePlan("/worktree/path", "prompt", {
      nativeClaude: { homeDir: "/checked/home", configDir: "/checked/config" },
      sessionId: "pinned",
    });

    expect(mockStat).toHaveBeenCalledWith("/checked/config/projects/-worktree-path/pinned.jsonl");
    expect(result?.launchCommand).toContain(
      "CLAUDE_CONFIG_DIR='/checked/config' 'claude' --resume 'pinned'",
    );
    expect(result?.claudeRegistration).toEqual({
      sessionsDir: "/checked/config/sessions",
      sessionId: "pinned",
    });
  });
});

describe("claudeRegistration", () => {
  afterEach(() => {
    delete process.env["CLAUDE_CONFIG_DIR"];
  });

  it("points a pinned fresh plan at the launch CLAUDE_CONFIG_DIR sessions dir", () => {
    const plan = buildClaudePlan("p", { sessionId: "sid-1", claudeConfigDir: "/managed/home" });
    expect(plan.claudeRegistration).toEqual({
      sessionsDir: "/managed/home/sessions",
      sessionId: "sid-1",
    });
    expect(plan.launchCommand).toContain("CLAUDE_CONFIG_DIR='/managed/home'");
  });

  it("falls back to the daemon CLAUDE_CONFIG_DIR, then ~/.claude, ignoring empty values", () => {
    process.env["CLAUDE_CONFIG_DIR"] = "/x";
    expect(buildClaudePlan("p", { sessionId: "s" }).claudeRegistration?.sessionsDir).toBe(
      "/x/sessions",
    );
    expect(
      buildClaudePlan("p", { sessionId: "s", claudeConfigDir: "/opt" }).claudeRegistration
        ?.sessionsDir,
    ).toBe("/opt/sessions");
    process.env["CLAUDE_CONFIG_DIR"] = "";
    expect(buildClaudePlan("p", { sessionId: "s" }).claudeRegistration?.sessionsDir).toBe(
      "/home/testuser/.claude/sessions",
    );
  });

  it("carries no registration without a pinned id", () => {
    expect(buildClaudePlan("p").claudeRegistration).toBeUndefined();
  });

  it("always carries registration on resume and restore plans", async () => {
    expect(buildClaudeResumePlan("sid-2").claudeRegistration).toEqual({
      sessionsDir: "/home/testuser/.claude/sessions",
      sessionId: "sid-2",
    });
    mockResolveWorktreePathCandidates.mockResolvedValue(["/wt"]);
    mockStat.mockResolvedValue({ mtimeMs: 1 });
    const restore = await buildClaudeRestorePlan("/wt", "prompt", {
      sessionId: "sid-3",
      claudeConfigDir: "/managed/home",
    });
    expect(restore?.claudeRegistration).toEqual({
      sessionsDir: "/managed/home/sessions",
      sessionId: "sid-3",
    });
  });
});

describe("nativeClaudeConfigFromLaunchCommand", () => {
  it.each([
    { homeDir: "/checked/home" },
    { homeDir: "/checked/O'Neil home", configDir: "/checked/O'Neil Claude profile" },
  ])("recovers the config from generated launch and resume plans for $homeDir", (nativeClaude) => {
    process.env["SPUR_CLAUDE_BIN"] = "/custom/O'Neil bin/claude";
    for (const command of [
      buildClaudePlan("prompt", { nativeClaude }).launchCommand,
      buildClaudeResumePlan("pinned", claudeCommand(), { nativeClaude }).launchCommand,
    ]) {
      expect(nativeClaudeConfigFromLaunchCommand(command)).toEqual(nativeClaude);
    }
  });

  it("distinguishes legacy commands from malformed native wrappers", () => {
    expect(
      nativeClaudeConfigFromLaunchCommand("HOME='/home/old' claude --resume sid"),
    ).toBeUndefined();
    expect(nativeClaudeConfigFromLaunchCommand("env -u CLAUDE_CONFIG_DIR claude")).toBeUndefined();

    const { launchCommand } = buildClaudePlan("prompt", {
      nativeClaude: { homeDir: "/checked/home", configDir: "/checked/config" },
    });
    for (const malformed of [
      launchCommand.replace("HOME='/checked/home'", "HOME='relative'"),
      launchCommand.replace("HOME='/checked/home'", 'HOME="/checked/home"'),
      launchCommand.replace("CLAUDE_CONFIG_DIR='/checked/config'", "CLAUDE_CONFIG_DIR='relative'"),
      launchCommand.replace("CLAUDE_CONFIG_DIR='/checked/config'", "CLAUDE_CONFIG_DIR='/broken"),
      launchCommand.replace("-u ANTHROPIC_API_KEY ", ""),
      launchCommand.replace("'claude' --dangerously-skip-permissions", "sh -c 'claude'"),
    ]) {
      expect(nativeClaudeConfigFromLaunchCommand(malformed)).toBe("malformed");
    }
  });
});

describe("claudeStartupDialog", () => {
  const fixture = (name: string): string =>
    readFileSync(join(__dirname, "../fixtures/claude-startup-panes", name), "utf8");

  it.each([
    ["bypass-warning.txt", "bypass permissions warning"],
    ["workspace-trust.txt", "workspace trust dialog"],
    ["api-key-prompt.txt", "custom API key prompt"],
    ["resume-usage-prompt.txt", "resume usage prompt"],
    ["resume-summary-prompt.txt", "resume summary prompt"],
  ])("names the live dialog in %s", (name, screen) => {
    expect(claudeStartupDialog(fixture(name))).toBe(screen);
  });

  it("returns null for a ready REPL and for a dismissed dialog left in scrollback", () => {
    expect(claudeStartupDialog(fixture("repl-ready.txt"))).toBeNull();
    expect(claudeStartupDialog(fixture("trust-scrollback-then-repl.txt"))).toBeNull();
  });

  it("calls an unrecognized footer-only dialog a startup dialog", () => {
    expect(
      claudeStartupDialog("Pick one\n❯ 1. A\n  2. B\n\nEnter to confirm · Esc to cancel"),
    ).toBe("startup dialog");
  });

  const usageMenu = [
    "What do you want to do?",
    "",
    "❯ 1. Stop and wait for limit to reset",
    "  2. Ask your admin for more usage",
    "",
    "Enter to confirm · Esc to cancel",
  ];

  it("names a live usage limit menu but not one in scrollback above a ready REPL", () => {
    expect(claudeStartupDialog(usageMenu.join("\n"))).toBe("usage limit menu");
    const scrolled = [...usageMenu, "", "normal task output", "❯ ", "  ⏵⏵ bypass permissions on"];
    expect(claudeStartupDialog(scrolled.join("\n"))).toBeNull();
  });
});
