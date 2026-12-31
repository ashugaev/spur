import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type * as Tmux from "../../src/runtime-tmux.js";
import type * as Processes from "../../src/agent-processes.js";
import type * as Reaper from "../../src/sidecars/reap.js";
import type * as Agents from "../../src/agents/index.js";
import type * as Fs from "node:fs";
import type * as ChildProcess from "node:child_process";
import type * as Os from "node:os";
import type * as PlaywrightSidecar from "../../src/sidecars/playwright.js";
import type * as AgentExecutable from "../../src/agents/executable.js";
import type * as AgentModels from "../../src/agents/models.js";
import type * as CursorJsonlState from "../../src/cursor-jsonl-state.js";
import type * as ClaudeJsonlState from "../../src/claude-jsonl-state.js";
import type * as Gh from "../../src/gh.js";
import type * as Version from "../../src/version.js";
import type * as DiskSpace from "../../src/disk-space.js";
import type * as Workspace from "../../src/workspace.js";
import * as TelegramTransport from "../../src/telegram-source-state.js";
import * as SessionSlots from "../../src/session-slots.js";
import type { SessionAttentionEvent } from "../../src/session-request.js";
import type {
  SessionRecord,
  TelegramRouteSnapshot,
  TelegramTopicAllocation,
} from "../../src/types.js";

// External boundaries only. Routing, metadata, requests, source controller,
// EventBus, triggers, batches and SessionService methods remain real.
const native = vi.hoisted(() => {
  const fs = process.getBuiltinModule("node:fs");
  const phaseHome = process.env["HOME"];
  if (!phaseHome) throw new Error("Qualified private HOME required");
  const home = fs.mkdtempSync(`${phaseHome}/spur-telegram-native-import-`);
  return {
    initialHome: home,
    home,
    panes: new Set<string>(),
    roots: new Set<string>(),
    unexpectedProcesses: [] as string[],
    sessionIds: new Map<string, string>(),
    inputs: [] as { session: string; text: string }[],
    launches: [] as string[],
    prompts: [] as string[],
    menu: false,
    menuId: "synthetic-menu",
    working: false,
    activityAt: undefined as number | undefined,
    beforeLaunch: undefined as ((id: string) => void) | undefined,
    beforeLaunchCheck: undefined as (() => void) | undefined,
    failRename: "",
    failRemove: "",
    retirementFault: undefined as { path: string; attempts: number } | undefined,
    bots: [] as { token: string; handlers: Map<string, (ctx: unknown) => Promise<void>> }[],
  };
});

vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof ChildProcess>();
  const path = process.getBuiltinModule("node:path");
  const refuse = (operation: string): never => {
    native.unexpectedProcesses.push(operation);
    throw new Error(`Unexpected fixture child-process effect: ${operation}`);
  };
  const check = (args: readonly unknown[]): void => {
    const [file, argv, options] = args;
    const cwd =
      typeof options === "object" && options !== null && "cwd" in options ? options.cwd : undefined;
    const owned =
      typeof cwd === "string" &&
      [...native.roots].some(
        (root) => path.resolve(cwd) === root || path.resolve(cwd).startsWith(`${root}${path.sep}`),
      );
    const localeOnlyToplevelRead =
      Array.isArray(argv) &&
      JSON.stringify(argv) === JSON.stringify(["rev-parse", "--show-toplevel"]);
    if (
      typeof options === "object" &&
      options !== null &&
      (("shell" in options && options.shell) ||
        ("env" in options && options.env && !localeOnlyToplevelRead))
    )
      refuse("git options");
    if (
      file !== "git" ||
      !owned ||
      !Array.isArray(argv) ||
      !argv.every((arg: unknown) => typeof arg === "string")
    )
      refuse(String(file));
    const read = JSON.stringify(argv);
    if (
      ![
        JSON.stringify(["rev-parse", "--abbrev-ref", "HEAD"]),
        JSON.stringify(["rev-parse", "HEAD"]),
        JSON.stringify(["status", "--porcelain"]),
        JSON.stringify(["rev-parse", "--is-inside-work-tree"]),
        JSON.stringify(["rev-parse", "--git-dir"]),
        JSON.stringify(["rev-parse", "--git-common-dir"]),
        JSON.stringify(["rev-parse", "--show-toplevel"]),
      ].includes(read)
    )
      refuse(`git ${read}`);
  };
  const execFile = ((...args: Parameters<typeof actual.execFile>) => {
    check(args);
    return actual.execFile(...args);
  }) as typeof actual.execFile;
  const custom = Symbol.for("nodejs.util.promisify.custom");
  Object.defineProperty(execFile, custom, {
    value: (...args: unknown[]) => {
      check(args);
      const run: unknown = Reflect.get(actual.execFile, custom);
      if (typeof run !== "function") return refuse("missing execFile promisify adapter");
      return Reflect.apply(run, actual.execFile, args) as Promise<unknown>;
    },
  });
  const guarded = {
    ...actual,
    execFile,
    execFileSync: ((...args: Parameters<typeof actual.execFileSync>) => {
      check(args);
      return actual.execFileSync(...args);
    }) as typeof actual.execFileSync,
    exec: () => refuse("exec"),
    execSync: () => refuse("execSync"),
    spawn: () => refuse("spawn"),
    spawnSync: () => refuse("spawnSync"),
    fork: () => refuse("fork"),
  };
  return { ...guarded, default: guarded };
});

vi.mock("node:os", async (original) => {
  const actual = await original<typeof Os>();
  return {
    ...actual,
    homedir: () => {
      if (!native.home) throw new Error("Fixture home not installed");
      return native.home;
    },
    userInfo: () => ({
      uid: 1000,
      gid: 1000,
      username: "fixture",
      homedir: native.home,
      shell: "/bin/sh",
    }),
  };
});
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof Fs>();
  return {
    ...actual,
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      if (native.retirementFault && String(args[1]) === native.retirementFault.path) {
        native.retirementFault.attempts++;
        throw new Error("Synthetic persistent retirement write failure");
      }
      if (native.failRename && String(args[1]).endsWith(native.failRename)) {
        native.failRename = "";
        throw new Error("Synthetic filesystem publication interruption");
      }
      return actual.renameSync(...args);
    },
    rmSync: (...args: Parameters<typeof actual.rmSync>) => {
      if (native.failRemove && String(args[0]) === native.failRemove) {
        native.failRemove = "";
        throw new Error("Synthetic allocation retirement interruption");
      }
      return actual.rmSync(...args);
    },
  };
});
vi.mock("../../src/workspace.js", async (original) => {
  const actual = await original<typeof Workspace>();
  const fs = process.getBuiltinModule("node:fs");
  const path = process.getBuiltinModule("node:path");
  return {
    ...actual,
    removeWorktree: async (_repo: string, worktree: string) => {
      const owned = [...native.roots].some(
        (root) => path.resolve(worktree) === path.join(root, "terminal-worktree"),
      );
      if (!owned) {
        native.unexpectedProcesses.push("removeWorktree");
        throw new Error("Unexpected worktree removal");
      }
      await fs.promises.rm(worktree, { recursive: true });
    },
  };
});
vi.mock("grammy", () => ({
  Bot: class {
    readonly handlers = new Map<string, (ctx: unknown) => Promise<void>>();
    readonly api = {
      getMe: async () => ({ id: 44, username: "FixtureBot" }),
      setMyCommands: async () => true,
      setChatMenuButton: async () => true,
    };
    constructor(readonly token: string) {
      native.bots.push(this);
    }
    catch(): void {}
    on(events: string | string[], handler: (ctx: unknown) => Promise<void>): void {
      for (const event of typeof events === "string" ? [events] : events)
        this.handlers.set(event, handler);
    }
  },
}));
vi.mock("@grammyjs/runner", () => ({
  run: () => ({ task: () => undefined, stop: async () => {} }),
}));
vi.mock("../../src/runtime-tmux.js", async (original) => {
  const actual = await original<typeof Tmux>();
  const input = async (session: string, text: string) => {
    native.inputs.push({ session, text });
    if (native.activityAt !== undefined) native.activityAt = Date.now();
  };
  const rejectUnexpectedWriter = (operation: string): never => {
    native.unexpectedProcesses.push(operation);
    throw new Error(`Unexpected fixture native writer: ${operation}`);
  };
  return {
    ...actual,
    listTmuxSessionNames: async () => new Set(native.panes),
    readTmuxServerPid: async () => ({ status: "absent" as const }),
    tmuxSessionExists: async (id: string) => native.panes.has(id),
    getTmuxSessionPresence: async (id: string) => ({
      present: native.panes.has(id),
      unresponsive: false,
    }),
    getTmuxPanePresence: async (id: string) => ({
      dead: !native.panes.has(id),
      unresponsive: false,
    }),
    tmuxPaneDead: async (id: string) => !native.panes.has(id),
    tmuxPaneDeadStatus: async () => null,
    getTmuxSessionActivity: async () => null,
    probeTmuxProcessMatch: async (id: string) =>
      native.panes.has(id)
        ? { alive: true, via: "matcher" }
        : { alive: false, unresponsive: false },
    lookupTmuxPanePid: async (id: string) => ({
      status: "ok",
      panePid: native.panes.has(id) ? 2147483000 : null,
      paneDead: false,
    }),
    getTmuxPanePid: async (id: string) => (native.panes.has(id) ? 2147483000 : null),
    lookupTmuxSessionPanePids: async () => ({ status: "ok", panePids: [] }),
    refreshTmuxFleetSnapshot: async () => {},
    getFleetSessionRssBytes: async () => new Map<string, number>(),
    captureTmuxPane: async () => "synthetic native prompt",
    captureTmuxPaneOrEmpty: async () => "synthetic native prompt",
    createTmuxSession: async (options: Parameters<typeof actual.createTmuxSession>[0]) => {
      native.beforeLaunchCheck?.();
      options.beforeLaunch?.();
      native.beforeLaunch?.(options.sessionName);
      native.launches.push(options.sessionName);
      native.panes.add(options.sessionName);
    },
    killTmuxSession: async (id: string) => {
      native.panes.delete(id);
    },
    killTmuxSessionTree: async () => rejectUnexpectedWriter("killTmuxSessionTree"),
    waitForTmuxReady: async () => {},
    sendMessageToTmux: input,
    sendSensitiveMessageToTmux: input,
    sendSubmitKeyToTmux: async () => rejectUnexpectedWriter("sendSubmitKeyToTmux"),
    sendInterruptKeysToTmux: async () => rejectUnexpectedWriter("sendInterruptKeysToTmux"),
    sendMenuSelectionKeys: async (session: string, index: number) => {
      native.inputs.push({ session, text: `menu:${index}` });
      native.menu = false;
    },
    createTmuxSidecarSession: async () => {
      throw new Error("Unexpected synthetic sidecar launch");
    },
    createTmuxCommandSession: async () => {
      throw new Error("Unexpected synthetic command launch");
    },
  };
});
vi.mock("../../src/agent-processes.js", async (original) => {
  const actual = await original<typeof Processes>();
  return {
    ...actual,
    capturePaneAgentProcesses: async () => ({ status: "ok", processes: [] }),
    captureDetachedAgentProcesses: async () => ({ status: "ok", processes: [], complete: true }),
    listDetachedSessionOwners: async () => ({ status: "ok", sessionIds: [] }),
    terminateAgentProcesses: async () => ({ status: "clear" }),
    terminateDetachedSessionProcesses: async () => ({ status: "clear" }),
  };
});
vi.mock("../../src/sidecars/reap.js", async (original) => {
  const actual = await original<typeof Reaper>();
  return {
    ...actual,
    snapshotProcesses: async () => ({ ok: true, byPid: new Map(), byPgid: new Map() }),
    readProcessStarttime: async () => 12345,
  };
});
vi.mock("../../src/sidecars/playwright.js", async (original) => ({
  ...(await original<typeof PlaywrightSidecar>()),
  sweepLeakedPlaywright: async () => 0,
}));
vi.mock("../../src/agents/executable.js", async (original) => {
  const actual = await original<typeof AgentExecutable>();
  return {
    ...actual,
    resolveAgentExecutable: () => ({ command: "synthetic-native", path: null, source: "path" }),
  };
});
vi.mock("../../src/agents/index.js", async (original) => {
  const actual = await original<typeof Agents>();
  return {
    ...actual,
    buildAgentLaunchPlan: (_agent: string, prompt: string) => {
      native.prompts.push(prompt);
      return { launchCommand: "synthetic-native", initialMessage: prompt, readyMarkers: [] };
    },
    createAgentSubmitAckBinding: async () => null,
    resumeAgentSubmitAckBinding: async () => null,
    agentHasLaunchSubmitAck: () => false,
    agentWaitsForSubmitAck: () => false,
    findAgentSessionId: async (...args: Parameters<typeof actual.findAgentSessionId>) => {
      if (args[0] !== "cursor") return null;
      const key = args[2]?.cursorConfigDir ?? args[1];
      let id = native.sessionIds.get(key);
      if (!id) {
        id = randomUUID();
        native.sessionIds.set(key, id);
      }
      return id;
    },
    setupAgentHooks: async () => ({}),
  };
});
vi.mock("../../src/agents/models.js", async (original) => ({
  ...(await original<typeof AgentModels>()),
  resolveCursorLaunchModel: async (model: string | undefined) => model,
  listAgentModelCatalog: async () => ({ models: [], defaultReasoningEfforts: [] }),
}));
vi.mock("../../src/cursor-jsonl-state.js", async (original) => ({
  ...(await original<typeof CursorJsonlState>()),
  readCursorJsonlState: async () => ({
    state: native.working ? "working" : "waiting",
    reader: {
      filePath: "synthetic.jsonl",
      lastOffset: 0,
      lastMtimeMs: native.activityAt ?? Date.now(),
      tailRecords: [],
      trailingRecords: [],
      usesTurnEnded: false,
      turnEnded: !native.working,
    },
    rateLimit: null,
  }),
}));
vi.mock("../../src/claude-jsonl-state.js", async (original) => ({
  ...(await original<typeof ClaudeJsonlState>()),
  readClaudeJsonlState: async () => ({
    state: native.working ? "working" : native.menu ? "needs_input" : "waiting",
    reader: {
      filePath: "synthetic.jsonl",
      lastOffset: 0,
      lastMtimeMs: Date.now(),
      tailRecords:
        native.menu && !native.working
          ? [
              {
                type: "assistant",
                requestsUserInput: true,
                pendingMenu: {
                  id: native.menuId,
                  question: "Choose fixture",
                  options: [{ text: "Continue", index: 0 }],
                },
              },
            ]
          : [],
    },
    rateLimit: null,
  }),
}));
vi.mock("../../src/gh.js", async (original) => ({
  ...(await original<typeof Gh>()),
  initializeGhPath: async () => ({
    status: "unavailable",
    message: "No external GitHub in fixture",
  }),
}));
vi.mock("../../src/version.js", async (original) => ({
  ...(await original<typeof Version>()),
  getVersion: () => "0.0.0-fixture",
}));
vi.mock("../../src/desktop-notify.js", () => ({ sendDesktopNotification: async () => {} }));
vi.mock("../../src/disk-space.js", async (original) => {
  const actual = await original<typeof DiskSpace>();
  return {
    ...actual,
    // Synthetic OS capacity, not a host measurement; retain real spawn preflight.
    readFreeKb: vi.fn<typeof actual.readFreeKb>().mockResolvedValue(100 * 1024 * 1024),
  };
});

import { startServer, type StartedServer } from "../../src/server.js";
import { SessionService } from "../../src/session-service.js";
import {
  readSession,
  listSessions,
  writeSession,
  readTelegramBindings,
  readTelegramLastUpdateId,
  writeTelegramBindings,
  readTelegramReplyTarget,
  findTelegramQuestionMessages,
  findTelegramMessageSession,
  readTelegramChoices,
  writeTelegramReplyTarget,
  readTelegramAllocation,
  readPendingSendBatches,
  readTelegramHandoffAllocation,
  writeTelegramHandoffAllocation,
  writeTelegramAllocation,
  writeTelegramTopicGcClock,
  recordManagedTelegramTopic,
  recordTelegramMessages,
  forgetManagedTelegramTopic,
  writeInterfaceConsent,
} from "../../src/metadata.js";
import { writeConfigRegistryFile } from "../../src/registry.js";
import { sessionArtifactsDir } from "../../src/session-artifacts.js";
import { EventBus } from "../../src/event-bus.js";
import type { SpurEvent } from "../../src/event-sources/types.js";
import { flushEventLogCollapse, readEventLog } from "../../src/event-log.js";
import { proposeConsent } from "../../src/review-interface-consent.js";
import { createTempDir, startOnFreePort } from "../helpers/common.js";
import { DISK_PROBE_TIMEOUT_MS, readFreeKb } from "../../src/disk-space.js";

type ApiBody = Record<string, unknown>;
const FIRST_TELEGRAM_MESSAGE_ID = 101;
interface TelegramCall {
  method: string;
  token: string;
  body: ApiBody;
}
const fixtures: { stop(): Promise<void> }[] = [];
const fetchNetwork = globalThis.fetch;

afterEach(async () => {
  const stopped = await Promise.allSettled(fixtures.splice(0).map((fixture) => fixture.stop()));
  const unexpected = [...native.unexpectedProcesses];
  const capacityCalls = [...vi.mocked(readFreeKb).mock.calls];
  const ownedDataDirs = [...native.roots].map((root) => join(root, "data"));
  vi.mocked(readFreeKb).mockClear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  native.panes.clear();
  native.sessionIds.clear();
  native.inputs.length = 0;
  native.launches.length = 0;
  native.prompts.length = 0;
  native.bots.length = 0;
  native.menu = false;
  native.menuId = "synthetic-menu";
  native.working = false;
  native.activityAt = undefined;
  native.failRename = "";
  native.failRemove = "";
  native.retirementFault = undefined;
  native.beforeLaunch = undefined;
  native.home = native.initialHome;
  native.beforeLaunchCheck = undefined;
  native.roots.clear();
  native.unexpectedProcesses.length = 0;
  const failed = stopped.find((result) => result.status === "rejected");
  if (failed?.status === "rejected") throw failed.reason;
  expect(unexpected).toEqual([]);
  for (const [target, timeoutMs] of capacityCalls) {
    expect(ownedDataDirs).toContain(target);
    expect(timeoutMs).toBe(DISK_PROBE_TIMEOUT_MS);
  }
});
afterAll(async () => {
  await rm(native.initialHome, { recursive: true, force: true });
});

