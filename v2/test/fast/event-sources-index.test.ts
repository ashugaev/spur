import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventBus } from "../../src/event-bus.js";

const logSpurEventMock = vi.fn();
const cronStartMock = vi.fn();
const jiraStartMock = vi.fn();
const webhookStartMock = vi.fn();

vi.mock("../../src/event-log.js", () => ({
  logSpurEvent: logSpurEventMock,
}));

vi.mock("../../src/event-sources/cron.js", () => ({
  cronSourceModule: {
    type: "cron",
    start: cronStartMock,
  },
}));

vi.mock("../../src/event-sources/jira.js", () => ({
  jiraSourceModule: {
    type: "jira",
    start: jiraStartMock,
  },
}));

vi.mock("../../src/event-sources/webhook.js", () => ({
  webhookSourceModule: {
    type: "webhook",
    start: webhookStartMock,
  },
}));

async function loadStartConfiguredSources() {
  return import("../../src/event-sources/index.js");
}

const MISSING_PATH = "/definitely/not/a/real/path/spur-vanished-project";

interface TestConfigProject {
  path: string;
  sources: Record<
    string,
    { type: string; query?: string; enabled?: boolean; runOnStart?: boolean }
  >;
}

function buildConfig(
  dataDir: string,
  projects: Record<string, TestConfigProject>,
): { dataDir: string; projects: Record<string, TestConfigProject>; ui: { port: number } } {
  return { dataDir, projects, ui: { port: 5555 } };
}

