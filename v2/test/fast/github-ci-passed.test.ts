import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { githubSourceModule } from "../../src/event-sources/github.js";
import type { SourceHandle } from "../../src/event-sources/types.js";
import * as ghModule from "../../src/gh.js";
import { listSessions, readGitHubCiHeads, writeSession } from "../../src/metadata.js";
import { allowsPrAlertBatch } from "../../src/pr-alert-owner.js";
import type { PersistedSendBatch, ReviewEventData, SessionRecord } from "../../src/types.js";
import type * as workspaceModule from "../../src/workspace.js";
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

function commit(oid: string, checks: unknown[], totalCount = checks.length, previous = false) {
  return {
    nodes: [
      {
        commit: {
          oid,
          statusCheckRollup: {
            contexts: {
              totalCount,
              nodes: checks,
              pageInfo: { hasPreviousPage: previous, startCursor: previous ? "older" : null },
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
    checks: [check("Quality", "PENDING")],
    secondPage: undefined as ReturnType<typeof commit> | undefined,
    rules: async (): Promise<unknown> => requiredRules,
    classic: classicPolicy as unknown,
  };
  const prReads = vi.fn();
  gh.mockImplementation(async (_cwd: string, ...args: string[]) => {
    if (args.includes("repos/acme/api/rules/branches/main")) {
      expect(args).toEqual(expect.arrayContaining(["--method", "GET", "--paginate", "--slurp"]));
      return JSON.stringify(await input.rules());
    }
    if (args.some((arg) => arg.includes("branchProtectionRule")))
      return JSON.stringify(input.classic);
    if (args.some((arg) => arg.includes("s0:node(")))
      return JSON.stringify({ data: { s0: { commits: input.secondPage } } });
    if (!args.some((arg) => arg.includes("a0:pullRequest(")))
      throw new Error("Unexpected GitHub request");
    prReads();
    return JSON.stringify({
      data: {
        r: {
          a0: {
            id: "PR_42",
            ...owner.pr,
            title: "Keep CI green",
            state: "OPEN",
            isDraft: false,
            mergeable: "MERGEABLE",
            mergeStateStatus: "CLEAN",
            headRefName: owner.branch,
            headRefOid: input.oid,
            headRepository: { nameWithOwner: "acme/api" },
            baseRefName: "main",
            commits: commit(
              input.oid,
              input.checks,
              input.checks.length + Number(!!input.secondPage),
              !!input.secondPage,
            ),
          },
        },
      },
    });
  });
  return {
    owner,
    dataDir,
    input,
    prReads,
    readHeads: () => readGitHubCiHeads(dataDir, "api", "pr-watch"),
    wakes: () => emit.mock.calls.filter(([name]) => name === "github:ci_passed"),
    async start(signal = new AbortController().signal) {
      const handle = await githubSourceModule.start({
        sourceId: "pr-watch",
        projectId: "api",
        dataDir,
        config: { type: "github", intervalMs: 3_600_000, runOnStart: true, emitExisting: true },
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

it("rejects a complete-looking check page read from a different head", async () => {
  const test = await fixture();
  const handle = await test.start();
  await test.poll(handle);
  test.input.checks = [check("optional", "SUCCESS")];
  test.input.secondPage = commit(nextHead, [check("Quality", "SUCCESS")], 2);
  await test.poll(handle);
  expect(test.wakes()).toHaveLength(0);
  test.input.secondPage = commit(head, [check("Quality", "SUCCESS")], 2);
  await test.poll(handle);
  expect(test.wakes()).toHaveLength(1);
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
