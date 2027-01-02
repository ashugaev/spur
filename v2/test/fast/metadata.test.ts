import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import type * as NodeFs from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  archiveSessions,
  decodeTaskDispatchEnvelope,
  inspectTaskDispatchSession,
  listArchivedSessions,
  listTelegramTopicSessionIds,
  listUnboundManagedTelegramTopics,
  recordManagedTelegramTopic,
  forgetManagedTelegramTopic,
  readArchivedSession,
  readTelegramTopicGcClock,
  writeTelegramTopicGcClock,
  readTelegramTopicGcFailures,
  readTelegramAllocation,
  writeTelegramAllocation,
  deleteTelegramAllocation,
  writeTelegramTopicGcFailures,
  deletePendingSendBatch,
  deletePendingSendBatchConditional,
  deleteTelegramReplyTarget,
  deleteTelegramSourceStateForSession,
  deleteWorkItemLifecycle,
  hasPendingTelegramSend,
  pendingTriggerSendWorkIds,
  publishTaskDispatchSession,
  listSessions,
  clearGitHubPollDisabledSession,
  listGitHubPollDisabledEntries,
  listGitHubPollDisabledSourceIds,
  markGitHubPollDisabledChecked,
  readCommentSeenRegistry,
  readIgnoredGitHubFeedback,
  recordIgnoredGitHubFeedback,
  listIgnoredGitHubFeedbackSessions,
  deleteIgnoredGitHubFeedback,
  readGitHubPollDisabled,
  recordGitHubPollDisabledSession,
  writeGitHubPollDisabled,
  readPendingSendBatches,
  readPendingSendBatch,
  readReviewSourceSnapshot,
  writeReviewSourceSnapshot,
  readTelegramBindings,
  retireTelegramLegacyState,
  retireTelegramRequestChoices,
  retireTelegramSessionChoices,
  readTelegramLastUpdateId,
  readTelegramChoices,
  readTelegramReplyTarget,
  readWorkItemLifecycles,
  readPendingSpawnWork,
  writePendingSpawnWork,
  deletePendingSpawnWork,
  readSession,
  sessionFilePath,
  readWorkItemRegistry,
  recordCommentSeen,
  recordPendingSendBatch,
  recordWorkItem,
  recordWorkItemLifecycle,
  findTelegramChoice,
  findTelegramMessageQuestion,
  findTelegramMessageSession,
  findTelegramQuestionMessages,
  recordTelegramMessages,
  takeTelegramChoice,
  writeTelegramOffer,
  commitTelegramOffer,
  writeTelegramBindings,
  writeTelegramReplyTarget,
  writeSession,
  observeSessionWrites,
  updatePendingSendBatchConditional,
} from "../../src/metadata.js";
import { appendEventLog, readEventLog } from "../../src/event-log.js";
import { SessionRecordBusyError, withSessionRecordLock } from "../../src/session-record-lock.js";
import type {
  DurableSpawnIntent,
  FinalQuestionAnswerBinding,
  PersistedPendingBatch,
  PersistedSpawnWork,
  SessionRecord,
  SubmitAckBaseline,
  TaskDispatchReceipt,
  TelegramChoice,
  WorkItemLifecycleRecord,
} from "../../src/types.js";
import { createTempDir } from "../helpers/common.js";

const dispatchIo = vi.hoisted(() => ({
  observe: undefined as ((action: "rename" | "sync", path: string) => void) | undefined,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFs>();
  const openPaths = new Map<number, string>();
  return {
    ...actual,
    renameSync: ((oldPath, newPath) => {
      actual.renameSync(oldPath, newPath);
      if (typeof newPath === "string") dispatchIo.observe?.("rename", newPath);
    }) satisfies typeof actual.renameSync,
    openSync: ((path, flags, mode) => {
      const fd = actual.openSync(path, flags, mode);
      if (dispatchIo.observe && typeof path === "string") openPaths.set(fd, path);
      return fd;
    }) satisfies typeof actual.openSync,
    closeSync: ((fd) => {
      openPaths.delete(fd);
      actual.closeSync(fd);
    }) satisfies typeof actual.closeSync,
    fsyncSync: ((fd) => {
      const path = openPaths.get(fd);
      if (path) dispatchIo.observe?.("sync", path);
      actual.fsyncSync(fd);
    }) satisfies typeof actual.fsyncSync,
  };
});

const tempDirs: string[] = [];

describe("runtime recovery metadata", () => {
  const at = "2026-03-18T10:00:00.000Z";
  function record(recovery: unknown): SessionRecord {
    return {
      id: "api-1",
      project: "api",
      agent: "claude",
      agentLaunchId: "launch-1",
      prompt: "hello",
      branch: "api-1",
      worktree: true,
      worktreePath: "/tmp/worktree",
      tmuxSession: "api-1",
      launchCommand: "claude",
      status: "stopped",
      stopReason: "runtime_lost",
      createdAt: at,
      updatedAt: at,
      runtimeRecovery: recovery,
    } as SessionRecord;
  }
  it.each([
    { lostAt: at, lostLaunchId: "launch-1", attempts: 0 },
    { lostAt: at, lostLaunchId: "launch-1", attempts: 1, lastAttemptAt: at, contextSentAt: at },
    { lostAt: at, lostLaunchId: "launch-1", attempts: 0, lastAttemptAt: at, refundedAt: at },
    {
      lostAt: at,
      lostLaunchId: "launch-1",
      attempts: 1,
      lastAttemptAt: at,
      contextSentAt: at,
      refundedAt: at,
    },
  ])("retains complete attempt/refund ledger %#", async (runtimeRecovery) => {
    const dir = await newDataDir();
    writeSession(dir, record(runtimeRecovery));
    expect(readSession(dir, "api-1")?.runtimeRecovery).toEqual(runtimeRecovery);
  });
  it.each([
    { lostAt: at, attempts: 1 },
    { lostAt: at, attempts: 1, lastAttemptAt: at },
    { lostAt: at, attempts: 1, contextSentAt: at },
    { lostAt: at, attempts: 0, lastAttemptAt: at },
    { lostAt: at, attempts: 0, refundedAt: at },
    { lostAt: at, attempts: 0, exhaustedAt: at },
    { lostAt: "bad", attempts: 0 },
    { lostAt: at, attempts: 4 },
    { lostAt: at, attempts: -1 },
    { lostAt: at, attempts: 0, lostLaunchId: "" },
  ])(
    "drops partial or malformed episode without inventing budget or prompt authority %#",
    async (runtimeRecovery) => {
      const dir = await newDataDir();
      writeSession(dir, record(runtimeRecovery));
      const normalized = readSession(dir, "api-1");
      expect(normalized?.runtimeRecovery).toBeUndefined();
      const { runtimeRecoveryVerdict } = await import("../../src/runtime-recovery.js");
      expect(
        runtimeRecoveryVerdict(normalized!, {
          nowMs: Date.parse(at),
          daemonStartedAtMs: Date.parse(at),
          workspacePresent: true,
          blockingError: false,
        }),
      ).toBe("ineligible");
    },
  );
});

it("reconciles positive topic creation evidence against all durable bindings", async () => {
  const dataDir = await newDataDir();
  const topic = {
    projectId: "api",
    sourceId: "tg",
    sessionId: "api-1",
    chatId: -123,
    messageThreadId: 22,
  };
  writeTelegramReplyTarget(dataDir, { ...topic, messageThreadId: 23 });
  recordManagedTelegramTopic(dataDir, topic);
  recordManagedTelegramTopic(dataDir, topic);
  expect(listUnboundManagedTelegramTopics(dataDir)).toEqual([topic]);

  writeTelegramBindings(dataDir, "reply-targets", "tg", [topic]);
  expect(listUnboundManagedTelegramTopics(dataDir)).toEqual([]);
  writeTelegramBindings(dataDir, "reply-targets", "tg", []);
  const replyHistory = join(dataDir, "source-state", "telegram-reply-targets");
  writeFileSync(join(replyHistory, "api-old.json"), "{");
  writeFileSync(join(replyHistory, "api-null.json"), "null");
  expect(listUnboundManagedTelegramTopics(dataDir)).toEqual([topic]);
  const legacy = join(dataDir, "source-state", "telegram", "reply-targets");
  writeFileSync(join(legacy, "old-source.json"), "{");
  expect(() => listUnboundManagedTelegramTopics(dataDir)).toThrow(
    "Invalid Telegram binding state in reply-targets/old-source.json",
  );
  writeFileSync(join(legacy, "old-source.json"), "null");
  expect(() => listUnboundManagedTelegramTopics(dataDir)).toThrow("Invalid Telegram binding state");
  writeFileSync(join(legacy, "old-source.json"), JSON.stringify({ bindings: [topic, {}] }));
  expect(() => listUnboundManagedTelegramTopics(dataDir)).toThrow("Invalid Telegram binding state");
  writeTelegramBindings(dataDir, "reply-targets", "old-source", []);

  writeTelegramBindings(dataDir, "former-project", "former-source", [
    {
      chatId: topic.chatId,
      messageThreadId: topic.messageThreadId,
      sessionId: "another-session",
    },
  ]);
  expect(listUnboundManagedTelegramTopics(dataDir)).toEqual([]);
  writeFileSync(
    join(dataDir, "source-state", "telegram", "former-project", "former-source.json"),
    '{"bindings":[{}]}',
  );
  expect(() => listUnboundManagedTelegramTopics(dataDir)).toThrow("Invalid Telegram binding state");

  writeTelegramBindings(dataDir, "former-project", "former-source", []);
  forgetManagedTelegramTopic(dataDir, topic.chatId, topic.messageThreadId);
  forgetManagedTelegramTopic(dataDir, topic.chatId, topic.messageThreadId);
  expect(listUnboundManagedTelegramTopics(dataDir)).toEqual([]);
});

it("migrates legacy Telegram reply history without deleting a colliding binding file", async () => {
  const dataDir = await newDataDir();
  const target = {
    projectId: "api",
    sourceId: "tg",
    sessionId: "api-1",
    chatId: -123,
    messageThreadId: 22,
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const legacyDir = join(dataDir, "source-state", "telegram", "reply-targets");
  const path = join(legacyDir, "api-1.json");
  mkdirSync(legacyDir, { recursive: true });
  writeFileSync(path, JSON.stringify(target));
  recordManagedTelegramTopic(dataDir, target);
  expect(readTelegramReplyTarget(dataDir, target.sessionId)).toEqual(target);
  expect(listTelegramTopicSessionIds(dataDir, [])).toEqual(new Set([target.sessionId]));
  expect(listUnboundManagedTelegramTopics(dataDir)).toEqual([
    { projectId: "api", sourceId: "tg", sessionId: "api-1", chatId: -123, messageThreadId: 22 },
  ]);
  writeTelegramReplyTarget(dataDir, { ...target, topicName: "Updated", pendingTopicName: "Next" });
  expect(existsSync(path)).toBe(false);
  expect(readTelegramReplyTarget(dataDir, target.sessionId)).toMatchObject({
    topicName: "Updated",
    pendingTopicName: "Next",
  });
  writeFileSync(path, JSON.stringify(target));
  deleteTelegramReplyTarget(dataDir, target.sessionId);
  expect(readTelegramReplyTarget(dataDir, target.sessionId)).toBeNull();

  writeTelegramBindings(dataDir, "reply-targets", target.sessionId, [target]);
  writeTelegramReplyTarget(dataDir, target);
  deleteTelegramReplyTarget(dataDir, target.sessionId);
  expect(existsSync(path)).toBe(true);
  expect(listUnboundManagedTelegramTopics(dataDir)).toEqual([]);
});

it("rejects an unknown Telegram input owner during strict reconciliation", async () => {
  const dataDir = await newDataDir();
  writeFileSync(
    join(dataDir, "pending-send-batches.json"),
    JSON.stringify({
      records: [
        {
          queueKey: "key",
          projectId: "api",
          sourceId: "tg",
          triggerId: "send",
          batch: { kind: "telegram" },
        },
      ],
    }),
  );
  expect(() => hasPendingTelegramSend(dataDir, "api-1", { strict: true })).toThrow(
    "Unreadable pending send state",
  );
});

it("rejects duplicate pending keys that could hide a Telegram input owner", async () => {
  const dataDir = await newDataDir();
  const row = {
    queueKey: "key",
    projectId: "api",
    sourceId: "tg",
    triggerId: "send",
  };
  writeFileSync(
    join(dataDir, "pending-send-batches.json"),
    JSON.stringify({
      records: [
        { ...row, batch: { kind: "telegram", sessionId: "api-1" } },
        { ...row, batch: { kind: "telegram", sessionId: "api-2" } },
      ],
    }),
  );
  expect(() => hasPendingTelegramSend(dataDir, "api-1", { strict: true })).toThrow(
    "Unreadable pending send state",
  );
});

it("round-trips pending spawn ownership and rejects stale checkpoints and malformed births", async () => {
  const dataDir = await newDataDir();
  const work: PersistedSpawnWork = {
    workId: "work",
    revision: 0,
    projectId: "project",
    triggerId: "trigger",
    sourceId: "source",
    eventName: "cron:tick",
    occurrenceId: "event",
    routeFingerprint: "route",
    eventData: {},
    createdAt: new Date().toISOString(),
    nextBlockIndex: 0,
    failures: [],
    admissionDenials: 1,
    notBeforeAt: 10,
    blocks: [{ birthKey: "work:0", state: "pending" }],
  };
  expect(writePendingSpawnWork(dataDir, work)).toBe(true);
  expect(readPendingSpawnWork(dataDir).get("work")).toEqual(work);
  expect(writePendingSpawnWork(dataDir, { ...work, revision: 1 }, 0)).toBe(true);
  expect(writePendingSpawnWork(dataDir, work, 0)).toBe(false);
  expect(deletePendingSpawnWork(dataDir, "work", 0)).toBe(false);
  expect(deletePendingSpawnWork(dataDir, "work", 1)).toBe(true);
  writeFileSync(
    join(dataDir, "pending-spawn-work.json"),
    JSON.stringify([{ ...work, blocks: [{ birthKey: "foreign", state: "pending" }] }]),
  );
  expect(readPendingSpawnWork(dataDir).size).toBe(0);
  recordWorkItemLifecycle(dataDir, "project", "source", {
    externalId: "item",
    url: "https://example.com/item",
    number: 1,
    title: "task",
    repo: "repo",
    autoClose: false,
    createdAt: work.createdAt,
    state: "pending",
    spawnWorkId: "work",
  });
  expect(readWorkItemLifecycles(dataDir, "project", "source").get("item")).toMatchObject({
    state: "pending",
    spawnWorkId: "work",
  });
});

it("round-trips the pipeline stepNotLanded state", async () => {
  const dataDir = await newDataDir();
  const stepNotLanded = {
    attempts: 3,
    since: "2026-12-07T10:00:00.000Z",
    fingerprint: "abc123",
    signalAtMiss: true,
  };
  const session: SessionRecord = {
    id: "api-1",
    project: "api",
    agent: "claude",
    prompt: "ship the task",
    branch: "api-1",
    worktree: false,
    worktreePath: "/tmp/spur-worktrees/api/api-1",
    tmuxSession: "api-1",
    launchCommand: "claude",
    status: "running",
    createdAt: "2026-12-07T09:00:00.000Z",
    updatedAt: "2026-12-07T10:00:00.000Z",
    pipeline: { steps: ["research", "test"], nextStepIndex: 1, status: "running", stepNotLanded },
  };

  writeSession(dataDir, session);

  expect(readSession(dataDir, "api-1")?.pipeline?.stepNotLanded).toEqual(stepNotLanded);
  expect(listSessions(dataDir)[0]?.pipeline?.stepNotLanded).toEqual(stepNotLanded);
});

it("round-trips a leased auth binding's leaseUrl and still loads one without it", async () => {
  const dataDir = await newDataDir();
  const auth = {
    sessionId: "api-1",
    provider: "codex" as const,
    mode: "auto" as const,
    accountId: null,
    effectiveAccountId: "host-primary",
    generation: 1,
  };
  const session = (id: string, leaseUrl?: string): SessionRecord => ({
    id,
    project: "api",
    agent: "codex",
    prompt: "ship the task",
    branch: id,
    worktree: false,
    worktreePath: `/tmp/spur-worktrees/api/${id}`,
    tmuxSession: id,
    launchCommand: "codex",
    status: "running",
    createdAt: "2026-12-07T09:00:00.000Z",
    updatedAt: "2026-12-07T10:00:00.000Z",
    auth: { ...auth, sessionId: id, ...(leaseUrl ? { leaseUrl } : {}) },
  });

  writeSession(dataDir, session("api-1", "http://127.0.0.1:4320"));
  writeSession(dataDir, session("api-2"));

  expect(readSession(dataDir, "api-1")?.auth).toEqual({
    ...auth,
    leaseUrl: "http://127.0.0.1:4320",
  });
  expect(readSession(dataDir, "api-2")?.auth).toEqual({ ...auth, sessionId: "api-2" });
});

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function newDataDir(): Promise<string> {
  const dir = await createTempDir("spur-meta-");
  tempDirs.push(dir);
  return dir;
}

describe("final question answer metadata", () => {
  function fixture(dataDir: string): {
    session: SessionRecord;
    binding: FinalQuestionAnswerBinding;
  } {
    const session: SessionRecord = {
      id: "api-1",
      project: "api",
      agent: "claude",
      agentLaunchId: "launch-a",
      agentSessionId: "native-a",
      workspaceId: "api-1",
      prompt: "answer questions",
      branch: "feature/answers",
      worktree: true,
      worktreePath: join(dataDir, "workspace"),
      tmuxSession: "fixture-pane",
      launchCommand: "claude",
      status: "running",
      createdAt: "2026-03-18T10:00:00.000Z",
      updatedAt: "2026-03-18T10:00:00.000Z",
    };
    const binding: FinalQuestionAnswerBinding = {
      message: "Answers to your questions:\n1. Pick?\nb, a",
      requestId: "request-a",
      revision: 409,
      owner: {
        id: session.id,
        agent: session.agent,
        agentLaunchId: "launch-a",
        agentSessionId: "native-a",
        workspaceId: "api-1",
        tmuxSession: session.tmuxSession,
        launchCommand: session.launchCommand,
        worktreePath: session.worktreePath,
        project: session.project,
      },
    };
    return { session, binding };
  }

  it.each(["legacy", "captured", "unproved restore"] as const)(
    "round-trips a private input receipt beside identical failure history (%s)",
    async (mode) => {
      const dataDir = await newDataDir();
      const { session } = fixture(dataDir);
      const submitInputReceipt = {
        message: "repeated prompt",
        at: session.updatedAt,
        ...(mode === "legacy" ? {} : { matchingFailedAt: session.createdAt }),
        ...(mode === "unproved restore" ? { restoreGenerationUnknown: true as const } : {}),
      };
      const submitFailedMessage = { message: submitInputReceipt.message, at: session.createdAt };
      writeSession(dataDir, {
        ...session,
        submitUnconfirmedAt: submitInputReceipt.at,
        submitInputReceipt,
        submitFailedMessage,
      });
      const restored = readSession(dataDir, session.id);
      expect(restored?.submitInputReceipt).toEqual(submitInputReceipt);
      expect(restored?.submitFailedMessage).toEqual(submitFailedMessage);
      expect(restored?.submitUnconfirmedAt).toBe(submitInputReceipt.at);
      expect(restored?.queuedMessageTyped).toBeUndefined();
    },
  );

  it("keeps durable held-send stamps after the matching queue binding drains", async () => {
    const dataDir = await newDataDir();
    const { session } = fixture(dataDir);
    writeSession(dataDir, session);
    expect(readSession(dataDir, session.id)?.heldSendStamps).toBeUndefined();

    const heldSendStamps = [{ keyDigest: "1".repeat(64), messageDigest: "2".repeat(64) }];
    const queuedMessages = {
      messages: ["review receipt"],
      awaitingPrompt: false,
      consentHeld: ["review receipt"],
    };
    writeSession(dataDir, { ...session, heldSendStamps, queuedMessages });
    expect(readSession(dataDir, session.id)).toMatchObject({ queuedMessages, heldSendStamps });
    writeSession(dataDir, { ...session, heldSendStamps });
    expect(readSession(dataDir, session.id)?.queuedMessages).toBeUndefined();
    expect(readSession(dataDir, session.id)?.heldSendStamps).toEqual(heldSendStamps);

    writeSession(dataDir, { ...session, heldSendStamps: [...heldSendStamps, ...heldSendStamps] });
    expect(readSession(dataDir, session.id)?.heldSendStamps).toBeNull();
  });

  it("round-trips final-answer fences through queue, typed, failed and retry records", async () => {
    const dataDir = await newDataDir();
    const { session, binding } = fixture(dataDir);
    const queued: SessionRecord & {
      queuedMessages: NonNullable<SessionRecord["queuedMessages"]>;
    } = {
      ...session,
      taskStatusRevision: 410,
      queuedMessages: { messages: [binding.message], awaitingPrompt: false },
      finalQuestionAnswers: [binding],
    };
    writeSession(dataDir, queued);
    expect(readSession(dataDir, session.id)?.finalQuestionAnswers).toEqual([binding]);
    const { queuedMessages: _queue, ...base } = queued;
    const typed: SessionRecord = {
      ...base,
      queuedMessageTyped: {
        message: binding.message,
        typedAt: session.updatedAt,
        ackBaseline: { agent: "claude", file: join(dataDir, "turn.jsonl"), size: 0 },
      },
      submitUnconfirmedAt: session.updatedAt,
    };
    writeSession(dataDir, typed);
    expect(readSession(dataDir, session.id)).toMatchObject({
      finalQuestionAnswers: [binding],
      queuedMessageTyped: typed.queuedMessageTyped,
    });
    const { queuedMessageTyped: _typed, submitUnconfirmedAt: _hold, ...failedBase } = typed;
    writeSession(dataDir, {
      ...failedBase,
      submitFailedMessage: { message: binding.message, at: session.updatedAt },
    });
    expect(readSession(dataDir, session.id)).toMatchObject({
      finalQuestionAnswers: [binding],
      submitFailedMessage: { message: binding.message },
    });
    writeSession(dataDir, queued);
    expect(readSession(dataDir, session.id)?.finalQuestionAnswers).toEqual([binding]);
    // Acceptance metadata is absent on legacy ordinary entries.
    writeSession(dataDir, { ...session, queuedMessages: queued.queuedMessages });
    expect(readSession(dataDir, session.id)?.finalQuestionAnswers).toBeUndefined();
  });

  it.each([
    { metadata: null },
    { metadata: [] },
    { metadata: {} },
    { metadata: [null] },
    { metadata: [{ message: "answers" }] },
  ])("retains malformed final-answer metadata fail-closed: %j", async ({ metadata }) => {
    const dataDir = await newDataDir();
    const { session, binding } = fixture(dataDir);
    writeRawSession(dataDir, session.id, {
      ...session,
      queuedMessages: { messages: [binding.message], awaitingPrompt: false },
      finalQuestionAnswers: metadata,
    });
    const stored = readSession(dataDir, session.id);
    expect(stored?.queuedMessages?.messages).toEqual([binding.message]);
    expect(stored?.finalQuestionAnswers).toBeNull();
    if (!stored) throw new Error("missing fixture session");
    writeSession(dataDir, stored);
    expect(readSession(dataDir, session.id)?.finalQuestionAnswers).toBeNull();
  });

  it.each(["exact", "missing-message", "invalid-time", "invalid"] as const)(
    "retains bound input custody evidence through disk normalization: %s",
    async (state) => {
      const dataDir = await newDataDir();
      const { session, binding } = fixture(dataDir);
      const at = session.updatedAt;
      const receipt = { message: binding.message, at };
      writeRawSession(dataDir, session.id, {
        ...session,
        finalQuestionAnswers: [binding],
        queuedMessages: { messages: [binding.message], awaitingPrompt: true },
        submitUnconfirmedAt: at,
        submitInputReceipt:
          state === "invalid"
            ? []
            : state === "missing-message"
              ? { at }
              : state === "invalid-time"
                ? { ...receipt, at: "not a time" }
                : receipt,
      });
      const stored = readSession(dataDir, session.id);
      if (!stored) throw new Error("missing fixture session");
      const expected = state === "exact" ? receipt : null;
      expect(stored.submitInputReceipt).toEqual(expected);
      writeSession(dataDir, stored);
      expect(readSession(dataDir, session.id)?.submitInputReceipt).toEqual(expected);
    },
  );

  it("rejects duplicate content keys and malformed owner generations without dropping queued text", async () => {
    const dataDir = await newDataDir();
    const { session, binding } = fixture(dataDir);
    for (const bindings of [
      [binding, binding],
      [{ ...binding, owner: { ...binding.owner, agentLaunchId: "" } }],
    ]) {
      const path = writeRawSession(dataDir, session.id, {
        ...session,
        queuedMessages: { messages: [binding.message], awaitingPrompt: true },
        finalQuestionAnswers: bindings,
      });
      // Invalidate the stat-gated reader without mutating any shared fixture.
      const stamp = statSync(path).mtimeMs + 1_000;
      utimesSync(path, stamp / 1_000, stamp / 1_000);
      expect(readSession(dataDir, session.id)?.finalQuestionAnswers).toBeNull();
      expect(readSession(dataDir, session.id)?.queuedMessages?.messages).toEqual([binding.message]);
    }
  });
});

describe("Telegram allocation journal", () => {
  it("retains UNKNOWN across reads and indexes journal-only sessions for cleanup", async () => {
    const dataDir = await newDataDir();
    const allocation = {
      sessionId: "shp-1",
      attemptId: "attempt",
      phase: "unknown" as const,
      route: {
        projectId: "registered",
        sourceId: "bot",
        chatId: -1001,
        credentialHash: "a".repeat(64),
        provenance: "default" as const,
      },
    };
    writeTelegramAllocation(dataDir, allocation);
    expect(readTelegramAllocation(dataDir, "shp-1")).toEqual(allocation);
    expect(listTelegramTopicSessionIds(dataDir, [])).toContain("shp-1");
    const path = join(dataDir, "source-state", "telegram-topic-allocations", "shp-1.json");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    writeFileSync(path, "{broken");
    expect(() => readTelegramAllocation(dataDir, "shp-1")).toThrow("reconcile retained attempt");
    deleteTelegramAllocation(dataDir, "shp-1");
    expect(readTelegramAllocation(dataDir, "shp-1")).toBeNull();
  });

  const route = {
    projectId: "registered",
    sourceId: "bot",
    chatId: -1001,
    credentialHash: "a".repeat(64),
    provenance: "default" as const,
  };

  it("round-trips fallbackNotices for unknown and creating journals", async () => {
    const dataDir = await newDataDir();
    for (const phase of ["unknown", "creating"] as const) {
      const allocation = {
        sessionId: `shp-${phase}`,
        attemptId: "attempt",
        phase,
        route,
        fallbackNotices: ["q:req-1:0", "menu:req-2"],
      };
      writeTelegramAllocation(dataDir, allocation);
      expect(readTelegramAllocation(dataDir, allocation.sessionId)).toEqual(allocation);
    }
  });

  it("rejects a journal whose fallbackNotices holds a non-string entry", async () => {
    const dataDir = await newDataDir();
    writeTelegramAllocation(dataDir, {
      sessionId: "shp-bad",
      attemptId: "attempt",
      phase: "unknown",
      route,
      fallbackNotices: ["ok", 7 as unknown as string],
    });
    expect(() => readTelegramAllocation(dataDir, "shp-bad")).toThrow("Invalid Telegram allocation");
  });
});

describe("work-item registry", () => {
  it("round-trips PR alert rollback source observation IDs and rejects malformed IDs", async () => {
    const dataDir = await newDataDir();
    const snapshot = { prNumber: 42, signals: new Map(), ownerRollbackId: "api-failed" };
    writeReviewSourceSnapshot(dataDir, "github", "api", "pr-watch", "api-1", snapshot);
    expect(readReviewSourceSnapshot(dataDir, "github", "api", "pr-watch", "api-1")).toEqual(
      snapshot,
    );
    writeReviewSourceSnapshot(dataDir, "github", "api", "pr-watch", "api-1", {
      ...snapshot,
      ownerRollbackId: "",
    });
    expect(() => readReviewSourceSnapshot(dataDir, "github", "api", "pr-watch", "api-1")).toThrow(
      "Invalid PR alert rollback identifier",
    );
  });

  it("round-trips the label event baseline flag", async () => {
    const dataDir = await newDataDir();
    const snapshot = {
      prNumber: 42,
      signals: new Map(),
      labelEventsBaselined: "https://github.com/acme/api/pull/42",
    };
    writeReviewSourceSnapshot(dataDir, "github", "api", "pr-watch", "api-1", snapshot);
    expect(readReviewSourceSnapshot(dataDir, "github", "api", "pr-watch", "api-1")).toEqual(
      snapshot,
    );
    writeReviewSourceSnapshot(dataDir, "github", "api", "pr-watch", "api-1", {
      prNumber: 42,
      signals: new Map(),
    });
    expect(
      readReviewSourceSnapshot(dataDir, "github", "api", "pr-watch", "api-1")?.labelEventsBaselined,
    ).toBeUndefined();
  });

  it("round-trips the gated baseline and persists the owned-once marker only as the literal true", async () => {
    const dataDir = await newDataDir();
    const conflict = {
      key: "merge_conflict",
      kind: "merge_conflict" as const,
      text: "conflict",
      revision: "h1:b1",
    };
    const snapshot = {
      prNumber: 42,
      signals: new Map(),
      gatedBaseline: new Map([[conflict.key, conflict]]),
      gatedBaselineIdentity: "github.com/acme/api#42",
      gatedOwnedOnce: true as const,
    };
    writeReviewSourceSnapshot(dataDir, "github", "api", "pr-watch", "api-1", snapshot);
    expect(readReviewSourceSnapshot(dataDir, "github", "api", "pr-watch", "api-1")).toEqual(
      snapshot,
    );
    writeReviewSourceSnapshot(dataDir, "github", "api", "pr-watch", "api-1", {
      prNumber: 42,
      signals: new Map(),
      gatedBaseline: new Map(),
    });
    const empty = readReviewSourceSnapshot(dataDir, "github", "api", "pr-watch", "api-1");
    expect(empty?.gatedBaseline).toEqual(new Map());
    expect(empty?.gatedOwnedOnce).toBeUndefined();
    for (const value of [false, "true", 1]) {
      writeReviewSourceSnapshot(dataDir, "github", "api", "pr-watch", "api-1", {
        prNumber: 42,
        signals: new Map(),
        gatedOwnedOnce: value as unknown as true,
      });
      const read = readReviewSourceSnapshot(dataDir, "github", "api", "pr-watch", "api-1");
      expect(read?.gatedOwnedOnce).toBeUndefined();
      expect(read?.gatedBaseline).toBeUndefined();
    }
    for (const value of ["", 7]) {
      writeReviewSourceSnapshot(dataDir, "github", "api", "pr-watch", "api-1", {
        prNumber: 42,
        signals: new Map(),
        gatedBaselineIdentity: value as unknown as string,
      });
      expect(
        readReviewSourceSnapshot(dataDir, "github", "api", "pr-watch", "api-1")
          ?.gatedBaselineIdentity,
      ).toBeUndefined();
    }
  });

  it("round-trips confirmed conflict clear IDs and rejects malformed IDs", async () => {
    const dataDir = await newDataDir();
    const snapshot = {
      prNumber: 42,
      signals: new Map(),
      mergeConflictClearId: "12345678-1234-1234-1234-123456789012",
    };
    writeReviewSourceSnapshot(dataDir, "github", "api", "pr-watch", "api-1", snapshot);
    expect(readReviewSourceSnapshot(dataDir, "github", "api", "pr-watch", "api-1")).toEqual(
      snapshot,
    );
    writeReviewSourceSnapshot(dataDir, "github", "api", "pr-watch", "api-1", {
      ...snapshot,
      mergeConflictClearId: "bad",
    });
    expect(() => readReviewSourceSnapshot(dataDir, "github", "api", "pr-watch", "api-1")).toThrow(
      "Invalid merge-conflict clear identifier",
    );
  });
  it("round-trips recorded ids", async () => {
    const dataDir = await newDataDir();
    recordWorkItem(dataDir, "api", "pr-watch", "acme/api#1");
    recordWorkItem(dataDir, "api", "pr-watch", "acme/api#2");
    const ids = readWorkItemRegistry(dataDir, "api", "pr-watch");
    expect(ids.has("acme/api#1")).toBe(true);
    expect(ids.has("acme/api#2")).toBe(true);
    expect(ids.size).toBe(2);
  });

  it("returns an empty set when the registry file is missing", async () => {
    const dataDir = await newDataDir();
    const ids = readWorkItemRegistry(dataDir, "api", "pr-watch");
    expect(ids.size).toBe(0);
  });

  it("returns an empty set when the registry file is corrupt", async () => {
    const dataDir = await newDataDir();
    const dir = join(dataDir, "source-state", "github-work-items", "api");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "pr-watch.json"), "{ not json", "utf8");
    const ids = readWorkItemRegistry(dataDir, "api", "pr-watch");
    expect(ids.size).toBe(0);
  });

  it("ignores duplicate records", async () => {
    const dataDir = await newDataDir();
    recordWorkItem(dataDir, "api", "pr-watch", "acme/api#1");
    recordWorkItem(dataDir, "api", "pr-watch", "acme/api#1");
    const ids = readWorkItemRegistry(dataDir, "api", "pr-watch");
    expect(ids.size).toBe(1);
  });
});