describe("startConfiguredSources", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "spur-event-sources-"));
    logSpurEventMock.mockReset();
    cronStartMock.mockReset();
    cronStartMock.mockResolvedValue({ stop: vi.fn() });
    jiraStartMock.mockReset();
    jiraStartMock.mockResolvedValue({ stop: vi.fn() });
    webhookStartMock.mockReset();
    webhookStartMock.mockResolvedValue({ stop: vi.fn() });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("starts only enabled cron sources and dispatches only their startup callbacks", async () => {
    const { startConfiguredSources } = await loadStartConfiguredSources();
    const runOnStart = vi.fn();
    cronStartMock.mockResolvedValue({ stop: vi.fn(), runOnStart });
    const controller = await startConfiguredSources({
      config: buildConfig(tmpDir, {
        api: {
          path: tmpDir,
          sources: {
            paused: { type: "cron", enabled: false, runOnStart: true },
            active: { type: "cron", enabled: true, runOnStart: true },
          },
        },
      }) as never,
      bus: new EventBus(),
      listSessions: vi.fn().mockResolvedValue([]),
      getSession: vi.fn().mockResolvedValue(null),
    });
    try {
      expect(cronStartMock).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ sourceId: "active" }),
      );
      expect(runOnStart).toHaveBeenCalledTimes(1);
    } finally {
      await controller.stop();
    }
  });

  it("refreshes receipt-backed source callback through absent, ready, stopped, replacement UI", async () => {
    const { publishIsolatedWebEndpoint } = await import("../../src/isolated-web-endpoint.js");
    const { startConfiguredSources } = await loadStartConfiguredSources();
    const configPath = join(tmpDir, "config.yaml");
    const filePath = join(tmpDir, "ui-endpoint.json");
    writeFileSync(configPath, "server: {port: 4321}\n");
    vi.stubEnv("SPUR_SESSION_TOOL_DIR", tmpDir);
    vi.stubEnv("SPUR_ISOLATED_CONFIG", configPath);
    vi.stubEnv("SPUR_ISOLATED_UI_ENDPOINT_FILE", filePath);
    const controller = await startConfiguredSources({
      config: buildConfig(tmpDir, {
        api: { path: tmpDir, sources: { nightly: { type: "cron" } } },
      }) as never,
      bus: new EventBus(),
      listSessions: vi.fn().mockResolvedValue([]),
      getSession: vi.fn().mockResolvedValue(null),
    });
    const deps = cronStartMock.mock.calls[0]?.[0] as {
      resolveWebBaseUrl(): Promise<string | null>;
    };
    expect(await deps.resolveWebBaseUrl()).toBeNull();
    await publishIsolatedWebEndpoint({ configPath, filePath, port: 5642, pid: process.pid });
    expect(await deps.resolveWebBaseUrl()).toBe("http://127.0.0.1:5642");
    writeFileSync(filePath, "{}");
    expect(await deps.resolveWebBaseUrl()).toBeNull();
    await publishIsolatedWebEndpoint({ configPath, filePath, port: 5643, pid: process.pid });
    expect(await deps.resolveWebBaseUrl()).toBe("http://127.0.0.1:5643");
    await controller.stop();
  });
  it("looks up cached bot identity by source and controller generation", async () => {
    const { startConfiguredSources } = await loadStartConfiguredSources();
    const identity = { id: 44, username: "testbot" };
    cronStartMock.mockResolvedValueOnce({ stop: vi.fn(), telegramBotIdentity: identity });
    const deps = {
      config: buildConfig(tmpDir, {
        api: { path: tmpDir, sources: { test: { type: "cron" } } },
      }) as never,
      bus: new EventBus(),
      listSessions: vi.fn().mockResolvedValue([]),
      getSession: vi.fn().mockResolvedValue(null),
    };
    const controller = await startConfiguredSources(deps);
    expect(controller.telegramBotIdentity("api", "test")).toEqual(identity);
    expect(controller.telegramBotIdentity("other", "test")).toBeNull();
    expect(controller.telegramBotIdentity("api", "missing")).toBeNull();
    await controller.stop();
    const replacement = await startConfiguredSources(deps);
    expect(replacement.telegramBotIdentity("api", "test")).toBeNull();
    await replacement.stop();
  });

  it("preserves cached successful production endpoint", async () => {
    const { startConfiguredSources } = await loadStartConfiguredSources();
    vi.stubEnv("SPUR_SESSION_TOOL_DIR", undefined);
    vi.stubEnv("SPUR_ISOLATED_UI_ENDPOINT_FILE", undefined);
    const config = buildConfig(tmpDir, {
      api: { path: tmpDir, sources: { nightly: { type: "cron" } } },
    });
    const controller = await startConfiguredSources({
      config: config as never,
      bus: new EventBus(),
      listSessions: vi.fn().mockResolvedValue([]),
      getSession: vi.fn().mockResolvedValue(null),
    });
    const deps = cronStartMock.mock.calls[0]?.[0] as {
      resolveWebBaseUrl(): Promise<string | null>;
    };
    expect(await deps.resolveWebBaseUrl()).toBe("http://127.0.0.1:5555");
    config.ui.port = 5678;
    expect(await deps.resolveWebBaseUrl()).toBe("http://127.0.0.1:5555");
    await controller.stop();
  });

  it("starts sources when project path exists", async () => {
    const { startConfiguredSources } = await loadStartConfiguredSources();
    const config = buildConfig(tmpDir, {
      api: {
        path: tmpDir,
        sources: { nightly: { type: "cron" } },
      },
    });

    const controller = await startConfiguredSources({
      config: config as never,
      bus: new EventBus(),
      listSessions: vi.fn().mockResolvedValue([]),
      getSession: vi.fn().mockResolvedValue(null),
    });

    expect(cronStartMock).toHaveBeenCalledTimes(1);
    const startedEvents = logSpurEventMock.mock.calls.filter(
      (call) => (call[1] as { event: string }).event === "source.started",
    );
    expect(startedEvents).toHaveLength(1);
    const missingEvents = logSpurEventMock.mock.calls.filter(
      (call) => (call[1] as { event: string }).event === "source.project_path_missing",
    );
    expect(missingEvents).toHaveLength(0);

    await controller.stop();
  });

  it.each([true, false])(
    "forwards source attachment preparation only when present: %s",
    async (present) => {
      const { startConfiguredSources } = await loadStartConfiguredSources();
      const prepareSessionMessage = vi.fn().mockResolvedValue("prepared text");
      const controller = await startConfiguredSources({
        config: buildConfig(tmpDir, {
          api: { path: tmpDir, sources: { nightly: { type: "cron" } } },
        }) as never,
        bus: new EventBus(),
        listSessions: vi.fn().mockResolvedValue([]),
        getSession: vi.fn().mockResolvedValue(null),
        ...(present ? { prepareSessionMessage } : {}),
      });
      const deps = cronStartMock.mock.calls[0]?.[0] as {
        prepareSessionMessage?: typeof prepareSessionMessage;
      };
      expect(deps.prepareSessionMessage).toBe(present ? prepareSessionMessage : undefined);
      await controller.stop();
    },
  );

  it("adds a unique occurrence id to each emitted source event", async () => {
    const { startConfiguredSources } = await loadStartConfiguredSources();
    const config = buildConfig(tmpDir, {
      api: {
        path: tmpDir,
        sources: { nightly: { type: "cron" } },
      },
    });
    const bus = new EventBus();
    const received: Array<{ occurrenceId?: string; name: string; data?: unknown }> = [];
    bus.subscribe((event) => received.push(event));

    const controller = await startConfiguredSources({
      config: config as never,
      bus,
      listSessions: vi.fn().mockResolvedValue([]),
      getSession: vi.fn().mockResolvedValue(null),
    });
    const startDeps = cronStartMock.mock.calls[0]?.[0] as
      | { emit(name: string, data?: unknown): void }
      | undefined;
    if (!startDeps) throw new Error("missing start deps");

    startDeps.emit("cron:tick", { run: 1 });
    startDeps.emit("cron:tick", { run: 2 });

    expect(received).toHaveLength(2);
    expect(received[0]?.occurrenceId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(received[1]?.occurrenceId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(received[0]?.occurrenceId).not.toBe(received[1]?.occurrenceId);
    expect(received).toEqual([
      expect.objectContaining({ name: "cron:tick", data: { run: 1 } }),
      expect.objectContaining({ name: "cron:tick", data: { run: 2 } }),
    ]);

    await controller.stop();
  });

  it("skips all sources when project path is missing", async () => {
    const { startConfiguredSources } = await loadStartConfiguredSources();
    const config = buildConfig(tmpDir, {
      api: {
        path: MISSING_PATH,
        sources: { nightly: { type: "cron" } },
      },
    });

    const controller = await startConfiguredSources({
      config: config as never,
      bus: new EventBus(),
      listSessions: vi.fn().mockResolvedValue([]),
      getSession: vi.fn().mockResolvedValue(null),
    });

    expect(cronStartMock).not.toHaveBeenCalled();
    const missingEvents = logSpurEventMock.mock.calls.filter(
      (call) => (call[1] as { event: string }).event === "source.project_path_missing",
    );
    expect(missingEvents).toHaveLength(1);
    const entry = missingEvents[0]?.[1] as {
      level: string;
      projectId: string;
      details: { path: string };
    };
    expect(entry.level).toBe("warn");
    expect(entry.projectId).toBe("api");
    expect(entry.details.path).toBe(MISSING_PATH);

    await expect(controller.stop()).resolves.toBeUndefined();
  });

  it("skips a jira source with no query (connection-only)", async () => {
    const { startConfiguredSources } = await loadStartConfiguredSources();
    const config = buildConfig(tmpDir, {
      api: {
        path: tmpDir,
        sources: { jira: { type: "jira" } },
      },
    });

    const controller = await startConfiguredSources({
      config: config as never,
      bus: new EventBus(),
      listSessions: vi.fn().mockResolvedValue([]),
      getSession: vi.fn().mockResolvedValue(null),
    });

    expect(jiraStartMock).not.toHaveBeenCalled();

    await controller.stop();
  });

  it("starts a jira source with a query as a poller", async () => {
    const { startConfiguredSources } = await loadStartConfiguredSources();
    const config = buildConfig(tmpDir, {
      api: {
        path: tmpDir,
        sources: { jira: { type: "jira", query: "project = WEBDEV" } },
      },
    });

    const controller = await startConfiguredSources({
      config: config as never,
      bus: new EventBus(),
      listSessions: vi.fn().mockResolvedValue([]),
      getSession: vi.fn().mockResolvedValue(null),
    });

    expect(jiraStartMock).toHaveBeenCalledTimes(1);

    await controller.stop();
  });

  it("skips only the vanished project in a mixed config", async () => {
    const { startConfiguredSources } = await loadStartConfiguredSources();
    const config = buildConfig(tmpDir, {
      api: {
        path: tmpDir,
        sources: { nightly: { type: "cron" } },
      },
      gone: {
        path: MISSING_PATH,
        sources: { nightly: { type: "cron" } },
      },
    });

    const controller = await startConfiguredSources({
      config: config as never,
      bus: new EventBus(),
      listSessions: vi.fn().mockResolvedValue([]),
      getSession: vi.fn().mockResolvedValue(null),
    });

    expect(cronStartMock).toHaveBeenCalledTimes(1);
    const missingEvents = logSpurEventMock.mock.calls.filter(
      (call) => (call[1] as { event: string }).event === "source.project_path_missing",
    );
    expect(missingEvents).toHaveLength(1);
    expect((missingEvents[0]?.[1] as { projectId: string }).projectId).toBe("gone");

    await controller.stop();
  });

  it("forwards listProjects into a source module's start deps", async () => {
    const { startConfiguredSources } = await loadStartConfiguredSources();
    const config = buildConfig(tmpDir, {
      api: {
        path: tmpDir,
        sources: { nightly: { type: "cron" } },
      },
    });
    const listProjects = vi.fn().mockResolvedValue([{ id: "api", name: "api" }]);

    const controller = await startConfiguredSources({
      config: config as never,
      bus: new EventBus(),
      listSessions: vi.fn().mockResolvedValue([]),
      getSession: vi.fn().mockResolvedValue(null),
      listProjects,
    });

    expect(cronStartMock).toHaveBeenCalledTimes(1);
    const startDeps = cronStartMock.mock.calls[0]?.[0] as { listProjects?: unknown };
    expect(startDeps.listProjects).toBe(listProjects);

    await controller.stop();
  });

  it("omits listProjects from a source module's start deps when not supplied", async () => {
    const { startConfiguredSources } = await loadStartConfiguredSources();
    const config = buildConfig(tmpDir, {
      api: {
        path: tmpDir,
        sources: { nightly: { type: "cron" } },
      },
    });

    const controller = await startConfiguredSources({
      config: config as never,
      bus: new EventBus(),
      listSessions: vi.fn().mockResolvedValue([]),
      getSession: vi.fn().mockResolvedValue(null),
    });

    const startDeps = cronStartMock.mock.calls[0]?.[0] as Record<string, unknown>;
    expect("listProjects" in startDeps).toBe(false);
    expect("workbench" in startDeps).toBe(false);

    await controller.stop();
  });

  it("forwards the same optional workbench capability to source modules", async () => {
    const { startConfiguredSources } = await loadStartConfiguredSources();
    const workbench = {
      launchOptions: vi.fn(),
      listSessions: vi.fn(),
      getSession: vi.fn(),
      restoreSession: vi.fn(),
      completeSession: vi.fn(),
      killSession: vi.fn(),
    };
    const controller = await startConfiguredSources({
      config: buildConfig(tmpDir, {
        api: { path: tmpDir, sources: { nightly: { type: "cron" } } },
      }) as never,
      bus: new EventBus(),
      listSessions: vi.fn().mockResolvedValue([]),
      getSession: vi.fn().mockResolvedValue(null),
      workbench,
    });
    expect(cronStartMock.mock.calls[0]?.[0].workbench).toBe(workbench);
    await controller.stop();
  });

  it("forwards runtime Telegram conversation assignment and unwatch", async () => {
    const { startConfiguredSources } = await loadStartConfiguredSources();
    const telegramConversations = { ensureTopic: vi.fn(), unwatch: vi.fn() };
    const controller = await startConfiguredSources({
      config: buildConfig(tmpDir, {
        api: { path: tmpDir, sources: { nightly: { type: "cron" } } },
      }) as never,
      bus: new EventBus(),
      listSessions: vi.fn().mockResolvedValue([]),
      getSession: vi.fn().mockResolvedValue(null),
      telegramConversations,
    });
    expect(cronStartMock.mock.calls[0]?.[0].telegramConversations).toBe(telegramConversations);
    await controller.stop();
  });

  it("forwards the by-id session lookup to source modules", async () => {
    const { startConfiguredSources } = await loadStartConfiguredSources();
    const getSession = vi.fn().mockResolvedValue(null);
    const controller = await startConfiguredSources({
      config: buildConfig(tmpDir, {
        api: { path: tmpDir, sources: { nightly: { type: "cron" } } },
      }) as never,
      bus: new EventBus(),
      listSessions: vi.fn().mockResolvedValue([]),
      getSession,
    });
    expect(cronStartMock.mock.calls[0]?.[0].getSession).toBe(getSession);
    await controller.stop();
  });

  it("registers webhook and stops earlier sources after a later start failure", async () => {
    const cronStop = vi.fn();
    cronStartMock.mockResolvedValue({ stop: cronStop });
    webhookStartMock.mockRejectedValue(new Error("bind failed"));
    const { startConfiguredSources } = await loadStartConfiguredSources();
    const config = buildConfig(tmpDir, {
      api: {
        path: tmpDir,
        sources: {
          nightly: { type: "cron" },
          incoming: { type: "webhook" },
        },
      },
    });

    await expect(
      startConfiguredSources({
        config: config as never,
        bus: new EventBus(),
        listSessions: vi.fn().mockResolvedValue([]),
        getSession: vi.fn().mockResolvedValue(null),
      }),
    ).rejects.toThrow("bind failed");

    expect(webhookStartMock).toHaveBeenCalledTimes(1);
    expect(cronStop).toHaveBeenCalledTimes(1);
  });

  it("aborts and stops every handle before awaiting a hung one", async () => {
    const { startConfiguredSources } = await loadStartConfiguredSources();
    const firstStop = vi.fn();
    cronStartMock
      .mockResolvedValueOnce({ stop: firstStop })
      .mockResolvedValueOnce({ stop: () => new Promise<void>(() => {}) });
    const controller = await startConfiguredSources({
      config: buildConfig(tmpDir, {
        api: {
          path: tmpDir,
          sources: { first: { type: "cron" }, second: { type: "cron" } },
        },
      }) as never,
      bus: new EventBus(),
      listSessions: vi.fn().mockResolvedValue([]),
      getSession: vi.fn().mockResolvedValue(null),
    });

    void controller.stop();
    await Promise.resolve();

    for (const [deps] of cronStartMock.mock.calls as [{ signal: AbortSignal }][]) {
      expect(deps.signal.aborted).toBe(true);
    }
    expect(firstStop).toHaveBeenCalledTimes(1);
  });
});

describe("spawnableProjects", () => {
  it("drops shepherd and unconfigured entries and preserves input order", async () => {
    const { spawnableProjects } = await loadStartConfiguredSources();
    const entries = [
      { id: "api", name: "API", configured: true, prefix: "api", path: "/api" },
      {
        id: "spur-shepherd",
        name: "Shepherd",
        configured: true,
        prefix: "shp",
        path: "/shepherd",
        kind: "shepherd" as const,
      },
      { id: "unconf", name: "Unconf", configured: false, prefix: "unc", path: "/unconf" },
      { id: "web", name: "Web", configured: true, prefix: "web", path: "/web" },
    ];

    expect(spawnableProjects(entries)).toEqual([
      { id: "api", name: "API" },
      { id: "web", name: "Web" },
    ]);
  });
});
