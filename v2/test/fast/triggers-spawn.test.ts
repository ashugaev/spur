import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventBus } from "../../src/event-bus.js";
import { AutoPingService } from "../../src/auto-ping.js";
import { AuthorizationCooldownError } from "../../src/auth-accounts.js";
import {
  readPendingSpawnWork,
  writePendingSpawnWork,
  recordWorkItemLifecycle,
  readWorkItemLifecycles,
  readPendingSendBatches,
} from "../../src/metadata.js";
import { SessionAdmissionDeniedError } from "../../src/session-service.js";
import { startConfiguredTriggers } from "../../src/triggers.js";
import { loadConfig } from "../../src/config.js";
import { projectTaskStatus } from "../../src/task-status.js";
import type { SessionRecord } from "../../src/types.js";

const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(blocks = [{ prompt: "review" }]) {
  vi.useFakeTimers();
  const dataDir = mkdtempSync(join(tmpdir(), "spur-spawn-queue-"));
  dirs.push(dataDir);
  const bus = new EventBus();
  const config = {
    dataDir,
    projects: {
      test: {
        sources: { tick: { type: "cron" } },
        triggers: { review: { source: "tick", event: "cron:tick", spawn: { blocks } } },
      },
    },
  };
  const spawn = vi.fn().mockResolvedValue({ id: "test-1", status: "running" });
  const birth = vi.fn();
  const get = vi.fn().mockResolvedValue({ id: "test-1", status: "running", workspaceExists: true });
  const deps = {
    config: config as never,
    bus,
    sessionService: { spawn, get, getTriggerBirth: birth } as never,
    autoPing: { setConfiguredRouteAuthorities: vi.fn() } as never,
    logger: { warn: vi.fn() },
  };
  const emit = () =>
    bus.emit({
      projectId: "test",
      sourceId: "tick",
      name: "cron:tick",
      occurrenceId: "tick-1",
      data: {},
    });
  return { dataDir, config, spawn, get, birth, deps, emit };
}

function workItemFixture(blocks?: { prompt: string }[]) {
  const f = fixture(blocks);
  const eventName = "github:work_item.new";
  f.config.projects.test.sources.tick.type = "github";
  f.config.projects.test.triggers.review.event = eventName;
  const data = {
    externalId: "acme/api#42",
    url: "https://github.com/acme/api/pull/42",
    number: 42,
    title: "Review changes",
    repo: "acme/api",
  };
  const emit = (occurrenceId = "work-item-1") =>
    f.deps.bus.emit({ projectId: "test", sourceId: "tick", name: eventName, occurrenceId, data });
  const readClaim = () => readWorkItemLifecycles(f.dataDir, "test", "tick").get(data.externalId);
  return { ...f, data, emit, readClaim };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe("parsed autoClose policy", () => {
  it.each([
    {
      key: "autoComplete",
      configured: true,
      retained: true,
      age: 300000,
      native: "waiting",
      sessionStatus: "running",
      lifecycleState: "running",
      closes: 1,
    },
    {
      key: "autoClose",
      configured: true,
      retained: true,
      age: 300000,
      native: "waiting",
      sessionStatus: "running",
      lifecycleState: "running",
      closes: 1,
    },
    {
      key: "autoClose",
      configured: true,
      retained: true,
      age: 299999,
      native: "waiting",
      sessionStatus: "running",
      lifecycleState: "running",
      closes: 0,
    },
    {
      key: "autoComplete",
      configured: false,
      retained: true,
      age: 300000,
      native: "waiting",
      sessionStatus: "running",
      lifecycleState: "running",
      closes: 0,
    },
    {
      key: "autoClose",
      configured: false,
      retained: true,
      age: 300000,
      native: "waiting",
      sessionStatus: "running",
      lifecycleState: "running",
      closes: 0,
    },
    {
      key: "autoClose",
      configured: undefined,
      retained: true,
      age: 300000,
      native: "waiting",
      sessionStatus: "running",
      lifecycleState: "running",
      closes: 0,
    },
    {
      key: "autoClose",
      configured: true,
      retained: false,
      age: 300000,
      native: "waiting",
      sessionStatus: "running",
      lifecycleState: "running",
      closes: 0,
    },
    {
      key: "autoClose",
      configured: true,
      retained: true,
      age: 300000,
      native: "working",
      sessionStatus: "running",
      lifecycleState: "running",
      closes: 0,
    },
    {
      key: "autoClose",
      configured: true,
      retained: true,
      age: 300000,
      native: "needs_input",
      sessionStatus: "running",
      lifecycleState: "running",
      closes: 0,
    },
    {
      key: "autoClose",
      configured: true,
      retained: true,
      age: 300000,
      native: "rate_limited",
      sessionStatus: "running",
      lifecycleState: "running",
      closes: 0,
    },
    {
      key: "autoClose",
      configured: true,
      retained: true,
      age: 300000,
      native: "waiting",
      sessionStatus: "stopped",
      lifecycleState: "running",
      closes: 0,
    },
    {
      key: "autoClose",
      configured: true,
      retained: true,
      age: 300000,
      native: "waiting",
      sessionStatus: "running",
      lifecycleState: "pending",
      closes: 0,
    },
  ] as const)(
    "applies loaded $key=$configured retained=$retained age=$age native=$native session=$sessionStatus lifecycle=$lifecycleState",
    async ({ key, configured, retained, age, native, sessionStatus, lifecycleState, closes }) => {
      const f = fixture();
      const path = join(f.dataDir, "config.yaml");
      writeFileSync(
        path,
        `dataDir: ${JSON.stringify(f.dataDir)}
projects:
  test:
    path: ${JSON.stringify(f.dataDir)}
    sources:
      issues:
        type: github
        query: "is:issue is:open"
    triggers:
      pickup:
        source: issues
        event: github:work_item.new
        spawn:
          prompt: "Handle {{url}}"
${configured === undefined ? "" : `          ${key}: ${configured}`}
`,
      );
      const config = loadConfig(path);
      recordWorkItemLifecycle(f.dataDir, "test", "issues", {
        externalId: "repo#1",
        url: "https://example.com/1",
        number: 1,
        title: "Task",
        repo: "repo",
        createdAt: new Date(Date.now() - age).toISOString(),
        autoClose: retained,
        ...(lifecycleState === "running"
          ? { state: "running", sessionId: "test-1" }
          : { state: "pending", spawnWorkId: "owned" }),
      });
      let status: SessionRecord["status"] = sessionStatus;
      const complete = vi.fn(async () => {
        status = "completed";
      });
      const get = vi.fn(async () => ({
        id: "test-1",
        status,
        state: projectTaskStatus(
          {
            status,
            agentLaunchId: "launch",
            taskStatusRevision: 0,
            taskStatus: {
              state: "completed",
              revision: 0,
              agentLaunchId: "launch",
              updatedAt: new Date().toISOString(),
            },
          },
          native,
          native,
          true,
          true,
        ),
        runtimeAlive: true,
        workspaceExists: true,
      }));
      const controller = startConfiguredTriggers({
        config,
        bus: f.deps.bus,
        sessionService: { get, complete } as never,
        autoPing: f.deps.autoPing,
        logger: { warn: vi.fn() },
      });
      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(complete).toHaveBeenCalledTimes(closes);
        expect(readWorkItemLifecycles(f.dataDir, "test", "issues").get("repo#1")?.autoClose).toBe(
          retained,
        );
        if (closes) {
          expect(complete).toHaveBeenCalledWith("test-1", { prAction: "leave_open" });
          controller.nudgeSession("test-1");
          await vi.advanceTimersByTimeAsync(60_000);
          expect(complete).toHaveBeenCalledTimes(1);
          expect(readWorkItemLifecycles(f.dataDir, "test", "issues").get("repo#1")?.state).toBe(
            "completed",
          );
        }
      } finally {
        await controller.stop();
      }
    },
  );
});