describe("comment-seen registry", () => {
  it("returns an empty set when the registry file is missing", async () => {
    const dataDir = await newDataDir();
    const ids = readCommentSeenRegistry(dataDir, "api", "pr-watch");
    expect(ids.size).toBe(0);
  });

  it("round-trips recorded ids", async () => {
    const dataDir = await newDataDir();
    recordCommentSeen(dataDir, "api", "pr-watch", ["101", "102"]);
    const ids = readCommentSeenRegistry(dataDir, "api", "pr-watch");
    expect(ids.has("101")).toBe(true);
    expect(ids.has("102")).toBe(true);
    expect(ids.size).toBe(2);
  });

  it("is idempotent when re-recording known ids", async () => {
    const dataDir = await newDataDir();
    recordCommentSeen(dataDir, "api", "pr-watch", ["101"]);
    recordCommentSeen(dataDir, "api", "pr-watch", ["101"]);
    recordCommentSeen(dataDir, "api", "pr-watch", ["101", "102"]);
    const ids = readCommentSeenRegistry(dataDir, "api", "pr-watch");
    expect(ids.size).toBe(2);
    expect(ids.has("101")).toBe(true);
    expect(ids.has("102")).toBe(true);
  });
});

describe("ignored GitHub feedback", () => {
  it("persists per session and PR, then removes orphaned state without a snapshot", async () => {
    const dataDir = await newDataDir();
    recordIgnoredGitHubFeedback(dataDir, "api", "watch", "a", 42, ["comment:1"]);
    recordIgnoredGitHubFeedback(dataDir, "api", "watch", "b", 42, ["comment:2"]);
    expect([...readIgnoredGitHubFeedback(dataDir, "api", "watch", "a", 42)]).toEqual(["comment:1"]);
    expect([...readIgnoredGitHubFeedback(dataDir, "api", "watch", "b", 42)]).toEqual(["comment:2"]);
    expect([...readIgnoredGitHubFeedback(dataDir, "api", "watch", "a", 43)]).toEqual([]);
    recordIgnoredGitHubFeedback(dataDir, "api", "watch", "a", 43, ["comment:3"]);
    expect([...readIgnoredGitHubFeedback(dataDir, "api", "watch", "a", 43)]).toEqual(["comment:3"]);
    expect(listIgnoredGitHubFeedbackSessions(dataDir, "api", "watch").sort()).toEqual(["a", "b"]);
    deleteIgnoredGitHubFeedback(dataDir, "api", "watch", "a");
    expect(listIgnoredGitHubFeedbackSessions(dataDir, "api", "watch")).toEqual(["b"]);
  });

  it("fails closed on malformed present metadata without rewriting bytes", async () => {
    const dataDir = await newDataDir();
    const dir = join(dataDir, "source-state", "github-ignored-feedback", "api", "watch");
    await mkdir(dir, { recursive: true });
    const path = join(dir, "a.json");
    for (const body of ["{bad", '{"prNumber":0,"ids":[]}', '{"prNumber":42,"ids":[3]}']) {
      await writeFile(path, body, "utf8");
      expect(() => readIgnoredGitHubFeedback(dataDir, "api", "watch", "a", 42)).toThrow();
      expect(() =>
        recordIgnoredGitHubFeedback(dataDir, "api", "watch", "a", 42, ["comment:3"]),
      ).toThrow();
      expect(readFileSync(path, "utf8")).toBe(body);
    }
  });
});

describe("github poll-disabled registry", () => {
  it("returns an empty map when the registry file is missing", async () => {
    const dataDir = await newDataDir();
    const entries = readGitHubPollDisabled(dataDir, "api", "pr-watch");
    expect(entries.size).toBe(0);
  });

  it("returns an empty map when the registry file is corrupt", async () => {
    const dataDir = await newDataDir();
    const dir = join(dataDir, "source-state", "github-poll-disabled", "api");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "pr-watch.json"), "{ not json", "utf8");
    const entries = readGitHubPollDisabled(dataDir, "api", "pr-watch");
    expect(entries.size).toBe(0);
  });

  it("drops non-numeric and non-integer values", async () => {
    const dataDir = await newDataDir();
    const dir = join(dataDir, "source-state", "github-poll-disabled", "api");
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "pr-watch.json"),
      JSON.stringify({ "api-a1b2": 42, "api-c3d4": "42", "api-e5f6": 42.5, "api-g7h8": -1 }),
      "utf8",
    );
    const entries = readGitHubPollDisabled(dataDir, "api", "pr-watch");
    expect(entries.size).toBe(1);
    expect(entries.get("api-a1b2")).toEqual({ prNumber: 42, disabledAtMs: 0, lastCheckedAtMs: 0 });
  });

  // A9: a legacy bare-number entry (the shape this branch wrote before the
  // recheck window landed) is honored and probes immediately.
  it("reads a legacy numeric poll-disabled entry as a zero-timestamp entry", async () => {
    const dataDir = await newDataDir();
    const dir = join(dataDir, "source-state", "github-poll-disabled", "api");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "pr-watch.json"), JSON.stringify({ "api-a1b2": 42 }), "utf8");
    const entries = readGitHubPollDisabled(dataDir, "api", "pr-watch");
    expect(entries.get("api-a1b2")).toEqual({ prNumber: 42, disabledAtMs: 0, lastCheckedAtMs: 0 });
  });

  it("round-trips a recorded session", async () => {
    const dataDir = await newDataDir();
    recordGitHubPollDisabledSession(dataDir, "api", "pr-watch", "api-a1b2", 42, 1000);
    const entries = readGitHubPollDisabled(dataDir, "api", "pr-watch");
    expect(entries.get("api-a1b2")).toEqual({
      prNumber: 42,
      disabledAtMs: 1000,
      lastCheckedAtMs: 1000,
    });
  });

  it("preserves disabledAtMs and lastCheckedAtMs when re-recording the same prNumber", async () => {
    const dataDir = await newDataDir();
    recordGitHubPollDisabledSession(dataDir, "api", "pr-watch", "api-a1b2", 42, 1000);
    recordGitHubPollDisabledSession(dataDir, "api", "pr-watch", "api-a1b2", 42, 9999);
    const entries = readGitHubPollDisabled(dataDir, "api", "pr-watch");
    expect(entries.get("api-a1b2")).toEqual({
      prNumber: 42,
      disabledAtMs: 1000,
      lastCheckedAtMs: 1000,
    });
  });

  it("an empty map removes the registry file", async () => {
    const dataDir = await newDataDir();
    recordGitHubPollDisabledSession(dataDir, "api", "pr-watch", "api-a1b2", 42, 1000);
    writeGitHubPollDisabled(dataDir, "api", "pr-watch", new Map());
    const path = join(dataDir, "source-state", "github-poll-disabled", "api", "pr-watch.json");
    expect(existsSync(path)).toBe(false);
  });

  it("clear returns the prNumber then null on repeat", async () => {
    const dataDir = await newDataDir();
    recordGitHubPollDisabledSession(dataDir, "api", "pr-watch", "api-a1b2", 42, 1000);
    expect(clearGitHubPollDisabledSession(dataDir, "api", "pr-watch", "api-a1b2")).toBe(42);
    expect(clearGitHubPollDisabledSession(dataDir, "api", "pr-watch", "api-a1b2")).toBeNull();
  });

  // A7 half: markGitHubPollDisabledChecked returns false and writes nothing for an
  // unknown session, so the caller's override keeps gating instead of dropping the
  // disable entirely.
  it("markGitHubPollDisabledChecked returns false and writes nothing for an unknown session", async () => {
    const dataDir = await newDataDir();
    const path = join(dataDir, "source-state", "github-poll-disabled", "api", "pr-watch.json");
    expect(markGitHubPollDisabledChecked(dataDir, "api", "pr-watch", "api-a1b2", 5000)).toBe(false);
    expect(existsSync(path)).toBe(false);
  });

  it("markGitHubPollDisabledChecked stamps lastCheckedAtMs and preserves disabledAtMs", async () => {
    const dataDir = await newDataDir();
    recordGitHubPollDisabledSession(dataDir, "api", "pr-watch", "api-a1b2", 42, 1000);
    expect(markGitHubPollDisabledChecked(dataDir, "api", "pr-watch", "api-a1b2", 5000)).toBe(true);
    const entries = readGitHubPollDisabled(dataDir, "api", "pr-watch");
    expect(entries.get("api-a1b2")).toEqual({
      prNumber: 42,
      disabledAtMs: 1000,
      lastCheckedAtMs: 5000,
    });
  });

  it("listGitHubPollDisabledSourceIds lists every registry file under a project", async () => {
    const dataDir = await newDataDir();
    recordGitHubPollDisabledSession(dataDir, "api", "pr-watch", "api-a1b2", 42, 1000);
    recordGitHubPollDisabledSession(dataDir, "api", "gone-source", "api-a1b2", 43, 1000);
    recordGitHubPollDisabledSession(dataDir, "web", "other", "web-1", 44, 1000);
    expect(listGitHubPollDisabledSourceIds(dataDir, "api").sort()).toEqual([
      "gone-source",
      "pr-watch",
    ]);
    expect(listGitHubPollDisabledSourceIds(dataDir, "missing")).toEqual([]);
  });

  it("listGitHubPollDisabledEntries walks every project/source and sorts by disabledAtMs", async () => {
    const dataDir = await newDataDir();
    recordGitHubPollDisabledSession(dataDir, "api", "pr-watch", "api-b", 7, 2000);
    recordGitHubPollDisabledSession(dataDir, "api", "pr-watch", "api-a", 8, 1000);
    recordGitHubPollDisabledSession(dataDir, "web", "issues", "web-c", 9, 3000);
    const entries = listGitHubPollDisabledEntries(dataDir);
    expect(entries).toEqual([
      {
        projectId: "api",
        sourceId: "pr-watch",
        sessionId: "api-a",
        prNumber: 8,
        disabledAtMs: 1000,
      },
      {
        projectId: "api",
        sourceId: "pr-watch",
        sessionId: "api-b",
        prNumber: 7,
        disabledAtMs: 2000,
      },
      { projectId: "web", sourceId: "issues", sessionId: "web-c", prNumber: 9, disabledAtMs: 3000 },
    ]);
  });

  it("listGitHubPollDisabledEntries returns an empty array when the root is missing", async () => {
    const dataDir = await newDataDir();
    expect(listGitHubPollDisabledEntries(dataDir)).toEqual([]);
  });
});

describe("work-item lifecycle registry", () => {
  const lifecycleBase = {
    externalId: "acme/api#7",
    url: "https://github.com/acme/api/pull/7",
    number: 7,
    title: "Review me",
    repo: "acme/api",
    createdAt: "2026-05-11T10:00:00.000Z",
  };
  it.each([
    [{}, true],
    [{ autoComplete: true }, true],
    [{ autoComplete: false }, false],
    [{ autoComplete: "false" }, true],
    [{ autoClose: true }, true],
    [{ autoClose: false }, false],
    [{ autoClose: true, autoComplete: true }, true],
    [{ autoClose: false, autoComplete: false }, false],
    [{ autoClose: false, autoComplete: true }, false],
    [{ autoClose: true, autoComplete: false }, false],
    [{ autoClose: "false", autoComplete: false }, false],
    [{ autoClose: false, autoComplete: "true" }, false],
    [{ autoClose: null, autoComplete: "false" }, true],
  ] as const)("decodes policy %j as %s without rewriting", async (policy, autoClose) => {
    const dataDir = await newDataDir();
    const dir = join(dataDir, "source-state", "work-item-lifecycle", "api");
    await mkdir(dir, { recursive: true });
    const path = join(dir, "pr-watch.json");
    const bytes = JSON.stringify({
      records: [{ ...lifecycleBase, sessionId: "api-a1b2", ...policy }],
    });
    await writeFile(path, bytes);
    expect(
      readWorkItemLifecycles(dataDir, "api", "pr-watch").get(lifecycleBase.externalId),
    ).toEqual({
      ...lifecycleBase,
      sessionId: "api-a1b2",
      state: "running",
      autoClose,
    });
    expect(readFileSync(path, "utf8")).toBe(bytes);
  });

  it("preserves false in every lifecycle state through record and delete for legacy readers", async () => {
    const dataDir = await newDataDir();
    const records: WorkItemLifecycleRecord[] = [
      {
        ...lifecycleBase,
        externalId: "pending",
        autoClose: false,
        state: "pending",
        spawnWorkId: "owned-work",
      },
      {
        ...lifecycleBase,
        externalId: "running",
        autoClose: false,
        state: "running",
        sessionId: "api-a1b2",
      },
      {
        ...lifecycleBase,
        externalId: "failed",
        autoClose: false,
        state: "failed",
        error: "spawn failed",
      },
      {
        ...lifecycleBase,
        externalId: "completed",
        autoClose: false,
        state: "completed",
        sessionId: "api-a1b2",
        completedAt: "2026-05-11T11:00:00.000Z",
      },
    ];
    const path = join(dataDir, "source-state", "work-item-lifecycle", "api", "pr-watch.json");
    const assertSurvivors = () => {
      expect([...readWorkItemLifecycles(dataDir, "api", "pr-watch").values()]).toEqual(
        [...records].sort((left, right) => left.externalId.localeCompare(right.externalId)),
      );
      const disk = JSON.parse(readFileSync(path, "utf8")) as {
        records: Array<{ externalId: string; autoComplete?: unknown; autoClose?: unknown }>;
      };
      expect(disk.records.every((record) => !Object.hasOwn(record, "autoClose"))).toBe(true);
      // Old binaries recognize only autoComplete and default absent/malformed values to true.
      const legacy = disk.records.map((record) => ({
        id: record.externalId,
        autoComplete: typeof record.autoComplete === "boolean" ? record.autoComplete : true,
      }));
      expect(legacy).toEqual(
        [...records]
          .sort((left, right) => left.externalId.localeCompare(right.externalId))
          .map((record) => ({ id: record.externalId, autoComplete: false })),
      );
    };
    for (const record of records) recordWorkItemLifecycle(dataDir, "api", "pr-watch", record);
    assertSurvivors();
    recordWorkItemLifecycle(dataDir, "api", "pr-watch", {
      ...lifecycleBase,
      autoClose: true,
      state: "pending",
    });
    deleteWorkItemLifecycle(dataDir, "api", "pr-watch", lifecycleBase.externalId);
    assertSurvivors();
  });

  it("round-trips lifecycle records", async () => {
    const dataDir = await newDataDir();
    recordWorkItemLifecycle(dataDir, "api", "pr-watch", {
      externalId: "acme/api#7",
      state: "running",
      sessionId: "api-a1b2",
      url: "https://github.com/acme/api/pull/7",
      number: 7,
      title: "Review me",
      repo: "acme/api",
      createdAt: "2026-05-11T10:00:00.000Z",
      autoClose: true,
    });

    expect(readWorkItemLifecycles(dataDir, "api", "pr-watch").get("acme/api#7")).toEqual({
      externalId: "acme/api#7",
      state: "running",
      sessionId: "api-a1b2",
      url: "https://github.com/acme/api/pull/7",
      number: 7,
      title: "Review me",
      repo: "acme/api",
      createdAt: "2026-05-11T10:00:00.000Z",
      autoClose: true,
    });
  });

  it("reads legacy lifecycle records as running auto-complete claims", async () => {
    const dataDir = await newDataDir();
    const dir = join(dataDir, "source-state", "work-item-lifecycle", "api");
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "pr-watch.json"),
      JSON.stringify(
        {
          records: [
            {
              externalId: "acme/api#7",
              sessionId: "api-a1b2",
              url: "https://github.com/acme/api/pull/7",
              number: 7,
              title: "Review me",
              repo: "acme/api",
              createdAt: "2026-05-11T10:00:00.000Z",
            },
          ],
        },
        null,
        2,
      ),
      "utf8",
    );

    expect(readWorkItemLifecycles(dataDir, "api", "pr-watch").get("acme/api#7")).toEqual({
      externalId: "acme/api#7",
      state: "running",
      sessionId: "api-a1b2",
      url: "https://github.com/acme/api/pull/7",
      number: 7,
      title: "Review me",
      repo: "acme/api",
      createdAt: "2026-05-11T10:00:00.000Z",
      autoClose: true,
    });
  });

  it("deletes lifecycle records", async () => {
    const dataDir = await newDataDir();
    recordWorkItemLifecycle(dataDir, "api", "pr-watch", {
      externalId: "acme/api#7",
      state: "running",
      sessionId: "api-a1b2",
      url: "https://github.com/acme/api/pull/7",
      number: 7,
      title: "Review me",
      repo: "acme/api",
      createdAt: "2026-05-11T10:00:00.000Z",
      autoClose: true,
    });

    deleteWorkItemLifecycle(dataDir, "api", "pr-watch", "acme/api#7");

    expect(readWorkItemLifecycles(dataDir, "api", "pr-watch").size).toBe(0);
  });
});

