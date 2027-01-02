import { existsSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readEventLog } from "../../src/event-log.js";
import { loadConfig, loadProjectConfig } from "../../src/config.js";
import { EventBus } from "../../src/event-bus.js";
import { AutoPingService } from "../../src/auto-ping.js";
import { githubSourceModule } from "../../src/event-sources/github.js";
import { _resetGhPathCacheForTests, pollBudgetState } from "../../src/gh.js";
import {
  readGitHubCiHeads,
  readGitHubSourceSnapshot,
  readPendingSendBatches,
  readSession,
} from "../../src/metadata.js";
import { SessionService } from "../../src/session-service.js";
import { startConfiguredTriggers as startTriggerController } from "../../src/triggers.js";
import type { SessionRecord, SessionView, TodoProjection } from "../../src/types.js";
import { execFileAsync, findFreePort, pollUntil, sleep } from "../helpers/common.js";
import {
  captureTmuxPane,
  configureOwnedPushRemote,
  createRuntimeTestContext,
  isTmuxAvailable,
  killTmuxSession,
  killTmuxSessionsByPrefix,
  syncTmuxEnvironment,
  type RuntimeTestContext,
  waitForSourceBaseline,
} from "../helpers/runtime.js";

const tmuxOk = await isTmuxAvailable();

const activeContexts: Array<{
  context: RuntimeTestContext;
  daemonPid?: number;
  sessionPrefix: string;
}> = [];
let currentService: SessionService | undefined;
let restoreRuntimeEnv: (() => void) | undefined;

function startConfiguredTriggers(
  deps: Omit<Parameters<typeof startTriggerController>[0], "autoPing">,
): ReturnType<typeof startTriggerController> {
  const autoPing = new AutoPingService(deps.config.dataDir);
  const sessionService = Object.create(deps.sessionService) as Parameters<
    typeof startTriggerController
  >[0]["sessionService"];
  sessionService.deliver = async (sessionId, message, options) =>
    deps.sessionService.deliver(sessionId, message, {
      ...(options?.interrupt !== undefined ? { interrupt: options.interrupt } : {}),
    });
  const controller = startTriggerController({ ...deps, sessionService, autoPing });
  return {
    nudgeSession(sessionId: string): void {
      controller.nudgeSession(sessionId);
    },
    async stop(): Promise<void> {
      await controller.stop();
      autoPing.dispose();
    },
  };
}

function currentActiveContext(): (typeof activeContexts)[number] {
  const current = activeContexts.at(-1);
  if (!current) {
    throw new Error("Expected an active runtime context");
  }
  return current;
}

function popActiveContext(): (typeof activeContexts)[number] {
  const current = activeContexts.pop();
  if (!current) {
    throw new Error("Expected an active runtime context to clean up");
  }
  return current;
}

function countOccurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

function automationConfig(
  context: RuntimeTestContext,
  sessionPrefix: string,
  extraProjectYaml: string,
  extraRootYaml = "",
): string {
  return `server:
  host: 127.0.0.1
  port: ${context.port}
dataDir: ${context.dataDir}
worktreeDir: ${context.worktreeDir}
defaultAgent: claude
${extraRootYaml}projects:
  api:
    path: ${context.repoDir}
    defaultBranch: main
    sessionPrefix: ${sessionPrefix}
    symlinks:
      - .env
${extraProjectYaml}
`;
}

function runtimeEnv(context: RuntimeTestContext) {
  return {
    HOME: context.env.HOME,
    PATH: context.env.PATH,
    SPUR_TMUX_SOCKET_NAME: context.env.SPUR_TMUX_SOCKET_NAME,
    SPUR_CLAUDE_BIN: context.env.SPUR_CLAUDE_BIN,
    SPUR_CODEX_BIN: context.env.SPUR_CODEX_BIN,
    SPUR_SKIP_CODEX_SUBMIT_ACK: context.env.SPUR_SKIP_CODEX_SUBMIT_ACK,
    SPUR_FAKE_AGENT_LOG_DIR: context.agentLogDir,
    SPUR_FAKE_GH_STATE_FILE: context.ghStateFile,
    SPUR_IDLE_WAIT_BEFORE_FLUSH_MS: "0",
  };
}

async function syncAutomationTmuxEnvironment(context: RuntimeTestContext): Promise<void> {
  await configureOwnedPushRemote(context);
  await syncTmuxEnvironment(runtimeEnv(context));
}

async function withRuntimeEnv<T>(context: RuntimeTestContext, run: () => Promise<T>): Promise<T> {
  const originalEnv = {
    HOME: process.env.HOME,
    PATH: process.env.PATH,
    SPUR_TMUX_SOCKET_NAME: process.env.SPUR_TMUX_SOCKET_NAME,
    SPUR_CLAUDE_BIN: process.env.SPUR_CLAUDE_BIN,
    SPUR_CODEX_BIN: process.env.SPUR_CODEX_BIN,
    SPUR_SKIP_CODEX_SUBMIT_ACK: process.env.SPUR_SKIP_CODEX_SUBMIT_ACK,
    SPUR_FAKE_AGENT_LOG_DIR: process.env.SPUR_FAKE_AGENT_LOG_DIR,
    SPUR_FAKE_GH_STATE_FILE: process.env.SPUR_FAKE_GH_STATE_FILE,
    SPUR_IDLE_WAIT_BEFORE_FLUSH_MS: process.env.SPUR_IDLE_WAIT_BEFORE_FLUSH_MS,
  };
  _resetGhPathCacheForTests();
  Object.assign(process.env, runtimeEnv(context));
  let restored = false;
  const restore = () => {
    if (restored) return;
    restored = true;
    // Dispose before env restore so timers cannot fire inside the next env window.
    currentService?.dispose();
    currentService = undefined;
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) {
        Reflect.deleteProperty(process.env, key);
      } else {
        process.env[key] = value;
      }
    }
    _resetGhPathCacheForTests();
    if (restoreRuntimeEnv === restore) restoreRuntimeEnv = undefined;
  };
  restoreRuntimeEnv = restore;
  try {
    return await run();
  } finally {
    restore();
  }
}