async function fixture(options: { dmOnly?: boolean; carriedForum?: boolean } = {}) {
  const root = await createTempDir("spur-telegram-default-api-");
  native.roots.add(root);
  const pendingCreates = new Set<(error: Error) => void>();
  const pendingNotices = new Set<Promise<void>>();
  let server: StartedServer | undefined;
  fixtures.push({
    async stop() {
      for (const cancel of pendingCreates) cancel(new Error("Owned fixture teardown"));
      try {
        await Promise.allSettled([...pendingNotices]);
        if (server) await server.stop();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  });
  native.home = join(root, "home");
  await mkdir(native.home, { recursive: true });
  for (const key of [
    "SPUR_SESSION",
    "SPUR_SESSION_TOOL_DIR",
    "SPUR_PROJECT_CONFIG_PATH",
    "SPUR_ISOLATED_CONFIG",
    "SPUR_ISOLATED_UI_ENDPOINT_FILE",
    "SPUR_REVIEW_APP_CONFIG",
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_COMMON_DIR",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_CONFIG_COUNT",
    "GIT_CONFIG_PARAMETERS",
  ])
    vi.stubEnv(key, undefined);
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
  vi.stubEnv("GIT_CONFIG_SYSTEM", "/dev/null");
  vi.stubEnv("HOME", native.home);
  vi.stubEnv("SPUR_REAL_HOME", native.home);
  const dataDir = join(root, "data");
  const configPath = join(root, "instance.yaml");
  const sourcePath = join(root, "registered.yaml");
  const worktree = join(root, "workspace");
  await mkdir(worktree, { recursive: true });
  await writeFile(
    sourcePath,
    `projects:\n  source:\n    path: ${worktree}\n    sessionPrefix: src\n    sources:\n      bot: {type: telegram, token: fixture-token, allowedUsers: [123], autoSpawn: {enabled: false}${options.dmOnly ? ", allowedChats: [123]" : ", chatId: -1001, allowedChats: [-1001]"}}\n` +
      (options.carriedForum
        ? "      other: {type: telegram, token: other-token, chatId: -2002, allowedUsers: [123], allowedChats: [-2002], autoSpawn: {enabled: false}}\n"
        : "") +
      "    triggers:\n      inbox: {source: bot, event: 'telegram:message', send: {interrupt: false}}\n" +
      (options.dmOnly
        ? "    worktree: false\n"
        : `  recipient:\n    path: ${worktree}\n    sessionPrefix: dst\n    worktree: false\n    snapshots: {enabled: false}\n`),
  );
  await mkdir(dataDir, { recursive: true });
  writeConfigRegistryFile(dataDir, { configPaths: [sourcePath], unconfiguredProjects: [] });
  const calls: TelegramCall[] = [];
  let createEffect: (() => Promise<number | Response>) | undefined;
  let deleteEffect: (() => Promise<Response>) | undefined;
  let sendEffect: ((call: TelegramCall) => Promise<void>) | undefined;
  let topicId = 40;
  let messageId = FIRST_TELEGRAM_MESSAGE_ID - 1;
  const create = (): Promise<number | Response> => {
    let cancel: (error: Error) => void;
    return new Promise<number | Response>((resolve, reject) => {
      cancel = reject;
      pendingCreates.add(cancel);
      Promise.resolve()
        .then(() => (createEffect ? createEffect() : ++topicId))
        .then(resolve, reject);
    }).finally(() => {
      pendingCreates.delete(cancel);
    });
  };
  let origin = "";
  vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin === origin) return fetchNetwork(input, init);
    if (url.hostname !== "api.telegram.org")
      throw new Error("Unexpected external fixture network effect");
    const match = url.pathname.match(/^\/bot([^/]+)\/(\w+)$/);
    if (!match?.[1] || !match[2]) throw new Error("Unexpected Telegram fixture route");
    let body: ApiBody;
    if (init?.body instanceof FormData) body = Object.fromEntries(init.body.entries());
    else {
      try {
        body = JSON.parse(String(init?.body)) as ApiBody;
      } catch {
        throw new Error("Invalid controlled Telegram request");
      }
    }
    calls.push({ method: match[2], token: match[1], body });
    if (sendEffect && ["sendMessage", "sendPhoto", "sendMediaGroup"].includes(match[2]))
      await sendEffect({ method: match[2], token: match[1], body });
    const created = match[2] === "createForumTopic" ? await create() : undefined;
    if (created instanceof Response) return created;
    if (match[2] === "deleteForumTopic" && deleteEffect) return deleteEffect();
    const result =
      match[2] === "createForumTopic"
        ? { message_thread_id: created }
        : ["deleteForumTopic", "editForumTopic", "deleteMessage"].includes(match[2])
          ? true
          : {
              message_id: match[2] === "editMessageText" ? body.message_id : ++messageId,
              chat: { id: body.chat_id },
              message_thread_id: body.message_thread_id,
            };
    return new Response(JSON.stringify({ ok: true, result }), {
      headers: { "content-type": "application/json" },
    });
  });
  // Disable periodic fleet work; requested service/API operations and attention remain real.
  vi.spyOn(SessionService.prototype, "startBackgroundLoops").mockImplementation(() => {});
  // Call through unchanged core logic; retain its real async completion for negative assertions.
  const noticePrototype = SessionService.prototype as unknown as {
    telegramAttention(event: SessionAttentionEvent): Promise<void>;
  };
  const forwardNotice = noticePrototype.telegramAttention;
  vi.spyOn(noticePrototype, "telegramAttention").mockImplementation(function (
    this: SessionService,
    event: SessionAttentionEvent,
  ) {
    const run = forwardNotice.call(this, event);
    pendingNotices.add(run);
    void run.then(
      () => pendingNotices.delete(run),
      () => pendingNotices.delete(run),
    );
    return run;
  });
  const drainNotices = async () => {
    while (pendingNotices.size > 0) await Promise.all([...pendingNotices]);
  };
  let emitSource: ((event: SpurEvent) => void) | undefined;
  let sourceEvent: SpurEvent | undefined;
  let sourceEventCount = 0;
  const emit = EventBus.prototype.emit;
  vi.spyOn(EventBus.prototype, "emit").mockImplementation(function (
    this: EventBus,
    event: SpurEvent,
  ) {
    if (event.name === "telegram:message") {
      emitSource = (nextEvent) => this.emit(nextEvent);
      sourceEvent = event;
      sourceEventCount += 1;
    }
    emit.call(this, event);
  });
  const start = async () => {
    const started = await startOnFreePort(
      (_port, path) => startServer(path, { info: () => {}, warn: () => {} }),
      async (port) => {
        await writeFile(
          configPath,
          `server: {host: 127.0.0.1, port: ${port}}\ndataDir: ${dataDir}\nworktreeDir: ${join(root, "worktrees")}\nmodels: {codexHome: ${join(root, "codex")}}\ntmux: {socketName: fixture-${port}}\nadmission: {enabled: false}\n` +
            (options.dmOnly
              ? ""
              : "telegram: {defaultSource: {projectId: source, sourceId: bot}}\n"),
        );
        vi.stubEnv("SPUR_CONFIG", configPath);
        return configPath;
      },
    );
    server = started.server;
    origin = `http://127.0.0.1:${started.port}`;
  };
  await start();
  await mkdir(join(dataDir, "shepherd"), { recursive: true });
  const seed = (id = "shp-1", project = "spur-shepherd", extra: Partial<SessionRecord> = {}) => {
    const now = new Date().toISOString();
    writeSession(dataDir, {
      id,
      project,
      agent: "cursor",
      agentSessionId: randomUUID(),
      agentLaunchId: `synthetic-${id}`,
      taskStatusRevision: 0,
      prompt: "Fixture task",
      branch: "feature/telegram-default",
      worktree: false,
      worktreePath: project === "spur-shepherd" ? join(dataDir, "shepherd") : worktree,
      tmuxSession: id,
      launchCommand: "synthetic-native",
      status: "running",
      createdAt: now,
      updatedAt: now,
      ...extra,
    });
    native.panes.add(id);
  };
  seed();
  if (!options.dmOnly) seed("dst-1", "recipient");
  const api = (id: string, suffix: string, body?: ApiBody, headers: Record<string, string> = {}) =>
    fetch(`${origin}/sessions/${encodeURIComponent(id)}/${suffix}`, {
      method: body ? "POST" : "GET",
      headers: { "content-type": "application/json", ...headers },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  return {
    root,
    dataDir,
    configPath,
    sourcePath,
    calls,
    seed,
    api,
    async prepareHandoff() {
      const actor = { kind: "agent", agent: "cursor", sessionId: "shp-1" } as const;
      await required(server).mutateTodo(
        "shp-1",
        { action: "add", text: "Continue fixture work", reason: "Handoff prerequisite" },
        actor,
      );
      expect((await required(server).readTodo("shp-1")).counts.open).toBe(1);
      await required(server).writeSnapshot("shp-1", {
        content: "Fixture handoff state",
        final: false,
      });
    },
    handoff: (body: ApiBody = { agent: "cursor" }) =>
      api("shp-1", "handoff", body, {
        "x-spur-origin": "cli",
        "x-spur-caller-session": "shp-1",
      }),
    diagnostics: () =>
      JSON.stringify({
        inputs: native.inputs,
        sourceEvents: sourceEventCount,
        pendingBatches: [...readPendingSendBatches(dataDir).values()],
        sessions: listSessions(dataDir).map(({ id, status, queuedMessages }) => ({
          id,
          status,
          queuedMessages,
        })),
        events: readEventLog(dataDir)
          .slice(-12)
          .map(({ event, sessionId, details }) => ({
            event,
            sessionId,
            details,
          })),
      }),
    service: () => required(server),
    setCreate(effect?: () => Promise<number | Response>) {
      createEffect = effect;
    },
    setDelete(effect?: () => Promise<Response>) {
      deleteEffect = effect;
    },
    setSend(effect?: (call: TelegramCall) => Promise<void>) {
      sendEffect = effect;
    },
    drainNotices,
    tick: async (baseline = false) => {
      await (
        required(server) as unknown as { runAttentionMonitor(baseline: boolean): Promise<void> }
      ).runAttentionMonitor(baseline);
      await drainNotices();
    },
    emitWithProvenance(projectId: string, sourceId: string) {
      required(emitSource)({
        ...required(sourceEvent),
        occurrenceId: randomUUID(),
        projectId,
        sourceId,
      });
    },
    sourceEvents: () => sourceEventCount,
    async restart() {
      await required(server).stop();
      server = undefined;
      await start();
    },
    route: (): TelegramRouteSnapshot => ({
      projectId: "source",
      sourceId: "bot",
      chatId: -1001,
      credentialHash: createHash("sha256").update("fixture-token").digest("hex"),
      provenance: "default",
    }),
  };
}

function required<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("Missing fixture value");
  return value;
}

async function expectHandoffResponse(
  response: Response,
  status: number,
  error?: string,
): Promise<void> {
  const body = await response.clone().text();
  expect(response.status, body).toBe(status);
  if (error !== undefined) expect(body, body).toContain(error);
}

async function readHandoffReceipt(response: Response) {
  const body: unknown = await response.json();
  if (
    typeof body !== "object" ||
    body === null ||
    !("id" in body) ||
    typeof body.id !== "string" ||
    !("movedTodoItems" in body) ||
    typeof body.movedTodoItems !== "number"
  )
    throw new Error("Invalid fixture handoff receipt");
  return { id: body.id, movedTodoItems: body.movedTodoItems };
}

function expectTelegramLaunchCapability(prompt: string | undefined): void {
  const launchPrompt = required(prompt);
  const replyCommand = '"$SPUR_SESSION_TOOL_DIR/spur" source reply "<message>"';
  expect(launchPrompt.split(replyCommand)).toHaveLength(2);
  expect(launchPrompt).toContain('--button "Yes"');
  expect(launchPrompt).toContain("a click carries the button value");
  expect(launchPrompt).not.toContain("the user reads this session in Telegram");
}

function context(thread: number, text: string, user = 123) {
  return {
    me: { username: "FixtureBot" },
    message: {
      message_id: 900,
      message_thread_id: thread,
      is_topic_message: true,
      text,
      chat: { id: -1001 },
      from: { id: user },
    },
    reply: vi.fn().mockResolvedValue({ message_id: 901 }),
    api: {
      editMessageText: vi.fn().mockResolvedValue(true),
      editMessageReplyMarkup: vi.fn().mockResolvedValue(true),
    },
  };
}

function callback(thread: number, data: string, user = 123) {
  return {
    callbackQuery: {
      id: "fixture-callback",
      data,
      from: { id: user },
      message: {
        message_id: 100,
        date: Math.floor(Date.now() / 1000),
        message_thread_id: thread,
        is_topic_message: true,
        chat: { id: -1001 },
      },
    },
    answerCallbackQuery: vi.fn().mockResolvedValue(true),
    editMessageReplyMarkup: vi.fn().mockResolvedValue(true),
    reply: vi.fn().mockResolvedValue({ message_id: 902 }),
    api: { editMessageReplyMarkup: vi.fn().mockResolvedValue(true) },
  };
}

async function noticePhoto(f: Awaited<ReturnType<typeof fixture>>, owner: string): Promise<void> {
  const artifacts = sessionArtifactsDir(f.dataDir, owner);
  await mkdir(artifacts, { recursive: true });
  await writeFile(
    join(artifacts, "notice.png"),
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
      "base64",
    ),
  );
}

async function pendingNoticeConsent(
  f: Awaited<ReturnType<typeof fixture>>,
  summary: string,
  extraSurfaces = 0,
) {
  const session = required(readSession(f.dataDir, "shp-1"));
  await noticePhoto(f, session.id);
  const consent = proposeConsent(
    {
      session: session.id,
      projectId: session.project,
      repository: "example/fixture",
      branch: session.branch,
      baseBranch: "main",
      manifest: {
        version: 1,
        repository: "example/fixture",
        baseBranch: "main",
        surfaces: [
          { kind: "CLI", id: "fixture", before: ["Before"], after: [summary], constraints: [] },
          ...Array.from({ length: extraSurfaces }, (_, index) => ({
            kind: "CLI" as const,
            id: `surface-${index}`,
            before: ["Before"],
            after: ["After"],
            constraints: [],
          })),
        ],
      },
      summary,
      manifestArtifact: "fixture-consent.md",
      images: ["notice.png"],
    },
    null,
  );
  writeInterfaceConsent(f.dataDir, consent);
  await writeFile(
    join(sessionArtifactsDir(f.dataDir, session.id), "fixture-consent.md"),
    "Local pending fixture; no protected consent receipt.\n",
  );
  writeSession(f.dataDir, {
    ...session,
    taskStatus: {
      state: "needs_input",
      revision: session.taskStatusRevision ?? 0,
      agentLaunchId: required(session.agentLaunchId),
      updatedAt: new Date().toISOString(),
      consentChallenge: consent.challenge,
    },
  });
  return consent;
}