describe("telegram source state", () => {
  describe("pending Telegram offers", () => {
    const pending = (id: string) => choice({ token: id, offerId: id, sessionId: "api-pending" });

    it("preserves 1000 live choices across repeated rejected tentative offers", async () => {
      const dataDir = await newDataDir();
      const live = Array.from({ length: 1000 }, (_, index) =>
        choice({ token: `live-${index}`, offerId: `live-${index}` }),
      );
      writeTelegramOffer(dataDir, "api", "tg", live);
      for (let index = 0; index < 3; index += 1) {
        const offer = pending(`pending-${index}`);
        writeTelegramOffer(dataDir, "api", "tg", [offer], true);
        expect(readTelegramChoices(dataDir, "api", "tg")).toHaveLength(1001);
        takeTelegramChoice(dataDir, "api", "tg", offer.token, offer.chatId);
        expect(readTelegramChoices(dataDir, "api", "tg")).toEqual(live);
      }
    });

    it("caps accepted offers while preserving another pending offer", async () => {
      const dataDir = await newDataDir();
      writeTelegramOffer(
        dataDir,
        "api",
        "tg",
        Array.from({ length: 1000 }, (_, index) =>
          choice({ token: `live-${index}`, offerId: `live-${index}` }),
        ),
      );
      writeTelegramOffer(dataDir, "api", "tg", [pending("first"), pending("second")], true);
      commitTelegramOffer(dataDir, "api", "tg", "first");
      const stored = readTelegramChoices(dataDir, "api", "tg");
      expect(stored).toHaveLength(1001);
      expect(stored.some((entry) => entry.token === "live-0")).toBe(false);
      expect(stored.some((entry) => entry.token === "first")).toBe(true);
      expect(stored.some((entry) => entry.token === "second")).toBe(true);
    });

    it.each(["append", "take", "request", "session", "legacy", "prune"] as const)(
      "preserves another pending offer through %s writes",
      async (mutation) => {
        const dataDir = await newDataDir();
        writeTelegramOffer(dataDir, "api", "tg", [pending("protected")], true);
        const removed = choice({
          token: "removed",
          offerId: "removed",
          requestId: "request-a",
          chatId: 123,
        });
        writeTelegramOffer(dataDir, "api", "tg", [removed], true);
        if (mutation === "append")
          writeTelegramOffer(dataDir, "api", "tg", [choice({ token: "new", offerId: "new" })]);
        if (mutation === "take") takeTelegramChoice(dataDir, "api", "tg", "removed", 123);
        if (mutation === "request")
          retireTelegramRequestChoices(dataDir, "api", "tg", "api-1", "request-a");
        if (mutation === "session")
          retireTelegramSessionChoices(dataDir, "api", "tg", "api-1", 123);
        if (mutation === "legacy") retireTelegramLegacyState(dataDir, "api", "tg", "api-1");
        if (mutation === "prune") deleteTelegramSourceStateForSession(dataDir, "api", "api-1");
        const path = join(dataDir, "source-state", "telegram", "api", "choices", "tg.json");
        expect(JSON.parse(readFileSync(path, "utf8")).pendingOfferIds).toContain("protected");
        expect(findTelegramChoice(dataDir, "api", "tg", "protected", -1001)).toMatchObject({
          token: "protected",
          offerId: "protected",
        });
      },
    );

    it("never recreates a clicked or expired offer when delivery commits", async () => {
      const dataDir = await newDataDir();
      writeTelegramOffer(dataDir, "api", "tg", [pending("clicked")], true);
      takeTelegramChoice(dataDir, "api", "tg", "clicked", -1001);
      commitTelegramOffer(dataDir, "api", "tg", "clicked");
      writeTelegramOffer(
        dataDir,
        "api",
        "tg",
        [{ ...pending("expired"), expiresAt: new Date(0).toISOString() }],
        true,
      );
      commitTelegramOffer(dataDir, "api", "tg", "expired");
      expect(readTelegramChoices(dataDir, "api", "tg")).toEqual([]);
    });

    const invalidPending: { value: unknown }[] = [{ value: 42 }, { value: [""] }];
    it.each(invalidPending)("rejects invalid pending-offer metadata $value", async ({ value }) => {
      const dataDir = await newDataDir();
      writeTelegramOffer(dataDir, "api", "tg", [pending("protected")], true);
      const path = join(dataDir, "source-state", "telegram", "api", "choices", "tg.json");
      writeFileSync(
        path,
        JSON.stringify({ choices: [pending("protected")], pendingOfferIds: value }),
      );
      expect(() => readTelegramChoices(dataDir, "api", "tg")).toThrow(
        "Invalid pending Telegram offers",
      );
      expect(() => writeTelegramOffer(dataDir, "api", "tg", [pending("new")], true)).toThrow(
        "Invalid pending Telegram offers",
      );
    });
  });

  it("retires own legacy bindings/offers while preserving forum cleanup ownership and other sessions", async () => {
    const dataDir = await newDataDir();
    writeTelegramBindings(
      dataDir,
      "api",
      "tg",
      [
        { sessionId: "api-1", chatId: 123 },
        { sessionId: "api-1", chatId: -1001 },
        { sessionId: "api-1", chatId: -1001, messageThreadId: 22 },
        { sessionId: "api-1", chatId: -1001, messageThreadId: 23 },
        { sessionId: "api-2", chatId: 456 },
      ],
      { lastUpdateId: 75 },
    );
    writeTelegramOffer(dataDir, "api", "tg", [choice({ token: "legacy", chatId: 123 })]);
    writeTelegramOffer(dataDir, "api", "tg", [
      choice({ token: "old", messageThreadId: 22 }),
      choice({ token: "current", messageThreadId: 23 }),
    ]);
    writeTelegramOffer(dataDir, "api", "tg", [
      choice({ token: "other", sessionId: "api-2", chatId: 456 }),
    ]);
    retireTelegramLegacyState(dataDir, "api", "tg", "api-1", {
      chatId: -1001,
      messageThreadId: 23,
    });
    expect([...readTelegramBindings(dataDir, "api", "tg").values()]).toEqual([
      { sessionId: "api-1", chatId: -1001, messageThreadId: 22 },
      { sessionId: "api-1", chatId: -1001, messageThreadId: 23 },
      { sessionId: "api-2", chatId: 456 },
    ]);
    expect(readTelegramChoices(dataDir, "api", "tg").map((entry) => entry.token)).toEqual([
      "current",
      "other",
    ]);
    expect(readTelegramLastUpdateId(dataDir, "api", "tg")).toBe(75);
  });

  it("removes bindings and reply targets for one session", async () => {
    const dataDir = await newDataDir();
    writeTelegramBindings(
      dataDir,
      "api",
      "telegram-a",
      [
        { chatId: 1, sessionId: "api-1" },
        { chatId: 2, sessionId: "api-2" },
      ],
      { lastUpdateId: 55 },
    );
    writeTelegramBindings(dataDir, "api", "telegram-b", [{ chatId: 3, sessionId: "api-1" }]);
    writeTelegramReplyTarget(dataDir, {
      sessionId: "api-1",
      projectId: "api",
      sourceId: "telegram-a",
      chatId: 1,
    });

    expect(deleteTelegramSourceStateForSession(dataDir, "api", "api-1")).toEqual({
      removedBindings: [
        { sourceId: "telegram-a", binding: { chatId: 1, sessionId: "api-1" } },
        { sourceId: "telegram-b", binding: { chatId: 3, sessionId: "api-1" } },
      ],
    });

    expect([...readTelegramBindings(dataDir, "api", "telegram-a").values()]).toEqual([
      { chatId: 2, sessionId: "api-2" },
    ]);
    expect(readTelegramBindings(dataDir, "api", "telegram-b").size).toBe(0);
    expect(readTelegramLastUpdateId(dataDir, "api", "telegram-a")).toBe(55);
    expect(readTelegramReplyTarget(dataDir, "api-1")).toBeNull();
    expect(deleteTelegramSourceStateForSession(dataDir, "api", "api-1")).toEqual({
      removedBindings: [],
    });
  });

  it("records telegram message owners per source, upserts, and evicts the oldest past 1000", async () => {
    const dataDir = await newDataDir();
    recordTelegramMessages(dataDir, "api", "tg", { sessionId: "api-1", chatId: 5 }, [1, 2]);
    recordTelegramMessages(dataDir, "api", "tg", { sessionId: "api-2", chatId: 5 }, [2]);
    recordTelegramMessages(dataDir, "api", "tg", { sessionId: "api-2", chatId: 5 }, []);

    expect(findTelegramMessageSession(dataDir, "api", "tg", 5, 1)).toBe("api-1");
    expect(findTelegramMessageSession(dataDir, "api", "tg", 5, 2)).toBe("api-2");
    expect(findTelegramMessageSession(dataDir, "api", "other", 5, 1)).toBeNull();

    const ids = Array.from({ length: 1000 }, (_, index) => 100 + index);
    recordTelegramMessages(dataDir, "api", "tg", { sessionId: "api-3", chatId: 5 }, ids);

    expect(findTelegramMessageSession(dataDir, "api", "tg", 5, 1)).toBeNull();
    expect(findTelegramMessageSession(dataDir, "api", "tg", 5, 100)).toBe("api-3");
    expect(findTelegramMessageSession(dataDir, "api", "tg", 5, 1099)).toBe("api-3");
  });

  it("finds a message owner only in its own chat", async () => {
    const dataDir = await newDataDir();
    recordTelegramMessages(dataDir, "api", "tg", { sessionId: "api-1", chatId: 5 }, [7]);

    expect(findTelegramMessageSession(dataDir, "api", "tg", 6, 7)).toBeNull();
    expect(findTelegramMessageSession(dataDir, "api", "tg", 5, 7)).toBe("api-1");
  });

  it("treats a corrupt telegram message file as empty", async () => {
    const dataDir = await newDataDir();
    recordTelegramMessages(dataDir, "api", "tg", { sessionId: "api-1", chatId: 5 }, [7]);
    writeFileSync(join(dataDir, "source-state", "telegram", "api", "messages", "tg.json"), "{");

    expect(findTelegramMessageSession(dataDir, "api", "tg", 5, 7)).toBeNull();
  });

  it("finds a pending choice without consuming it", async () => {
    const dataDir = await newDataDir();
    writeTelegramOffer(dataDir, "api", "tg", [choice({ token: "t1" })]);

    expect(findTelegramChoice(dataDir, "api", "tg", "t1", 999)).toBeNull();
    expect(findTelegramChoice(dataDir, "api", "tg", "t1", -1001)).toMatchObject({ token: "t1" });
    expect(readTelegramChoices(dataDir, "api", "tg")).toHaveLength(1);
  });

  it("consumes the whole offer on the first taken choice", async () => {
    const dataDir = await newDataDir();
    writeTelegramOffer(dataDir, "api", "tg", [
      choice({ token: "t1", offerId: "offer-1", value: "yes" }),
      choice({ token: "t2", offerId: "offer-1", value: "no" }),
      choice({ token: "t3", offerId: "offer-2", value: "later" }),
    ]);

    // A click from a chat the offer was not sent to consumes nothing.
    expect(takeTelegramChoice(dataDir, "api", "tg", "t1", 999)).toBeNull();
    expect(readTelegramChoices(dataDir, "api", "tg")).toHaveLength(3);

    expect(takeTelegramChoice(dataDir, "api", "tg", "t1", -1001)).toMatchObject({ value: "yes" });

    expect(readTelegramChoices(dataDir, "api", "tg").map((entry) => entry.token)).toEqual(["t3"]);
    expect(takeTelegramChoice(dataDir, "api", "tg", "t2", -1001)).toBeNull();
  });

  it("keeps the session's previous offer when a newer one is written", async () => {
    const dataDir = await newDataDir();
    writeTelegramOffer(dataDir, "api", "tg", [
      choice({ token: "old-a", offerId: "offer-1" }),
      choice({ token: "old-b", offerId: "offer-1" }),
    ]);
    writeTelegramOffer(dataDir, "api", "tg", [
      choice({ token: "other", offerId: "offer-other", sessionId: "api-2" }),
    ]);
    writeTelegramOffer(dataDir, "api", "tg", [choice({ token: "new-a", offerId: "offer-2" })]);

    for (const token of ["old-a", "old-b", "other", "new-a"]) {
      expect(findTelegramChoice(dataDir, "api", "tg", token, -1001)).toMatchObject({ token });
    }
    // A click on the older offer spends only that offer.
    expect(takeTelegramChoice(dataDir, "api", "tg", "old-a", -1001)).toMatchObject({
      token: "old-a",
    });
    expect(readTelegramChoices(dataDir, "api", "tg").map((entry) => entry.token)).toEqual([
      "other",
      "new-a",
    ]);
  });

  it("retireTelegramSessionChoices removes only that session's choices in that chat, request-bound included", async () => {
    const dataDir = await newDataDir();
    writeTelegramOffer(dataDir, "api", "tg", [choice({ token: "plain", offerId: "offer-1" })]);
    writeTelegramOffer(dataDir, "api", "tg", [
      choice({ token: "ask", offerId: "offer-2", requestId: "r1", questionIndex: 0 }),
    ]);
    writeTelegramOffer(dataDir, "api", "tg", [
      choice({ token: "dm", offerId: "offer-3", chatId: 123 }),
    ]);
    writeTelegramOffer(dataDir, "api", "tg", [
      choice({ token: "other", offerId: "offer-4", sessionId: "api-2" }),
    ]);

    retireTelegramSessionChoices(dataDir, "api", "tg", "api-1", -1001);

    expect(readTelegramChoices(dataDir, "api", "tg").map((entry) => entry.token)).toEqual([
      "dm",
      "other",
    ]);
  });

  it("retires one question's choices of a request, then the rest", async () => {
    const dataDir = await newDataDir();
    writeTelegramOffer(dataDir, "api", "tg", [
      choice({ token: "q0", requestId: "r1", questionIndex: 0 }),
      choice({ token: "q1", requestId: "r1", questionIndex: 1 }),
      choice({ token: "other", requestId: "r2", questionIndex: 0 }),
      choice({ token: "unindexed", requestId: "r1" }),
    ]);
    const tokens = () => readTelegramChoices(dataDir, "api", "tg").map((entry) => entry.token);
    expect(tokens()).toEqual(["q0", "q1", "other"]);

    retireTelegramRequestChoices(dataDir, "api", "tg", "api-1", "r1", 0);
    expect(tokens()).toEqual(["q1", "other"]);
    retireTelegramRequestChoices(dataDir, "api", "tg", "api-1", "r1");
    expect(tokens()).toEqual(["other"]);
  });

  it("finds the messages that posted a declared question", async () => {
    const dataDir = await newDataDir();
    recordTelegramMessages(dataDir, "api", "tg", { sessionId: "api-1", chatId: 1 }, [9]);
    recordTelegramMessages(
      dataDir,
      "api",
      "tg",
      { sessionId: "api-1", chatId: 1, question: "r1:0" },
      [10, 11],
    );
    expect(findTelegramQuestionMessages(dataDir, "api", "tg", 1, "r1:0")).toEqual([10, 11]);
    expect(findTelegramMessageQuestion(dataDir, "api", "tg", 1, 11)).toBe("r1:0");
    expect(findTelegramMessageQuestion(dataDir, "api", "tg", 1, 9)).toBeNull();
    expect(findTelegramMessageQuestion(dataDir, "api", "tg", 2, 11)).toBeNull();
  });

  it("keeps the last posted question marker on the reply target", async () => {
    const dataDir = await newDataDir();
    const target = {
      sessionId: "api-1",
      projectId: "api",
      sourceId: "tg",
      chatId: 1,
      lastPostedQuestion: "r1:1",
    };
    writeTelegramReplyTarget(dataDir, target);
    expect(readTelegramReplyTarget(dataDir, "api-1")).toMatchObject(target);
  });

  it("keeps a pending interface approval through later replies of the session", async () => {
    const dataDir = await newDataDir();
    const tokens = () => readTelegramChoices(dataDir, "api", "tg").map((entry) => entry.token);
    writeTelegramOffer(dataDir, "api", "tg", consentOffer("consent-1", "c1"));

    // A later plain offer keeps the approval; a click on it spends only itself.
    writeTelegramOffer(dataDir, "api", "tg", [choice({ token: "ask", offerId: "offer-ask" })]);
    expect(tokens()).toEqual([
      "consent-1-approved",
      "consent-1-rejected",
      "consent-1-revoked",
      "ask",
    ]);
    takeTelegramChoice(dataDir, "api", "tg", "ask", -1001);
    expect(tokens()).toEqual(["consent-1-approved", "consent-1-rejected", "consent-1-revoked"]);

    // Retire-all (unwatch) drops the approval too.
    retireTelegramSessionChoices(dataDir, "api", "tg", "api-1", -1001);
    expect(tokens()).toEqual([]);
  });

  it("evicts oldest plain offers first and spares request-bound ones", async () => {
    const dataDir = await newDataDir();
    writeTelegramOffer(dataDir, "api", "tg", consentOffer("consent-1", "c1"));
    for (let index = 0; index < 500; index += 1) {
      writeTelegramOffer(dataDir, "api", "tg", [
        choice({ token: `p${index}-a`, offerId: `plain-${index}` }),
        choice({ token: `p${index}-b`, offerId: `plain-${index}` }),
      ]);
    }

    const stored = readTelegramChoices(dataDir, "api", "tg");
    expect(stored.length).toBeLessThanOrEqual(1000);
    expect(stored.filter((entry) => entry.offerId === "consent-1")).toHaveLength(3);
    expect(stored.some((entry) => entry.offerId === "plain-0")).toBe(false);
    expect(stored.filter((entry) => entry.offerId === "plain-499")).toHaveLength(2);
  });

  it("keeps the newest plain offer that alone crosses the cap over request-bound ones", async () => {
    const dataDir = await newDataDir();
    for (let index = 0; index < 333; index += 1) {
      writeTelegramOffer(dataDir, "api", "tg", consentOffer(`consent-${index}`, `c${index}`));
    }
    writeTelegramOffer(
      dataDir,
      "api",
      "tg",
      ["a", "b", "c"].map((suffix) => choice({ token: `last-${suffix}`, offerId: "offer-last" })),
    );

    const stored = readTelegramChoices(dataDir, "api", "tg");
    expect(stored.length).toBeLessThanOrEqual(1000);
    expect(stored.filter((entry) => entry.offerId === "offer-last")).toHaveLength(3);
    expect(stored.some((entry) => entry.offerId === "consent-0")).toBe(false);
    expect(stored.filter((entry) => entry.offerId === "consent-1")).toHaveLength(3);
  });

  it("evicts request-bound offers only once no plain offer remains, never the newest", async () => {
    const dataDir = await newDataDir();
    for (let index = 0; index < 334; index += 1) {
      writeTelegramOffer(dataDir, "api", "tg", consentOffer(`consent-${index}`, `c${index}`));
    }

    const stored = readTelegramChoices(dataDir, "api", "tg");
    expect(stored.length).toBeLessThanOrEqual(1000);
    expect(stored.some((entry) => entry.offerId === "consent-0")).toBe(false);
    expect(stored.filter((entry) => entry.offerId === "consent-333")).toHaveLength(3);
  });

  it("drops expired choices", async () => {
    const dataDir = await newDataDir();
    writeTelegramOffer(dataDir, "api", "tg", [
      choice({ token: "stale", expiresAt: new Date(Date.now() - 1_000).toISOString() }),
      choice({ token: "fresh" }),
    ]);

    expect(readTelegramChoices(dataDir, "api", "tg").map((entry) => entry.token)).toEqual([
      "fresh",
    ]);
    expect(takeTelegramChoice(dataDir, "api", "tg", "stale", -1001)).toBeNull();
  });

  it("round-trips a voice-retry choice and drops malformed or doubly bound ones", async () => {
    const dataDir = await newDataDir();
    const voiceRetry = {
      stage: "download" as const,
      fileId: "file-1",
      messageId: 10,
      fileSize: 4096,
    };
    writeTelegramOffer(dataDir, "api", "tg", [
      choice({ token: "voice", offerId: "o-voice", voiceRetry }),
      choice({
        token: "with-request",
        offerId: "o-req",
        voiceRetry,
        requestId: "r",
        questionIndex: 0,
      }),
      choice({ token: "no-file", offerId: "o-nofile", voiceRetry: { ...voiceRetry, fileId: "" } }),
      {
        ...choice({ token: "bad-stage", offerId: "o-stage" }),
        voiceRetry: { ...voiceRetry, stage: "upload" },
      } as unknown as TelegramChoice,
    ]);

    const stored = readTelegramChoices(dataDir, "api", "tg");
    expect(stored.map((entry) => entry.token)).toEqual(["voice"]);
    expect(stored[0]?.voiceRetry).toEqual(voiceRetry);
  });

  it("caps at 1000 in eviction order", async () => {
    const dataDir = await newDataDir();
    for (let index = 0; index < 1000; index += 1) {
      writeTelegramOffer(dataDir, "api", "tg", [
        choice({ token: `t${index}`, offerId: `offer-${index}` }),
      ]);
    }
    // 1000 singles + a 3-button offer crosses the cap; the young offer must
    // survive intact, so whole old offers go instead of a partial slice.
    writeTelegramOffer(
      dataDir,
      "api",
      "tg",
      ["a", "b", "c"].map((suffix) => choice({ token: `last-${suffix}`, offerId: "offer-last" })),
    );
    const stored = readTelegramChoices(dataDir, "api", "tg");
    expect(stored.length).toBeLessThanOrEqual(1000);
    expect(stored.filter((entry) => entry.offerId === "offer-last")).toHaveLength(3);
    for (const token of ["t0", "t1", "t2"]) {
      expect(stored.some((entry) => entry.token === token)).toBe(false);
    }
    expect(stored.some((entry) => entry.token === "t3")).toBe(true);
    expect(stored.some((entry) => entry.token === "t999")).toBe(true);
  });

  it("removes a session's pending choices with the rest of its telegram state", async () => {
    const dataDir = await newDataDir();
    writeTelegramOffer(dataDir, "api", "tg", [choice({ token: "mine", sessionId: "api-1" })]);
    writeTelegramOffer(dataDir, "api", "tg", [choice({ token: "theirs", sessionId: "api-2" })]);

    deleteTelegramSourceStateForSession(dataDir, "api", "api-1");

    expect(readTelegramChoices(dataDir, "api", "tg").map((entry) => entry.token)).toEqual([
      "theirs",
    ]);
  });
});

function consentOffer(offerId: string, challenge: string): TelegramChoice[] {
  return (["approved", "rejected", "revoked"] as const).map((decision) =>
    choice({
      token: `${offerId}-${decision}`,
      offerId,
      value: decision,
      interfaceConsent: { challenge, decision },
    }),
  );
}

function choice(
  overrides: Partial<TelegramChoice> & Pick<TelegramChoice, "token">,
): TelegramChoice {
  return {
    offerId: "offer-1",
    sessionId: "api-1",
    chatId: -1001,
    text: "Yes",
    value: "yes",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    ...overrides,
  };
}

function reviewPendingBatch(overrides: Partial<PersistedPendingBatch> = {}): PersistedPendingBatch {
  return {
    queueKey: "api:send:api-1",
    projectId: "api",
    triggerId: "send",
    sourceId: "pr-watch",
    batch: {
      kind: "review",
      providerId: "github",
      projectId: "api",
      sourceId: "pr-watch",
      sessionId: "api-1",
      prNumber: 42,
      prTitle: "Tighten coverage",
      signals: [{ key: "merge_conflict", kind: "merge_conflict", text: "Conflicts" }],
    },
    ...overrides,
  };
}

function servicePendingBatch(
  overrides: Partial<PersistedPendingBatch> = {},
): PersistedPendingBatch {
  return {
    queueKey: "api:notify:api-1",
    projectId: "api",
    triggerId: "notify",
    sourceId: "web-watch",
    batch: {
      kind: "service",
      sessionId: "api-1",
      serviceId: "web",
      ruleIds: ["crash"],
    },
    ...overrides,
  };
}

function telegramPendingBatch(
  overrides: Partial<PersistedPendingBatch> = {},
): PersistedPendingBatch {
  return {
    queueKey: "api:notify:api-1",
    projectId: "api",
    triggerId: "notify",
    sourceId: "telegram-a",
    batch: {
      kind: "telegram",
      sessionId: "api-1",
      messages: [
        {
          sessionId: "api-1",
          chatId: 1,
          userId: 123,
          username: "alek",
          messageId: 10,
          text: "hello agent",
        },
      ],
    },
    ...overrides,
  };
}

describe("pending send batches", () => {
  describe("admission cap metadata", () => {
    it("loads legacy records and round-trips a positive finite deadline", async () => {
      const dataDir = await newDataDir();
      const legacy = reviewPendingBatch();
      recordPendingSendBatch(dataDir, legacy);
      expect(readPendingSendBatches(dataDir).get(legacy.queueKey)).toEqual(legacy);
      const held = { ...legacy, admissionCapRetryAt: 1_800_000_000_000 };
      recordPendingSendBatch(dataDir, held);
      expect(readPendingSendBatches(dataDir).get(legacy.queueKey)).toEqual({
        ...held,
        admissionCapDenials: 1,
      });
      for (const admissionCapDenials of [1, 7]) {
        const counted = { ...held, admissionCapDenials };
        recordPendingSendBatch(dataDir, counted);
        expect(readPendingSendBatches(dataDir).get(legacy.queueKey)).toEqual(counted);
        const countOnly = { ...legacy, admissionCapDenials };
        recordPendingSendBatch(dataDir, countOnly);
        expect(readPendingSendBatches(dataDir).get(legacy.queueKey)).toEqual(countOnly);
      }
      const expiredLegacy = { ...legacy, admissionCapRetryAt: 1 };
      recordPendingSendBatch(dataDir, expiredLegacy);
      expect(readPendingSendBatches(dataDir).get(legacy.queueKey)).toEqual({
        ...expiredLegacy,
        admissionCapDenials: 1,
      });
    });

    it.each(["later", null, 0, -1, 1.5, 8, NaN, Infinity, -Infinity])(
      "rejects an invalid serialized denial count %s",
      async (admissionCapDenials) => {
        const dataDir = await newDataDir();
        writeFileSync(
          join(dataDir, "pending-send-batches.json"),
          JSON.stringify({ records: [{ ...reviewPendingBatch(), admissionCapDenials }] }),
        );
        expect(readPendingSendBatches(dataDir).size).toBe(0);
      },
    );

    it.each(["later", null, 0, -1, NaN, Infinity, -Infinity])(
      "rejects an invalid serialized deadline %s",
      async (admissionCapRetryAt) => {
        const dataDir = await newDataDir();
        writeFileSync(
          join(dataDir, "pending-send-batches.json"),
          JSON.stringify({ records: [{ ...reviewPendingBatch(), admissionCapRetryAt }] }),
        );
        expect(readPendingSendBatches(dataDir).size).toBe(0);
      },
    );

    it("clears the deadline only for the owned work revision and claim", async () => {
      const dataDir = await newDataDir();
      const record = reviewPendingBatch({
        workId: "held-work",
        revision: 4,
        admissionCapRetryAt: 1_800_000_000_000,
        admissionCapDenials: 3,
        claim: {
          controllerId: "controller",
          routeLeaseId: "lease",
          claimId: "owned-claim",
          claimedAt: "2026-10-01T00:00:00.000Z",
        },
      });
      recordPendingSendBatch(dataDir, record);
      const cleared = {
        ...record,
        revision: 5,
        admissionCapRetryAt: undefined,
        admissionCapDenials: undefined,
      };
      for (const expected of [
        { workId: "other-work", revision: 4, claimId: "owned-claim" },
        { workId: "held-work", revision: 3, claimId: "owned-claim" },
        { workId: "held-work", revision: 4, claimId: "other-claim" },
      ]) {
        expect(updatePendingSendBatchConditional(dataDir, expected, cleared)).toBe(false);
        expect(readPendingSendBatch(dataDir, "held-work")).toEqual(record);
      }
      expect(
        updatePendingSendBatchConditional(
          dataDir,
          { workId: "held-work", revision: 4, claimId: "owned-claim" },
          cleared,
        ),
      ).toBe(true);
      expect(readPendingSendBatch(dataDir, "held-work")).not.toHaveProperty("admissionCapRetryAt");
      expect(readPendingSendBatch(dataDir, "held-work")).not.toHaveProperty("admissionCapDenials");
    });
  });

  it("round-trips retry tombstones and rejects malformed present accounting", async () => {
    const dataDir = await newDataDir();
    const entry = {
      itemKey: "item",
      fingerprint: "a".repeat(64),
      deliveryAttempts: 8,
      nextAttemptAt: 1234,
    };
    const record = reviewPendingBatch({ retryAccounting: [entry] });
    recordPendingSendBatch(dataDir, record);
    expect(readPendingSendBatches(dataDir).get(record.queueKey)?.retryAccounting).toEqual([entry]);
    // A file written before the CI reminder loop was removed still parses.
    writeFileSync(
      join(dataDir, "pending-send-batches.json"),
      JSON.stringify({ records: [{ ...record, retryAccounting: [{ ...entry, ciAttempts: 3 }] }] }),
    );
    expect(readPendingSendBatches(dataDir).size).toBe(1);
    for (const invalid of [
      { ...entry, deliveryAttempts: 9 },
      { ...entry, fingerprint: "bad" },
      { ...entry, nextAttemptAt: "tomorrow" },
    ]) {
      writeFileSync(
        join(dataDir, "pending-send-batches.json"),
        JSON.stringify({ records: [{ ...record, retryAccounting: [invalid] }] }),
      );
      expect(readPendingSendBatches(dataDir).size).toBe(0);
    }
  });
  it("returns an empty map when the file is missing", async () => {
    const dataDir = await newDataDir();
    expect(readPendingSendBatches(dataDir).size).toBe(0);
  });

  it("returns an empty map when the file is corrupt", async () => {
    const dataDir = await newDataDir();
    await mkdir(dataDir, { recursive: true });
    await writeFile(join(dataDir, "pending-send-batches.json"), "{ not json", "utf8");
    expect(readPendingSendBatches(dataDir).size).toBe(0);
  });

  it("leaves an unreadable pending queue untouched by every writer", async () => {
    const dataDir = await newDataDir();
    const file = join(dataDir, "pending-send-batches.json");
    await mkdir(dataDir, { recursive: true });
    await writeFile(file, "{ unreadable", "utf8");
    const record = reviewPendingBatch({ workId: "work-1", revision: 1 });
    const expected = { workId: "work-1", revision: 1 };

    for (const write of [
      () => recordPendingSendBatch(dataDir, record),
      () => updatePendingSendBatchConditional(dataDir, expected, record),
      () => deletePendingSendBatch(dataDir, record.queueKey),
      () => deletePendingSendBatchConditional(dataDir, expected),
    ]) {
      expect(write).toThrow("Unreadable pending send state");
      expect(readFileSync(file, "utf8")).toBe("{ unreadable");
    }
  });

  it("skips records with an invalid shape", async () => {
    const dataDir = await newDataDir();
    await mkdir(dataDir, { recursive: true });
    await writeFile(
      join(dataDir, "pending-send-batches.json"),
      JSON.stringify({
        records: [
          { queueKey: "api:send:api-1" },
          { ...reviewPendingBatch(), batch: { kind: "unknown" } },
          reviewPendingBatch({ queueKey: "api:send:api-2" }),
        ],
      }),
      "utf8",
    );
    const records = readPendingSendBatches(dataDir);
    expect(records.size).toBe(1);
    expect(records.has("api:send:api-2")).toBe(true);
  });

  it("round-trips a review batch record", async () => {
    const dataDir = await newDataDir();
    const record = reviewPendingBatch();
    recordPendingSendBatch(dataDir, record);
    expect(readPendingSendBatches(dataDir).get(record.queueKey)).toEqual(record);
    expect(statSync(join(dataDir, "pending-send-batches.json")).mode & 0o777).toBe(0o600);
  });

  it("updates and deletes only the matching work revision and claim", async () => {
    const dataDir = await newDataDir();
    const record = reviewPendingBatch({ workId: "work-1", revision: 3 });
    recordPendingSendBatch(dataDir, record);
    const claimed = {
      ...record,
      revision: 4,
      claim: {
        controllerId: "controller-1",
        routeLeaseId: "lease-1",
        claimId: "claim-1",
        claimedAt: "2026-09-01T00:00:00.000Z",
      },
    };

    expect(
      updatePendingSendBatchConditional(dataDir, { workId: "work-1", revision: 2 }, claimed),
    ).toBe(false);
    expect(
      updatePendingSendBatchConditional(dataDir, { workId: "work-1", revision: 3 }, claimed),
    ).toBe(true);
    expect(readPendingSendBatch(dataDir, "work-1")).toEqual(claimed);
    expect(
      deletePendingSendBatchConditional(dataDir, {
        workId: "work-1",
        revision: 4,
        claimId: "foreign-claim",
      }),
    ).toBe(false);
    expect(
      deletePendingSendBatchConditional(dataDir, {
        workId: "work-1",
        revision: 4,
        claimId: "claim-1",
      }),
    ).toBe(true);
    expect(readPendingSendBatch(dataDir, "work-1")).toBeNull();
  });

  it("round-trips a service batch record", async () => {
    const dataDir = await newDataDir();
    const record = servicePendingBatch();
    recordPendingSendBatch(dataDir, record);
    expect(readPendingSendBatches(dataDir).get(record.queueKey)).toEqual(record);
  });

  it("round-trips a telegram batch record", async () => {
    const dataDir = await newDataDir();
    const record = telegramPendingBatch();
    recordPendingSendBatch(dataDir, record);
    expect(readPendingSendBatches(dataDir).get(record.queueKey)).toEqual(record);
  });

  it("overwrites an existing record with the same queueKey", async () => {
    const dataDir = await newDataDir();
    const record = reviewPendingBatch();
    recordPendingSendBatch(dataDir, record);
    const updated = reviewPendingBatch({
      batch: { ...record.batch, prTitle: "Updated title" } as PersistedPendingBatch["batch"],
    });
    recordPendingSendBatch(dataDir, updated);
    const stored = readPendingSendBatches(dataDir);
    expect(stored.size).toBe(1);
    expect(stored.get(record.queueKey)).toEqual(updated);
  });

  it("deletes a stored record", async () => {
    const dataDir = await newDataDir();
    const record = reviewPendingBatch();
    recordPendingSendBatch(dataDir, record);
    deletePendingSendBatch(dataDir, record.queueKey);
    expect(readPendingSendBatches(dataDir).size).toBe(0);
  });

  it("is a no-op when deleting a missing queueKey", async () => {
    const dataDir = await newDataDir();
    const record = reviewPendingBatch();
    recordPendingSendBatch(dataDir, record);
    deletePendingSendBatch(dataDir, "does-not-exist");
    expect(readPendingSendBatches(dataDir).size).toBe(1);
  });
});