describe.skipIf(!tmuxOk)("Spur automation (runtime)", () => {
  afterEach(async () => {
    restoreRuntimeEnv?.();
    while (activeContexts.length > 0) {
      const current = popActiveContext();
      if (current.daemonPid) {
        try {
          process.kill(current.daemonPid, "SIGTERM");
        } catch {
          // Already gone.
        }
      }
      await killTmuxSessionsByPrefix(current.sessionPrefix, current.context.tmuxSocketName);
      await current.context.cleanup();
    }
  });

  it("restores owned runtime environment without a stale finally changing the next window", async () => {
    const firstContext = await createRuntimeTestContext(await findFreePort());
    activeContexts.push({ context: firstContext, sessionPrefix: "rt-env-first" });
    const secondContext = await createRuntimeTestContext(await findFreePort());
    activeContexts.push({ context: secondContext, sessionPrefix: "rt-env-second" });
    const baseline = Object.fromEntries(
      Object.keys(runtimeEnv(firstContext)).map((key) => [key, process.env[key]]),
    );
    const firstService = Object.create(SessionService.prototype) as SessionService;
    const firstDispose = vi.spyOn(firstService, "dispose").mockImplementation(() => {});
    const secondService = Object.create(SessionService.prototype) as SessionService;
    const secondDispose = vi.spyOn(secondService, "dispose").mockImplementation(() => {});
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const first = withRuntimeEnv(firstContext, async () => {
      currentService = firstService;
      await firstGate;
    });
    restoreRuntimeEnv?.();
    expect(firstDispose).toHaveBeenCalledOnce();
    for (const [key, value] of Object.entries(baseline)) {
      expect(process.env[key]).toBe(value);
    }
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const second = withRuntimeEnv(secondContext, async () => {
      currentService = secondService;
      await secondGate;
    });
    const secondRestore = restoreRuntimeEnv;
    try {
      releaseFirst();
      await first;
      for (const [key, value] of Object.entries(runtimeEnv(secondContext))) {
        expect(process.env[key]).toBe(value);
      }
      expect(restoreRuntimeEnv).toBe(secondRestore);
      expect(currentService).toBe(secondService);
      expect(secondDispose).not.toHaveBeenCalled();
    } finally {
      releaseFirst();
      releaseSecond();
      await first;
      await second;
    }
    expect(secondDispose).toHaveBeenCalledOnce();
    expect(restoreRuntimeEnv).toBeUndefined();
    for (const [key, value] of Object.entries(baseline)) {
      expect(process.env[key]).toBe(value);
    }
  });

  it("restores owned runtime environment after a rejected callback", async () => {
    const context = await createRuntimeTestContext(await findFreePort());
    activeContexts.push({ context, sessionPrefix: "rt-env-rejected" });
    const baseline = Object.fromEntries(
      Object.keys(runtimeEnv(context)).map((key) => [key, process.env[key]]),
    );
    const failure = new Error("runtime callback rejected");
    await expect(
      withRuntimeEnv(context, async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(restoreRuntimeEnv).toBeUndefined();
    for (const [key, value] of Object.entries(baseline)) {
      expect(process.env[key]).toBe(value);
    }
  });

  it("spawns a normal Spur session when a cron runOnStart trigger fires", async () => {
    const port = await findFreePort();
    const context = await createRuntimeTestContext(port);
    const sessionPrefix = `rt-cron-${port}`;
    activeContexts.push({ context, sessionPrefix });
    await syncAutomationTmuxEnvironment(context);
    const configPath = await context.writeConfig(
      "cron.yaml",
      automationConfig(
        context,
        sessionPrefix,
        `    sources:
      morning:
        type: cron
        schedule: "* * * * *"
        runOnStart: true
    triggers:
      morning-spawn:
        source: morning
        event: cron:tick
        spawn:
          prompt: "Review the repo"
          steps:
            - "research"
            - "test"
`,
      ),
    );

    const daemon = await context.startDaemon(configPath);
    currentActiveContext().daemonPid = daemon.info.pid;

    const sessions = await pollUntil(
      async () =>
        JSON.parse(
          (await context.execCli(["--config", configPath, "list", "--json"])).stdout,
        ) as SessionView[],
      {
        timeoutMs: 20_000,
        accept: (value) => value.length === 1,
      },
    );
    const firstSession = sessions[0];
    if (!firstSession) {
      throw new Error("Expected GitHub automation test session");
    }

    const earlyPane = await pollUntil(async () => captureTmuxPane(firstSession.id), {
      timeoutMs: 15_000,
      accept: (value) => value.includes("[Spur step 1/2: research]"),
    });

    expect(sessions[0]?.project).toBe("api");
    expect(earlyPane).toContain("Review the repo");
    expect(earlyPane).toContain("[Spur step 1/2: research]");

    await sleep(5_000);
    const beforeCooldownPane = await captureTmuxPane(firstSession.id);
    expect(beforeCooldownPane).not.toContain("[Spur step 2/2: test]");

    const pane = await pollUntil(async () => captureTmuxPane(firstSession.id), {
      timeoutMs: 45_000,
      accept: (value) => value.includes("[Spur step 2/2: test]"),
    });
    expect(pane).toContain("[Spur step 2/2: test]");
    const cronEvents = await pollUntil(
      async () => readEventLog(context.dataDir).map((entry) => entry.event),
      {
        timeoutMs: 20_000,
        accept: (value) =>
          value.includes("source.started") &&
          value.includes("source.run_on_start") &&
          value.includes("source.event.emitted") &&
          value.includes("trigger.spawn.matched") &&
          value.includes("trigger.spawn.completed") &&
          value.includes("session.spawn.completed") &&
          value.includes("session.pipeline.step_sent"),
      },
    );
    expect(cronEvents).toEqual(
      expect.arrayContaining([
        "source.started",
        "source.run_on_start",
        "source.event.emitted",
        "trigger.spawn.matched",
        "trigger.spawn.completed",
        "session.spawn.completed",
        "session.pipeline.step_sent",
      ]),
    );
  });

  it("applies trigger spawn overrides when automation starts a shared workspace session", async () => {
    const port = await findFreePort();
    const context = await createRuntimeTestContext(port);
    const sessionPrefix = `rt-cron-shared-${port}`;
    activeContexts.push({ context, sessionPrefix });
    await syncAutomationTmuxEnvironment(context);
    const configPath = await context.writeConfig(
      "cron-shared.yaml",
      automationConfig(
        context,
        sessionPrefix,
        `    sources:
      morning:
        type: cron
        schedule: "* * * * *"
        runOnStart: true
    triggers:
      morning-spawn:
        source: morning
        event: cron:tick
        spawn:
          prompt: "cron shared prompt"
          overrides:
            worktree: false
`,
      ),
    );

    const daemon = await context.startDaemon(configPath);
    currentActiveContext().daemonPid = daemon.info.pid;

    const sessions = await pollUntil(
      async () =>
        JSON.parse(
          (await context.execCli(["--config", configPath, "list", "--json"])).stdout,
        ) as SessionView[],
      {
        timeoutMs: 20_000,
        accept: (value) => value.length === 1 && value[0]?.worktree === false,
      },
    );
    const firstSession = sessions[0];
    if (!firstSession) {
      throw new Error("Expected shared automation session");
    }

    expect(firstSession.worktreePath).toBe(context.repoDir);
    await pollUntil(async () => captureTmuxPane(firstSession.id), {
      timeoutMs: 15_000,
      accept: (value) => value.includes("cron shared prompt"),
    });
  });

  it("emits GitHub comment events when the source snapshot changes", async () => {
    const port = await findFreePort();
    const context = await createRuntimeTestContext(port);
    const sessionPrefix = `rt-gh-${port}`;
    activeContexts.push({ context, sessionPrefix });
    await syncAutomationTmuxEnvironment(context);
    const configPath = await context.writeConfig(
      "github.yaml",
      automationConfig(
        context,
        sessionPrefix,
        `    sources:
      pr-watch:
        type: github
        intervalMs: 1000
        runOnStart: false
    triggers:
      pr-watch-comment:
        source: pr-watch
        event: github:comment
        send:
          interrupt: false
`,
      ),
    );

    await context.writeGhState({
      prsByBranch: {
        "feature-runtime-gh": {
          number: 42,
          title: "Tighten runtime coverage",
          url: "https://github.com/acme/api/pull/42",
          repo: "acme/api",
          reviewDecision: null,
        },
      },
    });

    await withRuntimeEnv(context, async () => {
      const service = new SessionService(configPath, "2026-03-18T10:00:00.000Z");
      currentService = service;
      const session = await service.spawn({
        project: "api",
        agent: "claude",
        branch: "feature-runtime-gh",
        prompt: "initial github runtime prompt",
      });

      await pollUntil(async () => captureTmuxPane(session.id), {
        timeoutMs: 15_000,
        accept: (value) => value.includes("initial github runtime prompt"),
      });

      const events: Array<{ name: string; data?: unknown }> = [];
      const abortController = new AbortController();
      const handle = await githubSourceModule.start({
        sourceId: "pr-watch",
        projectId: "api",
        dataDir: context.dataDir,
        config: {
          type: "github",
          intervalMs: 1000,
          runOnStart: false,
          emitExisting: false,
        },
        emit(name, data) {
          events.push({ name, data });
        },
        signal: abortController.signal,
        logger: {
          warn: () => {},
        },
        resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
      });

      try {
        await waitForSourceBaseline(context, session.id);

        await context.writeGhState({
          prsByBranch: {
            "feature-runtime-gh": {
              number: 42,
              title: "Tighten runtime coverage",
              url: "https://github.com/acme/api/pull/42",
              repo: "acme/api",
              reviewDecision: null,
            },
          },
          commentsByPr: {
            "42": [
              {
                id: 1001,
                body: "Please rerun the focused runtime test.",
                html_url: "https://github.com/acme/api/pull/42#issuecomment-1001",
                user: {
                  login: "reviewer",
                },
              },
            ],
          },
        });

        const emittedEvent = await pollUntil(async () => events[0], {
          timeoutMs: 20_000,
          accept: (value) =>
            value?.name === "github:comment" &&
            Array.isArray((value.data as { signals?: unknown[] } | undefined)?.signals),
        });

        expect(emittedEvent?.name).toBe("github:comment");
        expect(emittedEvent?.data).toMatchObject({
          sessionId: session.id,
          prNumber: 42,
          signals: [
            expect.objectContaining({
              text: 'New PR comment from reviewer: "Please rerun the focused runtime test."',
            }),
          ],
        });
      } finally {
        abortController.abort();
        handle.stop();
      }
    });
  });

  it.for(["during acknowledgement", "before acknowledgement"] as const)(
    "persists a changed GitHub CI signal %s in an isolated runtime",
    { timeout: 120_000 },
    async (ordering, { signal }) => {
      console.info(`[GitHub acknowledgement: ${ordering}] setup`);
      const port = await findFreePort();
      const context = await createRuntimeTestContext(port);
      const sessionPrefix = `rt-gh-ack-${port}`;
      activeContexts.push({ context, sessionPrefix });
      await syncAutomationTmuxEnvironment(context);
      const daemonConfig = await context.writeConfig(
        "ack-daemon.yaml",
        automationConfig(context, sessionPrefix, "    sources: {}\n    triggers: {}\n"),
      );
      const triggerConfig = await context.writeConfig(
        "ack-trigger.yaml",
        automationConfig(
          context,
          sessionPrefix,
          `    sources:
      pr-watch:
        type: github
        intervalMs: 250
        runOnStart: false
    triggers:
      pr-watch-ci:
        source: pr-watch
        event: github:ci_failed
        send:
          interrupt: false
`,
        ),
      );
      const branch = "feature-runtime-ack";
      const pr = {
        number: 42,
        title: "Hold acknowledgement",
        url: "https://github.com/acme/api/pull/42",
        repo: "acme/api",
        reviewDecision: null,
      };
      const state = (checkName?: string) => ({
        prsByBranch: { [branch]: pr },
        checksByPr: { "42": checkName ? [{ name: checkName, state: "FAILURE" }] : [] },
      });
      await context.writeGhState(state());
      const daemon = await context.startDaemon(daemonConfig);
      currentActiveContext().daemonPid = daemon.info.pid;
      const session = JSON.parse(
        (
          await context.execCli([
            "--config",
            daemonConfig,
            "spawn",
            "api",
            "initial ack runtime prompt",
            "--agent",
            "claude",
            "--branch",
            branch,
            "--json",
          ])
        ).stdout,
      ) as SessionView;

      console.info(`[GitHub acknowledgement: ${ordering}] completed fixture ledger`);
      await pollUntil(() => context.fetchJson<TodoProjection>(`/sessions/${session.id}/todo`), {
        timeoutMs: 20_000,
        accept: (projection) =>
          projection.items.some(
            (item) => item.text === "Fixture step" && item.status === "completed",
          ),
        label: "fixture agent to complete startup ToDo item",
        signal,
      });

      await withRuntimeEnv(context, async () => {
        const service = new SessionService(triggerConfig, "2026-03-18T10:00:00.000Z");
        currentService = service;
        let release!: () => void;
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        const messages: string[] = [];
        const gatedService = Object.create(service) as SessionService;
        let releaseLookup!: () => void;
        const heldLookup = new Promise<void>((resolve) => {
          releaseLookup = resolve;
        });
        gatedService.get = async (sessionId) => {
          const view = await service.get(sessionId);
          if (ordering === "before acknowledgement") await heldLookup;
          return view;
        };
        gatedService.deliver = async (sessionId, message, options) => {
          messages.push(message);
          if (messages.length === 1) {
            await held; // Simulates submit-ack latency at the trigger's deliver boundary.
          }
          return service.deliver(sessionId, message, options);
        };
        const config = loadProjectConfig(triggerConfig, loadConfig(triggerConfig));
        const bus = new EventBus();
        const controller = startConfiguredTriggers({
          config,
          bus,
          sessionService: gatedService,
          logger: { warn: () => {} },
        });
        const abortController = new AbortController();
        const source = await githubSourceModule.start({
          sourceId: "pr-watch",
          projectId: "api",
          dataDir: context.dataDir,
          config: config.projects.api?.sources["pr-watch"] as never,
          emit(name, data) {
            bus.emit({
              name,
              data,
              projectId: "api",
              sourceId: "pr-watch",
              occurrenceId: randomUUID(),
            });
          },
          signal: abortController.signal,
          logger: { warn: () => {} },
          resolveWebBaseUrl: () => Promise.resolve(`http://127.0.0.1:${port}`),
        });
        const pending = () =>
          readPendingSendBatches(context.dataDir).get(`api:pr-watch-ci:${session.id}`);
        const signalText = () => {
          const batch = pending()?.batch;
          return batch?.kind === "review" ? batch.signals[0]?.text : undefined;
        };
        try {
          console.info(`[GitHub acknowledgement: ${ordering}] baseline`);
          await waitForSourceBaseline(context, session.id);
          console.info(`[GitHub acknowledgement: ${ordering}] waiting state`);
          await pollUntil(async () => (await service.get(session.id)).state, {
            timeoutMs: 20_000,
            accept: (value) => value === "waiting",
            label: "acknowledgement session waiting state",
            signal,
          });
          console.info(`[GitHub acknowledgement: ${ordering}] first persisted signal`);
          await context.writeGhState(state("first check"));
          await pollUntil(async () => signalText(), {
            timeoutMs: 15_000,
            accept: (text) => text?.includes("first check") === true,
            label: "first persisted GitHub signal",
            signal,
          });
          if (ordering === "before acknowledgement") {
            console.info(`[GitHub acknowledgement: ${ordering}] changed signal`);
            await context.writeGhState(state("second check"));
            await pollUntil(async () => signalText(), {
              timeoutMs: 15_000,
              accept: (text) => text?.includes("second check") === true,
              label: "changed GitHub signal before acknowledgement",
              signal,
            });
            releaseLookup();
          }
          console.info(`[GitHub acknowledgement: ${ordering}] first delivery`);
          await pollUntil(async () => messages.length, {
            timeoutMs: 45_000,
            accept: (count) => count > 0,
            label: "first GitHub signal delivery",
            signal,
          });
          const claimId = pending()?.claim?.claimId;
          expect(claimId).toBeDefined();
          if (ordering === "during acknowledgement") {
            console.info(`[GitHub acknowledgement: ${ordering}] changed signal`);
            await context.writeGhState(state("second check"));
            await pollUntil(async () => signalText(), {
              timeoutMs: 15_000,
              accept: (text) => text?.includes("second check") === true,
              label: "changed GitHub signal during acknowledgement",
              signal,
            });
            expect(pending()?.claim?.claimId).toBe(claimId);
            expect(messages[0]).toContain("first check");
            expect(messages[0]).not.toContain("second check");
          } else {
            expect(messages[0]).toContain("second check");
          }
          expect(messages).toHaveLength(1);
          release();
          if (ordering === "during acknowledgement") {
            console.info(`[GitHub acknowledgement: ${ordering}] second delivery`);
            await pollUntil(async () => messages.length, {
              timeoutMs: 20_000,
              accept: (count) => count === 2,
              label: "second GitHub signal delivery",
              signal,
            });
            expect(messages[1]).toContain("second check");
          } else {
            // The delivered ci_failed item leaves the batch: no reminder copy stays queued.
            await pollUntil(async () => pending(), {
              timeoutMs: 10_000,
              accept: (batch) => batch === undefined,
              label: "delivered GitHub signal batch drained",
              signal,
            });
            await sleep(2_000);
            expect(messages).toHaveLength(1);
          }
        } finally {
          releaseLookup();
          release();
          abortController.abort();
          source.stop();
          console.info(`[GitHub acknowledgement: ${ordering}] controller drain`);
          await controller.stop();
          console.info(`[GitHub acknowledgement: ${ordering}] drained`);
        }
      });
    },
  );

  it.each(["claude", "codex"] as const)(
    "delivers github:ci_failed to a live %s session through the trigger pipeline",
    async (agent) => {
      const port = await findFreePort();
      const context = await createRuntimeTestContext(port);
      const sessionPrefix = `rt-gh-ci-${agent}-${port}`;
      activeContexts.push({ context, sessionPrefix });
      await syncAutomationTmuxEnvironment(context);
      const configPath = await context.writeConfig(
        `github-ci-${agent}.yaml`,
        automationConfig(
          context,
          sessionPrefix,
          `    sources:
      pr-watch:
        type: github
        intervalMs: 1000
        runOnStart: false
    triggers:
      pr-watch-ci-failed:
        source: pr-watch
        event: github:ci_failed
        send:
          interrupt: true
          prompt: "Run $manager and $github. Check failing CI on the active PR, fix it, rerun relevant checks, then push."
`,
        ),
      );

      await context.writeGhState({
        prsByBranch: {
          "feature-runtime-ci": {
            number: 42,
            title: "Keep CI green",
            url: "https://github.com/acme/api/pull/42",
            repo: "acme/api",
            reviewDecision: null,
          },
        },
      });

      await withRuntimeEnv(context, async () => {
        const service = new SessionService(configPath, "2026-03-18T10:00:00.000Z");
        currentService = service;
        const session = await service.spawn({
          project: "api",
          agent,
          branch: "feature-runtime-ci",
          prompt: "initial github ci runtime prompt",
        });

        await pollUntil(async () => captureTmuxPane(session.id), {
          timeoutMs: 15_000,
          accept: (value) => value.includes("initial github ci runtime prompt"),
        });

        const config = loadProjectConfig(configPath, loadConfig(configPath));
        const bus = new EventBus();
        const controller = startConfiguredTriggers({
          config,
          bus,
          sessionService: service,
          logger: {
            warn: () => {},
          },
        });
        const abortController = new AbortController();
        const handle = await githubSourceModule.start({
          sourceId: "pr-watch",
          projectId: "api",
          dataDir: context.dataDir,
          config: config.projects["api"]?.sources["pr-watch"] as never,
          emit(name, data) {
            bus.emit({
              name,
              occurrenceId: randomUUID(),
              projectId: "api",
              sourceId: "pr-watch",
              data,
            });
          },
          signal: abortController.signal,
          logger: {
            warn: () => {},
          },
          resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
        });

        try {
          await waitForSourceBaseline(context, session.id);
          await context.writeGhState({
            prsByBranch: {
              "feature-runtime-ci": {
                number: 42,
                title: "Keep CI green",
                url: "https://github.com/acme/api/pull/42",
                repo: "acme/api",
                reviewDecision: null,
              },
            },
            checksByPr: {
              "42": [
                {
                  name: "test suite",
                  state: "FAILURE",
                },
              ],
            },
          });

          const pane = await pollUntil(async () => captureTmuxPane(session.id), {
            timeoutMs: 20_000,
            accept: (value) => value.includes("CI is failing: test suite."),
          });
          const normalizedPane = pane.replaceAll(/\s+/g, " ");

          expect(pane).toContain('GitHub updates on PR #42 "Keep CI green":');
          expect(pane).toContain("CI is failing: test suite.");
          expect(normalizedPane).toContain(
            "Run $manager and $github. Check failing CI on the active PR",
          );
          expect(pane).not.toContain(
            "Inspect the failing checks, fix them, and rerun the relevant validation.",
          );
          const ciEvents = await pollUntil(
            async () => readEventLog(context.dataDir).map((entry) => entry.event),
            {
              timeoutMs: 20_000,
              accept: (value) =>
                value.includes("trigger.send.queued") &&
                value.includes("trigger.send.delivered") &&
                value.includes("session.message.sent"),
            },
          );
          expect(ciEvents).toEqual(
            expect.arrayContaining([
              "trigger.send.queued",
              "trigger.send.delivered",
              "session.message.sent",
            ]),
          );
          if (agent === "codex") {
            expect(ciEvents).not.toContain("session.submit.timeout");
          }
        } finally {
          abortController.abort();
          handle.stop();
          await controller.stop();
        }
      });
    },
  );

  it.each(["ci_failed", "comment"] as const)("stale teardown retains GitHub %s", async (signal) => {
    const port = await findFreePort();
    const context = await createRuntimeTestContext(port);
    const sessionPrefix = `rt-gh-stale-${port}`;
    activeContexts.push({ context, sessionPrefix });
    await syncAutomationTmuxEnvironment(context);
    const configPath = await context.writeConfig(
      "github-stale.yaml",
      automationConfig(
        context,
        sessionPrefix,
        `    sources:
      pr-watch:
        type: github
        intervalMs: 3600000
        runOnStart: true
        emitExisting: true
    triggers:
      pr-watch-ci-failed:
        source: pr-watch
        event: github:${signal}
        send:
          interrupt: false
`,
        "staleAfterMinutes: 0.001\n",
      ),
    );
    await context.writeGhState({
      prsByBranch: {
        "feature-runtime-stale": {
          number: 42,
          title: "Wake stale runtime",
          url: "https://github.com/acme/api/pull/42",
          repo: "acme/api",
          reviewDecision: null,
        },
      },
    });

    await withRuntimeEnv(context, async () => {
      const service = new SessionService(configPath, "2026-03-18T10:00:00.000Z");
      currentService = service;
      const getSpy = vi.spyOn(service, "get");
      let releaseTeardown!: () => void;
      const teardownBarrier = new Promise<void>((resolve) => {
        releaseTeardown = resolve;
      });
      let teardownStarted = false;
      const internals = service as unknown as {
        teardownSessionSidecars(session: SessionRecord): Promise<void>;
        parkStaleSession(view: Pick<SessionView, "id">): Promise<void>;
      };
      const park = internals.parkStaleSession.bind(service);
      // Exercise one park/wake cycle; the fractional timeout must not park
      // the recovered fixture again while its delivery is being asserted.
      const parkSpy = vi.spyOn(internals, "parkStaleSession").mockResolvedValue(undefined);
      const teardown = internals.teardownSessionSidecars.bind(service);
      const teardownSpy = vi
        .spyOn(internals, "teardownSessionSidecars")
        .mockImplementationOnce(async (record) => {
          await teardown(record);
          teardownStarted = true;
          await teardownBarrier;
        });
      const session = await service.spawn({
        project: "api",
        agent: "claude",
        branch: "feature-runtime-stale",
        prompt: "initial stale runtime prompt",
      });
      await pollUntil(async () => captureTmuxPane(session.id), {
        timeoutMs: 15_000,
        accept: (value) => value.includes("initial stale runtime prompt"),
      });
      // Finish independent PR discovery before the source's one-shot poll.
      // A source snapshot does not bind the workspace PR.
      const bound = await pollUntil(async () => readSession(context.dataDir, session.id), {
        timeoutMs: 15_000,
        accept: (value) => value?.pr?.number === 42,
      });
      expect(bound?.pr).toMatchObject({ number: 42, repo: "acme/api" });

      const config = loadProjectConfig(configPath, loadConfig(configPath));
      const bus = new EventBus();
      const controller = startConfiguredTriggers({
        config,
        bus,
        sessionService: service,
        logger: { warn: () => {} },
      });
      const abortController = new AbortController();
      const sourceWarnings: string[] = [];
      const handle = await githubSourceModule.start({
        sourceId: "pr-watch",
        projectId: "api",
        dataDir: context.dataDir,
        config: config.projects["api"]?.sources["pr-watch"] as never,
        emit(name, data) {
          bus.emit({
            name,
            occurrenceId: randomUUID(),
            projectId: "api",
            sourceId: "pr-watch",
            data,
          });
        },
        signal: abortController.signal,
        logger: { warn: (message) => sourceWarnings.push(message) },
        resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
      });

      try {
        expect(handle.runOnStart).toBeTypeOf("function");
        handle.runOnStart?.();
        const snapshotPath = join(
          context.dataDir,
          "source-state",
          "github",
          "api",
          "pr-watch",
          `${session.id}.json`,
        );
        await pollUntil(async () => existsSync(snapshotPath), {
          timeoutMs: 15_000,
          accept: Boolean,
        });
        parkSpy.mockImplementationOnce(park);
        await pollUntil(async () => teardownStarted, {
          timeoutMs: 20_000,
          accept: (value) => value,
        });
        const held = await service.get(session.id);
        expect(held).toMatchObject({ status: "running", state: "stopped", runtimeAlive: false });
        const nativeSessionId = readSession(context.dataDir, session.id)?.agentSessionId;
        expect(nativeSessionId).toBeTruthy();

        await context.writeGhState({
          prsByBranch: {
            "feature-runtime-stale": {
              number: 42,
              title: "Wake stale runtime",
              url: "https://github.com/acme/api/pull/42",
              repo: "acme/api",
              reviewDecision: null,
            },
          },
          ...(signal === "ci_failed"
            ? { checksByPr: { "42": [{ name: "stale runtime", state: "FAILURE" }] } }
            : {
                commentsByPr: {
                  "42": [
                    { id: 1001, body: "Wake stale teardown once.", user: { login: "reviewer" } },
                  ],
                },
              }),
        });

        handle.runOnStart?.();
        await pollUntil(
          async () => ({
            pending: readPendingSendBatches(context.dataDir).size,
            sessionStatus: readSession(context.dataDir, session.id)?.status,
            sessionPrNumber: readSession(context.dataDir, session.id)?.pr?.number,
            snapshot: readFileSync(snapshotPath, "utf8"),
            budget: pollBudgetState(),
            warnings: sourceWarnings,
            events: readEventLog(context.dataDir).filter((entry) =>
              /^(source|trigger)\./.test(entry.event),
            ),
          }),
          { timeoutMs: 15_000, accept: (value) => value.pending === 1 },
        );
        const readsBeforeFlush = getSpy.mock.calls.length;
        await pollUntil(async () => getSpy.mock.calls.length, {
          timeoutMs: 8_000,
          accept: (value) => value > readsBeforeFlush,
        });
        await getSpy.mock.results.at(-1)?.value;
        expect(readPendingSendBatches(context.dataDir).size).toBe(1);
        const heldBatch = [...readPendingSendBatches(context.dataDir).values()][0];
        expect(heldBatch?.claim).toBeUndefined();
        expect(heldBatch?.retryAccounting?.every((entry) => entry.deliveryAttempts === 0)).toBe(
          true,
        );
        expect(
          readEventLog(context.dataDir).filter((entry) => entry.event === "trigger.send.delivered"),
        ).toHaveLength(0);
        expect(
          readEventLog(context.dataDir).filter((entry) => entry.event === "trigger.send.dropped"),
        ).toHaveLength(0);
        releaseTeardown();
        const parked = await pollUntil(async () => readSession(context.dataDir, session.id), {
          timeoutMs: 10_000,
          accept: (value) => value?.stopReason === "stale_timeout",
        });
        expect(parked?.status).toBe("stopped");
        const message =
          signal === "ci_failed" ? "CI is failing: stale runtime." : "Wake stale teardown once.";
        const pane = await pollUntil(async () => captureTmuxPane(session.id), {
          timeoutMs: 25_000,
          accept: (value) => value.includes(message),
        });
        expect(pane).toContain(message);
        const recovered = await service.get(session.id);
        expect(recovered.status).toBe("running");
        expect(recovered.id).toBe(session.id);
        expect(readSession(context.dataDir, session.id)?.agentSessionId).toBe(nativeSessionId);
        expect(recovered).not.toHaveProperty("stopReason");
        const lifecycleEvents = await pollUntil(
          async () => readEventLog(context.dataDir).map((entry) => entry.event),
          {
            timeoutMs: 10_000,
            accept: (events) =>
              events.includes("trigger.send.delivered") && events.includes("session.message.sent"),
          },
        );
        expect(lifecycleEvents).toEqual(
          expect.arrayContaining([
            "session.stale.parked",
            "trigger.send.queued",
            "trigger.send.delivered",
            "session.message.sent",
          ]),
        );
        // A delivered item leaves the batch; ci_failed keeps no reminder entry.
        await pollUntil(async () => readPendingSendBatches(context.dataDir).size, {
          timeoutMs: 5_000,
          accept: (size) => size === 0,
        });
        if (signal === "comment") {
          await killTmuxSession(session.id, context.tmuxSocketName);
          const closed = await pollUntil(async () => service.get(session.id), {
            timeoutMs: 10_000,
            accept: (value) => value.status === "stopped",
          });
          expect(closed.state).toBe("stopped");
          expect(closed).toHaveProperty("stopReason", "runtime_lost");
          bus.emit({
            name: "github:comment",
            occurrenceId: randomUUID(),
            projectId: "api",
            sourceId: "pr-watch",
            data: {
              sessionId: session.id,
              repo: "acme/api",
              prUrl: "https://github.com/acme/api/pull/42",
              prNumber: 42,
              prTitle: "Wake stale runtime",
              signals: [{ key: "comment:1002", kind: "comment", text: "Closed session update." }],
            },
          });
          await pollUntil(async () => readEventLog(context.dataDir), {
            timeoutMs: 8_000,
            accept: (events) => events.some((entry) => entry.event === "trigger.send.dropped"),
          });
          expect(readPendingSendBatches(context.dataDir).size).toBe(0);
        }
        await sleep(5_500);
        expect(
          readEventLog(context.dataDir).filter((entry) => entry.event === "trigger.send.delivered"),
        ).toHaveLength(1);
      } finally {
        releaseTeardown();
        teardownSpy.mockRestore();
        getSpy.mockRestore();
        parkSpy.mockRestore();
        abortController.abort();
        handle.stop();
        await controller.stop();
        service.dispose();
        currentService = undefined;
      }
    });
  });

  it("delivers github:ci_passed once to the PR owner", async () => {
    const port = await findFreePort();
    const context = await createRuntimeTestContext(port);
    const sessionPrefix = `rt-gh-green-${port}`;
    activeContexts.push({ context, sessionPrefix });
    await syncAutomationTmuxEnvironment(context);
    const prompt =
      "CI is green on the current head. Re-read base MERGE AUTHORITY and, if approvals and consent are current, arm auto-merge.";
    const configPath = await context.writeConfig(
      "github-ci-passed.yaml",
      automationConfig(
        context,
        sessionPrefix,
        `    sources:
      pr-watch:
        type: github
        intervalMs: 3600000
    triggers:
      gh-ci-passed:
        source: pr-watch
        event: github:ci_passed
        send:
          prompt: ${JSON.stringify(prompt)}
`,
      ),
    );
    const branch = "feature-runtime-ci-passed";
    const pr = {
      number: 42,
      title: "Keep CI green",
      url: "https://github.com/acme/api/pull/42",
      headRefOid: "a".repeat(40),
      baseRefName: "main",
      baseRefOid: "b".repeat(40),
      testMergeCommitOid: "c".repeat(40),
    };
    const ghState = (state: string) => ({
      prsByBranch: { [branch]: pr },
      requiredChecks: ["Quality"],
      checksByTestMergePr: { "42": [{ name: "Quality", state }] },
    });
    await context.writeGhState(ghState("PENDING"));

    await withRuntimeEnv(context, async () => {
      const service = new SessionService(configPath, "2026-03-18T10:00:00.000Z");
      currentService = service;
      const session = await service.spawn({
        project: "api",
        agent: "claude",
        branch,
        prompt: "Wait for required CI",
      });
      await service.updateSlots(session.id, { links: [{ label: "pr", url: pr.url }] });
      await pollUntil(async () => (await service.get(session.id)).state, {
        timeoutMs: 20_000,
        accept: (value) => value === "waiting",
      });

      const config = loadProjectConfig(configPath, loadConfig(configPath));
      const sourceConfig = config.projects.api?.sources["pr-watch"];
      if (sourceConfig?.type !== "github") throw new Error("Expected GitHub source");
      const bus = new EventBus();
      const autoPing = new AutoPingService(config.dataDir);
      const deliver = service.deliver.bind(service);
      const permitted = vi.fn<(allowed: boolean) => void>();
      const observed = vi.fn<(stage: "input-started" | "accepted") => void>();
      const delivery = vi.spyOn(service, "deliver").mockImplementation((id, message, options) =>
        deliver(id, message, {
          ...options,
          allowDelivery: () => {
            const allowed = options?.allowDelivery?.() === true;
            permitted(allowed);
            return allowed;
          },
          observeDelivery: (stage) => {
            observed(stage);
            options?.observeDelivery?.(stage);
          },
        }),
      );
      const controller = startTriggerController({
        config,
        bus,
        sessionService: service,
        autoPing,
        logger: { warn: () => {} },
      });
      const emit = vi.fn((name: string, data?: unknown) => {
        bus.emit({
          name,
          data,
          projectId: "api",
          sourceId: "pr-watch",
          occurrenceId: randomUUID(),
        });
      });
      const poll = async (finished?: () => boolean) => {
        const handle = await githubSourceModule.start({
          sourceId: "pr-watch",
          projectId: "api",
          dataDir: context.dataDir,
          config: sourceConfig,
          githubCiPassedRoutes: ["gh-ci-passed"],
          emit,
          signal: new AbortController().signal,
          logger: {},
          resolveWebBaseUrl: async () => null,
        });
        try {
          if (finished)
            await pollUntil(async () => finished(), {
              timeoutMs: 10_000,
              accept: Boolean,
            });
        } finally {
          await handle.stop();
        }
      };
      const wakes = () => emit.mock.calls.filter(([name]) => name === "github:ci_passed");
      const deliveries = () =>
        readEventLog(context.dataDir).filter(
          (entry) =>
            entry.event === "trigger.send.delivered" &&
            entry.sessionId === session.id &&
            entry.triggerId === "gh-ci-passed",
        );
      const heads = () => [...readGitHubCiHeads(context.dataDir, "api", "pr-watch").values()];
      try {
        await poll(() => heads().length === 1);
        expect(heads()).toEqual([null]);
        await context.writeGhState(ghState("SUCCESS"));
        await poll(() => wakes().length > 0);
        const pane = await pollUntil(
          async () => (await captureTmuxPane(session.id)).replaceAll(/\s+/g, " "),
          { timeoutMs: 20_000, accept: (value) => value.includes(prompt) },
        );
        expect(pane).toContain("Required CI checks passed.");
        await pollUntil(async () => deliveries(), {
          timeoutMs: 10_000,
          accept: (entries) => entries.length > 0,
        });
        expect(heads()).toEqual([expect.objectContaining({ routes: [] })]);

        // A newly observed comment proves the repeated green poll actually ran.
        await context.writeGhState({
          ...ghState("SUCCESS"),
          commentsByPr: { "42": [{ id: 1, body: "Still green", user: { login: "reviewer" } }] },
        });
        await poll();
        expect(emit.mock.calls.some(([name]) => name === "github:comment")).toBe(true);
        expect(wakes()).toHaveLength(1);
        expect(wakes()[0]?.[1]).toMatchObject({ sessionId: session.id });
        expect(deliveries()).toHaveLength(1);
        expect(delivery).toHaveBeenCalledTimes(1);
        expect(permitted.mock.calls).toContainEqual([true]);
        expect(observed.mock.calls).toEqual([["input-started"], ["accepted"]]);
        expect(countOccurrences(await context.readAgentLog(session.id), prompt)).toBe(1);
      } finally {
        await controller.stop();
        autoPing.dispose();
        delivery.mockRestore();
      }
    });
  });

  it("keeps github:ci_failed bound to the persisted PR after the worktree branch drifts", async () => {
    const port = await findFreePort();
    const context = await createRuntimeTestContext(port);
    const sessionPrefix = `rt-gh-ci-drift-${port}`;
    activeContexts.push({ context, sessionPrefix });
    await syncAutomationTmuxEnvironment(context);
    const configPath = await context.writeConfig(
      "github-ci-drift.yaml",
      automationConfig(
        context,
        sessionPrefix,
        `    sources:
      pr-watch:
        type: github
        intervalMs: 1000
        runOnStart: false
    triggers:
      pr-watch-ci-failed:
        source: pr-watch
        event: github:ci_failed
        send:
          interrupt: true
          prompt: "Run $manager and $github. Check failing CI on the active PR, fix it, rerun relevant checks, then push."
`,
      ),
    );

    await context.writeGhState({
      prsByBranch: {
        "feature-runtime-ci": {
          number: 42,
          title: "Keep CI green",
          url: "https://github.com/acme/api/pull/42",
          repo: "acme/api",
          reviewDecision: null,
        },
      },
      prsByNumber: {
        "42": {
          number: 42,
          title: "Keep CI green",
          url: "https://github.com/acme/api/pull/42",
          repo: "acme/api",
          reviewDecision: null,
        },
      },
    });

    await withRuntimeEnv(context, async () => {
      const service = new SessionService(configPath, "2026-03-18T10:00:00.000Z");
      currentService = service;
      const session = await service.spawn({
        project: "api",
        agent: "claude",
        branch: "feature-runtime-ci",
        prompt: "initial github ci runtime prompt",
      });

      await pollUntil(async () => captureTmuxPane(session.id), {
        timeoutMs: 15_000,
        accept: (value) => value.includes("initial github ci runtime prompt"),
      });

      const config = loadProjectConfig(configPath, loadConfig(configPath));
      const bus = new EventBus();
      const controller = startConfiguredTriggers({
        config,
        bus,
        sessionService: service,
        logger: {
          warn: () => {},
        },
      });
      const abortController = new AbortController();
      const handle = await githubSourceModule.start({
        sourceId: "pr-watch",
        projectId: "api",
        dataDir: context.dataDir,
        config: config.projects["api"]?.sources["pr-watch"] as never,
        emit(name, data) {
          bus.emit({
            name,
            occurrenceId: randomUUID(),
            projectId: "api",
            sourceId: "pr-watch",
            data,
          });
        },
        signal: abortController.signal,
        logger: {
          warn: () => {},
        },
        resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
      });

      try {
        const sessionPath = join(context.dataDir, "sessions", "api", `${session.id}.json`);
        await pollUntil(
          async () =>
            JSON.parse(readFileSync(sessionPath, "utf-8")) as { pr?: { number?: number } },
          {
            timeoutMs: 20_000,
            accept: (value) => value.pr?.number === 42,
          },
        );
        await waitForSourceBaseline(context, session.id);

        await execFileAsync("git", ["-C", session.worktreePath, "switch", "-c", "feature-drifted"]);

        await context.writeGhState({
          prsByBranch: {},
          prsByNumber: {
            "42": {
              number: 42,
              title: "Keep CI green",
              url: "https://github.com/acme/api/pull/42",
              headRefName: "feature-runtime-ci",
              repo: "acme/api",
              reviewDecision: null,
            },
          },
          checksByPr: {
            "42": [
              {
                name: "test suite",
                state: "FAILURE",
              },
            ],
          },
        });

        const pane = await pollUntil(async () => captureTmuxPane(session.id), {
          timeoutMs: 20_000,
          accept: (value) => value.includes("CI is failing: test suite."),
        });

        expect(pane).toContain('GitHub updates on PR #42 "Keep CI green":');
        expect(pane).toContain("CI is failing: test suite.");
      } finally {
        abortController.abort();
        handle.stop();
        await controller.stop();
      }
    });
  });

  it("suppresses foreign same-name fork fixes and emits owned fixes through an isolated source poll", async () => {
    const port = await findFreePort();
    const context = await createRuntimeTestContext(port);
    const sessionPrefix = `rt-gh-fork-owner-${port}`;
    activeContexts.push({ context, sessionPrefix });
    await syncAutomationTmuxEnvironment(context);
    await execFileAsync(
      "git",
      ["config", "remote.upstream.pushurl", "https://github.com/owned/api.git"],
      { cwd: context.repoDir },
    );
    const configPath = await context.writeConfig(
      "github-fork-owner.yaml",
      automationConfig(
        context,
        sessionPrefix,
        `    sources:
      pr-watch:
        type: github
        intervalMs: 250
        runOnStart: false
    triggers: {}
`,
      ),
    );
    const branch = "feature-runtime-fork-owner";
    const fakePrState = (headRepository: string) => ({
      prsByBranch: {
        [branch]: {
          number: 42,
          title: "Check fork ownership",
          url: "https://github.com/acme/api/pull/42",
          repo: "acme/api",
          headRefName: branch,
          headRepository,
          reviewDecision: "CHANGES_REQUESTED",
          mergeable: "CONFLICTING",
          mergeStateStatus: "DIRTY",
        },
      },
      checksByPr: { "42": [{ name: "fork check", state: "FAILURE" }] },
      commentsByPr: {
        "42": [{ id: 7001, body: "Reviewer feedback", user: { login: "reviewer" } }],
      },
    });
    await context.writeGhState(fakePrState("foreign/api"));

    await withRuntimeEnv(context, async () => {
      const service = new SessionService(configPath, "2026-03-18T10:00:00.000Z");
      currentService = service;
      const session = await service.spawn({
        project: "api",
        agent: "claude",
        branch,
        prompt: "initial fork ownership runtime prompt",
      });
      const sessionPath = join(context.dataDir, "sessions", "api", `${session.id}.json`);
      await pollUntil(
        async () => JSON.parse(readFileSync(sessionPath, "utf8")) as { pr?: { number?: number } },
        { timeoutMs: 20_000, accept: (value) => value.pr?.number === 42 },
      );
      const { stdout: pushRef } = await execFileAsync(
        "git",
        ["for-each-ref", "--format=%(refname)\t%(push:remotename)", `refs/heads/${branch}`],
        { cwd: session.worktreePath },
      );
      expect(pushRef.trim()).toBe(`refs/heads/${branch}\tupstream`);
      const { stdout: pushUrl } = await execFileAsync(
        "git",
        ["remote", "get-url", "--push", "--all", "upstream"],
        { cwd: session.worktreePath },
      );
      expect(pushUrl.trim()).toBe("https://github.com/owned/api.git");

      const events: Array<{ name: string; data?: unknown }> = [];
      const abortController = new AbortController();
      const handle = await githubSourceModule.start({
        sourceId: "pr-watch",
        projectId: "api",
        dataDir: context.dataDir,
        config: {
          type: "github",
          intervalMs: 250,
          runOnStart: false,
          emitExisting: false,
        },
        emit(name, data) {
          events.push({ name, data });
        },
        signal: abortController.signal,
        logger: { warn: () => {} },
        resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
      });

      try {
        const snapshot = () =>
          readGitHubSourceSnapshot(context.dataDir, "api", "pr-watch", session.id);
        const foreign = await pollUntil(async () => snapshot(), {
          timeoutMs: 20_000,
          accept: (value) => value?.signals.has("comment:7001") === true,
        });
        if (!foreign) throw new Error("missing foreign PR snapshot");
        expect(foreign.prNumber).toBe(42);
        for (const key of ["changes_requested", "ci_failed", "merge_conflict"]) {
          expect(foreign.signals.has(key), key).toBe(false);
        }
        expect(
          events.some((event) =>
            ["github:changes_requested", "github:ci_failed", "github:merge_conflict"].includes(
              event.name,
            ),
          ),
        ).toBe(false);

        await context.writeGhState(fakePrState("owned/api"));
        const owned = await pollUntil(async () => snapshot(), {
          timeoutMs: 20_000,
          accept: (value) =>
            value !== null &&
            ["changes_requested", "ci_failed", "merge_conflict"].every((key) =>
              value.signals.has(key),
            ),
        });
        if (!owned) throw new Error("missing owned PR snapshot");
        expect(owned.signals.has("comment:7001")).toBe(true);
        await pollUntil(async () => events.map((event) => event.name), {
          timeoutMs: 10_000,
          accept: (names) =>
            ["github:changes_requested", "github:ci_failed", "github:merge_conflict"].every(
              (name) => names.includes(name),
            ),
        });
      } finally {
        abortController.abort();
        handle.stop();
      }
    });
  });

  it("emits GitHub merge conflict events only when the conflict appears and reappears after clear", async () => {
    const port = await findFreePort();
    const context = await createRuntimeTestContext(port);
    const sessionPrefix = `rt-gh-conflict-${port}`;
    activeContexts.push({ context, sessionPrefix });
    await syncAutomationTmuxEnvironment(context);
    const configPath = await context.writeConfig(
      "github-conflict.yaml",
      automationConfig(
        context,
        sessionPrefix,
        `    sources:
      pr-watch:
        type: github
        intervalMs: 1000
        runOnStart: false
    triggers: {}
`,
      ),
    );

    await context.writeGhState({
      prsByBranch: {
        "feature-runtime-conflict": {
          number: 42,
          title: "Resolve mergeability state",
          url: "https://github.com/acme/api/pull/42",
          repo: "acme/api",
          reviewDecision: null,
          mergeable: "MERGEABLE",
          mergeStateStatus: "CLEAN",
        },
      },
    });

    await withRuntimeEnv(context, async () => {
      const service = new SessionService(configPath, "2026-03-18T10:00:00.000Z");
      currentService = service;
      const session = await service.spawn({
        project: "api",
        agent: "claude",
        branch: "feature-runtime-conflict",
        prompt: "initial github merge-conflict runtime prompt",
      });

      await pollUntil(async () => captureTmuxPane(session.id), {
        timeoutMs: 15_000,
        accept: (value) => value.includes("initial github merge-conflict runtime prompt"),
      });

      const events: Array<{ name: string; data?: unknown }> = [];
      const abortController = new AbortController();
      const handle = await githubSourceModule.start({
        sourceId: "pr-watch",
        projectId: "api",
        dataDir: context.dataDir,
        config: {
          type: "github",
          intervalMs: 1000,
          runOnStart: false,
          emitExisting: false,
        },
        emit(name, data) {
          events.push({ name, data });
        },
        signal: abortController.signal,
        logger: {
          warn: () => {},
        },
        resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
      });

      try {
        await waitForSourceBaseline(context, session.id);

        await context.writeGhState({
          prsByBranch: {
            "feature-runtime-conflict": {
              number: 42,
              title: "Resolve mergeability state",
              url: "https://github.com/acme/api/pull/42",
              repo: "acme/api",
              reviewDecision: null,
              mergeable: "CONFLICTING",
              mergeStateStatus: "DIRTY",
            },
          },
        });

        const firstEvent = await pollUntil(async () => events[0], {
          timeoutMs: 20_000,
          accept: (value) =>
            value?.name === "github:merge_conflict" &&
            Array.isArray((value.data as { signals?: unknown[] } | undefined)?.signals),
        });
        expect(firstEvent?.data).toMatchObject({
          sessionId: session.id,
          prNumber: 42,
          signals: [
            expect.objectContaining({
              text: "Merge conflicts are blocking this PR.",
            }),
          ],
        });

        await context.writeGhState({
          prsByBranch: {
            "feature-runtime-conflict": {
              number: 42,
              title: "Resolve mergeability state",
              url: "https://github.com/acme/api/pull/42",
              repo: "acme/api",
              reviewDecision: null,
              mergeable: "MERGEABLE",
              mergeStateStatus: "CLEAN",
            },
          },
        });
        await sleep(4_000);
        expect(events).toHaveLength(1);

        await context.writeGhState({
          prsByBranch: {
            "feature-runtime-conflict": {
              number: 42,
              title: "Resolve mergeability state",
              url: "https://github.com/acme/api/pull/42",
              repo: "acme/api",
              reviewDecision: null,
              mergeable: "CONFLICTING",
              mergeStateStatus: "DIRTY",
            },
          },
        });

        const secondEvent = await pollUntil(async () => events[1], {
          timeoutMs: 20_000,
          accept: (value) => value?.name === "github:merge_conflict",
        });
        expect(secondEvent?.data).toMatchObject({
          sessionId: session.id,
          prNumber: 42,
          signals: [
            expect.objectContaining({
              text: "Merge conflicts are blocking this PR.",
            }),
          ],
        });
      } finally {
        abortController.abort();
        handle.stop();
      }
    });
  });

  it.each(["claude", "codex"] as const)(
    "delivers github:merge_conflict to a live %s session through the trigger pipeline",
    async (agent) => {
      const port = await findFreePort();
      const context = await createRuntimeTestContext(port);
      const sessionPrefix = `rt-gh-merge-conflict-${agent}-${port}`;
      activeContexts.push({ context, sessionPrefix });
      await syncAutomationTmuxEnvironment(context);
      const configPath = await context.writeConfig(
        `github-merge-conflict-${agent}.yaml`,
        automationConfig(
          context,
          sessionPrefix,
          `    sources:
      pr-watch:
        type: github
        intervalMs: 1000
        runOnStart: false
    triggers:
      pr-watch-merge-conflict:
        source: pr-watch
        event: github:merge_conflict
        send:
          interrupt: true
`,
        ),
      );

      await context.writeGhState({
        prsByBranch: {
          "feature-runtime-merge-conflict": {
            number: 42,
            title: "Keep branch mergeable",
            url: "https://github.com/acme/api/pull/42",
            repo: "acme/api",
            reviewDecision: null,
            mergeable: "MERGEABLE",
            mergeStateStatus: "CLEAN",
          },
        },
      });

      await withRuntimeEnv(context, async () => {
        const service = new SessionService(configPath, "2026-03-18T10:00:00.000Z");
        currentService = service;
        const session = await service.spawn({
          project: "api",
          agent,
          branch: "feature-runtime-merge-conflict",
          prompt: "initial github merge conflict runtime prompt",
        });

        await pollUntil(async () => captureTmuxPane(session.id), {
          timeoutMs: 15_000,
          accept: (value) => value.includes("initial github merge conflict runtime prompt"),
        });

        const config = loadProjectConfig(configPath, loadConfig(configPath));
        const bus = new EventBus();
        const controller = startConfiguredTriggers({
          config,
          bus,
          sessionService: service,
          logger: {
            warn: () => {},
          },
        });
        const abortController = new AbortController();
        const handle = await githubSourceModule.start({
          sourceId: "pr-watch",
          projectId: "api",
          dataDir: context.dataDir,
          config: config.projects["api"]?.sources["pr-watch"] as never,
          emit(name, data) {
            bus.emit({
              name,
              occurrenceId: randomUUID(),
              projectId: "api",
              sourceId: "pr-watch",
              data,
            });
          },
          signal: abortController.signal,
          logger: {
            warn: () => {},
          },
          resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
        });

        try {
          await waitForSourceBaseline(context, session.id);
          await context.writeGhState({
            prsByBranch: {
              "feature-runtime-merge-conflict": {
                number: 42,
                title: "Keep branch mergeable",
                url: "https://github.com/acme/api/pull/42",
                repo: "acme/api",
                reviewDecision: null,
                mergeable: "CONFLICTING",
                mergeStateStatus: "DIRTY",
              },
            },
          });

          const pane = await pollUntil(async () => captureTmuxPane(session.id), {
            timeoutMs: 20_000,
            accept: (value) => value.includes("Merge conflicts are blocking this PR."),
          });
          const normalizedPane = pane.replaceAll(/\s+/g, " ");

          expect(pane).toContain('GitHub updates on PR #42 "Keep branch mergeable":');
          expect(pane).toContain("Merge conflicts are blocking this PR.");
          expect(normalizedPane).toContain(
            "Resolve the active PR merge conflicts, rerun the relevant validation, and push.",
          );

          const conflictEvents = await pollUntil(
            async () => readEventLog(context.dataDir).map((entry) => entry.event),
            {
              timeoutMs: 20_000,
              accept: (value) =>
                value.includes("trigger.send.queued") &&
                value.includes("trigger.send.delivered") &&
                value.includes("session.message.sent"),
            },
          );
          expect(conflictEvents).toEqual(
            expect.arrayContaining([
              "trigger.send.queued",
              "trigger.send.delivered",
              "session.message.sent",
            ]),
          );
          if (agent === "codex") {
            expect(conflictEvents).not.toContain("session.submit.timeout");
          }
        } finally {
          abortController.abort();
          handle.stop();
          await controller.stop();
        }
      });
    },
  );

  it.each(["claude", "codex"] as const)(
    "re-delivers active github:merge_conflict after %s restore",
    async (agent) => {
      const port = await findFreePort();
      const context = await createRuntimeTestContext(port);
      const sessionPrefix = `rt-gh-merge-conflict-restore-${agent}-${port}`;
      activeContexts.push({ context, sessionPrefix });
      await syncAutomationTmuxEnvironment(context);
      const configPath = await context.writeConfig(
        `github-merge-conflict-restore-${agent}.yaml`,
        automationConfig(
          context,
          sessionPrefix,
          `    sources:
      pr-watch:
        type: github
        intervalMs: 1000
        runOnStart: false
    triggers:
      pr-watch-merge-conflict:
        source: pr-watch
        event: github:merge_conflict
        send:
          interrupt: true
`,
        ),
      );

      await context.writeGhState({
        prsByBranch: {
          "feature-runtime-merge-conflict-restore": {
            number: 42,
            title: "Restore merge conflict alerts",
            url: "https://github.com/acme/api/pull/42",
            repo: "acme/api",
            reviewDecision: null,
            mergeable: "MERGEABLE",
            mergeStateStatus: "CLEAN",
          },
        },
      });

      await withRuntimeEnv(context, async () => {
        const service = new SessionService(configPath, "2026-03-18T10:00:00.000Z");
        currentService = service;
        const session = await service.spawn({
          project: "api",
          agent,
          branch: "feature-runtime-merge-conflict-restore",
          prompt: "Monitor merge conflicts",
        });

        await pollUntil(async () => context.readAgentLog(session.id), {
          timeoutMs: 15_000,
          accept: (value) => value.includes("Spur ToDo:"),
        });
        await pollUntil(async () => service.get(session.id), {
          timeoutMs: 15_000,
          accept: (value) => value.state === "waiting",
        });

        const config = loadProjectConfig(configPath, loadConfig(configPath));
        const bus = new EventBus();
        const controller = startConfiguredTriggers({
          config,
          bus,
          sessionService: service,
          logger: {
            warn: () => {},
          },
        });
        const abortController = new AbortController();
        const handle = await githubSourceModule.start({
          sourceId: "pr-watch",
          projectId: "api",
          dataDir: context.dataDir,
          config: config.projects["api"]?.sources["pr-watch"] as never,
          emit(name, data) {
            bus.emit({
              name,
              occurrenceId: randomUUID(),
              projectId: "api",
              sourceId: "pr-watch",
              data,
            });
          },
          signal: abortController.signal,
          logger: {
            warn: () => {},
          },
          resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:5555"),
        });

        try {
          const conflictMarker = 'GitHub updates on PR #42 "Restore merge conflict alerts":';
          await waitForSourceBaseline(context, session.id);
          await context.writeGhState({
            prsByBranch: {
              "feature-runtime-merge-conflict-restore": {
                number: 42,
                title: "Restore merge conflict alerts",
                url: "https://github.com/acme/api/pull/42",
                repo: "acme/api",
                reviewDecision: null,
                mergeable: "CONFLICTING",
                mergeStateStatus: "DIRTY",
              },
            },
          });

          await pollUntil(async () => captureTmuxPane(session.id), {
            timeoutMs: 20_000,
            accept: (value) => value.includes("Merge conflicts are blocking this PR."),
          });
          const agentLogBeforeRestore = await context.readAgentLog(session.id);
          expect(countOccurrences(agentLogBeforeRestore, conflictMarker)).toBe(1);

          await pollUntil(async () => readEventLog(context.dataDir).map((entry) => entry.event), {
            timeoutMs: 5_000,
            accept: (events) => events.includes("trigger.send.delivered"),
          });
          const deliveriesBeforeRestore = readEventLog(context.dataDir).filter(
            (entry) => entry.event === "trigger.send.delivered",
          ).length;

          await service.pause(session.id);

          await pollUntil(async () => service.get(session.id), {
            timeoutMs: 15_000,
            accept: (value) => value.state === "stopped",
          });

          const restored = await service.restore(session.id);
          expect(restored.status).toBe("running");

          const restoredLog = await pollUntil(async () => context.readAgentLog(session.id), {
            timeoutMs: 20_000,
            accept: (value) =>
              value.includes("startup:resume") && countOccurrences(value, conflictMarker) === 2,
          });
          await pollUntil(
            async () =>
              readEventLog(context.dataDir).filter(
                (entry) => entry.event === "trigger.send.delivered",
              ).length,
            {
              timeoutMs: 5_000,
              accept: (count) => count === deliveriesBeforeRestore + 1,
            },
          );
          expect(restoredLog).not.toContain("This session was restored after the agent exited.");
          expect(restoredLog).toContain("Merge conflicts are blocking this PR.");
        } finally {
          abortController.abort();
          handle.stop();
          await controller.stop();
        }
      });
    },
  );

  it("does not emit service problem alerts without tmux log scraping", async () => {
    const port = await findFreePort();
    const context = await createRuntimeTestContext(port);
    const sessionPrefix = `rt-service-alert-${port}`;
    activeContexts.push({ context, sessionPrefix });
    await syncAutomationTmuxEnvironment(context);
    const configPath = await context.writeConfig(
      "service-alert.yaml",
      automationConfig(
        context,
        sessionPrefix,
        `    sources:
      web-watch:
        type: service
        service: web
        intervalMs: 500
        tailLines: 50
        rules:
          crash:
            match: "SERVICE_ERROR"
    triggers:
      web-problem:
        source: web-watch
        event: service:crash
        send: {}
`,
      ),
    );

    const daemon = await context.startDaemon(configPath);
    currentActiveContext().daemonPid = daemon.info.pid;

    const session = JSON.parse(
      (
        await context.execCli([
          "--config",
          configPath,
          "spawn",
          "api",
          "watch the dev service",
          "--json",
        ])
      ).stdout,
    ) as SessionView;
    const helperPath = join(context.dataDir, "session-tools", session.id, "spur");

    await execFileAsync(
      helperPath,
      [
        "service",
        "run",
        "web",
        "--port",
        "3000",
        "--json",
        "--",
        "sh",
        "-lc",
        `'printf "SERVICE_BOOT\\nSERVICE_ERROR\\n"; sleep 1'`,
      ],
      {
        cwd: session.worktreePath,
        env: {
          ...context.env,
          SPUR_SESSION: session.id,
        },
      },
    );

    await new Promise((resolve) => setTimeout(resolve, 1_500));
    const events = readEventLog(context.dataDir).map((entry) => entry.event);
    expect(events).toContain("source.started");
    expect(events).not.toContain("source.event.emitted");
    expect(events).not.toContain("trigger.send.queued");
  });
});
