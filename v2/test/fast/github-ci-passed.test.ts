import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { AutoPingService } from "../../src/auto-ping.js";
import { EventBus } from "../../src/event-bus.js";
import { githubSourceModule } from "../../src/event-sources/github.js";
import type { SourceHandle } from "../../src/event-sources/types.js";
import * as ghModule from "../../src/gh.js";
import {
  listSessions,
  listGitHubCiSources,
  readGitHubCiHeads,
  readPendingSendBatches,
  readReviewSourceSnapshot,
  readSession,
  writeReviewSourceSnapshot,
  writeSession,
} from "../../src/metadata.js";
import { allowsPrAlertBatch } from "../../src/pr-alert-owner.js";
import type { SessionService } from "../../src/session-service.js";
import { SensitiveTmuxTransportError } from "../../src/runtime-tmux.js";
import { startConfiguredTriggers } from "../../src/triggers.js";
import type {
  AppConfig,
  PersistedSendBatch,
  ReviewEventData,
  SessionRecord,
} from "../../src/types.js";
import type * as workspaceModule from "../../src/workspace.js";
import { writeWorkspaceState } from "../../src/workspace-store.js";
import { createTempDir } from "../helpers/common.js";

const { gh } = vi.hoisted(() => ({ gh: vi.fn() }));
vi.mock("../../src/gh.js", async (original) => ({
  ...(await original<typeof ghModule>()),
  gh,
}));
vi.mock("../../src/workspace.js", async (original) => ({
  ...(await original<typeof workspaceModule>()),
  readBranchPushUrl: async () => "https://github.com/acme/api.git",
}));

const handles: SourceHandle[] = [];
const directories: string[] = [];
const head = "a".repeat(40);
const nextHead = "b".repeat(40);

afterEach(async () => {
  await Promise.all(handles.splice(0).map((handle) => handle.stop()));
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  gh.mockReset();
  ghModule._resetGhUsageForTests();
  vi.useRealTimers();
});

function check(name: string, state: string, suite = 1, app = 15368, incompleteProducer = false) {
  return {
    id: `${name}-${suite}-${app}`,
    name,
    status: state === "PENDING" ? "IN_PROGRESS" : "COMPLETED",
    conclusion: state === "PENDING" ? null : state,
    checkSuite: {
      databaseId: suite,
      createdAt: new Date(suite * 1000).toISOString(),
      app: { databaseId: app },
      workflowRun: incompleteProducer ? { event: "pull_request", workflow: null } : null,
    },
  };
}

function commit(oid: string, checks: unknown[]) {
  return {
    nodes: [
      {
        commit: {
          oid,
          statusCheckRollup: {
            contexts: {
              totalCount: checks.length,
              nodes: checks,
              pageInfo: { hasPreviousPage: false },
            },
          },
        },
      },
    ],
  };
}

const requiredRules = [
  [
    {
      type: "required_status_checks",
      parameters: { required_status_checks: [{ context: "Quality", integration_id: 15368 }] },
    },
  ],
];
const classicPolicy = { data: { r: { ref: { branchProtectionRule: null } } } };