const completedRespawnSource = {
  id: "api-completed",
  project: "api",
  workspaceId: "api-desk",
  tmuxSession: "api-completed",
  createdAt: "2026-10-14T09:00:00.000Z",
  agentLaunchId: "source-launch",
  panes: [
    { pid: 123, starttime: 456 },
    { pid: 124, starttime: 457 },
  ],
} satisfies NonNullable<DurableSpawnIntent["completedRespawnSource"]>;

describe("durable spawn metadata", () => {
  function acceptedSession(): SessionRecord & { spawnIntent: DurableSpawnIntent } {
    const at = "2026-10-14T10:00:00.000Z";
    return {
      id: "api-1",
      project: "api",
      workspaceId: "api-1",
      agent: "claude",
      model: "opus",
      reasoningEffort: "high",
      claudeAccountId: "account-1",
      prompt: "review changes",
      branch: "feature/review",
      worktree: true,
      worktreePath: "/tmp/worktrees/api-1",
      tmuxSession: "api-1",
      launchCommand: "",
      status: "spawning",
      createdAt: at,
      updatedAt: at,
      startupAttachmentIds: ["input/context.txt"],
      queuedMessages: { messages: ["check tests"], awaitingPrompt: false },
      spawnReceipt: { version: 1, acceptedAt: at },
      spawnIntent: {
        version: 1,
        phase: "queued",
        request: {
          project: "api",
          prompt: "review changes",
          originalTaskPrompt: "original task",
          steps: ["review changes", "report findings"],
          agent: "claude",
          model: "opus",
          reasoningEffort: "high",
          mode: "manager",
          planMode: true,
          restrictWrites: true,
          allowedTriggers: ["review"],
          branch: "feature/review",
          overrides: { worktree: true, defaultBranch: "main" },
          reuseWorkspaceSessionId: "api-anchor",
          bareSpawnMessage: true,
          preflightBatchId: "preflight-1",
          slots: { links: [{ label: "tracker", url: "https://example.com/issue/1" }] },
          selfDestruct: { enabled: true, conditions: "review complete" },
          bootstrap: false,
          claudeAccountId: "account-1",
          subscriptions: [{ targetSessionId: "api-anchor", states: ["stopped"], message: "done" }],
        },
        mode: { name: "manager", skill: "manager" },
        defaultBranch: "main",
        preflightBatchId: "preflight-1",
        startupAttachments: [{ id: "input/context.txt", name: "context.txt" }],
        launchSelection: {
          model: "opus",
          reasoningEffort: "high",
          reasoningVariantNames: ["high"],
        },
        submission: { state: "pending" },
        telegramOrigin: { projectId: "api", sourceId: "tg", chatId: -123, messageThreadId: 7 },
      },
    };
  }

  it.each(["deferred", "applied", "native_default"] as const)(
    "round-trips the internal Claude effort state %s",
    async (state) => {
      const dataDir = await newDataDir();
      const { spawnIntent, ...record } = acceptedSession();
      const claudeEffort = { state, effort: "high" } as const;
      writeSession(dataDir, {
        ...record,
        ...(state === "deferred" ? { spawnIntent } : { status: "running" as const }),
        claudeEffort,
      });
      expect(readSession(dataDir, record.id)?.claudeEffort).toEqual(claudeEffort);
    },
  );

  it.each([
    { state: "unknown", effort: "high" },
    { state: "deferred", effort: "invalid" },
    { state: "native_default", effort: "high", extra: true },
  ])("rejects a malformed stored Claude effort %j", async (claudeEffort) => {
    const dataDir = await newDataDir();
    const session = acceptedSession();
    writeSession(dataDir, session);
    writeFileSync(
      join(dataDir, "sessions", "api", "api-1.json"),
      JSON.stringify({ ...session, claudeEffort }),
    );
    expect(() => readSession(dataDir, session.id)).toThrow(
      "Invalid durable spawn metadata: Claude effort",
    );
  });

  it.each(["queued", "workspace_ready", "launching", "submitted"] as const)(
    "round-trips the %s checkpoint and replay behavior",
    async (phase) => {
      const dataDir = await newDataDir();
      const session = acceptedSession();
      session.spawnIntent.phase = phase;
      if (phase === "launching" || phase === "submitted") {
        session.agentLaunchId = "launch-1";
        session.agentSessionId = "provider-1";
        session.spawnIntent.pane = { pid: 1234, starttime: 5678 };
        session.spawnIntent.submission = {
          state: phase === "submitted" ? "confirmed" : "uncertain",
          uncertainAt: session.createdAt,
          message: "review changes",
          ackBaseline: { agent: "claude", file: "/tmp/transcript.jsonl", size: 42 },
        };
      }
      writeSession(dataDir, session);
      expect(readSession(dataDir, session.id)).toMatchObject(session);
      expect(listSessions(dataDir)[0]?.spawnIntent).toEqual(session.spawnIntent);
    },
  );

  it("round-trips the completed Respawn fence for a queued successor", async () => {
    const dataDir = await newDataDir();
    const session = acceptedSession();
    session.spawnIntent.completedRespawnSource = completedRespawnSource;

    writeSession(dataDir, session);

    expect(readSession(dataDir, session.id)?.spawnIntent?.completedRespawnSource).toEqual(
      completedRespawnSource,
    );
    expect(listSessions(dataDir)[0]?.spawnIntent?.completedRespawnSource).toEqual(
      completedRespawnSource,
    );
  });

  it.each(["budget_limited", "errored"] as const)(
    "keeps the pending completed Respawn fence after retiring a %s successor's intent",
    async (status) => {
      const dataDir = await newDataDir();
      const { spawnIntent: _intent, ...accepted } = acceptedSession();
      const session: SessionRecord = {
        ...accepted,
        status,
        ...(status === "budget_limited"
          ? { stopReason: "token_budget" }
          : { error: "Replacement launch refused", errorSource: "other" }),
        closeoutOwner: false,
        pendingCompletedRespawnSource: completedRespawnSource,
      };

      writeSession(dataDir, session);

      const stored = readSession(dataDir, session.id);
      expect(stored).toMatchObject({
        status,
        pendingCompletedRespawnSource: completedRespawnSource,
      });
      expect(stored).not.toHaveProperty("spawnIntent");
      expect(listSessions(dataDir)[0]?.pendingCompletedRespawnSource).toEqual(
        completedRespawnSource,
      );
    },
  );

  describe("pending Respawn argv issuance", () => {
    const issuance = {
      agentLaunchId: "retry-launch",
      launchCommand: "opencode run",
    };
    const codexIssuance = { ...issuance, launchCommand: "codex" };
    const codexAuth = {
      sessionId: "api-1",
      provider: "codex",
      mode: "auto",
      accountId: null,
      effectiveAccountId: "account",
      generation: 1,
    } as const;

    function pendingSession(): SessionRecord {
      const { spawnIntent: _intent, claudeAccountId: _account, ...accepted } = acceptedSession();
      return {
        ...accepted,
        agent: "opencode",
        status: "errored",
        errorSource: "other",
        closeoutOwner: false,
        pendingCompletedRespawnSource: completedRespawnSource,
        pendingRespawnArgvLaunch: issuance,
      };
    }

    it.each([
      { agent: "opencode", launch: issuance },
      { agent: "codex", launch: { ...codexIssuance, auth: codexAuth } },
    ] as const)(
      "round-trips $agent issuance without recording a verified launch or active authorization",
      async ({ agent, launch }) => {
        const dataDir = await newDataDir();
        const session = { ...pendingSession(), agent, pendingRespawnArgvLaunch: launch };
        writeSession(dataDir, session);

        const stored = readSession(dataDir, session.id);
        expect(stored).toMatchObject({
          pendingCompletedRespawnSource: completedRespawnSource,
          pendingRespawnArgvLaunch: launch,
          launchCommand: "",
        });
        expect(stored).not.toHaveProperty("agentLaunchId");
        expect(stored).not.toHaveProperty("agentSessionId");
        expect(stored).not.toHaveProperty("auth");
        expect(listSessions(dataDir)[0]?.pendingRespawnArgvLaunch).toEqual(launch);
      },
    );

    it("normalizes a legacy OpenCode issuance to the private argv receipt on read", async () => {
      const dataDir = await newDataDir();
      const { pendingRespawnArgvLaunch: legacy, ...session } = pendingSession();
      writeSession(dataDir, session);
      writeFileSync(
        sessionFilePath(dataDir, session.project, session.id),
        JSON.stringify({ ...session, pendingRespawnOpenCodeLaunch: legacy }),
      );
      const stored = readSession(dataDir, session.id);
      expect(stored?.pendingRespawnArgvLaunch).toEqual(issuance);
      expect(stored).not.toHaveProperty("pendingRespawnOpenCodeLaunch");
      expect(listSessions(dataDir)[0]?.pendingRespawnArgvLaunch).toEqual(issuance);
    });

    const { spawnIntent: acceptedIntent } = acceptedSession();
    const { claudeAccountId: _account, ...acceptedRequest } = acceptedIntent.request;
    it.each([
      {
        label: "missing launch ID",
        patch: { pendingRespawnArgvLaunch: { launchCommand: issuance.launchCommand } },
      },
      {
        label: "missing launch command",
        patch: { pendingRespawnArgvLaunch: { agentLaunchId: issuance.agentLaunchId } },
      },
      {
        label: "invalid launch ID",
        patch: { pendingRespawnArgvLaunch: { ...issuance, agentLaunchId: 123 } },
      },
      {
        label: "blank launch command",
        patch: { pendingRespawnArgvLaunch: { ...issuance, launchCommand: " " } },
      },
      { label: "wrong agent", patch: { agent: "claude" } },
      {
        label: "managed authorization on OpenCode",
        patch: { pendingRespawnArgvLaunch: { ...issuance, auth: codexAuth } },
      },
      {
        label: "authorization for another provider",
        patch: {
          agent: "codex",
          pendingRespawnArgvLaunch: {
            ...codexIssuance,
            auth: { ...codexAuth, provider: "claude" },
          },
        },
      },
      {
        label: "authorization for another session",
        patch: {
          agent: "codex",
          pendingRespawnArgvLaunch: {
            ...codexIssuance,
            auth: { ...codexAuth, sessionId: completedRespawnSource.id },
          },
        },
      },
      { label: "duplicate legacy issuance", patch: { pendingRespawnOpenCodeLaunch: issuance } },
      {
        label: "legacy issuance on Codex",
        patch: {
          agent: "codex",
          pendingRespawnArgvLaunch: undefined,
          pendingRespawnOpenCodeLaunch: issuance,
        },
      },
      { label: "missing source fence", patch: { pendingCompletedRespawnSource: undefined } },
      { label: "verified launch ID", patch: { agentLaunchId: "already-launched" } },
      { label: "verified agent session ID", patch: { agentSessionId: "provider-session" } },
      { label: "verified launch command", patch: { launchCommand: "opencode run" } },
      {
        label: "active spawn intent",
        patch: {
          spawnIntent: { ...acceptedIntent, request: { ...acceptedRequest, agent: "opencode" } },
        },
      },
    ])("rejects unresolved issuance with $label on write and recovery", async ({ patch }) => {
      const dataDir = await newDataDir();
      const session = pendingSession();
      const corrupt = { ...session, ...patch };
      const error = "Invalid durable spawn metadata: pending Respawn argv launch";

      expect(() => writeSession(dataDir, corrupt as SessionRecord)).toThrow(error);
      writeSession(dataDir, session);
      writeFileSync(sessionFilePath(dataDir, session.project, session.id), JSON.stringify(corrupt));
      expect(() => readSession(dataDir, session.id)).toThrow(error);
      expect(() => listSessions(dataDir)).toThrow(error);
    });
  });

  it.each([
    { label: "self predecessor", patch: { id: "api-1" } },
    {
      label: "duplicate pane PID",
      patch: {
        panes: [
          { pid: 123, starttime: 456 },
          { pid: 123, starttime: 457 },
        ],
      },
    },
  ])("rejects a pending completed Respawn fence with $label", async ({ patch }) => {
    const dataDir = await newDataDir();
    const { spawnIntent: _intent, ...accepted } = acceptedSession();
    const session: SessionRecord = {
      ...accepted,
      status: "budget_limited",
      stopReason: "token_budget",
      closeoutOwner: false,
    };
    const corrupt = {
      ...session,
      pendingCompletedRespawnSource: { ...completedRespawnSource, ...patch },
    };
    const error = "Invalid durable spawn metadata: completed respawn source";

    expect(() => writeSession(dataDir, corrupt)).toThrow(error);
    writeSession(dataDir, session);
    writeFileSync(sessionFilePath(dataDir, session.project, session.id), JSON.stringify(corrupt));
    expect(() => readSession(dataDir, session.id)).toThrow(error);
    expect(() => listSessions(dataDir)).toThrow(error);
  });

  it.each([
    { label: "invalid pane PID", panes: [{ pid: 0, starttime: 456 }] },
    { label: "invalid pane starttime", panes: [{ pid: 123, starttime: -1 }] },
    {
      label: "duplicate pane PID",
      panes: [
        { pid: 123, starttime: 456 },
        { pid: 123, starttime: 457 },
      ],
    },
  ])("rejects a completed Respawn fence with $label on write and recovery", async ({ panes }) => {
    const dataDir = await newDataDir();
    const session = acceptedSession();
    const corrupt = {
      ...session,
      spawnIntent: {
        ...session.spawnIntent,
        completedRespawnSource: { ...completedRespawnSource, panes },
      },
    };
    const error = "Invalid durable spawn metadata: completed respawn source";

    expect(() => writeSession(dataDir, corrupt)).toThrow(error);
    writeSession(dataDir, session);
    writeFileSync(sessionFilePath(dataDir, session.project, session.id), JSON.stringify(corrupt));
    expect(() => readSession(dataDir, session.id)).toThrow(error);
    expect(() => listSessions(dataDir)).toThrow(error);
  });

  it.each(["owner", "suppressed"] as const)(
    "round-trips explicit PR alert intent and internal %s provenance",
    async (kind) => {
      const dataDir = await newDataDir();
      const session = acceptedSession();
      session.spawnIntent.request.prAlertOwner = true;
      session.prAlertTransfer = {
        kind,
        predecessorWorkspaceId: "api-old",
        predecessorSessionId: "api-old",
      };
      writeSession(dataDir, session);
      expect(readSession(dataDir, session.id)?.spawnIntent?.request.prAlertOwner).toBe(true);
      expect(readSession(dataDir, session.id)?.prAlertTransfer).toEqual(session.prAlertTransfer);
      expect(listSessions(dataDir)[0]?.prAlertTransfer).toEqual(session.prAlertTransfer);
    },
  );

  it.each([true, false])(
    "round-trips a queued preflight authorization policy of %s",
    async (keep) => {
      const dataDir = await newDataDir();
      const session = acceptedSession();
      delete session.claudeAccountId;
      delete session.spawnIntent.request.claudeAccountId;
      delete session.spawnIntent.request.branch;
      delete session.spawnIntent.request.reuseWorkspaceSessionId;
      session.spawnIntent.keepClaudePreflightAuthorization = keep;

      writeSession(dataDir, session);
      expect(readSession(dataDir, session.id)).toMatchObject(session);
      expect(listSessions(dataDir)[0]?.spawnIntent).toEqual(session.spawnIntent);
      expect(readSession(dataDir, session.id)).not.toHaveProperty("auth");
    },
  );

  it("round-trips the guarded backlog URL on a queued spawn", async () => {
    const dataDir = await newDataDir();
    const session = acceptedSession();
    const url = "https://jira.example.com/browse/WEB-17";
    session.spawnIntent.request.backlogUrl = url;
    session.spawnIntent.request.slots = { links: [{ label: "tracker", url }] };
    writeSession(dataDir, session);
    expect(listSessions(dataDir)[0]?.spawnIntent?.request.backlogUrl).toBe(url);
  });

  it("persists the session taskId and the spawn request taskId", async () => {
    const dataDir = await newDataDir();
    const session = acceptedSession();
    session.taskId = "7";
    session.spawnIntent.request.taskId = "7";
    writeSession(dataDir, session);
    const stored = readSession(dataDir, session.id);
    expect(stored?.taskId).toBe("7");
    expect(stored?.spawnIntent?.request.taskId).toBe("7");
  });

  it("drops a non-string or empty session taskId and refuses a non-string request taskId", async () => {
    const dataDir = await newDataDir();
    const session = acceptedSession();
    Object.assign(session, { taskId: 7 });
    writeSession(dataDir, session);
    expect(readSession(dataDir, session.id)).not.toHaveProperty("taskId");
    session.taskId = "";
    writeSession(dataDir, session);
    expect(readSession(dataDir, session.id)).not.toHaveProperty("taskId");

    Object.assign(session.spawnIntent.request, { taskId: 7 });
    expect(() => writeSession(dataDir, session)).toThrow(
      "Invalid durable spawn metadata: request taskId",
    );
  });

  it("keeps the task data marker only when it is exactly 1", async () => {
    const dataDir = await newDataDir();
    const session = acceptedSession();
    session.taskId = "7";
    session.taskDataVersion = 1;
    writeSession(dataDir, session);
    expect(readSession(dataDir, session.id)?.taskDataVersion).toBe(1);
    for (const bad of [2, "1", 0, null, true]) {
      Object.assign(session, { taskDataVersion: bad });
      writeSession(dataDir, session);
      expect(readSession(dataDir, session.id)).not.toHaveProperty("taskDataVersion");
    }
  });

  it.each(["selected", null, undefined])(
    "preserves managed account selection %j across durable checkpoints",
    async (authAccountId) => {
      const dataDir = await newDataDir();
      const session = acceptedSession();
      delete session.spawnIntent.request.claudeAccountId;
      if (authAccountId !== undefined) session.spawnIntent.request.authAccountId = authAccountId;
      for (const phase of ["queued", "workspace_ready", "launching", "submitted"] as const) {
        session.spawnIntent.phase = phase;
        writeSession(dataDir, session);
        expect(readSession(dataDir, session.id)?.spawnIntent?.request).toEqual(
          session.spawnIntent.request,
        );
        expect(listSessions(dataDir)[0]?.spawnIntent?.request).toEqual(session.spawnIntent.request);
      }
    },
  );

  it("round-trips explicit native authorization in the record and accepted spawn intent", async () => {
    const dataDir = await newDataDir();
    const session = acceptedSession();
    delete session.claudeAccountId;
    delete session.spawnIntent.request.claudeAccountId;
    session.useHostAuth = true;
    session.spawnIntent.request.useHostAuth = true;
    writeSession(dataDir, session);
    expect(readSession(dataDir, session.id)).toMatchObject({
      useHostAuth: true,
      spawnIntent: { request: { useHostAuth: true } },
    });
    expect(listSessions(dataDir)[0]?.useHostAuth).toBe(true);
    session.spawnIntent.request.authAccountId = null;
    expect(() => writeSession(dataDir, session)).toThrow(
      "Invalid durable spawn metadata: request native authorization",
    );
  });

  it.each(["", "   ", 1, false, {}, []])(
    "rejects invalid managed account selection %j before write and on recovery",
    async (authAccountId) => {
      const dataDir = await newDataDir();
      const session = acceptedSession();
      const corrupt = {
        ...session,
        spawnIntent: {
          ...session.spawnIntent,
          request: { ...session.spawnIntent.request, authAccountId },
        },
      };
      expect(() => writeSession(dataDir, corrupt as SessionRecord)).toThrow(
        "Invalid durable spawn metadata: request authAccountId",
      );
      expect(readSession(dataDir, session.id)).toBeNull();
      writeSession(dataDir, session);
      const path = join(dataDir, "sessions", "api", "api-1.json");
      const bytes = JSON.stringify(corrupt);
      writeFileSync(path, bytes);
      expect(() => readSession(dataDir, session.id)).toThrow(
        "Invalid durable spawn metadata: request authAccountId",
      );
      expect(() => listSessions(dataDir)).toThrow(
        "Invalid durable spawn metadata: request authAccountId",
      );
      expect(readFileSync(path, "utf8")).toBe(bytes);
    },
  );

  it("rejects malformed PR alert transfer provenance before write", async () => {
    const dataDir = await newDataDir();
    const session = acceptedSession();
    session.prAlertTransfer = {
      kind: "owner",
      predecessorWorkspaceId: "",
      predecessorSessionId: "api-old",
    };
    expect(() => writeSession(dataDir, session)).toThrow("Invalid PR alert transfer");
  });

  it.each([null, "invalid", { kind: "helper" }])(
    "rejects raw malformed PR alert provenance without rewriting it: %j",
    async (prAlertTransfer) => {
      const dataDir = await newDataDir();
      const session = acceptedSession();
      writeSession(dataDir, session);
      const path = join(dataDir, "sessions", "api", "api-1.json");
      const bytes = JSON.stringify({ ...session, prAlertTransfer });
      writeFileSync(path, bytes);
      expect(() => readSession(dataDir, session.id)).toThrow("Invalid PR alert transfer");
      expect(readFileSync(path, "utf8")).toBe(bytes);
    },
  );

  it("round-trips a durable Cursor correlated baseline before its transcript exists", async () => {
    const dataDir = await newDataDir();
    const session = acceptedSession();
    session.agent = "cursor";
    session.spawnIntent.request.agent = "cursor";
    session.spawnIntent.submission.ackBaseline = {
      agent: "cursor",
      file: null,
      size: 0,
      deliveryId: "12345678-1234-4123-8123-123456789abc",
    };
    writeSession(dataDir, session);
    expect(readSession(dataDir, session.id)?.spawnIntent).toEqual(session.spawnIntent);
    expect(listSessions(dataDir)[0]?.spawnIntent).toEqual(session.spawnIntent);
  });

  it.each([
    { label: "version", patch: { version: 2 } },
    { label: "phase", patch: { phase: "unknown" } },
    {
      label: "preflight authorization marker",
      patch: { keepClaudePreflightAuthorization: "host" },
    },
    { label: "preflight authorization scope", patch: { keepClaudePreflightAuthorization: true } },
    {
      label: "attachment traversal",
      patch: { startupAttachments: [{ id: "../other/file", name: "file" }] },
    },
    {
      label: "attachment data",
      patch: { startupAttachments: [{ id: "file", name: "file", data: "secret" }] },
    },
    { label: "submission state", patch: { submission: { state: "unknown" } } },
    { label: "uncertainty time", patch: { submission: { state: "uncertain" } } },
    {
      label: "ack baseline",
      patch: {
        submission: { state: "pending", ackBaseline: { agent: "codex", offsets: { file: "bad" } } },
      },
    },
    {
      label: "negative baseline",
      patch: {
        submission: { state: "pending", ackBaseline: { agent: "claude", file: "file", size: -1 } },
      },
    },
    {
      label: "uncorrelated Cursor baseline",
      patch: {
        submission: { state: "pending", ackBaseline: { agent: "cursor", file: null, size: 0 } },
      },
    },
    { label: "pane identity", patch: { pane: { pid: 1234, starttime: "bad" } } },
    { label: "mode", patch: { mode: { name: "manager" } } },
    { label: "credentials", patch: { credentials: "secret" } },
    {
      label: "inline attachment",
      patch: { request: { project: "api", attachments: [{ name: "file", data: "secret" }] } },
    },
    { label: "config path", patch: { request: { project: "api", configPath: "/tmp/config" } } },
    {
      label: "account credentials",
      patch: { request: { project: "api", authAccountId: "selected", credentials: "secret" } },
    },
    {
      label: "unsupported slot field",
      patch: { request: { project: "api", authAccountId: "selected", slots: { title: "task" } } },
    },
    { label: "null legacy account", patch: { request: { project: "api", claudeAccountId: null } } },
    { label: "project mismatch", patch: { request: { project: "other" } } },
    {
      label: "subscription",
      patch: {
        request: {
          project: "api",
          subscriptions: [{ targetSessionId: "api-2", states: ["unknown"] }],
        },
      },
    },
  ])("rejects corrupt $label instead of stripping durable intent", async ({ patch }) => {
    const dataDir = await newDataDir();
    const session = acceptedSession();
    writeSession(dataDir, session);
    const path = join(dataDir, "sessions", "api", "api-1.json");
    writeFileSync(
      path,
      JSON.stringify({ ...session, spawnIntent: { ...session.spawnIntent, ...patch } }),
    );
    expect(() => readSession(dataDir, session.id)).toThrow("Invalid durable spawn metadata");
    expect(() => listSessions(dataDir)).toThrow("Invalid durable spawn metadata");
  });

  it.each([
    { label: "missing receipt", patch: { spawnReceipt: undefined } },
    {
      label: "receipt version",
      patch: { spawnReceipt: { version: 2, acceptedAt: "2026-10-14T10:00:00.000Z" } },
    },
    { label: "receipt time", patch: { spawnReceipt: { version: 1, acceptedAt: "invalid" } } },
    { label: "terminal intent", patch: { status: "killed" } },
  ])("rejects $label at the write boundary", async ({ patch }) => {
    const dataDir = await newDataDir();
    const session = acceptedSession();
    expect(() => writeSession(dataDir, { ...session, ...patch } as SessionRecord)).toThrow(
      "Invalid durable spawn metadata",
    );
    expect(readSession(dataDir, session.id)).toBeNull();
  });

  it("keeps legacy records compatible without fabricating durable state", async () => {
    const dataDir = await newDataDir();
    const { spawnIntent: _intent, spawnReceipt: _receipt, ...legacy } = acceptedSession();
    writeSession(dataDir, legacy);
    expect(readSession(dataDir, legacy.id)).toMatchObject(legacy);
    expect(readSession(dataDir, legacy.id)).not.toHaveProperty("spawnIntent");
    expect(readSession(dataDir, legacy.id)).not.toHaveProperty("spawnReceipt");
  });

  it("preserves the accepted receipt after retirement and archival", async () => {
    const dataDir = await newDataDir();
    const { spawnIntent: _intent, ...accepted } = acceptedSession();
    const terminal: SessionRecord = { ...accepted, status: "killed" };
    writeSession(dataDir, terminal);
    expect(readSession(dataDir, terminal.id)?.spawnReceipt).toEqual(terminal.spawnReceipt);
    archiveSessions(dataDir, [terminal]);
    expect(listSessions(dataDir)).toEqual([]);
    const archived = JSON.parse(
      readFileSync(join(dataDir, "sessions-archive", "api", "api-1.json"), "utf-8"),
    );
    expect(archived).toMatchObject({ status: "killed", spawnReceipt: terminal.spawnReceipt });
    expect(archived).not.toHaveProperty("spawnIntent");
  });
});

