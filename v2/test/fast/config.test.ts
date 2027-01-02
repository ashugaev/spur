import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { totalmem } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildSidecarLinkUrl,
  createProjectConfigScaffold,
  deriveAdmissionFloorBytes,
  deriveMaxLiveSessions,
  deriveShedCriticalFloorBytes,
  findProjectConfigPath,
  findProjectConfigPathInDirectory,
  isSameInstanceConfigPath,
  loadConfig,
  loadInstanceConfigReadOnly,
  loadProjectConfig,
  parseConfigText,
  resolveConfigPath,
  writeProjectConfigScaffold,
} from "../../src/config.js";
import {
  DEFAULT_EVENT_LOG_COLLAPSE_WINDOW_MS,
  DEFAULT_EVENT_LOG_HOT_BYTES,
  DEFAULT_EVENT_LOG_RETAIN_ARCHIVES,
  DEFAULT_EVENT_LOG_SHARD_HOT_BYTES,
} from "../../src/event-log.js";
import { resolveBootstrapConfigReferencePath } from "../../src/bootstrap-prompt.js";
import { DEFAULT_PROJECT_PREFLIGHT_PROMPT } from "../../src/preflight-contract.js";
import { writeCloseoutArchive } from "../../src/closeout-archive.js";
import { createTempDir } from "../helpers/common.js";

const tempDirs: string[] = [];
const initialCwd = process.cwd();
const initialSpurConfig = process.env["SPUR_CONFIG"];
const WORKTREE_PATH_SHELL_TOKEN = "$" + "{worktreePathShell}";
const WORKTREE_PATH_URL_TOKEN = "$" + "{worktreePathUrl}";

describe("instance Telegram default reference", () => {
  it("parses a registered-only reference before project registry loading", async () => {
    const root = await createTempDir("spur-telegram-default-config-");
    tempDirs.push(root);
    const config = parseConfigText(
      join(root, "telegram-default.yaml"),
      "telegram: {defaultSource: {projectId: registered, sourceId: bot}}\n",
    );
    expect(config.telegram?.defaultSource).toEqual({ projectId: "registered", sourceId: "bot" });
    expect(config.projects.registered).toBeUndefined();
    const local = parseConfigText(
      join(root, "project.yaml"),
      `telegram: {defaultSource: {projectId: foreign, sourceId: other}}\nprojects: {local: {path: ${root}}}`,
      config,
    );
    expect(local.telegram).toEqual(config.telegram);
  });

  it.each([
    "{defaultSource: null}",
    "{defaultSource: {projectId: registered}}",
    "{defaultSource: {projectId: '', sourceId: bot}}",
    "{defaultSource: {projectId: registered, sourceId: bot, chatId: -1001}}",
    "{token: secret}",
  ])("rejects malformed default syntax %s", (value) => {
    expect(() => parseConfigText("/tmp/telegram-default.yaml", `telegram: ${value}`)).toThrow(
      "telegram",
    );
  });
});

describe("cron source enabled state", () => {
  const read = (field: string) =>
    parseConfigText(
      "/tmp/spur.yaml",
      `projects:
  api:
    path: /tmp
    sources:
      check: {type: cron, schedule: "*/5 * * * *"${field}}`,
    ).projects["api"]?.sources["check"];

  it("defaults to enabled and preserves an explicit boolean", () => {
    expect(read("")).toMatchObject({ enabled: true });
    expect(read(", enabled: true")).toEqual(read(""));
    expect(read(", enabled: false")).toMatchObject({ enabled: false });
  });

  it.each(['"false"', "null"])("rejects enabled: %s", (value) => {
    expect(() => read(`, enabled: ${value}`)).toThrow("projects.api.sources.check.enabled");
  });
});

describe("script source configuration", () => {
  async function scriptConfig(fields: string, trigger = "") {
    return loadConfig(
      await writeConfig(`
projects:
  api:
    path: $REPO_PATH
    sources:
      check:
        type: script
${fields.includes("command:") ? "" : "        command: [bash, ./check.sh]"}
${fields.includes("schedule:") ? "" : '        schedule: "*/5 * * * *"'}
${fields}
${trigger}`),
    );
  }
  it("applies script defaults at boundary", async () => {
    const config = await scriptConfig("");
    expect(config.projects["api"]?.sources["check"]).toEqual({
      type: "script",
      command: ["bash", "./check.sh"],
      schedule: "*/5 * * * *",
      cwd: config.projects["api"]?.path,
      timeoutMs: 60000,
      env: {},
      emitExisting: false,
      runOnStart: false,
    });
  });
  it("keeps string command as one executable and literal env values intact", async () => {
    vi.stubEnv("SCRIPT_REGION", "zone");
    const config = await scriptConfig(
      '        command: "./check.sh --flag"\n        env: {REGION: US, EXPANDED: "' +
        "$" +
        '{SCRIPT_REGION}", EMPTY: ""}',
    );
    expect(config.projects["api"]?.sources["check"]).toMatchObject({
      command: ["./check.sh --flag"],
      env: { REGION: "US", EXPANDED: "zone", EMPTY: "" },
    });
  });
  it.each(["[]", "[1]", '""', '["bad\\0arg"]'])("rejects invalid command %s", async (command) => {
    await expect(scriptConfig(`        command: ${command}`)).rejects.toThrow(
      "projects.api.sources.check.command",
    );
  });
  it.each(['"bad cron"', '"* * * * * *"', "null"])(
    "rejects invalid schedule %s",
    async (schedule) => {
      await expect(scriptConfig(`        schedule: ${schedule}`)).rejects.toThrow(
        "projects.api.sources.check.schedule",
      );
    },
  );
  it.each([1, 2147483647])("accepts timeout boundary %s", async (timeoutMs) => {
    const config = await scriptConfig(`        timeoutMs: ${timeoutMs}`);
    expect(config.projects["api"]?.sources["check"]).toMatchObject({ timeoutMs });
  });
  it.each(["0", "-1", "1.5", "2147483648", '"100"'])(
    "rejects invalid timeout %s",
    async (timeout) => {
      await expect(scriptConfig(`        timeoutMs: ${timeout}`)).rejects.toThrow(
        "projects.api.sources.check.timeoutMs",
      );
    },
  );
  it.each(['{A: "' + "$" + '{SPUR_SCRIPT_TEST_UNSET}"}', '{SPUR_X: "spoof"}'])(
    "rejects invalid env %s",
    async (env) => {
      vi.stubEnv("SPUR_SCRIPT_TEST_UNSET", "");
      await expect(scriptConfig(`        env: ${env}`)).rejects.toThrow(
        "projects.api.sources.check.env",
      );
    },
  );
  const trigger = (event: string, action: string) =>
    `    triggers:\n      handle:\n        source: check\n        event: ${event}\n        ${action}`;
  it("accepts script spawn autoComplete", async () => {
    const config = await scriptConfig(
      "",
      trigger("script:item.new", 'spawn: {prompt: "{{id}}", autoComplete: true}'),
    );
    expect(config.projects["api"]?.triggers["handle"]).toMatchObject({
      event: "script:item.new",
      spawn: { autoClose: true },
    });
  });
  it.each([
    ["", undefined],
    ["autoClose: true", true],
    ["autoClose: false", false],
    ["autoComplete: true", true],
    ["autoComplete: false", false],
    ["autoClose: true, autoComplete: true", true],
    ["autoClose: false, autoComplete: false", false],
  ] as const)("normalizes autoClose aliases once: %s", async (policy, expected) => {
    for (const fields of ['prompt: "{{id}}"', 'blocks: [{prompt: "{{id}}"}]']) {
      const config = await scriptConfig(
        "",
        trigger("script:item.new", `spawn: {${fields}${policy ? `, ${policy}` : ""}}`),
      );
      const parsed = config.projects["api"]?.triggers["handle"];
      if (!parsed || !("spawn" in parsed)) throw new Error("Missing spawn trigger");
      expect(parsed.spawn.autoClose).toBe(expected);
      expect(Object.hasOwn(parsed.spawn, "autoClose")).toBe(expected !== undefined);
      expect(Object.hasOwn(parsed.spawn, "autoComplete")).toBe(false);
    }
  });
  it.each(["autoClose: true, autoComplete: false", "autoClose: false, autoComplete: true"])(
    "rejects opposite aliases in the same spawn object: %s",
    async (policy) => {
      await expect(
        scriptConfig("", trigger("script:item.new", `spawn: {prompt: work, ${policy}}`)),
      ).rejects.toThrow("autoClose and projects.api.triggers.handle.spawn.autoComplete must agree");
    },
  );
  it.each(["autoClose", "autoComplete"])(
    "validates each %s alias even beside a valid peer",
    async (key) => {
      const peer = key === "autoClose" ? "autoComplete" : "autoClose";
      for (const invalid of ['"true"', "null", "1", "{}", "[]"]) {
        await expect(
          scriptConfig(
            "",
            trigger("script:item.new", `spawn: {prompt: work, ${key}: ${invalid}, ${peer}: true}`),
          ),
        ).rejects.toThrow(`${key} must be a boolean`);
      }
    },
  );
  it.each(["autoClose", "autoComplete"])(
    "rejects present %s with multiple blocks even when false",
    async (key) => {
      await expect(
        scriptConfig(
          "",
          trigger(
            "script:item.new",
            `spawn: {blocks: [{prompt: one}, {prompt: two}], ${key}: false}`,
          ),
        ),
      ).rejects.toThrow("autoClose is not supported with multiple spawn blocks");
    },
  );
  it("rejects wrong events, send triggers and duplicate work-item triggers", async () => {
    await expect(scriptConfig("", trigger("cron:tick", "spawn: {prompt: fix}"))).rejects.toThrow(
      "script:item.new",
    );
    await expect(
      scriptConfig("", trigger("script:item.new", "send: {prompt: fix}")),
    ).rejects.toThrow("send is unsupported");
    await expect(
      scriptConfig(
        "",
        trigger("script:item.new", "spawn: {prompt: fix}") +
          "\n      second:\n        source: check\n        event: script:item.new\n        spawn: {prompt: fix}",
      ),
    ).rejects.toThrow(/at most one|multiple|already|only one/i);
  });
});

async function writeConfig(content: string): Promise<string> {
  return writeNamedConfig("spur.yaml", content);
}

async function writeNamedConfig(name: string, content: string): Promise<string> {
  const dir = await createTempDir("spur-fast-config-");
  tempDirs.push(dir);
  const repoPath = join(dir, "repo");
  await mkdir(repoPath, { recursive: true });
  const configPath = join(dir, name);
  await writeFile(configPath, content.replaceAll("$REPO_PATH", repoPath), "utf8");
  return configPath;
}

async function writeProjectEnv(configPath: string, content: string): Promise<void> {
  await writeFile(join(configPath, "..", "repo", ".env"), content, "utf8");
}

