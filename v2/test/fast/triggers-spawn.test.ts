import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventBus } from "../../src/event-bus.js";
import { AutoPingService } from "../../src/auto-ping.js";
import { randomUUID } from "node:crypto";
import {
  readPendingSpawnWork,
  writePendingSpawnWork,
  recordWorkItemLifecycle,
  readWorkItemLifecycles,
  readPendingSendBatches,
  writeSession,
} from "../../src/metadata.js";
import { emitWorkItemBacklog } from "../../src/event-sources/work-item-backlog.js";
import { eventLogPath, resetEventLogCollapse } from "../../src/event-log.js";
import { SessionAdmissionDeniedError } from "../../src/session-service.js";
import { startConfiguredTriggers } from "../../src/triggers.js";
import { loadConfig } from "../../src/config.js";
import { projectTaskStatus } from "../../src/task-status.js";
import { nextWorkItemRetryAt } from "../../src/work-item-ownership.js";
import type { SessionRecord, WorkItemLifecycleRecord } from "../../src/types.js";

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

const workItem = {
  externalId: "acme/api#7",
  url: "https://github.com/acme/api/pull/7",
  number: 7,
  title: "PR",
  repo: "acme/api",
};
const ownWorkId = JSON.stringify(["test", "tick", "review", "earlier"]);

type View = { id: string; status: string; state?: string; workspaceExists?: boolean } & Record<
  string,
  unknown
>;

// Work-item trigger over `blocks`, a per-session view table behind get(), a
// backlog poll that always lists the item, and disk readers.
function workItemFixture(blocks = [{ prompt: "anchor {{url}}" }, { prompt: "sibling" }]) {
  // Warn-level collapse state is process-global; a prior test's event would hide this one's.
  resetEventLogCollapse();
  const f = fixture(blocks);
  Object.assign(f.config.projects.test.triggers.review, {
    event: "github:work_item.new",
    ...(blocks.length > 1 ? { spawnDeskGroup: true } : {}),
  });
  const views = new Map<string, View>();
  f.get.mockImplementation(async (id: string) => {
    const view = views.get(id);
    if (!view) throw new Error(`Session not found: ${id}`);
    return view;
  });
  let spawned = 0;
  f.spawn.mockImplementation(async () => {
    spawned += 1;
    const id = `test-new-${spawned}`;
    views.set(id, { id, status: "running", state: "working", workspaceExists: true });
    return views.get(id);
  });
  const seen = new Set([workItem.externalId]);
  const poll = () =>
    emitWorkItemBacklog(
      {
        dataDir: f.dataDir,
        projectId: "test",
        sourceId: "tick",
        config: { type: "github", intervalMs: 1, emitExisting: true, runOnStart: false },
        emit: (name: string, data: unknown) =>
          f.deps.bus.emit({
            projectId: "test",
            sourceId: "tick",
            name,
            occurrenceId: randomUUID(),
            data,
          }),
        signal: new AbortController().signal,
        logger: {},
        resolveWebBaseUrl: () => Promise.resolve("http://127.0.0.1:1"),
      } as never,
      "github:work_item.new",
      seen,
      [{ repo: workItem.repo, externalId: workItem.externalId, data: workItem }],
    );
  const emitItem = (occurrenceId = randomUUID()) =>
    f.deps.bus.emit({
      projectId: "test",
      sourceId: "tick",
      name: "github:work_item.new",
      occurrenceId,
      data: workItem,
    });
  const record = () => readWorkItemLifecycles(f.dataDir, "test", "tick").get(workItem.externalId);
  const setRecord = (
    fields: Partial<WorkItemLifecycleRecord> & Pick<WorkItemLifecycleRecord, "state">,
  ) =>
    recordWorkItemLifecycle(f.dataDir, "test", "tick", {
      ...workItem,
      autoClose: false,
      createdAt: new Date().toISOString(),
      ...fields,
    } as WorkItemLifecycleRecord);
  // A PR-bound session record on disk, owned by this trigger when `block` is set.
  const session = (
    id: string,
    block: number | "api" | undefined,
    extra: Partial<SessionRecord> = {},
  ) => {
    const now = new Date().toISOString();
    const birthKey =
      block === "api"
        ? "api:pr7-desk-block0"
        : block === undefined
          ? undefined
          : `${ownWorkId}:${block}`;
    writeSession(f.dataDir, {
      id,
      project: "test",
      agent: "codex",
      prompt: "review",
      branch: "main",
      worktree: false,
      worktreePath: f.dataDir,
      tmuxSession: id,
      launchCommand: "codex",
      status: "running",
      createdAt: now,
      updatedAt: now,
      slots: { links: [{ label: "pr", url: workItem.url }] },
      ...(birthKey !== undefined
        ? { triggerBirthKey: birthKey, triggerBirthRequest: { project: "test" } }
        : {}),
      ...extra,
    });
  };
  const events = (name: string) => {
    let raw: string;
    try {
      raw = readFileSync(eventLogPath(f.dataDir), "utf8");
    } catch {
      return [];
    }
    return raw
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { event: string; details?: Record<string, unknown> })
      .filter((entry) => entry.event === name);
  };
  return { ...f, views, poll, emitItem, record, setRecord, session, events };
}