describe("task dispatch publication", () => {
  function queuedSession(): SessionRecord & {
    taskDispatchReceipt: TaskDispatchReceipt;
    spawnIntent: DurableSpawnIntent;
  } {
    const at = "2026-12-31T10:00:00.000Z";
    const id = "api-dispatch";
    return {
      id,
      project: "api",
      workspaceId: id,
      taskId: "7",
      triggerBirthKey: "task-dispatch:dispatch-run",
      triggerBirthRequest: { project: "api", agent: "codex", taskId: "7" },
      agent: "codex",
      prompt: "work on task",
      branch: id,
      worktree: true,
      worktreePath: "/tmp/worktrees/api-dispatch",
      tmuxSession: id,
      launchCommand: "",
      status: "spawning",
      createdAt: at,
      updatedAt: at,
      spawnReceipt: { version: 1, acceptedAt: at },
      spawnIntent: {
        version: 1,
        phase: "queued",
        request: { project: "api", agent: "codex", taskId: "7" },
        defaultBranch: "main",
        preflightBatchId: "batch",
        startupAttachments: [],
        launchSelection: {},
        submission: { state: "pending" },
      },
      taskDispatchReceipt: {
        runId: "dispatch-run",
        project: "api",
        taskId: "7",
        sessionId: id,
        plan: { kind: "fresh", observed: null, homeId: id, branch: id },
      },
    };
  }

  it("rejects a completed Respawn fence on a task dispatch envelope", () => {
    const session = queuedSession();
    session.spawnIntent.completedRespawnSource = completedRespawnSource;

    expect(() => decodeTaskDispatchEnvelope(JSON.stringify(session))).toThrow(
      "Invalid durable spawn metadata: completed respawn source",
    );
  });

  it("rejects a pending completed Respawn fence on a retired task dispatch record", async () => {
    const dataDir = await newDataDir();
    const { spawnIntent: _intent, ...accepted } = queuedSession();
    const session: SessionRecord = {
      ...accepted,
      status: "errored",
      errorSource: "other",
      closeoutOwner: false,
    };
    const corrupt = { ...session, pendingCompletedRespawnSource: completedRespawnSource };
    const error = "Invalid durable spawn metadata: completed respawn source";

    expect(() => writeSession(dataDir, corrupt)).toThrow(error);
    writeSession(dataDir, session);
    writeFileSync(sessionFilePath(dataDir, session.project, session.id), JSON.stringify(corrupt));
    expect(() => readSession(dataDir, session.id)).toThrow(error);
  });

  it("decodes the immutable queued plan for both new and adopted homes", () => {
    const session = queuedSession();
    const joinPlan = {
      kind: "join",
      observed: null,
      homeId: "previous-desk",
      workspacePath: session.worktreePath,
      checkoutIdentity: "2049:315619",
      branch: session.branch,
    };
    expect(decodeTaskDispatchEnvelope(JSON.stringify(session))).toMatchObject(session);
    expect(
      decodeTaskDispatchEnvelope(
        JSON.stringify({
          ...session,
          taskDispatchReceipt: { ...session.taskDispatchReceipt, plan: joinPlan },
        }),
      ).taskDispatchReceipt?.plan,
    ).toEqual(joinPlan);
    expect(() =>
      decodeTaskDispatchEnvelope(
        JSON.stringify({
          ...session,
          taskDispatchReceipt: {
            ...session.taskDispatchReceipt,
            plan: { ...joinPlan, checkoutIdentity: "invalid" },
          },
        }),
      ),
    ).toThrow("task dispatch join worktree plan");
    expect(() =>
      decodeTaskDispatchEnvelope(JSON.stringify({ ...session, worktreePath: "relative/path" })),
    ).toThrow("queued task dispatch envelope");
    expect(() =>
      decodeTaskDispatchEnvelope(JSON.stringify({ ...session, agentLaunchId: "already-launched" })),
    ).toThrow("queued task dispatch envelope");
    expect(() =>
      decodeTaskDispatchEnvelope(
        JSON.stringify({
          ...session,
          spawnIntent: {
            ...session.spawnIntent,
            request: { ...session.spawnIntent.request, taskId: "8" },
          },
        }),
      ),
    ).toThrow("queued task dispatch envelope");
    expect(() => decodeTaskDispatchEnvelope("{")).toThrow("Invalid task dispatch envelope JSON");
  });

  it("publishes once and returns the exact later live and archived winner without a write", async () => {
    const dataDir = await newDataDir();
    const candidate = queuedSession();
    const livePath = sessionFilePath(dataDir, candidate.project, candidate.id);
    const archivePath = join(
      dataDir,
      "sessions-archive",
      candidate.project,
      `${candidate.id}.json`,
    );
    const indexPath = join(dataDir, "sessions", ".index.json");
    const statuses: SessionRecord["status"][] = [];
    const unregister = observeSessionWrites(dataDir, (record) => statuses.push(record.status));
    const onUnexpectedCreate = () => {
      throw new Error("Existing receipt must not recreate");
    };
    try {
      const created = publishTaskDispatchSession(dataDir, candidate, () => {
        expect(existsSync(livePath)).toBe(false);
        expect(existsSync(archivePath)).toBe(false);
        expect(() => withSessionRecordLock(dataDir, candidate, 0, () => {})).toThrow(
          SessionRecordBusyError,
        );
      });
      expect(created).toMatchObject({ kind: "created", record: candidate });
      const publishedInode = statSync(livePath).ino;
      const indexedInode = statSync(indexPath).ino;
      expect(publishTaskDispatchSession(dataDir, candidate, onUnexpectedCreate)).toEqual({
        kind: "live",
        record: created.record,
      });
      expect(statSync(livePath).ino).toBe(publishedInode);
      expect(statSync(indexPath).ino).toBe(indexedInode);
      expect(statuses).toEqual(["spawning"]);

      const { spawnIntent: _intent, ...published } = created.record;
      writeSession(dataDir, { ...published, status: "killed" });
      expect(publishTaskDispatchSession(dataDir, candidate, onUnexpectedCreate)).toMatchObject({
        kind: "live",
        record: { status: "killed", taskDispatchReceipt: candidate.taskDispatchReceipt },
      });
      expect(archiveSessions(dataDir, [published]).archivedIds).toEqual([candidate.id]);
      const archivedInode = statSync(archivePath).ino;
      expect(publishTaskDispatchSession(dataDir, candidate, onUnexpectedCreate)).toMatchObject({
        kind: "archived",
        record: { status: "killed", taskDispatchReceipt: candidate.taskDispatchReceipt },
      });
      expect(statSync(archivePath).ino).toBe(archivedInode);
      expect(existsSync(livePath)).toBe(false);
      expect(statuses).toEqual(["spawning", "killed"]);
    } finally {
      unregister();
    }
  });

  it("leaves the public Session and index absent when the caller refuses creation", async () => {
    const dataDir = await newDataDir();
    const candidate = queuedSession();
    expect(() =>
      publishTaskDispatchSession(dataDir, candidate, () => {
        throw new Error("Stale accepted plan");
      }),
    ).toThrow("Stale accepted plan");
    expect(readSession(dataDir, candidate.id)).toBeNull();
    expect(existsSync(join(dataDir, "sessions", ".index.json"))).toBe(false);
    expect(publishTaskDispatchSession(dataDir, candidate, () => false)).toBeNull();
    expect(readSession(dataDir, candidate.id)).toBeNull();
    expect(publishTaskDispatchSession(dataDir, candidate, () => {}).kind).toBe("created");
    expect(publishTaskDispatchSession(dataDir, candidate, () => false)?.kind).toBe("live");
  });

  it("publishes only the saved binding from a resolved joined authorization", async () => {
    const dataDir = await newDataDir();
    const candidate = queuedSession();
    candidate.taskDispatchReceipt.plan = {
      kind: "join",
      observed: null,
      homeId: "api-home",
      workspacePath: candidate.worktreePath,
      checkoutIdentity: "1:2",
      branch: candidate.branch,
    };
    const auth = {
      sessionId: candidate.id,
      provider: "codex",
      mode: "auto",
      accountId: null,
      effectiveAccountId: "account",
      generation: 1,
    } as const;
    const registration = { ...auth, token: "in-memory-token", endpoint: "http://127.0.0.1:1" };

    expect(
      publishTaskDispatchSession(dataDir, { ...candidate, auth: registration }, () => {}),
    ).toMatchObject({ kind: "created", record: { auth } });
    expect(readSession(dataDir, candidate.id)?.auth).toEqual(auth);
    const saved = readFileSync(sessionFilePath(dataDir, candidate.project, candidate.id), "utf8");
    expect(saved).not.toContain(registration.token);
    expect(saved).not.toContain(registration.endpoint);
  });

  it("syncs the staged and installed Session before the create result and observer", async () => {
    const dataDir = await newDataDir();
    const candidate = queuedSession();
    const target = sessionFilePath(dataDir, candidate.project, candidate.id);
    const writes: string[] = [];
    const unregister = observeSessionWrites(dataDir, () => writes.push("observer"));
    dispatchIo.observe = (action, path) => {
      if (path.startsWith(`${target}.tmp.`)) writes.push(`${action}:stage`);
      else if (path === target) writes.push(`${action}:file`);
      else if (action === "sync") writes.push(path);
    };
    try {
      expect(publishTaskDispatchSession(dataDir, candidate, () => {}).kind).toBe("created");
      expect(writes).toEqual([
        "sync:stage",
        "rename:file",
        "sync:file",
        dirname(target),
        join(dataDir, "sessions"),
        dataDir,
        "observer",
      ]);
    } finally {
      dispatchIo.observe = undefined;
      unregister();
    }
  });

  it("keeps staged and installed sync failures recoverable without acknowledging the outbox", async () => {
    const dataDir = await newDataDir();
    const candidate = queuedSession();
    const target = sessionFilePath(dataDir, candidate.project, candidate.id);
    let mayAcknowledge = false;
    const publish = () => {
      const result = publishTaskDispatchSession(dataDir, candidate, () => {});
      mayAcknowledge = true;
      return result;
    };
    dispatchIo.observe = (action, path) => {
      if (action === "sync" && path.startsWith(`${target}.tmp.`))
        throw new Error("Stage sync failed");
    };
    try {
      expect(publish).toThrow("Stage sync failed");
      expect(mayAcknowledge).toBe(false);
      expect(readdirSync(dirname(target))).toEqual([]);
      dispatchIo.observe = (action, path) => {
        if (action === "sync" && path === dirname(target))
          throw new Error("Publication sync failed");
      };
      expect(publish).toThrow("Publication sync failed");
      expect(mayAcknowledge).toBe(false);
      const installed = statSync(target).ino;
      expect(publish).toThrow("Publication sync failed");
      expect(mayAcknowledge).toBe(false);
      const synced: string[] = [];
      dispatchIo.observe = (action, path) => synced.push(`${action}:${path}`);
      expect(publish()).toMatchObject({ kind: "live", record: candidate });
      expect(mayAcknowledge).toBe(true);
      expect(statSync(target).ino).toBe(installed);
      expect(synced).toEqual(
        [target, dirname(target), join(dataDir, "sessions"), dataDir].map((path) => `sync:${path}`),
      );
    } finally {
      dispatchIo.observe = undefined;
    }
  });

  it("confirms both sides of an archive rename before returning a rediscovered Session", async () => {
    const dataDir = await newDataDir();
    const candidate = queuedSession();
    expect(inspectTaskDispatchSession(dataDir, candidate)).toBeNull();
    expect(existsSync(sessionFilePath(dataDir, candidate.project, candidate.id))).toBe(false);
    const { record } = publishTaskDispatchSession(dataDir, candidate, () => {});
    dispatchIo.observe = () => {
      throw new Error("Receipt inspection must not sync or write");
    };
    try {
      expect(inspectTaskDispatchSession(dataDir, candidate)).toEqual({ kind: "live", record });
    } finally {
      dispatchIo.observe = undefined;
    }
    const { spawnIntent: _intent, ...terminal } = record;
    writeSession(dataDir, { ...terminal, status: "killed" });
    expect(archiveSessions(dataDir, [record]).archivedIds).toEqual([record.id]);
    const archive = join(dataDir, "sessions-archive", candidate.project, `${candidate.id}.json`);
    const formerProject = join(dataDir, "sessions", candidate.project);
    const synced: string[] = [];
    dispatchIo.observe = (action, path) => {
      if (action !== "sync") throw new Error("Rediscovery must not rewrite the record");
      synced.push(path);
    };
    try {
      expect(inspectTaskDispatchSession(dataDir, candidate)).toMatchObject({
        kind: "archived",
        record: { status: "killed", taskDispatchReceipt: candidate.taskDispatchReceipt },
      });
      expect(synced).toEqual([]);
      expect(publishTaskDispatchSession(dataDir, candidate)).toMatchObject({
        kind: "archived",
        record: { status: "killed", taskDispatchReceipt: candidate.taskDispatchReceipt },
      });
      expect(synced).toEqual([
        archive,
        dirname(archive),
        join(dataDir, "sessions-archive"),
        formerProject,
        join(dataDir, "sessions"),
        dataDir,
      ]);
    } finally {
      dispatchIo.observe = undefined;
    }
  });

  it.each(["live", "archived"] as const)(
    "preserves the %s namespace after invalid, linked, or conflicting records",
    async (location) => {
      const dataDir = await newDataDir();
      const candidate = queuedSession();
      const root = location === "live" ? "sessions" : "sessions-archive";
      const projectDir = join(dataDir, root, candidate.project);
      const path = join(projectDir, `${candidate.id}.json`);
      mkdirSync(projectDir, { recursive: true });
      const noCreate = () => {
        throw new Error("Unexpected create");
      };
      writeFileSync(path, "{");
      expect(() => publishTaskDispatchSession(dataDir, candidate, noCreate)).toThrow(
        "Invalid session metadata JSON",
      );
      expect(readFileSync(path, "utf8")).toBe("{");
      await rm(path);
      symlinkSync(join(dataDir, "missing-target"), path);
      expect(() => publishTaskDispatchSession(dataDir, candidate, noCreate)).toThrow(
        "Invalid task dispatch publication file",
      );
      await rm(path);
      const conflicting = JSON.stringify({
        ...candidate,
        triggerBirthKey: "task-dispatch:different-run",
        taskDispatchReceipt: { ...candidate.taskDispatchReceipt, runId: "different-run" },
      });
      writeFileSync(path, conflicting);
      expect(() => inspectTaskDispatchSession(dataDir, candidate)).toThrow(
        "Task dispatch session receipt mismatch",
      );
      expect(() => publishTaskDispatchSession(dataDir, candidate, noCreate)).toThrow(
        "Task dispatch session receipt mismatch",
      );
      expect(readFileSync(path, "utf8")).toBe(conflicting);
    },
  );

  it("rejects a linked project directory and refuses to resolve competing live and archive files", async () => {
    const dataDir = await newDataDir();
    const candidate = queuedSession();
    const root = join(dataDir, "sessions");
    const linkedProject = join(root, candidate.project);
    const noCreate = () => {
      throw new Error("Unexpected create");
    };
    mkdirSync(root, { recursive: true });
    symlinkSync(join(dataDir, "missing-project"), linkedProject);
    expect(() => publishTaskDispatchSession(dataDir, candidate, noCreate)).toThrow(
      "Invalid task dispatch publication directory",
    );
    await rm(linkedProject);
    expect(publishTaskDispatchSession(dataDir, candidate, () => {}).kind).toBe("created");
    const archive = join(dataDir, "sessions-archive", candidate.project);
    mkdirSync(archive, { recursive: true });
    writeFileSync(join(archive, `${candidate.id}.json`), JSON.stringify(candidate));
    expect(() => inspectTaskDispatchSession(dataDir, candidate)).toThrow(
      "Task dispatch session exists both live and archived",
    );
    expect(() => publishTaskDispatchSession(dataDir, candidate, noCreate)).toThrow(
      "Task dispatch session exists both live and archived",
    );
    expect(readSession(dataDir, candidate.id)?.taskDispatchReceipt).toEqual(
      candidate.taskDispatchReceipt,
    );
  });
});

describe("session workspaceId normalization", () => {
  const legacyBase = {
    project: "api",
    agent: "claude" as const,
    prompt: "ship it",
    branch: "api-1",
    worktree: true,
    worktreePath: "/tmp/spur-worktrees/api/api-1",
    launchCommand: "claude",
    status: "running" as const,
    createdAt: "2026-03-18T10:00:00.000Z",
    updatedAt: "2026-03-18T10:01:00.000Z",
  };

  it("publishes normalized reset metadata after commit and unregisters synchronous observers", async () => {
    const dataDir = await newDataDir();
    const record: SessionRecord = {
      ...legacyBase,
      id: "api-1",
      tmuxSession: "api-1",
      rateLimitedAt: "2026-03-18T10:00:00.000Z",
      rateLimitResetAt: "2026-03-18T12:00:00+01:00",
    };
    const seen: SessionRecord[] = [];
    const unregister = observeSessionWrites(dataDir, (current) => {
      expect(readSession(dataDir, current.id)).toEqual(current);
      seen.push(current);
    });
    try {
      writeSession(dataDir, record);
      expect(readSession(dataDir, record.id)?.rateLimitResetAt).toBe("2026-03-18T11:00:00.000Z");
      writeSession(dataDir, { ...record, status: "completed" });
      expect(readSession(dataDir, record.id)).not.toHaveProperty("rateLimitedAt");
      expect(readSession(dataDir, record.id)).not.toHaveProperty("rateLimitResetAt");
      expect(seen.map((session) => session.status)).toEqual(["running", "completed"]);
    } finally {
      unregister();
    }
    writeSession(dataDir, record);
    expect(seen).toHaveLength(2);
  });

  it("propagates observer failure after committed status", async () => {
    const dataDir = await newDataDir();
    const record: SessionRecord = { ...legacyBase, id: "api-1", tmuxSession: "api-1" };
    const unregister = observeSessionWrites(dataDir, () => {
      throw new Error("journal failed");
    });
    expect(() => writeSession(dataDir, record)).toThrow("journal failed");
    expect(readSession(dataDir, record.id)?.status).toBe("running");
    unregister();
  });

  it("survives a write/read round-trip", async () => {
    // Guards the whitelist trap: normalizeSessionRecord drops any field it
    // does not list, and its own default would then silently re-derive
    // workspaceId, hiding the loss behind a plausible value.
    const dataDir = await newDataDir();
    writeSession(dataDir, {
      ...legacyBase,
      id: "api-2",
      workspaceId: "api-1",
      tmuxSession: "api-2",
    });

    expect(readSession(dataDir, "api-2")?.workspaceId).toBe("api-1");
  });

  it("keeps a captured empty terminal slot state distinct from legacy records", async () => {
    const dataDir = await newDataDir();
    const record: SessionRecord = {
      ...legacyBase,
      id: "api-1",
      tmuxSession: "api-1",
      status: "completed",
      terminalSlotsCaptured: true,
      slots: { links: [] },
    };
    writeSession(dataDir, record);
    expect(readSession(dataDir, record.id)).toMatchObject({ terminalSlotsCaptured: true });
    expect(readSession(dataDir, record.id)).not.toHaveProperty("slots");

    writeSession(dataDir, { ...record, terminalSlotsCaptured: false } as unknown as SessionRecord);
    expect(readSession(dataDir, record.id)).not.toHaveProperty("terminalSlotsCaptured");
  });

  it("persists a rate-limit clear fence and drops malformed provenance", async () => {
    const dataDir = await newDataDir();
    const record: SessionRecord = { ...legacyBase, id: "api-2", tmuxSession: "api-2" };
    const fence = {
      agentLaunchId: "launch-1",
      sourceOrdinals: { "/transcript.jsonl": 2 },
      paneLatched: true,
    };
    writeSession(dataDir, { ...record, rateLimitClearFence: fence });
    expect(readSession(dataDir, record.id)?.rateLimitClearFence).toEqual(fence);
    writeSession(dataDir, {
      ...record,
      rateLimitClearFence: { ...fence, sourceOrdinals: { "/transcript.jsonl": -1 } },
    });
    expect(readSession(dataDir, record.id)?.rateLimitClearFence).toBeUndefined();
  });

  it("persists the claude status owner and drops a malformed one", async () => {
    const dataDir = await newDataDir();
    const record: SessionRecord = { ...legacyBase, id: "api-2", tmuxSession: "api-2" };
    const owner = {
      agentLaunchId: "launch-1",
      agentSessionId: "ses_1",
      pid: 4242,
      procStart: "777",
    };
    writeSession(dataDir, { ...record, claudeStatusOwner: owner });
    expect(readSession(dataDir, record.id)?.claudeStatusOwner).toEqual(owner);
    const { procStart: _procStart, ...withoutProcStart } = owner;
    writeSession(dataDir, { ...record, claudeStatusOwner: withoutProcStart });
    expect(readSession(dataDir, record.id)?.claudeStatusOwner).toEqual(withoutProcStart);
    for (const malformed of [
      { ...owner, pid: 0 },
      { ...owner, agentLaunchId: 7 },
      { ...owner, procStart: "" },
    ]) {
      writeSession(dataDir, {
        ...record,
        claudeStatusOwner: malformed as unknown as NonNullable<SessionRecord["claudeStatusOwner"]>,
      });
      expect(readSession(dataDir, record.id)?.claudeStatusOwner).toBeUndefined();
    }
  });

  it("persists the restore idle baseline and accepts legacy records without one", async () => {
    const dataDir = await newDataDir();
    const record: SessionRecord = { ...legacyBase, id: "api-1", tmuxSession: "api-1" };
    const restoredAt = "2026-03-18T10:05:00.000Z";
    writeSession(dataDir, { ...record, restoredAt });
    expect(readSession(dataDir, record.id)?.restoredAt).toBe(restoredAt);
    writeSession(dataDir, record);
    expect(readSession(dataDir, record.id)?.restoredAt).toBeUndefined();
    writeSession(dataDir, { ...record, restoredAt: "invalid" });
    expect(readSession(dataDir, record.id)?.restoredAt).toBeUndefined();
  });

  it("persists only valid error provenance beside an error", async () => {
    const dataDir = await newDataDir();
    const record: SessionRecord = {
      ...legacyBase,
      id: "api-1",
      tmuxSession: "api-1",
      error: "Agent runtime exited unexpectedly.",
      errorSource: "inferred_runtime_exit",
    };
    writeSession(dataDir, record);
    expect(readSession(dataDir, record.id)?.errorSource).toBe("inferred_runtime_exit");

    writeSession(dataDir, { ...record, errorSource: "runtime_probe" });
    expect(readSession(dataDir, record.id)?.errorSource).toBe("runtime_probe");
    writeSession(dataDir, { ...record, errorSource: "other" });
    expect(readSession(dataDir, record.id)?.errorSource).toBe("other");

    writeSession(dataDir, { ...record, errorSource: "invalid" } as unknown as SessionRecord);
    expect(readSession(dataDir, record.id)?.errorSource).toBeUndefined();

    const { error: _error, ...withoutError } = record;
    writeSession(dataDir, withoutError);
    expect(readSession(dataDir, record.id)?.errorSource).toBeUndefined();

    const { errorSource: _errorSource, ...legacy } = record;
    writeSession(dataDir, legacy);
    expect(readSession(dataDir, record.id)?.errorSource).toBeUndefined();
  });

  it("derives it from the legacy deskId of a record written before the field existed", async () => {
    const dataDir = await newDataDir();
    const legacy = { ...legacyBase, id: "api-2", deskId: "api-1", tmuxSession: "api-2" };
    writeSession(dataDir, legacy as SessionRecord);

    expect(readSession(dataDir, "api-2")?.workspaceId).toBe("api-1");
  });

  it("falls back to the session's own id for a legacy record with neither field", async () => {
    const dataDir = await newDataDir();
    writeSession(dataDir, { ...legacyBase, id: "api-1", tmuxSession: "api-1" } as SessionRecord);

    expect(readSession(dataDir, "api-1")?.workspaceId).toBe("api-1");
  });

  it("prefers workspaceId over a stale legacy deskId", async () => {
    const dataDir = await newDataDir();
    writeSession(dataDir, {
      ...legacyBase,
      id: "api-2",
      workspaceId: "api-9",
      deskId: "api-1",
      tmuxSession: "api-2",
    });

    expect(readSession(dataDir, "api-2")?.workspaceId).toBe("api-9");
  });

  it("preserves explicit closeout ownership through a write/read round-trip", async () => {
    const dataDir = await newDataDir();
    writeSession(dataDir, {
      ...legacyBase,
      id: "api-2",
      workspaceId: "api-1",
      tmuxSession: "api-2",
      closeoutOwner: true,
    });

    expect(readSession(dataDir, "api-2")?.closeoutOwner).toBe(true);
  });

  it.each([undefined, -1, 0, 3, 4, 1.5, "3"])(
    "validates automatic reminder counters: %s",
    async (attempts) => {
      const dataDir = await newDataDir();
      writeSession(dataDir, {
        ...legacyBase,
        id: "api-2",
        tmuxSession: "api-2",
        serverErrorReactivationAttempts: attempts,
        todoNudge: { fingerprint: "a".repeat(64), attempts },
      } as SessionRecord);
      const restored = readSession(dataDir, "api-2");
      const valid =
        typeof attempts === "number" &&
        Number.isInteger(attempts) &&
        attempts >= 0 &&
        attempts <= 3;
      expect(restored?.serverErrorReactivationAttempts).toBe(valid ? attempts : undefined);
      expect(restored?.todoNudge).toEqual(
        valid ? { fingerprint: "a".repeat(64), attempts } : undefined,
      );
    },
  );

  it("round-trips snapshotNudge and drops a malformed fingerprint", async () => {
    const dataDir = await newDataDir();
    writeSession(dataDir, {
      ...legacyBase,
      id: "api-2",
      tmuxSession: "api-2",
      snapshotNudge: { fingerprint: "b".repeat(64), attempts: 2 },
    });
    expect(readSession(dataDir, "api-2")?.snapshotNudge).toEqual({
      fingerprint: "b".repeat(64),
      attempts: 2,
    });
    writeSession(dataDir, {
      ...legacyBase,
      id: "api-3",
      tmuxSession: "api-3",
      snapshotNudge: { fingerprint: "invalid", attempts: 1 },
    });
    expect(readSession(dataDir, "api-3")?.snapshotNudge).toBeUndefined();
  });

  it("round-trips Waiting automation and drops invalid counters and timestamps", async () => {
    const dataDir = await newDataDir();
    const taskReminder = {
      revision: 2,
      attempts: 3,
      attemptedAt: "2026-11-01T00:00:00.000Z",
      clarified: true,
      escalated: true,
    } as const;
    const record = { ...legacyBase, id: "api-2", tmuxSession: "api-2", taskReminder };
    writeSession(dataDir, record);
    expect(readSession(dataDir, record.id)?.taskReminder).toEqual(taskReminder);
    for (const malformed of [
      { ...taskReminder, revision: -1 },
      { ...taskReminder, revision: Number.MAX_SAFE_INTEGER + 1 },
      { ...taskReminder, attempts: 0 },
      { ...taskReminder, attempts: 4 },
      { ...taskReminder, attempts: 1.5 },
      { ...taskReminder, attemptedAt: "not a date" },
    ]) {
      writeSession(dataDir, { ...record, taskReminder: malformed });
      expect(readSession(dataDir, record.id)?.taskReminder).toBeUndefined();
    }
  });

  it("normalizes todoHoldWakes", async () => {
    const dataDir = await newDataDir();
    const at = "2026-11-01T00:00:00.000Z";
    const good = {
      itemId: "i1",
      reminders: { count: 3, at },
      wake: { holdEventId: "e1", attempts: 2, at, delivered: true as const },
    };
    const record = { ...legacyBase, id: "api-2", tmuxSession: "api-2" };
    writeSession(dataDir, { ...record, todoHoldWakes: [good] });
    expect(readSession(dataDir, record.id)?.todoHoldWakes).toEqual([good]);
    writeSession(dataDir, {
      ...record,
      todoHoldWakes: [
        good,
        { ...good },
        { itemId: "i2", reminders: { count: 4, at } },
        { itemId: "i3", reminders: { count: 0, at } },
        { itemId: "i4", wake: { holdEventId: "e", attempts: 4, at } },
        { itemId: "i5", wake: { holdEventId: "", attempts: 1, at } },
        { itemId: "i6", reminders: { count: 1, at: "nope" } },
        { itemId: "i7", wake: { holdEventId: "e", attempts: 0, at, delivered: false } },
      ] as never,
    });
    expect(readSession(dataDir, record.id)?.todoHoldWakes).toEqual([
      good,
      { itemId: "i7", wake: { holdEventId: "e", attempts: 0, at } },
    ]);
    writeSession(dataDir, { ...record, todoHoldWakes: "x" as never });
    expect(readSession(dataDir, record.id)?.todoHoldWakes).toBeUndefined();
  });

  it("keeps a wait resume-wake origin", async () => {
    const dataDir = await newDataDir();
    const message = "Spur ToDo wait resolved";
    const origin = { itemId: "i1", eventId: "e1", kind: "wait" as const };
    const record: SessionRecord = {
      ...legacyBase,
      id: "api-2",
      tmuxSession: "api-2",
      queuedMessages: {
        messages: [message],
        awaitingPrompt: true,
        todoResumeWakes: [{ message, origin }],
      },
    };
    writeSession(dataDir, record);
    expect(readSession(dataDir, record.id)?.queuedMessages?.todoResumeWakes).toEqual([
      { message, origin },
    ]);
    writeSession(dataDir, {
      ...record,
      queuedMessages: {
        messages: [message],
        awaitingPrompt: true,
        todoResumeWakes: [{ message, origin: { ...origin, kind: "other" } as never }],
      },
    });
    expect(readSession(dataDir, record.id)?.queuedMessages?.todoResumeWakes).toEqual([
      { message, origin: { itemId: "i1", eventId: "e1" } },
    ]);
  });

  it("round-trips authChangePing and drops malformed claims", async () => {
    const dataDir = await newDataDir();
    const claim = { key: "2:backup", attempts: 2, pinged: false };
    writeSession(dataDir, {
      ...legacyBase,
      id: "api-2",
      tmuxSession: "api-2",
      authChangePing: claim,
    });
    expect(readSession(dataDir, "api-2")?.authChangePing).toEqual(claim);
    for (const bad of [
      { ...claim, key: "" },
      { ...claim, attempts: 3 },
      { ...claim, attempts: -1 },
      { ...claim, pinged: "yes" },
    ]) {
      writeSession(dataDir, {
        ...legacyBase,
        id: "api-3",
        tmuxSession: "api-3",
        authChangePing: bad,
      } as SessionRecord);
      expect(readSession(dataDir, "api-3")?.authChangePing).toBeUndefined();
    }
  });

  it("drops a malformed ToDo reminder fingerprint", async () => {
    const dataDir = await newDataDir();
    writeSession(dataDir, {
      ...legacyBase,
      id: "api-2",
      tmuxSession: "api-2",
      todoNudge: { fingerprint: "invalid", attempts: 3 },
    });
    expect(readSession(dataDir, "api-2")?.todoNudge).toBeUndefined();
  });

  it.each([
    { name: "exclusive writable worktree", overrides: {}, expected: true },
    { name: "restricted worktree", overrides: { restrictWrites: true }, expected: false },
    { name: "shared checkout", overrides: { worktree: false }, expected: false },
    { name: "reused workspace", overrides: { workspaceId: "api-1" }, expected: false },
    { name: "malformed ownership", overrides: { closeoutOwner: "yes" }, expected: true },
  ])(
    "derives conservative ownership for a legacy $name record",
    async ({ overrides, expected }) => {
      const dataDir = await newDataDir();
      writeSession(dataDir, {
        ...legacyBase,
        ...overrides,
        id: "api-2",
        tmuxSession: "api-2",
      } as SessionRecord);

      expect(readSession(dataDir, "api-2")?.closeoutOwner).toBe(expected);
    },
  );
});