async function createConfigSearchMissDir(): Promise<string> {
  try {
    return await mkdtemp(join("/dev/shm", "spur-fast-config-missing-"));
  } catch {
    return createTempDir("spur-fast-config-missing-");
  }
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.chdir(initialCwd);
  if (initialSpurConfig === undefined) {
    delete process.env["SPUR_CONFIG"];
  } else {
    process.env["SPUR_CONFIG"] = initialSpurConfig;
  }
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("loadConfig", () => {
  it.each([
    [4310, 5555, 4311],
    [4311, 5555, 4312],
    [4310, 4311, 4312],
    [4311, 4312, 4313],
  ])("derives MCP port excluding daemon %i and UI %i", async (daemon, ui, expected) => {
    const path = await writeNamedConfig(
      "config.yaml",
      `server:\n  port: ${daemon}\nui:\n  port: ${ui}\n`,
    );
    expect(loadConfig(path).mcp.port).toBe(expected);
  });
  it("loads instance MCP port and rejects collisions or invalid ports", async () => {
    const configPath = await writeNamedConfig("config.yaml", "mcp:\n  port: 4321\n");
    expect(loadConfig(configPath).mcp.port).toBe(4321);
    for (const port of [0, 65536, 1.5, 4310, 5555]) {
      await writeFile(configPath, `mcp:\n  port: ${port}\n`);
      expect(() => loadConfig(configPath)).toThrow("mcp.port");
    }
  });

  it("inherits instance MCP port instead of project override", async () => {
    const instance = await writeNamedConfig("config.yaml", "mcp:\n  port: 4321\n");
    const project = await writeConfig(
      "mcp:\n  port: 9\nprojects:\n  test:\n    path: $REPO_PATH\n",
    );
    expect(loadProjectConfig(project, loadConfig(instance)).mcp.port).toBe(4321);
  });
  it("normalizes webhook sources and resolves their secret", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      incoming:
        type: webhook
        port: 8456
        path: /events/provider
        secret: \${WEBHOOK_SECRET}
    triggers:
      receive:
        source: incoming
        event: webhook:received
        spawn:
          prompt: "Handle {{body}} received at {{receivedAt}}"
`);
    await writeProjectEnv(configPath, "WEBHOOK_SECRET=test-webhook-key\n");

    const config = loadConfig(configPath);

    expect(config.projects.backend?.sources.incoming).toEqual({
      type: "webhook",
      host: "127.0.0.1",
      port: 8456,
      path: "/events/provider",
      secret: "test-webhook-key",
    });
    expect(config.projects.backend?.triggers.receive).toMatchObject({
      source: "incoming",
      event: "webhook:received",
    });
  });

  it.each([
    ["127.0.0.1", "127.0.0.1"],
    ["::1", "::1"],
    ["0:0:0:0:0:0:0:1", "::1"],
    ["2001:0db8:0000:0000:0000:0000:0000:0001", "2001:db8::1"],
  ])("stores webhook host %s as %s", async (host, expected) => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      incoming:
        type: webhook
        host: "${host}"
        port: 8456
        path: /events
        secret: test-webhook-key
`);

    const config = loadConfig(configPath);

    expect(config.projects.backend?.sources.incoming).toMatchObject({ host: expected });
  });

  it.each([
    [
      "host",
      "host: localhost\n        port: 8456\n        path: /events\n        secret: test-webhook-key",
      "host must be an IPv4 or IPv6 literal without a zone id",
    ],
    [
      "zone-scoped host",
      "host: fe80::1%lo\n        port: 8456\n        path: /events\n        secret: test-webhook-key",
      "host must be an IPv4 or IPv6 literal without a zone id",
    ],
    [
      "port",
      "port: 0\n        path: /events\n        secret: test-webhook-key",
      "port must be an integer between 1 and 65535",
    ],
    [
      "path",
      "port: 8456\n        path: //events\n        secret: test-webhook-key",
      "path must be 1 through 2048 visible ASCII bytes",
    ],
    [
      "secret",
      "port: 8456\n        path: /events\n        secret: short",
      "secret must be 16 through 512 visible ASCII bytes",
    ],
    [
      "unknown key",
      "port: 8456\n        path: /events\n        secret: test-webhook-key\n        extra: true",
      "extra is not supported for webhook sources",
    ],
  ])("rejects invalid webhook %s", async (_name, fields, message) => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      incoming:
        type: webhook
        ${fields}
`);

    expect(() => loadConfig(configPath)).toThrow(message);
  });

  it("rejects duplicate webhook binds inside one config", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      first:
        type: webhook
        host: "::1"
        port: 8456
        path: /first
        secret: test-webhook-key
      second:
        type: webhook
        host: "0:0:0:0:0:0:0:1"
        port: 8456
        path: /second
        secret: second-webhook-key
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.sources.second duplicates webhook bind [::1]:8456 owned by projects.backend.sources.first",
    );
  });

  it.each([
    ["0.0.0.0", "127.0.0.1"],
    ["::", "::1"],
    ["::", "127.0.0.1"],
    ["::ffff:127.0.0.1", "127.0.0.1"],
  ])("rejects overlapping webhook binds %s and %s", async (firstHost, secondHost) => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      first:
        type: webhook
        host: "${firstHost}"
        port: 8456
        path: /first
        secret: test-webhook-key
      second:
        type: webhook
        host: "${secondHost}"
        port: 8456
        path: /second
        secret: second-webhook-key
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.sources.second duplicates webhook bind",
    );
  });

  it("rejects overlapping webhook binds across projects", async () => {
    const configPath = await writeConfig(`
projects:
  api:
    path: $REPO_PATH
    sources:
      incoming:
        type: webhook
        host: "::ffff:127.0.0.1"
        port: 8456
        path: /api
        secret: test-webhook-key
  web:
    path: $REPO_PATH
    sessionPrefix: web
    sources:
      incoming:
        type: webhook
        host: "127.0.0.1"
        port: 8456
        path: /web
        secret: second-webhook-key
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.web.sources.incoming duplicates webhook bind 127.0.0.1:8456 owned by projects.api.sources.incoming",
    );
  });

  it("allows distinct specific IPv4 and IPv6 webhook binds", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      ipv6:
        type: webhook
        host: "::1"
        port: 8456
        path: /ipv6
        secret: test-webhook-key
      ipv4:
        type: webhook
        host: "127.0.0.1"
        port: 8456
        path: /ipv4
        secret: second-webhook-key
`);

    expect(loadConfig(configPath).projects.backend?.sources).toMatchObject({
      ipv6: { host: "::1", port: 8456 },
      ipv4: { host: "127.0.0.1", port: 8456 },
    });
  });

  it("rejects a webhook bind on the daemon host and port", async () => {
    const configPath = await writeConfig(`
server:
  port: 8456
projects:
  backend:
    path: $REPO_PATH
    sources:
      incoming:
        type: webhook
        port: 8456
        path: /events
        secret: test-webhook-key
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.sources.incoming webhook bind 127.0.0.1:8456 overlaps server bind 127.0.0.1:8456",
    );
  });

  it.each([
    ["localhost", "127.0.0.1"],
    ["localhost", "::1"],
    ["daemon.internal", "192.0.2.1"],
  ])("rejects daemon hostname %s overlap with webhook host %s", async (serverHost, webhookHost) => {
    const configPath = await writeConfig(`
server:
  host: ${serverHost}
  port: 8456
projects:
  backend:
    path: $REPO_PATH
    sources:
      incoming:
        type: webhook
        host: "${webhookHost}"
        port: 8456
        path: /events
        secret: test-webhook-key
`);

    expect(() => loadConfig(configPath)).toThrow(
      `projects.backend.sources.incoming webhook bind ${
        webhookHost.includes(":") ? `[${webhookHost}]` : webhookHost
      }:8456 overlaps server bind ${serverHost}:8456`,
    );
  });

  it("rejects webhook wildcard overlap with the daemon bind", async () => {
    const configPath = await writeConfig(`
server:
  host: 0.0.0.0
  port: 8456
projects:
  backend:
    path: $REPO_PATH
    sources:
      incoming:
        type: webhook
        host: "127.0.0.1"
        port: 8456
        path: /events
        secret: test-webhook-key
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.sources.incoming webhook bind 127.0.0.1:8456 overlaps server bind 0.0.0.0:8456",
    );
  });

  it("rejects dual-stack webhook overlap with an IPv4 daemon bind", async () => {
    const configPath = await writeConfig(`
server:
  host: 127.0.0.1
  port: 8456
projects:
  backend:
    path: $REPO_PATH
    sources:
      incoming:
        type: webhook
        host: "::"
        port: 8456
        path: /events
        secret: test-webhook-key
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.sources.incoming webhook bind [::]:8456 overlaps server bind 127.0.0.1:8456",
    );
  });

  it("rejects IPv4-mapped webhook overlap with the daemon bind", async () => {
    const configPath = await writeConfig(`
server:
  port: 8456
projects:
  backend:
    path: $REPO_PATH
    sources:
      incoming:
        type: webhook
        host: "::ffff:127.0.0.1"
        port: 8456
        path: /events
        secret: test-webhook-key
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.sources.incoming webhook bind [::ffff:7f00:1]:8456 overlaps server bind 127.0.0.1:8456",
    );
  });

  it("rejects webhook overlap with the configured UI port", async () => {
    const configPath = await writeConfig(`
ui:
  port: 8456
projects:
  backend:
    path: $REPO_PATH
    sources:
      incoming:
        type: webhook
        port: 8456
        path: /events
        secret: test-webhook-key
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.sources.incoming webhook bind 127.0.0.1:8456 overlaps ui bind 127.0.0.1:8456",
    );
  });

  it("rejects webhook send triggers", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      incoming:
        type: webhook
        port: 8456
        path: /events
        secret: test-webhook-key
    triggers:
      receive:
        source: incoming
        event: webhook:received
        send: {}
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.triggers.receive.send is not supported for webhook sources; use spawn",
    );
  });

  it("applies Spur defaults once at the config boundary", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      pr-watch:
        type: github
    triggers:
      notify:
        source: pr-watch
        event: github:comment
        send: {}
`);

    const config = loadConfig(configPath);

    expect(config.server.host).toBe("127.0.0.1");
    expect(config.server.port).toBe(4310);
    expect(config.defaultAgent).toBe("claude");
    expect(config.dataDir).toContain(".spur");
    expect(config.worktreeDir).toContain(".spur/worktrees");
    expect(config.models.codexHome).toContain(".codex");
    expect(config.voice.provider).toBe("whisper_cpp");
    expect(config.voice.model).toBe("base");
    if (config.voice.provider !== "whisper_cpp" && config.voice.provider !== "faster_whisper")
      throw new Error("unexpected provider");
    expect(config.voice.modelPath).toBeUndefined();
    expect(config.voice.language).toBe("auto");
    expect(config.projects["backend"]?.defaultBranch).toBe("main");
    expect(config.projects["backend"]?.sessionPrefix).toBe("backend");
    expect(config.projects["backend"]?.worktree).toBe(true);
    expect(config.projects["backend"]?.sources["pr-watch"]).toEqual({
      type: "github",
      intervalMs: 60_000,
      runOnStart: false,
      emitExisting: false,
    });
    expect(config.projects["backend"]?.triggers["notify"]).toEqual({
      source: "pr-watch",
      event: "github:comment",
      send: {
        interrupt: false,
      },
    });
  });

  it("uses the instance Codex cache home and ignores a project value", async () => {
    const instancePath = await writeConfig(`
models:
  codexHome: ~/.cache/codex
projects:
  backend:
    path: $REPO_PATH
`);
    const projectPath = await writeNamedConfig(
      "project.yaml",
      `
models:
  - ignored
projects:
  backend:
    path: $REPO_PATH
`,
    );

    const instance = loadConfig(instancePath);
    const project = loadProjectConfig(projectPath, instance);

    expect(instance.models.codexHome).toContain(".cache/codex");
    expect(project.models.codexHome).toBe(instance.models.codexHome);
  });

  it("accepts cursor as an instance and project default agent", async () => {
    const configPath = await writeConfig(`
defaultAgent: cursor
projects:
  backend:
    path: $REPO_PATH
    defaultAgent: cursor
`);

    const config = loadConfig(configPath);

    expect(config.defaultAgent).toBe("cursor");
    expect(config.projects["backend"]?.defaultAgent).toBe("cursor");
  });

  it("accepts opencode as an instance and project default agent", async () => {
    const configPath = await writeConfig(`
defaultAgent: opencode
projects:
  backend:
    path: $REPO_PATH
    defaultAgent: opencode
    defaultModels:
      opencode: openai/gpt-5
`);

    const config = loadConfig(configPath);

    expect(config.defaultAgent).toBe("opencode");
    expect(config.projects["backend"]?.defaultAgent).toBe("opencode");
    expect(config.projects["backend"]?.defaultModels?.opencode).toBe("openai/gpt-5");
  });

  it("resolves projectsRoot relative to the config directory when set", async () => {
    const configPath = await writeConfig(`
projectsRoot: ./custom-root
projects:
  backend:
    path: $REPO_PATH
`);

    const config = loadConfig(configPath);

    expect(config.projectsRoot).toBe(join(configPath, "..", "custom-root"));
  });

  it("derives projectsRoot under dataDir/projects when not set", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
`);

    const config = loadConfig(configPath);

    expect(config.projectsRoot).toBe(join(config.dataDir, "projects"));
  });

  it("parses tag definitions and assigns a stable color when none is given", async () => {
    const configPath = await writeConfig(`
tags:
  bug:
    description: A defect to fix
  Docs:
    description: Documentation only
    color: "#abcdef"
projects:
  backend:
    path: $REPO_PATH
`);

    const config = loadConfig(configPath);
    expect(config.tags).toHaveLength(2);
    const bug = config.tags.find((tag) => tag.name === "bug");
    expect(bug?.description).toBe("A defect to fix");
    expect(bug?.color).toMatch(/^hsl\(/);
    const docs = config.tags.find((tag) => tag.name === "docs");
    expect(docs?.color).toBe("#abcdef");
  });

  it("defaults tags to an empty list when omitted", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
`);
    expect(loadConfig(configPath).tags).toEqual([]);
  });

  it("rejects an invalid tag name", async () => {
    const configPath = await writeConfig(`
tags:
  "bad name":
    description: nope
projects:
  backend:
    path: $REPO_PATH
`);
    expect(() => loadConfig(configPath)).toThrow("tag names must match");
  });

  it("parses explicit project worktree defaults and spawn overrides", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    worktree: false
    triggers:
      review:
        source: weekday
        event: cron:tick
        spawn:
          prompt: "review this task"
          steps:
            - "research"
            - "implement"
          overrides:
            worktree: true
            defaultBranch: release
    sources:
      weekday:
        type: cron
        schedule: "* * * * *"
`);

    const config = loadConfig(configPath);

    expect(config.projects["backend"]?.worktree).toBe(false);
    expect(config.projects["backend"]?.triggers["review"]).toEqual({
      source: "weekday",
      event: "cron:tick",
      spawn: {
        blocks: [
          {
            prompt: "review this task",
            steps: ["research", "implement"],
            overrides: {
              worktree: true,
              defaultBranch: "release",
            },
          },
        ],
      },
    });
  });

  it("normalizes legacy scalar trigger spawn agent", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      morning:
        type: cron
        schedule: "* * * * *"
    triggers:
      kickoff:
        source: morning
        event: cron:tick
        spawn:
          prompt: "ship it"
          agent: codex
`);

    const config = loadConfig(configPath);

    expect(config.projects["backend"]?.triggers["kickoff"]).toEqual({
      source: "morning",
      event: "cron:tick",
      spawn: {
        blocks: [
          {
            prompt: "ship it",
            agent: "codex",
          },
        ],
      },
    });
  });

  it("parses trigger spawn block model when agent is present", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      morning:
        type: cron
        schedule: "* * * * *"
    triggers:
      kickoff:
        source: morning
        event: cron:tick
        spawn:
          prompt: "ship it"
          agent: codex
          model: gpt-5.5
`);

    const config = loadConfig(configPath);

    expect(config.projects["backend"]?.triggers["kickoff"]).toEqual({
      source: "morning",
      event: "cron:tick",
      spawn: {
        blocks: [
          {
            prompt: "ship it",
            agent: "codex",
            model: "gpt-5.5",
          },
        ],
      },
    });
  });

  it("rejects a trigger spawn block model without an agent", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      morning:
        type: cron
        schedule: "* * * * *"
    triggers:
      kickoff:
        source: morning
        event: cron:tick
        spawn:
          prompt: "ship it"
          model: gpt-5.5
`);

    expect(() => loadConfig(configPath)).toThrow(/\.model requires .*\.agent/);
  });

  it("parses a project defaultModels map keyed by agent", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    defaultAgent: claude
    defaultModels:
      claude: opus
      cursor: composer-2.5
`);

    const config = loadConfig(configPath);

    expect(config.projects["backend"]?.defaultAgent).toBe("claude");
    expect(config.projects["backend"]?.defaultModels).toEqual({
      claude: "opus",
      cursor: "composer-2.5",
    });
  });

  it("rejects a defaultModels key that is not a known agent", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    defaultModels:
      claud: opus
`);

    expect(() => loadConfig(configPath)).toThrow(/defaultModels has unknown agent "claud"/);
  });

  it("rejects a non-string defaultModels value", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    defaultModels:
      claude: 5
`);

    expect(() => loadConfig(configPath)).toThrow(
      /defaultModels\.claude must be a non-empty string/,
    );
  });

  it("parses flat trigger spawn blocks and preserves per-block fields", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      morning:
        type: cron
        schedule: "* * * * *"
    triggers:
      kickoff:
        source: morning
        event: cron:tick
        spawn:
          - agent: claude
            prompt: "Review correctness and edge cases"
            steps: ["inspect", "report"]
          - agent: claude
            prompt: "Review architecture and maintainability"
          - agent: codex
            prompt: "Review tests and implementation risks"
            steps: ["run checks", "report"]
`);

    const config = loadConfig(configPath);

    expect(config.projects["backend"]?.triggers["kickoff"]).toEqual({
      source: "morning",
      event: "cron:tick",
      spawn: {
        blocks: [
          {
            agent: "claude",
            prompt: "Review correctness and edge cases",
            steps: ["inspect", "report"],
          },
          {
            agent: "claude",
            prompt: "Review architecture and maintainability",
          },
          {
            agent: "codex",
            prompt: "Review tests and implementation risks",
            steps: ["run checks", "report"],
          },
        ],
      },
    });
  });

  it("parses desk-group trigger spawn blocks", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      morning:
        type: cron
        schedule: "* * * * *"
    triggers:
      kickoff:
        source: morning
        event: cron:tick
        spawnDeskGroup: true
        spawn:
          - agent: claude
            prompt: "Review correctness"
          - agent: codex
            prompt: "Review tests"
`);

    const config = loadConfig(configPath);

    expect(config.projects["backend"]?.triggers["kickoff"]).toEqual({
      source: "morning",
      event: "cron:tick",
      spawnDeskGroup: true,
      spawn: {
        blocks: [
          {
            agent: "claude",
            prompt: "Review correctness",
          },
          {
            agent: "codex",
            prompt: "Review tests",
          },
        ],
      },
    });
  });

  it("rejects non-boolean trigger-level spawnDeskGroup", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      morning:
        type: cron
        schedule: "* * * * *"
    triggers:
      kickoff:
        source: morning
        event: cron:tick
        spawnDeskGroup: "yes"
        spawn:
          - prompt: "ship it"
          - prompt: "review it"
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.triggers.kickoff.spawnDeskGroup must be a boolean",
    );
  });

  it("parses object trigger spawn with blocks and spawn-level flags", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      prs:
        type: github
        query: "is:pr is:open"
    triggers:
      review:
        source: prs
        event: github:work_item.new
        spawn:
          restrictWrites: true
          allowedTriggers: []
          blocks:
            - agent: claude
              model: sonnet
              prompt: "review it"
            - agent: cursor
              model: composer-2.5
              prompt: "test it"
`);

    const config = loadConfig(configPath);
    expect(config.projects["backend"]?.triggers["review"]).toMatchObject({
      spawn: {
        restrictWrites: true,
        allowedTriggers: [],
        blocks: [
          { agent: "claude", model: "sonnet", prompt: "review it" },
          { agent: "cursor", model: "composer-2.5", prompt: "test it" },
        ],
      },
    });
  });

  it("parses a single-block object trigger spawn with autoComplete", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      prs:
        type: github
        query: "is:pr is:open"
    triggers:
      review:
        source: prs
        event: github:work_item.new
        spawn:
          autoComplete: true
          blocks:
            - agent: claude
              model: sonnet
              prompt: "review it"
`);

    const config = loadConfig(configPath);
    expect(config.projects["backend"]?.triggers["review"]).toMatchObject({
      spawn: {
        autoClose: true,
        blocks: [{ agent: "claude", model: "sonnet", prompt: "review it" }],
      },
    });
  });

  it("rejects autoComplete with multiple object trigger spawn blocks", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      prs:
        type: github
        query: "is:pr is:open"
    triggers:
      review:
        source: prs
        event: github:work_item.new
        spawn:
          autoComplete: true
          blocks:
            - agent: claude
              model: sonnet
              prompt: "review it"
            - agent: cursor
              model: composer-2.5
              prompt: "test it"
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.triggers.review.spawn.autoClose is not supported with multiple spawn blocks",
    );
  });

  it("rejects top-level block fields alongside spawn blocks", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      morning:
        type: cron
        schedule: "* * * * *"
    triggers:
      kickoff:
        source: morning
        event: cron:tick
        spawn:
          prompt: "review it"
          blocks:
            - prompt: "test it"
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.triggers.kickoff.spawn: put per-block fields inside blocks[]",
    );
  });

  it("rejects an empty object trigger spawn blocks array", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      morning:
        type: cron
        schedule: "* * * * *"
    triggers:
      kickoff:
        source: morning
        event: cron:tick
        spawn:
          blocks: []
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.triggers.kickoff.spawn.blocks must be a non-empty array of spawn blocks",
    );
  });

  it("rejects nested trigger spawn deskGroup", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      morning:
        type: cron
        schedule: "* * * * *"
    triggers:
      kickoff:
        source: morning
        event: cron:tick
        spawn:
          deskGroup: true
          prompt: "ship it"
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.triggers.kickoff.spawn.deskGroup is not supported; use trigger-level spawnDeskGroup",
    );
  });

  it("rejects deskGroup with fewer than two spawn blocks", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      morning:
        type: cron
        schedule: "* * * * *"
    triggers:
      kickoff:
        source: morning
        event: cron:tick
        spawnDeskGroup: true
        spawn:
          - prompt: "ship it"
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.triggers.kickoff.spawnDeskGroup requires at least two spawn blocks",
    );
  });

  it.each(["autoClose", "autoComplete"])("rejects deskGroup with enabled %s", async (key) => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      pr-watch:
        type: github
        query: "is:pr is:open"
    triggers:
      pickup:
        source: pr-watch
        event: github:work_item.new
        spawnDeskGroup: true
        spawn:
          ${key}: true
          prompt: "ship it"
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.triggers.pickup.spawnDeskGroup is not supported with autoClose: true",
    );
  });

  it("rejects deskGroup blocks with incompatible workspace overrides", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      morning:
        type: cron
        schedule: "* * * * *"
    triggers:
      kickoff:
        source: morning
        event: cron:tick
        spawnDeskGroup: true
        spawn:
          - prompt: "ship it"
            overrides:
              worktree: false
          - prompt: "review it"
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.triggers.kickoff.spawnDeskGroup requires matching workspace overrides across spawn blocks",
    );
  });

  it("rejects plural agents on trigger spawn objects", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      morning:
        type: cron
        schedule: "* * * * *"
    triggers:
      kickoff:
        source: morning
        event: cron:tick
        spawn:
          prompt: "ship it"
          agents: [claude, codex]
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.triggers.kickoff.spawn.agents is not supported; use flat spawn blocks",
    );
  });

  it("rejects empty flat trigger spawn blocks", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      morning:
        type: cron
        schedule: "* * * * *"
    triggers:
      kickoff:
        source: morning
        event: cron:tick
        spawn: []
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.triggers.kickoff.spawn must be a non-empty array of spawn blocks",
    );
  });

  it("rejects agents inside flat trigger spawn blocks", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      morning:
        type: cron
        schedule: "* * * * *"
    triggers:
      kickoff:
        source: morning
        event: cron:tick
        spawn:
          - prompt: "ship it"
            agents: [claude, codex]
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.triggers.kickoff.spawn[0].agents is not supported; use flat spawn blocks",
    );
  });

  it("parses multiple flat trigger spawn blocks on work-item events", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      pr-watch:
        type: github
        query: "is:pr is:open"
    triggers:
      pick-up:
        source: pr-watch
        event: github:work_item.new
        spawn:
          - prompt: "Take this work item."
            agent: claude
          - prompt: "Review this work item."
            agent: codex
`);

    const config = loadConfig(configPath);

    expect(config.projects["backend"]?.triggers["pick-up"]).toEqual({
      source: "pr-watch",
      event: "github:work_item.new",
      spawn: {
        blocks: [
          {
            prompt: "Take this work item.",
            agent: "claude",
          },
          {
            prompt: "Review this work item.",
            agent: "codex",
          },
        ],
      },
    });
  });

  it("rejects trigger spawn branches with multiple flat blocks", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      morning:
        type: cron
        schedule: "* * * * *"
    triggers:
      kickoff:
        source: morning
        event: cron:tick
        spawn:
          - prompt: "ship it"
            agent: claude
            branch: feature/task
          - prompt: "review it"
            agent: codex
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.triggers.kickoff.spawn.branch is not supported with multiple spawn blocks",
    );
  });

  it("parses optional send prompt on triggers", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      pr-watch:
        type: github
    triggers:
      notify:
        source: pr-watch
        event: github:changes_requested
        send:
          interrupt: true
          prompt: "Run $manager and $github. Address requested changes."
`);

    const config = loadConfig(configPath);

    expect(config.projects["backend"]?.triggers["notify"]).toEqual({
      source: "pr-watch",
      event: "github:changes_requested",
      send: {
        interrupt: true,
        prompt: "Run $manager and $github. Address requested changes.",
      },
    });
  });

  it("rejects spawnDeskGroup on send triggers", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      pr-watch:
        type: github
    triggers:
      notify:
        source: pr-watch
        event: github:comment
        spawnDeskGroup: true
        send: {}
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.triggers.notify.spawnDeskGroup is only supported on spawn triggers",
    );
  });

  it("accepts github merge conflict events during config validation", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      pr-watch:
        type: github
    triggers:
      notify:
        source: pr-watch
        event: github:merge_conflict
        send: {}
`);

    const config = loadConfig(configPath);

    expect(config.projects["backend"]?.triggers["notify"]).toEqual({
      source: "pr-watch",
      event: "github:merge_conflict",
      send: {
        interrupt: false,
      },
    });
  });

  it("accepts github:out_of_date during config validation", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      pr-watch:
        type: github
    triggers:
      notify:
        source: pr-watch
        event: github:out_of_date
        send: {}
`);

    expect(loadConfig(configPath).projects["backend"]?.triggers["notify"]).toMatchObject({
      event: "github:out_of_date",
    });
  });

  it("accepts labels on github:label_added send trigger", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      pr-watch:
        type: github
    triggers:
      added:
        source: pr-watch
        event: github:label_added
        labels: [review:requested]
        send: {}
      removed:
        source: pr-watch
        event: github:label_removed
        labels: [review:done, other]
        send: {}
      any:
        source: pr-watch
        event: github:label_added
        send: {}
`);

    const triggers = loadConfig(configPath).projects["backend"]?.triggers;
    expect(triggers?.["added"]).toMatchObject({
      event: "github:label_added",
      labels: ["review:requested"],
    });
    expect(triggers?.["removed"]).toMatchObject({ labels: ["review:done", "other"] });
    expect(triggers?.["any"]).not.toHaveProperty("labels");
  });

  it("rejects labels on other events", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      pr-watch:
        type: github
    triggers:
      notify:
        source: pr-watch
        event: github:comment
        labels: [review:requested]
        send: {}
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.triggers.notify.labels is only supported on github:label_added or github:label_removed",
    );
  });

  it("rejects labels on spawn triggers", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      pr-watch:
        type: github
    triggers:
      spawner:
        source: pr-watch
        event: github:label_added
        labels: [review:requested]
        spawn:
          prompt: go
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.triggers.spawner.labels is only supported on send triggers",
    );
  });

  it("rejects empty label", async () => {
    for (const labels of ['[""]', "[]"]) {
      const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      pr-watch:
        type: github
    triggers:
      added:
        source: pr-watch
        event: github:label_added
        labels: ${labels}
        send: {}
`);

      expect(() => loadConfig(configPath), labels).toThrow(
        /projects\.backend\.triggers\.added\.labels/,
      );
    }
  });

  it("accepts github PR lifecycle events during config validation", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      pr-watch:
        type: github
    triggers:
      ready:
        source: pr-watch
        event: github:ready_for_review
        send: {}
      approved:
        source: pr-watch
        event: github:approved
        send: {}
      merged:
        source: pr-watch
        event: github:merged
        send: {}
      closed:
        source: pr-watch
        event: github:closed
        send: {}
`);

    const config = loadConfig(configPath);

    const triggers = config.projects["backend"]?.triggers;
    expect(triggers?.["ready"]).toEqual({
      source: "pr-watch",
      event: "github:ready_for_review",
      send: { interrupt: false },
    });
    expect(triggers?.["approved"]).toEqual({
      source: "pr-watch",
      event: "github:approved",
      send: { interrupt: false },
    });
    expect(triggers?.["merged"]).toEqual({
      source: "pr-watch",
      event: "github:merged",
      send: { interrupt: false },
    });
    expect(triggers?.["closed"]).toEqual({
      source: "pr-watch",
      event: "github:closed",
      send: { interrupt: false },
    });
  });

  it("rejects github PR lifecycle events for a gitlab source", async () => {
    for (const event of [
      "gitlab:ready_for_review",
      "gitlab:approved",
      "gitlab:merged",
      "gitlab:closed",
      "gitlab:out_of_date",
    ]) {
      const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      mr-watch:
        type: gitlab
    triggers:
      notify:
        source: mr-watch
        event: ${event}
        send: {}
`);

      expect(() => loadConfig(configPath)).toThrow(
        `projects.backend.triggers.notify.event uses unsupported event "${event}"`,
      );
    }
  });

  it("accepts gitlab source defaults and gitlab trigger events", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      mr-watch:
        type: gitlab
    triggers:
      notify:
        source: mr-watch
        event: gitlab:comment
        send: {}
`);

    const config = loadConfig(configPath);

    expect(config.projects["backend"]?.sources["mr-watch"]).toEqual({
      type: "gitlab",
      intervalMs: 60_000,
      runOnStart: false,
      emitExisting: false,
    });
    expect(config.projects["backend"]?.triggers["notify"]).toEqual({
      source: "mr-watch",
      event: "gitlab:comment",
      send: {
        interrupt: false,
      },
    });
  });

  it("parses service sources with rule defaults and matching trigger events", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      web-watch:
        type: service
        service: web
        rules:
          crash:
            match: "SERVICE_ERROR"
    triggers:
      notify:
        source: web-watch
        event: service:crash
        send: {}
`);

    const config = loadConfig(configPath);

    expect(config.projects["backend"]?.sources["web-watch"]).toEqual({
      type: "service",
      runOnStart: false,
      service: "web",
      intervalMs: 2_000,
      tailLines: 200,
      rules: {
        crash: {
          match: "SERVICE_ERROR",
          cooldownMs: 60_000,
        },
      },
    });
    expect(config.projects["backend"]?.triggers["notify"]).toEqual({
      source: "web-watch",
      event: "service:crash",
      send: {
        interrupt: false,
      },
    });
  });

  it("parses telegram sources with env token and matching trigger events", async () => {
    vi.stubEnv("TELEGRAM_BOT_TOKEN", undefined);
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      telegram:
        type: telegram
        token: \${TELEGRAM_BOT_TOKEN}
        allowedUsers: [123]
    triggers:
      notify:
        source: telegram
        event: telegram:message
        send: {}
`);
    await writeProjectEnv(configPath, "TELEGRAM_BOT_TOKEN=token-123\n");

    const config = loadConfig(configPath);

    expect(config.projects["backend"]?.sources["telegram"]).toEqual({
      type: "telegram",
      runOnStart: false,
      token: "token-123",
      allowedUsers: [123],
      autoSpawn: {
        enabled: true,
        project: "spur-shepherd",
        agent: "opencode",
        selfDestruct: { enabled: true },
      },
    });
    expect(config.projects["backend"]?.triggers["notify"]).toEqual({
      source: "telegram",
      event: "telegram:message",
      send: {
        interrupt: false,
      },
    });
  });

  it("resolves telegram allowedUsers and allowedChats from the environment", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      telegram:
        type: telegram
        token: token-123
        allowedUsers: "\${TG_USERS}"
        allowedChats: "\${TG_CHATS}"
        chatId: "\${TG_CHAT}"
`);
    await writeProjectEnv(configPath, "TG_USERS=123, 456\nTG_CHATS=-1001,123\nTG_CHAT=-1001\n");

    expect(loadConfig(configPath).projects["backend"]?.sources["telegram"]).toMatchObject({
      allowedUsers: [123, 456],
      allowedChats: [-1001, 123],
      chatId: -1001,
    });

    const empty = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      telegram:
        type: telegram
        token: token-123
        allowedUsers: "\${TG_USERS}"
`);
    await writeProjectEnv(empty, 'TG_USERS=","\n');
    expect(() => loadConfig(empty)).toThrow(
      "projects.backend.sources.telegram.allowedUsers must include at least one integer",
    );

    const bogus = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      telegram:
        type: telegram
        token: token-123
        allowedUsers: "\${TG_USERS}"
`);
    await writeProjectEnv(bogus, "TG_USERS=123,abc\n");
    expect(() => loadConfig(bogus)).toThrow(
      "projects.backend.sources.telegram.allowedUsers must be an integer",
    );

    const missing = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      telegram:
        type: telegram
        token: token-123
        allowedUsers: "\${TG_USERS_ABSENT}"
