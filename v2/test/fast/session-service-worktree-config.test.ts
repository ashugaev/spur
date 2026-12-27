import {
  resetSessionServiceHarness,
  disposeSessionServiceHarness,
  baseConfig,
  loadConfigMock,
  loadProjectConfigMock,
  findProjectConfigPathInDirectoryMock,
  loadSessionServiceModule,
  createSessionStore,
  runningSession,
  mockClaudeJsonlState,
  createTmuxSidecarSessionMock,
  sidecarTmuxAliveMock,
  workspaceExistsMock,
  TEST_DATA_DIR,
} from "../helpers/session-service-harness.js";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as configModule from "../../src/config.js";

beforeEach(async () => {
  await resetSessionServiceHarness(() => []);
  mockClaudeJsonlState("waiting");
});

afterEach(disposeSessionServiceHarness);

const SOURCE_WITH_UNSET_TOKEN = [
  "    sources:",
  "      tg:",
  "        type: telegram",
  '        token: "${SPUR_TEST_UNSET_TELEGRAM_TOKEN}"',
  "        chatId: 1",
  "        allowedUsers: [1]",
];

// Real worktree spur.yaml parsed by the real loader; the daemon config declares ui without dependsOn.
async function fixture(yaml: (worktreePath: string) => string[]) {
  const actual = await vi.importActual<typeof configModule>("../../src/config.js");
  loadProjectConfigMock.mockImplementation((...args: Parameters<typeof actual.loadProjectConfig>) =>
    actual.loadProjectConfig(...args),
  );
  findProjectConfigPathInDirectoryMock.mockImplementation((directory: string) => {
    const candidate = join(directory, "spur.yaml");
    return existsSync(candidate) ? candidate : undefined;
  });
  const config = baseConfig();
  loadConfigMock.mockReturnValue({
    ...config,
    mcp: { port: 4311 },
    voice: { provider: "whisper_cpp", language: "en", model: "base" },
    projects: {
      api: {
        ...config.projects.api,
        sidecars: {
          ui: { command: "pnpm ui", autoStart: false },
          daemon: { command: "pnpm daemon", autoStart: false },
        },
      },
    },
  });
  const worktreePath = join(TEST_DATA_DIR, "worktrees", "api", "api-1");
  mkdirSync(worktreePath, { recursive: true });
  const configPath = join(worktreePath, "spur.yaml");
  writeFileSync(configPath, yaml(worktreePath).join("\n"), "utf8");
  createSessionStore(runningSession({ worktreePath, worktree: true }));
  sidecarTmuxAliveMock.mockResolvedValue(false);
  workspaceExistsMock.mockReturnValue(true);
  const { SessionService } = await loadSessionServiceModule();
  const service = new SessionService("/tmp/spur.yaml", "2026-03-18T10:00:00.000Z", {
    deferBackgroundLoops: true,
  });
  return { service, worktreePath, configPath };
}

const launchedSidecars = (): string[] =>
  createTmuxSidecarSessionMock.mock.calls.map(([args]) => args.sidecarName as string);

const sessionScopedLoads = (): number =>
  loadProjectConfigMock.mock.calls.filter(
    ([, , options]) => (options as { sessionScoped?: boolean } | undefined)?.sessionScoped === true,
  ).length;

