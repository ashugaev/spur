import {
  baseConfig,
  createAgentSubmitAckBindingMock,
  createSessionStore,
  disposeSessionServiceHarness,
  ghMock,
  loadConfigMock,
  loadSessionServiceModule,
  logSpurEventMock,
  logSpurEventUncollapsedMock,
  mockClaudeJsonlState,
  mockClaudeSessionStatus,
  readSessionMock,
  resetSessionServiceHarness,
  reserveNextSessionIdMock,
  sendSensitiveMessageToTmuxMock,
  workspaceExistsMock,
} from "../helpers/session-service-harness.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type * as metadataModule from "../../src/metadata.js";
import type * as workspaceModule from "../../src/workspace.js";
import type { ReviewEventData, SessionRecord, SessionView } from "../../src/types.js";
import { DELIVERY_MAX_ATTEMPTS } from "../../src/types.js";

beforeEach(() => resetSessionServiceHarness(() => []));
afterEach(() => disposeSessionServiceHarness());

it("rechecks both native PR alerts after denied stale-owner handoff rolls back before the next source poll", async () => {
  const config = baseConfig();
  config.projects.api.sources = { checks: { type: "github" } };
  config.projects.api.triggers = {
    ci: { source: "checks", event: "github:ci_failed", send: { interrupt: false } },
    conflict: { source: "checks", event: "github:merge_conflict", send: { interrupt: false } },
  };
  loadConfigMock.mockReturnValue(config);
  const pr = { number: 42, repo: "acme/api", url: "https://github.com/acme/api/pull/42" };
  const owner: SessionRecord = {
    id: "api-1",
    project: "api",
    workspaceId: "api-1",
    agent: "claude",
    prompt: "owner",
    branch: "feature/test",
    worktree: false,
    worktreePath: config.dataDir,
    tmuxSession: "api-1",
    launchCommand: "claude",
    status: "stopped",
    stopReason: "stale_timeout",
    pr,
    createdAt: "2026-03-18T10:00:00.000Z",
    updatedAt: "2026-03-18T10:00:00.000Z",
  };
  const sessions = createSessionStore(owner);
  const { SessionService } = await loadSessionServiceModule();
  const service = new SessionService("/tmp/spur.yaml", owner.createdAt, {
    deferBackgroundLoops: true,
  });
  let failLaunch = () => {};
  const heldLaunch = new Promise<void>((resolve) => {
    failLaunch = resolve;
  });
  const internals = service as unknown as {
    persistSpawnPlaceholder(
      record: SessionRecord,
      requested: boolean,
      written: () => void,
    ): Promise<void>;
  };
  const persist = internals.persistSpawnPlaceholder.bind(internals);
  vi.spyOn(internals, "persistSpawnPlaceholder").mockImplementation(async (...args) => {
    await persist(...args);
    await heldLaunch;
    throw new Error("proved prelaunch failure");
  });
  const { writeWorkspaceState, readPrAlertOwnership } =
    await import("../../src/workspace-store.js");
  writeWorkspaceState(config.dataDir, owner.id, {
    pr,
    prAlertOwner: { state: "owned", sessionId: owner.id },
  });

  // Keep native lifecycle mocks; let the source use real durable snapshot storage.
  vi.doMock("../../src/metadata.js", async (importOriginal) => ({
    ...(await importOriginal<typeof metadataModule>()),
    readSession: readSessionMock,
    listSessions: () => [sessions.get(owner.id)!],
  }));
  vi.doMock("../../src/workspace.js", async (importOriginal) => ({
    ...(await importOriginal<typeof workspaceModule>()),
    isGitWorktree: async () => true,
    readBranchPushUrl: async () => "git@github.com:acme/api.git",
    readRemoteUrls: async () => new Map([["origin", "git@github.com:acme/api.git"]]),
  }));
  vi.resetModules();
  const { githubSourceModule } = await import("../../src/event-sources/github.js");
  const { createSendBatchParser } = await import("../../src/send-batches.js");
  const { allowsPrAlertBatch } = await import("../../src/pr-alert-owner.js");
  const poll = async () => {
    ghMock.mockImplementation(async (_cwd: string, ...args: string[]) => {
      if (args[0] === "api" && args.includes("graphql"))
        return JSON.stringify({
          data: {
            viewer: { login: "bot" },
            rateLimit: { cost: 1, remaining: 4800, resetAt: "2026-03-18T11:00:00.000Z" },
            r: {
              a0: {
                number: 42,
                title: "Fix",
                url: pr.url,
                state: "OPEN",
                isDraft: false,
                headRefName: owner.branch,
                baseRefName: "main",
                headRefOid: "same-head",
                headRepository: { nameWithOwner: "acme/api" },
                mergeable: "CONFLICTING",
                reviewDecision: null,
                commits: {
                  nodes: [
                    {
                      commit: {
                        statusCheckRollup: {
                          contexts: {
                            nodes: [{ name: "test", conclusion: "FAILURE", status: "COMPLETED" }],
                          },
                        },
                      },
                    },
                  ],
                },
                reviewThreads: { nodes: [] },
                comments: { nodes: [] },
                reviews: { nodes: [] },
                latestOpinionatedReviews: { nodes: [], pageInfo: { hasPreviousPage: false } },
              },
            },
          },
        });
      return "[]";
    });
    const emitted: { name: string; data: ReviewEventData }[] = [];
    const warn = vi.fn();
    const handle = await githubSourceModule.start({
      sourceId: "checks",
      projectId: "api",
      dataDir: config.dataDir,
      config: { type: "github", intervalMs: 60_000, runOnStart: false, emitExisting: false },
      emit: (name, data) => {
        emitted.push({ name, data: data as ReviewEventData });
      },
      signal: new AbortController().signal,
      logger: { info: vi.fn(), warn },
      resolveWebBaseUrl: async () => "http://localhost",
    });
    handle.stop();
    expect(warn.mock.calls).toEqual([]);
    return emitted.filter(
      ({ name }) => name === "github:ci_failed" || name === "github:merge_conflict",
    );
  };
  try {
    const initial = await poll();
    expect(initial.map(({ name }) => name).sort()).toEqual([
      "github:ci_failed",
      "github:merge_conflict",
    ]);
    const parse = createSendBatchParser("github", "api", "checks");
    const batches = initial.map(({ data }) => parse(data));
    expect(batches.every(Boolean)).toBe(true);
    reserveNextSessionIdMock.mockResolvedValue("api-2");
    workspaceExistsMock.mockReturnValue(true);
    let handoffError: unknown;
    const handoff = service
      .handoff(owner.id, { agent: "claude" }, { todoActor: { kind: "human", origin: "cli" } })
      .catch((error: unknown) => {
        handoffError = error;
      });
    await vi.waitFor(() => {
      if (handoffError) throw handoffError;
      expect(sessions.get("api-2")?.prAlertTransfer).toBeDefined();
    });
    expect(sessions.get(owner.id)?.stopReason).toBe("stale_timeout");
    for (const batch of batches) {
      expect(allowsPrAlertBatch(config.dataDir, owner, batch!.serialize())).toBe(false);
      let accepted = false;
      await service.deliver(owner.id, batch!.format(), {
        allowDelivery: () => allowsPrAlertBatch(config.dataDir, owner, batch!.serialize()),
        observeDelivery: (stage) => {
          if (stage === "accepted") accepted = true;
        },
      });
      expect(accepted).toBe(false);
    }
    failLaunch();
    await handoff;
    expect(handoffError).toMatchObject({
      message: expect.stringContaining("proved prelaunch failure"),
    });
    expect(readPrAlertOwnership(config.dataDir, owner.id)).toEqual({
      state: "owned",
      sessionId: owner.id,
      ownerRollbackId: "api-2",
    });
    const returned = await poll();
    expect(returned.map(({ name }) => name).sort()).toEqual([
      "github:ci_failed",
      "github:merge_conflict",
    ]);
    expect(returned.map(({ data }) => data.signals)).toEqual(
      initial.map(({ data }) => data.signals),
    );
    expect(await poll()).toEqual([]);
  } finally {
    failLaunch();
    service.dispose();
    await service.settleBackgroundSpawns();
  }
});

