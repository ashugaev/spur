import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as ClaudeModule from "../../src/agents/claude.js";
import type * as OpenCodeModule from "../../src/agents/opencode.js";
import type * as CursorSubmitAckModule from "../../src/agents/cursor-submit-ack.js";
import type * as CursorModule from "../../src/agents/cursor.js";
import type * as CursorJsonlStateModule from "../../src/cursor-jsonl-state.js";
import type * as ClaudeJsonlStateModule from "../../src/claude-jsonl-state.js";

vi.mock("../../src/cursor-token-usage.js", () => ({
  ensureCursorTokenUsageHook: vi.fn(() => true),
}));

const {
  ensureCodexHooksConfigMock,
  ensureClaudeSettingsMock,
  captureCodexRolloutBaselineMock,
  scanCodexRolloutForMessageMock,
  captureClaudeSubmitBaselineMock,
  scanClaudeJsonlForMessageMock,
  mkdirMock,
  writeFileMock,
  readFileMock,
  captureCursorSubmitBaselineMock,
  scanCursorJsonlForMessageMock,
  readClaudeSessionStatusMock,
  readClaudeTranscriptEntriesMock,
  findCursorSessionIdMock,
  findLatestCursorTranscriptFileMock,
  readCursorTranscriptEntriesMock,
  readCursorStableOffsetMock,
} = vi.hoisted(() => ({
  findCursorSessionIdMock: vi.fn(),
  findLatestCursorTranscriptFileMock: vi.fn(),
  readCursorTranscriptEntriesMock: vi.fn(),
  readClaudeSessionStatusMock: vi.fn(),
  readClaudeTranscriptEntriesMock: vi.fn(),
  ensureCodexHooksConfigMock: vi.fn(),
  ensureClaudeSettingsMock: vi.fn(),
  captureCodexRolloutBaselineMock: vi.fn(),
  scanCodexRolloutForMessageMock: vi.fn(),
  captureClaudeSubmitBaselineMock: vi.fn(),
  scanClaudeJsonlForMessageMock: vi.fn(),
  mkdirMock: vi.fn(),
  writeFileMock: vi.fn(),
  readFileMock: vi.fn(),
  captureCursorSubmitBaselineMock: vi.fn(),
  scanCursorJsonlForMessageMock: vi.fn(),
  readCursorStableOffsetMock: vi.fn(),
}));

const findCursorAckTranscriptFileMock = findLatestCursorTranscriptFileMock;

vi.mock("node:fs/promises", () => ({
  mkdir: mkdirMock,
  writeFile: writeFileMock,
  readFile: readFileMock,
}));

vi.mock("../../src/agents/claude.js", async (importOriginal) => {
  const actual = await importOriginal<typeof ClaudeModule>();
  return {
    ...actual,
    ensureClaudeSettings: ensureClaudeSettingsMock,
  };
});

vi.mock("../../src/agents/opencode.js", async (importOriginal) => ({
  ...(await importOriginal<typeof OpenCodeModule>()),
  assertOpenCodeCompatibility: vi.fn(),
}));

vi.mock("../../src/agents/codex.js", () => ({
  buildCodexPlan: vi.fn(),
  buildCodexRestorePlan: vi.fn(),
  buildCodexResumePlan: vi.fn(),
  codexCommand: vi.fn(() => "codex"),
  ensureCodexHooksConfig: ensureCodexHooksConfigMock,
  findCodexSessionId: vi.fn(),
  captureCodexRolloutBaseline: captureCodexRolloutBaselineMock,
  scanCodexRolloutForMessage: scanCodexRolloutForMessageMock,
}));

vi.mock("../../src/agents/cursor.js", async (importOriginal) => ({
  ...(await importOriginal<typeof CursorModule>()),
  findCursorSessionId: findCursorSessionIdMock,
}));

vi.mock("../../src/cursor-jsonl-state.js", async (importOriginal) => ({
  ...(await importOriginal<typeof CursorJsonlStateModule>()),
  readCursorTranscriptEntries: readCursorTranscriptEntriesMock,
  readCursorStableOffset: readCursorStableOffsetMock,
  findLatestCursorTranscriptFile: findLatestCursorTranscriptFileMock,
}));

vi.mock("../../src/agents/claude-submit-ack.js", () => ({
  captureClaudeSubmitBaseline: captureClaudeSubmitBaselineMock,
  scanClaudeJsonlForMessage: scanClaudeJsonlForMessageMock,
}));

vi.mock("../../src/claude-session-status.js", () => ({
  readClaudeSessionStatus: readClaudeSessionStatusMock,
}));

vi.mock("../../src/claude-jsonl-state.js", async (importOriginal) => ({
  ...(await importOriginal<typeof ClaudeJsonlStateModule>()),
  readClaudeTranscriptEntries: readClaudeTranscriptEntriesMock,
}));

vi.mock("../../src/agents/cursor-submit-ack.js", async (importOriginal) => ({
  ...(await importOriginal<typeof CursorSubmitAckModule>()),
  captureCursorSubmitBaseline: captureCursorSubmitBaselineMock,
  scanCursorJsonlForMessage: scanCursorJsonlForMessageMock,
}));

vi.mock("../../src/agents/cursor.js", async (importOriginal) => ({
  ...(await importOriginal<typeof CursorModule>()),
  findCursorSessionId: findCursorSessionIdMock,
}));

import {
  agentEarlySubmitResendAllowed,
  agentHasLaunchSubmitAck,
  agentSubmitAckPacing,
  buildAgentLaunchPlan,
  buildAgentResumePlan,
  createAgentSubmitAckBinding,
  readAgentConversation,
  resumeAgentSubmitAckBinding,
  setupAgentHooks,
} from "../../src/agents/index.js";