async function fixture() {
  const dataDir = await createTempDir("spur-github-ci-passed-");
  directories.push(dataDir);
  const worktreePath = join(dataDir, "worktree");
  await mkdir(worktreePath);
  const owner: SessionRecord = {
    id: "api-a1b2",
    project: "api",
    workspaceId: "api-a1b2",
    agent: "claude",
    prompt: "Own the PR",
    branch: "feature/ci",
    pr: { number: 42, url: "https://github.com/acme/api/pull/42", repo: "acme/api" },
    worktree: true,
    worktreePath,
    tmuxSession: "api-a1b2",
    launchCommand: "claude",
    status: "running",
    createdAt: "2026-04-26T09:00:00.000Z",
    updatedAt: "2026-04-26T09:00:00.000Z",
    closeoutOwner: true,
  };
  writeSession(dataDir, owner);
  expect(listSessions(dataDir, [], { strict: true })).toMatchObject([
    { id: owner.id, pr: owner.pr },
  ]);

  const emit = vi.fn<(name: string, data?: unknown) => void>();
  const input = {
    oid: head,
    state: "OPEN",
    pr: owner.pr,
    headRepository: { nameWithOwner: "acme/api" } as { nameWithOwner: string } | null,
    checks: [check("Quality", "PENDING")],
    rules: async (): Promise<unknown> => requiredRules,
    classic: classicPolicy as unknown,
    ciResponse: async () => {},
    reviewResponse: async () => {},
  };
  const prReads = vi.fn();
  const ciReads = vi.fn();
  gh.mockImplementation(async (_cwd: string, ...args: string[]) => {
    if (args.includes(`repos/${input.pr?.repo}/rules/branches/main`)) {
      expect(args).toEqual(expect.arrayContaining(["--method", "GET", "--paginate", "--slurp"]));
      return JSON.stringify(await input.rules());
    }
    if (args.some((arg) => arg.includes("branchProtectionRule")))
      return JSON.stringify(input.classic);
    if (args.some((arg) => arg.includes("query GitHubCiObservation"))) {
      ciReads();
      const response = JSON.stringify({
        data: {
          r: {
            pullRequest: {
              state: input.state,
              mergeable: "MERGEABLE",
              headRefOid: input.oid,
              baseRefOid: "base",
              baseRefName: "main",
              potentialMergeCommit: {
                oid: "merge",
                parents: { totalCount: 2, nodes: [{ oid: "base" }, { oid: input.oid }] },
                statusCheckRollup: null,
              },
              commits: commit(input.oid, input.checks),
            },
          },
        },
      });
      if (args.some((arg) => arg.includes("query GitHubCiObservation("))) await input.ciResponse();
      return response;
    }
    if (!args.some((arg) => arg.includes("a0:pullRequest(")))
      throw new Error("Unexpected GitHub request");
    prReads();
    const response = JSON.stringify({
      data: {
        r: {
          a0: {
            id: "PR_42",
            ...input.pr,
            title: "Keep CI green",
            state: input.state,
            isDraft: false,
            mergeable: "MERGEABLE",
            mergeStateStatus: "CLEAN",
            headRefName: owner.branch,
            headRefOid: input.oid,
            headRepository: input.headRepository,
            baseRefName: "main",
            commits: commit(input.oid, input.checks),
          },
        },
      },
    });
    await input.reviewResponse();
    return response;
  });
  return {
    owner,
    dataDir,
    input,
    prReads,
    ciReads,
    emit,
    readHeads: () => readGitHubCiHeads(dataDir, "api", "pr-watch"),
    wakes: () => emit.mock.calls.filter(([name]) => name === "github:ci_passed"),
    async start(signal = new AbortController().signal, routes = ["green"]) {
      const handle = await githubSourceModule.start({
        sourceId: "pr-watch",
        projectId: "api",
        dataDir,
        config: { type: "github", intervalMs: 3_600_000, runOnStart: true, emitExisting: true },
        githubCiPassedRoutes: routes,
        emit,
        signal,
        logger: {},
        resolveWebBaseUrl: async () => null,
      });
      handles.push(handle);
      return handle;
    },
    async poll(handle: SourceHandle) {
      const count = prReads.mock.calls.length;
      handle.runOnStart?.();
      await setImmediate();
      expect(prReads, JSON.stringify(gh.mock.calls)).toHaveBeenCalledTimes(count + 1);
    },
  };
}

it.each(["PENDING", "FAILURE"])("wakes once after %s, re-arms on a new head", async (state) => {
  const test = await fixture();
  const handle = await test.start();
  test.input.checks = [check("Quality", state)];
  await test.poll(handle);
  expect(test.wakes()).toHaveLength(0);
  test.input.checks = [check("Quality", "SUCCESS")];
  await test.poll(handle);
  expect(test.wakes()).toEqual([
    [
      "github:ci_passed",
      expect.objectContaining({
        sessionId: test.owner.id,
        signals: [expect.objectContaining({ revision: JSON.stringify([head, "suite:1"]) })],
      }),
    ],
  ]);

  await test.poll(handle);
  test.input.checks = [check("Quality", "PENDING", 2)];
  await test.poll(handle);
  test.input.checks = [check("Quality", "SUCCESS", 2)];
  await test.poll(handle);
  expect(test.wakes()).toHaveLength(1);

  test.input.oid = nextHead;
  test.input.checks = [check("Quality", "PENDING", 3)];
  await test.poll(handle);
  test.input.checks = [check("Quality", "SUCCESS", 3)];
  await test.poll(handle);
  expect(test.wakes()).toHaveLength(2);
});