`);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(loadConfig(missing).projects["backend"]?.sources["telegram"]).toBeUndefined();
  });

  it("parses a telegram outbound chatId and requires it to be allowed", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      telegram:
        type: telegram
        token: token-123
        allowedUsers: [123]
        chatId: -1001
`);

    expect(loadConfig(configPath).projects["backend"]?.sources["telegram"]).toMatchObject({
      chatId: -1001,
    });

    const mismatched = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      telegram:
        type: telegram
        token: token-123
        allowedUsers: [123]
        allowedChats: [-1002]
        chatId: -1001
`);
    expect(() => loadConfig(mismatched)).toThrow(
      "projects.backend.sources.telegram.chatId must be listed in " +
        "projects.backend.sources.telegram.allowedChats",
    );

    const fromEnv = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      telegram:
        type: telegram
        token: token-123
        allowedUsers: [123]
        chatId: "\${TELEGRAM_CHAT_ID}"
`);
    await writeProjectEnv(fromEnv, "TELEGRAM_CHAT_ID=-1002\n");
    expect(loadConfig(fromEnv).projects["backend"]?.sources["telegram"]).toMatchObject({
      chatId: -1002,
    });

    const missingEnv = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      telegram:
        type: telegram
        token: token-123
        allowedUsers: [123]
        chatId: "\${TELEGRAM_CHAT_ID_ABSENT}"
`);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(loadConfig(missingEnv).projects["backend"]?.sources["telegram"]).toBeUndefined();

    const emptyEnv = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      telegram:
        type: telegram
        token: token-123
        allowedUsers: [123]
        chatId: "\${TELEGRAM_CHAT_ID}"
`);
    await writeProjectEnv(emptyEnv, 'TELEGRAM_CHAT_ID=""\n');
    // An empty value never resolves to chat 0.
    expect(loadConfig(emptyEnv).projects["backend"]?.sources["telegram"]).toBeUndefined();

    const hex = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      telegram:
        type: telegram
        token: token-123
        allowedUsers: [123]
        chatId: "0x10"