describe("work-item desk intake", () => {
  it("suppresses a work item while a live API desk is bound to the PR", async () => {
    const f = workItemFixture();
    f.session("test-api", "api");
    f.views.set("test-api", {
      id: "test-api",
      status: "running",
      state: "working",
      workspaceExists: true,
    });
    const controller = startConfiguredTriggers(f.deps);
    try {
      f.emitItem();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.spawn).not.toHaveBeenCalled();
      expect(f.events("trigger.spawn.suppressed").at(-1)?.details).toMatchObject({
        reason: "desk_active",
      });
      expect(f.record()).toBeUndefined();
      expect(readPendingSpawnWork(f.dataDir).size).toBe(0);
      // A due trigger retry stops for good once a foreign desk owns the PR.
      f.setRecord({
        state: "failed",
        error: "boom",
        attempts: 1,
        retryAt: new Date(0).toISOString(),
      });
      f.poll();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.spawn).not.toHaveBeenCalled();
      expect(f.record()).toMatchObject({ state: "failed", attempts: 2 });
      expect(f.record()?.retryAt).toBeUndefined();
    } finally {
      await controller.stop();
    }
  });

  it("retries only the missing desk member after an anchor failure", async () => {
    const f = workItemFixture();
    f.spawn.mockImplementationOnce(async (_request, options) => {
      f.session("test-a", Number(options.triggerBirthKey.split(":").at(-1)));
      f.views.set("test-a", { id: "test-a", status: "spawning", workspaceExists: true });
      return { id: "test-a", status: "running" };
    });
    const controller = startConfiguredTriggers(f.deps);
    try {
      f.emitItem();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.spawn).toHaveBeenCalledTimes(1);
      expect(f.record()).toMatchObject({ state: "running", sessionId: "test-a" });
      expect(f.record()?.retryAt).toBe(nextWorkItemRetryAt(0, Date.now()));
      // The anchor finished launching; the retry seeds it and spawns block 1 only.
      f.views.set("test-a", {
        id: "test-a",
        status: "running",
        state: "working",
        workspaceExists: true,
      });
      f.poll();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.spawn).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(120_000);
      f.poll();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.spawn).toHaveBeenCalledTimes(2);
      expect(f.spawn.mock.calls[1]?.[0]).toMatchObject({
        prompt: "sibling",
        reuseWorkspaceSessionId: "test-a",
      });
      expect(f.record()).toMatchObject({ state: "running", attempts: 1 });
      expect(f.record()?.retryAt).toBeUndefined();
      expect(readPendingSpawnWork(f.dataDir).size).toBe(0);
    } finally {
      await controller.stop();
    }
  });

  it("repeated emits during a pending retry claim spawn nothing extra", async () => {
    const f = workItemFixture();
    f.spawn.mockImplementationOnce(async (_request, options) => {
      f.session("test-a", Number(options.triggerBirthKey.split(":").at(-1)));
      f.views.set("test-a", { id: "test-a", status: "spawning", workspaceExists: true });
      return { id: "test-a", status: "running" };
    });
    const controller = startConfiguredTriggers(f.deps);
    try {
      f.emitItem();
      await vi.advanceTimersByTimeAsync(0);
      f.views.set("test-a", {
        id: "test-a",
        status: "running",
        state: "working",
        workspaceExists: true,
      });
      let finish!: (view: View) => void;
      f.spawn.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      await vi.advanceTimersByTimeAsync(120_000);
      f.poll();
      f.poll();
      f.emitItem();
      await vi.advanceTimersByTimeAsync(0);
      for (let index = 0; index < 3; index += 1) {
        await vi.advanceTimersByTimeAsync(600_000);
        f.poll();
        f.emitItem();
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(f.spawn).toHaveBeenCalledTimes(2);
      f.views.set("test-b", {
        id: "test-b",
        status: "running",
        state: "working",
        workspaceExists: true,
      });
      finish({ id: "test-b", status: "running" });
      await vi.advanceTimersByTimeAsync(0);
      for (let index = 0; index < 3; index += 1) {
        await vi.advanceTimersByTimeAsync(600_000);
        f.poll();
      }
      expect(f.spawn).toHaveBeenCalledTimes(2);
      expect(f.record()).toMatchObject({ state: "running", sessionId: "test-b", attempts: 1 });
      expect(f.record()?.retryAt).toBeUndefined();
    } finally {
      await controller.stop();
    }
  });

  it("resumes a stopped desk spawn without spending retry budget", async () => {
    const f = workItemFixture();
    f.views.set("test-a", {
      id: "test-a",
      status: "running",
      state: "working",
      workspaceExists: true,
    });
    f.spawn.mockResolvedValueOnce({ id: "test-a", status: "running" });
    let finish!: (view: View) => void;
    f.spawn.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const controller = startConfiguredTriggers(f.deps);
    f.emitItem();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.spawn).toHaveBeenCalledTimes(2);
    const stopping = controller.stop();
    finish({ id: "test-b", status: "running" });
    await stopping;
    const pending = [...readPendingSpawnWork(f.dataDir).values()][0];
    expect(pending?.nextBlockIndex).toBe(1);
    expect(f.record()).toMatchObject({ state: "running", sessionId: "test-a" });
    expect(f.record()?.attempts).toBeUndefined();
    f.spawn.mockResolvedValue({ id: "test-b", status: "running" });
    const replacement = startConfiguredTriggers(f.deps);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(f.spawn).toHaveBeenCalledTimes(3);
      expect(f.spawn.mock.calls[2]?.[0]).toMatchObject({ prompt: "sibling" });
      expect(f.spawn.mock.calls[2]?.[1]).toEqual(f.spawn.mock.calls[1]?.[1]);
      expect(f.record()).toMatchObject({ state: "running", sessionId: "test-b" });
      expect(f.record()?.attempts).toBeUndefined();
      expect(f.record()?.retryAt).toBeUndefined();
      expect(readPendingSpawnWork(f.dataDir).size).toBe(0);
    } finally {
      await replacement.stop();
    }
  });

  it("dispose-window failure resumes at start without spending retry budget", async () => {
    const f = workItemFixture();
    let closed = false;
    f.views.set("test-a", {
      id: "test-a",
      status: "running",
      state: "working",
      workspaceExists: true,
    });
    f.spawn.mockResolvedValueOnce({ id: "test-a", status: "running" });
    f.spawn.mockImplementationOnce(async () => {
      closed = true;
      throw new Error("Spawn admission cancelled: disposed");
    });
    const controller = startConfiguredTriggers({ ...f.deps, admissionClosed: () => closed });
    f.emitItem();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.spawn).toHaveBeenCalledTimes(2);
    const before = f.record();
    expect(before).toMatchObject({ state: "running", sessionId: "test-a" });
    expect(before?.retryAt).toBeUndefined();
    const pending = [...readPendingSpawnWork(f.dataDir).values()][0];
    expect(pending?.nextBlockIndex).toBe(1);
    expect(pending?.blocks[1]?.state).toBe("pending");
    expect(f.events("trigger.spawn.failed")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.spawn).toHaveBeenCalledTimes(2);
    await controller.stop();
    closed = false;
    f.spawn.mockResolvedValue({ id: "test-b", status: "running" });
    const replacement = startConfiguredTriggers({ ...f.deps, admissionClosed: () => closed });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(f.spawn).toHaveBeenCalledTimes(3);
      expect(f.spawn.mock.calls[2]?.[0]).toMatchObject({
        prompt: "sibling",
        reuseWorkspaceSessionId: "test-a",
      });
      expect(f.spawn.mock.calls[2]?.[1]).toEqual(f.spawn.mock.calls[1]?.[1]);
      expect(f.record()).toMatchObject({ state: "running", sessionId: "test-b" });
      expect(f.record()?.attempts).toBeUndefined();
      expect(f.record()?.retryAt).toBeUndefined();
    } finally {
      await replacement.stop();
    }
  });

  it("retry budget survives controller restart", async () => {
    const f = workItemFixture([{ prompt: "review {{url}}" }]);
    f.setRecord({
      state: "failed",
      error: "boom",
      attempts: 1,
      retryAt: new Date(Date.now() - 1).toISOString(),
    });
    const controller = startConfiguredTriggers(f.deps);
    try {
      f.poll();
      expect(f.record()).toMatchObject({ attempts: 2 });
      await vi.advanceTimersByTimeAsync(0);
      expect(f.spawn).toHaveBeenCalledTimes(1);
      expect(f.record()).toMatchObject({ state: "running", sessionId: "test-new-1", attempts: 2 });
      expect(f.record()?.retryAt).toBeUndefined();
    } finally {
      await controller.stop();
    }
  });

  it("stops after three retries and logs exhaustion once", async () => {
    const f = workItemFixture([{ prompt: "review {{url}}" }]);
    f.spawn.mockRejectedValue(new Error("boom"));
    const controller = startConfiguredTriggers(f.deps);
    try {
      f.emitItem();
      await vi.advanceTimersByTimeAsync(0);
      for (let index = 0; index < 10; index += 1) {
        await vi.advanceTimersByTimeAsync(3_600_000);
        f.poll();
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(f.spawn).toHaveBeenCalledTimes(4);
      expect(f.record()).toMatchObject({ state: "failed", attempts: 3 });
      expect(f.record()?.retryAt).toBeUndefined();
      f.emitItem();
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(f.spawn).toHaveBeenCalledTimes(4);
      expect(f.events("trigger.spawn.retry_exhausted")).toHaveLength(1);
      expect(f.events("trigger.spawn.suppressed").at(-1)?.details).toMatchObject({
        reason: "retry_exhausted",
      });
    } finally {
      await controller.stop();
    }
  });

  it.each(["spawning", "stale-parked"] as const)(
    "does not seed a %s desk root",
    async (rootState) => {
      const f = workItemFixture();
      const deliver = vi.fn();
      Object.assign(f.deps.sessionService as object, { deliver, wake: vi.fn() });
      f.session("test-a", 0);
      f.views.set(
        "test-a",
        rootState === "spawning"
          ? { id: "test-a", status: "spawning", workspaceExists: true }
          : {
              id: "test-a",
              status: "stopped",
              stopReason: "stale_timeout",
              state: "stopped",
              workspaceExists: true,
            },
      );
      f.setRecord({
        state: "running",
        sessionId: "test-a",
        retryAt: new Date(Date.now() - 1).toISOString(),
      });
      const controller = startConfiguredTriggers(f.deps);
      try {
        f.poll();
        const retryAt = f.record()?.retryAt;
        await vi.advanceTimersByTimeAsync(0);
        expect(f.spawn).not.toHaveBeenCalled();
        expect(f.events("trigger.spawn.suppressed").at(-1)?.details).toMatchObject({
          reason: "desk_anchor_not_ready",
        });
        expect(f.record()).toMatchObject({ state: "running", sessionId: "test-a", retryAt });
        expect(deliver).not.toHaveBeenCalled();
        f.views.set("test-a", {
          id: "test-a",
          status: "running",
          state: "working",
          workspaceExists: true,
        });
        await vi.advanceTimersByTimeAsync(3_600_000);
        f.poll();
        await vi.advanceTimersByTimeAsync(0);
        expect(f.spawn).toHaveBeenCalledTimes(1);
        expect(f.spawn.mock.calls[0]?.[0]).toMatchObject({
          prompt: "sibling",
          reuseWorkspaceSessionId: "test-a",
        });
      } finally {
        await controller.stop();
      }
    },
  );

  it.each([
    { reason: "desk_anchor_not_ready", prior: "running" },
    { reason: "owner_load_failed", prior: "running" },
    { reason: "desk_anchor_not_ready", prior: "failed" },
    { reason: "owner_load_failed", prior: "failed" },
  ] as const)(
    "gives up once when the last retry of a $prior record is suppressed as $reason",
    async ({ reason, prior }) => {
      const f = workItemFixture();
      f.session("test-a", 0);
      f.views.set("test-a", { id: "test-a", status: "spawning", workspaceExists: true });
      if (reason === "owner_load_failed") f.get.mockRejectedValue(new Error("ps aborted"));
      const retryAt = new Date(Date.now() - 1).toISOString();
      f.setRecord(
        prior === "running"
          ? { state: "running", sessionId: "test-a", attempts: 2, retryAt }
          : { state: "failed", error: "boom", attempts: 2, retryAt },
      );
      const controller = startConfiguredTriggers(f.deps);
      try {
        f.poll();
        await vi.advanceTimersByTimeAsync(0);
        expect(f.events("trigger.spawn.suppressed").at(-1)?.details).toMatchObject({ reason });
        expect(f.record()).toMatchObject(
          prior === "running"
            ? { state: "running", sessionId: "test-a", attempts: 3 }
            : { state: "failed", attempts: 3 },
        );
        expect(f.record()?.retryAt).toBeUndefined();
        for (let index = 0; index < 3; index += 1) {
          await vi.advanceTimersByTimeAsync(3_600_000);
          f.poll();
          f.emitItem();
          await vi.advanceTimersByTimeAsync(0);
        }
        expect(f.spawn).not.toHaveBeenCalled();
        expect(f.events("trigger.spawn.retry_exhausted")).toHaveLength(1);
      } finally {
        await controller.stop();
      }
    },
  );

  it("never overwrites an API claim written while the trigger claim awaits", async () => {
    const f = workItemFixture();
    f.session("test-old", 0);
    f.get.mockImplementation(async (id: string) => {
      recordWorkItemLifecycle(f.dataDir, "test", "tick", {
        ...workItem,
        autoClose: false,
        createdAt: new Date().toISOString(),
        state: "running",
        sessionId: "test-api",
      });
      return { id, status: "killed", state: "killed" };
    });
    f.setRecord({ state: "failed", error: "boom" });
    const controller = startConfiguredTriggers(f.deps);
    try {
      f.emitItem();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.get).toHaveBeenCalledWith("test-old");
      expect(f.spawn).not.toHaveBeenCalled();
      expect(f.record()).toMatchObject({ state: "running", sessionId: "test-api" });
      expect(f.events("trigger.spawn.suppressed").at(-1)?.details).toMatchObject({
        reason: "desk_active",
      });
    } finally {
      await controller.stop();
    }
  });

  it("retries block0 of a desk whose promoted block1 anchor is live", async () => {
    const f = workItemFixture();
    f.session("test-a", 0);
    f.session("test-b", 1);
    f.views.set("test-a", { id: "test-a", status: "killed", state: "killed" });
    f.views.set("test-b", {
      id: "test-b",
      status: "running",
      state: "working",
      workspaceExists: true,
    });
    f.setRecord({
      state: "running",
      sessionId: "test-b",
      retryAt: new Date(Date.now() - 1).toISOString(),
    });
    const controller = startConfiguredTriggers(f.deps);
    try {
      f.poll();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.spawn).toHaveBeenCalledTimes(1);
      expect(f.spawn.mock.calls[0]?.[0]).toMatchObject({
        prompt: `anchor ${workItem.url}`,
        reuseWorkspaceSessionId: "test-b",
      });
      expect(f.spawn.mock.calls[0]?.[1].triggerBirthKey).not.toBe(`${ownWorkId}:0`);
      expect(f.record()).toMatchObject({ state: "running", attempts: 1 });
      expect(f.record()?.retryAt).toBeUndefined();
      expect(readPendingSpawnWork(f.dataDir).size).toBe(0);
    } finally {
      await controller.stop();
    }
  });

  it("retries the missing member when the lifecycle owner is a completed sibling", async () => {
    const f = workItemFixture([
      { prompt: "anchor {{url}}" },
      { prompt: "sibling" },
      { prompt: "third" },
    ]);
    f.session("test-a", 0);
    f.session("test-b", 1, { workspaceId: "test-a" });
    f.views.set("test-a", {
      id: "test-a",
      status: "running",
      state: "working",
      workspaceExists: true,
    });
    f.views.set("test-b", { id: "test-b", status: "completed", state: "completed" });
    f.setRecord({
      state: "running",
      sessionId: "test-b",
      retryAt: new Date(Date.now() - 1).toISOString(),
    });
    const controller = startConfiguredTriggers(f.deps);
    try {
      f.poll();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.spawn).toHaveBeenCalledTimes(1);
      expect(f.spawn.mock.calls[0]?.[0]).toMatchObject({
        prompt: "third",
        reuseWorkspaceSessionId: "test-a",
      });
      expect(f.record()).toMatchObject({ state: "running", attempts: 1 });
      expect(f.record()?.retryAt).toBeUndefined();
    } finally {
      await controller.stop();
    }
  });

  it("dead root: a same-occurrence completed block0 is kept and only block1 spawns as anchor", async () => {
    const f = workItemFixture();
    f.session("test-a", 0);
    f.views.set("test-a", { id: "test-a", status: "completed", state: "completed" });
    f.setRecord({
      state: "running",
      sessionId: "test-a",
      retryAt: new Date(Date.now() - 1).toISOString(),
    });
    const controller = startConfiguredTriggers(f.deps);
    try {
      f.poll();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.spawn).toHaveBeenCalledTimes(1);
      expect(f.spawn.mock.calls[0]?.[0]).toMatchObject({ prompt: "sibling" });
      expect(f.spawn.mock.calls[0]?.[0]).not.toHaveProperty("reuseWorkspaceSessionId");
      expect(f.record()).toMatchObject({ state: "running", sessionId: "test-new-1", attempts: 1 });
      expect(f.record()?.retryAt).toBeUndefined();
    } finally {
      await controller.stop();
    }
  });

  it("dead root: an old-occurrence completed block0 is ignored and the full desk respawns", async () => {
    const f = workItemFixture();
    f.session("test-a", 1);
    f.session("test-old-a", 0, {
      triggerBirthKey: `${JSON.stringify(["test", "tick", "review", "older"])}:0`,
    });
    f.views.set("test-a", { id: "test-a", status: "killed", state: "killed" });
    f.views.set("test-old-a", { id: "test-old-a", status: "completed", state: "completed" });
    f.setRecord({
      state: "running",
      sessionId: "test-a",
      retryAt: new Date(Date.now() - 1).toISOString(),
    });
    const controller = startConfiguredTriggers(f.deps);
    try {
      f.poll();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.spawn).toHaveBeenCalledTimes(2);
      expect(f.spawn.mock.calls[0]?.[0]).toMatchObject({ prompt: `anchor ${workItem.url}` });
      expect(f.spawn.mock.calls[0]?.[0]).not.toHaveProperty("reuseWorkspaceSessionId");
      expect(f.spawn.mock.calls[1]?.[0]).toMatchObject({
        prompt: "sibling",
        reuseWorkspaceSessionId: "test-new-1",
      });
      expect(f.record()).toMatchObject({ state: "running", attempts: 1 });
      expect(f.record()?.retryAt).toBeUndefined();
    } finally {
      await controller.stop();
    }
  });

  it.each([
    { occurrence: "owner", spawns: 0 },
    { occurrence: "older", spawns: 1 },
  ] as const)(
    "non-desk retry counts a completed member only from the owner's occurrence ($occurrence)",
    async ({ occurrence, spawns }) => {
      const f = workItemFixture();
      Object.assign(f.config.projects.test.triggers.review, { spawnDeskGroup: false });
      f.session("test-a", 0);
      f.session(
        "test-b",
        1,
        occurrence === "owner"
          ? {}
          : {
              triggerBirthKey: `${JSON.stringify(["test", "tick", "review", "older"])}:1`,
            },
      );
      f.views.set("test-a", { id: "test-a", status: "completed", state: "completed" });
      f.views.set("test-b", { id: "test-b", status: "completed", state: "completed" });
      f.setRecord({
        state: "running",
        sessionId: "test-a",
        retryAt: new Date(Date.now() - 1).toISOString(),
      });
      const controller = startConfiguredTriggers(f.deps);
      try {
        f.poll();
        await vi.advanceTimersByTimeAsync(0);
        expect(f.spawn).toHaveBeenCalledTimes(spawns);
        if (spawns === 1) expect(f.spawn.mock.calls[0]?.[0]).toMatchObject({ prompt: "sibling" });
        else expect(f.record()).toMatchObject({ state: "completed", sessionId: "test-a" });
        expect(f.record()?.retryAt).toBeUndefined();
      } finally {
        await controller.stop();
      }
    },
  );

  it.each([
    { root: "running", expected: { state: "running", sessionId: "test-a" } },
    { root: "completed", expected: { state: "completed", sessionId: "test-a" } },
  ] as const)(
    "spawns nothing when every member is live or completed (root $root)",
    async ({ root, expected }) => {
      const f = workItemFixture();
      f.session("test-a", 0);
      f.session("test-b", 1, { workspaceId: "test-a" });
      f.views.set(
        "test-a",
        root === "running"
          ? { id: "test-a", status: "running", state: "working", workspaceExists: true }
          : { id: "test-a", status: "completed", state: "completed" },
      );
      f.views.set("test-b", { id: "test-b", status: "completed", state: "completed" });
      f.setRecord({
        state: "running",
        sessionId: "test-b",
        retryAt: new Date(Date.now() - 1).toISOString(),
      });
      const controller = startConfiguredTriggers(f.deps);
      try {
        f.poll();
        await vi.advanceTimersByTimeAsync(0);
        expect(f.spawn).not.toHaveBeenCalled();
        expect(f.events("trigger.spawn.suppressed").at(-1)?.details).toMatchObject({
          reason: "owner_completed",
        });
        expect(f.record()).toMatchObject(expected);
        expect(f.record()?.retryAt).toBeUndefined();
      } finally {
        await controller.stop();
      }
    },
  );

  it.each([
    { workspace: "test-old-a", spawns: 1 },
    { workspace: "test-a", spawns: 0 },
  ] as const)(
    "completed browser in workspace $workspace beside a live root spawns $spawns",
    async ({ workspace, spawns }) => {
      const f = workItemFixture();
      f.session("test-a", 0);
      // The other-workspace member is from an older desk instance (another occurrence).
      f.session("test-old-b", 1, {
        workspaceId: workspace,
        ...(workspace === "test-a"
          ? {}
          : { triggerBirthKey: `${JSON.stringify(["test", "tick", "review", "older"])}:1` }),
      });
      f.views.set("test-a", {
        id: "test-a",
        status: "running",
        state: "working",
        workspaceExists: true,
      });
      f.views.set("test-old-b", { id: "test-old-b", status: "completed", state: "completed" });
      f.setRecord({
        state: "running",
        sessionId: "test-a",
        retryAt: new Date(Date.now() - 1).toISOString(),
      });
      const controller = startConfiguredTriggers(f.deps);
      try {
        f.poll();
        await vi.advanceTimersByTimeAsync(0);
        expect(f.spawn).toHaveBeenCalledTimes(spawns);
        if (spawns === 1) {
          // Ignores a completed member from another workspace and spawns the missing browser.
          expect(f.spawn.mock.calls[0]?.[0]).toMatchObject({
            prompt: "sibling",
            reuseWorkspaceSessionId: "test-a",
          });
          expect(f.record()).toMatchObject({ state: "running", attempts: 1 });
        } else {
          expect(f.events("trigger.spawn.suppressed").at(-1)?.details).toMatchObject({
            reason: "owner_completed",
          });
          expect(f.record()).toMatchObject({ state: "running", sessionId: "test-a" });
        }
        expect(f.record()?.retryAt).toBeUndefined();
      } finally {
        await controller.stop();
      }
    },
  );

  it.each(["completed", "live"] as const)(
    "3-block retry chain with a %s promoted block1 spawns only block2",
    async (promoted) => {
      const f = workItemFixture([
        { prompt: "anchor {{url}}" },
        { prompt: "sibling" },
        { prompt: "third" },
      ]);
      // Historical completed block2 from an older desk: outside the chain, never satisfies.
      f.session("test-old-c", 2, {
        workspaceId: "test-old-a",
        triggerBirthKey: `${JSON.stringify(["test", "tick", "review", "older"])}:2`,
      });
      f.views.set("test-old-c", { id: "test-old-c", status: "completed", state: "completed" });
      const failing = new Set<string>();
      let spawned = 0;
      f.spawn.mockImplementation(async (request, options) => {
        if (failing.has(request.prompt)) throw new Error(`boom ${request.prompt}`);
        spawned += 1;
        const id = `test-new-${spawned}`;
        f.session(id, undefined, {
          triggerBirthKey: options.triggerBirthKey,
          triggerBirthRequest: { project: "test" },
          ...(request.reuseWorkspaceSessionId !== undefined
            ? { workspaceId: request.reuseWorkspaceSessionId }
            : {}),
        });
        f.views.set(id, { id, status: "running", state: "working", workspaceExists: true });
        return f.views.get(id);
      });
      const controller = startConfiguredTriggers(f.deps);
      try {
        // Block0 succeeds; block1 and block2 fail.
        failing.add("sibling").add("third");
        f.emitItem();
        await vi.advanceTimersByTimeAsync(0);
        f.views.set("test-new-1", { id: "test-new-1", status: "completed", state: "completed" });
        // Retry 1: block0 retained, block1 promoted to anchor of a fresh desk, block2 fails.
        failing.delete("sibling");
        await vi.advanceTimersByTimeAsync(3_600_000);
        f.poll();
        await vi.advanceTimersByTimeAsync(0);
        expect(f.spawn.mock.calls.slice(3).map(([request]) => request.prompt)).toEqual([
          "sibling",
          "third",
        ]);
        expect(f.record()?.occurrences).toHaveLength(2);
        if (promoted === "completed")
          f.views.set("test-new-2", { id: "test-new-2", status: "completed", state: "completed" });
        // Retry 2: only block2 is missing.
        failing.clear();
        const before = f.spawn.mock.calls.length;
        await vi.advanceTimersByTimeAsync(3_600_000);
        f.poll();
        await vi.advanceTimersByTimeAsync(0);
        const last = f.spawn.mock.calls.slice(before);
        expect(last.map(([request]) => request.prompt)).toEqual(["third"]);
        if (promoted === "live")
          expect(last[0]?.[0]).toMatchObject({ reuseWorkspaceSessionId: "test-new-2" });
        expect(f.record()).toMatchObject({ state: "running", attempts: 2 });
        expect(f.record()?.retryAt).toBeUndefined();
        expect(f.record()?.occurrences).toHaveLength(3);
      } finally {
        await controller.stop();
      }
    },
  );

  it.each(["pending", "running"] as const)(
    "a %s retry claim with unsaved seeds spawns only the missing block on restart",
    async (claim) => {
      const f = workItemFixture([
        { prompt: "anchor {{url}}" },
        { prompt: "sibling" },
        { prompt: "third" },
      ]);
      const occurrence = (id: string) => JSON.stringify(["test", "tick", "review", id]);
      const [w1, w2, w3] = [occurrence("o1"), occurrence("o2"), occurrence("o3")];
      f.session("test-a", 0, { triggerBirthKey: `${w1}:0` });
      f.session("test-b", 1, { triggerBirthKey: `${w2}:1` });
      f.views.set("test-a", { id: "test-a", status: "completed", state: "completed" });
      f.views.set("test-b", {
        id: "test-b",
        status: "running",
        state: "working",
        workspaceExists: true,
      });
      if (claim === "pending") {
        // Crash after the claim write, before the seeded work checkpoint: the work on disk is
        // the unseeded one written at intake.
        f.setRecord({ state: "pending", spawnWorkId: w3, attempts: 2, occurrences: [w1, w2, w3] });
        writePendingSpawnWork(f.dataDir, {
          workId: w3,
          revision: 0,
          projectId: "test",
          triggerId: "review",
          sourceId: "tick",
          eventName: "github:work_item.new",
          occurrenceId: "o3",
          routeFingerprint: JSON.stringify({
            projectId: "test",
            sourceId: "tick",
            sourceType: "cron",
            triggerId: "review",
            trigger: f.config.projects.test.triggers.review,
          }),
          eventData: workItem,
          createdAt: new Date().toISOString(),
          nextBlockIndex: 0,
          failures: [],
          admissionDenials: 0,
          notBeforeAt: 0,
          blocks: [0, 1, 2].map((index) => ({
            birthKey: `${w3}:${index}`,
            state: "pending" as const,
          })),
        });
      } else {
        f.setRecord({
          state: "running",
          sessionId: "test-b",
          attempts: 1,
          retryAt: new Date(Date.now() - 1).toISOString(),
          occurrences: [w1, w2],
        });
      }
      const controller = startConfiguredTriggers(f.deps);
      try {
        if (claim === "running") f.poll();
        await vi.advanceTimersByTimeAsync(0);
        expect(f.spawn).toHaveBeenCalledTimes(1);
        expect(f.spawn.mock.calls[0]?.[0]).toMatchObject({
          prompt: "third",
          reuseWorkspaceSessionId: "test-b",
        });
        if (claim === "pending") {
          expect(f.spawn.mock.calls[0]?.[1]).toEqual({ triggerBirthKey: `${w3}:2` });
          // The resumed claim is kept, never rewritten: the chain is not extended twice.
          expect(f.record()?.occurrences).toEqual([w1, w2, w3]);
        }
        expect(f.record()).toMatchObject({ state: "running", attempts: 2 });
        expect(readPendingSpawnWork(f.dataDir).size).toBe(0);
      } finally {
        await controller.stop();
      }
    },
  );

  it("a dead seeded root fails only the missing block and finalize writes retryAt", async () => {
    const f = workItemFixture();
    f.session("test-b", 1);
    // Live while the claim is decided; gone once the claim is pending.
    f.get.mockImplementation(async (id: string) =>
      f.record()?.state === "pending"
        ? { id, status: "stopped", state: "stopped" }
        : { id, status: "running", state: "working", workspaceExists: true },
    );
    f.setRecord({
      state: "running",
      sessionId: "test-b",
      attempts: 1,
      retryAt: new Date(Date.now() - 1).toISOString(),
    });
    const controller = startConfiguredTriggers(f.deps);
    try {
      f.emitItem();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.spawn).not.toHaveBeenCalled();
      expect(f.record()).toMatchObject({
        state: "running",
        sessionId: "test-b",
        attempts: 1,
        retryAt: nextWorkItemRetryAt(1, Date.now()),
      });
      expect(readPendingSpawnWork(f.dataDir).size).toBe(0);
    } finally {
      await controller.stop();
    }
  });
});