it("recovers a pending observation and keeps the consumed head across restarts", async () => {
  const test = await fixture();
  const pending = await test.start();
  await test.poll(pending);
  expect([...test.readHeads().values()]).toEqual([null]);
  await pending.stop();

  const green = await test.start();
  test.input.checks = [check("Quality", "SUCCESS")];
  await test.poll(green);
  expect(test.wakes()).toHaveLength(1);
  await green.stop();

  await test.poll(await test.start());
  expect(test.wakes()).toHaveLength(1);
});

it("keeps initial green silent and unconsumed", async () => {
  const test = await fixture();
  const handle = await test.start();
  test.input.checks = [check("Quality", "SUCCESS")];
  await test.poll(handle);
  expect(test.wakes()).toHaveLength(0);
  expect(test.readHeads().size).toBe(0);
  test.input.checks = [check("Quality", "FAILURE")];
  await test.poll(handle);
  test.input.checks = [check("Quality", "SUCCESS")];
  await test.poll(handle);
  expect(test.wakes()).toHaveLength(1);
});

it("requires the full policy union and rejects ambiguous or non-success checks", async () => {
  const test = await fixture();
  test.input.classic = {
    data: {
      r: {
        ref: {
          branchProtectionRule: {
            requiresStatusChecks: true,
            requiredStatusChecks: [{ context: "Runtime", app: null }],
          },
        },
      },
    },
  };
  const handle = await test.start();
  await test.poll(handle);
  const quality = check("Quality", "SUCCESS");
  for (const checks of [
    [quality],
    ...["SKIPPED", "NEUTRAL", "CANCELLED"].map((state) => [quality, check("Runtime", state)]),
    [check("Quality", "SUCCESS", 1, 99), check("Runtime", "SUCCESS")],
    [quality, check("Runtime", "SUCCESS"), check("Quality", "FAILURE", 2, 15368, true)],
  ]) {
    test.input.checks = checks;
    await test.poll(handle);
    expect(test.wakes()).toHaveLength(0);
  }
  test.input.checks = [quality, check("Runtime", "SUCCESS"), check("optional", "FAILURE")];
  test.input.rules = async () => {
    throw new Error("HTTP 403");
  };
  await test.poll(handle);
  expect(test.wakes()).toHaveLength(0);
  test.input.rules = async () => requiredRules;
  await test.poll(handle);
  expect(test.wakes()).toHaveLength(1);
});

it("keeps ordinary feedback independent of a blocked CI policy read", async () => {
  const test = await fixture();
  const handle = await test.start();
  let release!: (value: unknown) => void;
  const rule = new Promise<unknown>((resolve) => {
    release = resolve;
  });
  const rules = vi.fn(() => rule);
  test.input.rules = rules;
  try {
    await test.poll(handle);
    expect(rules).toHaveBeenCalledOnce();
    test.input.checks = [check("Quality", "FAILURE")];
    await test.poll(handle);
    expect(test.emit).toHaveBeenCalledWith("github:ci_failed", expect.anything());
    expect(rules).toHaveBeenCalledOnce();
  } finally {
    release(requiredRules);
  }
});

it("does not read CI policy without a configured send route", async () => {
  const test = await fixture();
  const handle = await test.start(undefined, []);
  test.input.checks = [check("Quality", "FAILURE")];
  await test.poll(handle);
  expect(test.emit).toHaveBeenCalledWith("github:ci_failed", expect.anything());
  expect(test.ciReads).not.toHaveBeenCalled();
});

it("does not write a retired poll's observation after its policy read", async () => {
  const test = await fixture();
  const abort = new AbortController();
  const retired = await test.start(abort.signal);
  let resolvePolicy!: (value: unknown) => void;
  const policy = new Promise<unknown>((resolve) => {
    resolvePolicy = resolve;
  });
  const rules = vi.fn(() => policy);
  test.input.rules = rules;
  try {
    retired.runOnStart?.();
    await vi.waitFor(() => expect(rules).toHaveBeenCalledOnce());
  } finally {
    abort.abort();
    resolvePolicy(requiredRules);
  }
  await retired.stop();
  await setImmediate();
  expect(test.readHeads().size).toBe(0);
  expect(test.wakes()).toHaveLength(0);
});