`);
    expect(() => loadConfig(hex)).toThrow(
      "projects.backend.sources.telegram.chatId must be an integer",
    );

    const fractional = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      telegram:
        type: telegram
        token: token-123
        allowedUsers: [123]
        chatId: 1.5
`);
    expect(() => loadConfig(fractional)).toThrow(
      "projects.backend.sources.telegram.chatId must be an integer",
    );
  });

  it("materializes telegram autoSpawn defaults with no model", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      telegram:
        type: telegram
        token: token-123
        allowedUsers: [123]
`);

    const config = loadConfig(configPath);

    expect(config.projects["backend"]?.sources["telegram"]).toMatchObject({
      autoSpawn: {
        enabled: true,
        project: "spur-shepherd",
        agent: "opencode",
        selfDestruct: { enabled: true },
      },
    });
    expect(
      (config.projects["backend"]?.sources["telegram"] as { autoSpawn?: { model?: string } })
        .autoSpawn?.model,
    ).toBeUndefined();
  });

  it("passes through a configured telegram autoSpawn model", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      telegram:
        type: telegram
        token: token-123
        allowedUsers: [123]
        autoSpawn:
          agent: opencode
          model: google/gemini-3.8-flash
`);

    const config = loadConfig(configPath);

    expect(config.projects["backend"]?.sources["telegram"]).toMatchObject({
      autoSpawn: {
        enabled: true,
        agent: "opencode",
        model: "google/gemini-3.8-flash",
      },
    });
  });

  it("rejects telegram autoSpawn model without agent", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      telegram:
        type: telegram
        token: token-123
        allowedUsers: [123]
        autoSpawn:
          model: gpt-5
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.sources.telegram.autoSpawn.model requires " +
        "projects.backend.sources.telegram.autoSpawn.agent",
    );
  });

  it("rejects an invalid telegram autoSpawn selfDestruct", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      telegram:
        type: telegram
        token: token-123
        allowedUsers: [123]
        autoSpawn:
          selfDestruct: 5
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.sources.telegram.autoSpawn.selfDestruct must be an object",
    );
  });

  it("rejects telegram sources without an allowlist", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      telegram:
        type: telegram
        token: token-123
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.sources.telegram must define allowedUsers",
    );
  });

  it("rejects telegram sources without an allowed user gate", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      telegram:
        type: telegram
        token: token-123
        allowedChats: [-100123]
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.sources.telegram must define allowedUsers",
    );
  });

  it("rejects empty telegram allowlists", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      telegram:
        type: telegram
        token: token-123
        allowedUsers: []
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.sources.telegram.allowedUsers must include at least one integer",
    );
  });

  it("rejects duplicate telegram bot tokens across sources", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      telegram:
        type: telegram
        token: token-123
        allowedUsers: [123]
  frontend:
    path: $REPO_PATH
    sources:
      telegram:
        type: telegram
        token: token-123
        allowedUsers: [123]
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.frontend.sources.telegram.token duplicates projects.backend.sources.telegram.token; each telegram source must use a dedicated bot token",
    );
  });

  it("rejects non-string send prompts", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      pr-watch:
        type: github
    triggers:
      notify:
        source: pr-watch
        event: github:comment
        send:
          prompt: true
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.triggers.notify.send.prompt must be a non-empty string",
    );
  });

  it("parses project default spawn steps", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    spawn:
      steps:
        - "research"
        - "test"
`);

    const config = loadConfig(configPath);

    expect(config.projects["backend"]?.spawn).toEqual({
      steps: ["research", "test"],
    });
  });

  it("parses a project modes registry", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    modes:
      manager:
        skill: manager
        default: true
      council:
        skill: council
`);

    const config = loadConfig(configPath);

    expect(config.projects["backend"]?.modes).toEqual({
      manager: { skill: "manager", default: true },
      council: { skill: "council" },
    });
  });

  it("parses a mode literally named __proto__ as a genuine own key, not a prototype mutation", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    modes:
      __proto__:
        skill: manager
`);

    const config = loadConfig(configPath);
    const modes = config.projects["backend"]?.modes;

    expect(Object.hasOwn(modes ?? {}, "__proto__")).toBe(true);
    expect(Object.entries(modes ?? {})).toEqual([["__proto__", { skill: "manager" }]]);
  });

  it("rejects a modes registry with more than one default", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    modes:
      manager:
        skill: manager
        default: true
      council:
        skill: council
        default: true
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.modes: at most one mode may set default: true",
    );
  });

  it("rejects a mode with an empty skill", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    modes:
      manager:
        skill: ""
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.modes.manager.skill must be a non-empty string",
    );
  });

  it("rejects an invalid mode name", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    modes:
      "bad name":
        skill: manager
`);

    expect(() => loadConfig(configPath)).toThrow(
      /projects\.backend\.modes\.bad name is invalid: mode names must match/,
    );
  });

  it("parses a trigger spawn block mode field", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      weekday:
        type: cron
        schedule: "* * * * *"
    triggers:
      review:
        source: weekday
        event: cron:tick
        spawn:
          prompt: "review"
          mode: council
`);

    const config = loadConfig(configPath);
    const trigger = config.projects["backend"]?.triggers["review"];
    if (!trigger || !("spawn" in trigger)) {
      throw new Error("expected review to be a spawn trigger");
    }

    expect(trigger.spawn.blocks[0]?.mode).toBe("council");
  });

  it("rejects a spawn-level mode field alongside blocks[]", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      weekday:
        type: cron
        schedule: "* * * * *"
    triggers:
      review:
        source: weekday
        event: cron:tick
        spawn:
          mode: council
          blocks:
            - prompt: "review"
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.triggers.review.spawn: put per-block fields inside blocks[]",
    );
  });

  it("parses project codex args", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    codexArgs:
      - -c
      - 'service_tier="fast"'
`);

    const config = loadConfig(configPath);

    expect(config.projects["backend"]?.codexArgs).toEqual(["-c", 'service_tier="fast"']);
  });

  it("allows legacy reasoning effort in raw Codex args", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    codexArgs:
      - -c
      - 'model_reasoning_effort="high"'
`);

    expect(loadConfig(configPath).projects["backend"]?.codexArgs).toEqual([
      "-c",
      'model_reasoning_effort="high"',
    ]);
  });

  it("parses provider reasoning effort", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    reasoningEffort:
      claude: low
      codex: high
      cursor: xhigh
      opencode: minimal
`);

    expect(loadConfig(configPath).projects["backend"]?.reasoningEffort).toEqual({
      claude: "low",
      codex: "high",
      cursor: "xhigh",
      opencode: "minimal",
    });
  });

  it.each(["none", "minimal", "ultra", "invalid", "42"])(
    "rejects Claude effort %s",
    async (effort) => {
      const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    reasoningEffort:
      claude: ${effort}
`);
      expect(() => loadConfig(configPath)).toThrow("reasoningEffort.claude");
    },
  );

  it.each(["xhigh", "max"])("accepts Claude effort %s", async (effort) => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    reasoningEffort:
      claude: ${effort}
`);
    expect(loadConfig(configPath).projects["backend"]?.reasoningEffort).toEqual({ claude: effort });
  });

  it("parses trigger effort without an explicit agent", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      timer:
        type: cron
        schedule: '0 9 * * *'
    triggers:
      kickoff:
        source: timer
        event: cron:tick
        spawn:
          prompt: ship it
          reasoningEffort: ultra
`);
    expect(loadConfig(configPath).projects["backend"]?.triggers?.["kickoff"]).toMatchObject({
      spawn: { blocks: [{ prompt: "ship it", reasoningEffort: "ultra" }] },
    });
  });

  it.each([
    ["codex", "invalid"],
    ["claude", "ultra"],
    ["claude", "none"],
  ])("rejects trigger effort %s/%s", async (agent, effort) => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      timer:
        type: cron
        schedule: '0 9 * * *'
    triggers:
      kickoff:
        source: timer
        event: cron:tick
        spawn:
          prompt: ship it
          agent: ${agent}
          reasoningEffort: ${effort}
`);
    expect(() => loadConfig(configPath)).toThrow("spawn.reasoningEffort");
  });

  it("rejects non-string project codex args", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    codexArgs:
      - -c
      - true
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.codexArgs[1] must be a non-empty string",
    );
  });

  it("parses a custom voice model path from the instance config", async () => {
    const configPath = await writeConfig(`
voice:
  modelPath: ~/models/ggml-small.bin

projects:
  backend:
    path: $REPO_PATH
`);

    const config = loadConfig(configPath);

    if (config.voice.provider !== "whisper_cpp" && config.voice.provider !== "faster_whisper")
      throw new Error("unexpected provider");
    expect(config.voice.modelPath).toContain("/models/ggml-small.bin");
  });

  it("parses voice provider and model with minimal config", async () => {
    const configPath = await writeConfig(`
voice:
  provider: faster_whisper
  language: auto
  model: small

projects:
  backend:
    path: $REPO_PATH
`);

    const config = loadConfig(configPath);

    expect(config.voice).toEqual({
      provider: "faster_whisper",
      language: "auto",
      model: "small",
    });
  });

  it("parses azure_openai voice provider with deployment name only", async () => {
    const configPath = await writeConfig(`
voice:
  provider: azure_openai
  model: whisper

projects:
  backend:
    path: $REPO_PATH
`);

    const config = loadConfig(configPath);

    expect(config.voice).toEqual({
      provider: "azure_openai",
      language: "auto",
      model: "whisper",
    });
  });

  it("keeps legacy voice configs backwards compatible", async () => {
    const configPath = await writeConfig(`
voice:
  modelPath: ~/models/ggml-base.bin
  language: ru

projects:
  backend:
    path: $REPO_PATH
`);

    const config = loadConfig(configPath);

    expect(config.voice.provider).toBe("whisper_cpp");
    expect(config.voice.model).toBe("base");
    if (config.voice.provider !== "whisper_cpp" && config.voice.provider !== "faster_whisper")
      throw new Error("unexpected provider");
    expect(config.voice.modelPath).toContain("/models/ggml-base.bin");
    expect(config.voice.language).toBe("ru");
  });

  it("parses openai_compatible voice provider with baseUrl and apiKey", async () => {
    const configPath = await writeConfig(`
voice:
  provider: openai_compatible
  model: whisper-large-v3-turbo
  baseUrl: https://api.groq.com/openai/v1/
  apiKey: GROQ_API_KEY

projects:
  backend:
    path: $REPO_PATH
`);

    const config = loadConfig(configPath);

    expect(config.voice).toEqual({
      provider: "openai_compatible",
      language: "auto",
      model: "whisper-large-v3-turbo",
      baseUrl: "https://api.groq.com/openai/v1",
      apiKey: "GROQ_API_KEY",
    });
  });

  it("rejects openai_compatible without baseUrl", async () => {
    const configPath = await writeConfig(`
voice:
  provider: openai_compatible
  apiKey: GROQ_API_KEY

projects:
  backend:
    path: $REPO_PATH
`);

    expect(() => loadConfig(configPath)).toThrow(
      'voice.provider="openai_compatible" requires voice.baseUrl and voice.apiKey',
    );
  });

  it("rejects openai_compatible without apiKey", async () => {
    const configPath = await writeConfig(`
voice:
  provider: openai_compatible
  baseUrl: https://api.groq.com/openai/v1

projects:
  backend:
    path: $REPO_PATH
`);

    expect(() => loadConfig(configPath)).toThrow(
      'voice.provider="openai_compatible" requires voice.baseUrl and voice.apiKey',
    );
  });

  it("rejects openai_compatible with shell-unsafe apiKey", async () => {
    const configPath = await writeConfig(`
voice:
  provider: openai_compatible
  baseUrl: https://api.groq.com/openai/v1
  apiKey: "foo; cat /etc/shadow"

projects:
  backend:
    path: $REPO_PATH
`);

    expect(() => loadConfig(configPath)).toThrow(/voice\.apiKey must match/);
  });

  it("parses azure_openai voice provider with optional endpoint and apiKey overrides", async () => {
    const configPath = await writeConfig(`
voice:
  provider: azure_openai
  model: my-deployment
  endpoint: https://config-azure.example.com/
  apiKey: CUSTOM_AZURE_KEY
  apiVersion: "2024-10-21"

projects:
  backend:
    path: $REPO_PATH
`);

    const config = loadConfig(configPath);

    expect(config.voice).toEqual({
      provider: "azure_openai",
      language: "auto",
      model: "my-deployment",
      endpoint: "https://config-azure.example.com",
      apiKey: "CUSTOM_AZURE_KEY",
      apiVersion: "2024-10-21",
    });
  });

  it("parses azure_openai voice provider with no optional fields (backward-compat)", async () => {
    const configPath = await writeConfig(`
voice:
  provider: azure_openai
  model: my-deployment

projects:
  backend:
    path: $REPO_PATH
`);

    const config = loadConfig(configPath);

    expect(config.voice).toEqual({
      provider: "azure_openai",
      language: "auto",
      model: "my-deployment",
    });
  });

  it("rejects azure_openai with shell-unsafe apiKey", async () => {
    const configPath = await writeConfig(`
voice:
  provider: azure_openai
  model: my-deployment
  apiKey: "foo; cat /etc/shadow"

projects:
  backend:
    path: $REPO_PATH
`);

    expect(() => loadConfig(configPath)).toThrow(/voice\.apiKey must match/);
  });

  it("parses openai_realtime voice provider with language and model", async () => {
    const configPath = await writeConfig(`
voice:
  provider: openai_realtime
  language: en
  model: gpt-realtime-whisper

projects:
  backend:
    path: $REPO_PATH
`);

    const config = loadConfig(configPath);

    expect(config.voice).toEqual({
      provider: "openai_realtime",
      language: "en",
      model: "gpt-realtime-whisper",
    });
  });

  it("rejects unsupported voice providers", async () => {
    const configPath = await writeConfig(`
voice:
  provider: whisperx

projects:
  backend:
    path: $REPO_PATH
`);

    expect(() => loadConfig(configPath)).toThrow(
      'voice.provider must be "whisper_cpp", "faster_whisper", "azure_openai", "openai_compatible", or "openai_realtime"',
    );
  });

  it("parses an optional project spawn preflight prompt", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    preflight:
      prompt: "Suggest a branch from the task and repo rules."
`);

    const config = loadConfig(configPath);

    expect(config.projects["backend"]?.preflight).toEqual({
      prompt: "Suggest a branch from the task and repo rules.",
    });
  });

  it("defaults project spawn preflight prompt when omitted", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    preflight: {}
`);

    const config = loadConfig(configPath);

    expect(config.projects["backend"]?.preflight).toEqual({
      prompt: DEFAULT_PROJECT_PREFLIGHT_PROMPT,
    });
  });

  it("parses project branch naming regex", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    branchNaming:
      regex: "^feature/[a-z]+(-[a-z]+){0,3}$"
`);

    const config = loadConfig(configPath);

    expect(config.projects["backend"]?.branchNaming).toEqual({
      regex: "^feature/[a-z]+(-[a-z]+){0,3}$",
    });
  });

  it("rejects invalid project branch naming regex", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    branchNaming:
      regex: "["
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.branchNaming.regex must be a valid JavaScript regular expression",
    );
  });

  it("rejects trigger branches that do not match project branch naming", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    branchNaming:
      regex: "^feature/[a-z]+(-[a-z]+){0,3}$"
    sources:
      work:
        type: cron
        schedule: "* * * * *"
    triggers:
      bad:
        source: work
        event: cron:tick
        spawn:
          prompt: "Run it"
          branch: bad-name
`);

    expect(() => loadConfig(configPath)).toThrow(
      'projects.backend.triggers.bad.spawn.branch "bad-name" must match ^feature/[a-z]+(-[a-z]+){0,3}$',
    );
  });

  it("parses github source query and accepts github:work_item.new triggers", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      pr-watch:
        type: github
        query: "is:pr is:open label:spur"
    triggers:
      pick-up:
        source: pr-watch
        event: github:work_item.new
        spawn:
          prompt: "Take this work item."
          autoComplete: true
`);

    const config = loadConfig(configPath);
    expect(config.projects["backend"]?.sources["pr-watch"]).toEqual({
      type: "github",
      intervalMs: 60_000,
      runOnStart: false,
      emitExisting: false,
      query: "is:pr is:open label:spur",
    });
    expect(config.projects["backend"]?.triggers["pick-up"]).toEqual({
      source: "pr-watch",
      event: "github:work_item.new",
      spawn: {
        blocks: [
          {
            prompt: "Take this work item.",
          },
        ],
        autoClose: true,
      },
    });
  });

  it("accepts a GitHub session marker and rejects unusable templates", async () => {
    const source = (value: string) => `
projects:
  backend:
    path: $REPO_PATH
    sources:
      pr-watch:
        type: github
        selfMarker: ${value}
`;
    const configured = loadConfig(
      await writeConfig(source('"[AI-generated, session: {session}]"')),
    );
    expect(configured.projects.backend?.sources["pr-watch"]).toMatchObject({
      type: "github",
      selfMarker: "[AI-generated, session: {session}]",
    });
    for (const value of ['"static"', '""', "42"]) {
      const path = await writeConfig(source(value));
      expect(() => loadConfig(path)).toThrow();
    }
  });

  it("loads github source ignoreChecks", async () => {
    const configured = loadConfig(
      await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      pr-watch:
        type: github
        ignoreChecks: [approvals, "Spur Approval Gate"]
`),
    );
    expect(configured.projects.backend?.sources["pr-watch"]).toMatchObject({
      type: "github",
      ignoreChecks: ["approvals", "Spur Approval Gate"],
    });
  });

  it("rejects invalid ignoreChecks", async () => {
    for (const value of ["approvals", '[""]']) {
      const path = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      pr-watch:
        type: github
        ignoreChecks: ${value}
`);
      expect(() => loadConfig(path)).toThrow(/\.ignoreChecks/);
    }
  });

  describe("signPosts", () => {
    const marker = "[AI-generated, session: {session}]";
    const otherMarker = "[bot {session}]";
    const yaml = (value: string) => JSON.stringify(value);
    const project = (...sources: string[]) => `
projects:
  backend:
    path: $REPO_PATH
    sources:
${sources.join("")}`;
    const githubSource = (id: string, ...fields: string[]) =>
      `      ${id}:\n        type: github\n${fields.map((field) => `        ${field}\n`).join("")}`;
    const shapes: [name: string, template: string, message: string][] = [
      ["line break", "a\n{session}", "one line"],
      ["leading >", "> {session}", 'must not start with ">"'],
      ["leading spaces then >", "  > {session}", 'must not start with ">"'],
      ["backtick", "`{session}`", "backtick"],
    ];

    it("loads with a one-line selfMarker", async () => {
      const config = loadConfig(
        await writeConfig(
          project(githubSource("pr-watch", `selfMarker: ${yaml(marker)}`, "signPosts: true")),
        ),
      );
      expect(config.projects.backend?.sources["pr-watch"]).toMatchObject({
        type: "github",
        selfMarker: marker,
        signPosts: true,
      });
    });

    it("rejects a missing selfMarker", async () => {
      const path = await writeConfig(project(githubSource("pr-watch", "signPosts: true")));
      expect(() => loadConfig(path)).toThrow(/signPosts requires/);
    });

    it("rejects a non-boolean value", async () => {
      const path = await writeConfig(
        project(githubSource("pr-watch", `selfMarker: ${yaml(marker)}`, 'signPosts: "yes"')),
      );
      expect(() => loadConfig(path)).toThrow(/signPosts must be a boolean/);
    });

    it("false stores nothing", async () => {
      const config = loadConfig(
        await writeConfig(project(githubSource("pr-watch", "signPosts: false"))),
      );
      const parsed = config.projects.backend?.sources["pr-watch"];
      expect(parsed).toMatchObject({ type: "github" });
      expect("signPosts" in (parsed ?? {})).toBe(false);
    });

    it.each(shapes)("rejects selfMarker shape: %s", async (_name, template, message) => {
      const path = await writeConfig(
        project(githubSource("pr-watch", `selfMarker: ${yaml(template)}`, "signPosts: true")),
      );
      expect(() => loadConfig(path)).toThrow(message);
    });

    it("leaves unsigned selfMarker shapes valid", async () => {
      for (const [, template] of shapes) {
        const config = loadConfig(
          await writeConfig(project(githubSource("pr-watch", `selfMarker: ${yaml(template)}`))),
        );
        expect(config.projects.backend?.sources["pr-watch"]).toMatchObject({
          selfMarker: template.trim(),
        });
      }
    });

    it("rejects a different selfMarker", async () => {
      const cases = [
        project(
          githubSource("first", `selfMarker: ${yaml(marker)}`, "signPosts: true"),
          githubSource("second", `selfMarker: ${yaml(otherMarker)}`, "signPosts: true"),
        ),
        project(
          githubSource("first", `selfMarker: ${yaml(marker)}`, "signPosts: true"),
          githubSource("second", `selfMarker: ${yaml(otherMarker)}`),
        ),
      ];
      for (const content of cases) {
        const path = await writeConfig(content);
        expect(() => loadConfig(path)).toThrow(
          /sources\.second\.selfMarker must match projects\.backend\.sources\.first\.selfMarker because first sets signPosts/,
        );
      }
    });

    it("accepts a shared or absent selfMarker", async () => {
      const shared = loadConfig(
        await writeConfig(
          project(
            githubSource("first", `selfMarker: ${yaml(marker)}`, "signPosts: true"),
            githubSource("second", `selfMarker: ${yaml(marker)}`),
          ),
        ),
      );
      expect(shared.projects.backend?.sources["second"]).toMatchObject({ selfMarker: marker });
      const absent = loadConfig(
        await writeConfig(
          project(
            githubSource("first", `selfMarker: ${yaml(marker)}`, "signPosts: true"),
            githubSource("third"),
          ),
        ),
      );
      expect(absent.projects.backend?.sources["third"]).toMatchObject({ type: "github" });
    });
  });

  it("parses the github emitExisting flag", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      pr-watch:
        type: github
        emitExisting: true
        query: "is:pr is:open"
`);

    const config = loadConfig(configPath);
    expect(config.projects["backend"]?.sources["pr-watch"]).toMatchObject({
      type: "github",
      emitExisting: true,
    });
  });

  it("omits adaptivePoll entirely from a github source that doesn't configure it", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      pr-watch:
        type: github
`);

    const config = loadConfig(configPath);
    const parsed = config.projects["backend"]?.sources["pr-watch"];
    expect(parsed).toBeDefined();
    expect(Object.keys(parsed ?? {})).not.toContain("adaptivePoll");
    expect("adaptivePoll" in (parsed ?? {})).toBe(false);
  });

  it("derives adaptivePoll defaults from an empty block", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      pr-watch:
        type: github
        intervalMs: 30000
        adaptivePoll: {}
`);

    const config = loadConfig(configPath);
    expect(config.projects["backend"]?.sources["pr-watch"]).toMatchObject({
      type: "github",
      intervalMs: 30_000,
      adaptivePoll: {
        slowIntervalMs: 150_000,
        activeGraceMs: 600_000,
      },
    });
  });

  it("passes through explicit adaptivePoll overrides", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      pr-watch:
        type: github
        intervalMs: 30000
        adaptivePoll:
          slowIntervalMs: 900000
          activeGraceMs: 120000
`);

    const config = loadConfig(configPath);
    expect(config.projects["backend"]?.sources["pr-watch"]).toMatchObject({
      type: "github",
      adaptivePoll: {
        slowIntervalMs: 900_000,
        activeGraceMs: 120_000,
      },
    });
  });

  it("rejects an adaptivePoll.slowIntervalMs not greater than intervalMs", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      pr-watch:
        type: github
        intervalMs: 60000
        adaptivePoll:
          slowIntervalMs: 60000
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.sources.pr-watch.adaptivePoll.slowIntervalMs must be greater than projects.backend.sources.pr-watch.intervalMs",
    );
  });

  it("ignores a stray adaptivePoll block on a gitlab source without throwing", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      mr-watch:
        type: gitlab
        adaptivePoll:
          slowIntervalMs: 900000
`);

    const config = loadConfig(configPath);
    const parsed = config.projects["backend"]?.sources["mr-watch"];
    expect(parsed).toBeDefined();
    expect("adaptivePoll" in (parsed ?? {})).toBe(false);
  });

  it("omits maxReviewBatchTargets when unset", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      pr-watch:
        type: github
`);

    const config = loadConfig(configPath);
    const parsed = config.projects["backend"]?.sources["pr-watch"];
    expect(parsed).toBeDefined();
    expect("maxReviewBatchTargets" in (parsed ?? {})).toBe(false);
  });

  it.each([0, 2.5, "8"])("rejects maxReviewBatchTargets %s", async (value) => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      pr-watch:
        type: github
        maxReviewBatchTargets: ${JSON.stringify(value)}
`);

    expect(() => loadConfig(configPath)).toThrow(
      /maxReviewBatchTargets must be a positive integer/,
    );
  });

  it("passes an in-range maxReviewBatchTargets value through", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      pr-watch:
        type: github
        maxReviewBatchTargets: 16
`);

    const config = loadConfig(configPath);
    expect(config.projects["backend"]?.sources["pr-watch"]).toMatchObject({
      type: "github",
      maxReviewBatchTargets: 16,
    });
  });

  // A12
  it("parses pollDisabledRecheckMs on a github source", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      pr-watch:
        type: github
        pollDisabledRecheckMs: 3600000
`);

    const config = loadConfig(configPath);
    expect(config.projects["backend"]?.sources["pr-watch"]).toMatchObject({
      type: "github",
      pollDisabledRecheckMs: 3_600_000,
    });
  });

  it("omits pollDisabledRecheckMs when unset", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      pr-watch:
        type: github
`);

    const config = loadConfig(configPath);
    const parsed = config.projects["backend"]?.sources["pr-watch"];
    expect(parsed).toBeDefined();
    expect("pollDisabledRecheckMs" in (parsed ?? {})).toBe(false);
  });

  it.each([0, 2.5, "8"])("rejects a non-positive pollDisabledRecheckMs %s", async (value) => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      pr-watch:
        type: github
        pollDisabledRecheckMs: ${JSON.stringify(value)}
`);

    expect(() => loadConfig(configPath)).toThrow(
      /pollDisabledRecheckMs must be a positive integer/,
    );
  });

  it("parses a sentry source with a resolved token and defaults", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      sentry-issues:
        type: sentry
        authToken: \${SENTRY_TOKEN}
        org: acme
        project: web
`);
    await writeProjectEnv(configPath, "SENTRY_TOKEN=secret-token\n");

    const config = loadConfig(configPath);
    expect(config.projects["backend"]?.sources["sentry-issues"]).toEqual({
      type: "sentry",
      runOnStart: false,
      authToken: "secret-token",
      org: "acme",
      project: "web",
      baseUrl: "https://sentry.io",
      query: "is:unresolved",
      intervalMs: 60_000,
      emitExisting: false,
    });
  });

  it("rejects a sentry source whose authToken cannot be resolved", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      sentry-issues:
        type: sentry
        authToken: \${SENTRY_TOKEN}
        org: acme
        project: web
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.sources.sentry-issues.authToken could not be resolved from the environment",
    );
  });

  it("parses a jira connection source with resolved auth", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      jira:
        type: jira
        baseUrl: \${JIRA_BASE_URL}
        email: \${JIRA_EMAIL}
        token: \${JIRA_TOKEN}
`);
    await writeProjectEnv(
      configPath,
      "JIRA_BASE_URL=https://jira.example.com\nJIRA_EMAIL=bot@example.com\nJIRA_TOKEN=secret\n",
    );

    const config = loadConfig(configPath);
    expect(config.projects["backend"]?.sources["jira"]).toEqual({
      type: "jira",
      runOnStart: false,
      baseUrl: "https://jira.example.com/",
      email: "bot@example.com",
      token: "secret",
      intervalMs: 60_000,
      emitExisting: false,
      maxResults: 100,
    });
  });

  it("rejects a jira source with a non-positive maxResults", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      jira:
        type: jira
        baseUrl: \${JIRA_BASE_URL}
        email: \${JIRA_EMAIL}
        token: \${JIRA_TOKEN}
        query: "project = WEBDEV AND statusCategory != Done"
        maxResults: 0
`);
    await writeProjectEnv(
      configPath,
      "JIRA_BASE_URL=https://jira.example.com\nJIRA_EMAIL=bot@example.com\nJIRA_TOKEN=secret\n",
    );

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.sources.jira.maxResults must be a positive number",
    );
  });

  const jiraIntake = (options: string) => `
projects:
  backend:
    path: $REPO_PATH
    sources:
      jira:
        type: jira
        baseUrl: https://jira.example.com
        email: bot@example.com
        token: fixture-only
        taskIntake: true
${options}`;

  it("opts Jira into task intake with a query and a default page size", async () => {
    const path = await writeConfig(jiraIntake('        query: "project = WEBDEV"'));
    expect(loadConfig(path).projects["backend"]?.sources["jira"]).toMatchObject({
      taskIntake: true,
      maxResults: 100,
    });
  });

  it.each([
    ["", "taskIntake requires a query"],
    ['        query: "project = WEBDEV"\n        maxResults: 2.5', "positive safe integer"],
    [
      '        query: "project = WEBDEV"\n        maxResults: 9007199254740992',
      "positive safe integer",
    ],
    ['        query: "project = WEBDEV"\n        maxResults: 0', "positive number"],
    ['        query: "project = WEBDEV"\n        maxResults: -1', "positive number"],
    [
      `        query: "project = WEBDEV"
    triggers:
      pickup:
        source: jira
        event: jira:work_item.new
        spawn:
          prompt: "start work"`,
      "unsupported event",
    ],
  ])("rejects invalid intake config %s", async (options, error) => {
    const path = await writeConfig(jiraIntake(options));
    expect(() => loadConfig(path)).toThrow(error);
  });

  it("rejects a jira source whose auth cannot be resolved", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      jira:
        type: jira
        baseUrl: https://jira.example.com
        email: \${JIRA_EMAIL}
        token: \${JIRA_TOKEN}
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.sources.jira.email could not be resolved from the environment",
    );
  });

  it("parses a backlog binding with resolved provider and defaults", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      jira:
        type: jira
        baseUrl: \${JIRA_BASE_URL}
        email: \${JIRA_EMAIL}
        token: \${JIRA_TOKEN}
    backlog:
      features:
        source: jira
        query: "project = WEB AND statusCategory != Done"
`);
    await writeProjectEnv(
      configPath,
      "JIRA_BASE_URL=https://jira.example.com\nJIRA_EMAIL=bot@example.com\nJIRA_TOKEN=secret\n",
    );

    const config = loadConfig(configPath);
    expect(config.projects["backend"]?.backlog["features"]).toEqual({
      source: "jira",
      provider: "jira",
      query: "project = WEB AND statusCategory != Done",
      intervalMs: 60_000,
      runOnStart: false,
      hideLinkedTasksAfterClose: false,
    });
  });

  it("rejects a backlog binding referencing a missing source", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    backlog:
      features:
        source: nope
        query: "project = WEB"
`);

    expect(() => loadConfig(configPath)).toThrow(
      'projects.backend.backlog.features.source references unknown source "nope"',
    );
  });

  it("rejects a backlog binding referencing a non-jira source", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      cron-tick:
        type: cron
        schedule: "* * * * *"
    backlog:
      features:
        source: cron-tick
        query: "project = WEB"
`);

    expect(() => loadConfig(configPath)).toThrow(
      'projects.backend.backlog.features.source "cron-tick" is not a backlog-capable connection (type "cron")',
    );
  });

  describe("linearBacklog", () => {
    const linearBlock = (extra = "", stateIds = "[ready, open]") => `
projects:
  backend:
    path: $REPO_PATH
    linearBacklog:
      token: \${LINEAR_TOKEN}
      organizationId: org-1
      teamId: team-1
      trackerProjectId: project-1
      stateIds: ${stateIds}
${extra}`;

    it("parses a block with a resolved token and leaves it absent otherwise", async () => {
      const configPath = await writeConfig(linearBlock());
      await writeProjectEnv(configPath, "LINEAR_TOKEN=lin-secret\n");
      expect(loadConfig(configPath).projects["backend"]?.linearBacklog).toEqual({
        token: "lin-secret",
        organizationId: "org-1",
        teamId: "team-1",
        trackerProjectId: "project-1",
        stateIds: ["ready", "open"],
      });
      const plain = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
`);
      expect(loadConfig(plain).projects["backend"]).not.toHaveProperty("linearBacklog");
    });

    it("rejects unknown keys, bad stateIds, whitespace ids and unresolved tokens", async () => {
      const cases: [string, string][] = [
        [linearBlock("      extra: 1\n"), "projects.backend.linearBacklog has unknown keys: extra"],
        [linearBlock("", "[]"), "projects.backend.linearBacklog.stateIds"],
        [linearBlock("", "[a, a]"), "projects.backend.linearBacklog.stateIds"],
        [linearBlock("", '["a b"]'), "must not contain whitespace"],
        [linearBlock().replace("org-1", '"org 1"'), "must not contain whitespace"],
        [linearBlock().replace("      stateIds: [ready, open]\n", ""), "stateIds"],
      ];
      for (const [yaml, message] of cases) {
        const configPath = await writeConfig(yaml);
        await writeProjectEnv(configPath, "LINEAR_TOKEN=lin-secret\n");
        expect(() => loadConfig(configPath)).toThrow(message);
      }
      const unresolved = await writeConfig(linearBlock());
      expect(() => loadConfig(unresolved)).toThrow("could not be resolved from the environment");
    });

    it("is dropped by session-scoped loads", async () => {
      const configPath = await writeConfig(linearBlock());
      const project = loadProjectConfig(configPath, undefined, { sessionScoped: true }).projects[
        "backend"
      ];
      expect(project).not.toHaveProperty("linearBacklog");
    });
  });

  it("accepts a sentry:issue.new trigger with autoComplete", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      sentry-issues:
        type: sentry
        authToken: \${SENTRY_TOKEN}
        org: acme
        project: web
    triggers:
      triage:
        source: sentry-issues
        event: sentry:issue.new
        spawn:
          prompt: "Triage {{title}}"
          autoComplete: true
`);
    await writeProjectEnv(configPath, "SENTRY_TOKEN=secret-token\n");

    const config = loadConfig(configPath);
    expect(config.projects["backend"]?.triggers["triage"]).toEqual({
      source: "sentry-issues",
      event: "sentry:issue.new",
      spawn: {
        blocks: [
          {
            prompt: "Triage {{title}}",
          },
        ],
        autoClose: true,
      },
    });
  });

  it("rejects an unknown event for a sentry source", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      sentry-issues:
        type: sentry
        authToken: \${SENTRY_TOKEN}
        org: acme
        project: web
    triggers:
      bad:
        source: sentry-issues
        event: github:work_item.new
        spawn:
          prompt: "nope"
`);
    await writeProjectEnv(configPath, "SENTRY_TOKEN=secret-token\n");

    expect(() => loadConfig(configPath)).toThrow(
      'projects.backend.triggers.bad.event uses unsupported event "github:work_item.new"',
    );
  });

  it.each(["autoClose", "autoComplete"])(
    "rejects %s on non-work-item spawn triggers",
    async (key) => {
      const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      morning:
        type: cron
        schedule: "* * * * *"
    triggers:
      kickoff:
        source: morning
        event: cron:tick
        spawn:
          prompt: "Take this work item."
          ${key}: true
`);

      expect(() => loadConfig(configPath)).toThrow(
        "projects.backend.triggers.kickoff.spawn.autoClose is only supported for github:work_item.new or sentry:issue.new or github-ci:run.completed or jira:work_item.new or script:item.new",
      );
    },
  );

  it.each(["autoClose", "autoComplete"])("rejects %s on send triggers", async (key) => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      pr-watch:
        type: github
    triggers:
      reply:
        source: pr-watch
        event: github:comment
        send:
          ${key}: true
`);

    expect(() => loadConfig(configPath)).toThrow(
      `projects.backend.triggers.reply.send.${key} is only supported on spawn triggers`,
    );
  });

  it("rejects nonboolean autoClose on spawn triggers", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      pr-watch:
        type: github
        query: "is:pr is:open"
    triggers:
      pick-up:
        source: pr-watch
        event: github:work_item.new
        spawn:
          prompt: "Take this work item."
          autoClose: complete
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.triggers.pick-up.spawn.autoClose must be a boolean",
    );
  });

  it("rejects github:work_item.new triggers when the source has no query", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      pr-watch:
        type: github
    triggers:
      pick-up:
        source: pr-watch
        event: github:work_item.new
        spawn:
          prompt: "Take this work item."
`);

    expect(() => loadConfig(configPath)).toThrow(
      'projects.backend.triggers.pick-up.event uses unsupported event "github:work_item.new"',
    );
  });

  it("rejects multiple work-item triggers on the same github source", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      pr-watch:
        type: github
        query: "is:pr is:open"
    triggers:
      one:
        source: pr-watch
        event: github:work_item.new
        spawn:
          prompt: "first"
      two:
        source: pr-watch
        event: github:work_item.new
        spawn:
          prompt: "second"
`);

    expect(() => loadConfig(configPath)).toThrow(
      'projects.backend: source "pr-watch" has 2 triggers subscribed to a work-item event; at most one is allowed',
    );
  });

  it("parses a github-ci source with defaults", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      ci-green:
        type: github-ci
        repo: acme/web
`);

    const config = loadConfig(configPath);
    expect(config.projects["backend"]?.sources["ci-green"]).toEqual({
      type: "github-ci",
      runOnStart: false,
      repo: "acme/web",
      conclusion: "success",
      intervalMs: 60_000,
      emitExisting: false,
    });
  });

  it("rejects a github-ci source with no repo", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      ci-green:
        type: github-ci
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.sources.ci-green.repo must be a non-empty string",
    );
  });

  it("rejects a github-ci source with a malformed repo", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      ci-green:
        type: github-ci
        repo: acme
`);

    expect(() => loadConfig(configPath)).toThrow(
      'projects.backend.sources.ci-green.repo must be "owner/name"',
    );
  });

  it("rejects a github-ci source with an invalid conclusion", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      ci-green:
        type: github-ci
        repo: acme/web
        conclusion: failure
`);

    expect(() => loadConfig(configPath)).toThrow(
      'projects.backend.sources.ci-green.conclusion must be "success" or "any"',
    );
  });

  it("accepts a github-ci:run.completed trigger", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      ci-green:
        type: github-ci
        repo: acme/web
    triggers:
      deploy:
        source: ci-green
        event: github-ci:run.completed
        spawn:
          prompt: "Deploy {{title}}"
`);

    const config = loadConfig(configPath);
    expect(config.projects["backend"]?.triggers["deploy"]).toEqual({
      source: "ci-green",
      event: "github-ci:run.completed",
      spawn: {
        blocks: [
          {
            prompt: "Deploy {{title}}",
          },
        ],
      },
    });
  });

  it("rejects an unknown event for a github-ci source", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      ci-green:
        type: github-ci
        repo: acme/web
    triggers:
      bad:
        source: ci-green
        event: sentry:issue.new
        spawn:
          prompt: "nope"
`);

    expect(() => loadConfig(configPath)).toThrow(
      'projects.backend.triggers.bad.event uses unsupported event "sentry:issue.new"',
    );
  });

  it("rejects multiple work-item triggers on the same github-ci source", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      ci-green:
        type: github-ci
        repo: acme/web
    triggers:
      one:
        source: ci-green
        event: github-ci:run.completed
        spawn:
          prompt: "first"
      two:
        source: ci-green
        event: github-ci:run.completed
        spawn:
          prompt: "second"
`);

    expect(() => loadConfig(configPath)).toThrow(
      'projects.backend: source "ci-green" has 2 triggers subscribed to a work-item event; at most one is allowed',
    );
  });

  it("parses a jira poller source with defaults and registers jira:work_item.new", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      jira:
        type: jira
        baseUrl: \${JIRA_BASE_URL}
        email: \${JIRA_EMAIL}
        token: \${JIRA_TOKEN}
        query: "project = WEBDEV AND statusCategory != Done"
    triggers:
      pick-up:
        source: jira
        event: jira:work_item.new
        spawn:
          prompt: "Take {{key}}"
`);
    await writeProjectEnv(
      configPath,
      "JIRA_BASE_URL=https://jira.example.com\nJIRA_EMAIL=bot@example.com\nJIRA_TOKEN=secret\n",
    );

    const config = loadConfig(configPath);
    expect(config.projects["backend"]?.sources["jira"]).toEqual({
      type: "jira",
      runOnStart: false,
      baseUrl: "https://jira.example.com/",
      email: "bot@example.com",
      token: "secret",
      query: "project = WEBDEV AND statusCategory != Done",
      intervalMs: 60_000,
      emitExisting: false,
      maxResults: 100,
    });
    expect(config.projects["backend"]?.triggers["pick-up"]).toEqual({
      source: "jira",
      event: "jira:work_item.new",
      spawn: {
        blocks: [{ prompt: "Take {{key}}" }],
      },
    });
  });

  it("rejects jira:work_item.new triggers when the source has no query", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      jira:
        type: jira
        baseUrl: \${JIRA_BASE_URL}
        email: \${JIRA_EMAIL}
        token: \${JIRA_TOKEN}
    triggers:
      pick-up:
        source: jira
        event: jira:work_item.new
        spawn:
          prompt: "Take this work item."
`);
    await writeProjectEnv(
      configPath,
      "JIRA_BASE_URL=https://jira.example.com\nJIRA_EMAIL=bot@example.com\nJIRA_TOKEN=secret\n",
    );

    expect(() => loadConfig(configPath)).toThrow(
      'projects.backend.triggers.pick-up.event uses unsupported event "jira:work_item.new"',
    );
  });

  it("rejects multiple work-item triggers on the same jira source", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      jira:
        type: jira
        baseUrl: \${JIRA_BASE_URL}
        email: \${JIRA_EMAIL}
        token: \${JIRA_TOKEN}
        query: "project = WEBDEV"
    triggers:
      one:
        source: jira
        event: jira:work_item.new
        spawn:
          prompt: "first"
      two:
        source: jira
        event: jira:work_item.new
        spawn:
          prompt: "second"
`);
    await writeProjectEnv(
      configPath,
      "JIRA_BASE_URL=https://jira.example.com\nJIRA_EMAIL=bot@example.com\nJIRA_TOKEN=secret\n",
    );

    expect(() => loadConfig(configPath)).toThrow(
      'projects.backend: source "jira" has 2 triggers subscribed to a work-item event; at most one is allowed',
    );
  });

  it("parses a backlog spawn block as parsed-and-ignored", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      jira:
        type: jira
        baseUrl: \${JIRA_BASE_URL}
        email: \${JIRA_EMAIL}
        token: \${JIRA_TOKEN}
    backlog:
      my-sprint:
        source: jira
        query: "project = WEBDEV AND statusCategory != Done"
        spawn:
          prompt: "Take {{key}} {{title}} {{url}}"
          agent: claude
`);
    await writeProjectEnv(
      configPath,
      "JIRA_BASE_URL=https://jira.example.com\nJIRA_EMAIL=bot@example.com\nJIRA_TOKEN=secret\n",
    );

    const config = loadConfig(configPath);
    expect(config.projects["backend"]?.backlog["my-sprint"]).toEqual({
      source: "jira",
      provider: "jira",
      query: "project = WEBDEV AND statusCategory != Done",
      intervalMs: 60_000,
      runOnStart: false,
      hideLinkedTasksAfterClose: false,
    });
  });

  it.each([
    ["true", true],
    ["false", false],
    ['"true"', undefined],
  ])("validates hideLinkedTasksAfterClose: %s", async (value, expected) => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      jira: {type: jira, baseUrl: "https://jira.example.com", email: "bot@example.com", token: "fixture"}
    backlog:
      my-sprint:
        source: jira
        query: "ORDER BY Rank ASC"
        hideLinkedTasksAfterClose: ${value}
`);
    if (expected === undefined) {
      expect(() => loadConfig(configPath)).toThrow(
        "projects.backend.backlog.my-sprint.hideLinkedTasksAfterClose must be a boolean",
      );
    } else {
      expect(loadConfig(configPath).projects["backend"]?.backlog["my-sprint"]).toMatchObject({
        hideLinkedTasksAfterClose: expected,
      });
    }
  });

  it("keeps a jira source's own poll query and its backlog binding's query independent", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      jira:
        type: jira
        baseUrl: \${JIRA_BASE_URL}
        email: \${JIRA_EMAIL}
        token: \${JIRA_TOKEN}
        query: "project = WEBDEV AND statusCategory != Done"
    backlog:
      my-sprint:
        source: jira
        query: "project = WEBDEV ORDER BY Rank ASC"
    triggers:
      pick-up:
        source: jira
        event: jira:work_item.new
        spawn:
          prompt: "Take {{key}}"
`);
    await writeProjectEnv(
      configPath,
      "JIRA_BASE_URL=https://jira.example.com\nJIRA_EMAIL=bot@example.com\nJIRA_TOKEN=secret\n",
    );

    const config = loadConfig(configPath);
    expect(config.projects["backend"]?.sources["jira"]).toMatchObject({
      query: "project = WEBDEV AND statusCategory != Done",
    });
    expect(config.projects["backend"]?.backlog["my-sprint"]).toMatchObject({
      query: "project = WEBDEV ORDER BY Rank ASC",
    });
    expect(config.projects["backend"]?.triggers["pick-up"]?.event).toBe("jira:work_item.new");
  });

  it("parses spawn.restrictWrites on trigger spawn configs", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      pr-watch:
        type: github
        query: "is:pr is:open"
    triggers:
      review:
        source: pr-watch
        event: github:work_item.new
        spawn:
          prompt: "Review only."
          restrictWrites: true
`);

    const config = loadConfig(configPath);
    expect(config.projects["backend"]?.triggers["review"]).toEqual({
      source: "pr-watch",
      event: "github:work_item.new",
      spawn: {
        blocks: [{ prompt: "Review only.", restrictWrites: true }],
      },
    });
  });

  it("rejects non-boolean spawn.restrictWrites", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      pr-watch:
        type: github
        query: "is:pr is:open"
    triggers:
      review:
        source: pr-watch
        event: github:work_item.new
        spawn:
          prompt: "Review only."
          restrictWrites: yes
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.triggers.review.spawn.restrictWrites must be a boolean",
    );
  });

  it("parses per-block restrictWrites overrides in blocks form", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      prs:
        type: github
        query: "is:pr is:open"
    triggers:
      review:
        source: prs
        event: github:work_item.new
        spawn:
          restrictWrites: true
          blocks:
            - agent: claude
              prompt: "review it"
              restrictWrites: false
            - agent: cursor
              prompt: "test it"
`);

    const config = loadConfig(configPath);
    expect(config.projects["backend"]?.triggers["review"]).toMatchObject({
      spawn: {
        restrictWrites: true,
        blocks: [
          { agent: "claude", prompt: "review it", restrictWrites: false },
          { agent: "cursor", prompt: "test it" },
        ],
      },
    });
  });

  it("parses per-block restrictWrites overrides in array form", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      prs:
        type: github
        query: "is:pr is:open"
    triggers:
      review:
        source: prs
        event: github:work_item.new
        spawn:
          - agent: claude
            prompt: "review it"
            restrictWrites: true
          - agent: cursor
            prompt: "test it"
`);

    const config = loadConfig(configPath);
    expect(config.projects["backend"]?.triggers["review"]).toEqual({
      source: "prs",
      event: "github:work_item.new",
      spawn: {
        blocks: [
          { agent: "claude", prompt: "review it", restrictWrites: true },
          { agent: "cursor", prompt: "test it" },
        ],
      },
    });
  });

  it("rejects non-boolean blocks[].restrictWrites", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      prs:
        type: github
        query: "is:pr is:open"
    triggers:
      review:
        source: prs
        event: github:work_item.new
        spawn:
          blocks:
            - agent: claude
              prompt: "review it"
              restrictWrites: yes
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.triggers.review.spawn.blocks[0].restrictWrites must be a boolean",
    );
  });

  it("parses spawn.allowedTriggers on trigger spawn configs", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      pr-watch:
        type: github
        query: "is:open is:pr"
    triggers:
      send:
        source: pr-watch
        event: github:comment
        send:
          interrupt: false
      review:
        source: pr-watch
        event: github:work_item.new
        spawn:
          prompt: "Review only."
          allowedTriggers: []
`);

    const config = loadConfig(configPath);
    expect(config.projects.backend?.triggers.review).toEqual(
      expect.objectContaining({
        spawn: expect.objectContaining({
          allowedTriggers: [],
        }),
      }),
    );
  });

  it("rejects spawn.allowedTriggers that reference unknown trigger ids", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      pr-watch:
        type: github
        query: "is:open is:pr"
    triggers:
      review:
        source: pr-watch
        event: github:work_item.new
        spawn:
          prompt: "Review only."
          allowedTriggers: ["missing-trigger"]
`);

    expect(() => loadConfig(configPath)).toThrow(
      'projects.backend.triggers.review.spawn.allowedTriggers references unknown trigger "missing-trigger"',
    );
  });

  describe("telegram source with unresolved env", () => {
    const disabledSource = (extra: string): string => `
projects:
  backend:
    path: $REPO_PATH
    sources:
      telegram:
        type: telegram
        token: "\${TG_TOKEN_ABSENT}"
${extra}
`;

    it("rejects a trigger on an undeclared source next to a disabled one", async () => {
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      const configPath = await writeConfig(
        disabledSource(`        allowedUsers: [123]
    triggers:
      typo:
        source: tg-typo
        event: telegram:message
        send:
          interrupt: false`),
      );

      expect(() => loadConfig(configPath)).toThrow(
        'projects.backend.triggers.typo.source references unknown source "tg-typo"',
      );
    });

    it("skips allowedTriggers entries that point at skipped triggers", async () => {
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      telegram:
        type: telegram
        token: "\${TG_TOKEN_ABSENT}"
        allowedUsers: [123]
      pr-watch:
        type: github
        query: "is:open is:pr"
    triggers:
      tg-message:
        source: telegram
        event: telegram:message
        send:
          interrupt: false
      review:
        source: pr-watch
        event: github:work_item.new
        spawn:
          prompt: "Review only."
          allowedTriggers: ["tg-message"]
`);

      const project = loadConfig(configPath).projects["backend"];
      expect(project?.triggers["tg-message"]).toBeUndefined();
      expect(project?.triggers["review"]).toBeDefined();
    });

    it("still rejects literal telegram errors when the token is unresolved", async () => {
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      const noUsers = await writeConfig(disabledSource("        allowedChats: [123]"));
      expect(() => loadConfig(noUsers)).toThrow(
        "projects.backend.sources.telegram must define allowedUsers",
      );

      const badAutoSpawn = await writeConfig(
        disabledSource(`        allowedUsers: [123]
        autoSpawn:
          enabled: "yes"`),
      );
      expect(() => loadConfig(badAutoSpawn)).toThrow("projects.backend.sources.telegram.autoSpawn");

      const badRunOnStart = await writeConfig(
        disabledSource(`        allowedUsers: [123]
        runOnStart: "yes"`),
      );
      expect(() => loadConfig(badRunOnStart)).toThrow(
        "projects.backend.sources.telegram.runOnStart",
      );
    });

    it("never carries env values in the disable warning", async () => {
      const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      vi.stubEnv("TG_TOK", "123:secret-tok");
      vi.stubEnv("TG_CHAT_ABSENT", undefined);
      const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      telegram:
        type: telegram
        token: "\${TG_TOK}"
        allowedUsers: [123]
        chatId: "\${TG_CHAT_ABSENT}"
`);

      expect(loadConfig(configPath).projects["backend"]?.sources["telegram"]).toBeUndefined();
      expect(write).toHaveBeenCalledTimes(1);
      const text = String(write.mock.calls[0]?.[0]);
      expect(text).toContain("sources.telegram disabled");
      expect(text).toContain(".chatId");
      expect(text).not.toContain("secret-tok");
    });
  });

  it("rejects removed GitHub event names during config validation", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      pr-watch:
        type: github
    triggers:
      old-trigger:
        source: pr-watch
        event: github:review
        send: {}
`);

    expect(() => loadConfig(configPath)).toThrow(
      'projects.backend.triggers.old-trigger.event uses unsupported event "github:review"',
    );
  });

  it("requires trigger spawn.prompt", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      weekday:
        type: cron
        schedule: "* * * * *"
    triggers:
      review:
        source: weekday
        event: cron:tick
        spawn:
          steps:
            - "continue"
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.triggers.review.spawn.prompt must be a non-empty string",
    );
  });

  it("parses trigger spawn selfDestruct config", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      weekday:
        type: cron
        schedule: "* * * * *"
    triggers:
      review:
        source: weekday
        event: cron:tick
        spawn:
          prompt: "review"
          selfDestruct:
            enabled: true
            conditions: " tests pass "
`);

    const config = loadConfig(configPath);
    expect(config.projects["backend"]?.triggers["review"]).toMatchObject({
      spawn: {
        blocks: [
          {
            selfDestruct: {
              enabled: true,
              conditions: "tests pass",
            },
          },
        ],
      },
    });
  });

  const stubRootTelegramEnv = (): void => {
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "test-token");
    vi.stubEnv("TELEGRAM_CHAT_ID", "-1001");
    vi.stubEnv("TELEGRAM_ALLOWED_USERS", "123");
    vi.stubEnv("TELEGRAM_ALLOWED_CHATS", "-1001,123");
    vi.stubEnv("TELEGRAM_PROD_BOT_TOKEN", "test-prod-token");
    vi.stubEnv("TELEGRAM_PROD_CHAT_ID", "-1002");
    vi.stubEnv("TELEGRAM_PROD_ALLOWED_USERS", "123");
    vi.stubEnv("TELEGRAM_PROD_ALLOWED_CHATS", "-1002,123");
  };

  it("loads root spur.yaml without TELEGRAM_PROD_* env", async () => {
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "test-token");
    vi.stubEnv("TELEGRAM_CHAT_ID", "-1001");
    vi.stubEnv("TELEGRAM_ALLOWED_USERS", "123");
    vi.stubEnv("TELEGRAM_ALLOWED_CHATS", "-1001,123");
    for (const name of [
      "TELEGRAM_PROD_BOT_TOKEN",
      "TELEGRAM_PROD_CHAT_ID",
      "TELEGRAM_PROD_ALLOWED_USERS",
      "TELEGRAM_PROD_ALLOWED_CHATS",
    ]) {
      vi.stubEnv(name, undefined);
    }
    vi.stubEnv("HOME", await createTempDir("spur-fast-config-home-"));
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    const project = loadConfig(join(initialCwd, "..", "spur.yaml")).projects["sp"];

    expect(project?.sources["tg"]).toBeDefined();
    expect(project?.sources["tg-prod"]).toBeUndefined();
    expect(project?.triggers["tg-message"]).toBeDefined();
    expect(project?.triggers["tg-prod-message"]).toBeUndefined();
    expect(write).toHaveBeenCalledTimes(1);
    expect(String(write.mock.calls[0]?.[0])).toContain("projects.sp.sources.tg-prod disabled");
  });

  it("keeps the root sp project free of a review fleet", async () => {
    stubRootTelegramEnv();
    const config = loadConfig(join(initialCwd, "..", "spur.yaml"));

    expect(config.projects["sp"]?.sources["gh"]?.type).toBe("github");
    expect(config.projects["sp"]?.triggers["gh-pr-review-spawn"]).toBeUndefined();
    expect(config.projects["sp"]?.sources["gh-pr-review"]).toBeUndefined();
    const approval = config.projects["sp"]?.triggers["gh-approved"];
    if (!approval || !("send" in approval)) throw new Error("expected gh-approved send trigger");
    expect(approval.event).toBe("github:approved");
    expect(approval.send.prompt).toContain("$pr-comments-fix");
    expect(approval.send.prompt).toContain("agent-protocol.md MERGE AUTHORITY from PR base");
    expect(approval.send.prompt).toContain(
      "git show origin/<base>:.claude/skills/github/references/agent-protocol.md",
    );
    expect(approval.send.prompt).toContain("never PR checkout");
    expect(approval.send.prompt).toContain("arm auto-merge");
    expect(approval.send.prompt).toContain("SP BOARD");
    expect(approval.send.prompt).not.toMatch(
      /needs_input|receiptRoot|headRefOid|Spur review state/,
    );
  });

  it("parses the root PR-merged send trigger", async () => {
    stubRootTelegramEnv();
    const config = loadConfig(join(initialCwd, "..", "spur.yaml"));
    const trigger = config.projects["sp"]?.triggers["gh-merged"];
    if (!trigger || !("send" in trigger)) {
      throw new Error("expected gh-merged to be a send trigger");
    }
    expect(trigger.source).toBe("gh");
    expect(trigger.event).toBe("github:merged");
    expect(trigger.send.interrupt).toBe(false);
    expect(trigger.send.prompt).toBe(
      "If your task prompt defines self-destruct conditions, recheck them now and self-destruct if satisfied. Otherwise ignore.",
    );
  });

  it("routes green required CI to the root project PR owner", async () => {
    stubRootTelegramEnv();
    const config = loadConfig(join(initialCwd, "..", "spur.yaml"));
    expect(config.projects["sp"]?.triggers["gh-ci-passed"]).toEqual({
      source: "gh",
      event: "github:ci_passed",
      send: {
        interrupt: false,
        prompt:
          "CI is green on the current head. Re-read base MERGE AUTHORITY and, if approvals and consent are current, arm auto-merge.",
      },
    });
  });

  it("rejects a spawn trigger for GitHub CI success", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      gh:
        type: github
    triggers:
      green:
        source: gh
        event: github:ci_passed
        spawn:
          prompt: "Review CI"
`);
    expect(() => loadConfig(configPath)).toThrow(/github:ci_passed requires a send trigger/);
  });

  it("sets launch defaults for the sp project", async () => {
    stubRootTelegramEnv();
    const config = loadConfig(join(initialCwd, "..", "spur.yaml"));

    expect(config.projects["sp"]?.reasoningEffort).toEqual({ claude: "medium", codex: "medium" });
    expect(config.projects["sp"]?.defaultModels?.claude).toBe("opus");
    expect(config.projects["sp"]?.defaultModels?.codex).toBe("gpt-6.2-sol");
    expect(config.projects["sp"]?.defaultModels?.cursor).toBe("auto");
    expect(config.projects["sp"]?.codexArgs).toEqual(["-c", 'service_tier="default"']);
  });

  it("sets manager as the default mode for the sp project and drops spawn.steps", async () => {
    stubRootTelegramEnv();
    const config = loadConfig(join(initialCwd, "..", "spur.yaml"));

    expect(config.projects["sp"]?.modes?.["manager"]?.default).toBe(true);
    expect(config.projects["sp"]?.spawn?.steps).toBeUndefined();
  });

  it("rejects invalid trigger spawn selfDestruct config", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      weekday:
        type: cron
        schedule: "* * * * *"
    triggers:
      review:
        source: weekday
        event: cron:tick
        spawn:
          prompt: "review"
          selfDestruct:
            enabled: "yes"
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.triggers.review.spawn.selfDestruct.enabled must be a boolean",
    );
  });

  it("rejects unsupported service events during config validation", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      web-watch:
        type: service
        service: web
        rules:
          crash:
            match: "SERVICE_ERROR"
    triggers:
      notify:
        source: web-watch
        event: service:missing
        send: {}
`);

    expect(() => loadConfig(configPath)).toThrow(
      'projects.backend.triggers.notify.event uses unsupported event "service:missing"',
    );
  });

  it("rejects duplicate session prefixes across projects", async () => {
    const configPath = await writeConfig(`
projects:
  api:
    path: $REPO_PATH
    sessionPrefix: shared
  web:
    path: $REPO_PATH
    sessionPrefix: shared
`);

    expect(() => loadConfig(configPath)).toThrow(
      'sessionPrefix "shared" is duplicated in projects.api and projects.web',
    );
  });

  it("rejects the reserved page session prefix pg- and project id prefix spur-page-", async () => {
    const derived = await writeConfig(`
projects:
  pg-x:
    path: $REPO_PATH
`);
    expect(() => loadConfig(derived)).toThrow(
      'sessionPrefix "pg-x" uses the reserved page prefix pg-',
    );
    const explicit = await writeConfig(`
projects:
  films:
    path: $REPO_PATH
    sessionPrefix: pg-x
`);
    expect(() => loadConfig(explicit)).toThrow(
      'sessionPrefix "pg-x" uses the reserved page prefix pg-',
    );
    const pageId = await writeConfig(`
projects:
  spur-page-x:
    path: $REPO_PATH
    sessionPrefix: spx
`);
    expect(() => loadConfig(pageId)).toThrow(
      'project id "spur-page-x" uses the reserved prefix spur-page-',
    );
    const allowed = await writeConfig(`
projects:
  a:
    path: $REPO_PATH
    sessionPrefix: pg
  b:
    path: $REPO_PATH
    sessionPrefix: pgx
`);
    expect(loadConfig(allowed).projects["a"]?.sessionPrefix).toBe("pg");
    expect(loadConfig(allowed).projects["b"]?.sessionPrefix).toBe("pgx");
  });

  it("parses devServer as sidecar backward compat", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    devServer:
      command: "pnpm dev"
      autoStart: true
`);

    const config = loadConfig(configPath);

    expect(config.projects["backend"]?.sidecars).toEqual({
      dev: { command: "pnpm dev", autoStart: true },
    });
  });

  it("parses sidecars block", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sidecars:
      dev:
        command: "pnpm dev"
        autoStart: true
        ports:
          http:
            env: SPUR_RESERVED_PORT_DEV
            start: 3000
            end: 3099
      worker:
        command: "pnpm worker"
        dependsOn: [dev]
        env:
          NODE_ENV: production
`);

    const config = loadConfig(configPath);

    expect(config.projects["backend"]?.sidecars).toEqual({
      dev: {
        command: "pnpm dev",
        autoStart: true,
        ports: {
          http: { env: "SPUR_RESERVED_PORT_DEV", start: 3000, end: 3099 },
        },
      },
      worker: {
        command: "pnpm worker",
        autoStart: false,
        dependsOn: ["dev"],
        env: { NODE_ENV: "production" },
      },
    });
  });

  it("rejects sidecar dependencies that are not string arrays", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sidecars:
      dev:
        command: "pnpm dev"
        dependsOn: worker
      worker:
        command: "pnpm worker"
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.sidecars.dev.dependsOn must be an array of strings",
    );
  });

  it("rejects sidecar dependencies that reference unknown sidecars", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sidecars:
      dev:
        command: "pnpm dev"
        dependsOn: [worker]
`);

    expect(() => loadConfig(configPath)).toThrow(
      'projects.backend.sidecars.dev.dependsOn references unknown sidecar "worker"',
    );
  });

  it("rejects sidecar dependencies that reference themselves", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sidecars:
      dev:
        command: "pnpm dev"
        dependsOn: [dev]
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.sidecars.dev.dependsOn must not include the sidecar itself",
    );
  });

  it("rejects duplicate sidecar dependencies", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sidecars:
      dev:
        command: "pnpm dev"
        dependsOn: [worker, worker]
      worker:
        command: "pnpm worker"
`);

    expect(() => loadConfig(configPath)).toThrow(
      'projects.backend.sidecars.dev.dependsOn must not include duplicate sidecar "worker"',
    );
  });

  it("rejects sidecar dependency cycles", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sidecars:
      dev:
        command: "pnpm dev"
        dependsOn: [worker]
      worker:
        command: "pnpm worker"
        dependsOn: [dev]
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.sidecars dependency cycle: dev -> worker -> dev",
    );
  });

  it("resolves env placeholders in sidecar env and port url", async () => {
    process.env["SPUR_PUBLIC_HOST_TEST"] = "host.example.com";
    try {
      const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sidecars:
      dev:
        command: "pnpm dev"
        env:
          PUBLIC_HOST: \${SPUR_PUBLIC_HOST_TEST}
        ports:
          http:
            env: SPUR_RESERVED_PORT_DEV
            start: 3000
            end: 3099
            url: http://\${SPUR_PUBLIC_HOST_TEST}
`);

      const config = loadConfig(configPath);

      expect(config.projects["backend"]?.sidecars).toEqual({
        dev: {
          command: "pnpm dev",
          autoStart: false,
          env: { PUBLIC_HOST: "host.example.com" },
          ports: {
            http: {
              env: "SPUR_RESERVED_PORT_DEV",
              start: 3000,
              end: 3099,
              url: "http://host.example.com",
            },
          },
        },
      });
    } finally {
      delete process.env["SPUR_PUBLIC_HOST_TEST"];
    }
  });

  it("reads bare env names for sidecar env and port url from project .env", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sidecars:
      dev:
        command: "pnpm dev"
        env:
          PUBLIC_URL: SPUR_SIDECAR_PUBLIC_URL
        ports:
          http:
            env: SPUR_RESERVED_PORT_DEV
            start: 3000
            end: 3099
            url: SPUR_SIDECAR_PUBLIC_URL
`);
    await writeProjectEnv(configPath, "SPUR_SIDECAR_PUBLIC_URL=http://public.example.com\n");

    const config = loadConfig(configPath);

    expect(config.projects["backend"]?.sidecars).toEqual({
      dev: {
        command: "pnpm dev",
        autoStart: false,
        env: { PUBLIC_URL: "http://public.example.com" },
        ports: {
          http: {
            env: "SPUR_RESERVED_PORT_DEV",
            start: 3000,
            end: 3099,
            url: "http://public.example.com",
          },
        },
      },
    });
  });

  it("keeps sidecar env literal paths with uppercase segments", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sidecars:
      dev:
        command: "pnpm dev"
        env:
          SPUR_PROJECT_CONFIG_PATH: /tmp/spur-fast-CONFIG-PATH/source-project.yaml
`);

    const config = loadConfig(configPath);

    expect(config.projects["backend"]?.sidecars?.["dev"]?.env).toEqual({
      SPUR_PROJECT_CONFIG_PATH: "/tmp/spur-fast-CONFIG-PATH/source-project.yaml",
    });
  });

  it("parses optional workspace access block", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    workspaceAccess:
      items:
        - label: Cursor
          kind: copy
          value: cursor --remote ssh-remote+100.80.107.19 \${worktreePathShell}
        - label: Web IDE
          kind: link
          value: https://code.example.com/?folder=\${worktreePathUrl}
`);

    const config = loadConfig(configPath);

    expect(config.projects["backend"]?.workspaceAccess).toEqual({
      items: [
        {
          label: "Cursor",
          kind: "copy",
          value: `cursor --remote ssh-remote+100.80.107.19 ${WORKTREE_PATH_SHELL_TOKEN}`,
        },
        {
          label: "Web IDE",
          kind: "link",
          value: `https://code.example.com/?folder=${WORKTREE_PATH_URL_TOKEN}`,
        },
      ],
    });
  });

  it("resolves env placeholders in optional workspace access", async () => {
    process.env["SPUR_WORKSPACE_HOST_TEST"] = "100.80.107.19";
    process.env["SPUR_WORKSPACE_PORT_TEST"] = "9090";
    try {
      const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    workspaceAccess:
      items:
        - label: Cursor
          kind: copy
          value: cursor --remote ssh-remote+\${SPUR_WORKSPACE_HOST_TEST} \${worktreePathShell}
        - label: Web IDE
          kind: link
          value: http://\${SPUR_WORKSPACE_HOST_TEST}:\${SPUR_WORKSPACE_PORT_TEST}/?folder=\${worktreePathUrl}
`);

      const config = loadConfig(configPath);

      expect(config.projects["backend"]?.workspaceAccess).toEqual({
        items: [
          {
            label: "Cursor",
            kind: "copy",
            value: `cursor --remote ssh-remote+100.80.107.19 ${WORKTREE_PATH_SHELL_TOKEN}`,
          },
          {
            label: "Web IDE",
            kind: "link",
            value: `http://100.80.107.19:9090/?folder=${WORKTREE_PATH_URL_TOKEN}`,
          },
        ],
      });
    } finally {
      delete process.env["SPUR_WORKSPACE_HOST_TEST"];
      delete process.env["SPUR_WORKSPACE_PORT_TEST"];
    }
  });

  it("reads bare env names for optional workspace access from project .env", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    workspaceAccess:
      items:
        - label: Cursor
          kind: copy
          value: cursor --remote ssh-remote+SPUR_SIDECAR_PUBLIC_HOST \${worktreePathShell}
        - label: Web IDE
          kind: link
          value: SPUR_VSCODE_WEB_URL/?folder=\${worktreePathUrl}
`);
    await writeProjectEnv(
      configPath,
      [
        "SPUR_SIDECAR_PUBLIC_HOST=100.80.107.19",
        "SPUR_VSCODE_WEB_URL=http://code.example.com:9090",
        "",
      ].join("\n"),
    );

    const config = loadConfig(configPath);

    expect(config.projects["backend"]?.workspaceAccess).toEqual({
      items: [
        {
          label: "Cursor",
          kind: "copy",
          value: `cursor --remote ssh-remote+100.80.107.19 ${WORKTREE_PATH_SHELL_TOKEN}`,
        },
        {
          label: "Web IDE",
          kind: "link",
          value: `http://code.example.com:9090/?folder=${WORKTREE_PATH_URL_TOKEN}`,
        },
      ],
    });
  });

  it("omits unresolved bare env names for optional workspace access", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    workspaceAccess:
      items:
        - label: Cursor
          kind: copy
          value: cursor --remote ssh-remote+SPUR_SIDECAR_PUBLIC_HOST \${worktreePathShell}
        - label: Web IDE
          kind: link
          value: SPUR_VSCODE_WEB_URL/?folder=\${worktreePathUrl}
`);

    const config = loadConfig(configPath);

    expect(config.projects["backend"]?.workspaceAccess).toBeUndefined();
  });

  it("omits unresolved optional workspace access entries", async () => {
    delete process.env["SPUR_WORKSPACE_HOST_MISSING"];
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    workspaceAccess:
      items:
        - label: Cursor
          kind: copy
          value: cursor --remote ssh-remote+\${SPUR_WORKSPACE_HOST_MISSING} \${worktreePathShell}
        - label: Web IDE
          kind: link
          value: http://\${SPUR_WORKSPACE_HOST_MISSING}:9090/?folder=\${worktreePathUrl}
`);

    const config = loadConfig(configPath);

    expect(config.projects["backend"]?.workspaceAccess).toBeUndefined();
  });

  it("requires workspace access items", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    workspaceAccess: {}
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.workspaceAccess.items must be an array",
    );
  });

  it("rejects invalid workspace access item kind", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    workspaceAccess:
      items:
        - label: Nope
          kind: shell
          value: echo hi
`);

    expect(() => loadConfig(configPath)).toThrow(
      'projects.backend.workspaceAccess.items[0].kind must be "copy" or "link"',
    );
  });

  it("omits only unresolved workspace access items", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    workspaceAccess:
      items:
        - label: Cursor
          kind: copy
          value: cursor --remote ssh-remote+SPUR_SIDECAR_PUBLIC_HOST \${worktreePathShell}
        - label: Stable docs
          kind: link
          value: https://example.com/docs
`);

    const config = loadConfig(configPath);

    expect(config.projects["backend"]?.workspaceAccess).toEqual({
      items: [{ label: "Stable docs", kind: "link", value: "https://example.com/docs" }],
    });
  });

  it("rejects invalid sidecar port ranges", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sidecars:
      dev:
        command: "pnpm dev"
        ports:
          http:
            env: SPUR_RESERVED_PORT_DEV
            start: 3100
            end: 3000
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.sidecars.dev.ports.http.end must be greater than or equal to projects.backend.sidecars.dev.ports.http.start",
    );
  });

  it("rejects sidecar port urls with explicit ports", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sidecars:
      dev:
        command: "pnpm dev"
        ports:
          http:
            env: SPUR_RESERVED_PORT_DEV
            start: 3000
            end: 3099
            url: http://host.example.com:9090
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.sidecars.dev.ports.http.url must not include an explicit port",
    );
  });

  it("accepts {port} subdomain token in sidecar port url", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sidecars:
      dev:
        command: "pnpm dev"
        ports:
          http:
            env: SPUR_RESERVED_PORT_DEV
            start: 3000
            end: 3099
            url: https://{port}.local.intelas.com
`);

    const config = loadConfig(configPath);

    expect(config.projects["backend"]?.sidecars["dev"]?.ports?.["http"]?.url).toBe(
      "https://{port}.local.intelas.com",
    );
  });

  it("strips trailing slash from {port} subdomain url", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sidecars:
      dev:
        command: "pnpm dev"
        ports:
          http:
            env: SPUR_RESERVED_PORT_DEV
            start: 3000
            end: 3099
            url: https://{port}.local.intelas.com/
`);

    const config = loadConfig(configPath);

    expect(config.projects["backend"]?.sidecars["dev"]?.ports?.["http"]?.url).toBe(
      "https://{port}.local.intelas.com",
    );
  });

  it("rejects {port} token combined with explicit port", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sidecars:
      dev:
        command: "pnpm dev"
        ports:
          http:
            env: SPUR_RESERVED_PORT_DEV
            start: 3000
            end: 3099
            url: https://{port}.local.intelas.com:9090
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.sidecars.dev.ports.http.url must not include an explicit port",
    );
  });

  it("rejects {port} token combined with path", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sidecars:
      dev:
        command: "pnpm dev"
        ports:
          http:
            env: SPUR_RESERVED_PORT_DEV
            start: 3000
            end: 3099
            url: https://{port}.local.intelas.com/app
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.sidecars.dev.ports.http.url must not include a path",
    );
  });

  it("rejects both devServer and sidecars", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    devServer:
      command: "pnpm dev"
    sidecars:
      dev:
        command: "pnpm dev"
`);

    expect(() => loadConfig(configPath)).toThrow('defines both "devServer" and "sidecars"');
  });

  it("returns empty sidecars when no sidecar or devServer key present", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
`);

    const config = loadConfig(configPath);

    expect(config.projects["backend"]?.sidecars).toEqual({});
  });

  it("rejects non-boolean project worktree values", async () => {
    const configPath = await writeConfig(`
projects:
  api:
    path: $REPO_PATH
    worktree: nope
`);

    expect(() => loadConfig(configPath)).toThrow("projects.api.worktree must be a boolean");
  });

  it("defaults restoreAfterReboot to false when unset", async () => {
    const configPath = await writeConfig(`
projects:
  api:
    path: $REPO_PATH
`);

    const config = loadConfig(configPath);

    expect(config.projects["api"]?.restoreAfterReboot).toBe(false);
  });

  it("parses explicit restoreAfterReboot true", async () => {
    const configPath = await writeConfig(`
projects:
  api:
    path: $REPO_PATH
    restoreAfterReboot: true
`);

    const config = loadConfig(configPath);

    expect(config.projects["api"]?.restoreAfterReboot).toBe(true);
  });

  it("rejects non-boolean restoreAfterReboot values", async () => {
    const configPath = await writeConfig(`
projects:
  api:
    path: $REPO_PATH
    restoreAfterReboot: yes
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.api.restoreAfterReboot must be a boolean",
    );
  });

  it("built-in sidecar is absent when unconfigured", async () => {
    const configPath = await writeConfig(`
projects:
  api:
    path: $REPO_PATH
`);

    const config = loadConfig(configPath);

    expect(config.projects["api"]?.sidecars).toEqual({});
  });

  it("parses a built-in sidecar entry without a command, filling code-only fields", async () => {
    const configPath = await writeConfig(`
projects:
  api:
    path: $REPO_PATH
    sidecars:
      playwright:
        autoStart: true
`);

    const config = loadConfig(configPath);
    const playwright = config.projects["api"]?.sidecars["playwright"];

    expect(playwright?.autoStart).toBe(true);
    expect(playwright?.agents).toEqual(["claude", "codex"]);
    expect(playwright?.mcp).toEqual({
      server: "playwright",
      portId: "http",
      path: "/mcp",
      clientHost: "localhost",
    });
    expect(playwright?.command).toContain("--headless");
  });

  it("defaults a built-in sidecar's autoStart to false when omitted", async () => {
    const configPath = await writeConfig(`
projects:
  api:
    path: $REPO_PATH
    sidecars:
      playwright: {}
`);

    const config = loadConfig(configPath);

    expect(config.projects["api"]?.sidecars["playwright"]?.autoStart).toBe(false);
  });

  it("rejects a non-built-in sidecar without a command", async () => {
    const configPath = await writeConfig(`
projects:
  api:
    path: $REPO_PATH
    sidecars:
      widget:
        autoStart: true
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.api.sidecars.widget.command must be a non-empty string",
    );
  });

  it("rejects dependsOn on a built-in sidecar", async () => {
    const configPath = await writeConfig(`
projects:
  api:
    path: $REPO_PATH
    sidecars:
      dev:
        command: pnpm dev
      playwright:
        autoStart: true
        dependsOn: [dev]
`);

    expect(() => loadConfig(configPath)).toThrow(
      'projects.api.sidecars.playwright is a built-in sidecar; only "autoStart" may be set here (got: dependsOn)',
    );
  });

  // startSidecarWithDependencies recurses over the raw project sidecars, so a
  // user sidecar depending on the built-in would start it for a cursor session
  // (and despite autoStart: false), bypassing the agent scope.
  it("rejects a user sidecar whose dependsOn points at a built-in sidecar", async () => {
    const configPath = await writeConfig(`
projects:
  api:
    path: $REPO_PATH
    sidecars:
      playwright:
        autoStart: false
      dev:
        command: pnpm dev
        autoStart: true
        dependsOn: [playwright]
`);

    expect(() => loadConfig(configPath)).toThrow(
      'projects.api.sidecars.dev.dependsOn must not reference the built-in sidecar "playwright"',
    );
  });

  // dependsOn is parsed only on the non-built-in path, so a malformed value on a
  // built-in still reports the informative built-in rejection rather than a
  // generic "must be an array of strings" type error.
  it("reports the built-in rejection for a malformed dependsOn on a built-in sidecar", async () => {
    const configPath = await writeConfig(`
projects:
  api:
    path: $REPO_PATH
    sidecars:
      playwright:
        autoStart: true
        dependsOn: nope
`);

    expect(() => loadConfig(configPath)).toThrow(
      'projects.api.sidecars.playwright is a built-in sidecar; only "autoStart" may be set here (got: dependsOn)',
    );
  });

  it("rejects a built-in sidecar entry that also carries command/env/ports/agents", async () => {
    const configPath = await writeConfig(`
projects:
  api:
    path: $REPO_PATH
    sidecars:
      playwright:
        autoStart: true
        command: pnpm exec playwright test
        env:
          MY_VAR: value
        ports:
          http:
            env: MY_PORT
            start: 9000
            end: 9010
        agents: [cursor]
`);

    expect(() => loadConfig(configPath)).toThrow(
      'projects.api.sidecars.playwright is a built-in sidecar; only "autoStart" may be set here (got: command, env, ports, agents)',
    );
  });

  it("does not resolve prototype-chain keys like 'constructor' as a built-in sidecar", async () => {
    const configPath = await writeConfig(`
projects:
  api:
    path: $REPO_PATH
    sidecars:
      constructor:
        autoStart: true
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.api.sidecars.constructor.command must be a non-empty string",
    );
  });

  it("parses projects.<id>.mcp.exclude", async () => {
    const configPath = await writeConfig(`
projects:
  api:
    path: $REPO_PATH
    mcp:
      exclude: [playwright, digitalocean]
`);

    const config = loadConfig(configPath);

    expect(config.projects["api"]?.mcp).toEqual({ exclude: ["playwright", "digitalocean"] });
  });

  it("leaves mcp unset when the project does not declare it", async () => {
    const configPath = await writeConfig(`
projects:
  api:
    path: $REPO_PATH
`);

    const config = loadConfig(configPath);

    expect(config.projects["api"]?.mcp).toBeUndefined();
  });

  it("defaults mcp.exclude to an empty list when mcp is present but empty", async () => {
    const configPath = await writeConfig(`
projects:
  api:
    path: $REPO_PATH
    mcp: {}
`);

    const config = loadConfig(configPath);

    expect(config.projects["api"]?.mcp).toEqual({ exclude: [] });
  });

  it("rejects unknown keys under projects.<id>.mcp", async () => {
    const configPath = await writeConfig(`
projects:
  api:
    path: $REPO_PATH
    mcp:
      inherit: false
      exclude: [playwright]
`);

    expect(() => loadConfig(configPath)).toThrow(
      'projects.api.mcp only supports "exclude" (got: inherit)',
    );
  });

  it("leaves closeout unset and parses projects.<id>.closeout", async () => {
    const absent = await writeConfig(`
projects:
  api:
    path: $REPO_PATH
`);
    expect(loadConfig(absent).projects["api"]?.closeout).toBeUndefined();

    const set = await writeConfig(`
projects:
  api:
    path: $REPO_PATH
    closeout:
      enabled: true
      include: ["work:**", "workspace:docs/**", "artifacts:agent-history-*"]
      maxBytes: 1024
      retentionDays: 30
`);
    expect(loadConfig(set).projects["api"]?.closeout).toEqual({
      enabled: true,
      include: ["work:**", "workspace:docs/**", "artifacts:agent-history-*"],
      maxBytes: 1024,
      retentionDays: 30,
    });
  });

  it.each([
    ["unknown key", "exclude: [a]", "projects.api.closeout only supports"],
    ["bad root", 'include: ["home:x"]', "projects.api.closeout.include[0]"],
    ["no root", 'include: ["x"]', "projects.api.closeout.include[0]"],
    ["dotdot", 'include: ["work:a/../b"]', "projects.api.closeout.include[0]"],
    ["absolute", 'include: ["work:/etc"]', "projects.api.closeout.include[0]"],
    ["dot segment", 'include: ["work:./x"]', "projects.api.closeout.include[0]"],
    ["empty segment", 'include: ["work:a//x"]', "projects.api.closeout.include[0]"],
    ["blank glob", 'include: ["work: "]', "projects.api.closeout.include[0]"],
    ["fractional maxBytes", "maxBytes: 1.5", "projects.api.closeout.maxBytes"],
    ["zero retention", "retentionDays: 0", "projects.api.closeout.retentionDays"],
  ])("rejects closeout %s", async (_name, line, message) => {
    const configPath = await writeConfig(`
projects:
  api:
    path: $REPO_PATH
    closeout:
      ${line}
`);
    expect(() => loadConfig(configPath)).toThrow(message);
  });

  it.each([
    ["@(report.md|notes.md)", ["report.md"]],
    ["+(report).md", ["report.md"]],
    ["!(private).md", ["report.md"]],
  ])("accepts closeout include %s and the archive selects it", async (glob, expected) => {
    const configPath = await writeConfig(`
projects:
  api:
    path: $REPO_PATH
    closeout:
      include: ["artifacts:${glob}"]
`);
    const include = loadConfig(configPath).projects["api"]?.closeout?.include ?? [];
    expect(include).toEqual([`artifacts:${glob}`]);
    const root = await createTempDir("spur-closeout-glob-");
    const artifacts = join(root, "artifacts");
    mkdirSync(artifacts, { recursive: true });
    for (const name of ["report.md", "private.md"]) writeFileSync(join(artifacts, name), name);
    const sessionDir = join(root, "sessions", "s1");
    mkdirSync(sessionDir, { recursive: true });
    const manifest = writeCloseoutArchive({
      sessionDir,
      sessionId: "s1",
      project: "api",
      completedAt: "2026-01-01T00:00:00.000Z",
      links: [],
      snapshotVersion: null,
      headSha: null,
      roots: { artifacts, work: null, workspace: null },
      include,
      maxBytes: 1000,
    });
    expect(manifest.files.map((file) => file.path)).toEqual(expected);
    expect(manifest.error).toBeUndefined();
  });

  it("leaves snapshots unset and parses projects.<id>.snapshots", async () => {
    const absent = await writeConfig(`
projects:
  api:
    path: $REPO_PATH
`);
    expect(loadConfig(absent).projects["api"]?.snapshots).toBeUndefined();

    const set = await writeConfig(`
projects:
  api:
    path: $REPO_PATH
    snapshots:
      maxBytes: 131072
      requireFinal: true
`);
    expect(loadConfig(set).projects["api"]?.snapshots).toEqual({
      maxBytes: 131072,
      requireFinal: true,
    });
  });

  it.each(["0", "1.5", "131073", "big"])("rejects snapshots.maxBytes %s", async (value) => {
    const configPath = await writeConfig(`
projects:
  api:
    path: $REPO_PATH
    snapshots:
      maxBytes: ${value}
`);
    expect(() => loadConfig(configPath)).toThrow("projects.api.snapshots.maxBytes");
  });

  it("parses snapshots.freshnessMinutes", async () => {
    const set = await writeConfig(`
projects:
  api:
    path: $REPO_PATH
    snapshots:
      freshnessMinutes: 15
`);
    expect(loadConfig(set).projects["api"]?.snapshots).toEqual({ freshnessMinutes: 15 });
  });

  it.each(["0", "1.5", "x"])("rejects snapshots.freshnessMinutes %s", async (value) => {
    const configPath = await writeConfig(`
projects:
  api:
    path: $REPO_PATH
    snapshots:
      freshnessMinutes: ${value}
`);
    expect(() => loadConfig(configPath)).toThrow("projects.api.snapshots.freshnessMinutes");
  });

  it("rejects unknown snapshots keys and a non-boolean requireFinal", async () => {
    const unknown = await writeConfig(`
projects:
  api:
    path: $REPO_PATH
    snapshots:
      retain: 3
`);
    expect(() => loadConfig(unknown)).toThrow(
      'projects.api.snapshots only supports "enabled", "maxBytes", "requireFinal" and "freshnessMinutes" (got: retain)',
    );
    const bad = await writeConfig(`
projects:
  api:
    path: $REPO_PATH
    snapshots:
      requireFinal: "yes"
`);
    expect(() => loadConfig(bad)).toThrow("projects.api.snapshots.requireFinal must be a boolean");
  });

  it("parses snapshots.enabled and rejects a non-boolean", async () => {
    const off = await writeConfig(`
projects:
  api:
    path: $REPO_PATH
    snapshots:
      enabled: false
`);
    expect(loadConfig(off).projects["api"]?.snapshots).toEqual({ enabled: false });
    const bad = await writeConfig(`
projects:
  api:
    path: $REPO_PATH
    snapshots:
      enabled: "no"
`);
    expect(() => loadConfig(bad)).toThrow("projects.api.snapshots.enabled must be a boolean");
  });

  it("rejects snapshots.enabled false with requireFinal true, naming both keys", async () => {
    const conflict = await writeConfig(`
projects:
  api:
    path: $REPO_PATH
    snapshots:
      enabled: false
      requireFinal: true
`);
    expect(() => loadConfig(conflict)).toThrow(
      "projects.api.snapshots.requireFinal cannot be true when projects.api.snapshots.enabled is false",
    );
  });

  it("accepts snapshots.enabled false with an explicit requireFinal false", async () => {
    const off = await writeConfig(`
projects:
  api:
    path: $REPO_PATH
    snapshots:
      enabled: false
      requireFinal: false
`);
    expect(loadConfig(off).projects["api"]?.snapshots).toEqual({
      enabled: false,
      requireFinal: false,
    });
  });

  it("rejects a non-array mcp.exclude", async () => {
    const configPath = await writeConfig(`
projects:
  api:
    path: $REPO_PATH
    mcp:
      exclude: playwright
`);

    expect(() => loadConfig(configPath)).toThrow("projects.api.mcp.exclude");
  });

  it("rejects non-string project preflight prompts", async () => {
    const configPath = await writeConfig(`
projects:
  api:
    path: $REPO_PATH
    preflight:
      prompt: true
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.api.preflight.prompt must be a non-empty string",
    );
  });

  it("finds spur.yml in the current directory when no config path is passed", async () => {
    delete process.env["SPUR_CONFIG"];
    const configPath = await writeNamedConfig(
      "spur.yml",
      `
projects:
  api:
    path: $REPO_PATH
`,
    );

    process.chdir(join(configPath, ".."));
    const canonicalConfigPath = await realpath(configPath);

    expect(resolveConfigPath()).toBe(canonicalConfigPath);
    expect(loadProjectConfig().configPath).toBe(canonicalConfigPath);
  });

  it("reports the candidate spur.yaml path when an explicit config file is missing", async () => {
    delete process.env["SPUR_CONFIG"];
    const dir = await createConfigSearchMissDir();
    tempDirs.push(dir);
    process.chdir(dir);
    const canonicalDir = await realpath(dir);

    expect(() => resolveConfigPath("spur.yaml")).toThrow(
      `Config file not found: ${join(canonicalDir, "spur.yaml")}`,
    );
  });

  it("checks project config overwrite guards only at the repo root", async () => {
    const dir = await createTempDir("spur-fast-config-boundary-");
    tempDirs.push(dir);
    const repoDir = join(dir, "repo");
    await mkdir(repoDir, { recursive: true });
    const parentConfigPath = join(dir, "spur.yaml");
    await writeFile(parentConfigPath, "projects: {}\n", "utf8");

    expect(findProjectConfigPathInDirectory(repoDir)).toBeUndefined();
    expect(findProjectConfigPath(repoDir)).toBe(parentConfigPath);

    await writeFile(join(repoDir, "spur.yaml"), "projects: {}\n", "utf8");

    expect(findProjectConfigPathInDirectory(repoDir)).toBe(join(repoDir, "spur.yaml"));
  });

  it("renders a minimal project config scaffold for the current repo", async () => {
    const dir = await createTempDir("spur-fast-doctor-");
    tempDirs.push(dir);

    const scaffold = createProjectConfigScaffold(join(dir, "My Repo"), "release");

    expect(scaffold.configPath).toBe(join(dir, "My Repo", "spur.yaml"));
    expect(scaffold.projectId).toBe("my-repo");
    expect(scaffold.sessionPrefix).toBe("my-repo");
    expect(scaffold.content).toBe(
      [
        "projects:",
        "  my-repo:",
        "    path: .",
        "    defaultBranch: release",
        "    sessionPrefix: my-repo",
        "",
      ].join("\n"),
    );
  });

  it("checks only the repo root when doctor looks for existing project config", async () => {
    const dir = await createTempDir("spur-fast-doctor-ancestor-");
    tempDirs.push(dir);
    const repoPath = join(dir, "repo");
    await mkdir(repoPath, { recursive: true });
    await writeFile(join(dir, "spur.yaml"), "projects: {}\n", "utf8");

    expect(findProjectConfigPathInDirectory(repoPath)).toBeUndefined();
  });

  it("inherits openai_compatible defaults into project mode without re-validating", async () => {
    const instancePath = await writeNamedConfig(
      "instance.yaml",
      `
voice:
  provider: openai_compatible
  model: whisper-large-v3-turbo
  baseUrl: https://api.groq.com/openai/v1
  apiKey: GROQ_API_KEY

projects:
  backend:
    path: $REPO_PATH
`,
    );
    const instance = loadConfig(instancePath);
    const projectPath = await writeNamedConfig(
      "project.yaml",
      `
projects:
  api:
    path: $REPO_PATH
`,
    );

    const project = loadProjectConfig(projectPath, instance);

    expect(project.voice).toEqual({
      provider: "openai_compatible",
      language: "auto",
      model: "whisper-large-v3-turbo",
      baseUrl: "https://api.groq.com/openai/v1",
      apiKey: "GROQ_API_KEY",
    });
  });

  it("writes a project config scaffold that parses as a normal local config", async () => {
    const dir = await createTempDir("spur-fast-doctor-write-");
    tempDirs.push(dir);
    const repoDir = join(dir, "repo");
    await mkdir(repoDir, { recursive: true });
    const scaffold = createProjectConfigScaffold(repoDir, "main");

    writeProjectConfigScaffold(scaffold);

    process.chdir(repoDir);
    const config = loadProjectConfig();

    expect(config.configPath).toBe(join(repoDir, "spur.yaml"));
    expect(config.projects["repo"]).toMatchObject({
      defaultBranch: "main",
      path: repoDir,
      sessionPrefix: "repo",
    });
  });

  it("parses rateLimitReactivation.afterHours in instance mode", async () => {
    const configPath = await writeConfig(`
rateLimitReactivation:
  afterHours: 6
projects:
  backend:
    path: $REPO_PATH
`);

    const config = loadConfig(configPath);

    expect(config.rateLimitReactivation).toEqual({ afterHours: 6 });
  });

  it("parses userActionLog in instance mode and defaults when absent", async () => {
    const withBlock = await writeConfig(`
userActionLog:
  hotBytes: 12345
  shardHotBytes: 678
  retainArchives: 3
projects:
  backend:
    path: $REPO_PATH
`);
    expect(loadConfig(withBlock).userActionLog).toEqual({
      hotBytes: 12345,
      shardHotBytes: 678,
      retainArchives: 3,
    });

    const absent = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
`);
    expect(loadConfig(absent).userActionLog?.retainArchives).toBe(5);
  });

  it("rejects a fractional userActionLog.retainArchives", async () => {
    const configPath = await writeConfig(`
userActionLog:
  retainArchives: 2.5
projects:
  backend:
    path: $REPO_PATH
`);
    expect(() => loadConfig(configPath)).toThrow(
      "userActionLog.retainArchives must be a positive integer",
    );
  });

  it("parses eventLog in instance mode and defaults when absent", async () => {
    const withBlock = await writeConfig(`
eventLog:
  hotBytes: 12345
  shardHotBytes: 678
  retainArchives: 3
  collapseWindowMs: 5000
projects:
  backend:
    path: $REPO_PATH
`);
    expect(loadConfig(withBlock).eventLog).toEqual({
      hotBytes: 12345,
      shardHotBytes: 678,
      retainArchives: 3,
      collapseWindowMs: 5000,
    });

    const absent = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
`);
    expect(loadConfig(absent).eventLog).toEqual({
      hotBytes: DEFAULT_EVENT_LOG_HOT_BYTES,
      shardHotBytes: DEFAULT_EVENT_LOG_SHARD_HOT_BYTES,
      retainArchives: DEFAULT_EVENT_LOG_RETAIN_ARCHIVES,
      collapseWindowMs: DEFAULT_EVENT_LOG_COLLAPSE_WINDOW_MS,
    });
  });

  it("accepts eventLog.collapseWindowMs of 0", async () => {
    const configPath = await writeConfig(`
eventLog:
  collapseWindowMs: 0
projects:
  backend:
    path: $REPO_PATH
`);
    expect(loadConfig(configPath).eventLog?.collapseWindowMs).toBe(0);
  });

  it("rejects a negative eventLog.collapseWindowMs", async () => {
    const configPath = await writeConfig(`
eventLog:
  collapseWindowMs: -1
projects:
  backend:
    path: $REPO_PATH
`);
    expect(() => loadConfig(configPath)).toThrow(
      "eventLog.collapseWindowMs must be a non-negative number",
    );
  });

  it("accepts rateLimitReactivation.afterHours of 0", async () => {
    const configPath = await writeConfig(`
rateLimitReactivation:
  afterHours: 0
projects:
  backend:
    path: $REPO_PATH
`);

    const config = loadConfig(configPath);

    expect(config.rateLimitReactivation).toEqual({ afterHours: 0 });
  });

  it("defaults rateLimitReactivation to afterHours 0 when absent", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
`);

    const config = loadConfig(configPath);

    expect(config.rateLimitReactivation).toEqual({ afterHours: 0 });
  });

  it("rejects negative rateLimitReactivation.afterHours", async () => {
    const configPath = await writeConfig(`
rateLimitReactivation:
  afterHours: -1
projects:
  backend:
    path: $REPO_PATH
`);

    expect(() => loadConfig(configPath)).toThrow(
      "rateLimitReactivation.afterHours must be a non-negative number",
    );
  });

  it("rejects non-number rateLimitReactivation.afterHours", async () => {
    const configPath = await writeConfig(`
rateLimitReactivation:
  afterHours: soon
projects:
  backend:
    path: $REPO_PATH
`);

    expect(() => loadConfig(configPath)).toThrow(
      "rateLimitReactivation.afterHours must be a non-negative number",
    );
  });

  it("ignores rateLimitReactivation in project mode", async () => {
    const configPath = await writeConfig(`
rateLimitReactivation:
  afterHours: 6
projects:
  backend:
    path: $REPO_PATH
`);

    const config = loadProjectConfig(configPath);

    expect(config.rateLimitReactivation).toEqual({ afterHours: 0 });
  });

  it("parses the authRotation toggle in instance mode", async () => {
    const configPath = await writeConfig(`
authRotation:
  autoRotateOnRateLimit: true
  cooldownMinutes: 30
  maxRotationsPerEpisode: 3
  switchAuth: true
projects:
  backend:
    path: $REPO_PATH
`);

    const config = loadConfig(configPath);

    expect(config.authRotation).toEqual({
      autoRotateOnRateLimit: true,
      cooldownMinutes: 30,
      maxRotationsPerEpisode: 3,
      switchAuth: true,
    });
  });

  it("defaults authRotation when absent", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
`);

    const config = loadConfig(configPath);

    expect(config.authRotation).toEqual({
      autoRotateOnRateLimit: true,
      cooldownMinutes: 60,
      maxRotationsPerEpisode: 2,
      switchAuth: false,
    });
  });

  it.each(["cooldownMinutes: 1.5", "maxRotationsPerEpisode: 0.5"])(
    "rejects fractional authRotation %s",
    async (line) => {
      const configPath = await writeConfig(`
authRotation:
  ${line}
projects:
  backend:
    path: $REPO_PATH
`);

      expect(() => loadConfig(configPath)).toThrow("must be a non-negative integer");
    },
  );

  it("parses a loopback authRotation.leaseUrl in instance mode only", async () => {
    const configPath = await writeConfig(`
authRotation:
  leaseUrl: http://127.0.0.1:4320
projects:
  backend:
    path: $REPO_PATH
`);

    expect(loadConfig(configPath).authRotation.leaseUrl).toBe("http://127.0.0.1:4320");
    expect(loadProjectConfig(configPath).authRotation).not.toHaveProperty("leaseUrl");
  });

  it.each([
    "https://127.0.0.1:4320",
    "http://localhost:4310",
    "http://100.1.2.3:4310",
    "http://127.0.0.1",
    "http://127.0.0.1:4310/api",
    "http://127.0.0.1:4310/?x=1",
    "ftp://127.0.0.1:4310",
    "not a url",
  ])("rejects authRotation.leaseUrl %s", async (leaseUrl) => {
    const configPath = await writeConfig(`
authRotation:
  leaseUrl: "${leaseUrl}"
projects:
  backend:
    path: $REPO_PATH
`);

    expect(() => loadConfig(configPath)).toThrow(
      "authRotation.leaseUrl must be http://127.0.0.1:<port>",
    );
  });

  it("ignores authRotation in project mode", async () => {
    const configPath = await writeConfig(`
authRotation:
  autoRotateOnRateLimit: true
  switchAuth: true
projects:
  backend:
    path: $REPO_PATH
`);

    const config = loadProjectConfig(configPath);

    expect(config.authRotation).toEqual({
      autoRotateOnRateLimit: true,
      cooldownMinutes: 60,
      maxRotationsPerEpisode: 2,
      switchAuth: false,
    });
  });

  it("parses diskRetention.warnFreeGb in instance mode", async () => {
    const configPath = await writeConfig(`
diskRetention:
  warnFreeGb: 25
projects:
  backend:
    path: $REPO_PATH
`);

    const config = loadConfig(configPath);

    expect(config.diskRetention).toEqual({ warnFreeGb: 25 });
  });

  it("defaults diskRetention.warnFreeGb to 10 when absent", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
`);

    const config = loadConfig(configPath);

    expect(config.diskRetention).toEqual({ warnFreeGb: 10 });
  });

  it("ignores diskRetention in project mode", async () => {
    const configPath = await writeConfig(`
diskRetention:
  warnFreeGb: 25
projects:
  backend:
    path: $REPO_PATH
`);

    const config = loadProjectConfig(configPath);

    expect(config.diskRetention).toEqual({ warnFreeGb: 10 });
  });

  it("rejects a negative diskRetention.warnFreeGb", async () => {
    const configPath = await writeConfig(`
diskRetention:
  warnFreeGb: -1
projects:
  backend:
    path: $REPO_PATH
`);

    expect(() => loadConfig(configPath)).toThrow(
      "diskRetention.warnFreeGb must be a non-negative number",
    );
  });

  it("parses admission.maxLiveSessions and memoryGuard in instance mode", async () => {
    const configPath = await writeConfig(`
admission:
  enabled: false
  maxLiveSessions: 5
  perSessionBytes: 1
  reserveFraction: 0.5
  memoryGuard:
    enforce: true
    minAvailableBytes: 1000
    minFreeSwapBytes: 500
projects:
  backend:
    path: $REPO_PATH
`);

    const config = loadConfig(configPath);

    expect(config.admission).toEqual({
      enabled: false,
      maxLiveSessions: 5,
      maxLiveSessionsSource: "config",
      perSessionBytes: 1,
      reserveFraction: 0.5,
      memoryGuard: {
        enforce: true,
        enforceFloors: true,
        shedEnabled: true,
        minAvailableBytes: 1000,
        minFreeSwapBytes: 500,
        admissionFloorBytes: deriveAdmissionFloorBytes(totalmem()),
        shedCriticalFloorBytes: deriveShedCriticalFloorBytes(totalmem()),
        restoreFloorBytes: deriveAdmissionFloorBytes(totalmem()) + 1,
        pressureSomeAvg10Refuse: 20,
        shedSwapUsedFraction: 0.9,
      },
    });
  });

  it.each([
    ["absent", ""],
    ["enabled only", "admission:\n  enabled: false"],
    ["memory guard only", "admission:\n  memoryGuard:\n    enforce: true"],
  ])("uses cap 100 from the default for %s admission sizing", async (_label, admission) => {
    const configPath = await writeConfig(`
${admission}
projects:
  backend:
    path: $REPO_PATH
`);

    const config = loadConfig(configPath);

    expect(config.admission.maxLiveSessions).toBe(100);
    expect(config.admission.maxLiveSessionsSource).toBe("default");
  });

  it.each([
    ["perSessionBytes", "  perSessionBytes: 1073741824", 1_073_741_824, 0.7],
    ["reserveFraction", "  reserveFraction: 0.5", 1_610_612_736, 0.5],
  ] as const)(
    "derives the cap when only %s is configured",
    async (_field, sizing, bytes, fraction) => {
      const configPath = await writeConfig(`
admission:
${sizing}
projects:
  backend:
    path: $REPO_PATH
`);

      const config = loadConfig(configPath);

      expect(config.admission.maxLiveSessions).toBe(
        deriveMaxLiveSessions(totalmem(), bytes, fraction),
      );
      expect(config.admission.maxLiveSessionsSource).toBe("derived");
    },
  );

  it("accepts admission.memoryGuard.minFreeSwapBytes and minAvailableBytes of 0", async () => {
    const configPath = await writeConfig(`
admission:
  memoryGuard:
    minAvailableBytes: 0
    minFreeSwapBytes: 0
projects:
  backend:
    path: $REPO_PATH
`);

    const config = loadConfig(configPath);

    expect(config.admission.memoryGuard.minAvailableBytes).toBe(0);
    expect(config.admission.memoryGuard.minFreeSwapBytes).toBe(0);
  });

  it("rejects a negative admission.memoryGuard.minFreeSwapBytes", async () => {
    const configPath = await writeConfig(`
admission:
  memoryGuard:
    minFreeSwapBytes: -1
projects:
  backend:
    path: $REPO_PATH
`);

    expect(() => loadConfig(configPath)).toThrow(
      "admission.memoryGuard.minFreeSwapBytes must be a non-negative number",
    );
  });

  it("rejects a negative admission.memoryGuard.minAvailableBytes", async () => {
    const configPath = await writeConfig(`
admission:
  memoryGuard:
    minAvailableBytes: -1
projects:
  backend:
    path: $REPO_PATH
`);

    expect(() => loadConfig(configPath)).toThrow(
      "admission.memoryGuard.minAvailableBytes must be a non-negative number",
    );
  });

  it("rejects admission.reserveFraction above 1", async () => {
    const configPath = await writeConfig(`
admission:
  reserveFraction: 1.5
projects:
  backend:
    path: $REPO_PATH
`);

    expect(() => loadConfig(configPath)).toThrow(
      "admission.reserveFraction must be a positive number no greater than 1",
    );
  });

  it("rejects admission.maxLiveSessions of 0", async () => {
    const configPath = await writeConfig(`
admission:
  maxLiveSessions: 0
projects:
  backend:
    path: $REPO_PATH
`);

    expect(() => loadConfig(configPath)).toThrow(
      "admission.maxLiveSessions must be a positive integer",
    );
  });

  it("rejects inverted memory shed and admission floors", async () => {
    const configPath = await writeConfig(`
admission:
  memoryGuard:
    admissionFloorBytes: 1000
    shedCriticalFloorBytes: 1000
projects:
  backend:
    path: $REPO_PATH
`);

    expect(() => loadConfig(configPath)).toThrow(
      "shedCriticalFloorBytes (1000) must be less than admissionFloorBytes (1000)",
    );
  });

  it("rejects PSI percentages outside 0 through 100", async () => {
    const configPath = await writeConfig(`
admission:
  memoryGuard:
    pressureSomeAvg10Refuse: 101
projects:
  backend:
    path: $REPO_PATH
`);

    expect(() => loadConfig(configPath)).toThrow(
      "admission.memoryGuard.pressureSomeAvg10Refuse must be a number from 0 to 100",
    );
  });

  it("ignores a project admission block before semantic parsing", async () => {
    const configPath = await writeConfig(`
admission:
  enabled: not-a-boolean
  maxLiveSessions: 0
projects:
  backend:
    path: $REPO_PATH
`);

    const config = loadProjectConfig(configPath);

    expect(config.admission.enabled).toBe(true);
    expect(config.admission.maxLiveSessions).toBe(100);
    expect(config.admission.maxLiveSessionsSource).toBe("default");
  });

  it("parses projects.<id>.maxLiveSessions in both instance and project mode", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    maxLiveSessions: 3
`);

    expect(loadConfig(configPath).projects["backend"]?.maxLiveSessions).toBe(3);
    expect(loadProjectConfig(configPath).projects["backend"]?.maxLiveSessions).toBe(3);
  });

  it("parses a positive projects.<id>.tokenBudget in both config modes", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    tokenBudget: 12000
`);

    expect(loadConfig(configPath).projects["backend"]?.tokenBudget).toBe(12000);
    expect(loadProjectConfig(configPath).projects["backend"]?.tokenBudget).toBe(12000);
  });

  it.each([0, -1, 1.5])("rejects projects.<id>.tokenBudget=%s", async (tokenBudget) => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    tokenBudget: ${tokenBudget}
`);
    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.tokenBudget must be a positive integer",
    );
  });

  it("parses projects.<id>.tokenBudgetWarnOnly in both config modes and defaults false", async () => {
    const enabledPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    tokenBudget: 12000
    tokenBudgetWarnOnly: true
`);
    expect(loadConfig(enabledPath).projects["backend"]?.tokenBudgetWarnOnly).toBe(true);
    expect(loadProjectConfig(enabledPath).projects["backend"]?.tokenBudgetWarnOnly).toBe(true);

    const defaultPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
`);
    expect(loadConfig(defaultPath).projects["backend"]?.tokenBudgetWarnOnly).toBe(false);
  });

  it("rejects a non-boolean projects.<id>.tokenBudgetWarnOnly", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    tokenBudgetWarnOnly: yes
`);
    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.tokenBudgetWarnOnly must be a boolean",
    );
  });

  it("defaults staleAfterMinutes to 12 hours when the config does not set it", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
`);

    const config = loadConfig(configPath);

    expect(config.staleAfterMinutes).toBe(720);
    expect(config.projects["backend"]?.staleAfterMinutes).toBeUndefined();
  });

  it("parses projects.<id>.staleAfterMinutes as a per-project override", async () => {
    const configPath = await writeConfig(`
staleAfterMinutes: 60
projects:
  backend:
    path: $REPO_PATH
    staleAfterMinutes: 15
`);

    const config = loadConfig(configPath);

    expect(config.staleAfterMinutes).toBe(60);
    expect(config.projects["backend"]?.staleAfterMinutes).toBe(15);
  });

  it("lets a project's staleAfterMinutes of 0 disable parking while the instance stays enabled", async () => {
    const configPath = await writeConfig(`
staleAfterMinutes: 60
projects:
  backend:
    path: $REPO_PATH
    staleAfterMinutes: 0
`);

    const config = loadConfig(configPath);

    expect(config.staleAfterMinutes).toBe(60);
    expect(config.projects["backend"]?.staleAfterMinutes).toBe(0);
  });

  it("rejects a negative projects.<id>.staleAfterMinutes", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    staleAfterMinutes: -1
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.staleAfterMinutes must be a non-negative number",
    );
  });
});