describe("durable spawn admission", () => {
  it.each(["cooldown", "ordinary refusal"])(
    "retries an initial work-item sibling against the accepted desk after %s",
    async (reason) => {
      const f = workItemFixture([{ prompt: "anchor" }, { prompt: "sibling" }]);
      Object.assign(f.config.projects.test.triggers.review, { spawnDeskGroup: true });
      const delay = reason === "cooldown" ? 15_000 : 5_000;
      const retryAt = Date.now() + delay;
      f.spawn
        .mockResolvedValueOnce({ id: "test-anchor", status: "running" })
        .mockRejectedValueOnce(
          reason === "cooldown"
            ? new AuthorizationCooldownError("cooled", "claude", new Date(retryAt).toISOString())
            : new Error("spawn failed"),
        )
        .mockResolvedValueOnce({ id: "test-sibling", status: "running" });
      const controller = startConfiguredTriggers(f.deps);
      try {
        f.emit();
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(f.spawn).toHaveBeenCalledTimes(2);
        expect(f.readClaim()).toMatchObject({ state: "pending" });
        expect([...readPendingSpawnWork(f.dataDir).values()]).toMatchObject([
          {
            anchorSessionId: "test-anchor",
            blocks: [{ sessionId: "test-anchor" }, { attempts: 1, retryAt }],
          },
        ]);

        await vi.advanceTimersByTimeAsync(1);
        expect(f.spawn).toHaveBeenCalledTimes(3);
        expect(f.spawn.mock.calls[2]).toEqual(f.spawn.mock.calls[1]);
        expect(f.spawn.mock.calls[2]?.[0]).toMatchObject({
          prompt: "sibling",
          reuseWorkspaceSessionId: "test-anchor",
        });
        expect(f.readClaim()).toMatchObject({ state: "running", sessionId: "test-sibling" });
        expect(readPendingSpawnWork(f.dataDir).size).toBe(0);
      } finally {
        await controller.stop();
      }
    },
  );

  it.each([
    { reason: "restored", status: "stopped", workspaceExists: true, pending: true, joins: true },
    {
      reason: "still stopped",
      status: "stopped",
      workspaceExists: true,
      pending: true,
      joins: false,
    },
    {
      reason: "no workspace",
      status: "running",
      workspaceExists: false,
      pending: true,
      joins: false,
    },
    { reason: "unlisted", status: "stopped", workspaceExists: true, pending: false, joins: false },
    {
      reason: "restoring after policy change",
      status: "stopped",
      workspaceExists: true,
      pending: true,
      joins: true,
    },
    { reason: "killed", status: "killed", workspaceExists: true, pending: false, joins: false },
    {
      reason: "completed",
      status: "completed",
      workspaceExists: true,
      pending: false,
      joins: false,
    },
  ])(
    "recovers or retires a due sibling when its reboot anchor is $reason",
    async ({ reason, status, workspaceExists, pending, joins }) => {
      const f = workItemFixture([{ prompt: "anchor" }, { prompt: "sibling" }]);
      Object.assign(f.config.projects.test.triggers.review, { spawnDeskGroup: true });
      const retryAt = Date.now() + 5_000;
      const anchorSessionId = "test-anchor";
      f.spawn
        .mockResolvedValueOnce({ id: anchorSessionId, status: "running" })
        .mockRejectedValueOnce(
          new AuthorizationCooldownError("cooled", "claude", new Date(retryAt).toISOString()),
        )
        .mockResolvedValueOnce({ id: "test-sibling", status: "running" });
      let controller = startConfiguredTriggers(f.deps);
      try {
        f.emit();
        await vi.advanceTimersByTimeAsync(0);
        await controller.stop();
        const checkpoint = [...readPendingSpawnWork(f.dataDir).values()];
        const claim = f.readClaim();
        expect(checkpoint).toMatchObject([
          { anchorSessionId, blocks: [{ sessionId: anchorSessionId }, { attempts: 1, retryAt }] },
        ]);
        expect(claim).toMatchObject({ state: "pending" });

        vi.setSystemTime(retryAt + 1);
        const restoring = reason === "restoring after policy change";
        f.get.mockResolvedValue({
          id: anchorSessionId,
          status,
          workspaceExists,
          lifecycle: { operation: restoring ? { action: "restore", phase: "pending" } : null },
        });
        const restoreCandidates = new Set(["another-candidate"]);
        if (reason !== "unlisted" && !restoring) restoreCandidates.add(anchorSessionId);
        const warnings = f.deps.logger.warn.mock.calls.length;
        controller = startConfiguredTriggers({
          ...f.deps,
          isRebootRestorePending: (id) => restoreCandidates.has(id),
        });
        await vi.advanceTimersByTimeAsync(10_000);
        expect(f.spawn).toHaveBeenCalledTimes(2);
        if (pending) {
          expect([...readPendingSpawnWork(f.dataDir).values()]).toEqual(checkpoint);
          expect(f.readClaim()).toEqual(claim);
          expect(f.deps.logger.warn).toHaveBeenCalledTimes(warnings);
          if (joins) {
            f.get.mockResolvedValue({
              id: anchorSessionId,
              status: "running",
              workspaceExists: true,
            });
          } else {
            restoreCandidates.clear();
          }
          await vi.advanceTimersByTimeAsync(5_000);
        }

        expect(f.spawn).toHaveBeenCalledTimes(joins ? 3 : 2);
        if (joins) {
          expect(f.spawn.mock.calls[2]).toEqual(f.spawn.mock.calls[1]);
        } else {
          expect(f.deps.logger.warn).toHaveBeenCalledWith(
            expect.stringContaining(`Desk anchor unavailable: ${anchorSessionId}`),
          );
        }
        expect(f.readClaim()).toMatchObject({
          state: "running",
          sessionId: joins ? "test-sibling" : anchorSessionId,
        });
        expect(readPendingSpawnWork(f.dataDir).size).toBe(0);
      } finally {
        await controller.stop();
      }
    },
  );

  it("retries a cooled work item once and shares one desk despite overlapping occurrences", async () => {
    const f = workItemFixture([{ prompt: "anchor" }, { prompt: "sibling" }]);
    Object.assign(f.config.projects.test.triggers.review, { spawnDeskGroup: true });
    Object.assign(f.config.projects.test.triggers, {
      other: f.config.projects.test.triggers.review,
    });
    const cooldownUntil = new Date(Date.now() + 10_000).toISOString();
    const cooldown = new AuthorizationCooldownError("no account is ready", "claude", cooldownUntil);
    const anchor = deferred<{ id: string; status: string }>();
    f.spawn
      .mockRejectedValueOnce(cooldown)
      .mockRejectedValueOnce(cooldown)
      .mockReturnValueOnce(anchor.promise)
      .mockResolvedValueOnce({ id: "test-2", status: "running" });
    const controller = startConfiguredTriggers(f.deps);
    try {
      f.emit();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(f.spawn).toHaveBeenCalledTimes(2);
      expect(f.readClaim()).toMatchObject({ state: "pending" });
      expect([...readPendingSpawnWork(f.dataDir).values()]).toMatchObject([
        {
          nextBlockIndex: 2,
          blocks: Array.from({ length: 2 }, () => ({
            attempts: 1,
            retryAt: Date.parse(cooldownUntil),
          })),
        },
      ]);

      await vi.advanceTimersByTimeAsync(5_000);
      expect(f.spawn).toHaveBeenCalledTimes(3);
      f.emit("overlapping-occurrence");
      anchor.resolve({ id: "test-1", status: "running" });
      await vi.advanceTimersByTimeAsync(10_000);

      expect(f.spawn).toHaveBeenCalledTimes(4);
      expect(f.spawn.mock.calls[2]).toEqual(f.spawn.mock.calls[0]);
      expect(f.spawn.mock.calls[3]).toEqual([
        expect.objectContaining({ prompt: "sibling", reuseWorkspaceSessionId: "test-1" }),
        f.spawn.mock.calls[1]?.[1],
      ]);
      expect(f.readClaim()).toMatchObject({ state: "running", sessionId: "test-2" });
      expect(readPendingSpawnWork(f.dataDir).size).toBe(0);
    } finally {
      anchor.resolve({ id: "test-1", status: "running" });
      await controller.stop();
    }
  });

  it("keeps the work-item retry budget across restart and suppresses replays after exhaustion", async () => {
    const f = workItemFixture();
    f.spawn.mockRejectedValue(new Error("spawn failed"));
    let controller = startConfiguredTriggers(f.deps);
    try {
      f.emit();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(f.spawn).toHaveBeenCalledTimes(3);
      expect([...readPendingSpawnWork(f.dataDir).values()]).toMatchObject([
        { blocks: [{ attempts: 3 }] },
      ]);

      await controller.stop();
      controller = startConfiguredTriggers(f.deps);
      await vi.advanceTimersByTimeAsync(700_000);
      expect(f.spawn).toHaveBeenCalledTimes(8);
      expect(f.readClaim()).toMatchObject({ state: "failed", retryExhausted: true });
      expect(readPendingSpawnWork(f.dataDir).size).toBe(0);

      await controller.stop();
      controller = startConfiguredTriggers(f.deps);
      f.emit("later-occurrence");
      await vi.advanceTimersByTimeAsync(700_000);
      expect(f.spawn).toHaveBeenCalledTimes(8);
      expect(f.readClaim()).toMatchObject({ state: "failed", retryExhausted: true });
      expect(readPendingSpawnWork(f.dataDir).size).toBe(0);
    } finally {
      await controller.stop();
    }
  });

  it("keeps a cooled block eligible after another block uses its retry budget", async () => {
    const f = workItemFixture([{ prompt: "ordinary" }, { prompt: "cooled" }]);
    Object.assign(f.config.projects.test.triggers.review, { spawnDeskGroup: true });
    const cooldownAt = Date.now() + 24 * 60 * 60_000;
    f.spawn.mockImplementation(async (request) => {
      if (request.prompt === "ordinary") throw new Error("spawn failed");
      if (Date.now() < cooldownAt) {
        throw new AuthorizationCooldownError(
          "cooled",
          "claude",
          new Date(cooldownAt).toISOString(),
        );
      }
      return { id: "test-anchor", status: "running" };
    });
    let controller = startConfiguredTriggers(f.deps);
    try {
      f.emit();
      await vi.advanceTimersByTimeAsync(700_000);
      expect(f.spawn.mock.calls.filter(([request]) => request.prompt === "ordinary")).toHaveLength(
        8,
      );
      expect(f.spawn.mock.calls.filter(([request]) => request.prompt === "cooled")).toHaveLength(1);
      expect(f.readClaim()).toMatchObject({ state: "pending" });
      const pending = [...readPendingSpawnWork(f.dataDir).values()];
      expect(pending).toMatchObject([
        { blocks: [{ attempts: 8 }, { attempts: 1, retryAt: cooldownAt }] },
      ]);
      expect(pending[0]?.blocks[0]).not.toHaveProperty("retryAt");

      await controller.stop();
      vi.setSystemTime(cooldownAt - 5_000);
      controller = startConfiguredTriggers(f.deps);
      f.emit("overlapping-occurrence");
      await vi.advanceTimersByTimeAsync(0);
      expect([...readPendingSpawnWork(f.dataDir).values()]).toEqual(pending);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(f.spawn).toHaveBeenCalledTimes(10);
      expect(f.spawn.mock.calls[9]).toEqual(f.spawn.mock.calls[1]);
      expect(f.readClaim()).toMatchObject({ state: "running", sessionId: "test-anchor" });
      expect(readPendingSpawnWork(f.dataDir).size).toBe(0);
    } finally {
      await controller.stop();
    }
  });

  it.each(["ordinary failure", "elapsed cooldown"])(
    "recovers from an %s while a cooled desk sibling waits across restart",
    async (firstFailure) => {
      const f = workItemFixture([{ prompt: "first" }, { prompt: "second" }]);
      Object.assign(f.config.projects.test.triggers.review, { spawnDeskGroup: true });
      const startedAt = Date.now();
      const short = new Date(startedAt - 1_000).toISOString();
      const long = new Date(startedAt + 20_000).toISOString();
      f.spawn
        .mockRejectedValueOnce(new AuthorizationCooldownError("cooled", "codex", long))
        .mockRejectedValueOnce(
          firstFailure === "ordinary failure"
            ? new Error("spawn failed")
            : new AuthorizationCooldownError("cooled", "claude", short),
        )
        .mockResolvedValueOnce({ id: "test-anchor", status: "running" })
        .mockResolvedValueOnce({ id: "test-sibling", status: "running" });
      let controller = startConfiguredTriggers(f.deps);
      try {
        f.emit();
        await vi.advanceTimersByTimeAsync(5_000);
        expect(f.spawn).toHaveBeenCalledTimes(3);
        expect(f.spawn.mock.calls[2]).toEqual(f.spawn.mock.calls[1]);
        expect(f.readClaim()).toMatchObject({ state: "pending" });
        expect([...readPendingSpawnWork(f.dataDir).values()]).toMatchObject([
          {
            lastSessionId: "test-anchor",
            blocks: [{ attempts: 1, retryAt: Date.parse(long) }, { sessionId: "test-anchor" }],
          },
        ]);
        await controller.stop();
        controller = startConfiguredTriggers(f.deps);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(f.spawn).toHaveBeenCalledTimes(3);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(f.spawn).toHaveBeenCalledTimes(4);
        expect(f.spawn.mock.calls[3]).toEqual([
          expect.objectContaining({ prompt: "first", reuseWorkspaceSessionId: "test-anchor" }),
          f.spawn.mock.calls[0]?.[1],
        ]);
        expect(f.readClaim()).toMatchObject({ state: "running", sessionId: "test-sibling" });
        expect(readPendingSpawnWork(f.dataDir).size).toBe(0);
      } finally {
        await controller.stop();
      }
    },
  );

  it.each(["missing anchor", "changed route"])(
    "keeps the accepted desk when a delayed sibling encounters a %s",
    async (reason) => {
      const f = workItemFixture([{ prompt: "cooled" }, { prompt: "anchor" }]);
      Object.assign(f.config.projects.test.triggers.review, { spawnDeskGroup: true });
      const cooldownUntil = new Date(Date.now() + 10_000).toISOString();
      f.spawn
        .mockRejectedValueOnce(new AuthorizationCooldownError("cooled", "claude", cooldownUntil))
        .mockResolvedValueOnce({ id: "test-anchor", status: "running" });
      let controller = startConfiguredTriggers(f.deps);
      try {
        f.emit();
        await vi.advanceTimersByTimeAsync(0);
        expect(f.readClaim()).toMatchObject({ state: "pending" });
        await controller.stop();
        if (reason === "changed route") {
          f.config.projects.test.triggers.review.spawn.blocks[0] = { prompt: "changed" };
        } else {
          f.get.mockRejectedValue(new Error("Session not found: test-anchor"));
        }
        controller = startConfiguredTriggers({
          ...f.deps,
          isRebootRestorePending: () => true,
        });
        if (reason === "missing anchor") {
          f.emit("overlapping-occurrence");
          await vi.advanceTimersByTimeAsync(0);
          expect(f.spawn).toHaveBeenCalledTimes(2);
          expect(f.readClaim()).toMatchObject({ state: "pending" });
        }
        await vi.advanceTimersByTimeAsync(reason === "changed route" ? 0 : 10_000);
        expect(f.spawn).toHaveBeenCalledTimes(2);
        expect(f.readClaim()).toMatchObject({ state: "running", sessionId: "test-anchor" });
        expect(readPendingSpawnWork(f.dataDir).size).toBe(0);
      } finally {
        await controller.stop();
      }
    },
  );

  it("resumes the same anchor retry when a lower-index block becomes eligible during reload", async () => {
    const f = workItemFixture([{ prompt: "cooled" }, { prompt: "ordinary" }]);
    Object.assign(f.config.projects.test.triggers.review, { spawnDeskGroup: true });
    const cooldownUntil = new Date(Date.now() + 10_000).toISOString();
    const anchor = deferred<{ id: string; status: string }>();
    f.spawn
      .mockRejectedValueOnce(new AuthorizationCooldownError("cooled", "claude", cooldownUntil))
      .mockRejectedValueOnce(new Error("spawn failed"))
      .mockReturnValueOnce(anchor.promise)
      .mockReturnValueOnce(anchor.promise)
      .mockResolvedValueOnce({ id: "test-sibling", status: "running" });
    let controller = startConfiguredTriggers(f.deps);
    let draining: Promise<void> | undefined;
    try {
      f.emit();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(f.spawn.mock.calls[2]).toEqual(f.spawn.mock.calls[1]);
      const checkpoint = [...readPendingSpawnWork(f.dataDir).values()];

      draining = controller.stop();
      await vi.advanceTimersByTimeAsync(5_000);
      controller = startConfiguredTriggers(f.deps);
      await vi.advanceTimersByTimeAsync(0);
      expect(f.spawn).toHaveBeenCalledTimes(4);
      expect(f.spawn.mock.calls[3]).toEqual(f.spawn.mock.calls[2]);
      expect([...readPendingSpawnWork(f.dataDir).values()]).toEqual(checkpoint);

      anchor.resolve({ id: "test-anchor", status: "running" });
      await draining;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(f.spawn).toHaveBeenCalledTimes(5);
      expect(f.spawn.mock.calls[4]).toEqual([
        expect.objectContaining({ prompt: "cooled", reuseWorkspaceSessionId: "test-anchor" }),
        f.spawn.mock.calls[0]?.[1],
      ]);
      expect(f.readClaim()).toMatchObject({ state: "running", sessionId: "test-sibling" });
      expect(readPendingSpawnWork(f.dataDir).size).toBe(0);
    } finally {
      anchor.resolve({ id: "test-anchor", status: "running" });
      await draining;
      await controller.stop();
    }
  });

  it("does not charge a block budget when a retry is held by admission", async () => {
    const f = workItemFixture([{ prompt: "ordinary" }, { prompt: "cooled" }]);
    Object.assign(f.config.projects.test.triggers.review, { spawnDeskGroup: true });
    const cooldownUntil = new Date(Date.now() + 30_000).toISOString();
    f.spawn
      .mockRejectedValueOnce(new Error("spawn failed"))
      .mockRejectedValueOnce(new AuthorizationCooldownError("cooled", "claude", cooldownUntil))
      .mockRejectedValueOnce(new SessionAdmissionDeniedError("cap", "cap"))
      .mockResolvedValueOnce({ id: "test-anchor", status: "running" });
    const controller = startConfiguredTriggers(f.deps);
    try {
      f.emit();
      await vi.advanceTimersByTimeAsync(0);
      const [pending] = readPendingSpawnWork(f.dataDir).values();
      if (!pending) throw new Error("Missing pending retries");
      await vi.advanceTimersByTimeAsync(5_000);
      expect(f.spawn).toHaveBeenCalledTimes(3);
      expect(readPendingSpawnWork(f.dataDir).get(pending.workId)).toMatchObject({
        admissionDenials: 1,
        blocks: pending.blocks,
      });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(f.spawn).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(f.spawn).toHaveBeenCalledTimes(4);
      expect(f.spawn.mock.calls[3]).toEqual(f.spawn.mock.calls[0]);
      expect(readPendingSpawnWork(f.dataDir).get(pending.workId)).toMatchObject({
        anchorSessionId: "test-anchor",
        blocks: [{ sessionId: "test-anchor" }, pending.blocks[1]],
      });
    } finally {
      await controller.stop();
    }
  });

  it("reclaims a legacy partial work-item round after restart and creates one desk", async () => {
    const f = workItemFixture([{ prompt: "anchor" }, { prompt: "sibling" }]);
    Object.assign(f.config.projects.test.triggers.review, { spawnDeskGroup: true });
    let controller = startConfiguredTriggers({ ...f.deps, memoryHoldEngaged: () => true });
    try {
      f.emit();
      await controller.stop();
      const [work] = readPendingSpawnWork(f.dataDir).values();
      const firstBlock = work?.blocks[0];
      const secondBlock = work?.blocks[1];
      if (!work || !firstBlock || !secondBlock) throw new Error("Missing pending spawn blocks");
      const error = "legacy spawn failed";
      expect(
        writePendingSpawnWork(
          f.dataDir,
          {
            ...work,
            revision: work.revision + 1,
            nextBlockIndex: 1,
            failures: [error],
            blocks: [{ birthKey: firstBlock.birthKey, state: "failed", error }, secondBlock],
          },
          work.revision,
        ),
      ).toBe(true);
      recordWorkItemLifecycle(f.dataDir, "test", "tick", {
        ...f.data,
        autoClose: false,
        createdAt: work.createdAt,
        state: "failed",
        error,
      });

      const cooldownUntil = new Date(Date.now() + 5_000).toISOString();
      f.spawn
        .mockRejectedValueOnce(new AuthorizationCooldownError("cooled", "claude", cooldownUntil))
        .mockResolvedValueOnce({ id: "test-anchor", status: "running" });
      controller = startConfiguredTriggers(f.deps);
      await vi.advanceTimersByTimeAsync(0);
      expect(f.spawn).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ prompt: "sibling" }),
        { triggerBirthKey: secondBlock.birthKey },
      );
      expect(f.readClaim()).toMatchObject({ state: "pending", spawnWorkId: work.workId });
      expect(readPendingSpawnWork(f.dataDir).get(work.workId)?.blocks[0]).toEqual({
        birthKey: firstBlock.birthKey,
        state: "failed",
        error,
      });
      f.emit("overlapping-occurrence");
      await vi.advanceTimersByTimeAsync(5_000);
      f.emit("later-occurrence");
      await vi.advanceTimersByTimeAsync(5_000);

      expect(f.spawn).toHaveBeenCalledTimes(2);
      expect(f.spawn.mock.calls[1]).toEqual(f.spawn.mock.calls[0]);
      expect(f.readClaim()).toMatchObject({ state: "running", sessionId: "test-anchor" });
      expect(readPendingSpawnWork(f.dataDir).size).toBe(0);
    } finally {
      await controller.stop();
    }
  });

  it("settles an exhausted terminal checkpoint after restart without spawning again", async () => {
    const f = workItemFixture();
    f.spawn.mockRejectedValue(new Error("spawn failed"));
    let controller = startConfiguredTriggers(f.deps);
    try {
      f.emit();
      await vi.advanceTimersByTimeAsync(0);
      await controller.stop();
      const [work] = readPendingSpawnWork(f.dataDir).values();
      if (!work) throw new Error("Missing pending spawn");
      expect(
        writePendingSpawnWork(
          f.dataDir,
          {
            ...work,
            revision: work.revision + 1,
            nextBlockIndex: 1,
            notBeforeAt: 0,
            blocks: work.blocks.map(({ birthKey }) => ({
              birthKey,
              state: "failed",
              error: "spawn failed",
              attempts: 8,
            })),
          },
          work.revision,
        ),
      ).toBe(true);

      controller = startConfiguredTriggers(f.deps);
      await vi.advanceTimersByTimeAsync(0);
      expect(f.spawn).toHaveBeenCalledTimes(1);
      expect(f.readClaim()).toMatchObject({ state: "failed", retryExhausted: true });
      expect(readPendingSpawnWork(f.dataDir).size).toBe(0);
    } finally {
      await controller.stop();
    }
  });

  it.each(["held tail", "terminal"])(
    "repairs a legacy accepted desk checkpoint with a %s",
    async (checkpoint) => {
      const f = workItemFixture([
        { prompt: "failed" },
        { prompt: "promoted anchor" },
        ...(checkpoint === "held tail" ? [{ prompt: "tail" }] : []),
      ]);
      Object.assign(f.config.projects.test.triggers.review, { spawnDeskGroup: true });
      let memoryHeld = true;
      const deps = { ...f.deps, memoryHoldEngaged: () => memoryHeld };
      let controller = startConfiguredTriggers(deps);
      try {
        f.emit();
        await controller.stop();
        const [work] = readPendingSpawnWork(f.dataDir).values();
        const firstBlock = work?.blocks[0];
        const secondBlock = work?.blocks[1];
        if (!work || !firstBlock || !secondBlock) throw new Error("Missing pending spawn blocks");
        const error = "legacy anchor refusal";
        const anchorSessionId = "test-anchor";
        expect(
          writePendingSpawnWork(
            f.dataDir,
            {
              ...work,
              revision: work.revision + 1,
              nextBlockIndex: 2,
              anchorSessionId,
              lastSessionId: anchorSessionId,
              failures: [error],
              blocks: [
                { birthKey: firstBlock.birthKey, state: "failed", error },
                { birthKey: secondBlock.birthKey, state: "succeeded", sessionId: anchorSessionId },
                ...work.blocks.slice(2),
              ],
            },
            work.revision,
          ),
        ).toBe(true);
        recordWorkItemLifecycle(f.dataDir, "test", "tick", {
          ...f.data,
          autoClose: false,
          createdAt: work.createdAt,
          state: "failed",
          error,
        });

        controller = startConfiguredTriggers(deps);
        await vi.advanceTimersByTimeAsync(0);
        expect(f.spawn).not.toHaveBeenCalled();
        if (checkpoint === "held tail") {
          expect(f.readClaim()).toMatchObject({ state: "pending", spawnWorkId: work.workId });
          memoryHeld = false;
          f.emit("overlapping-occurrence");
          await vi.advanceTimersByTimeAsync(5_000);
          expect(f.spawn).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ prompt: "tail", reuseWorkspaceSessionId: anchorSessionId }),
            { triggerBirthKey: `${work.workId}:2` },
          );
        }
        expect(f.readClaim()).toMatchObject({
          state: "running",
          sessionId: checkpoint === "terminal" ? anchorSessionId : "test-1",
        });
        expect(readPendingSpawnWork(f.dataDir).size).toBe(0);
      } finally {
        await controller.stop();
      }
    },
  );

  it("retires a changed work-item route before its cooldown elapses", async () => {
    const f = workItemFixture();
    const cooldownUntil = new Date(Date.now() + 24 * 60 * 60_000).toISOString();
    f.spawn.mockRejectedValue(
      new AuthorizationCooldownError("no account is ready", "claude", cooldownUntil),
    );
    let controller = startConfiguredTriggers(f.deps);
    try {
      f.emit();
      await vi.advanceTimersByTimeAsync(0);
      expect([...readPendingSpawnWork(f.dataDir).values()]).toMatchObject([
        { blocks: [{ attempts: 1, retryAt: Date.parse(cooldownUntil) }] },
      ]);

      await controller.stop();
      f.config.projects.test.triggers.review.spawn.blocks[0] = { prompt: "changed" };
      controller = startConfiguredTriggers({ ...f.deps, memoryHoldEngaged: () => true });
      await vi.advanceTimersByTimeAsync(0);
      expect(f.spawn).toHaveBeenCalledTimes(1);
      expect(f.readClaim()).toMatchObject({
        state: "failed",
        error: "Spawn route changed or removed",
      });
      expect(f.readClaim()).not.toHaveProperty("retryExhausted");
      expect(readPendingSpawnWork(f.dataDir).size).toBe(0);
    } finally {
      await controller.stop();
    }
  });

  it.each(["stopped", "live"])("fences a %s router's delayed work-item lookup", async (mode) => {
    const f = workItemFixture();
    const owner = {
      ...f.data,
      state: "running" as const,
      sessionId: "test-old",
      autoClose: false,
      createdAt: new Date().toISOString(),
    };
    recordWorkItemLifecycle(f.dataDir, "test", "tick", owner);
    const lookup = deferred<{ status: string }>();
    f.get.mockReturnValueOnce(lookup.promise).mockResolvedValue({ status: "stopped" });
    const launch = deferred<{ id: string; status: string }>();
    f.spawn.mockReturnValue(launch.promise);
    let controller = startConfiguredTriggers(f.deps);
    let stopped: Promise<void> | undefined;
    try {
      f.emit();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.get).toHaveBeenCalledTimes(1);
      if (mode === "stopped") {
        stopped = controller.stop();
        controller = startConfiguredTriggers(f.deps);
        await vi.advanceTimersByTimeAsync(0);
        expect(f.spawn).toHaveBeenCalledTimes(1);
        expect(f.readClaim()).toMatchObject({ state: "pending" });
      } else {
        recordWorkItemLifecycle(f.dataDir, "test", "tick", {
          ...owner,
          state: "completed",
          completedAt: new Date().toISOString(),
        });
      }

      const authoritativeClaim = f.readClaim();
      lookup.reject(new Error("Session not found: test-old"));
      await vi.advanceTimersByTimeAsync(0);
      expect(f.readClaim()).toEqual(authoritativeClaim);
      expect(f.spawn).toHaveBeenCalledTimes(mode === "stopped" ? 1 : 0);
    } finally {
      lookup.resolve({ status: "stopped" });
      launch.resolve({ id: "test-1", status: "running" });
      await stopped;
      await controller.stop();
    }
  });

  it("keeps equal-payload occurrences and routes distinct across disk reload", async () => {
    const f = fixture();
    Object.assign(f.config.projects.test.triggers, {
      second: structuredClone(f.config.projects.test.triggers.review),
    });
    f.spawn.mockRejectedValue(new SessionAdmissionDeniedError("cap", "cap"));
    let controller = startConfiguredTriggers(f.deps);
    const emit = (occurrenceId: string) =>
      f.deps.bus.emit({
        projectId: "test",
        sourceId: "tick",
        name: "cron:tick",
        occurrenceId,
        data: { title: "same payload" },
      });
    emit("first");
    emit("second");
    emit("first");
    await vi.advanceTimersByTimeAsync(0);
    const pending = [...readPendingSpawnWork(f.dataDir).values()];
    expect(pending).toHaveLength(4);
    expect(
      new Set(pending.flatMap((work) => work.blocks.map((block) => block.birthKey))).size,
    ).toBe(4);
    expect(f.spawn).toHaveBeenCalledTimes(4);
    await controller.stop();
    const births = new Map<string, string>();
    f.spawn.mockImplementation(async (_request, options) => {
      const sessionId = `test-${births.size + 1}`;
      births.set(options.triggerBirthKey, sessionId);
      return { id: sessionId, status: "running" };
    });
    controller = startConfiguredTriggers(f.deps);
    try {
      await vi.advanceTimersByTimeAsync(15_000);
      expect(births.size).toBe(4);
      expect(new Set(births.values()).size).toBe(4);
      expect(f.spawn).toHaveBeenCalledTimes(8);
      expect(readPendingSpawnWork(f.dataDir).size).toBe(0);
    } finally {
      await controller.stop();
    }
  });

  it("suppresses distinct occurrences for a work item owned by one pending spawn claim", async () => {
    const f = fixture();
    f.config.projects.test.triggers.review.event = "github:work_item.new";
    const data = {
      externalId: "repo#1",
      url: "https://example.com/pr/1",
      number: 1,
      title: "task",
      repo: "repo",
    };
    f.spawn.mockRejectedValue(new SessionAdmissionDeniedError("cap", "cap"));
    const controller = startConfiguredTriggers(f.deps);
    const emit = (occurrenceId: string) =>
      f.deps.bus.emit({
        projectId: "test",
        sourceId: "tick",
        name: "github:work_item.new",
        occurrenceId,
        data,
      });
    try {
      emit("first");
      emit("second");
      await vi.advanceTimersByTimeAsync(0);
      const pending = [...readPendingSpawnWork(f.dataDir).values()];
      expect(pending).toHaveLength(1);
      expect(f.spawn).toHaveBeenCalledTimes(1);
      expect(readWorkItemLifecycles(f.dataDir, "test", "tick").get(data.externalId)).toMatchObject({
        state: "pending",
        spawnWorkId: pending[0]?.workId,
      });
      f.spawn.mockResolvedValue({ id: "test-owner", status: "running" });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(f.spawn).toHaveBeenCalledTimes(2);
      expect(readWorkItemLifecycles(f.dataDir, "test", "tick").get(data.externalId)).toMatchObject({
        state: "running",
        sessionId: "test-owner",
      });
      expect(readPendingSpawnWork(f.dataDir).size).toBe(0);
    } finally {
      await controller.stop();
    }
  });

  it("drains eligible SEND beside denied SPAWN and fences the replaced scheduler", async () => {
    const f = fixture();
    Object.assign(f.config.projects.test.sources, { monitor: { type: "service" } });
    Object.assign(f.config.projects.test.triggers, {
      notify: { source: "monitor", event: "service:problem", send: { interrupt: false } },
    });
    f.get.mockResolvedValue({
      id: "test-existing",
      status: "running",
      state: "waiting",
      lastActivityAt: "2000-01-01T00:00:00.000Z",
      workspaceExists: true,
    });
    f.spawn.mockRejectedValue(new SessionAdmissionDeniedError("cap", "cap"));
    const deliver = vi.fn().mockResolvedValue(undefined);
    const autoPing = new AutoPingService(f.dataDir);
    const deps = {
      ...f.deps,
      autoPing,
      sessionService: { spawn: f.spawn, get: f.get, getTriggerBirth: f.birth, deliver } as never,
    };
    const timers = vi.spyOn(globalThis, "setInterval");
    let controller = startConfiguredTriggers(deps);
    f.emit();
    f.deps.bus.emit({
      projectId: "test",
      sourceId: "monitor",
      name: "service:problem",
      occurrenceId: "send",
      data: { sessionId: "test-existing", serviceId: "monitor", ruleId: "health" },
    });
    await vi.advanceTimersByTimeAsync(35_000);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(readPendingSendBatches(f.dataDir).size).toBe(0);
    expect(readPendingSpawnWork(f.dataDir).size).toBe(1);
    const oldTick = timers.mock.calls.find(([, delay]) => delay === 5_000)?.[0];
    if (typeof oldTick !== "function") throw new Error("Missing shared scheduler");
    await controller.stop();
    controller = startConfiguredTriggers(deps);
    try {
      await vi.advanceTimersByTimeAsync(0);
      const pending = [...readPendingSpawnWork(f.dataDir).values()];
      const attempts = f.spawn.mock.calls.length;
      oldTick();
      await vi.advanceTimersByTimeAsync(0);
      expect([...readPendingSpawnWork(f.dataDir).values()]).toEqual(pending);
      expect(f.spawn).toHaveBeenCalledTimes(attempts);
      f.spawn.mockResolvedValue({ id: "test-new", status: "running" });
      await vi.advanceTimersByTimeAsync(80_000);
      expect(f.spawn).toHaveBeenCalledTimes(attempts + 1);
      expect(deliver).toHaveBeenCalledTimes(1);
      expect(readPendingSpawnWork(f.dataDir).size).toBe(0);
    } finally {
      await controller.stop();
      autoPing.dispose();
      timers.mockRestore();
    }
  });
  it("preserves original event data while a spawn waits for admission", async () => {
    const f = fixture([{ prompt: "{{title}}" }]);
    f.spawn.mockRejectedValue(new SessionAdmissionDeniedError("cap", "cap"));
    const controller = startConfiguredTriggers(f.deps);
    const data = { title: "original" };
    try {
      f.deps.bus.emit({
        projectId: "test",
        sourceId: "tick",
        name: "cron:tick",
        occurrenceId: "immutable",
        data,
      });
      data.title = "mutated";
      await vi.advanceTimersByTimeAsync(0);
      expect(f.spawn.mock.calls[0]?.[0]).toMatchObject({ prompt: "original" });
      f.spawn.mockResolvedValue({ id: "test-1", status: "running" });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(f.spawn.mock.calls[1]?.[0]).toMatchObject({ prompt: "original" });
    } finally {
      await controller.stop();
    }
  });
  it("repairs an owned work-item claim after final birth checkpoint survives a crash", async () => {
    const f = fixture();
    f.config.projects.test.triggers.review.event = "github:work_item.new";
    const workId = "completed-work";
    const data = {
      externalId: "repo#1",
      url: "https://example.com/pr/1",
      number: 1,
      title: "task",
      repo: "repo",
    };
    const createdAt = new Date().toISOString();
    recordWorkItemLifecycle(f.dataDir, "test", "tick", {
      ...data,
      autoClose: false,
      createdAt,
      state: "pending",
      spawnWorkId: workId,
    });
    writePendingSpawnWork(f.dataDir, {
      workId,
      revision: 1,
      projectId: "test",
      triggerId: "review",
      sourceId: "tick",
      eventName: "github:work_item.new",
      occurrenceId: "event",
      routeFingerprint: JSON.stringify({
        projectId: "test",
        sourceId: "tick",
        sourceType: "cron",
        triggerId: "review",
        trigger: f.config.projects.test.triggers.review,
      }),
      eventData: data,
      createdAt,
      nextBlockIndex: 1,
      lastSessionId: "test-1",
      failures: [],
      admissionDenials: 0,
      notBeforeAt: 0,
      blocks: [{ birthKey: `${workId}:0`, state: "succeeded", sessionId: "test-1" }],
    });
    const controller = startConfiguredTriggers(f.deps);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(f.spawn).not.toHaveBeenCalled();
      expect(readWorkItemLifecycles(f.dataDir, "test", "tick").get(data.externalId)).toMatchObject({
        state: "running",
        sessionId: "test-1",
      });
      expect(readPendingSpawnWork(f.dataDir).size).toBe(0);
    } finally {
      await controller.stop();
    }
  });
  it("keeps a cap-denied first desk block ahead of its siblings", async () => {
    const f = fixture([{ prompt: "anchor" }, { prompt: "sibling" }]);
    Object.assign(f.config.projects.test.triggers.review, { spawnDeskGroup: true });
    f.spawn.mockRejectedValue(new SessionAdmissionDeniedError("cap", "cap"));
    const controller = startConfiguredTriggers(f.deps);
    try {
      f.emit();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(f.spawn.mock.calls.every(([request]) => request.prompt === "anchor")).toBe(true);
      expect([...readPendingSpawnWork(f.dataDir).values()][0]?.nextBlockIndex).toBe(0);
    } finally {
      await controller.stop();
    }
  });

  it("stops an old controller before its in-flight birth can start the next block", async () => {
    const f = fixture([{ prompt: "first" }, { prompt: "second" }]);
    let finish!: (session: { id: string; status: string }) => void;
    f.spawn.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const controller = startConfiguredTriggers(f.deps);
    f.emit();
    await vi.advanceTimersByTimeAsync(0);
    const stopping = controller.stop();
    finish({ id: "test-1", status: "running" });
    await stopping;
    expect(f.spawn).toHaveBeenCalledTimes(1);
    expect([...readPendingSpawnWork(f.dataDir).values()][0]?.nextBlockIndex).toBe(0);
    // The service owns adoption across the uncheckpointed birth window.
    const accepted = new Map([
      [f.spawn.mock.calls[0]?.[1].triggerBirthKey, { id: "test-1", status: "running" }],
    ]);
    let births = 1;
    f.spawn.mockImplementation(async (_request, options) => {
      const existing = accepted.get(options.triggerBirthKey);
      if (existing) return existing;
      births += 1;
      return { id: "test-2", status: "running" };
    });
    const replacement = startConfiguredTriggers(f.deps);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(births).toBe(2);
      expect(readPendingSpawnWork(f.dataDir).size).toBe(0);
    } finally {
      await replacement.stop();
    }
  });
  it.each(["cap", "memory_guard"] as const)(
    "retries %s without another event, beyond delivery failure budget",
    async (reason) => {
      const f = fixture();
      f.spawn.mockRejectedValue(new SessionAdmissionDeniedError("held", reason));
      const controller = startConfiguredTriggers(f.deps);
      try {
        f.emit();
        f.emit();
        await vi.advanceTimersByTimeAsync(3_000_000);
        expect(readPendingSpawnWork(f.dataDir).size).toBe(1);
        expect(f.spawn.mock.calls.length).toBeGreaterThan(8);
        f.spawn.mockResolvedValue({ id: "test-1", status: "running" });
        await vi.advanceTimersByTimeAsync(650_000);
        expect(readPendingSpawnWork(f.dataDir).size).toBe(0);
        expect(f.spawn.mock.results.filter((result) => result.type === "return")).not.toHaveLength(
          0,
        );
        const attempts = f.spawn.mock.calls.length;
        await vi.advanceTimersByTimeAsync(650_000);
        expect(f.spawn).toHaveBeenCalledTimes(attempts);
      } finally {
        await controller.stop();
      }
    },
  );

  it("reloads disk pending tail and preserves successful desk anchor", async () => {
    const f = fixture([{ prompt: "anchor" }, { prompt: "sibling" }]);
    Object.assign(f.config.projects.test.triggers.review, { spawnDeskGroup: true });
    f.spawn
      .mockResolvedValueOnce({ id: "test-1", status: "running" })
      .mockRejectedValue(new SessionAdmissionDeniedError("cap", "cap"));
    let controller = startConfiguredTriggers(f.deps);
    f.emit();
    await vi.advanceTimersByTimeAsync(0);
    const pending = [...readPendingSpawnWork(f.dataDir).values()][0];
    if (!pending) throw new Error("Missing pending spawn");
    expect(pending.nextBlockIndex).toBe(1);
    expect(pending.anchorSessionId).toBe("test-1");
    expect(
      JSON.parse(readFileSync(join(f.dataDir, "pending-spawn-work.json"), "utf8")),
    ).toHaveLength(1);
    await controller.stop();
    f.spawn.mockResolvedValue({ id: "test-2", status: "running" });
    controller = startConfiguredTriggers(f.deps);
    try {
      await vi.advanceTimersByTimeAsync(15_000);
      expect(f.spawn).toHaveBeenCalledTimes(3);
      expect(f.spawn.mock.calls[2]?.[0]).toMatchObject({
        prompt: "sibling",
        reuseWorkspaceSessionId: "test-1",
      });
      expect(f.spawn.mock.calls[2]?.[1]).toEqual({ triggerBirthKey: pending.blocks[1]?.birthKey });
      expect(readPendingSpawnWork(f.dataDir).size).toBe(0);
    } finally {
      await controller.stop();
    }
  });

  it("adopts a retained birth after failure instead of queueing another birth", async () => {
    const f = fixture();
    f.spawn.mockRejectedValue(new Error("post-birth checkpoint failed"));
    f.birth.mockReturnValue({ id: "test-1", status: "stopped" });
    f.get.mockResolvedValue({ id: "test-1", status: "stopped" });
    const controller = startConfiguredTriggers(f.deps);
    try {
      f.emit();
      await vi.advanceTimersByTimeAsync(100_000);
      expect(f.spawn).toHaveBeenCalledTimes(1);
      expect(readPendingSpawnWork(f.dataDir).size).toBe(0);
    } finally {
      await controller.stop();
    }
  });

  it("does not retry permanent errors or malformed disk work", async () => {
    const f = fixture();
    writeFileSync(
      join(f.dataDir, "pending-spawn-work.json"),
      JSON.stringify([{ workId: "untrusted" }]),
    );
    f.spawn.mockRejectedValue(new Error("invalid model"));
    const controller = startConfiguredTriggers(f.deps);
    try {
      f.emit();
      await vi.advanceTimersByTimeAsync(1_000_000);
      expect(f.spawn).toHaveBeenCalledTimes(1);
      expect(readPendingSpawnWork(f.dataDir).size).toBe(0);
    } finally {
      await controller.stop();
    }
  });

  it.each(["trigger", "source", "removed"])(
    "drops %s route changes and fences conditional disk checkpoints",
    async (change) => {
      const f = fixture();
      f.spawn.mockRejectedValue(new SessionAdmissionDeniedError("cap", "cap"));
      let controller = startConfiguredTriggers(f.deps);
      f.emit();
      await vi.advanceTimersByTimeAsync(0);
      await controller.stop();
      const work = [...readPendingSpawnWork(f.dataDir).values()][0];
      if (!work) throw new Error("Missing pending spawn");
      expect(
        writePendingSpawnWork(
          f.dataDir,
          { ...work, revision: work.revision + 1 },
          work.revision + 7,
        ),
      ).toBe(false);
      if (change === "trigger")
        f.config.projects.test.triggers.review.spawn.blocks = [{ prompt: "changed" }];
      else if (change === "source") f.config.projects.test.sources.tick.type = "webhook";
      else
        delete (f.config.projects.test.triggers as Partial<typeof f.config.projects.test.triggers>)
          .review;
      controller = startConfiguredTriggers(f.deps);
      try {
        await vi.advanceTimersByTimeAsync(15_000);
        expect(f.spawn).toHaveBeenCalledTimes(1);
        expect(readPendingSpawnWork(f.dataDir).size).toBe(0);
      } finally {
        await controller.stop();
      }
    },
  );
});