it("breaks recipient precedence ties safely and rechecks the head at delivery", async () => {
  const test = await fixture();
  const peer = { ...test.owner, id: "api-aaaa", workspaceId: "api-aaaa", tmuxSession: "api-aaaa" };
  writeSession(test.dataDir, peer);
  const handle = await test.start();
  await test.poll(handle);
  expect(test.readHeads().size).toBe(0);
  writeSession(test.dataDir, { ...peer, closeoutOwner: false });
  await test.poll(handle);
  test.input.checks = [check("Quality", "SUCCESS")];
  await test.poll(handle);
  expect(test.wakes()).toHaveLength(1);
  const event = test.wakes()[0]?.[1] as ReviewEventData;
  expect(event.sessionId).toBe(test.owner.id);
  const batch: PersistedSendBatch = {
    kind: "review",
    providerId: "github",
    projectId: "api",
    sourceId: "pr-watch",
    ...event,
  };
  expect(allowsPrAlertBatch(test.dataDir, test.owner, batch)).toBe(true);
  test.input.oid = nextHead;
  await test.poll(handle);
  expect(allowsPrAlertBatch(test.dataDir, test.owner, batch)).toBe(false);
});

type CiFixture = Awaited<ReturnType<typeof fixture>>;

function startCiTriggers(
  test: CiFixture,
  deliver: SessionService["deliver"],
  options: { route?: boolean; activation?: Promise<boolean> } = {},
) {
  const autoPing = new AutoPingService(test.dataDir);
  const config = {
    dataDir: test.dataDir,
    projects: {
      api: {
        sources: { "pr-watch": { type: "github" } },
        triggers:
          options.route === false
            ? {}
            : {
                green: {
                  source: "pr-watch",
                  event: "github:ci_passed",
                  send: { interrupt: false },
                },
              },
      },
    },
  } as unknown as AppConfig;
  const controller = startConfiguredTriggers({
    config,
    autoPing,
    bus: new EventBus(),
    sessionService: {
      get: async (sessionId: string) => {
        const session = readSession(test.dataDir, sessionId);
        if (!session) throw new Error("Unknown test session");
        return {
          ...session,
          state: "waiting",
          workspaceExists: true,
          lastActivityAt: session.createdAt,
        };
      },
      deliver,
    } as unknown as SessionService,
    ...(options.activation ? { activation: options.activation } : {}),
    logger: { warn: vi.fn() },
  });
  handles.push({
    stop: async () => {
      await controller.stop();
      autoPing.dispose();
    },
  });
  return controller;
}

async function prepareReadyWake(test: CiFixture) {
  const source = await test.start();
  await test.poll(source);
  test.input.checks = [check("Quality", "SUCCESS")];
  await test.poll(source);
  expect(test.wakes()).toHaveLength(1);
  expect(readPendingSendBatches(test.dataDir).size).toBe(0);
  return source;
}

function pendingWake(test: CiFixture) {
  return [...readPendingSendBatches(test.dataDir).values()][0];
}

async function handOff(test: CiFixture, source: SourceHandle): Promise<SessionRecord> {
  const successor = {
    ...test.owner,
    id: "api-b0b0",
    workspaceId: "api-b0b0",
    tmuxSession: "api-b0b0",
  };
  writeSession(test.dataDir, { ...test.owner, status: "stopped" });
  writeSession(test.dataDir, successor);
  await test.poll(source);
  return successor;
}

function passSendWindow() {
  vi.setSystemTime(Date.now() + 60_000);
}

function acceptingDelivery() {
  return vi.fn<SessionService["deliver"]>(async (sessionId, _message, options) => {
    expect(options?.allowDelivery?.()).toBe(true);
    options?.observeDelivery?.("input-started");
    options?.observeDelivery?.("accepted");
    return { id: sessionId } as Awaited<ReturnType<SessionService["deliver"]>>;
  });
}