describe("task-status persistence", () => {
  const base: SessionRecord = {
    id: "api-1",
    project: "api",
    agent: "claude",
    prompt: "ship it",
    branch: "feature/task-status",
    worktree: true,
    worktreePath: "/tmp/worktree",
    tmuxSession: "api-1",
    launchCommand: "claude",
    status: "running",
    agentLaunchId: "launch-a",
    createdAt: "2026-11-15T00:00:00Z",
    updatedAt: "2026-11-15T00:00:00Z",
  };
  it("round-trips a declaration across cache reloads and drops it on a new launch", async () => {
    const dataDir = await newDataDir();
    const taskStatus = {
      state: "completed",
      revision: 2,
      agentLaunchId: "launch-a",
      updatedAt: "2026-11-15T00:00:00Z",
    } as const;
    writeSession(dataDir, { ...base, taskStatusRevision: 2, taskStatus });
    expect(readSession(dataDir, base.id)).toMatchObject({ taskStatusRevision: 2, taskStatus });
    writeSession(dataDir, {
      ...base,
      agentLaunchId: "launch-b",
      taskStatusRevision: 2,
      taskStatus,
    });
    expect(readSession(dataDir, base.id)?.taskStatus).toBeUndefined();
  });
  it("accepts legacy absence and omits malformed optional values", async () => {
    const dataDir = await newDataDir();
    writeSession(dataDir, base);
    expect(readSession(dataDir, base.id)?.taskStatusRevision).toBeUndefined();
    writeSession(dataDir, {
      ...base,
      taskStatusRevision: -1,
      taskStatus: {
        state: "completed",
        revision: 0,
        agentLaunchId: "launch-a",
        updatedAt: "invalid",
      },
    });
    expect(readSession(dataDir, base.id)?.taskStatus).toBeUndefined();
    expect(readSession(dataDir, base.id)?.taskStatusRevision).toBeUndefined();
  });
  it("round-trips notifiedDeclaration and drops non-strings", async () => {
    const dataDir = await newDataDir();
    writeSession(dataDir, { ...base, notifiedDeclaration: "launch-a:0:2026-11-15T00:00:00Z:bare" });
    expect(readSession(dataDir, base.id)?.notifiedDeclaration).toBe(
      "launch-a:0:2026-11-15T00:00:00Z:bare",
    );
    writeSession(dataDir, { ...base, notifiedDeclaration: 7 as unknown as string });
    expect(readSession(dataDir, base.id)?.notifiedDeclaration).toBeUndefined();
  });
  it("round-trips taskStatusWriteSeq and drops invalid values", async () => {
    const dataDir = await newDataDir();
    writeSession(dataDir, { ...base, taskStatusWriteSeq: 3 });
    expect(readSession(dataDir, base.id)?.taskStatusWriteSeq).toBe(3);
    writeSession(dataDir, { ...base, taskStatusWriteSeq: -1 });
    expect(readSession(dataDir, base.id)?.taskStatusWriteSeq).toBeUndefined();
  });
  it("round-trips lastDeliveredDeclaration and drops non-strings", async () => {
    const dataDir = await newDataDir();
    const subscription = {
      id: "sub-1",
      targetSessionId: "api-2",
      states: ["needs_input" as const],
      createdAt: "2026-11-15T00:00:00Z",
      updatedAt: "2026-11-15T00:00:00Z",
    };
    writeSession(dataDir, {
      ...base,
      stateSubscriptions: [{ ...subscription, lastDeliveredDeclaration: "key-1" }],
    });
    expect(readSession(dataDir, base.id)?.stateSubscriptions?.[0]?.lastDeliveredDeclaration).toBe(
      "key-1",
    );
    writeSession(dataDir, {
      ...base,
      stateSubscriptions: [{ ...subscription, lastDeliveredDeclaration: 5 as unknown as string }],
    });
    expect(
      readSession(dataDir, base.id)?.stateSubscriptions?.[0]?.lastDeliveredDeclaration,
    ).toBeUndefined();
  });
});

describe("handoff idempotency receipt", () => {
  const base: SessionRecord = {
    id: "api-1",
    project: "api",
    agent: "claude",
    prompt: "ship it",
    branch: "feature/handoff",
    worktree: true,
    worktreePath: "/tmp/worktree",
    tmuxSession: "api-1",
    launchCommand: "claude",
    status: "completed",
    createdAt: "2026-11-15T00:00:00Z",
    updatedAt: "2026-11-15T00:00:00Z",
  };
  it("keeps a valid receipt and drops a malformed one", async () => {
    const dataDir = await newDataDir();
    const handoffIdempotency = {
      key: "h1",
      request: { agent: "cursor" as const },
      successorId: "api-2",
      movedTodoItems: 3,
    };
    writeSession(dataDir, { ...base, handoffIdempotency });
    expect(readSession(dataDir, base.id)?.handoffIdempotency).toEqual(handoffIdempotency);
    for (const broken of [
      { ...handoffIdempotency, key: "" },
      { ...handoffIdempotency, successorId: "" },
      { ...handoffIdempotency, movedTodoItems: -1 },
      { ...handoffIdempotency, movedTodoItems: 1.5 },
      { ...handoffIdempotency, request: "cursor" },
    ]) {
      writeSession(dataDir, { ...base, handoffIdempotency: broken } as unknown as SessionRecord);
      expect(readSession(dataDir, base.id)).not.toHaveProperty("handoffIdempotency");
    }
  });
});

describe("handoff source marker", () => {
  const base: SessionRecord = {
    id: "api-2",
    project: "api",
    agent: "claude",
    prompt: "ship it",
    branch: "feature/handoff",
    worktree: true,
    worktreePath: "/tmp/worktree",
    tmuxSession: "api-2",
    launchCommand: "claude",
    status: "spawning",
    createdAt: "2026-11-15T00:00:00Z",
    updatedAt: "2026-11-15T00:00:00Z",
  };
  it("persists a non-empty source id and drops an empty or non-string one", async () => {
    const dataDir = await newDataDir();
    writeSession(dataDir, { ...base, handoffSourceId: "api-1" });
    expect(readSession(dataDir, base.id)?.handoffSourceId).toBe("api-1");
    for (const broken of ["", 7, null]) {
      writeSession(dataDir, { ...base, handoffSourceId: broken } as unknown as SessionRecord);
      expect(readSession(dataDir, base.id)).not.toHaveProperty("handoffSourceId");
    }
  });
  it("persists an unconfirmed launch only with its handoff source", async () => {
    const dataDir = await newDataDir();
    writeSession(dataDir, { ...base, handoffSourceId: "api-1", handoffLaunchUnconfirmed: true });
    expect(readSession(dataDir, base.id)?.handoffLaunchUnconfirmed).toBe(true);
    writeSession(dataDir, { ...base, handoffLaunchUnconfirmed: true });
    expect(readSession(dataDir, base.id)).not.toHaveProperty("handoffLaunchUnconfirmed");
  });
});

describe("staleSidecars", () => {
  const base = {
    project: "api",
    agent: "claude" as const,
    prompt: "ship it",
    branch: "api-1",
    worktree: true,
    worktreePath: "/tmp/spur-worktrees/api/api-1",
    launchCommand: "claude",
    status: "stopped" as const,
    stopReason: "stale_timeout" as const,
    createdAt: "2026-03-18T10:00:00.000Z",
    updatedAt: "2026-03-18T10:01:00.000Z",
  };

  it("survives a write/read round-trip alongside stopReason: stale_timeout", async () => {
    // Guards the whitelist trap: normalizeSessionRecord drops any optional
    // field it does not explicitly list, silently, with no error — the same
    // trap workspaceId and sidecarProcs above pin.
    const dataDir = await newDataDir();
    writeSession(dataDir, {
      ...base,
      id: "api-1",
      tmuxSession: "api-1",
      staleSidecars: ["proxy", "dev"],
    });

    const read = readSession(dataDir, "api-1");
    expect(read?.stopReason).toBe("stale_timeout");
    expect(read?.staleSidecars).toEqual(["proxy", "dev"]);
  });

  it("omits the field entirely for a record that never had it", async () => {
    const dataDir = await newDataDir();
    writeSession(dataDir, { ...base, id: "api-1", tmuxSession: "api-1" });

    expect(readSession(dataDir, "api-1")).not.toHaveProperty("staleSidecars");
  });
});

describe("tokenUsage", () => {
  it("persists budget approval through disk reload", async () => {
    const dataDir = await newDataDir();
    writeSession(dataDir, {
      ...base,
      id: "api-1",
      tmuxSession: "api-1",
      status: "budget_limited",
      stopReason: "token_budget",
      tokenBudgetOverride: true,
    });
    expect(readSession(dataDir, "api-1")).toMatchObject({
      status: "budget_limited",
      tokenBudgetOverride: true,
    });
  });

  it("normalizes legacy token budget stops to budget_limited", async () => {
    const dataDir = await newDataDir();
    writeSession(dataDir, {
      ...base,
      id: "api-1",
      tmuxSession: "api-1",
      stopReason: "token_budget",
    });
    expect(readSession(dataDir, "api-1")?.status).toBe("budget_limited");
  });

  const base = {
    project: "api",
    agent: "claude" as const,
    prompt: "ship it",
    branch: "api-1",
    worktree: true,
    worktreePath: "/tmp/spur-worktrees/api/api-1",
    launchCommand: "claude",
    status: "stopped" as const,
    createdAt: "2026-03-18T10:00:00.000Z",
    updatedAt: "2026-03-18T10:01:00.000Z",
  };

  it("survives the session metadata whitelist", async () => {
    const dataDir = await newDataDir();
    writeSession(dataDir, {
      id: "api-1",
      project: "api",
      agent: "codex",
      prompt: "ship it",
      branch: "api-1",
      worktree: true,
      worktreePath: "/tmp/spur-worktrees/api/api-1",
      tmuxSession: "api-1",
      launchCommand: "codex",
      status: "running",
      createdAt: "2026-03-18T10:00:00.000Z",
      updatedAt: "2026-03-18T10:01:00.000Z",
      tokenUsage: {
        provider: "codex",
        inputTokens: 80,
        outputTokens: 20,
        totalTokens: 100,
        generations: {
          "codex:thread": { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
        },
      },
    });
    expect(readSession(dataDir, "api-1")?.tokenUsage?.totalTokens).toBe(100);
  });

  it("migrates valid legacy baselines and rejects aggregate overflow", async () => {
    const dataDir = await newDataDir();
    const record = {
      ...base,
      id: "api-1",
      tmuxSession: "api-1",
      tokenUsage: {
        provider: "claude",
        inputTokens: 80,
        outputTokens: 20,
        totalTokens: 100,
        sources: {
          first: { inputTokens: 40, outputTokens: 10, totalTokens: 50 },
        },
      },
    } as unknown as SessionRecord;
    writeSession(dataDir, record);
    expect(readSession(dataDir, "api-1")?.tokenUsage?.generations).toEqual({
      first: { inputTokens: 40, outputTokens: 10, totalTokens: 50 },
      "legacy:claude": { inputTokens: 40, outputTokens: 10, totalTokens: 50 },
    });

    writeSession(dataDir, {
      ...record,
      tokenUsage: {
        provider: "claude",
        inputTokens: 80,
        outputTokens: 20,
        totalTokens: 100,
        sources: {
          first: { inputTokens: 60, outputTokens: 20, totalTokens: 80 },
          second: { inputTokens: 60, outputTokens: 20, totalTokens: 80 },
        },
      },
    } as unknown as SessionRecord);
    expect(readSession(dataDir, "api-1")).not.toHaveProperty("tokenUsage");
  });

  it("preserves complete optional components and rejects subset violations", async () => {
    const dataDir = await newDataDir();
    const record = {
      ...base,
      id: "api-1",
      tmuxSession: "api-1",
      tokenUsage: {
        provider: "opencode",
        inputTokens: 80,
        outputTokens: 20,
        totalTokens: 100,
        cacheReadInputTokens: 30,
        cacheWriteInputTokens: 10,
        reasoningOutputTokens: 5,
        generations: {
          generation: {
            inputTokens: 80,
            outputTokens: 20,
            totalTokens: 100,
            cacheReadInputTokens: 30,
            cacheWriteInputTokens: 10,
            reasoningOutputTokens: 5,
          },
        },
      },
    } as unknown as SessionRecord;
    writeSession(dataDir, record);
    expect(readSession(dataDir, "api-1")?.tokenUsage?.reasoningOutputTokens).toBe(5);

    writeSession(dataDir, {
      ...record,
      tokenUsage: {
        ...record.tokenUsage,
        cacheReadInputTokens: 81,
        generations: {
          generation: {
            ...record.tokenUsage?.generations.generation,
            cacheReadInputTokens: 81,
          },
        },
      },
    } as unknown as SessionRecord);
    expect(readSession(dataDir, "api-1")).not.toHaveProperty("tokenUsage");

    writeSession(dataDir, {
      ...record,
      tokenUsage: {
        ...record.tokenUsage,
        cacheReadInputTokens: 50,
        cacheWriteInputTokens: 40,
        generations: {
          generation: {
            ...record.tokenUsage?.generations.generation,
            cacheReadInputTokens: 50,
            cacheWriteInputTokens: 40,
          },
        },
      },
    } as unknown as SessionRecord);
    expect(readSession(dataDir, "api-1")).not.toHaveProperty("tokenUsage");
  });

  it.each([
    { provider: "codex", inputTokens: 80, outputTokens: 20, totalTokens: 100 },
    {
      provider: "unknown",
      inputTokens: 80,
      outputTokens: 20,
      totalTokens: 100,
      sources: { source: { inputTokens: 80, outputTokens: 20, totalTokens: 100 } },
    },
    {
      provider: "codex",
      inputTokens: "80",
      outputTokens: 20,
      totalTokens: 100,
      sources: { source: { inputTokens: 80, outputTokens: 20, totalTokens: 100 } },
    },
    {
      provider: "codex",
      inputTokens: 80,
      outputTokens: 20,
      totalTokens: 100,
      sources: {},
    },
    {
      provider: "codex",
      inputTokens: 80,
      outputTokens: 20,
      totalTokens: 100,
      sources: { source: { inputTokens: 80, outputTokens: -1, totalTokens: 100 } },
    },
    {
      provider: "codex",
      inputTokens: 8,
      outputTokens: 2,
      totalTokens: 10,
      sources: { source: { inputTokens: 80, outputTokens: 20, totalTokens: 100 } },
    },
  ])("discards incomplete or invalid persisted token usage %#", async (tokenUsage) => {
    const dataDir = await newDataDir();
    const session = {
      id: "api-1",
      project: "api",
      agent: "codex",
      prompt: "ship it",
      branch: "api-1",
      worktree: true,
      worktreePath: "/tmp/spur-worktrees/api/api-1",
      tmuxSession: "api-1",
      launchCommand: "codex",
      status: "running",
      createdAt: "2026-03-18T10:00:00.000Z",
      updatedAt: "2026-03-18T10:01:00.000Z",
      tokenUsage,
    } as unknown as SessionRecord;
    writeSession(dataDir, session);

    expect(readSession(dataDir, "api-1")).not.toHaveProperty("tokenUsage");
  });

  it("round-trips valid pre-flight usage and drops an invalid cache partition", async () => {
    const dataDir = await newDataDir();
    const session = {
      ...base,
      id: "api-1",
      tmuxSession: "api-1",
      preflightTokenUsage: {
        status: "measured",
        attemptCount: 2,
        unknownAttemptCount: 0,
        providerIterationCount: 3,
        inputTokens: 80,
        outputTokens: 20,
        totalTokens: 100,
        cacheReadInputTokens: 30,
        cacheWriteInputTokens: 10,
        byProvider: {
          claude: {
            inputTokens: 80,
            outputTokens: 20,
            totalTokens: 100,
            cacheReadInputTokens: 30,
            cacheWriteInputTokens: 10,
          },
        },
      },
    } as SessionRecord;
    writeSession(dataDir, session);
    expect(readSession(dataDir, "api-1")?.preflightTokenUsage).toEqual(session.preflightTokenUsage);
    const preflightTokenUsage = session.preflightTokenUsage;
    if (!preflightTokenUsage) throw new Error("missing test pre-flight usage");

    writeSession(dataDir, {
      ...session,
      preflightTokenUsage: {
        ...preflightTokenUsage,
        cacheReadInputTokens: 75,
        cacheWriteInputTokens: 25,
        byProvider: {
          claude: {
            inputTokens: 80,
            outputTokens: 20,
            totalTokens: 100,
            cacheReadInputTokens: 75,
            cacheWriteInputTokens: 25,
          },
        },
      },
    });
    expect(readSession(dataDir, "api-1")).not.toHaveProperty("preflightTokenUsage");
  });
});

describe("sidecarProcs", () => {
  const base = {
    project: "api",
    agent: "claude" as const,
    prompt: "ship it",
    branch: "api-1",
    worktree: true,
    worktreePath: "/tmp/spur-worktrees/api/api-1",
    launchCommand: "claude",
    status: "running" as const,
    createdAt: "2026-03-18T10:00:00.000Z",
    updatedAt: "2026-03-18T10:01:00.000Z",
  };

  it("keeps a valid entry across a write/read round-trip", async () => {
    const dataDir = await newDataDir();
    writeSession(dataDir, {
      ...base,
      id: "api-1",
      tmuxSession: "api-1",
      sidecarProcs: { dev: { pid: 1234, pgid: 1234, starttime: 5678 } },
    });

    expect(readSession(dataDir, "api-1")?.sidecarProcs).toEqual({
      dev: { pid: 1234, pgid: 1234, starttime: 5678 },
    });
  });

  it("drops a malformed entry instead of persisting it", async () => {
    const dataDir = await newDataDir();
    writeSession(dataDir, {
      ...base,
      id: "api-1",
      tmuxSession: "api-1",
      sidecarProcs: {
        dev: { pid: 1234, pgid: 1234, starttime: 5678 },
        broken: { pid: -1, pgid: 0, starttime: NaN } as unknown as {
          pid: number;
          pgid: number;
          starttime: number;
        },
      },
    });

    expect(readSession(dataDir, "api-1")?.sidecarProcs).toEqual({
      dev: { pid: 1234, pgid: 1234, starttime: 5678 },
    });
  });

  it("stays absent on a record written without the field", async () => {
    const dataDir = await newDataDir();
    writeSession(dataDir, { ...base, id: "api-1", tmuxSession: "api-1" });

    expect(readSession(dataDir, "api-1")?.sidecarProcs).toBeUndefined();
  });

  it("drops a null entry instead of throwing on read (hand-edited/corrupted JSON)", async () => {
    // writeSession's own normalizeSessionRecord would filter this out before
    // it ever hits disk, so a bad entry can only originate from a file
    // written outside that path — write raw JSON directly to simulate it.
    const dataDir = await newDataDir();
    const sessionDir = join(dataDir, "sessions", "api");
    const sessionPath = join(sessionDir, "api-1.json");
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      sessionPath,
      `${JSON.stringify({
        ...base,
        id: "api-1",
        tmuxSession: "api-1",
        sidecarProcs: {
          dev: { pid: 1234, pgid: 1234, starttime: 5678 },
          broken: null,
        },
      })}\n`,
    );

    expect(() => readSession(dataDir, "api-1")).not.toThrow();
    expect(readSession(dataDir, "api-1")?.sidecarProcs).toEqual({
      dev: { pid: 1234, pgid: 1234, starttime: 5678 },
    });
  });
});

describe("agentSessionId", () => {
  it("keeps agentSessionId across a write/read round-trip", async () => {
    const dataDir = await newDataDir();
    writeSession(dataDir, {
      project: "api",
      agent: "codex",
      prompt: "ship it",
      branch: "api-1",
      worktree: true,
      worktreePath: "/tmp/spur-worktrees/api/api-1",
      launchCommand: "codex",
      status: "running",
      createdAt: "2026-03-18T10:00:00.000Z",
      updatedAt: "2026-03-18T10:01:00.000Z",
      id: "api-1",
      tmuxSession: "api-1",
      agentSessionId: "native-session-1",
    });

    expect(readSession(dataDir, "api-1")?.agentSessionId).toBe("native-session-1");
  });
});

describe("agentLaunchId", () => {
  it("keeps agentLaunchId across a write/read round-trip", async () => {
    const dataDir = await newDataDir();
    writeSession(dataDir, {
      project: "api",
      agent: "claude",
      prompt: "ship it",
      branch: "api-1",
      worktree: true,
      worktreePath: "/tmp/spur-worktrees/api/api-1",
      launchCommand: "claude",
      status: "running",
      createdAt: "2026-03-18T10:00:00.000Z",
      updatedAt: "2026-03-18T10:01:00.000Z",
      id: "api-1",
      tmuxSession: "api-1",
      agentLaunchId: "launch-generation-1",
    });

    expect(readSession(dataDir, "api-1")?.agentLaunchId).toBe("launch-generation-1");
  });
});