describe("deriveMaxLiveSessions", () => {
  it("derives 28 from 62 GiB at the default perSessionBytes/reserveFraction", () => {
    expect(deriveMaxLiveSessions(62 * 1024 ** 3, 1_610_612_736, 0.7)).toBe(28);
  });

  it("floors to 1 rather than 0 on a small host", () => {
    expect(deriveMaxLiveSessions(1024 ** 3, 1_610_612_736, 0.7)).toBe(1);
  });
});

describe("sessionGc", () => {
  it("defaults to disabled with the documented values when absent", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
`);

    const config = loadConfig(configPath);

    expect(config.sessionGc).toEqual({
      enabled: false,
      olderThanDays: 30,
      intervalMinutes: 360,
      maxGroupsPerSweep: 20,
      statuses: ["completed", "killed", "stopped"],
    });
  });

  it("parses sessionGc in instance mode", async () => {
    const configPath = await writeConfig(`
sessionGc:
  enabled: true
  olderThanDays: 14
  intervalMinutes: 120
  maxGroupsPerSweep: 5
  statuses: [completed, stopped]
projects:
  backend:
    path: $REPO_PATH
`);

    const config = loadConfig(configPath);

    expect(config.sessionGc).toEqual({
      enabled: true,
      olderThanDays: 14,
      intervalMinutes: 120,
      maxGroupsPerSweep: 5,
      statuses: ["completed", "stopped"],
    });
  });

  it("rejects a status outside the completed|killed|stopped allow-list", async () => {
    const configPath = await writeConfig(`
sessionGc:
  statuses: [running]
projects:
  backend:
    path: $REPO_PATH
`);

    expect(() => loadConfig(configPath)).toThrow(/sessionGc\.statuses/);
  });

  it("ignores sessionGc in project mode", async () => {
    const configPath = await writeConfig(`
sessionGc:
  enabled: true
projects:
  backend:
    path: $REPO_PATH
`);

    const config = loadProjectConfig(configPath);

    expect(config.sessionGc).toEqual({
      enabled: false,
      olderThanDays: 30,
      intervalMinutes: 360,
      maxGroupsPerSweep: 20,
      statuses: ["completed", "killed", "stopped"],
    });
  });
});

describe("artifactRetention", () => {
  const DEFAULTS = {
    enabled: false,
    olderThanDays: 30,
    intervalMinutes: 360,
    maxAnchorsPerSweep: 20,
    maxBytesPerSession: 2147483648,
    maxFilesPerSession: 500,
  };

  it("defaults to disabled with the documented values when absent", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
`);

    expect(loadConfig(configPath).artifactRetention).toEqual(DEFAULTS);
  });

  it("parses artifactRetention in instance mode", async () => {
    const configPath = await writeConfig(`
artifactRetention:
  enabled: true
  olderThanDays: 14
  intervalMinutes: 120
  maxAnchorsPerSweep: 5
  maxBytesPerSession: 1073741824
  maxFilesPerSession: 200
projects:
  backend:
    path: $REPO_PATH
`);

    expect(loadConfig(configPath).artifactRetention).toEqual({
      enabled: true,
      olderThanDays: 14,
      intervalMinutes: 120,
      maxAnchorsPerSweep: 5,
      maxBytesPerSession: 1073741824,
      maxFilesPerSession: 200,
    });
  });

  it("rejects a non-positive cap", async () => {
    const configPath = await writeConfig(`
artifactRetention:
  maxFilesPerSession: 0
projects:
  backend:
    path: $REPO_PATH
`);

    expect(() => loadConfig(configPath)).toThrow(/artifactRetention\.maxFilesPerSession/);
  });

  it("ignores artifactRetention in project mode", async () => {
    const configPath = await writeConfig(`
artifactRetention:
  enabled: true
projects:
  backend:
    path: $REPO_PATH
`);

    expect(loadProjectConfig(configPath).artifactRetention).toEqual(DEFAULTS);
  });
});