it("admits a durable READY wake after restart without emitting another source event", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const test = await fixture();
  await (await prepareReadyWake(test)).stop();
  const deliver = acceptingDelivery();
  const controller = startCiTriggers(test, deliver);
  await vi.waitFor(() => expect(pendingWake(test)?.batch.sessionId).toBe(test.owner.id));
  passSendWindow();
  controller.nudgeSession(test.owner.id);
  await vi.waitFor(() => expect(pendingWake(test)).toBeUndefined());
  expect(deliver).toHaveBeenCalledOnce();
  await controller.stop();
  startCiTriggers(test, deliver).nudgeSession(test.owner.id);
  expect(pendingWake(test)).toBeUndefined();
  expect(test.wakes()).toHaveLength(1);
});

it("moves the same durable custody to the successor while definitely unsent", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const test = await fixture();
  const source = await prepareReadyWake(test);
  const deliver = acceptingDelivery();
  const controller = startCiTriggers(test, deliver);
  await vi.waitFor(() => expect(pendingWake(test)?.batch.sessionId).toBe(test.owner.id));
  const key = pendingWake(test)?.queueKey;
  const successor = await handOff(test, source);
  controller.nudgeSession(successor.id);
  await vi.waitFor(() => expect(pendingWake(test)?.batch.sessionId).toBe(successor.id));
  expect([...readPendingSendBatches(test.dataDir).keys()]).toEqual([key]);
  passSendWindow();
  controller.nudgeSession(successor.id);
  await vi.waitFor(() => expect(pendingWake(test)).toBeUndefined());
  expect(deliver).toHaveBeenCalledExactlyOnceWith(
    successor.id,
    expect.any(String),
    expect.anything(),
  );
  expect(test.wakes()).toHaveLength(1);
});

it("preserves an undelivered wake while the successor still has the prior head", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const test = await fixture();
  const source = await prepareReadyWake(test);
  const deliver = acceptingDelivery();
  const controller = startCiTriggers(test, deliver);
  await vi.waitFor(() => expect(pendingWake(test)?.batch.sessionId).toBe(test.owner.id));

  const successor = {
    ...test.owner,
    id: "api-b0b0",
    workspaceId: "api-b0b0",
    tmuxSession: "api-b0b0",
  };
  const snapshot = readReviewSourceSnapshot(
    test.dataDir,
    "github",
    "api",
    "pr-watch",
    test.owner.id,
  );
  if (!snapshot) throw new Error("Expected owner PR snapshot");
  writeReviewSourceSnapshot(test.dataDir, "github", "api", "pr-watch", successor.id, {
    ...snapshot,
    headRefOid: nextHead,
  });
  writeSession(test.dataDir, { ...test.owner, status: "stopped" });
  writeSession(test.dataDir, successor);
  controller.nudgeSession(successor.id);
  await setImmediate();
  expect([...test.readHeads().values()]).toEqual([expect.objectContaining({ routes: ["green"] })]);
  expect(pendingWake(test)?.batch.sessionId).toBe(test.owner.id);

  await test.poll(source);
  controller.nudgeSession(successor.id);
  await vi.waitFor(() => expect(pendingWake(test)?.batch.sessionId).toBe(successor.id));
  passSendWindow();
  controller.nudgeSession(successor.id);
  await vi.waitFor(() => expect(pendingWake(test)).toBeUndefined());
  expect(deliver).toHaveBeenCalledExactlyOnceWith(
    successor.id,
    expect.any(String),
    expect.anything(),
  );
  expect(test.wakes()).toHaveLength(1);
});