describe("global Telegram default real service/store/API", () => {
  it.each([
    { operation: "complete", status: "completed" },
    { operation: "kill", status: "killed" },
  ])(
    "continues $operation worktree cleanup when the allocation journal is unreadable",
    async ({ operation, status }) => {
      const f = await fixture();
      const worktree = join(f.root, "terminal-worktree");
      await mkdir(worktree);
      f.seed("shp-1", "source", { worktree: true, worktreePath: worktree, status: "stopped" });
      native.panes.delete("shp-1");
      if (operation === "complete") {
        const actor = { kind: "agent", agent: "cursor", sessionId: "shp-1" } as const;
        const todo = await f
          .service()
          .mutateTodo(
            "shp-1",
            { action: "add", text: "Finish synthetic work", reason: "Completion prerequisite" },
            actor,
          );
        await f.service().mutateTodo(
          "shp-1",
          {
            action: "complete",
            itemId: required(todo.items[0]).id,
            reason: "Synthetic work finished",
          },
          actor,
        );
        await f
          .service()
          .writeSnapshot("shp-1", { content: "Finished synthetic work", final: true });
      }
      const journal = join(f.dataDir, "source-state", "telegram-topic-allocations", "shp-1.json");
      await mkdir(join(journal, ".."), { recursive: true });
      await writeFile(journal, "{unreadable");

      await expectHandoffResponse(await f.api("shp-1", operation, { prAction: "leave_open" }), 200);
      expect(readSession(f.dataDir, "shp-1")?.status).toBe(status);
      await expect(readdir(worktree)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(journal, "utf8")).toBe("{unreadable");
      expect(f.calls).toHaveLength(0);
    },
  );

  it("launches genuine Telegram DM ingress without a forum but refuses explicit source reply", async () => {
    const f = await fixture({ dmOnly: true });
    const bot = required(native.bots.find((entry) => entry.token === "fixture-token"));
    const handler = required(bot.handlers.get("message:text"));
    const ctx = context(1, "/spawn cursor Synthetic private task");
    await handler({
      ...ctx,
      message: {
        message_id: 900,
        text: ctx.message.text,
        chat: { id: 123, type: "private" },
        from: { id: 123 },
      },
    });
    expect(native.launches, JSON.stringify(ctx.reply.mock.calls)).toHaveLength(1);
    const sessionId = required(native.launches[0]);
    expect(readSession(f.dataDir, sessionId)?.status).toBe("running");
    expect(readTelegramReplyTarget(f.dataDir, sessionId)).toMatchObject({
      projectId: "source",
      sourceId: "bot",
      chatId: 123,
    });
    await expectHandoffResponse(
      await f.api(sessionId, "source-reply", { message: "Forum required" }),
      400,
      "not a configured forum",
    );
    expect(f.calls.filter((call) => call.method === "createForumTopic")).toHaveLength(0);
  });

  it("holds the predecessor on the exact unknown successor create across restart", async () => {
    const f = await fixture();
    await f.prepareHandoff();
    let claimed: ReturnType<typeof readTelegramHandoffAllocation> = null;
    f.setCreate(async () => {
      claimed = readTelegramHandoffAllocation(f.dataDir, "shp-1");
      const successor = required(claimed);
      expect(readTelegramAllocation(f.dataDir, successor.sessionId)).toMatchObject({
        ...successor,
        handoffSourceId: "shp-1",
        phase: "creating",
      });
      throw new Error("Synthetic successor create response lost");
    });
    const request = { agent: "cursor", idempotencyKey: "unknown-successor" };
    await expectHandoffResponse(await f.handoff(request), 400, "allocation outcome unknown");
    const fence = required(readTelegramHandoffAllocation(f.dataDir, "shp-1"));
    expect(fence).toEqual(claimed);
    expect(readTelegramAllocation(f.dataDir, fence.sessionId)).toMatchObject({
      ...fence,
      phase: "unknown",
    });
    expect(readTelegramAllocation(f.dataDir, "shp-1")).toBeNull();
    expect(readSession(f.dataDir, "shp-1")?.status).toBe("stopped");
    const ids = listSessions(f.dataDir)
      .map(({ id }) => id)
      .sort();
    await expectHandoffResponse(await f.handoff(request), 400, "unresolved successor allocation");
    await f.restart();
    await expectHandoffResponse(await f.handoff(request), 400, "unresolved successor allocation");
    await expectHandoffResponse(
      await f.handoff({ ...request, idempotencyKey: "fresh-unknown-successor" }),
      400,
      "unresolved successor allocation",
    );
    expect(
      listSessions(f.dataDir)
        .map(({ id }) => id)
        .sort(),
    ).toEqual(ids);
    expect(readTelegramHandoffAllocation(f.dataDir, "shp-1")).toEqual(fence);
    expect(f.calls.filter((call) => call.method === "createForumTopic")).toHaveLength(1);
    expect(f.calls.filter((call) => call.method === "deleteForumTopic")).toHaveLength(0);
    expect(native.launches).toHaveLength(0);
  });

  it.each([
    { outcome: "published", status: 500, retirement: "confirmed" },
    { outcome: "published", status: 500, retirement: "ambiguous" },
    { outcome: "rejected", status: 500, retirement: "confirmed" },
    { outcome: "deleted", status: 400, retirement: "confirmed" },
  ] as const)(
    "reconciles $outcome successor settlement with $retirement retirement",
    async ({ outcome, status, retirement }) => {
      const f = await fixture();
      await f.prepareHandoff();
      const request = { agent: "cursor", idempotencyKey: "interrupted-settlement" };
      if (outcome === "published") {
        const ensureTools = SessionSlots.ensureSessionSlotTool;
        const setup = vi.spyOn(SessionSlots, "ensureSessionSlotTool").mockImplementation((args) => {
          const fence = readTelegramHandoffAllocation(f.dataDir, "shp-1");
          if (fence?.sessionId === args.sessionId && fence.outcome === "published") {
            expect(readTelegramAllocation(f.dataDir, args.sessionId)?.phase).toBe("allocated");
            setup.mockRestore();
            throw new Error("Synthetic setup failure after topic publication");
          }
          return ensureTools(args);
        });
      }
      f.setCreate(async () => {
        if (outcome !== "published")
          native.failRemove = join(
            f.dataDir,
            "source-state",
            "telegram-handoff-allocations",
            "shp-1.json",
          );
        if (outcome === "rejected") {
          return Response.json(
            { ok: false, error_code: 400, description: "Synthetic definite rejection" },
            { status: 400 },
          );
        }
        if (outcome === "deleted") {
          const source = required(f.service().config.projects.source?.sources.bot);
          if (source.type !== "telegram") throw new Error("Expected synthetic Telegram source");
          source.chatId = -2002;
        }
        return 41;
      });
      await expectHandoffResponse(
        await f.handoff(request),
        status,
        outcome === "published" ? "Synthetic setup failure after topic publication" : undefined,
      );
      expect(native.failRemove).toBe("");
      expect(native.launches).toHaveLength(0);
      const fence = required(readTelegramHandoffAllocation(f.dataDir, "shp-1"));
      expect(fence.outcome).toBe(outcome);
      const retained = readTelegramAllocation(f.dataDir, fence.sessionId);
      if (outcome === "published") {
        expect(retained).toMatchObject({
          sessionId: fence.sessionId,
          attemptId: fence.attemptId,
          handoffSourceId: "shp-1",
          phase: "allocated",
        });
        expect(readTelegramReplyTarget(f.dataDir, fence.sessionId)?.messageThreadId).toBe(41);
      } else {
        expect(retained).toBeNull();
      }
      expect(f.calls.filter((call) => call.method === "createForumTopic")).toHaveLength(1);
      const deletes = () => f.calls.filter((call) => call.method === "deleteForumTopic");
      expect(deletes()).toHaveLength(outcome === "deleted" ? 1 : 0);
      await f.restart();
      if (retained) {
        const mismatch = { ...retained, attemptId: "another-attempt" };
        writeTelegramAllocation(f.dataDir, mismatch);
        await expectHandoffResponse(
          await f.handoff(request),
          400,
          "unresolved successor allocation",
        );
        expect(readTelegramHandoffAllocation(f.dataDir, "shp-1")).toEqual(fence);
        expect(readTelegramAllocation(f.dataDir, fence.sessionId)).toEqual(mismatch);
        expect(f.calls.filter((call) => call.method === "createForumTopic")).toHaveLength(1);
        writeTelegramAllocation(f.dataDir, retained);
      }
      const bindings = () => readTelegramBindings(f.dataDir, "source", "bot");
      if (outcome === "published") {
        expect(bindings().get("-1001:41")?.sessionId).toBe(fence.sessionId);
        await expectHandoffResponse(
          await f.api(fence.sessionId, "source-reply", { message: "Still fenced" }),
          400,
          "unresolved successor allocation",
        );
        expect(f.calls.filter((call) => call.method === "sendMessage")).toHaveLength(0);
        expect(readTelegramHandoffAllocation(f.dataDir, "shp-1")).toEqual(fence);
        if (!retained) throw new Error("Expected the published successor journal");
        const bot = required(native.bots.find((entry) => entry.token === "fixture-token"));
        const unwatch = required(bot.handlers.get("message:text"));
        const beforeUnwatch = readTelegramReplyTarget(f.dataDir, fence.sessionId);
        const effects = f.calls.length;
        await unwatch({ ...context(41, "/unwatch"), update: { update_id: 101 } });
        expect(readTelegramReplyTarget(f.dataDir, fence.sessionId)).toEqual(beforeUnwatch);
        expect(bindings().get("-1001:41")?.sessionId).toBe(fence.sessionId);
        expect(readTelegramAllocation(f.dataDir, fence.sessionId)).toEqual(retained);
        expect(readTelegramHandoffAllocation(f.dataDir, "shp-1")).toEqual(fence);
        expect(f.calls).toHaveLength(effects);
        const journal = join(
          f.dataDir,
          "source-state",
          "telegram-topic-allocations",
          `${fence.sessionId}.json`,
        );
        const registry = bindings();
        const oldBinding = required(registry.get("-1001:41"));
        registry.set("-1001:41", { ...oldBinding, sessionId: "another-owner" });
        writeTelegramBindings(f.dataDir, "source", "bot", registry.values());
        await expectHandoffResponse(
          await f.handoff(request),
          400,
          "unresolved successor allocation",
        );
        expect(deletes()).toHaveLength(0);
        expect(bindings().get("-1001:41")?.sessionId).toBe("another-owner");
        registry.set("-1001:41", oldBinding);
        writeTelegramBindings(f.dataDir, "source", "bot", registry.values());
        const failed = required(readSession(f.dataDir, fence.sessionId));
        writeSession(f.dataDir, { ...failed, status: "running" });
        await expectHandoffResponse(
          await f.handoff(request),
          400,
          "unresolved successor allocation",
        );
        expect(deletes()).toHaveLength(0);
        writeSession(f.dataDir, failed);
        const source = required(f.service().config.projects.source?.sources.bot);
        if (source.type !== "telegram") throw new Error("Expected synthetic Telegram source");
        const token = source.token;
        source.token = "different-fixture-token";
        await expectHandoffResponse(
          await f.handoff(request),
          400,
          "unresolved successor allocation",
        );
        expect(deletes()).toHaveLength(0);
        source.token = token;
        source.chatId = -2002;
        await expectHandoffResponse(
          await f.handoff(request),
          400,
          "unresolved successor allocation",
        );
        expect(deletes()).toHaveLength(0);
        source.chatId = -1001;
        // The confirmed branch also models a legacy fence without a journal.
        if (retirement === "confirmed") await rm(journal);
        await expectHandoffResponse(
          await f.api(fence.sessionId, "kill", { prAction: "leave_open" }),
          200,
        );
        expect(readSession(f.dataDir, fence.sessionId)?.status).toBe("killed");
        writeTelegramTopicGcClock(f.dataDir, Date.now() - 25 * 60 * 60_000);
        await (
          f.service() as unknown as { runTelegramTopicGcSweep(): Promise<void> }
        ).runTelegramTopicGcSweep();
        expect(deletes()).toHaveLength(0);
        expect(bindings().get("-1001:41")?.sessionId).toBe(fence.sessionId);
        expect(readTelegramReplyTarget(f.dataDir, fence.sessionId)?.messageThreadId).toBe(41);
        expect(readTelegramHandoffAllocation(f.dataDir, "shp-1")).toEqual(fence);
        if (retirement === "confirmed") {
          await expectHandoffResponse(
            await f.handoff(request),
            400,
            "unresolved successor allocation",
          );
          expect(deletes()).toHaveLength(0);
          // Restore the original private fixture evidence before testing known settlement.
          writeTelegramAllocation(f.dataDir, retained);
          f.setDelete(async () =>
            Response.json(
              { ok: false, error_code: 400, description: "MESSAGE_THREAD_NOT_FOUND" },
              { status: 400 },
            ),
          );
        }
      }
      if (retirement === "ambiguous") {
        let loseResponse: (() => void) | undefined;
        f.setDelete(
          () =>
            new Promise<Response>((_resolve, reject) => {
              loseResponse = () => reject(new Error("Synthetic successor delete response lost"));
            }),
        );
        const handoff = f.handoff(request);
        try {
          await vi.waitFor(() => expect(loseResponse).toBeDefined());
          const bot = required(native.bots.find((entry) => entry.token === "fixture-token"));
          const handler = required(bot.handlers.get("message:text"));
          await handler({ ...context(99, ""), update: { update_id: 321 } });
          expect(readTelegramLastUpdateId(f.dataDir, "source", "bot")).toBe(321);
          expect(bindings().get("-1001:41")?.sessionId).toBe(fence.sessionId);
        } finally {
          loseResponse?.();
        }
        await expectHandoffResponse(await handoff, 400, "unresolved successor allocation");
        expect(deletes()).toHaveLength(1);
        await f.restart();
        await expectHandoffResponse(
          await f.handoff({ agent: "cursor", idempotencyKey: "another-retirement-attempt" }),
          400,
          "unresolved successor allocation",
        );
        expect(deletes()).toHaveLength(1);
        expect(f.calls.filter((call) => call.method === "createForumTopic")).toHaveLength(1);
        expect(readTelegramHandoffAllocation(f.dataDir, "shp-1")).toEqual(fence);
        expect(readTelegramAllocation(f.dataDir, fence.sessionId)?.phase).toBe("cleanup_pending");
        expect(bindings().get("-1001:41")?.sessionId).toBe(fence.sessionId);
        expect(readTelegramReplyTarget(f.dataDir, fence.sessionId)?.messageThreadId).toBe(41);
        return;
      }
      f.setCreate(async () => {
        if (outcome === "published") {
          expect(deletes()).toHaveLength(1);
          expect(bindings().has("-1001:41")).toBe(false);
          expect(readTelegramReplyTarget(f.dataDir, fence.sessionId)).toBeNull();
        }
        return 42;
      });
      await expectHandoffResponse(await f.handoff(request), 200);
      expect(readTelegramHandoffAllocation(f.dataDir, "shp-1")).toBeNull();
      expect(readTelegramAllocation(f.dataDir, fence.sessionId)).toBeNull();
      expect(f.calls.filter((call) => call.method === "createForumTopic")).toHaveLength(2);
      expect(deletes()).toHaveLength(outcome === "rejected" ? 0 : 1);
      if (outcome === "published") {
        expect(deletes()[0]?.body).toMatchObject({ chat_id: -1001, message_thread_id: 41 });
        expect(bindings().get("-1001:42")?.sessionId).toBe(native.launches[0]);
      }
    },
  );

  it("reuses the committed successor after the journal unlink precedes an interrupted fence unlink", async () => {
    const f = await fixture();
    await f.prepareHandoff();
    native.failRemove = join(
      f.dataDir,
      "source-state",
      "telegram-handoff-allocations",
      "shp-1.json",
    );
    const request = { agent: "cursor", idempotencyKey: "committed-successor" };
    await expectHandoffResponse(await f.handoff(request), 200);
    expect(native.failRemove).toBe("");
    const fence = required(readTelegramHandoffAllocation(f.dataDir, "shp-1"));
    expect(fence.outcome).toBe("committed");
    expect(readSession(f.dataDir, "shp-1")?.status).toBe("completed");
    expect(readTelegramAllocation(f.dataDir, fence.sessionId)).toBeNull();
    expect(readTelegramReplyTarget(f.dataDir, fence.sessionId)?.messageThreadId).toBe(41);
    await f.restart();
    const replay = await f.handoff(request);
    await expectHandoffResponse(replay.clone(), 200);
    expect(await replay.json()).toMatchObject({ id: fence.sessionId, replayed: true });
    await expectHandoffResponse(
      await f.api(fence.sessionId, "source-reply", { message: "Use committed topic" }),
      200,
    );
    expect(readTelegramHandoffAllocation(f.dataDir, "shp-1")).toBeNull();
    expect(readTelegramBindings(f.dataDir, "source", "bot").get("-1001:41")?.sessionId).toBe(
      fence.sessionId,
    );
    expect(f.calls.filter((call) => call.method === "createForumTopic")).toHaveLength(1);
    expect(f.calls.filter((call) => call.method === "deleteForumTopic")).toHaveLength(0);
  });

  it("does not treat an absent successor journal as proof of handoff settlement", async () => {
    const f = await fixture();
    await f.prepareHandoff();
    const fence = { sessionId: "absent-successor", attemptId: "unproven-attempt" };
    writeTelegramHandoffAllocation(f.dataDir, "shp-1", fence);
    await expectHandoffResponse(await f.handoff(), 400, "unresolved successor allocation");
    expect(readTelegramHandoffAllocation(f.dataDir, "shp-1")).toEqual(fence);
    expect(f.calls).toHaveLength(0);
    expect(native.launches).toHaveLength(0);
  });

  it("returns the committed handoff receipt and cleans up worktree despite persistent retirement failure", async () => {
    const f = await fixture();
    await f.prepareHandoff();
    const fault = {
      path: join(f.dataDir, "source-state", "telegram-handoff-allocations", "shp-1.json"),
      attempts: 0,
    };
    native.beforeLaunch = () => {
      native.retirementFault = fault;
    };
    const request = { agent: "cursor", idempotencyKey: "persistent-retirement-failure" };
    const first = await f.handoff(request);
    await expectHandoffResponse(first, 200);
    const receipt = await readHandoffReceipt(first);
    const fence = required(readTelegramHandoffAllocation(f.dataDir, "shp-1"));
    const successor = fence.sessionId;
    expect(receipt.id).toBe(successor);
    expect(readSession(f.dataDir, "shp-1")?.telegramHandoffCompletion).toEqual({
      sessionId: successor,
      attemptId: fence.attemptId,
    });
    expect(fence.outcome).toBe("published");
    expect(fault.attempts).toBe(1);
    const journalPath = join(
      f.dataDir,
      "source-state",
      "telegram-topic-allocations",
      `${successor}.json`,
    );
    const journalBefore = await readFile(journalPath, "utf8");
    const fenceBefore = await readFile(fault.path, "utf8");
    const binding = readTelegramBindings(f.dataDir, "source", "bot").get("-1001:41");
    const target = readTelegramReplyTarget(f.dataDir, successor);
    const effects = f.calls.length;
    await f.restart();

    const replay = await f.handoff(request);
    await expectHandoffResponse(replay, 200);
    expect(await replay.json()).toMatchObject({
      id: successor,
      movedTodoItems: receipt.movedTodoItems,
      replayed: true,
    });
    expect(fault.attempts).toBe(2);
    expect(f.calls).toHaveLength(effects);

    const worktree = join(f.root, "terminal-worktree");
    await mkdir(worktree);
    writeSession(f.dataDir, {
      ...required(readSession(f.dataDir, successor)),
      project: "source",
      workspaceId: successor,
      worktree: true,
      worktreePath: worktree,
    });
    await expectHandoffResponse(await f.api(successor, "kill", { prAction: "leave_open" }), 200);
    expect(readSession(f.dataDir, successor)?.status).toBe("killed");
    await expect(readdir(worktree)).rejects.toMatchObject({ code: "ENOENT" });
    expect(fault.attempts).toBe(3);
    expect(f.calls).toHaveLength(effects);
    expect(await readFile(journalPath, "utf8")).toBe(journalBefore);
    expect(await readFile(fault.path, "utf8")).toBe(fenceBefore);
    expect(readTelegramBindings(f.dataDir, "source", "bot").get("-1001:41")).toEqual(binding);
    expect(readTelegramReplyTarget(f.dataDir, successor)).toEqual(target);
  });

  it.each(["keyed marker write", "unkeyed marker write", "committed journal unlink"] as const)(
    "recovers exact nondefault ownership after an interrupted %s",
    async (interruption) => {
      const f = await fixture({ carriedForum: true });
      await f.prepareHandoff();
      const target = {
        sessionId: "shp-1",
        projectId: "source",
        sourceId: "other",
        chatId: -2002,
        messageThreadId: 66,
      };
      writeTelegramReplyTarget(f.dataDir, target);
      writeTelegramBindings(f.dataDir, "source", "other", [target]);
      const currentTools = SessionSlots.ensureSessionSlotTool;
      const setup = vi.spyOn(SessionSlots, "ensureSessionSlotTool").mockImplementation((args) => {
        const fence = readTelegramHandoffAllocation(f.dataDir, "shp-1");
        if (fence?.sessionId === args.sessionId && fence.outcome === "published") {
          if (interruption === "committed journal unlink")
            native.failRemove = join(
              f.dataDir,
              "source-state",
              "telegram-topic-allocations",
              `${args.sessionId}.json`,
            );
          else native.failRename = "telegram-handoff-allocations/shp-1.json";
          setup.mockRestore();
        }
        return currentTools(args);
      });
      const request =
        interruption === "keyed marker write"
          ? { agent: "cursor", idempotencyKey: "completed-before-marker" }
          : { agent: "cursor" };
      const response = await f.handoff(request);
      await expectHandoffResponse(response, 200);
      const fence = required(readTelegramHandoffAllocation(f.dataDir, "shp-1"));
      expect((await readHandoffReceipt(response)).id).toBe(fence.sessionId);
      expect(fence.outcome).toBe(
        interruption === "committed journal unlink" ? "committed" : "published",
      );
      expect(native.failRemove).toBe("");
      expect(native.failRename).toBe("");
      const completed = required(readSession(f.dataDir, "shp-1"));
      expect(completed.status).toBe("completed");
      expect(completed.telegramHandoffCompletion).toEqual({
        sessionId: fence.sessionId,
        attemptId: fence.attemptId,
      });
      expect(readTelegramReplyTarget(f.dataDir, "shp-1")).toBeNull();
      expect(readTelegramAllocation(f.dataDir, fence.sessionId)?.phase).toBe("allocated");
      expect(readTelegramReplyTarget(f.dataDir, fence.sessionId)?.chatId).toBe(-2002);
      await f.restart();
      if (interruption === "keyed marker write") {
        writeSession(f.dataDir, {
          ...completed,
          telegramHandoffCompletion: {
            sessionId: fence.sessionId,
            attemptId: "unproven-attempt",
          },
        });
        const effects = f.calls.length;
        await expectHandoffResponse(
          await f.api(fence.sessionId, "source-reply", { message: "Unproven completion" }),
          400,
          "unresolved successor allocation",
        );
        expect(f.calls).toHaveLength(effects);
        expect(readTelegramHandoffAllocation(f.dataDir, "shp-1")).toEqual(fence);
        writeSession(f.dataDir, completed);
        const replay = await f.handoff(request);
        await expectHandoffResponse(replay, 200);
        expect(await replay.json()).toMatchObject({ id: fence.sessionId, replayed: true });
        await expectHandoffResponse(
          await f.api(fence.sessionId, "source-reply", { message: "Keep the nondefault topic" }),
          200,
        );
        expect(
          f.calls.find(
            (call) =>
              call.method === "sendMessage" &&
              String(call.body.text).includes("Keep the nondefault topic"),
          ),
        ).toMatchObject({ token: "other-token", body: { chat_id: -2002, message_thread_id: 41 } });
        expect(f.calls.filter((call) => call.method === "createForumTopic")).toHaveLength(1);
        expect(readTelegramBindings(f.dataDir, "source", "other").get("-2002:41")?.sessionId).toBe(
          fence.sessionId,
        );
      } else {
        expect(completed.handoffIdempotency).toBeUndefined();
        await f
          .service()
          .writeSnapshot(fence.sessionId, { content: "Onward handoff", final: false });
        const onward = await f.api(
          fence.sessionId,
          "handoff",
          { agent: "cursor" },
          {
            "x-spur-origin": "cli",
            "x-spur-caller-session": fence.sessionId,
          },
        );
        await expectHandoffResponse(onward, 200);
        const onwardId = (await readHandoffReceipt(onward)).id;
        expect(readTelegramReplyTarget(f.dataDir, onwardId)).toMatchObject({
          sourceId: "other",
          chatId: -2002,
          messageThreadId: 42,
        });
        expect(
          f.calls
            .filter((call) => call.method === "createForumTopic")
            .map(({ body }) => body.chat_id),
        ).toEqual([-2002, -2002]);
        expect(
          f.calls
            .filter((call) => call.method === "deleteForumTopic")
            .map(({ body }) => body.message_thread_id),
        ).toEqual([66, 41]);
      }
      expect(readTelegramHandoffAllocation(f.dataDir, "shp-1")).toBeNull();
      expect(readTelegramAllocation(f.dataDir, fence.sessionId)).toBeNull();
    },
  );

  it("holds a legacy outcome-less successor delete across terminal cleanup and GC", async () => {
    const f = await fixture();
    const sessionId = "shp-2";
    f.seed(sessionId, "spur-shepherd", { status: "errored", handoffSourceId: "shp-1" });
    const allocation = {
      sessionId,
      attemptId: "legacy-delete",
      handoffSourceId: "shp-1",
      route: f.route(),
      phase: "cleanup_pending",
      messageThreadId: 76,
      topicName: "legacy ambiguous delete",
    } as const;
    const target = {
      sessionId,
      projectId: "source",
      sourceId: "bot",
      chatId: -1001,
      messageThreadId: 76,
    };
    writeTelegramAllocation(f.dataDir, allocation);
    writeTelegramHandoffAllocation(f.dataDir, "shp-1", allocation);
    writeTelegramReplyTarget(f.dataDir, target);
    writeTelegramBindings(f.dataDir, "source", "bot", [target]);
    await expectHandoffResponse(await f.api(sessionId, "kill", { prAction: "leave_open" }), 200);
    await f.restart();
    writeTelegramTopicGcClock(f.dataDir, Date.now() - 25 * 60 * 60_000);
    await (
      f.service() as unknown as { runTelegramTopicGcSweep(): Promise<void> }
    ).runTelegramTopicGcSweep();
    expect(readTelegramAllocation(f.dataDir, sessionId)).toEqual(allocation);
    expect(readTelegramHandoffAllocation(f.dataDir, "shp-1")).toEqual({
      sessionId,
      attemptId: "legacy-delete",
    });
    expect(readTelegramReplyTarget(f.dataDir, sessionId)).toMatchObject(target);
    expect(readTelegramBindings(f.dataDir, "source", "bot").get("-1001:76")?.sessionId).toBe(
      sessionId,
    );
    expect(f.calls).toHaveLength(0);
  });

  it.each(["switched forum", "missing exact binding", "pending deletion"] as const)(
    "daily GC preserves a journal with %s",
    async (scenario) => {
      const f = await fixture();
      const sessionId = "shp-1";
      const route = f.route();
      const allocation = {
        sessionId,
        attemptId: "sweep-attempt",
        route,
        phase: scenario === "pending deletion" ? "cleanup_pending" : "allocated",
        messageThreadId: 76,
        topicName: "sweep fixture",
      } satisfies TelegramTopicAllocation;
      const target = {
        sessionId,
        projectId: route.projectId,
        sourceId: route.sourceId,
        chatId: route.chatId,
        messageThreadId: allocation.messageThreadId,
      };
      f.seed(sessionId, "spur-shepherd", { status: "completed" });
      writeTelegramAllocation(f.dataDir, allocation);
      writeTelegramReplyTarget(f.dataDir, target);
      writeTelegramBindings(
        f.dataDir,
        route.projectId,
        route.sourceId,
        scenario === "missing exact binding" ? [] : [target],
      );
      const bindingsBefore = readTelegramBindings(f.dataDir, route.projectId, route.sourceId);
      if (scenario === "switched forum") {
        const source = required(
          f.service().config.projects[route.projectId]?.sources[route.sourceId],
        );
        if (source.type !== "telegram") throw new Error("Expected Telegram fixture source");
        source.chatId = -2002;
      }
      writeTelegramTopicGcClock(f.dataDir, Date.now() - 25 * 60 * 60_000);
      await (
        f.service() as unknown as { runTelegramTopicGcSweep(): Promise<void> }
      ).runTelegramTopicGcSweep();
      expect(f.calls).toHaveLength(0);
      expect(readTelegramAllocation(f.dataDir, sessionId)).toEqual(allocation);
      expect(readTelegramReplyTarget(f.dataDir, sessionId)).toMatchObject(target);
      expect(readTelegramBindings(f.dataDir, route.projectId, route.sourceId)).toEqual(
        bindingsBefore,
      );
    },
  );

  it.each([
    ["settled", "bound"],
    ["rejected", "bound"],
    ["settled", "journal-only"],
    ["rejected", "journal-only"],
  ] as const)("caps %s %s journal deletions at 20 sessions", async (outcome, ownership) => {
    const f = await fixture();
    const route = f.route();
    const topics = Array.from({ length: 21 }, (_, index) => ({
      sessionId: `sweep-${String(index).padStart(2, "0")}`,
      chatId: route.chatId,
      messageThreadId: 100 + index,
    }));
    for (const topic of topics) {
      f.seed(topic.sessionId, "spur-shepherd", { status: "completed" });
      writeTelegramAllocation(f.dataDir, {
        sessionId: topic.sessionId,
        attemptId: topic.sessionId,
        route,
        phase: "allocated",
        messageThreadId: topic.messageThreadId,
        topicName: "sweep fixture",
      });
    }
    if (ownership === "bound")
      writeTelegramBindings(f.dataDir, route.projectId, route.sourceId, topics);
    if (outcome === "rejected") {
      f.setDelete(
        async () =>
          new Response(JSON.stringify({ ok: false, description: "Forbidden" }), { status: 403 }),
      );
    }
    writeTelegramTopicGcClock(f.dataDir, Date.now() - 25 * 60 * 60_000);
    await (
      f.service() as unknown as { runTelegramTopicGcSweep(): Promise<void> }
    ).runTelegramTopicGcSweep();
    expect(
      f.calls.map(({ method, body }) => [method, body.chat_id, body.message_thread_id]),
    ).toEqual(
      topics
        .slice(0, 20)
        .map(({ chatId, messageThreadId }) => ["deleteForumTopic", chatId, messageThreadId]),
    );
    for (const { sessionId, messageThreadId } of topics.slice(0, 20)) {
      const journal = readTelegramAllocation(f.dataDir, sessionId);
      if (outcome === "settled") expect(journal).toBeNull();
      else expect(journal).toMatchObject({ phase: "cleanup_pending", messageThreadId });
    }
    const remaining = required(topics[20]);
    expect(readTelegramAllocation(f.dataDir, remaining.sessionId)).toMatchObject({
      phase: "allocated",
      messageThreadId: remaining.messageThreadId,
    });
    expect([...readTelegramBindings(f.dataDir, route.projectId, route.sourceId).values()]).toEqual(
      ownership === "journal-only" ? [] : outcome === "settled" ? [remaining] : topics,
    );
  });

  it("preserves a lost daily delete through cursor persistence and restarted repeat kill", async () => {
    const f = await fixture();
    const sessionId = "shp-1";
    const route = f.route();
    const allocation = {
      sessionId,
      attemptId: "lost-sweep-delete",
      route,
      phase: "allocated",
      messageThreadId: 76,
      topicName: "sweep fixture",
    } satisfies TelegramTopicAllocation;
    const target = {
      sessionId,
      projectId: route.projectId,
      sourceId: route.sourceId,
      chatId: route.chatId,
      messageThreadId: allocation.messageThreadId,
    };
    f.seed(sessionId, "spur-shepherd", { status: "killed" });
    writeTelegramAllocation(f.dataDir, allocation);
    writeTelegramReplyTarget(f.dataDir, target);
    writeTelegramBindings(f.dataDir, route.projectId, route.sourceId, [target]);
    recordManagedTelegramTopic(f.dataDir, target);
    const receiptPath = join(
      f.dataDir,
      "source-state",
      "telegram-managed-topics",
      `${target.chatId}:${target.messageThreadId}.json`,
    );
    const receiptBefore = await readFile(receiptPath, "utf8");
    const targetBefore = readTelegramReplyTarget(f.dataDir, sessionId);
    const bindingsBefore = readTelegramBindings(f.dataDir, route.projectId, route.sourceId);
    const pending = { ...allocation, phase: "cleanup_pending" };
    let journalAtDelete: TelegramTopicAllocation | null | undefined;
    f.setDelete(async () => {
      journalAtDelete = readTelegramAllocation(f.dataDir, sessionId);
      throw new Error("fixture lost delete response");
    });
    const sweep = async () => {
      writeTelegramTopicGcClock(f.dataDir, Date.now() - 25 * 60 * 60_000);
      await (
        f.service() as unknown as { runTelegramTopicGcSweep(): Promise<void> }
      ).runTelegramTopicGcSweep();
    };
    await sweep();
    expect(journalAtDelete).toEqual(pending);
    const expectedCalls = [
      {
        method: "deleteForumTopic",
        token: "fixture-token",
        body: { chat_id: target.chatId, message_thread_id: target.messageThreadId },
      },
    ];
    const expectHeld = async () => {
      expect(f.calls).toEqual(expectedCalls);
      expect(readTelegramAllocation(f.dataDir, sessionId)).toEqual(pending);
      expect(readTelegramReplyTarget(f.dataDir, sessionId)).toEqual(targetBefore);
      expect(readTelegramBindings(f.dataDir, route.projectId, route.sourceId)).toEqual(
        bindingsBefore,
      );
      expect(await readFile(receiptPath, "utf8")).toBe(receiptBefore);
    };
    await expectHeld();
    const bot = required(native.bots.find((entry) => entry.token === "fixture-token"));
    const handler = required(bot.handlers.get("message:text"));
    await handler({ ...context(76, ""), update: { update_id: 321 } });
    expect(readTelegramLastUpdateId(f.dataDir, route.projectId, route.sourceId)).toBe(321);
    await expectHeld();
    await expectHandoffResponse(await f.api(sessionId, "kill", { prAction: "leave_open" }), 200);
    await expectHeld();
    await f.restart();
    await expectHandoffResponse(await f.api(sessionId, "kill", { prAction: "leave_open" }), 200);
    await sweep();
    await expectHeld();
  });

  it.each(["before outbound effect", "during photo upload"] as const)(
    "settles the old question placeholder when a web answer lands %s",
    async (when) => {
      const f = await fixture();
      await f.service().ensureTelegramTopic("shp-1");
      const oldPlaceholder = 901;
      const newPlaceholder = 902;
      writeTelegramReplyTarget(f.dataDir, {
        ...required(readTelegramReplyTarget(f.dataDir, "shp-1")),
        statusMessageId: oldPlaceholder,
      });
      await noticePhoto(f, "shp-1");
      await expectHandoffResponse(
        await f.api(
          "shp-1",
          "task-status",
          {
            state: "needs_input",
            revision: 0,
            agentLaunchId: "synthetic-shp-1",
            questions: [
              {
                question: "Photo question already answered",
                options: [{ text: "Continue", value: "go" }],
                ...(when === "during photo upload" ? { images: ["notice.png"] } : {}),
              },
              {
                question: "Next live question",
                options: [{ text: "Next", value: "next" }],
              },
            ],
          },
          { "x-spur-caller-session": "shp-1" },
        ),
        200,
      );
      const request = required((await f.service().readTaskStatus("shp-1")).request);
      let release: (() => void) | undefined;
      const barrier = () =>
        new Promise<void>((resolve) => {
          release = resolve;
        });
      if (when === "during photo upload") {
        f.setSend(async (call) => {
          if (call.method === "sendPhoto") await barrier();
        });
      } else {
        const send = TelegramTransport.sendTelegramReply;
        vi.spyOn(TelegramTransport, "sendTelegramReply").mockImplementation(async (...args) => {
          if (args[2].includes("Photo question already answered")) await barrier();
          return send(...args);
        });
      }
      const notice = f.tick();
      try {
        await vi.waitFor(() => expect(release).toBeDefined());
        const claimed = required(readTelegramReplyTarget(f.dataDir, "shp-1"));
        expect(claimed.statusMessageId).toBeUndefined();
        writeTelegramReplyTarget(f.dataDir, { ...claimed, statusMessageId: newPlaceholder });
        let answered: Response | undefined;
        const answer = f
          .api("shp-1", "answer", { requestId: request.id, questionIndex: 0, value: "go" })
          .then((response) => {
            answered = response;
          });
        await vi.waitFor(() => expect(answered?.status).toBe(200), { timeout: 2_000 });
        await answer;
      } finally {
        release?.();
      }
      await notice;
      await f.drainNotices();
      expect(f.calls.filter((call) => call.method === "sendMessage")).toHaveLength(0);
      const edits = f.calls.filter((call) => call.method === "editMessageText");
      expect(edits).toHaveLength(1);
      expect(edits[0]?.body).toMatchObject({
        message_id: newPlaceholder,
        text: expect.stringContaining("Next live question"),
      });
      expect(f.calls.filter((call) => call.method === "deleteMessage")).toMatchObject([
        { body: { chat_id: -1001, message_id: oldPlaceholder } },
      ]);
      const photos = when === "during photo upload" ? 1 : 0;
      expect(f.calls.filter((call) => call.method === "sendPhoto")).toHaveLength(photos);
      expect(
        findTelegramQuestionMessages(f.dataDir, "source", "bot", -1001, `${request.id}:0`),
      ).toEqual(photos ? [FIRST_TELEGRAM_MESSAGE_ID] : []);
      expect(
        findTelegramQuestionMessages(f.dataDir, "source", "bot", -1001, `${request.id}:1`),
      ).toEqual([newPlaceholder]);
      expect(readTelegramChoices(f.dataDir, "source", "bot")).toMatchObject([
        { requestId: request.id, questionIndex: 1, value: "next" },
      ]);
      expect(readTelegramReplyTarget(f.dataDir, "shp-1")?.lastPostedQuestion).toBe(
        `${request.id}:1`,
      );
    },
  );

  it("posts only the current question when a web answer waits behind the first topic create", async () => {
    const f = await fixture();
    await expectHandoffResponse(
      await f.api(
        "shp-1",
        "task-status",
        {
          state: "needs_input",
          revision: 0,
          agentLaunchId: "synthetic-shp-1",
          questions: [
            { question: "Already answered", options: [{ text: "Continue", value: "go" }] },
            { question: "Current question", options: [{ text: "Continue", value: "go" }] },
          ],
        },
        { "x-spur-caller-session": "shp-1" },
      ),
      200,
    );
    const request = required((await f.service().readTaskStatus("shp-1")).request);
    let releaseCreate = (_topic: number): void => {
      throw new Error("Missing create barrier");
    };
    let markCreateStarted: () => void;
    const createStarted = new Promise<void>((resolve) => {
      markCreateStarted = resolve;
    });
    f.setCreate(
      () =>
        new Promise<number>((resolve) => {
          releaseCreate = resolve;
          markCreateStarted();
        }),
    );
    const notice = f.tick();
    await createStarted;
    let markAnswerPending: () => void;
    const answerPending = new Promise<void>((resolve) => {
      markAnswerPending = resolve;
    });
    const answerRequest = f.service().answerRequest.bind(f.service());
    vi.spyOn(f.service(), "answerRequest").mockImplementation((...args) => {
      const result = answerRequest(...args);
      markAnswerPending();
      return result;
    });
    const answer = f.api("shp-1", "answer", {
      requestId: request.id,
      questionIndex: 0,
      value: "go",
    });
    await answerPending;
    releaseCreate(41);
    await expectHandoffResponse(await answer, 200);
    await notice;
    await f.drainNotices();
    const messages = f.calls.filter((call) => call.method === "sendMessage");
    expect(messages).toHaveLength(1);
    expect(messages[0]?.body.text).toContain("Current question");
    expect(readTelegramReplyTarget(f.dataDir, "shp-1")?.lastPostedQuestion).toBe(`${request.id}:1`);
  });

  it("unbound Shepherd sends through a registered-only default and owns a durable topic", async () => {
    const f = await fixture();
    const before = await f.api("shp-1", "source-info");
    expect(await before.json()).toEqual({ sessionId: "shp-1", source: null });
    expect((await f.api("shp-1", "source-reply", { message: "hello" })).status).toBe(200);
    const target = required(readTelegramReplyTarget(f.dataDir, "shp-1"));
    expect(target).toMatchObject({
      projectId: "source",
      sourceId: "bot",
      chatId: -1001,
      messageThreadId: 41,
    });
    expect(readTelegramBindings(f.dataDir, "source", "bot").get("-1001:41")?.sessionId).toBe(
      "shp-1",
    );
    expect(readTelegramAllocation(f.dataDir, "shp-1")).toBeNull();
    await f.restart();
    expect((await f.api("shp-1", "source-reply", { message: "again" })).status).toBe(200);
    expect(f.calls.filter((call) => call.method === "createForumTopic")).toHaveLength(1);
    expect((await f.api("dst-1", "source-reply", { message: "separate" })).status).toBe(200);
    expect(readTelegramReplyTarget(f.dataDir, "dst-1")?.messageThreadId).not.toBe(
      target.messageThreadId,
    );
  });

  it("reports a lazily created unbound topic without deleting it or a stopped topic", async () => {
    const f = await fixture();
    for (const sessionId of ["shp-1", "dst-1"]) {
      expect((await f.api(sessionId, "source-reply", { message: "prepare topic" })).status).toBe(
        200,
      );
    }
    const target = required(readTelegramReplyTarget(f.dataDir, "shp-1"));
    const stoppedTarget = required(readTelegramReplyTarget(f.dataDir, "dst-1"));
    const key = `${target.chatId}:${target.messageThreadId}`;
    writeSession(f.dataDir, { ...required(readSession(f.dataDir, "shp-1")), status: "completed" });
    writeSession(f.dataDir, { ...required(readSession(f.dataDir, "dst-1")), status: "stopped" });
    writeTelegramBindings(f.dataDir, target.projectId, target.sourceId, [], {
      preserveExisting: true,
      removeKeys: [key],
    });
    await f.restart();
    const callsBeforeSweep = f.calls.length;
    writeTelegramTopicGcClock(f.dataDir, Date.now() - 25 * 60 * 60_000);
    await (
      f.service() as unknown as { runTelegramTopicGcSweep(): Promise<void> }
    ).runTelegramTopicGcSweep();
    expect(f.calls).toHaveLength(callsBeforeSweep);
    expect(
      readEventLog(f.dataDir)
        .filter(({ event }) => event === "source.telegram.topic_gc.managed_orphan_candidate")
        .map(({ sessionId, details }) => ({ sessionId, details })),
    ).toEqual([
      {
        sessionId: "shp-1",
        details: { chatId: target.chatId, messageThreadId: target.messageThreadId },
      },
    ]);
    expect(readTelegramReplyTarget(f.dataDir, "shp-1")).toEqual(target);
    expect(readTelegramReplyTarget(f.dataDir, "dst-1")).toEqual(stoppedTarget);
    expect(
      readTelegramBindings(f.dataDir, stoppedTarget.projectId, stoppedTarget.sourceId).get(
        `${stoppedTarget.chatId}:${stoppedTarget.messageThreadId}`,
      )?.sessionId,
    ).toBe("dst-1");
  });

  it("concurrent reply and declared attention share one allocation", async () => {
    const f = await fixture();
    let release: (topic: number) => void = () => {
      throw new Error("Missing creation barrier");
    };
    f.setCreate(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    expect(
      (
        await f.api(
          "shp-1",
          "task-status",
          {
            state: "needs_input",
            revision: 0,
            agentLaunchId: "synthetic-shp-1",
            questions: [{ question: "Concurrent question" }],
          },
          { "x-spur-caller-session": "shp-1" },
        )
      ).status,
    ).toBe(200);
    const attention = f.tick();
    const first = f.api("shp-1", "source-reply", { message: "one" });
    const second = f.api("shp-1", "source-reply", { message: "two" });
    await vi.waitFor(() =>
      expect(f.calls.filter((call) => call.method === "createForumTopic")).toHaveLength(1),
    );
    release(51);
    await attention;
    expect((await first).status).toBe(200);
    expect((await second).status).toBe(200);
    expect(f.calls.filter((call) => call.method === "createForumTopic")).toHaveLength(1);
  });

  it("preserves an explicit valid binding despite another global default", async () => {
    const f = await fixture();
    const project = required(f.service().config.projects.source);
    project.sources.other = {
      type: "telegram",
      token: "other-token",
      chatId: -2002,
      runOnStart: false,
    };
    writeTelegramBindings(f.dataDir, "source", "other", [
      { sessionId: "shp-1", chatId: -2002, messageThreadId: 66 },
    ]);
    writeTelegramReplyTarget(f.dataDir, {
      sessionId: "shp-1",
      projectId: "source",
      sourceId: "other",
      chatId: -2002,
      messageThreadId: 66,
    });
    expect((await f.api("shp-1", "source-reply", { message: "bound" })).status).toBe(200);
    expect(f.calls.filter((call) => call.method === "createForumTopic")).toHaveLength(0);
    expect(f.calls.find((call) => call.method === "sendMessage")).toMatchObject({
      token: "other-token",
      body: { chat_id: -2002, message_thread_id: 66 },
    });
    writeTelegramBindings(f.dataDir, "source", "other", [
      { sessionId: "dst-1", chatId: -2002, messageThreadId: 66 },
    ]);
    expect((await f.api("shp-1", "source-reply", { message: "refuse theft" })).status).toBe(400);
  });

  it("UNKNOWN survives restart, caller retry and predecessor handoff without a successor", async () => {
    const f = await fixture();
    await f.prepareHandoff();
    f.setCreate(async () => {
      throw new TypeError("Synthetic accepted create response lost");
    });
    expect((await f.api("shp-1", "source-reply", { message: "lost" })).status).toBe(400);
    const journal = required(readTelegramAllocation(f.dataDir, "shp-1"));
    expect(journal.phase).toBe("unknown");
    await f.restart();
    expect((await f.api("shp-1", "source-reply", { message: "retry" })).status).toBe(400);
    const before = listSessions(f.dataDir).map((session) => session.id);
    await expectHandoffResponse(
      await f.handoff(),
      400,
      "Telegram handoff unavailable: unresolved unknown allocation",
    );
    expect(listSessions(f.dataDir).map((session) => session.id)).toEqual(before);
    expect(readSession(f.dataDir, "shp-1")?.status).toBe("running");
    expect(readTelegramAllocation(f.dataDir, "shp-1")).toEqual(journal);
    expect(native.launches).toHaveLength(0);
    expect(f.calls.filter((call) => call.method === "createForumTopic")).toHaveLength(1);
  });

  it.each(["allocated", "cleanup_pending"] as const)(
    "predecessor %s journal blocks handoff until settled",
    async (phase) => {
      const f = await fixture();
      await f.prepareHandoff();
      writeTelegramAllocation(f.dataDir, {
        sessionId: "shp-1",
        attemptId: "partial",
        route: f.route(),
        phase,
        messageThreadId: 71,
        topicName: "synthetic topic",
      });
      await expectHandoffResponse(
        await f.handoff(),
        400,
        `Telegram handoff unavailable: unresolved ${phase} allocation`,
      );
      expect(native.launches).toHaveLength(0);
      expect(readTelegramAllocation(f.dataDir, "shp-1")?.phase).toBe(phase);
      expect(f.calls).toHaveLength(0);
    },
  );

  it.each(["reply-targets/shp-1.json", "source/bot.json"])(
    "resumes partial publication after filesystem fault %s without create replay",
    async (suffix) => {
      const f = await fixture();
      native.failRename = suffix;
      expect((await f.api("shp-1", "source-reply", { message: "interrupted" })).status).toBe(500);
      expect(readTelegramAllocation(f.dataDir, "shp-1")?.phase).toBe("allocated");
      await f.restart();
      expect((await f.api("shp-1", "source-reply", { message: "resume" })).status).toBe(200);
      expect(readTelegramReplyTarget(f.dataDir, "shp-1")?.messageThreadId).toBe(41);
      expect(f.calls.filter((call) => call.method === "createForumTopic")).toHaveLength(1);
    },
  );

  it("target-only partial publication restores its inverse owner without another create", async () => {
    const f = await fixture();
    writeTelegramAllocation(f.dataDir, {
      sessionId: "shp-1",
      attemptId: "target-only",
      route: f.route(),
      phase: "allocated",
      messageThreadId: 75,
      topicName: "known",
    });
    writeTelegramReplyTarget(f.dataDir, {
      sessionId: "shp-1",
      projectId: "source",
      sourceId: "bot",
      chatId: -1001,
      messageThreadId: 75,
    });
    expect((await f.api("shp-1", "source-reply", { message: "recover known" })).status).toBe(200);
    expect(readTelegramBindings(f.dataDir, "source", "bot").get("-1001:75")?.sessionId).toBe(
      "shp-1",
    );
    expect(readTelegramAllocation(f.dataDir, "shp-1")).toBeNull();
    expect(f.calls.filter((call) => call.method === "createForumTopic")).toHaveLength(0);
  });

  it.each(["allocated", "unknown"] as const)(
    "terminal GC discovers journal-only %s state and preserves UNKNOWN",
    async (phase) => {
      const f = await fixture();
      f.seed("shp-1", "spur-shepherd", { status: "completed" });
      const common = { sessionId: "shp-1", attemptId: "terminal", route: f.route() };
      writeTelegramAllocation(
        f.dataDir,
        phase === "unknown"
          ? { ...common, phase }
          : { ...common, phase, messageThreadId: 76, topicName: "terminal known topic" },
      );
      writeTelegramTopicGcClock(f.dataDir, Date.now() - 25 * 60 * 60_000);
      await (
        f.service() as unknown as { runTelegramTopicGcSweep(): Promise<void> }
      ).runTelegramTopicGcSweep();
      if (phase === "unknown") {
        expect(readTelegramAllocation(f.dataDir, "shp-1")?.phase).toBe("unknown");
        expect(f.calls).toHaveLength(0);
      } else {
        expect(readTelegramAllocation(f.dataDir, "shp-1")).toBeNull();
        expect(f.calls.filter((call) => call.method === "deleteForumTopic")).toHaveLength(1);
      }
    },
  );

  it("holds a journal-only topic after its daily delete loses the response", async () => {
    const f = await fixture();
    const sessionId = "shp-1";
    f.seed(sessionId, "spur-shepherd", { status: "completed" });
    const allocation = {
      sessionId,
      attemptId: "unpublished-topic",
      route: f.route(),
      phase: "allocated",
      messageThreadId: 76,
      topicName: "terminal known topic",
    } satisfies TelegramTopicAllocation;
    writeTelegramAllocation(f.dataDir, allocation);
    const pending = { ...allocation, phase: "cleanup_pending" };
    let journalAtDelete: TelegramTopicAllocation | null | undefined;
    f.setDelete(async () => {
      journalAtDelete = readTelegramAllocation(f.dataDir, sessionId);
      throw new Error("fixture lost journal-only delete response");
    });
    const sweep = async () => {
      writeTelegramTopicGcClock(f.dataDir, Date.now() - 25 * 60 * 60_000);
      await (
        f.service() as unknown as { runTelegramTopicGcSweep(): Promise<void> }
      ).runTelegramTopicGcSweep();
    };
    await sweep();
    expect(journalAtDelete).toEqual(pending);
    expect(readTelegramAllocation(f.dataDir, sessionId)).toEqual(pending);
    await f.restart();
    await sweep();
    expect(f.calls).toEqual([
      {
        method: "deleteForumTopic",
        token: "fixture-token",
        body: { chat_id: allocation.route.chatId, message_thread_id: allocation.messageThreadId },
      },
    ]);
    expect(readTelegramAllocation(f.dataDir, sessionId)).toEqual(pending);
    expect(readTelegramReplyTarget(f.dataDir, sessionId)).toBeNull();
    expect(
      readTelegramBindings(f.dataDir, allocation.route.projectId, allocation.route.sourceId).size,
    ).toBe(0);
  });

  it("normal handoff owns a successor topic before native launch and retires only predecessor topic", async () => {
    const f = await fixture();
    await f.prepareHandoff();
    expect((await f.api("shp-1", "source-reply", { message: "before" })).status).toBe(200);
    native.beforeLaunch = (id) => {
      expect(readTelegramReplyTarget(f.dataDir, id)?.messageThreadId).toBe(42);
      expect(readTelegramReplyTarget(f.dataDir, "shp-1")?.messageThreadId).toBe(41);
    };
    const response = await f.handoff({ agent: "cursor", idempotencyKey: "once" });
    await expectHandoffResponse(response, 200);
    const successor = (await response.json()) as { id: string };
    expect((await f.service().readTodo(successor.id)).counts.open).toBe(1);
    expect((await f.service().readTodo("shp-1")).counts.open).toBe(0);
    expect(readSession(f.dataDir, "shp-1")?.status).toBe("completed");
    expect(readTelegramReplyTarget(f.dataDir, successor.id)?.messageThreadId).toBe(42);
    expect(
      f.calls
        .filter((call) => call.method === "deleteForumTopic")
        .map((call) => call.body.message_thread_id),
    ).toEqual([41]);
    expect(
      (
        await f.api(
          successor.id,
          "source-reply",
          { message: "after handoff" },
          { "x-spur-caller-session": successor.id },
        )
      ).status,
    ).toBe(200);
    expect(f.calls.filter((call) => call.method === "createForumTopic")).toHaveLength(2);
    expect(
      f.calls.filter((call) => call.method === "sendMessage").at(-1)?.body.message_thread_id,
    ).toBe(42);
    expect(readTelegramReplyTarget(f.dataDir, "shp-1")).toBeNull();
    expect(readSession(f.dataDir, "dst-1")?.status).toBe("running");
    expect(readTelegramReplyTarget(f.dataDir, "dst-1")).toBeNull();
    const replay = await f.handoff({ agent: "cursor", idempotencyKey: "once" });
    await expectHandoffResponse(replay, 200);
    expect(native.launches).toHaveLength(1);
    expect(readFreeKb).toHaveBeenCalledExactlyOnceWith(f.dataDir, DISK_PROBE_TIMEOUT_MS);
    expectTelegramLaunchCapability(native.prompts[0]);
    expect(readTelegramReplyTarget(f.dataDir, successor.id)?.lastInboundAt).toBeUndefined();
  });

  it("unbound handoff allocates only successor and carries default routing without forged ingress", async () => {
    const f = await fixture();
    await f.prepareHandoff();
    const response = await f.handoff();
    await expectHandoffResponse(response, 200);
    const successor = (await response.json()) as { id: string };
    expect((await f.service().readTodo(successor.id)).counts.open).toBe(1);
    expect((await f.service().readTodo("shp-1")).counts.open).toBe(0);
    expect(readTelegramReplyTarget(f.dataDir, successor.id)?.messageThreadId).toBe(41);
    expect(f.calls.filter((call) => call.method === "createForumTopic")).toHaveLength(1);
    expect(readTelegramReplyTarget(f.dataDir, successor.id)?.lastInboundAt).toBeUndefined();
    expect(readSession(f.dataDir, "shp-1")?.status).toBe("completed");
    expect(readFreeKb).toHaveBeenCalledExactlyOnceWith(f.dataDir, DISK_PROBE_TIMEOUT_MS);
    expectTelegramLaunchCapability(native.prompts[0]);
  });

  it("new default after an absent handoff snapshot refuses native launch", async () => {
    const f = await fixture();
    await f.prepareHandoff();
    const source = required(f.service().config.projects.source?.sources.bot);
    if (source.type !== "telegram") throw new Error("Expected synthetic Telegram source");
    source.chatId = 123;
    delete f.service().config.telegram;
    native.beforeLaunchCheck = () => {
      source.chatId = -1001;
      f.service().config.telegram = { defaultSource: { projectId: "source", sourceId: "bot" } };
    };
    await expectHandoffResponse(
      await f.handoff(),
      400,
      "Telegram handoff unavailable: source changed",
    );
    expect(native.launches).toHaveLength(0);
    expect(f.calls.filter((call) => call.method === "createForumTopic")).toHaveLength(0);
    expect(readSession(f.dataDir, "shp-1")).toMatchObject({
      status: "stopped",
      stopReason: "manual_pause",
    });
    expect(native.panes.has("shp-1")).toBe(false);
    expect((await f.service().readTodo("shp-1")).counts.open).toBe(1);
    const successors = listSessions(f.dataDir).filter(
      (record) => record.id !== "shp-1" && record.id !== "dst-1",
    );
    expect(successors).toHaveLength(1);
    const failed = required(successors[0]);
    expect(failed).toMatchObject({
      status: "errored",
      error: "Telegram handoff unavailable: source changed",
    });
    expect(
      readEventLog(f.dataDir).some(
        (entry) =>
          entry.event === "session.spawn.failed" &&
          entry.sessionId === failed.id &&
          entry.details?.stage === "tmux.create",
      ),
      f.diagnostics(),
    ).toBe(true);
    expect(native.panes.has(failed.id)).toBe(false);
    expect(readTelegramReplyTarget(f.dataDir, failed.id)).toBeNull();
    const inherited = await f.service().readTodo(failed.id);
    expect(inherited.counts.open).toBe(0);
    expect(inherited.counts.held).toBe(0);
    expect(inherited.items).toHaveLength(1);
    expect(inherited.items[0]).toMatchObject({
      status: "cancelled",
      handoffFrom: { sessionId: "shp-1" },
    });
    expect(readSession(f.dataDir, "dst-1")?.status).toBe("running");
    expect(readTelegramReplyTarget(f.dataDir, "dst-1")).toBeNull();
    expect(readFreeKb).toHaveBeenCalledExactlyOnceWith(f.dataDir, DISK_PROBE_TIMEOUT_MS);
  });

  it("observational diagnostics survive ambiguous and invalid defaults without calls or writes", async () => {
    const f = await fixture();
    const source = required(f.service().config.projects.source);
    source.sources.other = {
      type: "telegram",
      token: "other-token",
      chatId: -2002,
      runOnStart: false,
    };
    delete f.service().config.telegram;
    const retained = JSON.stringify(listSessions(f.dataDir));
    expect((await f.api("shp-1", "source-info?diagnostics=1")).status).toBe(200);
    expect((await f.api("shp-1", "source-reply", { message: "ambiguous" })).status).toBe(400);
    f.service().config.telegram = { defaultSource: { projectId: "absent", sourceId: "bot" } };
    const diagnostic = await f.api("shp-1", "source-info?diagnostics=1");
    expect(diagnostic.status).toBe(200);
    expect(await diagnostic.json()).toMatchObject({
      provenance: "configured",
      sourcePresent: false,
      bindingValid: false,
    });
    expect(JSON.stringify(listSessions(f.dataDir))).toBe(retained);
    expect(f.calls).toHaveLength(0);
    expect(readTelegramAllocation(f.dataDir, "shp-1")).toBeNull();
  });

  it("reloads a default-reference-only edit without changing registered projects", async () => {
    const f = await fixture();
    const before = JSON.stringify(f.service().config.projects);
    const text = await readFile(f.configPath, "utf8");
    await writeFile(f.configPath, text.replace("sourceId: bot", "sourceId: missing"));
    const preview = f.service().previewConfigReload(f.configPath);
    expect(preview.changed).toBe(true);
    expect(JSON.stringify(preview.config.projects)).toBe(before);
    f.service().applyConfig(preview.config, preview.registryPaths);
    expect(
      (await f.api("shp-1", "source-reply", { message: "must refuse stale default" })).status,
    ).toBe(400);
    expect(f.calls).toHaveLength(0);
  });

  it("allocation racing handoff preparation leaves UNKNOWN with no successor", async () => {
    const f = await fixture();
    await f.prepareHandoff();
    let release: () => void = () => {
      throw new Error("Missing race barrier");
    };
    f.setCreate(
      () =>
        new Promise((_resolve, reject) => {
          release = () => reject(new Error("Synthetic response lost"));
        }),
    );
    const reply = f.api("shp-1", "source-reply", { message: "race" });
    await vi.waitFor(() =>
      expect(f.calls.filter((call) => call.method === "createForumTopic")).toHaveLength(1),
    );
    const handoff = f.handoff();
    release();
    expect((await reply).status).toBe(400);
    await expectHandoffResponse(
      await handoff,
      400,
      "Telegram handoff unavailable: unresolved unknown allocation",
    );
    expect(
      listSessions(f.dataDir)
        .map((record) => record.id)
        .sort(),
    ).toEqual(["dst-1", "shp-1"]);
    expect(readTelegramAllocation(f.dataDir, "shp-1")?.phase).toBe("unknown");
    expect(native.launches).toHaveLength(0);
  });

  it.each(["chat", "token", "default", "removed"] as const)(
    "drift during create fences %s and never redirects a body",
    async (change) => {
      const f = await fixture();
      let release: (topic: number) => void = () => {
        throw new Error("Missing drift barrier");
      };
      f.setCreate(
        () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      );
      const reply = f.api("shp-1", "source-reply", { message: "never redirect" });
      await vi.waitFor(() =>
        expect(f.calls.filter((call) => call.method === "createForumTopic")).toHaveLength(1),
      );
      const project = required(f.service().config.projects.source);
      const bot = project.sources.bot;
      if (bot?.type !== "telegram") throw new Error("Missing Telegram fixture");
      if (change === "chat") bot.chatId = -3003;
      if (change === "token") bot.token = "changed-token";
      if (change === "default")
        f.service().config.telegram = { defaultSource: { projectId: "absent", sourceId: "bot" } };
      if (change === "removed") delete project.sources.bot;
      release(88);
      expect((await reply).status).toBe(400);
      expect(readTelegramReplyTarget(f.dataDir, "shp-1")).toBeNull();
      expect(f.calls.filter((call) => call.method === "sendMessage")).toHaveLength(0);
      expect(f.calls.filter((call) => call.method === "createForumTopic")).toHaveLength(1);
      expect(f.calls.find((call) => call.method === "deleteForumTopic")).toMatchObject({
        token: "fixture-token",
        body: { chat_id: -1001, message_thread_id: 88 },
      });
    },
  );

  it("failed known-topic cleanup retains its locator across restart and cannot create again", async () => {
    const f = await fixture();
    await f.prepareHandoff();
    writeTelegramAllocation(f.dataDir, {
      sessionId: "shp-1",
      attemptId: "cleanup",
      route: f.route(),
      phase: "cleanup_pending",
      messageThreadId: 77,
      topicName: "owned",
    } satisfies TelegramTopicAllocation);
    f.setDelete(
      async () =>
        new Response(JSON.stringify({ ok: false, description: "Forbidden" }), { status: 403 }),
    );
    expect((await f.api("shp-1", "source-reply", { message: "refuse" })).status).toBe(400);
    await f.restart();
    await expectHandoffResponse(
      await f.handoff(),
      400,
      "Telegram handoff unavailable: unresolved cleanup_pending allocation",
    );
    expect(readTelegramAllocation(f.dataDir, "shp-1")?.phase).toBe("cleanup_pending");
    expect(f.calls.filter((call) => call.method === "createForumTopic")).toHaveLength(0);
    expect(native.launches).toHaveLength(0);
  });

  it.each([401, 403])(
    "definite Bot API %s rejection never selects another source or personal login",
    async (status) => {
      const f = await fixture();
      f.setCreate(
        async () =>
          new Response(JSON.stringify({ ok: false, description: "Unauthorized fixture" }), {
            status,
          }),
      );
      expect((await f.api("shp-1", "source-reply", { message: "denied" })).status).toBe(400);
      expect(readTelegramAllocation(f.dataDir, "shp-1")).toBeNull();
      expect(f.calls.map((call) => call.token)).toEqual(["fixture-token"]);
      expect(f.calls.filter((call) => call.method === "sendMessage")).toHaveLength(0);
      expect(await readdir(native.home)).not.toContain(".telegram");
    },
  );

  it("corrupt allocation is never treated as permission for another create", async () => {
    const f = await fixture();
    await f.prepareHandoff();
    const dir = join(f.dataDir, "source-state", "telegram-topic-allocations");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "shp-1.json"), "{invalid");
    expect((await f.api("shp-1", "source-reply", { message: "blocked" })).status).toBe(500);
    await expectHandoffResponse(await f.handoff(), 500, "Unreadable Telegram allocation");
    expect(f.calls).toHaveLength(0);
    expect(native.launches).toHaveLength(0);
  });

  it("known create followed by journal publication failure remains fenced after restart", async () => {
    const f = await fixture();
    await f.prepareHandoff();
    f.setCreate(async () => {
      native.failRename = "telegram-topic-allocations/shp-1.json";
      return 91;
    });
    expect((await f.api("shp-1", "source-reply", { message: "lost persistence" })).status).toBe(
      500,
    );
    expect(readTelegramAllocation(f.dataDir, "shp-1")?.phase).toBe("creating");
    await f.restart();
    expect((await f.api("shp-1", "source-reply", { message: "do not repeat" })).status).toBe(400);
    await expectHandoffResponse(
      await f.handoff(),
      400,
      "Telegram handoff unavailable: unresolved creating allocation",
    );
    expect(f.calls.filter((call) => call.method === "createForumTopic")).toHaveLength(1);
    expect(native.launches).toHaveLength(0);
  });

  it.each(["malformed", "server-error"])(
    "ambiguous %s create response retains UNKNOWN",
    async (outcome) => {
      const f = await fixture();
      f.setCreate(async () =>
        outcome === "malformed"
          ? new Response(JSON.stringify({ ok: true, result: {} }))
          : new Response(JSON.stringify({ ok: false, description: "Server error" }), {
              status: 500,
            }),
      );
      expect((await f.api("shp-1", "source-reply", { message: "unknown" })).status).toBe(400);
      expect(readTelegramAllocation(f.dataDir, "shp-1")?.phase).toBe("unknown");
      expect((await f.api("shp-1", "source-reply", { message: "repeat" })).status).toBe(400);
      expect(f.calls.filter((call) => call.method === "createForumTopic")).toHaveLength(1);
    },
  );

  it("zero eligible forum sources disables unbound output without inventing a destination", async () => {
    const f = await fixture();
    delete f.service().config.telegram;
    const project = required(f.service().config.projects.source);
    delete project.sources.bot;
    expect((await f.api("shp-1", "source-reply", { message: "disabled" })).status).toBe(400);
    expect(await (await f.api("shp-1", "source-info")).json()).toEqual({
      sessionId: "shp-1",
      source: null,
    });
    expect(f.calls).toHaveLength(0);
  });

  it("default automatically delivers native menu and local consent fixture without creating protected proof", async () => {
    const f = await fixture();
    f.seed("dst-1", "recipient", { agent: "claude" });
    const lifecycle = f.service() as unknown as {
      scheduleTodoNudge(session: SessionRecord, agentActivityAt: Date | null): void;
    };
    vi.spyOn(lifecycle, "scheduleTodoNudge").mockImplementation(() => {});
    native.menu = true;
    await f.tick();
    await vi.waitFor(() =>
      expect(
        f.calls.some(
          (call) =>
            call.method === "sendMessage" && String(call.body.text).includes("Choose fixture"),
        ),
      ).toBe(true),
    );
    const menuThread = required(readTelegramReplyTarget(f.dataDir, "dst-1")?.messageThreadId);
    expect(
      readTelegramBindings(f.dataDir, "source", "bot").get(`-1001:${menuThread}`)?.sessionId,
    ).toBe("dst-1");
    const menuMessage = required(
      f.calls.find(
        (call) =>
          call.method === "sendMessage" && String(call.body.text).includes("Choose fixture"),
      ),
    );
    const markup = menuMessage.body.reply_markup as {
      inline_keyboard: { callback_data: string }[][];
    };
    const menuToken = required(required(markup.inline_keyboard[0])[0]).callback_data;
    const bot = required(native.bots.find((entry) => entry.token === "fixture-token"));
    await required(bot.handlers.get("callback_query:data"))(callback(menuThread, menuToken));
    expect(native.inputs, f.diagnostics()).toEqual([{ session: "dst-1", text: "menu:0" }]);
    const consent = proposeConsent(
      {
        session: "shp-1",
        projectId: "spur-shepherd",
        repository: "example/fixture",
        branch: "feature/telegram-default",
        baseBranch: "main",
        manifest: {
          version: 1,
          repository: "example/fixture",
          baseBranch: "main",
          surfaces: [
            { kind: "CLI", id: "fixture", before: ["Before"], after: ["After"], constraints: [] },
          ],
        },
        summary: "Approve isolated fixture?",
        manifestArtifact: "fixture-consent.md",
      },
      null,
    );
    writeInterfaceConsent(f.dataDir, consent);
    await mkdir(sessionArtifactsDir(f.dataDir, "shp-1"), { recursive: true });
    await writeFile(
      join(sessionArtifactsDir(f.dataDir, "shp-1"), "fixture-consent.md"),
      "Local consent fixture; no protected receipt.\n",
    );
    f.seed("shp-1", "spur-shepherd", {
      taskStatus: {
        state: "needs_input",
        revision: 0,
        agentLaunchId: "synthetic-shp-1",
        updatedAt: new Date().toISOString(),
        consentChallenge: consent.challenge,
      },
    });
    await f.tick();
    await vi.waitFor(() =>
      expect(
        f.calls.some(
          (call) =>
            call.method === "sendMessage" &&
            String(call.body.text).includes("Approve isolated fixture"),
        ),
      ).toBe(true),
    );
    expect(consent.decision).toBe("pending");
    expect(consent.outbox).toBe("pending");
    expect(native.inputs, f.diagnostics()).toEqual([{ session: "dst-1", text: "menu:0" }]);
  });

  it("default delivers a declared question once and real authorized answer advances only its owner", async () => {
    const f = await fixture();
    const artifacts = sessionArtifactsDir(f.dataDir, "shp-1");
    await mkdir(artifacts, { recursive: true });
    await writeFile(
      join(artifacts, "fixture.png"),
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
        "base64",
      ),
    );
    const body = {
      state: "needs_input",
      revision: 0,
      agentLaunchId: "synthetic-shp-1",
      questions: [
        {
          question: "Choose fixture",
          options: [{ text: "Continue", value: "go" }],
          images: ["fixture.png"],
        },
      ],
    };
    const response = await f.api("shp-1", "task-status", body, {
      "x-spur-caller-session": "shp-1",
    });
    expect(response.status).toBe(200);
    await f.tick();
    expect(f.calls.filter((call) => call.method === "sendPhoto")).toHaveLength(1);
    await vi.waitFor(() =>
      expect(f.calls.filter((call) => call.method === "sendMessage")).toHaveLength(1),
    );
    expect(
      (await f.api("shp-1", "task-status", body, { "x-spur-caller-session": "shp-1" })).status,
    ).toBe(200);
    expect(f.calls.filter((call) => call.method === "sendMessage")).toHaveLength(1);
    const thread = required(readTelegramReplyTarget(f.dataDir, "shp-1")?.messageThreadId);
    const handler = required(
      required(native.bots.find((bot) => bot.token === "fixture-token")).handlers.get(
        "message:text",
      ),
    );
    await handler(context(thread, "1", 999));
    expect((await f.service().readTaskStatus("shp-1")).request?.answers).toHaveLength(0);
    await handler(context(thread, "1"));
    expect((await f.service().readTaskStatus("shp-1")).request).toBeUndefined();
    expect(readSession(f.dataDir, "dst-1")?.taskStatus).toBeUndefined();
  });

  it("ambiguous default stays silent for an unbound question until a default is selected", async () => {
    const f = await fixture();
    const project = required(f.service().config.projects.source);
    project.sources.other = {
      type: "telegram",
      token: "other-token",
      chatId: -2002,
      runOnStart: false,
    };
    delete f.service().config.telegram;
    const body = {
      state: "needs_input",
      revision: 0,
      agentLaunchId: "synthetic-shp-1",
      questions: [{ question: "Choose ambiguous", options: [{ text: "Continue", value: "go" }] }],
    };
    expect(
      (await f.api("shp-1", "task-status", body, { "x-spur-caller-session": "shp-1" })).status,
    ).toBe(200);
    await f.tick();
    await vi.waitFor(() =>
      expect(
        readEventLog(f.dataDir).some(
          (entry) => entry.event === "source.telegram.notify_failed" && entry.sessionId === "shp-1",
        ),
      ).toBe(true),
    );
    expect(f.calls.filter((call) => call.method === "createForumTopic")).toHaveLength(0);
    expect(
      f.calls.filter((call) => ["sendMessage", "sendPhoto"].includes(call.method)),
    ).toHaveLength(0);
    expect(readTelegramReplyTarget(f.dataDir, "shp-1")).toBeNull();

    f.service().config.telegram = { defaultSource: { projectId: "source", sourceId: "other" } };
    expect(
      (await f.api("shp-1", "task-status", body, { "x-spur-caller-session": "shp-1" })).status,
    ).toBe(200);
    await f.tick();
    await vi.waitFor(() =>
      expect(f.calls.filter((call) => call.method === "createForumTopic")).toHaveLength(1),
    );
    expect(f.calls.find((call) => call.method === "createForumTopic")).toMatchObject({
      token: "other-token",
      body: { chat_id: -2002 },
    });
  });

  it.each(["menu", "consent"] as const)(
    "automatic %s accepted loss is claimed before send across unchanged ticks reentry and restart",
    async (kind) => {
      const f = await fixture();
      const owner = kind === "menu" ? "dst-1" : "shp-1";
      let requestId: string;
      if (kind === "menu") {
        f.seed(owner, "recipient", { agent: "claude" });
        native.menu = true;
        requestId = native.menuId;
      } else {
        requestId = (await pendingNoticeConsent(f, "Approve durable notice fixture?")).challenge;
      }
      const initial = required(readSession(f.dataDir, owner));
      const seen: string[] = [];
      const observe = () =>
        f.service().attentionEvents.subscribe((event) => {
          if (event.kind === "attention" && event.sessionId === owner)
            seen.push(event.request?.id ?? "");
        });
      observe();
      let claimedAtAcceptance = false;
      f.setSend(async (call) => {
        if (call.method !== "sendMessage") return;
        claimedAtAcceptance =
          readTelegramReplyTarget(f.dataDir, owner)?.attemptedNotices?.some(
            (attempt) => attempt.kind === kind && attempt.id === requestId,
          ) ?? false;
        throw new Error("Synthetic remote acceptance followed by response loss");
      });
      await f.tick();
      expect(claimedAtAcceptance).toBe(true);
      expect(seen).toEqual([requestId]);
      const payloads = () =>
        f.calls.filter((call) =>
          ["sendMessage", "sendPhoto", "sendMediaGroup"].includes(call.method),
        );
      const firstPayloads = payloads().length;
      expect(firstPayloads).toBe(kind === "consent" ? 2 : 1);
      expect(
        readEventLog(f.dataDir).some(
          (entry) => entry.event === "source.telegram.notify_failed" && entry.sessionId === owner,
        ),
      ).toBe(true);
      await f.tick();
      expect(payloads()).toHaveLength(firstPayloads);
      expect(seen).toEqual([requestId]);

      const showSameRequest = async () => {
        native.working = false;
        await vi.waitFor(
          async () => {
            const view = await f.service().get(owner);
            expect(view.state).toBe("needs_input");
            expect(view.request?.id).toBe(requestId);
          },
          { timeout: 6_000, interval: 50 },
        );
        await f.tick();
      };
      native.working = true;
      await f.tick();
      expect((await f.service().get(owner)).state).toBe("working");
      await showSameRequest();
      // A native menu is re-observed on each return; a declared consent notifies once per declaration.
      const again = (count: number) =>
        kind === "menu" ? Array<string>(count).fill(requestId) : [requestId];
      expect(seen).toEqual(again(2));
      expect(payloads()).toHaveLength(firstPayloads);

      native.working = true;
      await f.restart();
      observe();
      await f.tick(true);
      expect((await f.service().get(owner)).state).toBe("working");
      expect((await f.service().get(owner)).request).toBeUndefined();
      await showSameRequest();
      expect(seen).toEqual(again(3));
      expect(payloads()).toHaveLength(firstPayloads);
      expect(readSession(f.dataDir, owner)?.agentLaunchId).toBe(initial.agentLaunchId);
      expect(readSession(f.dataDir, owner)?.taskStatusRevision).toBe(initial.taskStatusRevision);
      expect(readTelegramReplyTarget(f.dataDir, owner)?.attemptedNotices).toEqual([
        { kind, id: requestId },
      ]);

      f.setSend();
      const oldId = requestId;
      if (kind === "menu") {
        native.menuId = "synthetic-menu-next";
        requestId = native.menuId;
      } else {
        requestId = (await pendingNoticeConsent(f, "Approve a new notice identity?")).challenge;
      }
      expect(requestId).not.toBe(oldId);
      await f.tick();
      expect(payloads()).toHaveLength(firstPayloads * 2);
      expect(readTelegramReplyTarget(f.dataDir, owner)?.attemptedNotices).toEqual([
        { kind, id: oldId },
        { kind, id: requestId },
      ]);
      await f.tick();
      expect(payloads()).toHaveLength(firstPayloads * 2);
    },
  );

  it("question accepted loss survives reentry restart and preserves new index identity and intentional source replies", async () => {
    const f = await fixture();
    await noticePhoto(f, "shp-1");
    const declaration = {
      state: "needs_input",
      revision: 0,
      agentLaunchId: "synthetic-shp-1",
      questions: [
        {
          question: "First durable question",
          options: [{ text: "Continue", value: "go" }],
          images: ["notice.png"],
        },
        { question: "Second durable question", options: [{ text: "Continue", value: "go" }] },
      ],
    };
    expect(
      (await f.api("shp-1", "task-status", declaration, { "x-spur-caller-session": "shp-1" }))
        .status,
    ).toBe(200);
    const request = required((await f.service().readTaskStatus("shp-1")).request);
    const launch = required(readSession(f.dataDir, "shp-1"));
    let markerAtAcceptance: string | undefined;
    f.setSend(async (call) => {
      if (call.method !== "sendMessage") return;
      markerAtAcceptance = readTelegramReplyTarget(f.dataDir, "shp-1")?.lastPostedQuestion;
      throw new Error("Synthetic accepted question text; response lost");
    });
    await f.tick();
    expect(markerAtAcceptance).toBe(`${request.id}:0`);
    const messages = () => f.calls.filter((call) => call.method === "sendMessage");
    const photos = () => f.calls.filter((call) => call.method === "sendPhoto");
    expect(messages()).toHaveLength(1);
    expect(photos()).toHaveLength(1);
    await f.tick();
    expect(messages()).toHaveLength(1);

    const showQuestion = async () => {
      native.working = false;
      await vi.waitFor(
        async () => {
          const view = await f.service().get("shp-1");
          expect(view.state).toBe("needs_input");
          expect(view.request?.id).toBe(request.id);
        },
        { timeout: 6_000, interval: 50 },
      );
      await f.tick();
    };
    native.working = true;
    await f.tick();
    expect((await f.service().get("shp-1")).state).toBe("working");
    expect((await f.service().get("shp-1")).request).toBeUndefined();
    await showQuestion();
    expect(messages()).toHaveLength(1);
    native.working = true;
    await f.restart();
    await f.tick(true);
    expect((await f.service().get("shp-1")).state).toBe("working");
    await showQuestion();
    expect(messages()).toHaveLength(1);
    expect(photos()).toHaveLength(1);
    expect((await f.service().readTaskStatus("shp-1")).request?.id).toBe(request.id);
    expect(readSession(f.dataDir, "shp-1")?.agentLaunchId).toBe(launch.agentLaunchId);
    expect(readSession(f.dataDir, "shp-1")?.taskStatusRevision).toBe(launch.taskStatusRevision);

    f.setSend();
    const target = required(readTelegramReplyTarget(f.dataDir, "shp-1"));
    const first = required(messages()[0]);
    const markup = first.body.reply_markup as { inline_keyboard: { callback_data: string }[][] };
    const token = required(required(markup.inline_keyboard[0])[0]).callback_data;
    const bot = required(native.bots.filter((entry) => entry.token === "fixture-token").at(-1));
    const click = required(bot.handlers.get("callback_query:data"));
    await click(callback(required(target.messageThreadId), token, 999));
    expect((await f.service().readTaskStatus("shp-1")).request?.answers).toHaveLength(0);
    await click(callback(required(target.messageThreadId), token));
    await f.drainNotices();
    expect((await f.service().readTaskStatus("shp-1")).request?.answers).toHaveLength(1);
    expect(readTelegramReplyTarget(f.dataDir, "shp-1")?.lastPostedQuestion).toBe(`${request.id}:1`);
    expect(messages()).toHaveLength(2);
    expect(String(messages()[1]?.body.text)).toContain("Second durable question");
    await f.tick();
    expect(messages()).toHaveLength(2);

    for (let operation = 0; operation < 2; operation += 1) {
      expect(
        (
          await f.api(
            "shp-1",
            "source-reply",
            { message: "First durable question" },
            { "x-spur-caller-session": "shp-1" },
          )
        ).status,
      ).toBe(200);
    }
    expect(messages()).toHaveLength(4);
    expect(readTelegramReplyTarget(f.dataDir, "shp-1")?.lastPostedQuestion).toBe(`${request.id}:1`);
    expect(
      (
        await f.api(
          "shp-1",
          "task-status",
          { ...declaration, questions: [{ question: "New durable question identity" }] },
          { "x-spur-caller-session": "shp-1" },
        )
      ).status,
    ).toBe(200);
    const next = required((await f.service().readTaskStatus("shp-1")).request);
    expect(next.id).not.toBe(request.id);
    await f.tick();
    expect(messages()).toHaveLength(5);
    expect(readTelegramReplyTarget(f.dataDir, "shp-1")?.lastPostedQuestion).toBe(`${next.id}:0`);
    expect(photos()).toHaveLength(1);
  });

  it.each([
    { policy: "all", allowedTriggers: undefined },
    { policy: "permitted", allowedTriggers: ["inbox"] },
    { policy: "refused", allowedTriggers: [] },
  ])(
    "source A ordinary button and typed callbacks cross real trigger/batch/deliver: $policy",
    async ({ allowedTriggers }) => {
      const f = await fixture();
      // A quiet synthetic transcript keeps its mtime until a real pane write.
      // Reading it must not reset the trigger's real two-second idle window.
      native.activityAt = Date.now();
      f.seed(
        "dst-1",
        "recipient",
        allowedTriggers === undefined ? {} : { allowedTriggers: [...allowedTriggers] },
      );
      expect(
        (
          await f.api("dst-1", "source-reply", {
            message: "offer",
            buttons: [{ text: "Continue", value: "ordinary-go" }],
          })
        ).status,
      ).toBe(200);
      const thread = required(readTelegramReplyTarget(f.dataDir, "dst-1")?.messageThreadId);
      const bot = required(native.bots.find((entry) => entry.token === "fixture-token"));
      const sent = required(f.calls.find((call) => call.method === "sendMessage"));
      const markup = sent.body.reply_markup as { inline_keyboard: { callback_data: string }[][] };
      const data = required(required(markup.inline_keyboard[0])[0]).callback_data;
      await required(bot.handlers.get("callback_query:data"))(callback(thread, data));
      await required(bot.handlers.get("message:text"))(context(thread, "ordinary typed followup"));
      if (allowedTriggers?.length === 0) {
        await vi.waitFor(() =>
          expect(
            readEventLog(f.dataDir).some(
              (entry) =>
                entry.event === "trigger.send.dropped" &&
                entry.details?.reason === "trigger_not_allowed",
            ),
          ).toBe(true),
        );
        expect(native.inputs).toHaveLength(0);
      } else {
        await vi.waitFor(
          () => {
            const diagnostic = f.diagnostics();
            expect(
              native.inputs.some(
                (input) => input.session === "dst-1" && input.text.includes("ordinary-go"),
              ),
              diagnostic,
            ).toBe(true);
            expect(
              native.inputs.some(
                (input) =>
                  input.session === "dst-1" && input.text.includes("ordinary typed followup"),
              ),
              diagnostic,
            ).toBe(true);
            expect(
              readEventLog(f.dataDir).some(
                (entry) => entry.event === "trigger.send.delivered" && entry.sessionId === "dst-1",
              ),
              diagnostic,
            ).toBe(true);
            expect(readPendingSendBatches(f.dataDir).size, diagnostic).toBe(0);
          },
          { timeout: 6_000, interval: 50 },
        );
        expect(
          native.inputs.every((input) => input.session === "dst-1"),
          f.diagnostics(),
        ).toBe(true);
        const count = native.inputs.length;
        const delivered = readEventLog(f.dataDir).filter(
          (entry) => entry.event === "trigger.send.delivered",
        ).length;
        const pending = [...readPendingSendBatches(f.dataDir).values()];
        f.emitWithProvenance("recipient", "bot");
        f.emitWithProvenance("source", "foreign");
        await f.service().get("dst-1");
        expect(native.inputs, f.diagnostics()).toHaveLength(count);
        expect([...readPendingSendBatches(f.dataDir).values()], f.diagnostics()).toEqual(pending);
        expect(
          readEventLog(f.dataDir).filter((entry) => entry.event === "trigger.send.delivered"),
          f.diagnostics(),
        ).toHaveLength(delivered);
      }
    },
  );

  it("unauthorized user/chat and stale or other-owner callbacks deliver no native input", async () => {
    const f = await fixture();
    expect(
      (
        await f.api("dst-1", "source-reply", {
          message: "guarded offer",
          buttons: [{ text: "Continue", value: "guarded" }],
        })
      ).status,
    ).toBe(200);
    const thread = required(readTelegramReplyTarget(f.dataDir, "dst-1")?.messageThreadId);
    const bot = required(native.bots.find((entry) => entry.token === "fixture-token"));
    const sent = required(f.calls.find((call) => call.method === "sendMessage"));
    const markup = sent.body.reply_markup as { inline_keyboard: { callback_data: string }[][] };
    const data = required(required(markup.inline_keyboard[0])[0]).callback_data;
    const click = required(bot.handlers.get("callback_query:data"));
    await click(callback(thread, data, 999));
    const wrongChat = callback(thread, data);
    wrongChat.callbackQuery.message.chat.id = -2002;
    await click(wrongChat);
    await click(callback(thread + 1, data));
    await required(bot.handlers.get("message:text"))(context(thread, "unauthorized", 999));
    const wrongTypedChat = context(thread, "wrong chat");
    wrongTypedChat.message.chat.id = -2002;
    await required(bot.handlers.get("message:text"))(wrongTypedChat);
    expect(f.sourceEvents()).toBe(0);
    writeTelegramBindings(f.dataDir, "source", "bot", [
      { sessionId: "shp-1", chatId: -1001, messageThreadId: thread },
    ]);
    await Promise.allSettled([click(callback(thread, data))]);
    expect(f.sourceEvents()).toBe(0);
    expect(native.inputs).toHaveLength(0);
    expect(readSession(f.dataDir, "dst-1")?.taskStatus).toBeUndefined();
    expect(readTelegramBindings(f.dataDir, "source", "bot").get(`-1001:${thread}`)?.sessionId).toBe(
      "shp-1",
    );
  });

  it("pre-send create failure settles not created and the next notice allocates one topic", async () => {
    const f = await fixture();
    f.setCreate(async () => {
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("connect ECONNREFUSED"), {
          code: "ECONNREFUSED",
          syscall: "connect",
        }),
      });
    });
    const failed = await f.api("shp-1", "source-reply", { message: "first" });
    expect(failed.status).toBe(400);
    const text = await failed.text();
    expect(text).toContain("not sent");
    expect(text).toContain("ECONNREFUSED");
    expect(readTelegramAllocation(f.dataDir, "shp-1")).toBeNull();
    f.setCreate(undefined);
    expect((await f.api("shp-1", "source-reply", { message: "second" })).status).toBe(200);
    expect(f.calls.filter((call) => call.method === "createForumTopic")).toHaveLength(2);
    expect(readTelegramReplyTarget(f.dataDir, "shp-1")?.messageThreadId).toBe(41);
  });

  async function unknownRequest(
    f: Awaited<ReturnType<typeof fixture>>,
    kind: "question" | "consent",
  ) {
    f.setCreate(async () => {
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET", syscall: "read" }),
      });
    });
    if (kind === "consent") {
      await pendingNoticeConsent(f, "Approve unknown fixture?");
    } else {
      const declaration = {
        state: "needs_input",
        revision: 0,
        agentLaunchId: "synthetic-shp-1",
        questions: [
          {
            question: "Choose unknown fixture",
            options: [
              { text: "Continue", value: "go" },
              { text: "Stop", value: "stop" },
            ],
          },
        ],
      };
      expect(
        (await f.api("shp-1", "task-status", declaration, { "x-spur-caller-session": "shp-1" }))
          .status,
      ).toBe(200);
    }
    await f.tick();
  }

  // Warn events collapse repeats inside a window: flush, then count suppressed ones too.
  const notifyFailures = (f: Awaited<ReturnType<typeof fixture>>) => {
    flushEventLogCollapse(f.dataDir);
    const entries = readEventLog(f.dataDir).filter(
      (entry) => entry.event === "source.telegram.notify_failed" && entry.sessionId === "shp-1",
    );
    const suppressed = (entry: (typeof entries)[number]): number => {
      const count = entry.details?.["suppressedCount"];
      return typeof count === "number" ? count : 0;
    };
    return {
      count: entries.reduce(
        (sum, entry) => sum + (suppressed(entry) > 0 ? 0 : 1) + suppressed(entry),
        0,
      ),
      messages: entries.map((entry) => entry.message ?? ""),
    };
  };

  it.each(["question", "consent"] as const)(
    "unknown create delivers %s once to General without buttons across ticks and restart",
    async (kind) => {
      const f = await fixture();
      await unknownRequest(f, kind);
      const messages = () => f.calls.filter((call) => call.method === "sendMessage");
      expect(readTelegramAllocation(f.dataDir, "shp-1")?.phase).toBe("unknown");
      expect(messages()).toHaveLength(1);
      const sent = required(messages()[0]);
      expect(sent.body.message_thread_id).toBeUndefined();
      expect(sent.body.reply_markup).toBeUndefined();
      expect(String(sent.body.text)).toContain("shp-1");
      expect(String(sent.body.text)).toContain("spur source settle --session shp-1");
      expect(f.calls.filter((call) => call.method === "sendPhoto")).toHaveLength(0);
      await f.tick();
      await f.tick();
      await f.restart();
      await f.tick();
      expect(messages()).toHaveLength(1);
      expect(f.calls.filter((call) => call.method === "createForumTopic")).toHaveLength(1);
      const failures = notifyFailures(f);
      expect(failures.count).toBe(1);
      expect(failures.messages[0]).toContain("ECONNRESET");
      expect(failures.messages[0]).toContain("spur source settle --session shp-1");
      expect(failures.messages[0]).not.toContain("fixture-token");
      // A reply to the General post is routed to its owner and fails closed.
      const handler = required(
        required(native.bots.filter((bot) => bot.token === "fixture-token").at(-1)).handlers.get(
          "message:text",
        ),
      );
      const before = {
        launches: native.launches.length,
        inputs: native.inputs.length,
        sessions: listSessions(f.dataDir).map((session) => session.id),
        status: readSession(f.dataDir, "shp-1")?.taskStatus,
        creates: f.calls.filter((call) => call.method === "createForumTopic").length,
        failures: notifyFailures(f).count,
      };
      const reply = {
        me: { username: "FixtureBot" },
        message: {
          message_id: 950,
          text: kind === "question" ? "1" : "approve",
          chat: { id: -1001 },
          from: { id: 123 },
          reply_to_message: { message_id: FIRST_TELEGRAM_MESSAGE_ID },
        },
        reply: vi.fn().mockResolvedValue({ message_id: 951 }),
        api: {
          editMessageText: vi.fn().mockResolvedValue(true),
          editMessageReplyMarkup: vi.fn().mockResolvedValue(true),
        },
      };
      await expect(handler(reply)).rejects.toThrow("allocation outcome unknown");
      expect(native.launches).toHaveLength(before.launches);
      expect(native.inputs).toHaveLength(before.inputs);
      expect(listSessions(f.dataDir).map((session) => session.id)).toEqual(before.sessions);
      expect(readSession(f.dataDir, "shp-1")?.taskStatus).toEqual(before.status);
      expect(f.calls.filter((call) => call.method === "createForumTopic")).toHaveLength(
        before.creates,
      );
      expect(notifyFailures(f).count).toBe(before.failures);
      if (kind === "question")
        expect((await f.service().readTaskStatus("shp-1")).request?.answers).toHaveLength(0);
    },
  );

  it.each(["unbound", "bound", "rerouted", "rotated", "foreign owner"] as const)(
    "uses the recorded General question route after settle with %s routing",
    async (routing) => {
      const f = await fixture({ carriedForum: routing === "rerouted" });
      await unknownRequest(f, "question");
      const question = required((await f.service().readTaskStatus("shp-1")).request);
      const settle = await f.api("shp-1", "source-settle", {}, { "x-spur-origin": "cli" });
      expect(await settle.json()).toEqual({ ok: true, sessionId: "shp-1", settled: true });
      expect(readTelegramAllocation(f.dataDir, "shp-1")).toBeNull();
      await f.restart();
      if (routing === "rerouted") {
        f.service().config.telegram = { defaultSource: { projectId: "source", sourceId: "other" } };
      }
      const createsTopic = routing === "bound" || routing === "rerouted" || routing === "rotated";
      if (createsTopic) {
        f.setCreate(undefined);
        expect((await f.api("shp-1", "source-reply", { message: "Ordinary reply" })).status).toBe(
          200,
        );
        expect(readTelegramReplyTarget(f.dataDir, "shp-1")).toMatchObject({
          sourceId: routing === "rerouted" ? "other" : "bot",
          messageThreadId: 41,
        });
      }
      if (routing === "rotated") {
        const source = f.service().config.projects["source"]?.sources["bot"];
        if (source?.type !== "telegram") throw new Error("Missing test source");
        source.token = "rotated-test-token";
      }
      if (routing === "foreign owner") {
        recordTelegramMessages(
          f.dataDir,
          "source",
          "bot",
          {
            sessionId: "dst-1",
            chatId: -1001,
            question: `${question.id}:0`,
            generalRoute: f.route(),
          },
          [FIRST_TELEGRAM_MESSAGE_ID],
        );
      }
      const answer = await f.api(
        "shp-1",
        "answer",
        { requestId: question.id, questionIndex: 0, value: "go" },
        { "x-spur-origin": "ui" },
      );
      expect(answer.status).toBe(200);
      const deletes = () => f.calls.filter((call) => call.method === "deleteMessage");
      if (routing === "rotated" || routing === "foreign owner") {
        await f.tick();
        expect(deletes()).toEqual([]);
      } else {
        await vi.waitFor(() =>
          expect(deletes()).toEqual([
            {
              method: "deleteMessage",
              token: "fixture-token",
              body: { chat_id: -1001, message_id: FIRST_TELEGRAM_MESSAGE_ID },
            },
          ]),
        );
      }
      expect(f.calls.filter((call) => call.method === "createForumTopic")).toHaveLength(
        createsTopic ? 2 : 1,
      );
    },
  );

  it("preserves matching legacy General routes before settlement and deletes on app answer", async () => {
    const f = await fixture();
    await unknownRequest(f, "question");
    const question = required((await f.service().readTaskStatus("shp-1")).request);
    const journal = required(readTelegramAllocation(f.dataDir, "shp-1"));
    const { route } = journal;
    const { projectId, sourceId, chatId } = route;
    const owner = { sessionId: "shp-1", chatId, question: `${question.id}:0` };
    const legacyId = FIRST_TELEGRAM_MESSAGE_ID;
    const foreignId = legacyId + 1;
    const unrelatedId = legacyId + 2;
    const provenId = legacyId + 3;
    const otherRoute = { ...route, credentialHash: "a".repeat(64) };
    const ledgerPath = join(
      f.dataDir,
      "source-state",
      "telegram",
      projectId,
      "messages",
      `${sourceId}.json`,
    );
    await writeFile(
      ledgerPath,
      JSON.stringify({
        messages: [
          { ...owner, messageId: legacyId },
          { ...owner, messageId: foreignId, sessionId: "dst-1" },
          { ...owner, messageId: unrelatedId, question: "unrelated:0" },
          { ...owner, messageId: provenId, generalRoute: otherRoute },
          ["opaque owner row"],
        ],
      }),
    );
    const withOriginalRoute = () =>
      findTelegramQuestionMessages(
        f.dataDir,
        projectId,
        sourceId,
        chatId,
        owner.question,
        (message) => message.generalRoute?.credentialHash === route.credentialHash,
      );
    const settle = () => f.api("shp-1", "source-settle", {}, { "x-spur-origin": "cli" });

    const ledgerSuffix = "messages/bot.json";
    native.failRename = ledgerSuffix;
    expect((await settle()).status).toBe(500);
    expect(readTelegramAllocation(f.dataDir, "shp-1")).toEqual(journal);
    expect(withOriginalRoute()).toEqual([]);

    native.failRemove = join(f.dataDir, "source-state", "telegram-topic-allocations", "shp-1.json");
    expect((await settle()).status).toBe(500);
    expect(readTelegramAllocation(f.dataDir, "shp-1")).toEqual(journal);
    expect(withOriginalRoute()).toEqual([legacyId]);

    expect(await readFile(ledgerPath, "utf8")).toContain('"opaque owner row"');
    native.failRename = ledgerSuffix;
    expect(await (await settle()).json()).toEqual({ ok: true, sessionId: "shp-1", settled: true });
    expect(readTelegramAllocation(f.dataDir, "shp-1")).toBeNull();
    expect(native.failRename).toBe(ledgerSuffix);
    native.failRename = "";
    expect(
      findTelegramQuestionMessages(
        f.dataDir,
        projectId,
        sourceId,
        chatId,
        "unrelated:0",
        (message) => message.generalRoute === undefined,
      ),
    ).toEqual([unrelatedId]);
    expect(
      findTelegramQuestionMessages(
        f.dataDir,
        projectId,
        sourceId,
        chatId,
        owner.question,
        (message) => message.generalRoute?.credentialHash === otherRoute.credentialHash,
      ),
    ).toEqual([provenId]);

    await f.restart();
    const answer = await f.api(
      "shp-1",
      "answer",
      { requestId: question.id, questionIndex: 0, value: "go" },
      { "x-spur-origin": "ui" },
    );
    expect(answer.status).toBe(200);
    await vi.waitFor(() =>
      expect(f.calls.filter((call) => call.method === "deleteMessage")).toEqual([
        {
          method: "deleteMessage",
          token: "fixture-token",
          body: { chat_id: chatId, message_id: legacyId },
        },
      ]),
    );
    expect(f.calls.filter((call) => call.method === "createForumTopic")).toHaveLength(1);
  });

  it("unknown create posts a Claude menu to General with its options as text", async () => {
    const f = await fixture();
    f.seed("dst-1", "recipient", { agent: "claude" });
    f.setCreate(async () => {
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET", syscall: "read" }),
      });
    });
    native.menu = true;
    await f.tick();
    const messages = f.calls.filter((call) => call.method === "sendMessage");
    expect(messages).toHaveLength(1);
    const text = String(required(messages[0]).body.text);
    expect(text).toContain("Choose fixture");
    expect(text).toContain("1. Continue");
    expect(required(messages[0]).body.reply_markup).toBeUndefined();
  });

  it("a handoff journal with a pending question logs no journal-origin notify_failed across ticks", async () => {
    const f = await fixture();
    f.seed("shp-1", "spur-shepherd", { handoffSourceId: "shp-0" });
    f.seed("shp-0", "spur-shepherd");
    const journal: TelegramTopicAllocation = {
      sessionId: "shp-1",
      attemptId: "handoff",
      handoffSourceId: "shp-0",
      route: f.route(),
      phase: "unknown",
    };
    writeTelegramAllocation(f.dataDir, journal);
    writeTelegramHandoffAllocation(f.dataDir, "shp-0", journal);
    const declaration = {
      state: "needs_input",
      revision: 0,
      agentLaunchId: "synthetic-shp-1",
      questions: [{ question: "Handoff question", options: [{ text: "Continue", value: "go" }] }],
    };
    await f.api("shp-1", "task-status", declaration, { "x-spur-caller-session": "shp-1" });
    await f.tick();
    await f.tick();
    await f.tick();
    expect(notifyFailures(f).messages).toEqual([]);
    expect(f.calls.filter((call) => call.method === "sendMessage")).toHaveLength(0);
    expect(f.calls.filter((call) => call.method === "createForumTopic")).toHaveLength(0);
  });

  it("a moved default route posts nothing to the stale forum and logs the settle hint once", async () => {
    const f = await fixture({ carriedForum: true });
    f.setCreate(async () => {
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET", syscall: "read" }),
      });
    });
    expect((await f.api("shp-1", "source-reply", { message: "lost" })).status).toBe(400);
    expect(readTelegramAllocation(f.dataDir, "shp-1")?.phase).toBe("unknown");
    f.service().config.telegram = { defaultSource: { projectId: "source", sourceId: "other" } };
    const declaration = {
      state: "needs_input",
      revision: 0,
      agentLaunchId: "synthetic-shp-1",
      questions: [{ question: "Secret question", options: [{ text: "Continue", value: "go" }] }],
    };
    await f.api("shp-1", "task-status", declaration, { "x-spur-caller-session": "shp-1" });
    await f.tick();
    await f.tick();
    expect(f.calls.filter((call) => call.method === "sendMessage")).toHaveLength(0);
    expect(f.calls.filter((call) => call.method === "createForumTopic")).toHaveLength(1);
    const failures = notifyFailures(f);
    expect(failures.count).toBe(1);
    expect(failures.messages.at(-1)).toContain("route changed");
    expect(failures.messages.at(-1)).toContain("spur source settle --session shp-1");
  });

  it("an oversized approval posts as one clipped General message", async () => {
    const f = await fixture();
    f.setCreate(async () => {
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET", syscall: "read" }),
      });
    });
    await pendingNoticeConsent(f, "Approve oversized fixture?", 600);
    await f.tick();
    const messages = f.calls.filter((call) => call.method === "sendMessage");
    expect(messages).toHaveLength(1);
    const text = String(required(messages[0]).body.text);
    expect(text.replace(/<[^>]+>/gu, "").length).toBeLessThanOrEqual(4096);
    expect(text).toContain("spur source settle --session shp-1");
    expect(
      findTelegramMessageSession(f.dataDir, "source", "bot", -1001, FIRST_TELEGRAM_MESSAGE_ID),
    ).toBe("shp-1");
  });

  it("agent Markdown never renders in the General fallback and the footer stays plain", async () => {
    const f = await fixture();
    f.setCreate(async () => {
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET", syscall: "read" }),
      });
    });
    await pendingNoticeConsent(f, "inline ``` x ```ts\nopen <b>*bold*</b>", 600);
    await f.tick();
    const messages = f.calls.filter((call) => call.method === "sendMessage");
    expect(messages).toHaveLength(1);
    const html = String(required(messages[0]).body.text);
    expect(html).not.toMatch(/<(pre|code|i|a)[ >]/u);
    expect(html).toContain("```ts");
    expect(html).toContain("&lt;b&gt;*bold*&lt;/b&gt;");
    expect(html.match(/<b>/gu)).toHaveLength(1);
    expect(html.endsWith("If no stray topic exists: spur source settle --session shp-1.")).toBe(
      true,
    );
  });

  it.each(["chat", "token"] as const)(
    "a reload swapping the %s between claim and send posts nothing to the former forum",
    async (field) => {
      const f = await fixture();
      f.setCreate(async () => {
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error("read ECONNRESET"), {
            code: "ECONNRESET",
            syscall: "read",
          }),
        });
      });
      expect((await f.api("shp-1", "source-reply", { message: "lost" })).status).toBe(400);
      const send = TelegramTransport.sendTelegramReply;
      vi.spyOn(TelegramTransport, "sendTelegramReply").mockImplementation(async (...args) => {
        const source = required(f.service().config.projects.source?.sources.bot);
        if (source.type !== "telegram") throw new Error("Unexpected fixture source");
        if (field === "chat") source.chatId = -3003;
        else source.token = "rotated-token";
        return send(...args);
      });
      const declaration = {
        state: "needs_input",
        revision: 0,
        agentLaunchId: "synthetic-shp-1",
        questions: [{ question: "Swapped", options: [{ text: "Continue", value: "go" }] }],
      };
      await f.api("shp-1", "task-status", declaration, { "x-spur-caller-session": "shp-1" });
      await f.tick();
      expect(f.calls.filter((call) => call.method === "sendMessage")).toHaveLength(0);
      const failures = notifyFailures(f);
      expect(failures.messages.at(-1)).toContain("source changed");
      expect(failures.messages.at(-1)).toContain("spur source settle --session shp-1");
    },
  );

  it("a very long session title is cut so the whole fallback stays one message", async () => {
    const f = await fixture();
    f.seed("shp-1", "spur-shepherd", { slots: { links: [], title: "T".repeat(5000) } });
    f.setCreate(async () => {
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET", syscall: "read" }),
      });
    });
    await pendingNoticeConsent(f, "Approve long title fixture?", 600);
    await f.tick();
    const messages = f.calls.filter((call) => call.method === "sendMessage");
    expect(messages).toHaveLength(1);
    const html = String(required(messages[0]).body.text);
    expect(html.replace(/<[^>]+>/gu, "").length).toBeLessThanOrEqual(4096);
    expect(html).toContain("…");
    expect(html.endsWith("spur source settle --session shp-1.")).toBe(true);
  });

  it("fallback send failure logs the settle hint and is never resent after restart", async () => {
    const f = await fixture();
    f.setSend(async () => {
      throw new Error("Synthetic send failure");
    });
    await unknownRequest(f, "question");
    const sends = () => f.calls.filter((call) => call.method === "sendMessage").length;
    const attempted = sends();
    expect(attempted).toBe(1);
    const failures = notifyFailures(f);
    expect(failures.count).toBe(2);
    const sendFailure = failures.messages.at(-1) ?? "";
    expect(sendFailure).toContain("Synthetic send failure");
    expect(sendFailure).toMatch(/spur source settle --session shp-1.*stray topic$/);
    await f.restart();
    await f.tick();
    expect(sends()).toBe(attempted);
    expect(notifyFailures(f).count).toBe(2);
  });

  it("settle clears only an unresolved session allocation and the next question allocates one topic", async () => {
    const f = await fixture();
    const human = { "x-spur-origin": "cli" };
    const settle = (headers: Record<string, string> = human) =>
      f.api("shp-1", "source-settle", {}, headers);
    const route = f.route();
    const base = { sessionId: "shp-1", attemptId: "settle", route };
    expect(await (await settle()).json()).toEqual({ ok: true, sessionId: "shp-1", settled: false });
    writeTelegramAllocation(f.dataDir, { ...base, phase: "unknown" });
    expect((await settle({ "x-spur-caller-session": "shp-1" })).status).toBe(403);
    expect(readTelegramAllocation(f.dataDir, "shp-1")?.phase).toBe("unknown");
    recordManagedTelegramTopic(f.dataDir, {
      sessionId: "shp-1",
      projectId: "source",
      sourceId: "bot",
      chatId: -1001,
      messageThreadId: 77,
    });
    const refused = await settle();
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain("77");
    expect(readTelegramAllocation(f.dataDir, "shp-1")?.phase).toBe("unknown");
    forgetManagedTelegramTopic(f.dataDir, -1001, 77);
    writeTelegramAllocation(f.dataDir, {
      ...base,
      phase: "allocated",
      messageThreadId: 78,
      topicName: "known",
    });
    expect((await settle()).status).toBe(400);
    expect(readTelegramAllocation(f.dataDir, "shp-1")?.phase).toBe("allocated");
    writeTelegramAllocation(f.dataDir, { ...base, phase: "unknown", handoffSourceId: "shp-0" });
    expect((await settle()).status).toBe(400);
    expect(readTelegramAllocation(f.dataDir, "shp-1")?.handoffSourceId).toBe("shp-0");
    writeTelegramAllocation(f.dataDir, { ...base, phase: "unknown" });
    expect(await (await settle()).json()).toEqual({ ok: true, sessionId: "shp-1", settled: true });
    expect(readTelegramAllocation(f.dataDir, "shp-1")).toBeNull();
    expect(
      readEventLog(f.dataDir).filter(
        (entry) => entry.event === "source.telegram.allocation_settled",
      ),
    ).toHaveLength(1);
    expect(f.calls.filter((call) => call.method === "createForumTopic")).toHaveLength(0);
    const declaration = {
      state: "needs_input",
      revision: 0,
      agentLaunchId: "synthetic-shp-1",
      questions: [{ question: "After settle", options: [{ text: "Continue", value: "go" }] }],
    };
    await f.api("shp-1", "task-status", declaration, { "x-spur-caller-session": "shp-1" });
    await f.tick();
    expect(f.calls.filter((call) => call.method === "createForumTopic")).toHaveLength(1);
    const sent = required(f.calls.find((call) => call.method === "sendMessage"));
    expect(sent.body.message_thread_id).toBe(41);
    expect(String(sent.body.text)).toContain("After settle");
  });
});