describe("runtimeRecovery", () => {
  it("defaults to enabled true when absent", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
`);

    expect(loadConfig(configPath).runtimeRecovery).toEqual({ enabled: true });
  });

  it("parses runtimeRecovery.enabled false in instance mode", async () => {
    const configPath = await writeConfig(`
runtimeRecovery:
  enabled: false
projects:
  backend:
    path: $REPO_PATH
`);

    expect(loadConfig(configPath).runtimeRecovery).toEqual({ enabled: false });
  });

  it("rejects a non-boolean runtimeRecovery.enabled", async () => {
    const configPath = await writeConfig(`
runtimeRecovery:
  enabled: "nope"
projects:
  backend:
    path: $REPO_PATH
`);

    expect(() => loadConfig(configPath)).toThrow(/runtimeRecovery\.enabled/);
  });

  it("ignores a project-level runtimeRecovery block", async () => {
    const configPath = await writeConfig(`
runtimeRecovery:
  enabled: false
projects:
  backend:
    path: $REPO_PATH
`);

    expect(loadProjectConfig(configPath).runtimeRecovery).toEqual({ enabled: true });
  });
});

describe("sidecarGc", () => {
  it("defaults to enabled true / 120 / 360 when absent (AC10)", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
`);

    const config = loadConfig(configPath);

    expect(config.sidecarGc).toEqual({
      enabled: true,
      idleTtlMinutes: 120,
      maxAgeWarnMinutes: 360,
    });
  });

  it("parses sidecarGc in instance mode", async () => {
    const configPath = await writeConfig(`
sidecarGc:
  enabled: false
  idleTtlMinutes: 240
  maxAgeWarnMinutes: 720
projects:
  backend:
    path: $REPO_PATH
`);

    const config = loadConfig(configPath);

    expect(config.sidecarGc).toEqual({
      enabled: false,
      idleTtlMinutes: 240,
      maxAgeWarnMinutes: 720,
    });
  });

  it("ignores a project-level sidecarGc block", async () => {
    const configPath = await writeConfig(`
sidecarGc:
  enabled: false
projects:
  backend:
    path: $REPO_PATH
`);

    const config = loadProjectConfig(configPath);

    expect(config.sidecarGc).toEqual({
      enabled: true,
      idleTtlMinutes: 120,
      maxAgeWarnMinutes: 360,
    });
  });

  it("reads a per-sidecar idleTtlMinutes override instead of silently dropping it (AC10)", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sidecars:
      front-local:
        command: "pnpm dev"
        idleTtlMinutes: 240
`);

    const config = loadConfig(configPath);

    expect(config.projects["backend"]?.sidecars["front-local"]).toEqual({
      command: "pnpm dev",
      autoStart: false,
      idleTtlMinutes: 240,
    });
  });

  it("still rejects idleTtlMinutes on a built-in sidecar (AC10)", async () => {
    const configPath = await writeConfig(`
projects:
  api:
    path: $REPO_PATH
    sidecars:
      playwright:
        idleTtlMinutes: 30
`);

    expect(() => loadConfig(configPath)).toThrow(
      'projects.api.sidecars.playwright is a built-in sidecar; only "autoStart" may be set here (got: idleTtlMinutes)',
    );
  });

  it("reads a per-sidecar stopCommand", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sidecars:
      front-local:
        command: "pnpm dev"
        stopCommand: "docker compose down"
`);

    const config = loadConfig(configPath);

    expect(config.projects["backend"]?.sidecars["front-local"]).toEqual({
      command: "pnpm dev",
      autoStart: false,
      stopCommand: "docker compose down",
    });
  });

  it("rejects an empty stopCommand", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sidecars:
      front-local:
        command: "pnpm dev"
        stopCommand: "  "
`);

    expect(() => loadConfig(configPath)).toThrow(
      "projects.backend.sidecars.front-local.stopCommand must be a non-empty string",
    );
  });

  it("still rejects stopCommand on a built-in sidecar", async () => {
    const configPath = await writeConfig(`
projects:
  api:
    path: $REPO_PATH
    sidecars:
      playwright:
        stopCommand: "true"
`);

    expect(() => loadConfig(configPath)).toThrow(
      'projects.api.sidecars.playwright is a built-in sidecar; only "autoStart" may be set here (got: stopCommand)',
    );
  });
});

describe("autoUpdate", () => {
  it("defaults to false when absent", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
`);

    const config = loadConfig(configPath);

    expect(config.autoUpdate).toBe(false);
  });

  it("parses autoUpdate: true in instance mode", async () => {
    const configPath = await writeConfig(`
autoUpdate: true
projects:
  backend:
    path: $REPO_PATH
`);

    const config = loadConfig(configPath);

    expect(config.autoUpdate).toBe(true);
  });

  it("parses autoUpdate: false in instance mode", async () => {
    const configPath = await writeConfig(`
autoUpdate: false
projects:
  backend:
    path: $REPO_PATH
`);

    const config = loadConfig(configPath);

    expect(config.autoUpdate).toBe(false);
  });

  it("throws on a non-boolean value", async () => {
    const configPath = await writeConfig(`
autoUpdate: "yes"
projects:
  backend:
    path: $REPO_PATH
`);

    expect(() => loadConfig(configPath)).toThrow("autoUpdate must be a boolean");
  });

  it("ignores a project-level autoUpdate key", async () => {
    const configPath = await writeConfig(`
autoUpdate: true
projects:
  backend:
    path: $REPO_PATH
`);

    const config = loadProjectConfig(configPath);

    expect(config.autoUpdate).toBe(false);
  });
});