it.each(["transport unknown", "post-input guard loss"])(
  "never transfers or replays a submitting wake after %s",
  async (outcome) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const test = await fixture();
    const source = await prepareReadyWake(test);
    let release!: () => void;
    const inFlight = new Promise<void>((resolve) => {
      release = resolve;
    });
    const deliver = vi.fn<SessionService["deliver"]>(async (sessionId, _message, options) => {
      expect(options?.allowDelivery?.()).toBe(true);
      options?.observeDelivery?.("input-started");
      await inFlight;
      if (outcome === "post-input guard loss") {
        expect(options?.allowDelivery?.()).toBe(false);
        return { id: sessionId } as Awaited<ReturnType<SessionService["deliver"]>>;
      }
      throw new SensitiveTmuxTransportError({
        code: "TIMEOUT",
        operation: "submit-key",
        sessionName: sessionId,
      });
    });
    const controller = startCiTriggers(test, deliver);
    let successor: SessionRecord;
    try {
      await vi.waitFor(() => expect(pendingWake(test)).toBeDefined());
      passSendWindow();
      controller.nudgeSession(test.owner.id);
      await vi.waitFor(() => expect(deliver).toHaveBeenCalledOnce());
      successor = await handOff(test, source);
      controller.nudgeSession(successor.id);
      await setImmediate();
      expect(pendingWake(test)?.batch.sessionId).toBe(test.owner.id);
    } finally {
      release();
    }
    await vi.waitFor(() => expect(pendingWake(test)).toBeUndefined());
    await controller.stop();
    startCiTriggers(test, deliver).nudgeSession(successor.id);
    await setImmediate();
    expect(pendingWake(test)).toBeUndefined();
    expect(deliver).toHaveBeenCalledOnce();
  },
);

it("holds a queued wake through a same-head rerun until fresh CI passes", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const test = await fixture();
  await prepareReadyWake(test);
  const deliver = acceptingDelivery();
  const controller = startCiTriggers(test, deliver);
  await vi.waitFor(() => expect(pendingWake(test)).toBeDefined());
  test.input.checks = [check("Quality", "PENDING", 2)];
  const priorReads = test.ciReads.mock.calls.length;
  passSendWindow();
  controller.nudgeSession(test.owner.id);
  await vi.waitFor(() => expect(test.ciReads.mock.calls.length).toBeGreaterThan(priorReads));
  await setImmediate();
  expect(deliver).not.toHaveBeenCalled();
  expect(pendingWake(test)?.claim).toBeUndefined();
  test.input.checks = [check("Quality", "SUCCESS", 2)];
  passSendWindow();
  controller.nudgeSession(test.owner.id);
  await vi.waitFor(() => expect(pendingWake(test)).toBeUndefined());
  expect(deliver).toHaveBeenCalledOnce();
  expect(test.wakes()).toHaveLength(1);
});

it("retires a removed route on activation and preserves it if config rolls back", async () => {
  const test = await fixture();
  await prepareReadyWake(test);
  const deliver = acceptingDelivery();
  const initial = startCiTriggers(test, deliver);
  await vi.waitFor(() => expect(pendingWake(test)).toBeDefined());
  await initial.stop();

  let decide!: (active: boolean) => void;
  const activation = new Promise<boolean>((resolve) => {
    decide = resolve;
  });
  const rejected = startCiTriggers(test, deliver, { route: false, activation });
  decide(false);
  await rejected.stop();
  expect(pendingWake(test)).toBeDefined();
  expect([...test.readHeads().values()]).toEqual([expect.objectContaining({ routes: ["green"] })]);

  await startCiTriggers(test, deliver, { route: false }).stop();
  expect(pendingWake(test)).toBeUndefined();
  expect([...test.readHeads().values()]).toEqual([expect.objectContaining({ routes: [] })]);
  startCiTriggers(test, deliver).nudgeSession(test.owner.id);
  await setImmediate();
  expect(pendingWake(test)).toBeUndefined();
  expect(deliver).not.toHaveBeenCalled();
});

it("retires an unsubmitted wake when a newer head is observed", async () => {
  const test = await fixture();
  const source = await prepareReadyWake(test);
  const deliver = acceptingDelivery();
  const controller = startCiTriggers(test, deliver);
  await vi.waitFor(() => expect(pendingWake(test)).toBeDefined());
  test.input.oid = nextHead;
  test.input.rules = async () => {
    throw new Error("Required check policy unavailable");
  };
  await test.poll(source);
  controller.nudgeSession(test.owner.id);
  await vi.waitFor(() => expect(pendingWake(test)).toBeUndefined());
  expect([...test.readHeads().values()]).toEqual([expect.objectContaining({ routes: [] })]);
  test.input.oid = head;
  await test.poll(source);
  await controller.stop();
  startCiTriggers(test, deliver).nudgeSession(test.owner.id);
  await setImmediate();
  expect(pendingWake(test)).toBeUndefined();
  expect(deliver).not.toHaveBeenCalled();
});