it.each([
  "stopped",
  "stale",
  "errored",
  "legacy",
  "orphan",
  "missing-owner",
  "missing-owner-cleared",
  "missing-owner-no-evidence",
  "missing-owner-rebound",
  "exhausted",
  "unknown",
  "started-before-restart",
  "legacy-preparing",
  "malformed-phase",
  "submitting-owner-missing",
  "submitting-then-newer",
  "missing-owner-lookup-race",
  "restore-race-active",
  "ack-then-error",
  "claim-changed-before-paste",
  "memory-held-before-paste",
  "unreadable-admission",
  "rebind",
  "rollback",
  "manual-replay",
  "working",
  "behind-cross-route",
  "behind-cross-route-conflict",
  "archived-behind",
  "archived-behind-cleared",
  "unarchived-behind-cleared",
  "unarchived-behind-new-episode",
  "archived-behind-disagreement",
  "archived-behind-rebound",
  "archived-behind-no-evidence",
  "archiving-behind",
  "ack-binding-retry",
  "definite-enter-rejected",
  "definite-enter-exhausted",
  "temporary-owner-lookup",
  "temporary-owner-missing",
  "temporary-lookup-during-restore",
  "task-writer-busy",
] as const)("restarts durable PR alert work for %s owner", async (scenario) => {
  const config = baseConfig();
  const crossRoute = scenario === "behind-cross-route";
  const behindConflict = scenario === "behind-cross-route-conflict";
  const archiveInProgress = scenario === "archiving-behind";
  const unarchived = scenario.startsWith("unarchived-behind");
  const newUnarchivedEpisode = scenario === "unarchived-behind-new-episode";
  const archivedOwner = scenario.startsWith("archived-behind") || archiveInProgress || unarchived;
  const behindAlert = crossRoute || behindConflict || archivedOwner;
  const ackRetry = scenario === "ack-binding-retry";
  const enterExhausted = scenario === "definite-enter-exhausted";
  const enterRejected = scenario === "definite-enter-rejected" || enterExhausted;
  const nativeDelivery = ackRetry || enterRejected;
  const lookupDuringRestore = scenario === "temporary-lookup-during-restore";
  const lookupInitiallyBlocked =
    scenario === "temporary-owner-lookup" || scenario === "temporary-owner-missing";
  let temporaryLookup = lookupInitiallyBlocked;
  let taskWriterBusy = scenario === "task-writer-busy";
  let writerHolds = 0;
  const claimChanged = scenario === "claim-changed-before-paste";
  const heldBeforePaste = scenario === "memory-held-before-paste";
  let memoryHold = false;
  let injectedRace = false;
  let replacedDuringLookup = false;
  const eventName = behindAlert ? "github:out_of_date" : "github:merge_conflict";
  config.projects.api.sources = {
    checks: { type: "github", runOnStart: false },
    ...(behindAlert ? { alternate: { type: "github", runOnStart: false } } : {}),
  };
  config.projects.api.triggers = {
    conflict: {
      source: "checks",
      event: eventName,
      send: { interrupt: scenario === "working" },
    },
    ...(behindAlert
      ? {
          alternate: { source: "alternate", event: eventName, send: { interrupt: false } },
        }
      : {}),
    fallback: {
      source: "checks",
      event: "github:pr_alert_orphaned",
      spawn: { blocks: [{ prompt: "Recover {{prUrl}} for {{sessionId}}: {{reason}}" }] },
    },
  };
  loadConfigMock.mockReturnValue(config);
  const pr = { number: 42, repo: "acme/api", url: "https://github.com/acme/api/pull/42" };
  const owner: SessionRecord = {
    id: "api-1",
    project: "api",
    agent: "claude",
    prompt: "owner",
    branch: "feature/test",
    worktree: true,
    worktreePath: config.dataDir,
    tmuxSession: "api-1",
    launchCommand: "claude",
    status:
      scenario === "working" || nativeDelivery
        ? "running"
        : scenario === "errored"
          ? "errored"
          : "stopped",
    ...(scenario === "stale" ? { stopReason: "stale_timeout" } : {}),
    pr,
    createdAt: "2026-03-18T10:00:00.000Z",
    updatedAt: "2026-03-18T10:00:00.000Z",
  };
  const sessions = createSessionStore(owner);
  vi.doMock("../../src/metadata.js", async (importOriginal) => ({
    ...(await importOriginal<typeof metadataModule>()),
    readSession: readSessionMock,
    listSessions: () => [...sessions.values()],
  }));
  vi.resetModules();
  const {
    SessionService,
    SessionNotRestorableError,
    SessionResourceNotFoundError,
    getIdleWaitBeforeFlushMs,
  } = await loadSessionServiceModule();
  const { writeWorkspaceState } = await import("../../src/workspace-store.js");
  const {
    writeReviewSourceSnapshot,
    readGitHubSourceSnapshot,
    deleteReviewSourceSnapshot,
    readPendingSendBatches,
    readPendingSpawnWork,
    recordPendingSendBatch,
    observeGitHubBehindEpisode,
    readArchivedSession,
    archiveSessions,
    writeSession,
  } = await import("../../src/metadata.js");
  const { reviewPrIdentity } = await import("../../src/review-providers/shared.js");
  const { AutoPingService } = await import("../../src/auto-ping.js");
  const { EventBus } = await import("../../src/event-bus.js");
  const { startConfiguredTriggers } = await import("../../src/triggers.js");
  const workspace = {
    pr,
    ...(scenario !== "legacy"
      ? { prAlertOwner: { state: "owned" as const, sessionId: owner.id } }
      : {}),
  };
  writeWorkspaceState(config.dataDir, owner.id, workspace);
  const service = new SessionService("/tmp/spur.yaml", owner.createdAt, {
    deferBackgroundLoops: true,
  });
  const view = (current = sessions.get(owner.id)!): SessionView => {
    return {
      ...current,
      state:
        scenario === "working"
          ? "working"
          : current.status === "running"
            ? "waiting"
            : current.status === "errored"
              ? "error"
              : scenario === "stale"
                ? "stale"
                : "stopped",
      workspaceExists: scenario !== "orphan",
      runtimeAlive: current.status === "running",
      lastActivityAt: current.updatedAt,
    } as SessionView;
  };
  const previousClaim = {
    controllerId: "previous-daemon",
    routeLeaseId: "previous-route",
    claimId: "previous-claim",
    claimedAt: new Date().toISOString(),
  };
  const submitStoredAlert = () => {
    const [record] = readPendingSendBatches(config.dataDir).values();
    if (record?.revision === undefined) throw new Error("Expected a queued PR alert");
    const retryAccounting = (record.retryAccounting ?? []).map((entry) => ({
      ...entry,
      deliveryAttempts: 1,
    }));
    const items = retryAccounting.map(({ itemKey, fingerprint }) => ({ itemKey, fingerprint }));
    recordPendingSendBatch(config.dataDir, {
      ...record,
      revision: record.revision + 1,
      retryAccounting,
      claim: { ...previousClaim, submission: { phase: "submitting", items } },
    });
  };
  vi.spyOn(service, "get").mockImplementation(async (id) => {
    if (temporaryLookup) {
      const message = `Session not found: ${id}`;
      if (scenario === "temporary-owner-missing") throw new SessionResourceNotFoundError(message);
      throw new Error(message);
    }
    const current = sessions.get(id);
    if (!current) {
      if (scenario === "missing-owner-lookup-race" && !replacedDuringLookup) {
        replacedDuringLookup = true;
        submitStoredAlert();
      }
      throw new SessionResourceNotFoundError(`Session not found: ${id}`);
    }
    return view(current);
  });
  const restore = vi.spyOn(service, "restore").mockImplementation(async (id, _, options) => {
    expect(id).toBe(owner.id);
    expect(options?.allowPrAlertRestore?.(sessions.get(id)!)).toBe(true);
    if (taskWriterBusy) {
      writerHolds += 1;
      const { TaskError } = await import("../../src/tasks.js");
      throw new TaskError({
        code: "task_writer_busy",
        project: owner.project,
        taskId: "task-1",
        holder: "api-sibling",
        error: "Task worktree already has a writing session",
      });
    }
    if (lookupDuringRestore && !injectedRace) {
      injectedRace = true;
      temporaryLookup = true;
      throw new SessionNotRestorableError(id, "older restore could not inspect workspace", []);
    }
    if (scenario === "orphan") throw new SessionNotRestorableError(id, "missing workspace", []);
    if (scenario === "exhausted") throw new Error("restore launch failed");
    sessions.set(id, { ...sessions.get(id)!, status: "running" });
    if (scenario === "restore-race-active")
      throw new SessionNotRestorableError(id, "older restore failed", []);
    return view();
  });
  const deliver = vi.spyOn(service, "deliver");
  if (nativeDelivery) {
    mockClaudeSessionStatus("waiting", "idle");
    mockClaudeJsonlState("waiting");
    createAgentSubmitAckBindingMock.mockResolvedValue(
      ackRetry
        ? null
        : {
            baseline: { agent: "claude", file: "/x.jsonl", size: 0 },
            scan: vi.fn().mockResolvedValue({ found: true, lastScannedFile: null }),
          },
    );
    const { SensitiveTmuxTransportError } = await import("../../src/runtime-tmux.js");
    sendSensitiveMessageToTmuxMock.mockImplementation(
      async (_, __, options: { beforePaste?: () => void }) => {
        options.beforePaste?.();
        if (
          enterExhausted ||
          (enterRejected && sendSensitiveMessageToTmuxMock.mock.calls.length === 1)
        ) {
          const [record] = readPendingSendBatches(config.dataDir).values();
          expect(record?.claim?.submission?.phase).toBe("submitting");
          throw new SensitiveTmuxTransportError({
            code: "sensitive_tmux_submit_failed",
            operation: "submit-key-rejected",
            sessionName: owner.id,
          });
        }
      },
    );
  } else {
    deliver.mockImplementation(async (id, _, options) => {
      expect(id).toBe(owner.id);
      expect(options?.allowDelivery?.()).toBe(true);
      expect(options?.noReplay).toBe(true);
      expect(options?.interrupt).toBe(scenario === "working");
      if (!injectedRace && (claimChanged || heldBeforePaste)) {
        injectedRace = true;
        const [pending] = readPendingSendBatches(config.dataDir).values();
        if (!pending?.claim || pending.revision === undefined)
          throw new Error("Expected a preparing claim");
        expect(pending.claim.submission?.phase).toBe("preparing");
        if (claimChanged) {
          recordPendingSendBatch(config.dataDir, { ...pending, revision: pending.revision + 1 });
        } else {
          memoryHold = true;
        }
        expect(() => options?.observeDelivery?.("input-started")).toThrow(/claim changed|held/);
        expect(
          readPendingSendBatches(config.dataDir).get(pending.queueKey)?.claim?.submission?.phase,
        ).toBe("preparing");
        throw new Error("PR alert input was refused before paste");
      }
      options?.observeDelivery?.("input-started");
      if (scenario === "unknown") {
        throw Object.assign(new Error("native input outcome unknown"), {
          name: "SensitiveTmuxTransportError",
          operation: "submit-key-rejected",
        });
      }
      options?.observeDelivery?.("accepted");
      if (scenario === "ack-then-error") throw new Error("post-ACK bookkeeping failed");
      return view();
    });
  }
  const spawn = vi.spyOn(service, "spawn").mockImplementation(async () => ({
    ...view(owner),
    id: "api-fallback",
    status: "running",
  }));
  const data: ReviewEventData = {
    sessionId: owner.id,
    prUrl: pr.url,
    repo: pr.repo,
    prNumber: pr.number,
    prTitle: "Fix",
    signals: behindAlert
      ? [
          {
            kind: "out_of_date",
            key: "out_of_date",
            text: "Earlier behind episode",
            revision: "head",
          },
        ]
      : [
          {
            kind: "merge_conflict",
            key: "merge_conflict",
            text: "Conflict",
            revision: "head:base",
          },
        ],
  };
  const event = {
    name: eventName,
    occurrenceId: "episode-1",
    projectId: "api",
    sourceId: "checks",
    data:
      scenario === "manual-replay"
        ? { ...data, signals: [{ ...data.signals[0]!, revision: "head:base:restore:manual" }] }
        : data,
  };
  const prIdentity = reviewPrIdentity(data);
  if (behindAlert && scenario !== "archived-behind-no-evidence") {
    observeGitHubBehindEpisode(config.dataDir, owner.id, prIdentity, "behind", false, 1);
  }
  writeReviewSourceSnapshot(config.dataDir, "github", "api", "checks", owner.id, {
    prNumber: pr.number,
    prIdentity,
    signals: new Map(data.signals.map((signal) => [signal.key, signal])),
  });
  const autoPing = new AutoPingService(config.dataDir);
  const start = () =>
    startConfiguredTriggers({
      config: service.config,
      bus: new EventBus(),
      sessionService: service,
      autoPing,
      memoryHoldEngaged: () => memoryHold,
    });
  let runtime = start();
  try {
    if (scenario === "unreadable-admission") {
      const path = join(config.dataDir, "pending-send-batches.json");
      writeFileSync(path, "unreadable");
      expect(await runtime.admitPrAlert(event, () => true)).toBe(false);
      writeFileSync(path, '{"records":[]}');
      expect(await runtime.admitPrAlert(event, () => false)).toBe(false);
      expect(readPendingSendBatches(config.dataDir).size).toBe(0);
    }
    expect(await runtime.admitPrAlert(event, () => true)).toBe(true);
    expect(readPendingSendBatches(config.dataDir).size).toBe(1);
    expect(restore).not.toHaveBeenCalled();
    await runtime.stop();
    const missingOwner =
      scenario.startsWith("missing-owner") ||
      scenario === "submitting-owner-missing" ||
      (archivedOwner && !unarchived);
    const orphan =
      scenario === "orphan" ||
      scenario === "exhausted" ||
      scenario === "missing-owner" ||
      scenario === "archived-behind" ||
      archiveInProgress;
    const discarded =
      scenario === "rebind" ||
      scenario === "rollback" ||
      scenario === "started-before-restart" ||
      scenario === "malformed-phase" ||
      scenario === "unarchived-behind-cleared" ||
      behindConflict;
    if (
      scenario === "rebind" ||
      scenario === "missing-owner-rebound" ||
      scenario === "archived-behind-rebound"
    ) {
      writeWorkspaceState(config.dataDir, owner.id, {
        ...workspace,
        pr: { ...pr, repo: "acme/other", url: "https://github.com/acme/other/pull/42" },
      });
    }
    if (archivedOwner) {
      if (
        scenario === "archived-behind-cleared" ||
        scenario === "archived-behind-disagreement" ||
        unarchived
      ) {
        observeGitHubBehindEpisode(config.dataDir, owner.id, prIdentity, "clear", true, 2);
        writeReviewSourceSnapshot(config.dataDir, "github", "api", "alternate", owner.id, {
          prNumber: pr.number,
          prIdentity,
          signals: new Map(),
        });
      }
      writeSession(config.dataDir, owner);
      expect(archiveSessions(config.dataDir, [owner]).archivedIds).toEqual([owner.id]);
      expect(readArchivedSession(config.dataDir, owner.id)).toMatchObject({
        id: owner.id,
        project: owner.project,
      });
      expect(existsSync(join(config.dataDir, "sessions", owner.id, "github-behind.state"))).toBe(
        false,
      );
      expect(
        existsSync(
          join(config.dataDir, "sessions-archive", owner.project, owner.id, "github-behind.state"),
        ),
      ).toBe(scenario !== "archived-behind-no-evidence");
      if (archiveInProgress) {
        // Reproduce the interval after GC moves the record and before it renames the shard.
        renameSync(
          join(config.dataDir, "sessions-archive", owner.project, owner.id),
          join(config.dataDir, "sessions", owner.id),
        );
      }
      if (unarchived) {
        renameSync(
          join(config.dataDir, "sessions-archive", owner.project, `${owner.id}.json`),
          join(config.dataDir, "sessions", owner.project, `${owner.id}.json`),
        );
      }
      if (scenario === "archived-behind-disagreement") {
        observeGitHubBehindEpisode(config.dataDir, owner.id, prIdentity, "behind", false, 3);
      }
    }
    if (missingOwner) {
      const { githubSourceModule } = await import("../../src/event-sources/github.js");
      const cleared = scenario === "missing-owner-cleared";
      const noEvidence = scenario === "missing-owner-no-evidence";
      if (cleared) {
        writeReviewSourceSnapshot(config.dataDir, "github", "api", "checks", owner.id, {
          prNumber: pr.number,
          prIdentity,
          signals: new Map(),
        });
      }
      sessions.delete(owner.id);
      if (noEvidence)
        deleteReviewSourceSnapshot(config.dataDir, "github", "api", "checks", owner.id);
      writeReviewSourceSnapshot(config.dataDir, "github", "api", "checks", "api-unrelated", {
        prNumber: pr.number,
        prIdentity,
        signals: new Map(),
      });
      const source = await githubSourceModule.start({
        projectId: "api",
        sourceId: "checks",
        dataDir: config.dataDir,
        config: { type: "github", runOnStart: false, intervalMs: 60_000, emitExisting: false },
        emit: vi.fn(),
        signal: new AbortController().signal,
        logger: {},
        resolveWebBaseUrl: async () => "http://localhost",
      });
      await source.stop();
      expect(readGitHubSourceSnapshot(config.dataDir, "api", "checks", "api-unrelated")).toBeNull();
      const retained = readGitHubSourceSnapshot(config.dataDir, "api", "checks", owner.id);
      if (noEvidence) expect(retained).toBeNull();
      else
        expect(retained?.signals.has(behindAlert ? "out_of_date" : "merge_conflict")).toBe(
          !cleared,
        );
    }
    if (scenario === "rollback") {
      writeWorkspaceState(config.dataDir, owner.id, {
        ...workspace,
        prAlertOwner: { state: "owned", sessionId: owner.id, ownerRollbackId: "api-2" },
      });
    }
    if (scenario === "started-before-restart") {
      const record = [...readPendingSendBatches(config.dataDir).values()][0]!;
      recordPendingSendBatch(config.dataDir, {
        ...record,
        prAlert: { ...record.prAlert!, inputStarted: true },
      });
    }
    if (
      scenario === "legacy-preparing" ||
      scenario === "malformed-phase" ||
      scenario === "submitting-owner-missing" ||
      scenario === "submitting-then-newer"
    ) {
      const [record] = readPendingSendBatches(config.dataDir).values();
      if (!record) throw new Error("Expected a queued PR alert");
      if (scenario === "submitting-owner-missing" || scenario === "submitting-then-newer") {
        submitStoredAlert();
      } else if (scenario === "malformed-phase") {
        writeFileSync(
          join(config.dataDir, "pending-send-batches.json"),
          JSON.stringify({
            records: [{ ...record, claim: { ...previousClaim, submission: null } }],
          }),
        );
        recordPendingSendBatch(config.dataDir, {
          ...record,
          queueKey: "unrelated",
          projectId: "unconfigured",
        });
        expect(
          readPendingSendBatches(config.dataDir).get(record.queueKey)?.claim?.submission,
        ).toEqual({ phase: "ambiguous" });
      } else {
        recordPendingSendBatch(config.dataDir, { ...record, claim: previousClaim });
      }
    }
    runtime = start();
    if (scenario === "submitting-then-newer") {
      const signal = {
        kind: "merge_conflict" as const,
        key: "merge_conflict",
        revision: "head-2:base",
        text: "Current conflict episode",
      };
      writeReviewSourceSnapshot(config.dataDir, "github", "api", "checks", owner.id, {
        prNumber: pr.number,
        prIdentity,
        signals: new Map([[signal.key, signal]]),
      });
      expect(
        await runtime.admitPrAlert(
          { ...event, occurrenceId: "episode-2", data: { ...data, signals: [signal] } },
          () => true,
        ),
      ).toBe(true);
      expect(readPendingSendBatches(config.dataDir).size).toBe(2);
    }
    if (behindConflict) {
      observeGitHubBehindEpisode(config.dataDir, owner.id, prIdentity, "conflict", true, 2);
    }
    if (crossRoute || newUnarchivedEpisode) {
      if (crossRoute)
        observeGitHubBehindEpisode(config.dataDir, owner.id, prIdentity, "clear", true, 2);
      const observation = observeGitHubBehindEpisode(
        config.dataDir,
        owner.id,
        prIdentity,
        "behind",
        false,
        3,
        owner.project,
      );
      if (observation.status !== "current" || !observation.episodeId)
        throw new Error("Expected a new behind episode");
      const signal = {
        kind: "out_of_date" as const,
        key: "out_of_date",
        revision: `head:behind:${observation.episodeId}`,
        text: "Current behind episode",
      };
      writeReviewSourceSnapshot(config.dataDir, "github", "api", "alternate", owner.id, {
        prNumber: pr.number,
        prIdentity,
        signals: new Map([[signal.key, signal]]),
      });
      expect(
        await runtime.admitPrAlert(
          {
            ...event,
            sourceId: "alternate",
            occurrenceId: "episode-2",
            data: { ...data, signals: [signal] },
          },
          () => true,
        ),
      ).toBe(true);
      expect(readPendingSendBatches(config.dataDir).size).toBe(2);
    }
    runtime.nudgeSession(owner.id);
    if (taskWriterBusy) {
      await vi.advanceTimersByTimeAsync(120_000);
      const [pending] = readPendingSendBatches(config.dataDir).values();
      expect(writerHolds).toBeGreaterThan(DELIVERY_MAX_ATTEMPTS);
      expect(pending?.prAlert?.occurrenceId).toBe(event.occurrenceId);
      expect(pending?.claim).toBeUndefined();
      expect(pending?.retryAccounting?.[0]?.deliveryAttempts).toBe(0);
      expect(deliver).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
      await runtime.stop();
      runtime = start();
      taskWriterBusy = false;
      await vi.advanceTimersByTimeAsync(30_000);
    }
    if (temporaryLookup || lookupDuringRestore) {
      await vi.advanceTimersByTimeAsync(10_000);
      const [pending] = readPendingSendBatches(config.dataDir).values();
      expect(pending?.prAlert?.occurrenceId).toBe(event.occurrenceId);
      expect(pending?.claim).toBeUndefined();
      expect(pending?.retryAccounting?.[0]?.deliveryAttempts).toBe(lookupDuringRestore ? 1 : 0);
      expect(spawn).not.toHaveBeenCalled();
      expect(deliver).not.toHaveBeenCalled();
      await runtime.stop();
      runtime = start();
      temporaryLookup = false;
      await vi.advanceTimersByTimeAsync(30_000);
    }
    if (claimChanged || heldBeforePaste) {
      await vi.advanceTimersByTimeAsync(getIdleWaitBeforeFlushMs() + 5_000);
      if (heldBeforePaste) {
        expect(deliver).toHaveBeenCalledTimes(1);
        const [pending] = readPendingSendBatches(config.dataDir).values();
        expect(pending?.retryAccounting?.[0]?.deliveryAttempts).toBe(0);
        memoryHold = false;
        runtime.nudgeSession(owner.id);
      }
      await vi.advanceTimersByTimeAsync(60_000);
    }
    if (scenario === "exhausted") await vi.advanceTimersByTimeAsync(2_000_000);
    if (scenario === "restore-race-active" || scenario === "missing-owner-lookup-race")
      await vi.advanceTimersByTimeAsync(60_000);
    if (ackRetry) {
      await vi.advanceTimersByTimeAsync(getIdleWaitBeforeFlushMs() + 5_000);
      const pending = [...readPendingSendBatches(config.dataDir).values()];
      expect(pending).toHaveLength(1);
      expect(pending[0]?.claim).toBeUndefined();
      expect(pending[0]?.prAlert?.inputStarted).toBeUndefined();
      expect(pending[0]?.retryAccounting).toEqual([
        expect.objectContaining({ deliveryAttempts: 1, nextAttemptAt: expect.any(Number) }),
      ]);
      expect(deliver).toHaveBeenCalledTimes(1);
      expect(sendSensitiveMessageToTmuxMock).not.toHaveBeenCalled();
      const scan = vi.fn().mockResolvedValue({ found: true, lastScannedFile: null });
      createAgentSubmitAckBindingMock.mockResolvedValue({
        baseline: { agent: "claude", file: "/x.jsonl", size: 0 },
        scan,
      });
      await runtime.stop();
      runtime = start();
      await vi.advanceTimersByTimeAsync(getIdleWaitBeforeFlushMs() + 15_000);
      expect(scan).toHaveBeenCalledTimes(1);
      expect(sendSensitiveMessageToTmuxMock).toHaveBeenCalledTimes(1);
      expect(
        logSpurEventUncollapsedMock.mock.calls.some(
          ([, entry]) => entry.event === "trigger.send.unknown",
        ),
      ).toBe(false);
    }
    if (enterRejected) {
      await vi.advanceTimersByTimeAsync(getIdleWaitBeforeFlushMs() + 5_000);
      const [pending] = readPendingSendBatches(config.dataDir).values();
      expect(sendSensitiveMessageToTmuxMock).toHaveBeenCalledTimes(1);
      expect(pending?.claim).toBeUndefined();
      expect(pending?.prAlert?.occurrenceId).toBe(event.occurrenceId);
      expect(pending?.retryAccounting?.[0]?.deliveryAttempts).toBe(1);
      await runtime.stop();
      runtime = start();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(sendSensitiveMessageToTmuxMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(
        enterExhausted ? 2_000_000 : getIdleWaitBeforeFlushMs() + 15_000,
      );
      expect(sendSensitiveMessageToTmuxMock).toHaveBeenCalledTimes(
        enterExhausted ? DELIVERY_MAX_ATTEMPTS : 2,
      );
      expect(
        logSpurEventMock.mock.calls.filter(
          ([, entry]) =>
            entry.event === "trigger.send.dropped" && entry.details?.reason === "retry_exhausted",
        ),
      ).toHaveLength(enterExhausted ? 1 : 0);
    }
    await vi.waitFor(() => {
      expect(readPendingSendBatches(config.dataDir).size).toBe(0);
      if (orphan) expect(spawn).toHaveBeenCalledTimes(1);
    });
    await runtime.stop();
    runtime = start();
    expect(await runtime.admitPrAlert(event, () => true)).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(readPendingSendBatches(config.dataDir).size).toBe(0);
    expect(readPendingSpawnWork(config.dataDir).size).toBe(0);
    if (missingOwner) {
      expect(readGitHubSourceSnapshot(config.dataDir, "api", "checks", owner.id)).toBeNull();
    }
    expect(restore).toHaveBeenCalledTimes(
      discarded || missingOwner || scenario === "working" || nativeDelivery
        ? 0
        : scenario === "exhausted"
          ? 8
          : lookupDuringRestore
            ? 2
            : writerHolds + 1,
    );
    expect(deliver).toHaveBeenCalledTimes(
      orphan || discarded || missingOwner
        ? 0
        : enterExhausted
          ? DELIVERY_MAX_ATTEMPTS
          : nativeDelivery || claimChanged || heldBeforePaste
            ? 2
            : 1,
    );
    if (crossRoute || newUnarchivedEpisode)
      expect(deliver.mock.calls[0]?.[1]).toContain("Current behind episode");
    if (scenario === "submitting-then-newer")
      expect(deliver.mock.calls[0]?.[1]).toContain("Current conflict episode");
    expect(spawn).toHaveBeenCalledTimes(orphan ? 1 : 0);
    if ((missingOwner && !orphan) || unarchived) {
      expect(
        logSpurEventUncollapsedMock.mock.calls.some(
          ([, entry]) => entry.event === "github:pr_alert_orphaned",
        ),
      ).toBe(false);
    }
    if (orphan && scenario !== "exhausted") {
      const reason = missingOwner ? "owner_session_missing" : "owner_unrestorable";
      expect(spawn).toHaveBeenCalledWith(
        { project: "api", prompt: `Recover ${pr.url} for ${owner.id}: ${reason}` },
        { triggerBirthKey: expect.any(String) },
      );
    }
    if (
      orphan ||
      scenario === "unknown" ||
      scenario === "started-before-restart" ||
      scenario === "malformed-phase" ||
      scenario === "submitting-owner-missing" ||
      scenario === "submitting-then-newer" ||
      scenario === "missing-owner-lookup-race"
    ) {
      const diagnostic = orphan ? "github:pr_alert_orphaned" : "trigger.send.unknown";
      const incidents = logSpurEventUncollapsedMock.mock.calls.filter(
        ([, entry]) => entry.event === diagnostic,
      );
      expect(incidents).toHaveLength(1);
      expect(incidents[0]?.[1]).toMatchObject({ details: { incidentId: event.occurrenceId } });
    }
    if (scenario === "ack-then-error") {
      expect(
        logSpurEventMock.mock.calls.filter(([, entry]) => entry.event === "trigger.send.delivered"),
      ).toHaveLength(1);
      expect(
        logSpurEventUncollapsedMock.mock.calls.some(
          ([, entry]) => entry.event === "trigger.send.unknown",
        ),
      ).toBe(false);
    }
    if (enterRejected || lookupDuringRestore || lookupInitiallyBlocked || writerHolds > 0) {
      expect(
        logSpurEventUncollapsedMock.mock.calls.some(
          ([, entry]) =>
            entry.event === "trigger.send.unknown" || entry.event === "github:pr_alert_orphaned",
        ),
      ).toBe(false);
    }
  } finally {
    await runtime.stop();
    autoPing.dispose();
    service.dispose();
  }
});