describe("session metadata PR migration", () => {
  it("repairs the session index after a fallback scan", async () => {
    const dataDir = await newDataDir();
    const session: SessionRecord = {
      id: "api-1",
      project: "api",
      workspaceId: "api-1",
      agent: "claude",
      prompt: "ship it",
      branch: "api-1",
      worktree: true,
      worktreePath: "/tmp/spur-worktrees/api/api-1",
      tmuxSession: "api-1",
      launchCommand: "claude",
      status: "running",
      createdAt: "2026-03-18T10:00:00.000Z",
      updatedAt: "2026-03-18T10:01:00.000Z",
    };

    writeSession(dataDir, session);
    writeFileSync(
      join(dataDir, "sessions", ".index.json"),
      JSON.stringify({ "api-1": "sessions/missing/api-1.json" }, null, 2),
      "utf8",
    );

    expect(readSession(dataDir, "api-1")).toEqual(expect.objectContaining({ id: "api-1" }));
    expect(JSON.parse(readFileSync(join(dataDir, "sessions", ".index.json"), "utf-8"))).toEqual({
      "api-1": "sessions/api/api-1.json",
    });
  });

  it("persists a native session.pr binding when reading a legacy GitHub pr slot", async () => {
    const dataDir = await newDataDir();
    const sessionDir = join(dataDir, "sessions", "api");
    const sessionPath = join(sessionDir, "api-a1b2.json");
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      sessionPath,
      `${JSON.stringify(
        {
          id: "api-a1b2",
          project: "api",
          agent: "claude",
          prompt: "fix the bug",
          branch: "feature/native-pr-binding",
          worktree: true,
          worktreePath: "/tmp/spur-worktrees/api-a1b2",
          tmuxSession: "api-a1b2",
          launchCommand: "claude",
          status: "running",
          createdAt: "2026-04-26T09:00:00.000Z",
          updatedAt: "2026-04-26T09:00:00.000Z",
          slots: {
            title: "Investigate CI",
            links: [
              { label: "tracker", url: "https://tracker.example.com/TASK-9" },
              { label: "pr", url: "https://github.com/acme/api/pull/42" },
            ],
          },
        },
        null,
        2,
      )}\n`,
    );

    expect(readSession(dataDir, "api-a1b2")).toMatchObject({
      pr: {
        number: 42,
        repo: "acme/api",
        url: "https://github.com/acme/api/pull/42",
      },
      slots: {
        title: "Investigate CI",
        links: [{ label: "tracker", url: "https://tracker.example.com/TASK-9" }],
      },
    });

    expect(JSON.parse(readFileSync(sessionPath, "utf-8"))).toMatchObject({
      pr: {
        number: 42,
        repo: "acme/api",
        url: "https://github.com/acme/api/pull/42",
      },
      slots: {
        title: "Investigate CI",
        links: [{ label: "tracker", url: "https://tracker.example.com/TASK-9" }],
      },
    });
  });

  it("does not rewrite non-GitHub pr links into native bindings", async () => {
    const dataDir = await newDataDir();
    const sessionDir = join(dataDir, "sessions", "api");
    const sessionPath = join(sessionDir, "api-a1b2.json");
    mkdirSync(sessionDir, { recursive: true });
    const original = {
      id: "api-a1b2",
      project: "api",
      agent: "claude",
      prompt: "fix the bug",
      branch: "feature/native-pr-binding",
      worktree: true,
      worktreePath: "/tmp/spur-worktrees/api-a1b2",
      tmuxSession: "api-a1b2",
      launchCommand: "claude",
      status: "running",
      createdAt: "2026-04-26T09:00:00.000Z",
      updatedAt: "2026-04-26T09:00:00.000Z",
      slots: {
        links: [{ label: "pr", url: "https://example.com/review/42" }],
      },
    };
    writeFileSync(sessionPath, `${JSON.stringify(original, null, 2)}\n`);

    const session = readSession(dataDir, "api-a1b2");
    expect(session?.pr).toBeUndefined();
    expect(session?.slots).toEqual(original.slots);

    expect(JSON.parse(readFileSync(sessionPath, "utf-8"))).toEqual(original);
  });

  it("rewrites legacy github-pr GitLab links into generic pr slots", async () => {
    const dataDir = await newDataDir();
    const sessionDir = join(dataDir, "sessions", "api");
    const sessionPath = join(sessionDir, "api-a1b2.json");
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      sessionPath,
      `${JSON.stringify(
        {
          id: "api-a1b2",
          project: "api",
          agent: "claude",
          prompt: "fix the bug",
          branch: "feature/native-pr-binding",
          worktree: true,
          worktreePath: "/tmp/spur-worktrees/api-a1b2",
          tmuxSession: "api-a1b2",
          launchCommand: "claude",
          status: "running",
          createdAt: "2026-04-26T09:00:00.000Z",
          updatedAt: "2026-04-26T09:00:00.000Z",
          slots: {
            links: [{ label: "github-pr", url: "https://gitlab.com/acme/api/-/merge_requests/42" }],
          },
        },
        null,
        2,
      )}\n`,
    );

    expect(readSession(dataDir, "api-a1b2")).toMatchObject({
      slots: {
        links: [{ label: "pr", url: "https://gitlab.com/acme/api/-/merge_requests/42" }],
      },
    });

    expect(JSON.parse(readFileSync(sessionPath, "utf-8"))).toMatchObject({
      slots: {
        links: [{ label: "pr", url: "https://gitlab.com/acme/api/-/merge_requests/42" }],
      },
    });
  });

  it("preserves planMode and selfDestruct when writing and reading a session record", async () => {
    const dataDir = await newDataDir();
    const session: SessionRecord = {
      id: "api-1",
      project: "api",
      agent: "cursor",
      planMode: true,
      selfDestruct: {
        enabled: true,
        conditions: "tests pass",
      },
      prompt: "ship it",
      branch: "api-1",
      worktree: true,
      worktreePath: "/tmp/spur-worktrees/api/api-1",
      tmuxSession: "api-1",
      launchCommand: "agent --force --sandbox disabled --plan",
      status: "running",
      createdAt: "2026-03-18T10:00:00.000Z",
      updatedAt: "2026-03-18T10:01:00.000Z",
    };

    writeSession(dataDir, session);

    expect(readSession(dataDir, "api-1")).toEqual(
      expect.objectContaining({
        planMode: true,
        selfDestruct: {
          enabled: true,
          conditions: "tests pass",
        },
      }),
    );
  });

  it("preserves mode when writing and reading a session record", async () => {
    const dataDir = await newDataDir();
    const session: SessionRecord = {
      id: "api-1",
      project: "api",
      agent: "claude",
      mode: "council",
      prompt: "ship it",
      branch: "api-1",
      worktree: true,
      worktreePath: "/tmp/spur-worktrees/api/api-1",
      tmuxSession: "api-1",
      launchCommand: "claude --dangerously-skip-permissions",
      status: "running",
      createdAt: "2026-03-18T10:00:00.000Z",
      updatedAt: "2026-03-18T10:01:00.000Z",
    };

    writeSession(dataDir, session);

    expect(readSession(dataDir, "api-1")).toEqual(expect.objectContaining({ mode: "council" }));
  });

  it.each([undefined, "manual-claim-roundtrip"])(
    "preserves wake state with claim %s when writing, reading, and listing session records",
    async (dispatchClaimId) => {
      const dataDir = await newDataDir();
      const session: SessionRecord = {
        id: "api-1",
        project: "api",
        agent: "claude",
        prompt: "ship it",
        branch: "api-1",
        worktree: true,
        worktreePath: "/tmp/spur-worktrees/api/api-1",
        tmuxSession: "api-1",
        launchCommand: "claude",
        status: "running",
        createdAt: "2026-03-18T10:00:00.000Z",
        updatedAt: "2026-03-18T10:01:00.000Z",
        scheduledWake: {
          dueAt: "2026-03-18T10:06:00.000Z",
          message: "Check once",
        },
        intervalWake: {
          nextDueAt: "2026-03-18T10:06:00.000Z",
          intervalMs: 300_000,
          message: "Check CI",
          stopCondition: "CI is green",
          ...(dispatchClaimId === undefined ? {} : { dispatchClaimId }),
        },
        dailyWake: {
          dailyAt: ["09:30", "17:45"],
          nextDueAt: "2026-03-19T09:30:00.000Z",
          message: "Check daily state",
          stopCondition: "Daily checks done",
        },
      };

      writeSession(dataDir, session);

      const rawSession = JSON.parse(
        readFileSync(join(dataDir, "sessions", "api", "api-1.json"), "utf-8"),
      );
      expect(rawSession).toEqual(
        expect.objectContaining({
          scheduledWake: session.scheduledWake,
          intervalWake: session.intervalWake,
          dailyWake: session.dailyWake,
        }),
      );
      expect(readSession(dataDir, "api-1")).toEqual(
        expect.objectContaining({
          scheduledWake: session.scheduledWake,
          intervalWake: session.intervalWake,
          dailyWake: session.dailyWake,
        }),
      );
      expect(listSessions(dataDir)).toEqual([
        expect.objectContaining({
          scheduledWake: session.scheduledWake,
          intervalWake: session.intervalWake,
          dailyWake: session.dailyWake,
        }),
      ]);
    },
  );

  it("preserves claudeAccountId when writing, reading, and listing session records", async () => {
    const dataDir = await newDataDir();
    const session: SessionRecord = {
      id: "api-1",
      project: "api",
      agent: "claude",
      prompt: "ship it",
      branch: "api-1",
      worktree: true,
      worktreePath: "/tmp/spur-worktrees/api/api-1",
      tmuxSession: "api-1",
      launchCommand: "claude",
      status: "running",
      claudeAccountId: "acc-2",
      createdAt: "2026-03-18T10:00:00.000Z",
      updatedAt: "2026-03-18T10:01:00.000Z",
    };

    writeSession(dataDir, session);

    const rawSession = JSON.parse(
      readFileSync(join(dataDir, "sessions", "api", "api-1.json"), "utf-8"),
    );
    expect(rawSession).toEqual(expect.objectContaining({ claudeAccountId: "acc-2" }));
    expect(readSession(dataDir, "api-1")).toEqual(
      expect.objectContaining({ claudeAccountId: "acc-2" }),
    );
    expect(listSessions(dataDir)).toEqual([expect.objectContaining({ claudeAccountId: "acc-2" })]);
  });

  it("preserves restrictWrites when writing and reading a session record", async () => {
    const dataDir = await newDataDir();
    const session: SessionRecord = {
      id: "api-1",
      project: "api",
      agent: "claude",
      restrictWrites: true,
      prompt: "review only",
      branch: "api-1",
      worktree: true,
      worktreePath: "/tmp/spur-worktrees/api/api-1",
      tmuxSession: "api-1",
      launchCommand: "claude --dangerously-skip-permissions",
      status: "running",
      createdAt: "2026-03-18T10:00:00.000Z",
      updatedAt: "2026-03-18T10:01:00.000Z",
    };

    writeSession(dataDir, session);

    expect(readSession(dataDir, "api-1")).toEqual(
      expect.objectContaining({ restrictWrites: true }),
    );
  });

  it("preserves allowedTriggers when writing and reading a session record", async () => {
    const dataDir = await newDataDir();
    const session: SessionRecord = {
      id: "api-1",
      project: "api",
      agent: "claude",
      allowedTriggers: [],
      prompt: "review only",
      branch: "api-1",
      worktree: true,
      worktreePath: "/tmp/spur-worktrees/api/api-1",
      tmuxSession: "api-1",
      launchCommand: "claude --dangerously-skip-permissions",
      status: "running",
      createdAt: "2026-03-18T10:00:00.000Z",
      updatedAt: "2026-03-18T10:01:00.000Z",
    };

    writeSession(dataDir, session);

    expect(readSession(dataDir, "api-1")).toEqual(expect.objectContaining({ allowedTriggers: [] }));
  });

  it("keeps blockedTriggerNotices string array and drops malformed values", async () => {
    const dataDir = await newDataDir();
    const session: SessionRecord = {
      id: "api-1",
      project: "api",
      agent: "claude",
      prompt: "own closeout",
      branch: "api-1",
      worktree: true,
      worktreePath: "/tmp/spur-worktrees/api/api-1",
      tmuxSession: "api-1",
      launchCommand: "claude --dangerously-skip-permissions",
      status: "running",
      createdAt: "2026-03-18T10:00:00.000Z",
      updatedAt: "2026-03-18T10:01:00.000Z",
    };

    writeSession(dataDir, { ...session, blockedTriggerNotices: ["a"] });
    expect(readSession(dataDir, "api-1")?.blockedTriggerNotices).toEqual(["a"]);

    for (const malformed of ["x", [1], ["a", 1]]) {
      writeSession(dataDir, {
        ...session,
        blockedTriggerNotices: malformed as unknown as string[],
      });
      expect(readSession(dataDir, "api-1")?.blockedTriggerNotices).toBeUndefined();
    }
  });

  it("preserves serverErrorAt when writing and reading a session record", async () => {
    const dataDir = await newDataDir();
    const session: SessionRecord = {
      id: "api-1",
      project: "api",
      agent: "claude",
      serverErrorAt: "2026-03-18T10:05:00.000Z",
      prompt: "review only",
      branch: "api-1",
      worktree: true,
      worktreePath: "/tmp/spur-worktrees/api/api-1",
      tmuxSession: "api-1",
      launchCommand: "claude --dangerously-skip-permissions",
      status: "running",
      createdAt: "2026-03-18T10:00:00.000Z",
      updatedAt: "2026-03-18T10:01:00.000Z",
    };

    writeSession(dataDir, session);

    expect(readSession(dataDir, "api-1")).toEqual(
      expect.objectContaining({ serverErrorAt: "2026-03-18T10:05:00.000Z" }),
    );
    expect(listSessions(dataDir)).toEqual([
      expect.objectContaining({ serverErrorAt: "2026-03-18T10:05:00.000Z" }),
    ]);
  });

  it("preserves model, explicit reasoning and originalTaskPrompt across later writes", async () => {
    // normalizeSessionRecord rebuilds the record field by field, so an
    // optional SessionRecord field missing from its whitelist is silently
    // dropped on the very next write — spawn persists both of these and every
    // later write (a state transition, markOpened) would erase them.
    const dataDir = await newDataDir();
    const session: SessionRecord = {
      id: "api-1",
      project: "api",
      agent: "claude",
      model: "opus",
      reasoningEffort: "high",
      prompt: "ship it (with orchestrator preamble)",
      originalTaskPrompt: "ship it",
      branch: "api-1",
      worktree: true,
      worktreePath: "/tmp/spur-worktrees/api/api-1",
      tmuxSession: "api-1",
      launchCommand: "claude --dangerously-skip-permissions",
      status: "running",
      createdAt: "2026-03-18T10:00:00.000Z",
      updatedAt: "2026-03-18T10:01:00.000Z",
    };

    writeSession(dataDir, session);

    expect(readSession(dataDir, "api-1")).toEqual(
      expect.objectContaining({
        model: "opus",
        reasoningEffort: "high",
        originalTaskPrompt: "ship it",
      }),
    );
    expect(listSessions(dataDir)).toEqual([
      expect.objectContaining({
        model: "opus",
        reasoningEffort: "high",
        originalTaskPrompt: "ship it",
      }),
    ]);
    const stored = readSession(dataDir, "api-1");
    expect(stored).toBeDefined();
    if (!stored) throw new Error("Missing persisted session");
    writeSession(dataDir, { ...stored, status: "stopped" });
    expect(readSession(dataDir, "api-1")?.reasoningEffort).toBe("high");
    const { reasoningEffort: _effort, ...legacy } = session;
    writeSession(dataDir, legacy);
    expect(readSession(dataDir, "api-1")).not.toHaveProperty("reasoningEffort");
  });

  it("keeps submitUnconfirmedAt across an unrelated later write and drops it once cleared", async () => {
    const dataDir = await newDataDir();
    writeSession(dataDir, {
      id: "api-1",
      project: "api",
      agent: "codex",
      prompt: "ship it",
      branch: "api-1",
      worktree: true,
      worktreePath: "/tmp/spur-worktrees/api/api-1",
      tmuxSession: "api-1",
      launchCommand: "codex",
      status: "running",
      createdAt: "2026-03-18T10:00:00.000Z",
      updatedAt: "2026-03-18T10:01:00.000Z",
      submitUnconfirmedAt: "2026-03-18T10:00:30.000Z",
      submitRequeuedMessage: "typed once",
      submitFailedMessage: { message: "typed twice", at: "2026-03-18T10:01:30.000Z" },
    });
    const first = readSession(dataDir, "api-1");
    if (!first) throw new Error("record missing");
    writeSession(dataDir, { ...first, updatedAt: "2026-03-18T10:02:00.000Z" });

    expect(readSession(dataDir, "api-1")?.submitUnconfirmedAt).toBe("2026-03-18T10:00:30.000Z");
    // The re-queue budget survives a write, and so a restart.
    expect(readSession(dataDir, "api-1")?.submitRequeuedMessage).toBe("typed once");
    expect(readSession(dataDir, "api-1")?.submitFailedMessage).toEqual({
      message: "typed twice",
      at: "2026-03-18T10:01:30.000Z",
    });
    expect(listSessions(dataDir)[0]?.submitUnconfirmedAt).toBe("2026-03-18T10:00:30.000Z");

    const { submitUnconfirmedAt: _cleared, ...confirmed } = first;
    writeSession(dataDir, confirmed);
    expect(readSession(dataDir, "api-1")?.submitUnconfirmedAt).toBeUndefined();
  });

  it("migrates a hold persisted under the old launchUnconfirmedAt name, writing only the new one", async () => {
    const dataDir = await newDataDir();
    const legacy = {
      id: "api-1",
      project: "api",
      agent: "codex" as const,
      prompt: "ship it",
      branch: "api-1",
      worktree: true,
      worktreePath: "/tmp/spur-worktrees/api/api-1",
      tmuxSession: "api-1",
      launchCommand: "codex",
      status: "running" as const,
      createdAt: "2026-03-18T10:00:00.000Z",
      updatedAt: "2026-03-18T10:01:00.000Z",
      launchUnconfirmedAt: "2026-03-18T10:00:30.000Z",
    };
    writeSession(dataDir, legacy as unknown as SessionRecord);

    const migrated = readSession(dataDir, "api-1");
    expect(migrated?.submitUnconfirmedAt).toBe("2026-03-18T10:00:30.000Z");
    expect(migrated).not.toHaveProperty("launchUnconfirmedAt");
    expect(listSessions(dataDir)[0]?.submitUnconfirmedAt).toBe("2026-03-18T10:00:30.000Z");
  });

  it("keeps queuedMessageTyped across an unrelated later write and drops it once cleared", async () => {
    const dataDir = await newDataDir();
    const typed = {
      message: "typed text",
      typedAt: "2026-03-18T10:00:30.000Z",
      ackBaseline: { agent: "codex" as const, offsets: { "/s/rollout.jsonl": 120 } },
    };
    writeSession(dataDir, {
      id: "api-1",
      project: "api",
      agent: "codex",
      prompt: "ship it",
      branch: "api-1",
      worktree: true,
      worktreePath: "/tmp/spur-worktrees/api/api-1",
      tmuxSession: "api-1",
      launchCommand: "codex",
      status: "running",
      createdAt: "2026-03-18T10:00:00.000Z",
      updatedAt: "2026-03-18T10:01:00.000Z",
      queuedMessageTyped: typed,
    });
    const first = readSession(dataDir, "api-1");
    if (!first) throw new Error("record missing");
    writeSession(dataDir, { ...first, updatedAt: "2026-03-18T10:02:00.000Z" });

    expect(readSession(dataDir, "api-1")?.queuedMessageTyped).toEqual(typed);
    expect(listSessions(dataDir)[0]?.queuedMessageTyped).toEqual(typed);

    const { queuedMessageTyped: _cleared, ...acked } = first;
    writeSession(dataDir, acked);
    expect(readSession(dataDir, "api-1")?.queuedMessageTyped).toBeUndefined();
  });

  it("persists ToDo wake origin throughout the queued, typed and failed records", async () => {
    const dataDir = await newDataDir();
    const message = "Continue after Resume";
    const origin = { itemId: "work", eventId: "release" };
    const at = "2026-03-18T10:00:30.000Z";
    const queued: SessionRecord = {
      id: "api-1",
      project: "api",
      agent: "codex",
      prompt: "ship it",
      branch: "api-1",
      worktree: true,
      worktreePath: "/tmp/spur-worktrees/api/api-1",
      tmuxSession: "api-1",
      launchCommand: "codex",
      status: "running",
      createdAt: at,
      updatedAt: at,
      queuedMessages: {
        messages: [message],
        awaitingPrompt: true,
        todoResumeWakes: [
          { message, origin },
          { message: "Removed wake", origin },
        ],
      },
    };
    writeSession(dataDir, queued);
    const stored = readSession(dataDir, queued.id);
    expect(stored?.queuedMessages?.todoResumeWakes).toEqual([{ message, origin }]);
    if (!stored) throw new Error("Missing persisted fixture");
    const { queuedMessages: _queue, ...base } = stored;

    const typed = { message, typedAt: at, todoResumeWake: origin };
    writeSession(dataDir, { ...base, queuedMessageTyped: typed, submitUnconfirmedAt: at });
    expect(readSession(dataDir, queued.id)?.queuedMessageTyped).toEqual(typed);

    const failed = { message, at, todoResumeWake: origin };
    writeSession(dataDir, { ...base, submitFailedMessage: failed });
    expect(readSession(dataDir, queued.id)?.submitFailedMessage).toEqual(failed);
    expect(listSessions(dataDir)[0]?.submitFailedMessage).toEqual(failed);
  });

  it.each([undefined, "expanded-command"] as const)(
    "round trips the cold acknowledgement fence and ignores the obsolete ACK mode (%s)",
    async (mode) => {
      const dataDir = await newDataDir();
      const messages = [mode ? "/first" : "first", "second"];
      const queuedMessages = {
        messages,
        awaitingPrompt: true,
        coldInput: {
          agentSessionId: "native-id",
          messages,
          restoreAttempted: true as const,
          attempt: {
            message: mode ? "/first" : "decorated first",
            typedAt: "2026-03-18T10:00:30.000Z",
            ackBaseline: { agent: "opencode" as const, sessionId: "native-id", after: null },
            ...(mode ? { openCodeAckMode: mode } : {}),
            ...(!mode ? { queueMessage: "first" } : {}),
          },
        },
      };
      writeSession(dataDir, {
        id: "api-1",
        project: "api",
        agent: "opencode",
        agentSessionId: "native-id",
        prompt: "ship it",
        branch: "api-1",
        worktree: true,
        worktreePath: "/tmp/spur-worktrees/api/api-1",
        tmuxSession: "api-1",
        launchCommand: "opencode",
        status: "running",
        createdAt: "2026-03-18T10:00:00.000Z",
        updatedAt: "2026-03-18T10:01:00.000Z",
        queuedMessages,
      });
      const { openCodeAckMode: _obsolete, ...attempt } = queuedMessages.coldInput.attempt;
      const expected = { ...queuedMessages, coldInput: { ...queuedMessages.coldInput, attempt } };
      expect(readSession(dataDir, "api-1")?.queuedMessages).toEqual(expected);
      expect(listSessions(dataDir)[0]?.queuedMessages).toEqual(expected);
    },
  );

  it("keeps every agent's ack baseline shape on the typed marker and drops a malformed one alone", async () => {
    const dataDir = await newDataDir();
    const base = {
      id: "api-1",
      project: "api",
      agent: "claude" as const,
      prompt: "ship it",
      branch: "api-1",
      worktree: true,
      worktreePath: "/tmp/spur-worktrees/api/api-1",
      tmuxSession: "api-1",
      launchCommand: "claude",
      status: "running" as const,
      createdAt: "2026-03-18T10:00:00.000Z",
      updatedAt: "2026-03-18T10:01:00.000Z",
    };
    const typedAt = "2026-03-18T10:00:30.000Z";
    const baselines: SubmitAckBaseline[] = [
      { agent: "claude", file: "/c.jsonl", size: 7 },
      { agent: "cursor", file: "/k.jsonl", size: 9 },
      { agent: "cursor", file: null, size: 0, deliveryId: "a1111111-1111-4111-8111-111111111111" },
      {
        agent: "cursor",
        file: "/k.jsonl",
        size: 9,
        deliveryId: "a1111111-1111-4111-8111-111111111111",
      },
      { agent: "cursor", file: "/k.jsonl", size: 9, rotated: { file: "/r.jsonl", size: 40 } },
      { agent: "opencode", sessionId: "ses_1", after: { createdMs: 200, id: "msg_2" } },
      { agent: "opencode", sessionId: "ses_1", after: null },
    ];
    for (const ackBaseline of baselines) {
      writeSession(dataDir, {
        ...base,
        queuedMessageTyped: { message: "m", typedAt, ackBaseline },
      });
      expect(readSession(dataDir, "api-1")?.queuedMessageTyped).toEqual({
        message: "m",
        typedAt,
        ackBaseline,
      });
    }
    const malformed = { agent: "claude", size: "x" } as unknown as {
      agent: "claude";
      file: string;
      size: number;
    };
    writeSession(dataDir, {
      ...base,
      queuedMessageTyped: { message: "m", typedAt, ackBaseline: malformed },
    });
    expect(readSession(dataDir, "api-1")?.queuedMessageTyped).toEqual({ message: "m", typedAt });
    for (const invalid of [
      { agent: "cursor", file: "/k.jsonl", size: 9, deliveryId: "invalid" },
      { agent: "cursor", file: null, size: 0 },
      { agent: "cursor", file: null, size: 1, deliveryId: "a1111111-1111-4111-8111-111111111111" },
    ]) {
      writeSession(dataDir, {
        ...base,
        queuedMessageTyped: {
          message: "m",
          typedAt,
          ackBaseline: invalid as unknown as SubmitAckBaseline,
        },
      });
      expect(readSession(dataDir, "api-1")?.queuedMessageTyped).toEqual({ message: "m", typedAt });
    }
    // Only cursor may carry a pending (null) file.
    const claudeNullFile = { agent: "claude", file: null, size: 0 } as unknown as SubmitAckBaseline;
    writeSession(dataDir, {
      ...base,
      queuedMessageTyped: { message: "m", typedAt, ackBaseline: claudeNullFile },
    });
    expect(readSession(dataDir, "api-1")?.queuedMessageTyped).toEqual({ message: "m", typedAt });
    // A malformed rotation entry drops alone; the pinned offset survives.
    const badRotation = {
      agent: "cursor",
      file: "/k.jsonl",
      size: 9,
      rotated: { file: 3 },
    } as unknown as SubmitAckBaseline;
    writeSession(dataDir, {
      ...base,
      queuedMessageTyped: { message: "m", typedAt, ackBaseline: badRotation },
    });
    expect(readSession(dataDir, "api-1")?.queuedMessageTyped?.ackBaseline).toEqual({
      agent: "cursor",
      file: "/k.jsonl",
      size: 9,
    });
  });
});

const sessionBase = {
  project: "api",
  agent: "claude" as const,
  prompt: "ship it",
  branch: "api-1",
  worktree: true,
  worktreePath: "/tmp/spur-worktrees/api/api-1",
  launchCommand: "claude",
  status: "completed" as const,
  createdAt: "2026-03-18T10:00:00.000Z",
  updatedAt: "2026-03-18T10:01:00.000Z",
};

describe("archiveSessions", () => {
  it("moves a member's record and log shard out of listSessions/readSession/.index.json in one rewrite", async () => {
    const dataDir = await newDataDir();
    writeSession(dataDir, { ...sessionBase, id: "api-1", tmuxSession: "api-1" });
    appendEventLog(dataDir, {
      event: "session.test",
      level: "info",
      sessionId: "api-1",
      message: "hello",
    });
    const shardDir = join(dataDir, "sessions", "api-1");
    expect(existsSync(shardDir)).toBe(true);

    const result = archiveSessions(dataDir, [{ id: "api-1", project: "api" }]);

    expect(result.archivedIds).toEqual(["api-1"]);
    expect(readSession(dataDir, "api-1")).toBeNull();
    expect(listSessions(dataDir)).toEqual([]);
    expect(existsSync(shardDir)).toBe(false);
    expect(existsSync(join(result.archiveDir, "api", "api-1", "events.jsonl"))).toBe(true);
    const index = JSON.parse(
      readFileSync(join(dataDir, "sessions", ".index.json"), "utf-8"),
    ) as Record<string, string>;
    expect(index["api-1"]).toBeUndefined();
  });

  it("restores an archived record by moving the file back", async () => {
    const dataDir = await newDataDir();
    writeSession(dataDir, { ...sessionBase, id: "api-1", tmuxSession: "api-1" });
    const { archiveDir } = archiveSessions(dataDir, [{ id: "api-1", project: "api" }]);
    expect(readSession(dataDir, "api-1")).toBeNull();

    mkdirSync(join(dataDir, "sessions", "api"), { recursive: true });
    const { renameSync } = await import("node:fs");
    renameSync(
      join(archiveDir, "api", "api-1.json"),
      join(dataDir, "sessions", "api", "api-1.json"),
    );

    expect(readSession(dataDir, "api-1")?.id).toBe("api-1");
    expect(listSessions(dataDir).map((s) => s.id)).toEqual(["api-1"]);
  });

  it("archives every member of a group and leaves other records untouched", async () => {
    const dataDir = await newDataDir();
    writeSession(dataDir, { ...sessionBase, id: "api-1", tmuxSession: "api-1" });
    writeSession(dataDir, { ...sessionBase, id: "api-2", tmuxSession: "api-2" });
    writeSession(dataDir, { ...sessionBase, id: "api-3", tmuxSession: "api-3" });

    archiveSessions(dataDir, [
      { id: "api-1", project: "api" },
      { id: "api-2", project: "api" },
    ]);

    expect(
      listSessions(dataDir)
        .map((s) => s.id)
        .sort(),
    ).toEqual(["api-3"]);
    expect(readSession(dataDir, "api-3")?.id).toBe("api-3");
  });

  it("keeps an anchor held by a remaining record of another project", async () => {
    const dataDir = await newDataDir();
    writeSession(dataDir, { ...sessionBase, id: "api-1", tmuxSession: "api-1" });
    writeSession(dataDir, {
      ...sessionBase,
      id: "web-2",
      project: "web",
      tmuxSession: "web-2",
      status: "stopped",
      workspaceId: "api-1",
    });

    const result = archiveSessions(dataDir, [{ id: "api-1", project: "api" }]);

    expect(result.archivedIds).toEqual([]);
    expect(result.retainedAnchorIds).toEqual(["api-1"]);
    expect(readSession(dataDir, "api-1")?.id).toBe("api-1");
    const index = JSON.parse(
      readFileSync(join(dataDir, "sessions", ".index.json"), "utf-8"),
    ) as Record<string, string>;
    expect(index["api-1"]).toBeDefined();
  });

  it("keeps the anchor of a running dependent and still archives unrelated members", async () => {
    const dataDir = await newDataDir();
    writeSession(dataDir, { ...sessionBase, id: "api-1", tmuxSession: "api-1" });
    writeSession(dataDir, {
      ...sessionBase,
      id: "api-2",
      tmuxSession: "api-2",
      status: "running",
      workspaceId: "api-1",
    });
    writeSession(dataDir, { ...sessionBase, id: "api-3", tmuxSession: "api-3" });

    const result = archiveSessions(dataDir, [
      { id: "api-1", project: "api" },
      { id: "api-3", project: "api" },
    ]);

    expect(result.archivedIds).toEqual(["api-3"]);
    expect(result.retainedAnchorIds).toEqual(["api-1"]);
    expect(readSession(dataDir, "api-1")).not.toBeNull();
    expect(readSession(dataDir, "api-3")).toBeNull();
  });

  it("keeps the anchor of a remaining completed dependent", async () => {
    const dataDir = await newDataDir();
    writeSession(dataDir, { ...sessionBase, id: "api-1", tmuxSession: "api-1" });
    writeSession(dataDir, {
      ...sessionBase,
      id: "api-2",
      tmuxSession: "api-2",
      status: "completed",
      workspaceId: "api-1",
    });

    const result = archiveSessions(dataDir, [{ id: "api-1", project: "api" }]);

    expect(result.retainedAnchorIds).toEqual(["api-1"]);
    expect(readSession(dataDir, "api-1")).not.toBeNull();
  });

  it("archives an anchor together with all its dependents", async () => {
    const dataDir = await newDataDir();
    writeSession(dataDir, { ...sessionBase, id: "api-1", tmuxSession: "api-1" });
    writeSession(dataDir, {
      ...sessionBase,
      id: "api-2",
      tmuxSession: "api-2",
      workspaceId: "api-1",
    });

    const result = archiveSessions(dataDir, [
      { id: "api-1", project: "api" },
      { id: "api-2", project: "api" },
    ]);

    expect(result.archivedIds.sort()).toEqual(["api-1", "api-2"]);
    expect(result.retainedAnchorIds).toEqual([]);
    expect(listSessions(dataDir)).toEqual([]);
  });

  it("keeps an anchor referenced only by a legacy deskId", async () => {
    const dataDir = await newDataDir();
    writeSession(dataDir, { ...sessionBase, id: "api-1", tmuxSession: "api-1" });
    const dir = join(dataDir, "sessions", "api");
    writeFileSync(
      join(dir, "api-2.json"),
      JSON.stringify({
        ...sessionBase,
        id: "api-2",
        tmuxSession: "api-2",
        deskId: "api-1",
        status: "stopped",
      }),
      "utf-8",
    );

    const result = archiveSessions(dataDir, [{ id: "api-1", project: "api" }]);

    expect(result.retainedAnchorIds).toEqual(["api-1"]);
    expect(readSession(dataDir, "api-1")).not.toBeNull();
  });
});