describe("derive memory floors", () => {
  it("derives ordered defaults for the measured 62.789 GiB host", () => {
    const totalBytes = 67_418_697_728;
    const admission = deriveAdmissionFloorBytes(totalBytes);
    const critical = deriveShedCriticalFloorBytes(totalBytes);

    expect(admission).toBe(8_427_337_216);
    expect(critical).toBe(4_213_668_608);
    expect(critical).toBeLessThan(admission);
    expect(admission).toBeLessThan(admission + 1_610_612_736);
  });

  it("keeps floors ordered on a 1 GiB host", () => {
    const admission = deriveAdmissionFloorBytes(1024 ** 3);
    const critical = deriveShedCriticalFloorBytes(1024 ** 3);
    expect(critical).toBe(512 * 1024 ** 2);
    expect(admission).toBe(1024 ** 3);
    expect(critical).toBeLessThan(admission);
  });
});

describe("buildSidecarLinkUrl", () => {
  it("appends port with colon when template has no token", () => {
    expect(buildSidecarLinkUrl("https://host.example.com", 3000)).toBe(
      "https://host.example.com:3000",
    );
  });

  it("substitutes {port} token in subdomain", () => {
    expect(buildSidecarLinkUrl("https://{port}.local.intelas.com", 3045)).toBe(
      "https://3045.local.intelas.com",
    );
  });

  it("substitutes all {port} occurrences", () => {
    expect(buildSidecarLinkUrl("https://{port}.example.com/p/{port}", 7)).toBe(
      "https://7.example.com/p/7",
    );
  });
});