describe("sidecar start with a worktree spur.yaml", () => {
  it("starts the worktree-declared dependency when a source token is unresolved", async () => {
    const { service } = await fixture((worktreePath) => [
      "projects:",
      "  api:",
      `    path: ${worktreePath}`,
      ...SOURCE_WITH_UNSET_TOKEN,
      "    sidecars:",
      "      ui:",
      "        command: pnpm ui",
      "        dependsOn: [daemon]",
      "      daemon:",
      "        command: pnpm daemon",
    ]);

    const result = await service.startSidecar("api-1", "ui");

    expect(launchedSidecars()).toEqual(["daemon", "ui"]);
    expect(result).not.toHaveProperty("configRejected");
  });

  it("reports the rejected worktree config on start", async () => {
    const { service, configPath } = await fixture((worktreePath) => [
      "projects:",
      "  api:",
      `    path: ${worktreePath}`,
      "    sidecars:",
      "      ui:",
      "        command: pnpm ui",
      "        autoStart: nope",
    ]);

    const result = await service.startSidecar("api-1", "ui");

    expect(launchedSidecars()).toEqual(["ui"]);
    expect(result.configRejected).toEqual({
      path: configPath,
      error: expect.stringContaining("projects.api.sidecars.ui.autoStart"),
    });
  });

  it("reports a worktree config without the session project", async () => {
    const { service, configPath } = await fixture((worktreePath) => [
      "projects:",
      "  other:",
      `    path: ${worktreePath}`,
    ]);

    const result = await service.startSidecar("api-1", "ui");

    expect(result.configRejected).toEqual({
      path: configPath,
      error: "does not define projects.api",
    });
  });

  it("names the failing field and never a value in the rejection", async () => {
    const dependency = await fixture((worktreePath) => [
      "projects:",
      "  api:",
      `    path: ${worktreePath}`,
      "    sidecars:",
      "      ui:",
      "        command: pnpm ui",
      "        dependsOn: [secret-dependency-name]",
    ]);
    const unknownDependency = await dependency.service.startSidecar("api-1", "ui");
    expect(unknownDependency.configRejected?.error).toBe(
      "projects.api.sidecars.ui.dependsOn is invalid",
    );
    await disposeSessionServiceHarness();

    await resetSessionServiceHarness(() => []);
    mockClaudeJsonlState("waiting");
    const regex = await fixture((worktreePath) => [
      "projects:",
      "  api:",
      `    path: ${worktreePath}`,
      "    branchNaming:",
      '      regex: "(secret-regex"',
    ]);
    const badRegex = await regex.service.startSidecar("api-1", "ui");
    expect(badRegex.configRejected?.error).toBe("projects.api.branchNaming.regex is invalid");
    expect(JSON.stringify(badRegex.configRejected)).not.toContain("secret-regex");
    await disposeSessionServiceHarness();

    await resetSessionServiceHarness(() => []);
    mockClaudeJsonlState("waiting");
    const root = await fixture((worktreePath) => [
      "tmux: 5",
      "projects:",
      "  api:",
      `    path: ${worktreePath}`,
    ]);
    const rootField = await root.service.startSidecar("api-1", "ui");
    expect(rootField.configRejected?.error).toBe("tmux is invalid");
  });

  it("adds the rejection reason to the unconfigured-sidecar error", async () => {
    const { service, configPath } = await fixture((worktreePath) => [
      "projects:",
      "  api:",
      `    path: ${worktreePath}`,
      "    sidecars:",
      "      ui:",
      "        command: pnpm ui",
      "        autoStart: nope",
    ]);

    await expect(service.startSidecar("api-1", "missing")).rejects.toThrow(
      new RegExp(
        `has no sidecar "missing" configured \\(${configPath.replaceAll(".", "\\.")}: .*autoStart.*; daemon project config is in effect\\)$`,
      ),
    );
  });

  it("keeps the rejection across cached and uncached resolution", async () => {
    const { service, worktreePath, configPath } = await fixture((path) => [
      "projects:",
      "  api:",
      `    path: ${path}`,
      "    sidecars:",
      "      ui:",
      "        command: pnpm ui",
      "        autoStart: nope",
    ]);

    const first = await service.startSidecar("api-1", "ui");
    const second = await service.startSidecar("api-1", "ui");

    expect(first.configRejected?.path).toBe(configPath);
    expect(second.configRejected).toEqual(first.configRejected);
    expect(sessionScopedLoads()).toBe(1);

    // A path statSync rejects is parsed uncached on every call.
    const unstatable = join(worktreePath, "missing", "spur.yaml");
    findProjectConfigPathInDirectoryMock.mockReturnValue(unstatable);
    const third = await service.startSidecar("api-1", "ui");
    const fourth = await service.startSidecar("api-1", "ui");

    expect(third.configRejected?.path).toBe(unstatable);
    expect(fourth.configRejected?.path).toBe(unstatable);
    expect(sessionScopedLoads()).toBeGreaterThan(3);
  });
});

describe("rejection reason over loader message shapes", () => {
  it.each([
    [
      "path then space",
      "projects.api.sidecars.ui.autoStart must be a boolean",
      "projects.api.sidecars.ui.autoStart is invalid",
    ],
    [
      "path then colon",
      'projects.api.sidecars.web.ports: at most one port may define "url"',
      "projects.api.sidecars.web.ports is invalid",
    ],
    [
      "path then colon, block text",
      "projects.api.spawn: put per-block fields inside blocks[]",
      "projects.api.spawn is invalid",
    ],
    [
      "colon inside a key",
      "projects.api.sidecars.web.ports.http:secret-bad must define an env",
      "config is invalid",
    ],
    [
      "indexed path",
      "projects.api.symlinks[0] must be a non-empty string",
      "projects.api.symlinks[0] is invalid",
    ],
    ["root key", "tmux must be an object", "tmux is invalid"],
    [
      "bare key then quote",
      'sessionPrefix "secret-prefix" is duplicated in projects.a and projects.b',
      "sessionPrefix is invalid",
    ],
    [
      "dependsOn name",
      'projects.api.sidecars.ui.dependsOn references unknown sidecar "secret-dependency-name"',
      "projects.api.sidecars.ui.dependsOn is invalid",
    ],
    [
      "branchNaming regex",
      "projects.api.branchNaming.regex must be a valid JavaScript regular expression: Invalid regular expression: /(secret-regex/: Unterminated group",
      "projects.api.branchNaming.regex is invalid",
    ],
    [
      "quoted url",
      'projects.api.sidecars.web.ports.http.url must be a URL (got "https://secret-host.example/{port}")',
      "projects.api.sidecars.web.ports.http.url is invalid",
    ],
    ["not a key", "Config file not found: /secret/path/spur.yaml", "config is invalid"],
    ["quoted first", '"secret-value" must be a string', "config is invalid"],
  ])("%s", async (_shape, message, expected) => {
    const { service } = await fixture((worktreePath) => [
      "projects:",
      "  api:",
      `    path: ${worktreePath}`,
    ]);
    loadProjectConfigMock.mockImplementation(() => {
      throw new Error(message);
    });

    const result = await service.startSidecar("api-1", "ui");

    expect(result.configRejected?.error).toBe(expected);
    expect(result.configRejected?.error).not.toContain("secret");
  });
});