describe("listArchivedSessions", () => {
  function archiveRecords(dataDir: string, ids: string[]): void {
    for (const id of ids) {
      writeSession(dataDir, { ...sessionBase, id, tmuxSession: id });
    }
    archiveSessions(
      dataDir,
      ids.map((id) => ({ id, project: "api" })),
    );
  }

  it("skips an invalid archived record and keeps the rest", async () => {
    const dataDir = await newDataDir();
    archiveRecords(dataDir, ["api-1", "api-2"]);
    writeFileSync(join(dataDir, "sessions-archive", "api", "api-2.json"), "{}", "utf-8");

    const sessions = listArchivedSessions(dataDir, () => true);

    expect(sessions.map((session) => session.id)).toEqual(["api-1"]);
  });

  it("skips an archived record with malformed auth metadata and keeps the rest", async () => {
    const dataDir = await newDataDir();
    archiveRecords(dataDir, ["api-1", "api-2"]);
    const path = join(dataDir, "sessions-archive", "api", "api-2.json");
    const record = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
    writeFileSync(path, JSON.stringify({ ...record, auth: { sessionId: 7 } }), "utf-8");

    const sessions = listArchivedSessions(dataDir, () => true);

    expect(sessions.map((session) => session.id)).toEqual(["api-1"]);
  });

  it("runs the include predicate before parsing the file", async () => {
    const dataDir = await newDataDir();
    archiveRecords(dataDir, ["api-1", "api-2"]);
    // Parsing a directory throws EISDIR, a plain Error that is not skipped as invalid metadata.
    const excluded = join(dataDir, "sessions-archive", "api", "api-2.json");
    await rm(excluded);
    mkdirSync(excluded);
    const seen: string[] = [];

    const sessions = listArchivedSessions(dataDir, (project, id) => {
      seen.push(`${project}/${id}`);
      return id === "api-1";
    });

    expect(sessions.map((session) => session.id)).toEqual(["api-1"]);
    expect(seen.sort()).toEqual(["api/api-1", "api/api-2"]);
  });

  it("scopes the archive listing to selected projects and refreshes moved and replaced records", async () => {
    const dataDir = await newDataDir();
    archiveRecords(dataDir, ["api-1"]);
    const root = join(dataDir, "sessions-archive");
    const projectDir = join(root, "api");
    const path = join(projectDir, "api-1.json");
    mkdirSync(join(root, "other", "unreadable.json"), { recursive: true });
    const old = new Date("2026-03-18T10:02:00.000Z");
    utimesSync(projectDir, old, old);
    utimesSync(path, old, old);
    const list = () => listArchivedSessions(dataDir, () => true, new Set(["api"]));
    const [original] = list();
    expect(original?.id).toBe("api-1");
    expect(list()[0]).toBe(original);

    const replacement = `${path}.replacement`;
    writeFileSync(replacement, readFileSync(path, "utf-8").replace("ship it", "test it"));
    utimesSync(replacement, old, old);
    renameSync(replacement, path);
    expect(list()[0]?.prompt).toBe("test it");

    renameSync(path, join(dataDir, "sessions", "api", "api-1.json"));
    expect(list()).toEqual([]);
    expect(listSessions(dataDir)[0]?.prompt).toBe("test it");
    archiveSessions(dataDir, [{ id: "api-1", project: "api" }]);
    expect(list()[0]?.prompt).toBe("test it");
  });

  it("returns nothing without an archive", async () => {
    expect(listArchivedSessions(await newDataDir(), () => true)).toEqual([]);
  });
});

describe("listSessions concurrency", () => {
  it("skips a record file removed mid-scan", async () => {
    const dataDir = await newDataDir();
    writeSession(dataDir, { ...sessionBase, id: "api-1", tmuxSession: "api-1" });
    const path = join(dataDir, "sessions", "api", "api-1.json");
    const { rmSync } = await import("node:fs");
    rmSync(path);

    expect(listSessions(dataDir)).toEqual([]);
  });

  it("skips a corrupt record file and logs once", async () => {
    const dataDir = await newDataDir();
    const dir = join(dataDir, "sessions", "api");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "api-1.json"), "{not json", "utf-8");
    expect(listSessions(dataDir)).toEqual([]);

    writeSession(dataDir, { ...sessionBase, id: "api-2", tmuxSession: "api-2" });
    expect(listSessions(dataDir).map((s) => s.id)).toEqual(["api-2"]);
    expect(invalidEntries(dataDir)).toHaveLength(1);
  });

  it("skips a live record with malformed auth metadata, logs it, and readSession throws", async () => {
    const dataDir = await newDataDir();
    writeSession(dataDir, { ...sessionBase, id: "api-1", tmuxSession: "api-1" });
    writeSession(dataDir, { ...sessionBase, id: "api-2", tmuxSession: "api-2" });
    const path = join(dataDir, "sessions", "api", "api-2.json");
    const record = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
    writeFileSync(path, JSON.stringify({ ...record, auth: { sessionId: 7 } }), "utf-8");

    expect(listSessions(dataDir).map((s) => s.id)).toEqual(["api-1"]);
    expect(invalidEntries(dataDir)).toHaveLength(1);
    expect(invalidEntries(dataDir)[0]?.message).toContain("auth");
    expect(() => readSession(dataDir, "api-2")).toThrow();
  });
});

function invalidEntries(dataDir: string) {
  return readEventLog(dataDir).filter((entry) => entry.event === "session.record.invalid");
}

function writeRawSession(dataDir: string, id: string, body: unknown): string {
  const dir = join(dataDir, "sessions", "api");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${id}.json`);
  writeFileSync(path, typeof body === "string" ? body : JSON.stringify(body), "utf-8");
  return path;
}

const REQUIRED_SESSION_FIELDS = [
  "id",
  "project",
  "agent",
  "prompt",
  "branch",
  "worktree",
  "worktreePath",
  "tmuxSession",
  "launchCommand",
  "status",
  "createdAt",
  "updatedAt",
] as const;

describe("session record shape guard", () => {
  const full = (id: string): Record<string, unknown> => ({
    ...sessionBase,
    id,
    tmuxSession: id,
  });
  const incident = (id: string): Record<string, unknown> => {
    const { prompt: _prompt, launchCommand: _launch, ...rest } = full(id);
    return { ...rest, workspaceId: id, closeoutOwner: "x", pr: null, error: "boom" };
  };

  it("readSession throws on the incident key set", async () => {
    const dataDir = await newDataDir();
    writeRawSession(dataDir, "api-1", incident("api-1"));
    expect(() => readSession(dataDir, "api-1")).toThrow(
      /Invalid session metadata shape at .*api-1\.json/,
    );
  });

  it("listSessions returns only the valid sibling of the incident record", async () => {
    const dataDir = await newDataDir();
    writeRawSession(dataDir, "api-1", incident("api-1"));
    writeRawSession(dataDir, "api-2", full("api-2"));
    expect(listSessions(dataDir).map((s) => s.id)).toEqual(["api-2"]);
  });

  it.each(REQUIRED_SESSION_FIELDS)("readSession throws when %s is missing", async (field) => {
    const dataDir = await newDataDir();
    const body = Object.fromEntries(Object.entries(full("api-1")).filter(([key]) => key !== field));
    writeRawSession(dataDir, "api-1", body);
    expect(() => readSession(dataDir, "api-1")).toThrow(/Invalid session metadata shape/);
  });

  it("readSession throws when worktree is a string", async () => {
    const dataDir = await newDataDir();
    writeRawSession(dataDir, "api-1", { ...full("api-1"), worktree: "true" });
    expect(() => readSession(dataDir, "api-1")).toThrow(/Invalid session metadata shape/);
  });

  it("reads a complete record back with prompt intact", async () => {
    const dataDir = await newDataDir();
    writeRawSession(dataDir, "api-1", full("api-1"));
    expect(readSession(dataDir, "api-1")?.prompt).toBe("ship it");
  });
});

describe("invalid record log dedupe", () => {
  it("logs once per unchanged file across scans, again per new version", async () => {
    const dataDir = await newDataDir();
    const path = writeRawSession(dataDir, "api-1", "{not json");
    listSessions(dataDir);
    listSessions(dataDir);
    listSessions(dataDir);
    expect(invalidEntries(dataDir)).toHaveLength(1);
    expect(invalidEntries(dataDir)[0]).toMatchObject({ level: "warn", path });

    writeRawSession(dataDir, "api-1", "{still not json");
    listSessions(dataDir);
    expect(invalidEntries(dataDir)).toHaveLength(2);
  });

  it("lists a fixed file and logs again when it turns invalid again", async () => {
    const dataDir = await newDataDir();
    writeRawSession(dataDir, "api-1", "{not json");
    listSessions(dataDir);
    expect(invalidEntries(dataDir)).toHaveLength(1);

    writeRawSession(dataDir, "api-1", { ...sessionBase, id: "api-1", tmuxSession: "api-1" });
    expect(listSessions(dataDir).map((s) => s.id)).toEqual(["api-1"]);
    expect(invalidEntries(dataDir)).toHaveLength(1);

    writeRawSession(dataDir, "api-1", "{broken again");
    expect(listSessions(dataDir)).toEqual([]);
    expect(invalidEntries(dataDir)).toHaveLength(2);
  });

  it("logs each of two distinct invalid files once, uncollapsed", async () => {
    const dataDir = await newDataDir();
    writeRawSession(dataDir, "api-1", "{not json");
    writeRawSession(dataDir, "api-2", "{not json either!");
    listSessions(dataDir);
    listSessions(dataDir);
    expect(invalidEntries(dataDir)).toHaveLength(2);
  });

  it.skipIf(process.getuid?.() === 0)("still throws on an unreadable record file", async () => {
    const dataDir = await newDataDir();
    const path = writeRawSession(dataDir, "api-1", "{}");
    chmodSync(path, 0o000);
    expect(() => listSessions(dataDir)).toThrow();
    chmodSync(path, 0o600);
  });
});

describe("listSessions record cache", () => {
  function fixtureSession(id: string): SessionRecord {
    return {
      id,
      project: "api",
      agent: "claude",
      prompt: "ship it",
      branch: id,
      worktree: true,
      worktreePath: `/tmp/spur-worktrees/api/${id}`,
      tmuxSession: id,
      launchCommand: "claude",
      status: "running",
      createdAt: "2026-03-18T10:00:00.000Z",
      updatedAt: "2026-03-18T10:01:00.000Z",
    };
  }

  it("keeps record identity for unchanged session files", async () => {
    const dataDir = await newDataDir();
    writeSession(dataDir, fixtureSession("api-1"));
    writeSession(dataDir, fixtureSession("api-2"));

    const first = listSessions(dataDir);
    const second = listSessions(dataDir);
    expect(second.find((s) => s.id === "api-1")).toBe(first.find((s) => s.id === "api-1"));
    expect(second.find((s) => s.id === "api-2")).toBe(first.find((s) => s.id === "api-2"));

    // After a write to only one record, that record is a new object and the
    // untouched one is still the same object reference.
    writeSession(dataDir, { ...fixtureSession("api-1"), status: "completed" });
    const third = listSessions(dataDir);
    const thirdApi1 = third.find((s) => s.id === "api-1");
    const thirdApi2 = third.find((s) => s.id === "api-2");
    expect(thirdApi1).not.toBe(second.find((s) => s.id === "api-1"));
    expect(thirdApi1?.status).toBe("completed");
    expect(thirdApi2).toBe(second.find((s) => s.id === "api-2"));
  });

  it("reads a case-folded project directory only when foldProjectCase is set", async () => {
    const dataDir = await newDataDir();
    writeSession(dataDir, { ...fixtureSession("fold-1"), project: "fold" });
    writeSession(dataDir, { ...fixtureSession("api-1"), project: "api" });
    // Case-insensitive volume layout: project fold stored under Fold.
    renameSync(join(dataDir, "sessions", "fold"), join(dataDir, "sessions", "Fold"));

    expect(listSessions(dataDir, ["fold"])).toEqual([]);
    expect(
      listSessions(dataDir, ["fold"], { strict: false, foldProjectCase: true }).map((s) => s.id),
    ).toEqual(["fold-1"]);
  });

  it("settles after the legacy pr-slot rewrite", async () => {
    const dataDir = await createTempDir("spur-metadata-cache-");
    tempDirs.push(dataDir);
    const sessionDir = join(dataDir, "sessions", "api");
    const sessionPath = join(sessionDir, "api-a1b2.json");
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      sessionPath,
      `${JSON.stringify(
        {
          id: "api-a1b2",
          project: "api",
          agent: "claude",
          prompt: "fix the bug",
          branch: "feature/native-pr-binding",
          worktree: true,
          worktreePath: "/tmp/spur-worktrees/api-a1b2",
          tmuxSession: "api-a1b2",
          launchCommand: "claude",
          status: "running",
          createdAt: "2026-04-26T09:00:00.000Z",
          updatedAt: "2026-04-26T09:00:00.000Z",
          slots: {
            links: [{ label: "pr", url: "https://github.com/acme/api/pull/42" }],
          },
        },
        null,
        2,
      )}\n`,
    );

    // 1st call reads the legacy shape, which readSessionFile rewrites in
    // place — a renameSync always yields a new inode, so this call's cache
    // entry (keyed on the PRE-read, now-stale fingerprint) is invalidated
    // the instant the next call's pre-read stat misses it.
    const first = listSessions(dataDir).find((s) => s.id === "api-a1b2");
    expect(first?.pr).toMatchObject({ number: 42, repo: "acme/api" });

    // 2nd call's pre-read stat misses the stale cache entry, so it
    // re-parses once — reading the now-native shape, with no further
    // rewrite, so this time the fingerprint it caches matches going
    // forward.
    const second = listSessions(dataDir).find((s) => s.id === "api-a1b2");
    expect(second).not.toBe(first);

    // 3rd call is a pure cache hit: same object as the 2nd call, proving no
    // permanent re-parse loop.
    const third = listSessions(dataDir).find((s) => s.id === "api-a1b2");
    expect(third).toBe(second);
  });

  it("does not prune a sibling data dir whose sessions root is a raw string-prefix match", async () => {
    const dataDir1 = await newDataDir();
    // dataDir2's sessions root ("<rootDir1>-extra/sessions") shares
    // dataDir1's sessions root as a raw string prefix with no separator
    // immediately after -- the exact shape of a "sessions-old" vs
    // "sessions" sibling collision.
    const dataDir2 = `${join(dataDir1, "sessions")}-extra`;
    tempDirs.push(dataDir2);

    writeSession(dataDir1, fixtureSession("api-1"));
    writeSession(dataDir2, fixtureSession("other-1"));

    const dataDir2First = listSessions(dataDir2).find((s) => s.id === "other-1");

    // Populating/pruning dataDir1's cache must never evict dataDir2's
    // cache entries just because dataDir2's root string-starts-with
    // dataDir1's root.
    listSessions(dataDir1);

    const dataDir2Second = listSessions(dataDir2).find((s) => s.id === "other-1");
    expect(dataDir2Second).toBe(dataDir2First);
  });

  it("prunes only the missing sessions root before it is restored", async () => {
    const dataDir1 = await newDataDir();
    const dataDir2 = `${join(dataDir1, "sessions")}-extra`;
    tempDirs.push(dataDir2);

    writeSession(dataDir1, fixtureSession("api-1"));
    writeSession(dataDir2, fixtureSession("other-1"));

    const dataDir1First = listSessions(dataDir1).find((s) => s.id === "api-1");
    const dataDir2First = listSessions(dataDir2).find((s) => s.id === "other-1");
    const sessionsRoot = join(dataDir1, "sessions");
    const parkedRoot = join(dataDir1, "sessions-parked");

    // Moving the root away and back preserves the file's fingerprint. A
    // stale cache entry would therefore return the exact same object after
    // restoration unless the missing-root listing prunes it.
    renameSync(sessionsRoot, parkedRoot);
    expect(listSessions(dataDir1)).toEqual([]);
    renameSync(parkedRoot, sessionsRoot);

    const dataDir1Second = listSessions(dataDir1).find((s) => s.id === "api-1");
    const dataDir2Second = listSessions(dataDir2).find((s) => s.id === "other-1");
    expect(dataDir1Second).not.toBe(dataDir1First);
    expect(dataDir2Second).toBe(dataDir2First);
  });

  it("shares the cached record between readSession and listSessions", async () => {
    const dataDir = await newDataDir();
    writeSession(dataDir, fixtureSession("api-1"));

    const listed = listSessions(dataDir).find((s) => s.id === "api-1");
    const read = readSession(dataDir, "api-1");
    expect(read).toBe(listed);
    expect(readSession(dataDir, "api-1")).toBe(read);

    writeSession(dataDir, { ...fixtureSession("api-1"), status: "completed" });
    const reread = readSession(dataDir, "api-1");
    expect(reread).not.toBe(read);
    expect(reread?.status).toBe("completed");
  });

  it("reads an external atomic replacement with matching mtime and size", async () => {
    const dataDir = await newDataDir();
    writeSession(dataDir, fixtureSession("api-1"));
    const path = join(dataDir, "sessions", "api", "api-1.json");
    const timestamp = new Date("2026-03-18T10:02:00.000Z");
    utimesSync(path, timestamp, timestamp);
    const first = readSession(dataDir, "api-1");
    const before = statSync(path);
    const replacement = `${path}.external`;
    writeFileSync(replacement, readFileSync(path, "utf-8").replace("ship it", "test it"));
    utimesSync(replacement, timestamp, timestamp);
    renameSync(replacement, path);

    const after = statSync(path);
    expect(after.size).toBe(before.size);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(after.ino).not.toBe(before.ino);
    const updated = readSession(dataDir, "api-1");
    expect(updated).not.toBe(first);
    expect(updated?.prompt).toBe("test it");
    expect(listSessions(dataDir)[0]).toBe(updated);
  });

  it("reads external in-place edits when size or mtime changes", async () => {
    const dataDir = await newDataDir();
    writeSession(dataDir, fixtureSession("api-1"));
    const path = join(dataDir, "sessions", "api", "api-1.json");
    const timestamp = new Date("2026-03-18T10:02:00.000Z");
    utimesSync(path, timestamp, timestamp);
    const first = readSession(dataDir, "api-1");
    const before = statSync(path);
    writeFileSync(path, readFileSync(path, "utf-8").replace("ship it", "test it"));
    utimesSync(path, new Date(timestamp.getTime() + 1000), new Date(timestamp.getTime() + 1000));
    expect(statSync(path).ino).toBe(before.ino);
    expect(statSync(path).size).toBe(before.size);
    const edited = readSession(dataDir, "api-1");
    expect(edited).not.toBe(first);
    expect(edited?.prompt).toBe("test it");

    writeFileSync(path, readFileSync(path, "utf-8").replace("test it", "test it again"));
    utimesSync(path, timestamp, new Date(timestamp.getTime() + 1000));
    expect(readSession(dataDir, "api-1")?.prompt).toBe("test it again");
  });

  it("rejects a warmed file emptied externally and returns null after deletion", async () => {
    const dataDir = await newDataDir();
    writeSession(dataDir, fixtureSession("api-1"));
    expect(readSession(dataDir, "api-1")?.id).toBe("api-1");
    const path = join(dataDir, "sessions", "api", "api-1.json");
    writeFileSync(path, "");
    expect(() => readSession(dataDir, "api-1")).toThrow(/Invalid session metadata JSON/);
    await rm(path);
    expect(readSession(dataDir, "api-1")).toBeNull();

    writeSession(dataDir, { ...fixtureSession("api-1"), prompt: "restored" });
    expect(readSession(dataDir, "api-1")?.prompt).toBe("restored");
  });

  it("lists a session file that has no index entry", async () => {
    const dataDir = await newDataDir();
    const sessionDir = join(dataDir, "sessions", "api");
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      join(sessionDir, "api-1.json"),
      `${JSON.stringify(fixtureSession("api-1"), null, 2)}\n`,
    );

    expect(listSessions(dataDir).map((s) => s.id)).toEqual(["api-1"]);
    expect(readSession(dataDir, "api-1")?.id).toBe("api-1");
  });
});

describe("hasPendingTelegramSend", () => {
  const telegramRecord = (
    queueKey: string,
    sessionId: string,
    claimed = false,
  ): PersistedPendingBatch => ({
    queueKey,
    projectId: "api",
    triggerId: "chat",
    sourceId: "tg",
    batch: {
      kind: "telegram",
      sessionId,
      messages: [{ sessionId, chatId: 1, userId: 2, messageId: 3, text: "hi" }],
    },
    ...(claimed
      ? {
          claim: {
            controllerId: "c",
            routeLeaseId: "l",
            claimId: "id",
            claimedAt: "2026-01-01T00:00:00.000Z",
          },
        }
      : {}),
  });

  it("matches only telegram batches for that session", async () => {
    const dataDir = await newDataDir();
    expect(hasPendingTelegramSend(dataDir, "api-1")).toBe(false);
    recordPendingSendBatch(dataDir, {
      queueKey: "api:review:api-1",
      projectId: "api",
      triggerId: "review",
      sourceId: "pr",
      batch: {
        kind: "review",
        providerId: "github",
        projectId: "api",
        sourceId: "pr",
        sessionId: "api-1",
        prNumber: 1,
        prTitle: "t",
        signals: [],
      },
    });
    recordPendingSendBatch(dataDir, telegramRecord("api:chat:api-2", "api-2"));
    expect(hasPendingTelegramSend(dataDir, "api-1")).toBe(false);

    recordPendingSendBatch(dataDir, telegramRecord("api:chat:api-1", "api-1", true));
    expect(hasPendingTelegramSend(dataDir, "api-1")).toBe(true);
    expect(hasPendingTelegramSend(dataDir, "api-1", { unclaimedOnly: true })).toBe(false);
    recordPendingSendBatch(dataDir, telegramRecord("api:chat:api-1", "api-1"));
    expect(hasPendingTelegramSend(dataDir, "api-1", { unclaimedOnly: true })).toBe(true);
  });
});

describe("telegram topic gc state", () => {
  it("lists binding owners and reply-target-only sessions", async () => {
    const dataDir = await newDataDir();
    writeTelegramBindings(dataDir, "api", "tg", [
      { sessionId: "api-1", chatId: -1001, messageThreadId: 22 },
    ]);
    writeTelegramReplyTarget(dataDir, {
      sessionId: "api-2",
      projectId: "api",
      sourceId: "tg",
      chatId: -1001,
      messageThreadId: 23,
    });
    writeTelegramReplyTarget(dataDir, {
      sessionId: "a/b",
      projectId: "api",
      sourceId: "tg",
      chatId: -1001,
      messageThreadId: 24,
    });

    expect([...listTelegramTopicSessionIds(dataDir, ["api", "absent"])].sort()).toEqual([
      "a/b",
      "api-1",
      "api-2",
    ]);
    expect(listTelegramTopicSessionIds(await newDataDir(), ["api"]).size).toBe(0);
  });

  it("reads an archived record and returns null when none exists", async () => {
    const dataDir = await newDataDir();
    writeSession(dataDir, { ...sessionBase, id: "api-1", tmuxSession: "api-1" });
    archiveSessions(dataDir, [{ id: "api-1", project: "api" }]);

    expect(readArchivedSession(dataDir, "api-1")?.id).toBe("api-1");
    expect(readArchivedSession(dataDir, "api-2")).toBeNull();
  });

  it("throws on an invalid archived record", async () => {
    const dataDir = await newDataDir();
    await mkdir(join(dataDir, "sessions-archive", "api"), { recursive: true });
    await writeFile(join(dataDir, "sessions-archive", "api", "api-1.json"), "{not json");

    expect(() => readArchivedSession(dataDir, "api-1")).toThrow();
  });

  it("round-trips the sweep clock and treats an invalid file as absent", async () => {
    const dataDir = await newDataDir();
    expect(readTelegramTopicGcClock(dataDir)).toBeNull();
    writeTelegramTopicGcClock(dataDir, 1234);
    expect(readTelegramTopicGcClock(dataDir)).toBe(1234);
    await writeFile(join(dataDir, "source-state", "telegram-topic-gc.json"), "{nope");
    expect(readTelegramTopicGcClock(dataDir)).toBeNull();
  });

  it("round-trips GC failure counts and ignores invalid entries", async () => {
    const dataDir = await newDataDir();
    expect(readTelegramTopicGcFailures(dataDir)).toEqual({});
    writeTelegramTopicGcFailures(dataDir, { "api-1": 2 });
    expect(readTelegramTopicGcFailures(dataDir)).toEqual({ "api-1": 2 });
    await writeFile(
      join(dataDir, "source-state", "telegram-topic-gc-failures.json"),
      JSON.stringify({ "api-1": "x", "api-2": 1.5, "api-3": 1 }),
    );
    expect(readTelegramTopicGcFailures(dataDir)).toEqual({ "api-3": 1 });
  });
});

describe("pendingTriggerSendWorkIds", () => {
  const claim = {
    controllerId: "c",
    routeLeaseId: "l",
    claimId: "id",
    claimedAt: "2026-01-01T00:00:00.000Z",
  };

  it("lists this session's non-telegram batches, claimed or not, keyed by workId or queueKey", async () => {
    const dataDir = await newDataDir();
    expect(pendingTriggerSendWorkIds(dataDir, "api-1")).toEqual([]);

    recordPendingSendBatch(dataDir, reviewPendingBatch({ queueKey: "api:ci:api-1", workId: "w1" }));
    recordPendingSendBatch(
      dataDir,
      servicePendingBatch({ queueKey: "api:notify:api-1", workId: "w2", claim }),
    );
    recordPendingSendBatch(dataDir, reviewPendingBatch({ queueKey: "api:legacy:api-1" }));
    recordPendingSendBatch(
      dataDir,
      telegramPendingBatch({ queueKey: "api:chat:api-1", workId: "tg" }),
    );
    recordPendingSendBatch(
      dataDir,
      servicePendingBatch({
        queueKey: "api:notify:api-2",
        workId: "other",
        batch: { kind: "service", sessionId: "api-2", serviceId: "web", ruleIds: ["crash"] },
      }),
    );

    expect(pendingTriggerSendWorkIds(dataDir, "api-1").sort()).toEqual([
      "api:legacy:api-1",
      "w1",
      "w2",
    ]);
  });
});