it("retires an undelivered wake from a fresh terminal PR read even after the fork disappears", async () => {
  const test = await fixture();
  const source = await prepareReadyWake(test);
  const deliver = acceptingDelivery();
  const controller = startCiTriggers(test, deliver);
  await vi.waitFor(() => expect(pendingWake(test)).toBeDefined());

  test.input.state = "CLOSED";
  test.input.headRepository = null;
  await test.poll(source);
  controller.nudgeSession(test.owner.id);
  await vi.waitFor(() => expect(pendingWake(test)).toBeUndefined());
  expect([...test.readHeads().values()]).toEqual([expect.objectContaining({ routes: [] })]);
  expect(deliver).not.toHaveBeenCalled();
});

it("recovers retirement after restart between the terminal snapshot and ledger writes", async () => {
  const test = await fixture();
  const source = await prepareReadyWake(test);
  test.input.state = "CLOSED";
  const metadata = await import("../../src/metadata.js");
  const failRetirement = vi.spyOn(metadata, "writeGitHubCiHeads").mockImplementationOnce(() => {
    throw new Error("Interrupted CI retirement");
  });
  try {
    await test.poll(source);
    expect(failRetirement).toHaveBeenCalledOnce();
  } finally {
    failRetirement.mockRestore();
  }
  await source.stop();
  expect(
    readReviewSourceSnapshot(test.dataDir, "github", "api", "pr-watch", test.owner.id)?.signals.has(
      "closed:42",
    ),
  ).toBe(true);
  expect([...test.readHeads().values()]).toEqual([expect.objectContaining({ routes: ["green"] })]);

  const restarted = await test.start();
  await test.poll(restarted);
  expect([...test.readHeads().values()]).toEqual([expect.objectContaining({ routes: [] })]);
  expect(test.wakes()).toHaveLength(1);
});

function holdResponse<T>(value: T) {
  let release!: () => void;
  const pending = new Promise<T>((resolve) => {
    release = () => resolve(value);
  });
  return { respond: vi.fn(() => pending), release };
}

it.each(["CLOSED", "OPEN"])(
  "rechecks a terminal snapshot when a wake arrives during the lookup and GitHub is %s",
  async (currentState) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const test = await fixture();
    const source = await test.start();
    await test.poll(source);
    expect([...test.readHeads().values()]).toEqual([null]);

    const review = holdResponse(undefined);
    const ci = holdResponse(undefined);
    const policy = holdResponse(requiredRules);
    test.input.checks = [check("Quality", "SUCCESS")];
    if (currentState === "OPEN") test.input.rules = policy.respond;
    else test.input.ciResponse = ci.respond;
    try {
      await test.poll(source);
      expect(currentState === "OPEN" ? policy.respond : ci.respond).toHaveBeenCalledOnce();
      test.input.state = "CLOSED";
      test.input.reviewResponse = review.respond;
      await test.poll(source);
      expect(review.respond).toHaveBeenCalledOnce();
      expect([...test.readHeads().values()]).toEqual([null]);

      // Reopen while its earlier CLOSED response is still blocked. The detached
      // CI lookup can now prove green on that same head.
      test.input.state = currentState;
      policy.release();
      ci.release();
      await vi.waitFor(() => expect(test.wakes()).toHaveLength(1));
      expect([...test.readHeads().values()]).toEqual([
        expect.objectContaining({ routes: ["green"] }),
      ]);
    } finally {
      policy.release();
      ci.release();
      review.release();
    }
    await vi.waitFor(() =>
      expect(
        readReviewSourceSnapshot(
          test.dataDir,
          "github",
          "api",
          "pr-watch",
          test.owner.id,
        )?.signals.has("closed:42"),
      ).toBe(true),
    );
    expect([...test.readHeads().values()]).toEqual([
      expect.objectContaining({ routes: ["green"] }),
    ]);

    await source.stop();
    await test.poll(await test.start());
    const deliver = acceptingDelivery();
    const controller = startCiTriggers(test, deliver);
    if (currentState === "OPEN") {
      await vi.waitFor(() => expect(pendingWake(test)?.batch.sessionId).toBe(test.owner.id));
      passSendWindow();
      controller.nudgeSession(test.owner.id);
      await vi.waitFor(() => expect(pendingWake(test)).toBeUndefined());
      expect(deliver).toHaveBeenCalledOnce();
    } else {
      expect([...test.readHeads().values()]).toEqual([expect.objectContaining({ routes: [] })]);
      expect(pendingWake(test)).toBeUndefined();
      expect(deliver).not.toHaveBeenCalled();
    }
    expect(test.wakes()).toHaveLength(1);
  },
);