describe("loadInstanceConfigReadOnly", () => {
  it("reports absent without creating the file when no instance config exists", async () => {
    const dir = await createTempDir("spur-fast-instance-readonly-");
    tempDirs.push(dir);
    const configPath = join(dir, "config.yaml");

    expect(loadInstanceConfigReadOnly(configPath)).toEqual({ status: "absent" });
    expect(existsSync(configPath)).toBe(false);
  });

  it("reports invalid with the parse error for malformed YAML, without rewriting the file", async () => {
    const dir = await createTempDir("spur-fast-instance-readonly-");
    tempDirs.push(dir);
    const configPath = join(dir, "config.yaml");
    const malformed = "server:\n  host: 127.0.0.1\nprojects: [unclosed\n";
    await writeFile(configPath, malformed, "utf8");

    const result = loadInstanceConfigReadOnly(configPath);
    expect(result.status).toBe("invalid");
    if (result.status === "invalid") {
      expect(result.error.length).toBeGreaterThan(0);
    }
    expect(await readFile(configPath, "utf8")).toBe(malformed);
  });

  it("reports ok with a parsed AppConfig matching loadConfig's own parse for a valid file", async () => {
    const dir = await createTempDir("spur-fast-instance-readonly-");
    tempDirs.push(dir);
    const configPath = join(dir, "config.yaml");
    await writeFile(configPath, "server:\n  port: 5555\n", "utf8");

    const result = loadInstanceConfigReadOnly(configPath);
    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.config).toEqual(loadConfig(configPath));
    }
  });
});

describe("isSameInstanceConfigPath", () => {
  it("859/AC10: is true for the same path resolved two different ways", async () => {
    const dir = await createTempDir("spur-fast-same-config-path-");
    tempDirs.push(dir);
    const configPath = join(dir, "config.yaml");
    await writeFile(configPath, "server:\n  port: 5555\n", "utf8");
    const realDir = await realpath(dir);

    expect(isSameInstanceConfigPath(configPath, join(realDir, "config.yaml"))).toBe(true);
  });

  it("is false for two distinct, both-existing paths", async () => {
    const dir = await createTempDir("spur-fast-same-config-path-");
    tempDirs.push(dir);
    const a = join(dir, "a.yaml");
    const b = join(dir, "b.yaml");
    await writeFile(a, "server:\n  port: 5555\n", "utf8");
    await writeFile(b, "server:\n  port: 5556\n", "utf8");

    expect(isSameInstanceConfigPath(a, b)).toBe(false);
  });
});

describe("captured config text", () => {
  it("matches instance and project file loading with logical paths and running defaults", async () => {
    const instancePath = await writeConfig("server: {port: 44557}\nprojects: {}\n");
    const instance = loadConfig(instancePath);
    expect(parseConfigText(instancePath, await readFile(instancePath, "utf8"))).toEqual(instance);
    const projectPath = await writeConfig(
      "server: {port: 44558}\nprojects:\n  sample:\n    path: ./repo\n",
    );
    const text = await readFile(projectPath, "utf8");
    const fromFile = loadProjectConfig(projectPath, instance);
    expect(parseConfigText(projectPath, text, instance)).toEqual(fromFile);
    expect(fromFile.server.port).toBe(instance.server.port);
    await writeFile(projectPath, "invalid YAML: [");
    expect(parseConfigText(projectPath, text, instance)).toEqual(fromFile);
  });
});

describe("spur.yaml.reference", () => {
  it("parses via loadProjectConfig (the connect-time parse mode) and every declared key actually survives parsing", () => {
    const config = loadProjectConfig(resolveBootstrapConfigReferencePath());
    const project = config.projects["reference-project"];
    expect(project).toBeDefined();
    expect(Object.keys(project?.sidecars ?? {}).length).toBeGreaterThan(0);
    expect(Object.keys(project?.sources ?? {}).length).toBeGreaterThan(0);
    expect(Object.keys(project?.triggers ?? {}).length).toBeGreaterThan(0);
    expect(Object.keys(project?.modes ?? {}).length).toBeGreaterThan(0);
    expect(project?.branchNaming).toBeDefined();
    expect(project?.symlinks.length).toBeGreaterThan(0);
    expect(Object.keys(project?.sidecars ?? {})).not.toContain("playwright");

    // workspaceAccess must survive parsing with its item intact, not silently
    // drop to undefined because its template referenced an unresolved env var.
    expect(project?.workspaceAccess?.items).toHaveLength(1);
    expect(project?.workspaceAccess?.items[0]).toMatchObject({
      kind: "link",
      value: `https://vscode.example.dev/?folder=${WORKTREE_PATH_URL_TOKEN}`,
    });

    // The "api" sidecar's port carries its own reserved-port env var; the
    // sidecar-level env dict is dead weight for a value only known once a
    // session allocates the port, so it must not appear on the parsed config.
    expect(project?.sidecars["api"]).not.toHaveProperty("env");
    expect(project?.sidecars["api"]?.ports?.["api"]).toMatchObject({
      env: "SPUR_RESERVED_PORT_API",
      start: 4400,
      end: 4409,
    });
  });
});

describe("session-scoped project load", () => {
  const UNRESOLVED_SOURCE = `
projects:
  backend:
    path: $REPO_PATH
    sources:
      sentry-issues:
        type: sentry
        authToken: "\${SESSION_SCOPED_ABSENT_TOKEN}"
        org: acme
        project: web
    sidecars:
      ui:
        command: run-ui
        dependsOn: [daemon]
      daemon:
        command: run-daemon
`;

  it("strict project load rejects an unresolved source token", async () => {
    const configPath = await writeConfig(UNRESOLVED_SOURCE);

    expect(() => loadProjectConfig(configPath)).toThrow(
      "could not be resolved from the environment",
    );
  });

  it("session-scoped load ignores sources, triggers and backlog", async () => {
    const configPath = await writeConfig(UNRESOLVED_SOURCE);

    const project = loadProjectConfig(configPath, undefined, { sessionScoped: true }).projects[
      "backend"
    ];

    expect(project?.sidecars["ui"]?.dependsOn).toEqual(["daemon"]);
    expect(project?.sources).toEqual({});
    expect(project?.triggers).toEqual({});
    expect(project?.backlog).toEqual({});
  });

  it("session-scoped load rejects an invalid sidecar field", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sidecars:
      ui:
        command: run-ui
        autoStart: nope
`);

    expect(() => loadProjectConfig(configPath, undefined, { sessionScoped: true })).toThrow(
      /^projects\.backend\.sidecars\.ui\.autoStart/,
    );
  });

  it("session-scoped YAML error omits file text", async () => {
    const configPath = await writeConfig(`
projects:
  backend:
    path: $REPO_PATH
    sources:
      telegram:
        type: telegram
        token: sk-SECRET-ONE
        token: sk-SECRET-TWO
`);

    let message = "";
    try {
      loadProjectConfig(configPath, undefined, { sessionScoped: true });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }

    expect(message).toMatch(/^invalid YAML at line \d+, column \d+ \([A-Z_]+\)$/);
    expect(message).not.toContain("SECRET");
  });
});