beforeEach(() => {
  ensureCodexHooksConfigMock.mockReset();
  ensureClaudeSettingsMock.mockReset();
  captureCodexRolloutBaselineMock.mockReset();
  scanCodexRolloutForMessageMock.mockReset();
  captureClaudeSubmitBaselineMock.mockReset();
  scanClaudeJsonlForMessageMock.mockReset();
  mkdirMock.mockReset().mockResolvedValue(undefined);
  writeFileMock.mockReset().mockResolvedValue(undefined);
  readFileMock
    .mockReset()
    .mockRejectedValue(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
  captureCursorSubmitBaselineMock.mockReset();
  scanCursorJsonlForMessageMock.mockReset();
  findCursorSessionIdMock.mockReset().mockResolvedValue(null);
  readCursorTranscriptEntriesMock.mockReset().mockResolvedValue(null);
  readCursorStableOffsetMock.mockReset().mockRejectedValue(new Error("ENOENT"));
  findCursorAckTranscriptFileMock.mockReset();
  readClaudeTranscriptEntriesMock.mockReset();
});

describe("readAgentConversation Claude", () => {
  it("forwards the selected native config root and pinned session to the transcript reader", async () => {
    const entries = [{ kind: "message", role: "user", text: "hello" }];
    readClaudeTranscriptEntriesMock.mockResolvedValue(entries);

    const result = await readAgentConversation("claude", {
      worktreePath: "/repo",
      agentSessionId: "pinned",
      claudeConfigDir: "/checked/claude",
    });

    expect(result).toEqual(entries);
    expect(readClaudeTranscriptEntriesMock).toHaveBeenCalledWith(
      "/repo",
      "pinned",
      "/checked/claude",
    );
  });
});

describe("readAgentConversation cursor", () => {
  const entries = [{ kind: "tool", name: "Grep" }];

  it("reads the pinned id as-is without discovery", async () => {
    readCursorTranscriptEntriesMock.mockResolvedValue(entries);
    const result = await readAgentConversation("cursor", {
      worktreePath: "/repo",
      agentSessionId: "pinned",
      cursorConfigDir: "/data/cursor/s1",
    });
    expect(result).toEqual(entries);
    expect(findCursorSessionIdMock).not.toHaveBeenCalled();
    expect(readCursorTranscriptEntriesMock).toHaveBeenCalledWith("/repo", "pinned");
  });

  it("discovers the own chat id from the private config dir when unpinned", async () => {
    findCursorSessionIdMock.mockResolvedValue("own-chat");
    readCursorTranscriptEntriesMock.mockResolvedValue(entries);
    const result = await readAgentConversation("cursor", {
      worktreePath: "/repo",
      cursorConfigDir: "/data/cursor/s1",
    });
    expect(result).toEqual(entries);
    expect(findCursorSessionIdMock).toHaveBeenCalledWith("/repo", {
      configDir: "/data/cursor/s1",
    });
    expect(readCursorTranscriptEntriesMock).toHaveBeenCalledWith("/repo", "own-chat");
  });

  it("returns null without reading when no own chat exists", async () => {
    const result = await readAgentConversation("cursor", {
      worktreePath: "/repo",
      cursorConfigDir: "/data/cursor/s1",
    });
    expect(result).toBeNull();
    expect(readCursorTranscriptEntriesMock).not.toHaveBeenCalled();
  });

  it("returns null without discovery or read when no config dir is given", async () => {
    const result = await readAgentConversation("cursor", { worktreePath: "/repo" });
    expect(result).toBeNull();
    expect(findCursorSessionIdMock).not.toHaveBeenCalled();
    expect(readCursorTranscriptEntriesMock).not.toHaveBeenCalled();
  });
});

describe("setupAgentHooks", () => {
  it("builds OpenCode reasoning config together with MCP and write restrictions", async () => {
    const result = await setupAgentHooks({
      agent: "opencode",
      worktreePath: "/repo",
      sessionToolDir: "/tmp/tools",
      model: "provider/model",
      reasoningEffort: "high",
      reasoningVariantNames: ["low", "high", "custom"],
      restrictWrites: true,
      mcpBindings: [{ server: "tools", url: "http://localhost/mcp" }],
    });
    expect(JSON.parse(result.opencodeConfigContent ?? "{}")).toMatchObject({
      plugin: ["file:///tmp/tools/opencode-heartbeat.mjs"],
      agent: {
        build: { model: "provider/model", variant: "high" },
        plan: { model: "provider/model", variant: "high" },
      },
      provider: {
        provider: {
          models: { model: { variants: { low: { disabled: true }, custom: { disabled: true } } } },
        },
      },
      permission: { edit: "deny" },
      mcp: { tools: { enabled: true } },
    });
    expect(mkdirMock).toHaveBeenCalledWith("/tmp/tools", { recursive: true });
    expect(writeFileMock).toHaveBeenCalledWith(
      "/tmp/tools/opencode-heartbeat.mjs",
      expect.any(String),
    );
  });
  it("always returns the claude settings path, without restrictWrites by default", async () => {
    ensureClaudeSettingsMock.mockResolvedValue(
      "/tmp/spur-data/session-tools/api-1/claude/settings.json",
    );

    const result = await setupAgentHooks({
      agent: "claude",
      worktreePath: "/tmp/spur-worktrees/api/api-1",
      sessionToolDir: "/tmp/spur-data/session-tools/api-1",
    });

    expect(ensureClaudeSettingsMock).toHaveBeenCalledWith("/tmp/spur-data/session-tools/api-1", {
      restrictWrites: false,
    });
    expect(result).toEqual({
      claudeSettingsPath: "/tmp/spur-data/session-tools/api-1/claude/settings.json",
    });
    expect(ensureCodexHooksConfigMock).not.toHaveBeenCalled();
  });

  it("passes restrictWrites to the claude settings generator", async () => {
    ensureClaudeSettingsMock.mockResolvedValue(
      "/tmp/spur-data/session-tools/api-1/claude/settings.json",
    );

    const result = await setupAgentHooks({
      agent: "claude",
      worktreePath: "/tmp/spur-worktrees/api/api-1",
      sessionToolDir: "/tmp/spur-data/session-tools/api-1",
      restrictWrites: true,
    });

    expect(ensureClaudeSettingsMock).toHaveBeenCalledWith("/tmp/spur-data/session-tools/api-1", {
      restrictWrites: true,
    });
    expect(result).toEqual({
      claudeSettingsPath: "/tmp/spur-data/session-tools/api-1/claude/settings.json",
    });
  });

  it("trusts the session worktree path for codex", async () => {
    ensureCodexHooksConfigMock.mockResolvedValue("/tmp/spur-data/session-tools/api-1/codex-home");

    const result = await setupAgentHooks({
      agent: "codex",
      worktreePath: "/tmp/spur-worktrees/api/api-1",
      sessionToolDir: "/tmp/spur-data/session-tools/api-1",
    });

    expect(ensureCodexHooksConfigMock).toHaveBeenCalledWith(
      "/tmp/spur-data/session-tools/api-1",
      ["/tmp/spur-worktrees/api/api-1"],
      {},
    );
    expect(result).toEqual({
      codexHomePath: "/tmp/spur-data/session-tools/api-1/codex-home",
    });
  });

  it("writes an http mcp-config.json and returns its path for claude when mcpBindings are set", async () => {
    const result = await setupAgentHooks({
      agent: "claude",
      worktreePath: "/tmp/spur-worktrees/api/api-1",
      sessionToolDir: "/tmp/spur-data/session-tools/api-1",
      mcpBindings: [{ server: "playwright", url: "http://localhost:8742/mcp" }],
    });

    expect(result).toEqual({
      claudeMcpConfigPath: "/tmp/spur-data/session-tools/api-1/mcp-config.json",
    });
    const [path, contents] = writeFileMock.mock.calls[0] ?? [];
    expect(path).toBe("/tmp/spur-data/session-tools/api-1/mcp-config.json");
    // Client-facing URL must use "localhost", not the bare IP: @playwright/mcp's
    // DNS-rebinding protection rejects "127.0.0.1:<port>" with HTTP 403.
    expect(JSON.parse(contents as string)).toEqual({
      mcpServers: {
        playwright: { type: "http", url: "http://localhost:8742/mcp" },
      },
    });
  });

  it("merges host/project MCP servers into mcp-config.json, stripping host playwright in favor of Spur's", async () => {
    readFileMock.mockImplementation(async (path: string) => {
      if (path === "/home/user/.claude.json") {
        return JSON.stringify({
          mcpServers: {
            digitalocean: { command: "npx", args: ["-y", "digitalocean-mcp"] },
            playwright: { command: "npx", args: ["-y", "@playwright/mcp"] },
          },
        });
      }
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });

    const result = await setupAgentHooks({
      agent: "claude",
      worktreePath: "/tmp/spur-worktrees/api/api-1",
      sessionToolDir: "/tmp/spur-data/session-tools/api-1",
      mcpBindings: [{ server: "playwright", url: "http://localhost:8742/mcp" }],
      claudeConfigDir: "/home/user",
    });

    expect(result).toEqual({
      claudeMcpConfigPath: "/tmp/spur-data/session-tools/api-1/mcp-config.json",
    });
    expect(readFileMock).toHaveBeenCalledWith("/home/user/.claude.json", "utf8");
    const [, contents] = writeFileMock.mock.calls[0] ?? [];
    expect(JSON.parse(contents as string)).toEqual({
      mcpServers: {
        digitalocean: { command: "npx", args: ["-y", "digitalocean-mcp"] },
        playwright: { type: "http", url: "http://localhost:8742/mcp" },
      },
    });
  });

  it("prefers the local-scope (projects[worktreePath]) server over .mcp.json on a name collision", async () => {
    readFileMock.mockImplementation(async (path: string) => {
      if (path === "/home/user/.claude.json") {
        return JSON.stringify({
          projects: {
            "/tmp/spur-worktrees/api/api-1": {
              mcpServers: {
                shared: { command: "npx", args: ["-y", "local-scope-mcp"] },
              },
            },
          },
        });
      }
      if (path === "/tmp/spur-worktrees/api/api-1/.mcp.json") {
        return JSON.stringify({
          mcpServers: {
            shared: { command: "npx", args: ["-y", "project-scope-mcp"] },
          },
        });
      }
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });

    const result = await setupAgentHooks({
      agent: "claude",
      worktreePath: "/tmp/spur-worktrees/api/api-1",
      sessionToolDir: "/tmp/spur-data/session-tools/api-1",
      mcpBindings: [{ server: "playwright", url: "http://localhost:8742/mcp" }],
      claudeConfigDir: "/home/user",
    });

    expect(result).toEqual({
      claudeMcpConfigPath: "/tmp/spur-data/session-tools/api-1/mcp-config.json",
    });
    const [, contents] = writeFileMock.mock.calls[0] ?? [];
    expect(JSON.parse(contents as string)).toEqual({
      mcpServers: {
        shared: { command: "npx", args: ["-y", "local-scope-mcp"] },
        playwright: { type: "http", url: "http://localhost:8742/mcp" },
      },
    });
  });

  it("emits one mcpServers entry per binding for claude", async () => {
    const result = await setupAgentHooks({
      agent: "claude",
      worktreePath: "/tmp/spur-worktrees/api/api-1",
      sessionToolDir: "/tmp/spur-data/session-tools/api-1",
      mcpBindings: [
        { server: "playwright", url: "http://localhost:8742/mcp" },
        { server: "widget", url: "http://localhost:9001/widget" },
      ],
    });

    expect(result).toEqual({
      claudeMcpConfigPath: "/tmp/spur-data/session-tools/api-1/mcp-config.json",
    });
    const [, contents] = writeFileMock.mock.calls[0] ?? [];
    expect(JSON.parse(contents as string)).toEqual({
      mcpServers: {
        playwright: { type: "http", url: "http://localhost:8742/mcp" },
        widget: { type: "http", url: "http://localhost:9001/widget" },
      },
    });
  });

  // Claude 2.1.221 ignores an "mcpServers" block in settings.json (verified
  // with a scratch CLAUDE_CONFIG_DIR: `claude mcp list` shows a probe planted
  // in .claude.json and not the same probe in settings.json). Merging it would
  // make Spur start servers the session would otherwise never load.
  it("ignores mcpServers in settings.json, which claude does not read", async () => {
    readFileMock.mockImplementation(async (path: string) => {
      if (path === "/home/user/settings.json") {
        return JSON.stringify({
          mcpServers: { sentry: { command: "npx", args: ["-y", "sentry-mcp"] } },
        });
      }
      if (path === "/home/user/.claude.json") {
        return JSON.stringify({
          mcpServers: { shared: { command: "npx", args: ["-y", "user-scope-mcp"] } },
        });
      }
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });

    await setupAgentHooks({
      agent: "claude",
      worktreePath: "/tmp/spur-worktrees/api/api-1",
      sessionToolDir: "/tmp/spur-data/session-tools/api-1",
      mcpBindings: [{ server: "playwright", url: "http://localhost:8742/mcp" }],
      claudeConfigDir: "/home/user",
    });

    const [, contents] = writeFileMock.mock.calls[0] ?? [];
    expect(JSON.parse(contents as string)).toEqual({
      mcpServers: {
        shared: { command: "npx", args: ["-y", "user-scope-mcp"] },
        playwright: { type: "http", url: "http://localhost:8742/mcp" },
      },
    });
  });

  // Suppression path: a project pays no RAM for a globally-configured server it
  // does not use. Needs no sidecar binding to take effect.
  it("writes an authoritative mcp-config.json for mcpExclude alone, dropping the excluded server", async () => {
    readFileMock.mockImplementation(async (path: string) => {
      if (path === "/home/user/.claude.json") {
        return JSON.stringify({
          mcpServers: {
            playwright: { command: "npx", args: ["-y", "@playwright/mcp@latest"] },
            sentry: { command: "npx", args: ["-y", "sentry-mcp"] },
          },
        });
      }
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });

    const result = await setupAgentHooks({
      agent: "claude",
      worktreePath: "/tmp/spur-worktrees/api/api-1",
      sessionToolDir: "/tmp/spur-data/session-tools/api-1",
      mcpExclude: ["playwright"],
      claudeConfigDir: "/home/user",
    });

    expect(result).toEqual({
      claudeMcpConfigPath: "/tmp/spur-data/session-tools/api-1/mcp-config.json",
    });
    const [, contents] = writeFileMock.mock.calls[0] ?? [];
    expect(JSON.parse(contents as string)).toEqual({
      mcpServers: { sentry: { command: "npx", args: ["-y", "sentry-mcp"] } },
    });
  });

  it("keeps Spur's sidecar binding when the same server name is also excluded", async () => {
    readFileMock.mockImplementation(async (path: string) => {
      if (path === "/home/user/.claude.json") {
        return JSON.stringify({
          mcpServers: { playwright: { command: "npx", args: ["-y", "@playwright/mcp@latest"] } },
        });
      }
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });

    await setupAgentHooks({
      agent: "claude",
      worktreePath: "/tmp/spur-worktrees/api/api-1",
      sessionToolDir: "/tmp/spur-data/session-tools/api-1",
      mcpBindings: [{ server: "playwright", url: "http://localhost:8742/mcp" }],
      mcpExclude: ["playwright"],
      claudeConfigDir: "/home/user",
    });

    const [, contents] = writeFileMock.mock.calls[0] ?? [];
    expect(JSON.parse(contents as string)).toEqual({
      mcpServers: { playwright: { type: "http", url: "http://localhost:8742/mcp" } },
    });
  });

  it("stays out of the way when there is nothing to inject and nothing to exclude", async () => {
    const result = await setupAgentHooks({
      agent: "claude",
      worktreePath: "/tmp/spur-worktrees/api/api-1",
      sessionToolDir: "/tmp/spur-data/session-tools/api-1",
      mcpExclude: [],
      claudeConfigDir: "/home/user",
    });

    expect(result).toEqual({});
    expect(writeFileMock).not.toHaveBeenCalled();
  });

  it("forwards mcpExclude to codex hook config", async () => {
    ensureCodexHooksConfigMock.mockResolvedValue("/tmp/spur-data/session-tools/api-1/codex-home");

    await setupAgentHooks({
      agent: "codex",
      worktreePath: "/tmp/spur-worktrees/api/api-1",
      sessionToolDir: "/tmp/spur-data/session-tools/api-1",
      mcpExclude: ["playwright"],
    });

    expect(ensureCodexHooksConfigMock).toHaveBeenCalledWith(
      "/tmp/spur-data/session-tools/api-1",
      ["/tmp/spur-worktrees/api/api-1"],
      { mcpExclude: ["playwright"] },
    );
  });

  it("forwards mcpBindings to codex hook config", async () => {
    ensureCodexHooksConfigMock.mockResolvedValue("/tmp/spur-data/session-tools/api-1/codex-home");
    const mcpBindings = [{ server: "playwright", url: "http://localhost:8742/mcp" }];

    await setupAgentHooks({
      agent: "codex",
      worktreePath: "/tmp/spur-worktrees/api/api-1",
      sessionToolDir: "/tmp/spur-data/session-tools/api-1",
      mcpBindings,
    });

    expect(ensureCodexHooksConfigMock).toHaveBeenCalledWith(
      "/tmp/spur-data/session-tools/api-1",
      ["/tmp/spur-worktrees/api/api-1"],
      { mcpBindings },
    );
  });

  it("forwards restrictWrites to codex hook setup", async () => {
    ensureCodexHooksConfigMock.mockResolvedValue("/tmp/spur-data/session-tools/api-1/codex-home");

    await setupAgentHooks({
      agent: "codex",
      worktreePath: "/tmp/spur-worktrees/api/api-1",
      sessionToolDir: "/tmp/spur-data/session-tools/api-1",
      restrictWrites: true,
    });

    expect(ensureCodexHooksConfigMock).toHaveBeenCalledWith(
      "/tmp/spur-data/session-tools/api-1",
      ["/tmp/spur-worktrees/api/api-1"],
      { restrictWrites: true },
    );
  });
});

describe("buildAgentLaunchPlan", () => {
  it("passes Cursor effort through launch and resume dispatch", () => {
    const options = { model: "model[fast=true,effort=low]", reasoningEffort: "high" as const };
    expect(buildAgentLaunchPlan("cursor", "work", options).launchCommand).toContain(
      "--model 'model[fast=true,effort=high]'",
    );
    expect(buildAgentResumePlan("cursor", "chat", "agent", options).launchCommand).toContain(
      "--model 'model[fast=true,effort=high]'",
    );
  });
  it("keeps --force for cursor when restrictWrites is enabled", () => {
    const plan = buildAgentLaunchPlan("cursor", "review only", { restrictWrites: true });
    expect(plan.launchCommand).toBe("agent --force --sandbox disabled --model 'auto'");
    expect(plan.launchCommand).toContain("--force");
    expect(plan.launchCommand).not.toContain("--plan");
  });
});

describe("createAgentSubmitAckBinding", () => {
  const ctx = {
    worktreePath: "/tmp/spur-worktrees/api/api-1",
    codexSessionsDir: "/tmp/spur-data/session-tools/api-1/codex-home/sessions",
  };

  it("returns null for claude when no JSONL baseline can be captured", async () => {
    captureClaudeSubmitBaselineMock.mockResolvedValue(null);
    const binding = await createAgentSubmitAckBinding("claude", ctx);
    expect(binding).toBeNull();
  });

  it("returns a binding for claude that scans the captured baseline", async () => {
    captureClaudeSubmitBaselineMock.mockResolvedValue({ file: "/some/file.jsonl", size: 42 });
    scanClaudeJsonlForMessageMock.mockResolvedValue({
      found: true,
      scannedFile: "/some/rotated.jsonl",
    });

    const binding = await createAgentSubmitAckBinding("claude", ctx);
    expect(binding).not.toBeNull();
    const result = await binding?.scan("hello");
    expect(result).toEqual({ found: true, lastScannedFile: "/some/rotated.jsonl" });
    expect(scanClaudeJsonlForMessageMock).toHaveBeenCalledWith(
      { file: "/some/file.jsonl", size: 42 },
      "hello",
      ctx.worktreePath,
      undefined,
      undefined,
    );
  });

  it("threads the pinned native Claude session ID and config root into baseline and scan", async () => {
    captureClaudeSubmitBaselineMock.mockResolvedValue({ file: "/some/file.jsonl", size: 42 });
    scanClaudeJsonlForMessageMock.mockResolvedValue({
      found: true,
      scannedFile: "/some/file.jsonl",
    });

    const configDir = "/checked/claude";
    const pinnedCtx = { ...ctx, agentSessionId: "pinned-uuid", claudeConfigDir: configDir };
    const binding = await createAgentSubmitAckBinding("claude", pinnedCtx);
    await binding?.scan("hello");
    expect(captureClaudeSubmitBaselineMock).toHaveBeenCalledWith(ctx.worktreePath, "pinned-uuid", {
      freshLaunch: false,
      configDir,
    });
    expect(scanClaudeJsonlForMessageMock).toHaveBeenCalledWith(
      { file: "/some/file.jsonl", size: 42 },
      "hello",
      ctx.worktreePath,
      "pinned-uuid",
      { configDir },
    );
  });

  it("forwards ackNotBeforeMs to the claude scan", async () => {
    captureClaudeSubmitBaselineMock.mockResolvedValue({ file: "/some/file.jsonl", size: 42 });
    scanClaudeJsonlForMessageMock.mockResolvedValue({
      found: false,
      scannedFile: "/some/file.jsonl",
    });

    const binding = await createAgentSubmitAckBinding("claude", {
      ...ctx,
      agentSessionId: "pinned-uuid",
      ackNotBeforeMs: 1_700_000_000_000,
    });
    await binding?.scan("hello");
    expect(scanClaudeJsonlForMessageMock).toHaveBeenCalledWith(
      { file: "/some/file.jsonl", size: 42 },
      "hello",
      ctx.worktreePath,
      "pinned-uuid",
      { notBeforeMs: 1_700_000_000_000 },
    );
  });

  it("passes fresh-launch into the claude baseline capture", async () => {
    captureClaudeSubmitBaselineMock.mockResolvedValue({ file: "/some/file.jsonl", size: 0 });

    await createAgentSubmitAckBinding("claude", {
      ...ctx,
      agentSessionId: "pinned-uuid",
      freshLaunch: true,
    });

    expect(captureClaudeSubmitBaselineMock).toHaveBeenCalledWith(ctx.worktreePath, "pinned-uuid", {
      freshLaunch: true,
    });
  });

  it("returns a binding for codex that scans the rollout dir", async () => {
    const baseline = new Map<string, number>([["/some/rollout.jsonl", 100]]);
    captureCodexRolloutBaselineMock.mockResolvedValue(baseline);
    scanCodexRolloutForMessageMock.mockResolvedValue({
      found: true,
      lastScannedFile: "/some/rollout.jsonl",
    });

    const binding = await createAgentSubmitAckBinding("codex", ctx);
    expect(binding).not.toBeNull();
    const result = await binding?.scan("hello");
    expect(result).toEqual({ found: true, lastScannedFile: "/some/rollout.jsonl" });
    expect(scanCodexRolloutForMessageMock).toHaveBeenCalledWith(
      ctx.codexSessionsDir,
      "hello",
      baseline,
    );
  });

  it("returns null for cursor when no transcript baseline can be captured", async () => {
    captureCursorSubmitBaselineMock.mockResolvedValue(null);
    const binding = await createAgentSubmitAckBinding("cursor", ctx);
    expect(binding).toBeNull();
  });

  it("threads the pinned agentSessionId into cursor capture and scan, and reports the rotated file actually scanned", async () => {
    captureCursorSubmitBaselineMock.mockResolvedValue({ file: "/some/chat.jsonl", size: 7 });
    scanCursorJsonlForMessageMock.mockResolvedValue({
      found: true,
      scannedFile: "/rotated/chat.jsonl",
    });

    const pinnedCtx = { ...ctx, agentSessionId: "sid-1" };
    const binding = await createAgentSubmitAckBinding("cursor", pinnedCtx);
    expect(binding).not.toBeNull();
    const result = await binding?.scan("hello");

    expect(captureCursorSubmitBaselineMock).toHaveBeenCalledWith(
      ctx.worktreePath,
      "sid-1",
      undefined,
    );
    expect(scanCursorJsonlForMessageMock).toHaveBeenCalledWith(
      { file: "/some/chat.jsonl", size: 7 },
      "hello",
      ctx.worktreePath,
      "sid-1",
      undefined,
    );
    // The rotated path, not baseline.file: change (e) reports the file the scan
    // actually read, not a hardcoded baseline.
    expect(result).toEqual({ found: true, lastScannedFile: "/rotated/chat.jsonl" });
  });

  it("refreshes both the persisted baseline and the live scan baseline", async () => {
    const live: CursorSubmitAckModule.CursorSubmitBaseline = {
      file: "/some/chat.jsonl",
      size: 7,
      rotationOffsets: new Map([["/rotated/chat.jsonl", 9]]),
    };
    captureCursorSubmitBaselineMock.mockResolvedValue(live);
    scanCursorJsonlForMessageMock.mockResolvedValue({
      found: false,
      scannedFile: "/some/chat.jsonl",
    });

    readCursorStableOffsetMock.mockImplementation(async (file: string) =>
      file === live.file ? 70 : 90,
    );
    findCursorSessionIdMock.mockResolvedValue("rotated-id");
    findCursorAckTranscriptFileMock.mockResolvedValue("/rotated/chat.jsonl");
    const binding = await createAgentSubmitAckBinding("cursor", {
      ...ctx,
      agentSessionId: "pinned-id",
      cursorConfigDir: "/tmp/cursor-config",
    });
    const persisted = binding?.baseline;
    await binding?.markWriteStart?.();
    await binding?.scan("hello");

    expect(binding?.baseline).toBe(persisted);
    expect(persisted).toMatchObject({
      agent: "cursor",
      size: 70,
      rotated: { file: "/rotated/chat.jsonl", size: 90 },
    });
    expect(live.size).toBe(70);
    expect(live.rotationOffsets?.get("/rotated/chat.jsonl")).toBe(90);
    expect(scanCursorJsonlForMessageMock.mock.calls[0]?.[0]).toBe(live);
  });

  it("gives only cursor a markWriteStart hook (#982)", async () => {
    captureClaudeSubmitBaselineMock.mockResolvedValue({ file: "/c.jsonl", size: 1 });
    const claude = await createAgentSubmitAckBinding("claude", ctx);
    expect(claude?.markWriteStart).toBeUndefined();
  });

  it("forwards cursorConfigDir into the cursor scan when present", async () => {
    captureCursorSubmitBaselineMock.mockResolvedValue({ file: "/some/chat.jsonl", size: 7 });
    scanCursorJsonlForMessageMock.mockResolvedValue({
      found: false,
      scannedFile: "/some/chat.jsonl",
    });

    const pinnedCtx = {
      ...ctx,
      agentSessionId: "sid-1",
      cursorConfigDir: "/tmp/spur-data/cursor/session-1",
    };
    const binding = await createAgentSubmitAckBinding("cursor", pinnedCtx);
    await binding?.scan("hello");

    expect(captureCursorSubmitBaselineMock).toHaveBeenCalledWith(ctx.worktreePath, "sid-1", {
      cursorConfigDir: "/tmp/spur-data/cursor/session-1",
    });
    expect(scanCursorJsonlForMessageMock).toHaveBeenCalledWith(
      { file: "/some/chat.jsonl", size: 7 },
      "hello",
      ctx.worktreePath,
      "sid-1",
      { cursorConfigDir: "/tmp/spur-data/cursor/session-1" },
    );
  });

  it("binds a pending cursor baseline and reports no scanned file until a chat resolves", async () => {
    captureCursorSubmitBaselineMock.mockResolvedValue({ file: null, size: 0 });
    scanCursorJsonlForMessageMock.mockResolvedValue({ found: false, scannedFile: null });

    const cursorCtx = { ...ctx, cursorConfigDir: "/tmp/spur-data/cursor/session-1" };
    const binding = await createAgentSubmitAckBinding("cursor", cursorCtx);
    expect(binding).not.toBeNull();
    const result = await binding?.scan("hello");

    expect(captureCursorSubmitBaselineMock).toHaveBeenCalledWith(ctx.worktreePath, undefined, {
      cursorConfigDir: "/tmp/spur-data/cursor/session-1",
    });
    expect(result).toEqual({ found: false, lastScannedFile: null });
  });
});

describe("agentSubmitAckPacing", () => {
  it("gives a mid-session claude send a 5s first window and keeps the long resend window", () => {
    expect(agentSubmitAckPacing("claude")).toEqual({
      firstWindowMs: 5_000,
      windowMs: 300_000,
      maxResends: 2,
    });
    expect(agentSubmitAckPacing("claude", { freshLaunch: true })).toEqual({
      windowMs: 5_000,
      maxResends: 2,
    });
  });

  it("gives a claude slash command no early first window", () => {
    expect(agentSubmitAckPacing("claude", { slashCommand: true })).toEqual({
      windowMs: 300_000,
      maxResends: 2,
    });
  });

  it("allows the early Enter only while the claude status file shows a working or waiting turn", async () => {
    const ctx = { worktreePath: "/tmp/wt", agentSessionId: "sid-1" };

    readClaudeSessionStatusMock.mockResolvedValueOnce({ state: "waiting" });
    await expect(agentEarlySubmitResendAllowed("claude", ctx)).resolves.toBe(true);
    readClaudeSessionStatusMock.mockResolvedValueOnce({ state: "working" });
    await expect(agentEarlySubmitResendAllowed("claude", ctx)).resolves.toBe(true);
    readClaudeSessionStatusMock.mockResolvedValueOnce({ state: "needs_input" });
    await expect(agentEarlySubmitResendAllowed("claude", ctx)).resolves.toBe(false);
    readClaudeSessionStatusMock.mockResolvedValueOnce(null);
    await expect(agentEarlySubmitResendAllowed("claude", ctx)).resolves.toBe(false);
  });

  it("checks the selected Claude status directory before an early Enter", async () => {
    readClaudeSessionStatusMock.mockResolvedValueOnce({ state: "waiting" });
    await expect(
      agentEarlySubmitResendAllowed("claude", {
        worktreePath: "/tmp/wt",
        agentSessionId: "sid-1",
        claudeConfigDir: "/checked/claude",
      }),
    ).resolves.toBe(true);
    expect(readClaudeSessionStatusMock).toHaveBeenLastCalledWith(
      "/tmp/wt",
      "sid-1",
      "/checked/claude/sessions",
      {},
    );
  });

  it("refuses the claude early Enter for a slash command without reading the status file", async () => {
    const ctx = { worktreePath: "/tmp/wt", agentSessionId: "sid-1" };
    readClaudeSessionStatusMock.mockReset().mockResolvedValue({ state: "waiting" });

    await expect(
      agentEarlySubmitResendAllowed("claude", { ...ctx, slashCommand: true }),
    ).resolves.toBe(false);
    expect(readClaudeSessionStatusMock).not.toHaveBeenCalled();
    await expect(
      agentEarlySubmitResendAllowed("claude", { ...ctx, slashCommand: false }),
    ).resolves.toBe(true);
  });

  it("keeps the early Enter allowed for agents without a gate, slash or not", async () => {
    const ctx = { worktreePath: "/tmp/wt", agentSessionId: "sid-1", slashCommand: true };
    for (const agent of ["codex", "cursor", "opencode"] as const) {
      await expect(agentEarlySubmitResendAllowed(agent, ctx)).resolves.toBe(true);
    }
  });

  it("reports launch-send pacing for claude and codex only", () => {
    // Callers scope launch-send handling by this flag, so it must track exactly
    // the agents whose short window and Enter resends justify it.
    expect(agentHasLaunchSubmitAck("claude")).toBe(true);
    expect(agentHasLaunchSubmitAck("codex")).toBe(true);
    expect(agentHasLaunchSubmitAck("cursor")).toBe(false);
    expect(agentHasLaunchSubmitAck("opencode")).toBe(false);
  });

  it("bounds an interactive send to four 5s windows for every agent", () => {
    for (const agent of ["claude", "codex", "cursor", "opencode"] as const) {
      expect(agentSubmitAckPacing(agent, { interactive: true })).toEqual({
        windowMs: 5_000,
        maxResends: 3,
      });
    }
    // A launch send keeps its own pacing.
    expect(agentSubmitAckPacing("claude", { freshLaunch: true, interactive: true })).toEqual({
      windowMs: 5_000,
      maxResends: 2,
    });
  });

  it("keeps cursor pacing on a launch send", () => {
    expect(agentSubmitAckPacing("cursor", { freshLaunch: true })).toEqual({
      windowMs: 5_000,
      maxResends: 12,
    });
  });

  it("scans a codex launch send in 10s windows, bounded to 100s past the startup composer", () => {
    expect(agentSubmitAckPacing("codex")).toEqual({ windowMs: 300_000, maxResends: 2 });
    expect(agentSubmitAckPacing("codex", { freshLaunch: true })).toEqual({
      windowMs: 10_000,
      maxResends: 9,
    });
    expect(agentSubmitAckPacing("cursor")).toEqual({ windowMs: 5_000, maxResends: 12 });
  });
});

describe("Codex historical submit-ack scope", () => {
  const baseline = { agent: "codex" as const, offsets: { "/sessions/original.jsonl": 90 } };
  const context = {
    worktreePath: "/worktree",
    codexSessionsDir: "/sessions",
    agentSessionId: "native",
  };

  it.each([false, true])(
    "keeps default and1190-shaped resumes on the legacy matcher, launch=%s",
    async (freshLaunch) => {
      scanCodexRolloutForMessageMock.mockResolvedValue({ found: true, lastScannedFile: null });
      const binding = await resumeAgentSubmitAckBinding(
        "codex",
        { ...context, freshLaunch },
        baseline,
      );
      await binding?.scan(" text ");
      expect(scanCodexRolloutForMessageMock).toHaveBeenCalledExactlyOnceWith(
        context.codexSessionsDir,
        " text ",
        new Map(Object.entries(baseline.offsets)),
      );
      expect(captureCodexRolloutBaselineMock).not.toHaveBeenCalled();
    },
  );

  it("opts in only with an original persisted Codex baseline and pinned native UUID", async () => {
    scanCodexRolloutForMessageMock.mockResolvedValue({ found: true, lastScannedFile: null });
    const binding = await resumeAgentSubmitAckBinding(
      "codex",
      {
        ...context,
        codexAckScope: "current-native-baseline",
      },
      baseline,
    );
    expect(binding?.baseline).toEqual(baseline);
    await binding?.scan(" text ");
    expect(scanCodexRolloutForMessageMock).toHaveBeenCalledExactlyOnceWith(
      context.codexSessionsDir,
      " text ",
      new Map(Object.entries(baseline.offsets)),
      { nativeSessionId: context.agentSessionId, worktreePath: context.worktreePath },
    );
    expect(captureCodexRolloutBaselineMock).not.toHaveBeenCalled();
  });

  it("never captures a replacement baseline or falls back when strict provenance is absent", async () => {
    const strictContext = { ...context, codexAckScope: "current-native-baseline" as const };
    expect(await createAgentSubmitAckBinding("codex", strictContext)).toBeNull();
    expect(
      await resumeAgentSubmitAckBinding(
        "codex",
        { ...strictContext, agentSessionId: "" },
        baseline,
      ),
    ).toBeNull();
    expect(
      await resumeAgentSubmitAckBinding("codex", strictContext, {
        agent: "claude",
        file: "/other",
        size: 0,
      }),
    ).toBeNull();
    expect(captureCodexRolloutBaselineMock).not.toHaveBeenCalled();
    expect(scanCodexRolloutForMessageMock).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "preserves the default fresh-launch baseline capture, launch=%s",
    async (freshLaunch) => {
      const offsets = new Map([["/sessions/new.jsonl", 0]]);
      captureCodexRolloutBaselineMock.mockResolvedValue(offsets);
      const binding = await createAgentSubmitAckBinding("codex", { ...context, freshLaunch });
      await binding?.scan("hello");
      expect(captureCodexRolloutBaselineMock).toHaveBeenCalledExactlyOnceWith("/sessions");
      expect(scanCodexRolloutForMessageMock).toHaveBeenCalledExactlyOnceWith(
        "/sessions",
        "hello",
        offsets,
      );
    },
  );
});

describe("cursor submit-ack resume", () => {
  it("Q3/Q3b: restored cursor binding reuses identity, fresh paste differs, slash stays unchanged", async () => {
    const ctx = {
      worktreePath: "/owned/worktree",
      codexSessionsDir: "/owned/codex",
      message: "continue",
    };
    captureCursorSubmitBaselineMock.mockImplementation(async (_path, _id, options) => {
      if (!options?.deliveryId) return null;
      return { file: null, size: 0, deliveryId: options.deliveryId };
    });
    const first = await createAgentSubmitAckBinding("cursor", ctx);
    if (!first || first.baseline.agent !== "cursor") throw new Error("missing cursor binding");
    const id = first.baseline.deliveryId;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(first.inputText).toBe(`[Spur delivery: ${id}]\n\ncontinue`);
    const restored = await resumeAgentSubmitAckBinding("cursor", ctx, first.baseline);
    expect(restored?.baseline).toEqual(first.baseline);
    expect(restored?.inputText).toBe(first.inputText);
    expect(captureCursorSubmitBaselineMock).toHaveBeenCalledTimes(1);
    const next = await createAgentSubmitAckBinding("cursor", ctx);
    expect(next?.baseline).not.toEqual(first.baseline);
    const slash = await createAgentSubmitAckBinding("cursor", { ...ctx, message: "/help" });
    expect(slash).toBeNull();
  });
  it("rebinds a persisted rotated-chat offset and forwards cursorConfigDir to the scan", async () => {
    scanCursorJsonlForMessageMock.mockResolvedValue({ found: true, scannedFile: "/r.jsonl" });
    const ctx = {
      worktreePath: "/tmp/worktree",
      codexSessionsDir: "/tmp/codex-sessions",
      agentSessionId: "sid-1",
      cursorConfigDir: "/tmp/spur-data/cursor/session-1",
    };
    const persisted = {
      agent: "cursor" as const,
      file: "/k.jsonl",
      size: 9,
      rotated: { file: "/r.jsonl", size: 40 },
    };

    const binding = await resumeAgentSubmitAckBinding("cursor", ctx, persisted);
    expect(binding?.baseline).toEqual(persisted);
    expect(await binding?.scan("hello")).toEqual({ found: true, lastScannedFile: "/r.jsonl" });
    expect(captureCursorSubmitBaselineMock).not.toHaveBeenCalled();
    expect(scanCursorJsonlForMessageMock).toHaveBeenCalledWith(
      { file: "/k.jsonl", size: 9, rotationOffsets: new Map([["/r.jsonl", 40]]) },
      "hello",
      "/tmp/worktree",
      "sid-1",
      { cursorConfigDir: "/tmp/spur-data/cursor/session-1" },
    );
  });
});