it("polls a rebound PR with the same number despite the previous repo's terminal snapshot", async () => {
  const test = await fixture();
  const source = await prepareReadyWake(test);
  test.input.state = "CLOSED";
  await test.poll(source);
  expect([...test.readHeads().values()]).toEqual([expect.objectContaining({ routes: [] })]);

  const pr = { number: 42, url: "https://github.com/acme/rebound/pull/42", repo: "acme/rebound" };
  writeWorkspaceState(test.dataDir, test.owner.id, { pr });
  test.input.pr = pr;
  test.input.state = "OPEN";
  test.input.checks = [check("Quality", "PENDING")];
  await test.poll(source);
  test.input.checks = [check("Quality", "SUCCESS")];
  await test.poll(source);
  expect(test.wakes()).toHaveLength(2);
  expect([...test.readHeads().values()]).toEqual([
    expect.objectContaining({ repo: "acme/api", routes: [] }),
    expect.objectContaining({ repo: "acme/rebound", routes: ["green"] }),
  ]);
});

it("admits a healthy wake and retries an unreadable earlier source independently", async () => {
  const test = await fixture();
  await prepareReadyWake(test);
  const removed = join(test.dataDir, "source-state", "github-ci-heads", "api", "00-removed.json");
  await writeFile(removed, "{invalid", "utf8");
  const listSources = listGitHubCiSources;
  const metadata = await import("../../src/metadata.js");
  const ordered = vi
    .spyOn(metadata, "listGitHubCiSources")
    .mockImplementation((...args) =>
      listSources(...args).sort((left, right) => left.sourceId.localeCompare(right.sourceId)),
    );
  try {
    const deliver = acceptingDelivery();
    const controller = startCiTriggers(test, deliver);
    await vi.waitFor(() => expect(pendingWake(test)?.batch.sessionId).toBe(test.owner.id));
    expect(ordered).toHaveBeenCalled();
    await writeFile(removed, JSON.stringify(Object.fromEntries(test.readHeads())), "utf8");
    controller.nudgeSession(test.owner.id);
    expect([...readGitHubCiHeads(test.dataDir, "api", "00-removed").values()]).toEqual([
      expect.objectContaining({ routes: [] }),
    ]);
    expect(pendingWake(test)?.batch.sessionId).toBe(test.owner.id);
  } finally {
    ordered.mockRestore();
  }
});

it("keeps accepted custody until durable retirement succeeds", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const test = await fixture();
  await prepareReadyWake(test);
  const ledger = join(test.dataDir, "source-state", "github-ci-heads", "api", "pr-watch.json");
  const deliver = vi.fn<SessionService["deliver"]>(async (sessionId, _message, options) => {
    expect(options?.allowDelivery?.()).toBe(true);
    options?.observeDelivery?.("input-started");
    options?.observeDelivery?.("accepted");
    await rename(ledger, `${ledger}.held`);
    await mkdir(ledger);
    return { id: sessionId } as Awaited<ReturnType<SessionService["deliver"]>>;
  });
  const controller = startCiTriggers(test, deliver);
  await vi.waitFor(() => expect(pendingWake(test)).toBeDefined());
  passSendWindow();
  controller.nudgeSession(test.owner.id);
  await vi.waitFor(() => expect(deliver).toHaveBeenCalledOnce());
  await controller.stop();
  expect(pendingWake(test)?.claim?.submission?.phase).toBe("submitting");
  await rm(ledger, { recursive: true });
  await rename(`${ledger}.held`, ledger);
  const restored = startCiTriggers(test, deliver);
  restored.nudgeSession(test.owner.id);
  await vi.waitFor(() => expect(pendingWake(test)).toBeUndefined());
  expect([...test.readHeads().values()]).toEqual([expect.objectContaining({ routes: [] })]);
  expect(deliver).toHaveBeenCalledOnce();
});
