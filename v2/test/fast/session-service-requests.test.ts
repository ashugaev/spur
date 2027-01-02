// First import: registers the harness's vi.mock()s before any src module below loads.
import {
  type TestAccount,
  TEST_DATA_DIR,
  artifactDirForSession,
  baseConfig,
  captureTmuxPaneOrEmptyMock,
  consentPolicyMock,
  consentRepositoryMock,
  agentInterruptKeysMock,
  createSessionStore,
  createAgentSubmitAckBindingMock,
  createTelegramTopicMock,
  deleteTelegramMessageMock,
  disposeSessionServiceHarness,
  ghMock,
  killTmuxSessionMock,
  loadConfigMock,
  isProcessRunningInTmuxMock,
  loadSessionServiceModule,
  logSpurEventMock,
  mockClaudeJsonlState,
  mockClaudeSessionStatus,
  mockTimerPromisesSleepWithFakeTimers,
  readClaudeJsonlStateMock,
  readCursorJsonlStateMock,
  readCurrentBranchMock,
  listArchivedSessionsMock,
  readArchivedSessionMock,
  readTaskLedgerSourcesMock,
  readInterfaceConsentMock,
  readSessionArtifactMock,
  readSessionMock,
  readTelegramBindingsMock,
  readTelegramReplyTargetMock,
  recordTelegramMessagesMock,
  resetSessionServiceHarness,
  resumeAgentSubmitAckBindingMock,
  retireTelegramRequestChoicesMock,
  runningSession,
  sendDesktopNotificationMock,
  sendInterruptKeysToTmuxMock,
  sendMenuSelectionKeysMock,
  sendMessageToTmuxMock,
  sendSensitiveMessageToTmuxMock,
  sendSubmitKeyToTmuxMock,
  setSessionArtifactUserAddedMock,
  sendTelegramReplyMock,
  timerPromisesSleepMock,
  writeInterfaceConsentMock,
  writeSessionMock,
  writeTelegramOfferMock,
} from "../helpers/session-service-harness.js";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as metadata from "../../src/metadata.js";
import type * as telegramSourceStateModule from "../../src/telegram-source-state.js";
import type * as sessionArtifactsModule from "../../src/session-artifacts.js";
import type { InterfaceConsent } from "../../src/review-interface-consent.js";
import type { SessionAttentionEvent } from "../../src/session-request.js";
import {
  TelegramReplyPartialError,
  type TelegramInlineButton,
  type TelegramPhoto,
  type createTelegramTopic,
  type sendTelegramReply,
} from "../../src/telegram-source-state.js";
import type {
  SessionRecord,
  SessionView,
  TelegramChoice,
  TodoWaitTarget,
} from "../../src/types.js";
import type { SessionLifecycleRegister } from "../../src/session-lifecycle.js";
import type { sendMessageToTmux } from "../../src/runtime-tmux.js";
import {
  readTelegramConsentRetries,
  recordTelegramConsentRetry,
} from "../../src/telegram-consent-retry.js";

const telegramTransport = await vi.importActual<{
  createTelegramTopic: typeof createTelegramTopic;
}>("../../src/telegram-source-state.js");

async function useRealTelegramReplies(): Promise<void> {
  const actual = await vi.importActual<{
    sendTelegramReply: typeof sendTelegramReply;
  }>("../../src/telegram-source-state.js");
  sendTelegramReplyMock.mockImplementation(actual.sendTelegramReply);
}

const CODEX_DIALOG = [
  'Allow the docs MCP server to run tool "search"?',
  "› 1. Allow                   Run the tool and continue.",
  "  2. Allow for this session",
  "  3. Always allow",
  "  4. Cancel",
].join("\n");

async function createService() {
  const config = loadConfigMock() as ReturnType<typeof baseConfig>;
  loadConfigMock.mockReturnValue({
    ...config,
    worktreeDir: join(TEST_DATA_DIR, "worktrees"),
    models: { ...config.models, codexHome: join(TEST_DATA_DIR, "codex") },
  });
  const { SessionService } = await loadSessionServiceModule();
  return new SessionService("/tmp/spur.yaml", "2026-03-18T10:00:00.000Z", {
    deferBackgroundLoops: true,
  });
}

function holdFinalAnswerDelivery(service: Awaited<ReturnType<typeof createService>>) {
  return vi
    .spyOn(
      service as unknown as { startQueuedDeliveryAttempt(sessionId: string): Promise<boolean> },
      "startQueuedDeliveryAttempt",
    )
    .mockResolvedValue(false);
}

const deployQuestion = {
  question: "Deploy now?",
  options: [
    { text: "Yes", value: "deploy" },
    { text: "Later", value: "wait" },
  ],
  images: [] as string[],
};

const declaration = {
  state: "needs_input" as const,
  revision: 0,
  agentLaunchId: "launch-a",
  questions: [deployQuestion],
};

const operator = { kind: "human", origin: "cli" } as const;
const todoOwner = { kind: "agent", agent: "claude", sessionId: "api-1" } as const;

async function holdReleaseWork(
  service: Awaited<ReturnType<typeof createService>>,
): Promise<string> {
  const added = await service.mutateTodo(
    "api-1",
    { action: "add", text: "Release package", reason: "Package is ready" },
    todoOwner,
  );
  const item = added.items.at(-1);
  if (!item) throw new Error("Missing fixture ToDo");
  await service.mutateTodo(
    "api-1",
    { action: "hold", itemId: item.id, blocker: "external", reason: "Waiting for CI" },
    todoOwner,
  );
  return item.id;
}

function spyOnReleaseDelivery(service: Awaited<ReturnType<typeof createService>>) {
  return vi
    .spyOn(
      service as unknown as { scheduleDeliveryRunner(sessionId: string): void },
      "scheduleDeliveryRunner",
    )
    .mockImplementation(() => {});
}

// Two questions: a single choice, then a multi-select.
const twoQuestions = {
  ...declaration,
  questions: [
    deployQuestion,
    {
      question: "Which targets?",
      multiSelect: true as const,
      options: [
        { text: "Web", value: "web" },
        { text: "CLI", value: "cli" },
      ],
      images: [] as string[],
    },
  ],
};

function png(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(33);
  bytes.write("\x89PNG\r\n\x1a\n", 0, "latin1");
  bytes.writeUInt32BE(13, 8);
  bytes.write("IHDR", 12, "latin1");
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

// Real artifact reads (realpath containment) under the service data dir.
async function useRealArtifacts(workspaceId = "api-1"): Promise<string> {
  const actual = await vi.importActual<typeof sessionArtifactsModule>(
    "../../src/session-artifacts.js",
  );
  readSessionArtifactMock.mockImplementation(actual.readSessionArtifact);
  const dir = actual.sessionArtifactsDir(TEST_DATA_DIR, workspaceId);
  mkdirSync(dir, { recursive: true });
  return dir;
}

const telegramSource = {
  type: "telegram" as const,
  runOnStart: false,
  token: "token-123",
  chatId: -1001,
  allowedUsers: [123],
};

function requireApiProject(config: Awaited<ReturnType<typeof createService>>["config"]) {
  const project = config.projects.api;
  if (!project) throw new Error("missing api fixture project");
  return project;
}

// Monitor-driven service bound to a forum topic; the first tick is the baseline.
async function telegramService(record?: SessionRecord, consentAttempt?: string) {
  const config = baseConfig();
  config.projects.api.sources = { agentChat: telegramSource };
  loadConfigMock.mockReturnValue(config);
  readTelegramReplyTargetMock.mockReturnValue({
    sessionId: "api-1",
    projectId: "api",
    sourceId: "agentChat",
    chatId: -1001,
    messageThreadId: 22,
    updatedAt: "2026-03-18T10:02:00.000Z",
    ...(consentAttempt !== undefined
      ? { attemptedNotices: [{ kind: "consent", id: consentAttempt }] }
      : {}),
  });
  createSessionStore(record ?? runningSession({ agentLaunchId: "launch-a" }));
  const { SessionService } = await loadSessionServiceModule();
  const service = new SessionService("/tmp/spur.yaml", "2026-03-18T10:00:00.000Z");
  await vi.advanceTimersByTimeAsync(0);
  return service;
}

async function advanceTicks(ticks: number): Promise<void> {
  for (let tick = 0; tick < ticks; tick += 1) await vi.advanceTimersByTimeAsync(5_000);
}

function noticeImages(call = 0): string[] {
  const options = sendTelegramReplyMock.mock.calls[call]?.[3] as { images?: TelegramPhoto[] };
  return (options.images ?? []).map((image) => image.name);
}

describe("SessionService requests", () => {
  let testAccounts: TestAccount[] = [];
  const sendMessageInputMock = vi.fn<(message: string) => Promise<void>>();
  beforeEach(async () => {
    testAccounts = [];
    await resetSessionServiceHarness(() => testAccounts);
    sendMessageInputMock.mockReset().mockResolvedValue(undefined);
    sendMessageToTmuxMock.mockImplementation(
      async (
        _session: string,
        message: string,
        options?: Parameters<typeof sendMessageToTmux>[2],
      ) => {
        const write = () => sendMessageInputMock(message);
        if (options?.writeMessageInput) await options.writeMessageInput(write);
        else await write();
      },
    );
    mockClaudeJsonlState("waiting");
  });
  afterEach(async () => {
    await disposeSessionServiceHarness();
  });

  describe("ToDo hold release", () => {
    it("queues one wake on a human resume even with an exhausted reminder", async () => {
      const sessions = createSessionStore(
        runningSession({
          taskReminder: {
            revision: 0,
            attempts: 3,
            attemptedAt: new Date().toISOString(),
            clarified: true,
          },
        }),
      );
      const service = await createService();
      const runner = spyOnReleaseDelivery(service);
      const itemId = await holdReleaseWork(service);
      const request = { action: "resume", itemId } as const;

      const projection = await service.mutateTodo("api-1", request, operator);

      expect(projection.items).toMatchObject([{ id: itemId, status: "open" }]);
      expect(sessions.get("api-1")).toMatchObject({
        status: "running",
        taskStatusRevision: 1,
        queuedMessages: {
          awaitingPrompt: true,
          messages: [
            expect.stringContaining(`Spur ToDo hold released for "Release package" (${itemId})`),
          ],
        },
      });
      expect(runner).toHaveBeenCalledExactlyOnceWith("api-1");
      await expect(service.mutateTodo("api-1", request, operator)).rejects.toThrow(
        "Only held items can resume",
      );
      expect(runner).toHaveBeenCalledTimes(1);
    });

    it.each([
      { status: "running", actor: todoOwner },
      { status: "stopped", actor: operator },
      { status: "errored", actor: operator },
    ] as const)(
      "keeps a $status session quiet on resume by $actor.kind",
      async ({ status, actor }) => {
        const sessions = createSessionStore(runningSession({ status }));
        const service = await createService();
        const runner = spyOnReleaseDelivery(service);
        const itemId = await holdReleaseWork(service);

        const projection = await service.mutateTodo("api-1", { action: "resume", itemId }, actor);

        expect(projection.items).toMatchObject([{ id: itemId, status: "open" }]);
        expect(sessions.get("api-1")?.status).toBe(status);
        expect(sessions.get("api-1")?.queuedMessages).toBeUndefined();
        expect(runner).not.toHaveBeenCalled();
      },
    );

    it("preserves an existing question on human resume", async () => {
      const sessions = createSessionStore(runningSession({ agentLaunchId: "launch-a" }));
      const service = await createService();
      const runner = spyOnReleaseDelivery(service);
      const itemId = await holdReleaseWork(service);
      const question = await service.writeTaskStatus("api-1", declaration);

      await service.mutateTodo("api-1", { action: "resume", itemId }, operator);

      expect(await service.readTaskStatus("api-1")).toEqual(question);
      expect((await service.get("api-1")).request).toMatchObject({
        kind: "question",
        id: question.request?.id,
      });
      expect(sessions.get("api-1")?.queuedMessages).toBeUndefined();
      expect(runner).not.toHaveBeenCalled();
    });

    it("holds the release wake when a question arrives before the pane write", async () => {
      const sessions = createSessionStore(runningSession({ agentLaunchId: "launch-a" }));
      const service = await createService();
      spyOnReleaseDelivery(service);
      const itemId = await holdReleaseWork(service);
      await service.mutateTodo("api-1", { action: "resume", itemId }, operator);
      const queued = sessions.get("api-1")?.queuedMessages;
      let question: Awaited<ReturnType<typeof service.writeTaskStatus>> | undefined;
      createAgentSubmitAckBindingMock.mockImplementationOnce(async () => {
        question = await service.writeTaskStatus("api-1", { ...declaration, revision: 1 });
        return null;
      });
      const internals = service as unknown as {
        tryDeliverQueuedMessage(sessionId: string): Promise<boolean>;
      };
      mockTimerPromisesSleepWithFakeTimers();

      const drain = internals.tryDeliverQueuedMessage("api-1");
      await vi.advanceTimersByTimeAsync(5_000);
      await drain;

      expect(question?.request).toBeDefined();
      expect(await service.readTaskStatus("api-1")).toEqual(question);
      expect(sessions.get("api-1")?.queuedMessages).toEqual(queued);
      expect(sendMessageToTmuxMock).not.toHaveBeenCalled();
    });

    it.each([
      { ledger: "session", owner: {} },
      { ledger: "task", owner: { taskId: "1", taskDataVersion: 1, todoLedgerVersion: 1 } },
    ] as const)("drops a stale wake in the $ledger ledger", async ({ owner }) => {
      const sessions = createSessionStore(runningSession(owner));
      const service = await createService();
      spyOnReleaseDelivery(service);
      const itemId = await holdReleaseWork(service);
      const resume = { action: "resume", itemId } as const;
      await service.mutateTodo("api-1", resume, operator);
      const obsolete = sessions.get("api-1")?.queuedMessages?.messages[0];
      createAgentSubmitAckBindingMock.mockImplementationOnce(async () => {
        await service.mutateTodo(
          "api-1",
          { action: "hold", itemId, blocker: "external", reason: "CI restarted" },
          todoOwner,
        );
        await service.mutateTodo("api-1", resume, operator);
        return null;
      });
      const internals = service as unknown as {
        tryDeliverQueuedMessage(sessionId: string): Promise<boolean>;
      };
      mockTimerPromisesSleepWithFakeTimers();

      const obsoleteDrain = internals.tryDeliverQueuedMessage("api-1");
      await vi.advanceTimersByTimeAsync(5_000);
      await obsoleteDrain;

      const queued = sessions.get("api-1")?.queuedMessages?.messages;
      expect(queued).toHaveLength(1);
      expect(queued?.[0]).not.toBe(obsolete);
      expect(sendMessageToTmuxMock).not.toHaveBeenCalled();

      await service.mutateTodo(
        "api-1",
        { action: "add", text: "Unrelated work", reason: "Independent release" },
        todoOwner,
      );
      const currentDrain = internals.tryDeliverQueuedMessage("api-1");
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await currentDrain).toBe(true);
      expect(sendMessageToTmuxMock).toHaveBeenCalledTimes(1);
      expect(sendMessageToTmuxMock.mock.calls[0]?.[1]).toBe(queued?.[0]);
      expect(sessions.get("api-1")?.submitUnconfirmedAt).toBeUndefined();
    });

    it("discards a stale manual flush without touching the next queued message", async () => {
      const sessions = createSessionStore(runningSession());
      const service = await createService();
      spyOnReleaseDelivery(service);
      const itemId = await holdReleaseWork(service);
      await service.mutateTodo("api-1", { action: "resume", itemId }, operator);
      const current = sessions.get("api-1");
      const wake = current?.queuedMessages?.messages[0];
      if (!current || !wake) throw new Error("Missing fixture wake");
      sessions.set("api-1", {
        ...current,
        queuedMessages: {
          ...current.queuedMessages,
          awaitingPrompt: true,
          messages: [wake, "Follower"],
        },
      });
      await service.mutateTodo(
        "api-1",
        { action: "hold", itemId, blocker: "external", reason: "CI restarted" },
        todoOwner,
      );

      await service.flushQueuedMessage("api-1", wake);

      expect(sessions.get("api-1")?.queuedMessages?.messages).toEqual(["Follower"]);
      expect(sendMessageToTmuxMock).not.toHaveBeenCalled();
    });

    it("holds a wake before native input and reconciles it after restart with a cold follower", async () => {
      const sessions = createSessionStore(runningSession({ agentSessionId: "native-a" }));
      const service = await createService();
      spyOnReleaseDelivery(service);
      const itemId = await holdReleaseWork(service);
      await service.mutateTodo("api-1", { action: "resume", itemId }, operator);
      const wake = sessions.get("api-1")?.queuedMessages?.messages[0];
      const baseline = { agent: "claude", file: join(TEST_DATA_DIR, "wake.jsonl"), size: 0 };
      createAgentSubmitAckBindingMock.mockResolvedValue({ baseline, scan: vi.fn() });
      let observedBeforeInput: SessionRecord | undefined;
      sendMessageToTmuxMock.mockImplementationOnce(async () => {
        observedBeforeInput = sessions.get("api-1");
        throw new Error("fixture lost writer before acknowledgment");
      });
      const internals = service as unknown as {
        tryDeliverQueuedMessage(sessionId: string): Promise<boolean>;
      };
      mockTimerPromisesSleepWithFakeTimers();

      const drain = internals.tryDeliverQueuedMessage("api-1");
      await vi.advanceTimersByTimeAsync(5_000);
      await drain;

      expect(observedBeforeInput?.queuedMessages).toEqual({ messages: [], awaitingPrompt: true });
      expect(observedBeforeInput?.queuedMessageTyped).toMatchObject({
        message: wake,
        ackBaseline: baseline,
        todoResumeWake: { itemId },
      });
      expect(observedBeforeInput?.submitUnconfirmedAt).toBe(
        observedBeforeInput?.queuedMessageTyped?.typedAt,
      );
      const current = sessions.get("api-1");
      if (!current?.queuedMessageTyped) throw new Error("Missing persisted fixture wake");
      const ordinaryFailure = {
        message: current.queuedMessageTyped.message,
        at: current.updatedAt,
      };
      const follower = {
        awaitingPrompt: true,
        messages: ["Cold follower"],
        coldInput: { agentSessionId: "native-a", messages: ["Cold follower"] },
      };
      const restarted = await createService();
      const recovery = restarted as unknown as {
        ensureDeliveryRunner(sessionId: string): void;
        recoverTypedQueuedMessage(sessionId: string): Promise<void>;
        refreshDashboardCacheEntry(session: SessionRecord): Promise<void>;
        settleSubmitHold(
          session: SessionRecord,
          state: "waiting",
          activityAt: Date,
        ): Promise<SessionRecord>;
      };
      vi.spyOn(recovery, "ensureDeliveryRunner").mockImplementation(() => {});
      sessions.set("api-1", {
        ...current,
        queuedMessages: follower,
        submitFailedMessage: ordinaryFailure,
      });

      await recovery.recoverTypedQueuedMessage("api-1");
      await expect(restarted.submitPendingLaunch("api-1")).rejects.toThrow(
        "The ToDo resume wake awaits acknowledgement",
      );
      const scan = vi.fn().mockResolvedValue({ found: false, lastScannedFile: baseline.file });
      resumeAgentSubmitAckBindingMock.mockResolvedValue({ baseline, scan });
      const activityAt = new Date(Date.now() - 4_000);
      const held = await recovery.settleSubmitHold(current, "waiting", activityAt);
      expect(held.queuedMessageTyped?.message).toBe(wake);
      expect(held.queuedMessages).toEqual(follower);
      const publicTyped = {
        message: wake,
        typedAt: current.queuedMessageTyped.typedAt,
        ackBaseline: baseline,
      };
      expect((await restarted.get("api-1")).queuedMessageTyped).toEqual(publicTyped);
      await recovery.refreshDashboardCacheEntry(held);
      const dashboard = (await restarted.list({ view: "dashboard" })).find(
        (entry) => entry.id === "api-1",
      );
      expect(dashboard?.queuedMessageTyped).toEqual(publicTyped);

      scan.mockResolvedValue({ found: true, lastScannedFile: baseline.file });
      const settled = await recovery.settleSubmitHold(held, "waiting", activityAt);
      expect(settled.submitUnconfirmedAt).toBeUndefined();
      expect(settled.queuedMessageTyped).toBeUndefined();
      expect(settled.queuedMessages).toEqual(follower);
      expect(settled.submitFailedMessage).toEqual(ordinaryFailure);
      expect(scan).toHaveBeenLastCalledWith(wake);
      expect(sendMessageToTmuxMock).toHaveBeenCalledTimes(1);
      expect(sendSubmitKeyToTmuxMock).not.toHaveBeenCalled();
    });

    it("keeps an unacknowledged marked wake out of the queue without native ACK support", async () => {
      const sessions = createSessionStore();
      const restarted = await createService();
      const recovery = restarted as unknown as {
        ensureDeliveryRunner(sessionId: string): void;
        recoverTypedQueuedMessage(sessionId: string): Promise<void>;
        settleSubmitHold(
          session: SessionRecord,
          state: "waiting",
          activityAt: Date,
        ): Promise<SessionRecord>;
      };
      vi.spyOn(recovery, "ensureDeliveryRunner").mockImplementation(() => {});
      const typed = {
        typedAt: new Date().toISOString(),
        message:
          'Spur ToDo hold released for "Release package" (id). Continue work and update the task status using the revision from `"$SPUR_STATUS_COMMAND" --json`.',
        todoResumeWake: { itemId: "item", eventId: "resume" },
      };
      sessions.set("api-1", runningSession({ queuedMessageTyped: typed }));

      await recovery.recoverTypedQueuedMessage("api-1");

      const held = sessions.get("api-1");
      if (!held) throw new Error("Missing restarted fixture");
      const observed = await recovery.settleSubmitHold(held, "waiting", new Date());
      expect(observed.submitUnconfirmedAt).toBe(typed.typedAt);
      expect(observed.queuedMessageTyped).toEqual(typed);
      expect(observed.queuedMessages).toEqual({ awaitingPrompt: true, messages: [] });
      expect(sendMessageToTmuxMock).not.toHaveBeenCalled();
    });

    it("keeps an ordinary exact copy that replaces a wake during pane authorization", async () => {
      const sessions = createSessionStore(runningSession());
      const service = await createService();
      spyOnReleaseDelivery(service);
      const itemId = await holdReleaseWork(service);
      await service.mutateTodo("api-1", { action: "resume", itemId }, operator);
      const wake = sessions.get("api-1")?.queuedMessages?.messages[0];
      if (!wake) throw new Error("Missing fixture wake");
      const baseline = { agent: "claude", file: join(TEST_DATA_DIR, "copy.jsonl"), size: 0 };
      createAgentSubmitAckBindingMock.mockResolvedValueOnce({
        baseline,
        scan: vi.fn(),
        markWriteStart: async () => {
          await service.send("api-1", { message: "Ordinary follower" });
          await service.send("api-1", { message: wake });
        },
      });
      const internals = service as unknown as {
        tryDeliverQueuedMessage(sessionId: string): Promise<boolean>;
      };
      mockTimerPromisesSleepWithFakeTimers();

      const drain = internals.tryDeliverQueuedMessage("api-1");
      await vi.advanceTimersByTimeAsync(5_000);
      await drain;

      expect(sessions.get("api-1")?.queuedMessages).toEqual({
        awaitingPrompt: true,
        messages: ["Ordinary follower", wake],
      });
      expect(sendMessageToTmuxMock).not.toHaveBeenCalled();

      await service.mutateTodo(
        "api-1",
        { action: "hold", itemId, blocker: "external", reason: "CI restarted" },
        todoOwner,
      );
      const flushed = service.flushQueuedMessage("api-1", wake);
      await vi.advanceTimersByTimeAsync(5_000);
      await flushed;

      expect(sendMessageToTmuxMock.mock.calls.map((call) => call[1])).toEqual([wake]);
      expect(sessions.get("api-1")?.queuedMessages?.messages).toEqual(["Ordinary follower"]);
    });

    it.each([false, true])(
      "prunes queued wakes while preserving final-answer FIFO (cold=%s)",
      async (cold) => {
        const sessions = createSessionStore(
          runningSession({ agentLaunchId: "launch-a", agentSessionId: "native-a" }),
        );
        const service = await createService();
        spyOnReleaseDelivery(service);
        holdFinalAnswerDelivery(service);
        const itemId = await holdReleaseWork(service);
        await service.mutateTodo("api-1", { action: "resume", itemId }, operator);
        const current = sessions.get("api-1");
        const wake = current?.queuedMessages?.messages[0];
        if (!current || !wake || !current.queuedMessages) throw new Error("Missing fixture wake");
        const ordinary = wake.replace("Release package", "Quoted example");
        const coldInput = { agentSessionId: "native-a", messages: [ordinary, "Follower"] };
        sessions.set("api-1", {
          ...current,
          queuedMessages: {
            ...current.queuedMessages,
            messages: [wake, ordinary, "Follower"],
            ...(cold ? { coldInput } : {}),
          },
        });
        const provisional = sessions.get("api-1");
        const { revision } = await service.readTaskStatus("api-1");
        const { request } = await service.writeTaskStatus("api-1", { ...declaration, revision });
        if (!request) throw new Error("Missing fixture question");
        if (cold) await service.removeQueuedMessage("api-1", ordinary);

        await service.answerRequest("api-1", {
          kind: "option",
          requestId: request.id,
          questionIndex: 0,
          value: "deploy",
        });

        const persisted = sessions.get("api-1");
        const answer = persisted?.finalQuestionAnswers?.[0]?.message;
        expect(answer).toContain("Deploy now?");
        expect(persisted?.queuedMessages?.messages).toEqual(
          cold ? ["Follower", answer] : [ordinary, "Follower", answer],
        );
        expect(persisted?.queuedMessages?.todoResumeWakes).toBeUndefined();
        expect(persisted?.queuedMessages?.coldInput).toEqual(
          cold ? { ...coldInput, messages: ["Follower"] } : undefined,
        );
        expect(sendMessageToTmuxMock).not.toHaveBeenCalled();
        if (cold) {
          if (!provisional?.queuedMessages || !persisted)
            throw new Error("Missing restore records");
          const internals = service as unknown as {
            coldRestoreContextAuthority(
              provisional: SessionRecord,
              latest: SessionRecord,
              nativeId: string,
              forceQuota: boolean,
            ): string;
          };
          expect(
            internals.coldRestoreContextAuthority(provisional, persisted, "native-a", false),
          ).toBe("withheld");
          const ordinaryHead = {
            ...provisional,
            queuedMessages: {
              ...provisional.queuedMessages,
              messages: [ordinary, wake, "Follower"],
            },
          };
          expect(
            internals.coldRestoreContextAuthority(ordinaryHead, persisted, "native-a", false),
          ).toBe("stale");
          expect(
            internals.coldRestoreContextAuthority(
              provisional,
              { ...persisted, agentLaunchId: "foreign" },
              "native-a",
              false,
            ),
          ).toBe("stale");
        }
      },
    );

    it.each([false, true])(
      "retries a failed synthetic wake without replacing an ordinary copy (copy=%s)",
      async (copy) => {
        const sessions = createSessionStore(runningSession());
        const service = await createService();
        spyOnReleaseDelivery(service);
        const itemId = await holdReleaseWork(service);
        await service.mutateTodo("api-1", { action: "resume", itemId }, operator);
        const session = sessions.get("api-1");
        const wake = session?.queuedMessages?.todoResumeWakes?.[0];
        if (!session || !wake) throw new Error("Missing generated origin");
        const failed = {
          message: wake.message,
          at: session.updatedAt,
          todoResumeWake: wake.origin,
        };
        sessions.set("api-1", {
          ...session,
          submitFailedMessage: failed,
          queuedMessages: {
            awaitingPrompt: false,
            messages: copy ? ["Follower", wake.message] : ["Follower"],
          },
        });
        expect((await service.get("api-1")).submitFailedMessage).toEqual({
          message: wake.message,
          at: session.updatedAt,
        });

        await service.resolveSubmitFailure("api-1", "retry");

        const retried = sessions.get("api-1");
        expect(retried?.queuedMessages?.messages).toEqual(["Follower", wake.message]);
        expect(retried?.queuedMessages?.todoResumeWakes).toEqual(copy ? undefined : [wake]);
        expect(retried?.submitFailedMessage).toBeUndefined();
      },
    );

    it("retries an ordinary failed submit at the head with a fresh budget", async () => {
      const session = runningSession({
        queuedMessages: { awaitingPrompt: true, messages: ["Follower"] },
        submitFailedMessage: { message: "Ordinary", at: new Date().toISOString() },
        submitRequeuedMessage: "Ordinary",
      });
      const sessions = createSessionStore(session);
      const service = await createService();
      spyOnReleaseDelivery(service);

      await service.resolveSubmitFailure("api-1", "retry");

      const retried = sessions.get("api-1");
      expect(retried?.queuedMessages).toEqual({
        awaitingPrompt: false,
        messages: ["Ordinary", "Follower"],
      });
      expect(retried?.submitRequeuedMessage).toBeUndefined();
      expect(retried?.submitFailedMessage).toBeUndefined();
    });

    it("settles a submitted release wake when the agent asks a question before ack", async () => {
      const sessions = createSessionStore(runningSession({ agentLaunchId: "launch-a" }));
      const service = await createService();
      spyOnReleaseDelivery(service);
      const itemId = await holdReleaseWork(service);
      await service.mutateTodo("api-1", { action: "resume", itemId }, operator);
      const baseline = { agent: "claude", file: join(TEST_DATA_DIR, "turn.jsonl"), size: 0 };
      let question: Awaited<ReturnType<typeof service.writeTaskStatus>> | undefined;
      createAgentSubmitAckBindingMock.mockResolvedValue({
        baseline,
        scan: vi.fn().mockImplementationOnce(async () => {
          const { revision } = await service.readTaskStatus("api-1");
          question = await service.writeTaskStatus("api-1", { ...declaration, revision });
          return { found: true, lastScannedFile: baseline.file };
        }),
      });
      const internals = service as unknown as {
        tryDeliverQueuedMessage(sessionId: string): Promise<boolean>;
      };
      mockTimerPromisesSleepWithFakeTimers();

      const drain = internals.tryDeliverQueuedMessage("api-1");
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await drain).toBe(true);

      expect(question?.request).toBeDefined();
      expect(await service.readTaskStatus("api-1")).toEqual(question);
      expect(sessions.get("api-1")?.queuedMessages?.messages ?? []).toEqual([]);
      expect(sendMessageToTmuxMock).toHaveBeenCalledTimes(1);
      expect(sendSubmitKeyToTmuxMock).not.toHaveBeenCalled();
    });

    it("reports a failed wake without rejecting the committed resume", async () => {
      const sessions = createSessionStore(runningSession());
      const service = await createService();
      const runner = spyOnReleaseDelivery(service);
      const itemId = await holdReleaseWork(service);
      writeSessionMock.mockImplementationOnce(() => {
        throw new Error("fixture queue write failed");
      });

      const projection = await service.mutateTodo("api-1", { action: "resume", itemId }, operator);

      expect(projection.items).toMatchObject([{ id: itemId, status: "open" }]);
      expect(sessions.get("api-1")?.queuedMessages).toBeUndefined();
      expect(runner).not.toHaveBeenCalled();
      expect(logSpurEventMock).toHaveBeenCalledWith(
        TEST_DATA_DIR,
        expect.objectContaining({
          event: "session.todo.resume_wake_failed",
          level: "warn",
          message: expect.stringContaining("spur send api-1"),
        }),
      );
    });

    it("schedules a durable wake when the queue write reports a post-commit error", async () => {
      const sessions = createSessionStore(runningSession());
      const service = await createService();
      const runner = spyOnReleaseDelivery(service);
      const itemId = await holdReleaseWork(service);
      const write = writeSessionMock.getMockImplementation();
      writeSessionMock.mockImplementationOnce((...args) => {
        write?.(...args);
        throw new Error("fixture queue observer failed");
      });

      const projection = await service.mutateTodo("api-1", { action: "resume", itemId }, operator);

      expect(projection.items).toMatchObject([{ id: itemId, status: "open" }]);
      expect(sessions.get("api-1")?.queuedMessages?.messages).toHaveLength(1);
      expect(runner).toHaveBeenCalledExactlyOnceWith("api-1");
      expect(logSpurEventMock).not.toHaveBeenCalledWith(
        TEST_DATA_DIR,
        expect.objectContaining({ event: "session.todo.resume_wake_failed" }),
      );
    });
  });

  describe("ToDo hold wait", () => {
    const PR_URL = "https://github.com/o/r/pull/5";
    const prView = (state: "OPEN" | "MERGED" | "CLOSED") =>
      JSON.stringify({ number: 5, state, title: "t", url: PR_URL });
    const notFound = () =>
      Object.assign(new Error("gh failed"), {
        stderr: "GraphQL: Could not resolve to a PullRequest with the number of 5.",
      });
    const sessionWait = (sessionId: string): TodoWaitTarget[] => [{ kind: "session", sessionId }];
    const prWait: TodoWaitTarget[] = [{ kind: "pr", url: PR_URL }];
    const agent = (id: string) => ({ kind: "agent", agent: "claude", sessionId: id }) as const;
    type Store = ReturnType<typeof createSessionStore>;
    type Service = Awaited<ReturnType<typeof createService>>;
    type WaitInternals = {
      processTodoHoldWakes(): Promise<void>;
      handoffsInFlight: Map<string, unknown>;
      reopensInFlight: Map<string, unknown>;
      lifecycle: SessionLifecycleRegister;
      hasPendingInterfaceConsent(session: SessionRecord): boolean;
      todoWaitDeliveryBlock(session: SessionRecord, plan: unknown): Promise<string | null>;
      ensureReadyForQueuedSend(sessionId: string, stamp?: unknown): Promise<void>;
      tryDeliverQueuedMessage(sessionId: string): Promise<boolean>;
    };
    const internals = (service: Service) => service as unknown as WaitInternals;
    // Stands in for the restore: runs `during`, then the holder is running.
    function stubRestore(service: Service, sessions: Store, during?: () => Promise<void>) {
      return vi
        .spyOn(internals(service), "ensureReadyForQueuedSend")
        .mockImplementation(async () => {
          await during?.();
          const holder = sessions.get("api-1");
          if (holder) sessions.set("api-1", { ...holder, status: "running" });
        });
    }

    async function holdFor(
      service: Service,
      waitFor?: TodoWaitTarget[],
      id = "api-1",
    ): Promise<{ itemId: string; holdEventId: string }> {
      const added = await service.mutateTodo(
        id,
        { action: "add", text: "Ship it", reason: "r" },
        agent(id),
      );
      const item = added.items.at(-1);
      if (!item) throw new Error("Missing fixture ToDo");
      const held = await service.mutateTodo(
        id,
        {
          action: "hold",
          itemId: item.id,
          blocker: "external",
          reason: "Waiting",
          ...(waitFor ? { waitFor } : {}),
        },
        agent(id),
      );
      const holdEventId = held.items
        .find((candidate) => candidate.id === item.id)
        ?.history.at(-1)?.eventId;
      if (!holdEventId) throw new Error("Missing fixture hold event");
      return { itemId: item.id, holdEventId };
    }

    async function sweep(service: Service, advanceMs = 60_000): Promise<void> {
      vi.setSystemTime(new Date(Date.now() + advanceMs));
      await internals(service).processTodoHoldWakes();
    }

    const queued = (sessions: Store, id = "api-1") =>
      sessions.get(id)?.queuedMessages?.messages ?? [];
    const waitEvents = (name: string) =>
      logSpurEventMock.mock.calls.filter(([, entry]) => entry.event === `session.todo.${name}`);

    // Holder api-1 running with a runner stub, waiting on session api-9.
    async function sessionWaitFixture(target: Partial<SessionRecord> = {}) {
      const sessions = createSessionStore(runningSession(), runningSession({ id: "api-9" }));
      const service = await createService();
      const runner = spyOnReleaseDelivery(service);
      const hold = await holdFor(service, sessionWait("api-9"));
      // The target changes state only after the hold: a hold on an ended target is refused.
      sessions.set("api-9", runningSession({ id: "api-9", ...target }));
      return { sessions, service, runner, ...hold };
    }

    it("refuses a wait on its own or an unknown session", async () => {
      createSessionStore(runningSession());
      const service = await createService();
      const added = await service.mutateTodo(
        "api-1",
        { action: "add", text: "Ship it", reason: "r" },
        agent("api-1"),
      );
      const itemId = added.items[0]?.id ?? "";
      for (const [sessionId, message] of [
        ["api-1", "cannot wait on itself"],
        ["nope-1", "Unknown session"],
      ] as const) {
        await expect(
          service.mutateTodo(
            "api-1",
            {
              action: "hold",
              itemId,
              blocker: "external",
              reason: "w",
              waitFor: sessionWait(sessionId),
            },
            agent("api-1"),
          ),
        ).rejects.toMatchObject({
          code: "invalid_todo_request",
          message: expect.stringContaining(message),
        });
      }
      const open = await service.mutateTodo(
        "api-1",
        { action: "add", text: "x", reason: "r" },
        agent("api-1"),
      );
      expect(open.items.map((item) => item.status)).toEqual(["open", "open"]);
    });

    it("refuses a hold on a resolved or missing target", async () => {
      const sessions = createSessionStore(runningSession(), runningSession({ id: "api-9" }));
      const service = await createService();
      const added = await service.mutateTodo(
        "api-1",
        { action: "add", text: "Ship it", reason: "r" },
        agent("api-1"),
      );
      const itemId = added.items[0]?.id ?? "";
      const hold = (waitFor: TodoWaitTarget[]) =>
        service.mutateTodo(
          "api-1",
          { action: "hold", itemId, blocker: "external", reason: "w", waitFor },
          agent("api-1"),
        );
      for (const status of ["completed", "killed"] as const) {
        sessions.set("api-9", runningSession({ id: "api-9", status }));
        await expect(hold(sessionWait("api-9"))).rejects.toMatchObject({
          code: "invalid_todo_request",
        });
      }
      sessions.set(
        "api-9",
        runningSession({ id: "api-9", status: "stopped", stopReason: "manual_pause" }),
      );
      await expect(hold(sessionWait("api-9"))).rejects.toMatchObject({
        code: "invalid_todo_request",
      });
      sessions.delete("api-9");
      readArchivedSessionMock.mockReturnValue(runningSession({ id: "api-9", status: "completed" }));
      await expect(hold(sessionWait("api-9"))).rejects.toMatchObject({
        code: "invalid_todo_request",
      });
      ghMock.mockResolvedValue(prView("CLOSED"));
      await expect(hold(prWait)).rejects.toMatchObject({ code: "invalid_todo_request" });
      ghMock.mockRejectedValue(notFound());
      await expect(hold(prWait)).rejects.toMatchObject({
        code: "invalid_todo_request",
        message: expect.stringContaining("PR not found"),
      });
      expect(waitEvents("wait_wake_sent")).toHaveLength(0);
      ghMock.mockResolvedValue(prView("OPEN"));
      await expect(hold(prWait)).resolves.toMatchObject({ items: [{ status: "held" }] });
      // A merge is recorded for good: it refuses every later hold on that PR.
      ghMock.mockResolvedValue(prView("MERGED"));
      await expect(hold(prWait)).rejects.toMatchObject({ code: "invalid_todo_request" });
    });

    it("accepts a hold on a parked target or when GitHub is unavailable", async () => {
      const sessions = createSessionStore(runningSession(), runningSession({ id: "api-9" }));
      const service = await createService();
      const holdOn = async (waitFor: TodoWaitTarget[]) => {
        const added = await service.mutateTodo(
          "api-1",
          { action: "add", text: "Ship it", reason: "r" },
          agent("api-1"),
        );
        const itemId = added.items.at(-1)?.id ?? "";
        return service.mutateTodo(
          "api-1",
          { action: "hold", itemId, blocker: "external", reason: "w", waitFor },
          agent("api-1"),
        );
      };
      for (const target of [
        { status: "stopped", stopReason: "stale_timeout" },
        { status: "stopped", stopReason: "memory_shed" },
        { status: "stopped", stopReason: "runtime_lost" },
        { status: "errored" },
      ] as const) {
        sessions.set("api-9", runningSession({ id: "api-9", ...target }));
        await expect(holdOn(sessionWait("api-9"))).resolves.toBeDefined();
      }
      ghMock.mockRejectedValue(new Error("network down"));
      await expect(holdOn(prWait)).resolves.toBeDefined();
      ghMock.mockClear();
      const gh = await import("../../src/gh.js");
      gh.noteGitHubRateLimitHit();
      try {
        await expect(holdOn(prWait)).resolves.toBeDefined();
        expect(ghMock).not.toHaveBeenCalled();
      } finally {
        // The budget ledger is process-global: let the cooldown expire and clear it.
        vi.setSystemTime(new Date(Date.now() + 48 * 3_600_000));
        gh.pollBudgetState();
      }
    });

    it("wakes the holder exactly once when the awaited PR merges", async () => {
      ghMock.mockResolvedValue(prView("OPEN"));
      const sessions = createSessionStore(runningSession());
      const service = await createService();
      const runner = spyOnReleaseDelivery(service);
      const { itemId, holdEventId } = await holdFor(service, prWait);
      await sweep(service);
      expect(queued(sessions)).toEqual([]);

      ghMock.mockResolvedValue(prView("MERGED"));
      await sweep(service, 6 * 60_000);
      expect(queued(sessions)).toEqual([
        expect.stringContaining(`PR ${PR_URL} merged. Held item ${itemId}`),
      ]);
      expect(sessions.get("api-1")?.queuedMessages?.todoResumeWakes?.[0]?.origin).toEqual({
        itemId,
        eventId: holdEventId,
        kind: "wait",
      });
      expect(sessions.get("api-1")?.todoHoldWakes).toMatchObject([
        { itemId, wake: { holdEventId, delivered: true } },
      ]);
      expect(runner).toHaveBeenCalledTimes(1);
      for (let sweeps = 0; sweeps < 5; sweeps += 1) await sweep(service);
      expect(queued(sessions)).toHaveLength(1);
      expect(waitEvents("wait_wake_sent")).toHaveLength(1);
    });

    it("does not repeat the wake after a daemon restart", async () => {
      const { sessions, service } = await sessionWaitFixture();
      sessions.set("api-9", runningSession({ id: "api-9", status: "completed" }));
      await sweep(service);
      expect(queued(sessions)).toHaveLength(1);
      service.dispose();

      const restarted = await createService();
      spyOnReleaseDelivery(restarted);
      await sweep(restarted);
      await sweep(restarted);
      expect(queued(sessions)).toHaveLength(1);
      expect(waitEvents("wait_wake_sent")).toHaveLength(1);
    });

    it("restart after runner delivery sends nothing more", async () => {
      const { sessions, service } = await sessionWaitFixture();
      sessions.set("api-9", runningSession({ id: "api-9", status: "completed" }));
      await sweep(service);
      const wake = sessions.get("api-1");
      if (!wake) throw new Error("Missing holder");
      // The delivery runner consumed the queued copy before the restart.
      const { queuedMessages: _consumed, ...delivered } = wake;
      sessions.set("api-1", delivered);
      service.dispose();

      const restarted = await createService();
      const runner = spyOnReleaseDelivery(restarted);
      await sweep(restarted);
      await sweep(restarted);
      expect(queued(sessions)).toEqual([]);
      expect(runner).not.toHaveBeenCalled();
    });

    it("wakes once when the awaited session completes", async () => {
      const { sessions, service, itemId } = await sessionWaitFixture();
      await sweep(service);
      expect(queued(sessions)).toEqual([]);
      sessions.set("api-9", runningSession({ id: "api-9", status: "completed" }));
      await sweep(service);
      await sweep(service);
      expect(queued(sessions)).toEqual([
        expect.stringContaining(`session api-9 completed. Held item ${itemId}`),
      ]);
    });

    it("wakes once when the awaited session is paused by the user", async () => {
      const { sessions, service } = await sessionWaitFixture();
      sessions.set(
        "api-9",
        runningSession({ id: "api-9", status: "stopped", stopReason: "manual_pause" }),
      );
      await sweep(service);
      await sweep(service);
      expect(queued(sessions)).toEqual([expect.stringContaining("session api-9 stopped")]);
    });

    it.each([
      { status: "stopped", stopReason: "stale_timeout" },
      { status: "stopped", stopReason: "memory_shed" },
      { status: "stopped", stopReason: "runtime_lost" },
      { status: "stopped", stopReason: "token_budget" },
      { status: "errored" },
    ] as const)(
      "ignores daemon parks of the awaited session ($status $stopReason)",
      async (park) => {
        const { sessions, service } = await sessionWaitFixture();
        sessions.set("api-9", runningSession({ id: "api-9", ...park }));
        await sweep(service);
        await sweep(service);
        expect(queued(sessions)).toEqual([]);
        expect(sessions.get("api-1")?.todoHoldWakes).toBeUndefined();
      },
    );

    it("waits for the handoff successor", async () => {
      const { sessions, service } = await sessionWaitFixture({
        status: "stopped",
        stopReason: "manual_pause",
      });
      sessions.set("api-10", runningSession({ id: "api-10", handoffSourceId: "api-9" }));
      await sweep(service);
      await sweep(service);
      expect(queued(sessions)).toEqual([]);
      sessions.set(
        "api-10",
        runningSession({ id: "api-10", handoffSourceId: "api-9", status: "completed" }),
      );
      await sweep(service);
      await sweep(service);
      expect(queued(sessions)).toHaveLength(1);
    });

    it.each(["handoff", "reopen", "restart"] as const)(
      "ignores transient manual_pause during %s",
      async (kind) => {
        const { sessions, service } = await sessionWaitFixture({
          status: "stopped",
          stopReason: "manual_pause",
        });
        const owner =
          kind === "restart" ? internals(service).lifecycle.begin("restore", ["api-9"]) : undefined;
        if (kind === "handoff") internals(service).handoffsInFlight.set("api-9", {});
        if (kind === "reopen") internals(service).reopensInFlight.set("api-9", {});
        await sweep(service);
        await sweep(service);
        expect(queued(sessions)).toEqual([]);

        if (owner)
          internals(service).lifecycle.settle(
            owner,
            true,
            () => "succeeded",
            () => true,
          );
        internals(service).handoffsInFlight.delete("api-9");
        internals(service).reopensInFlight.delete("api-9");
        await sweep(service);
        expect(queued(sessions)).toHaveLength(1);
      },
    );

    it("wakes once when the target completes through the lifecycle API", async () => {
      const { sessions, service } = await sessionWaitFixture();
      const owner = internals(service).lifecycle.begin("complete", ["api-9"]);
      sessions.set("api-9", runningSession({ id: "api-9", status: "completed" }));
      await sweep(service);
      expect(queued(sessions)).toEqual([]);
      internals(service).lifecycle.settle(
        owner,
        true,
        () => "succeeded",
        () => true,
      );
      expect(internals(service).lifecycle.snapshot("api-9").operation?.phase).toBe("succeeded");
      await sweep(service);
      await sweep(service);
      expect(queued(sessions)).toHaveLength(1);
    });

    it("leaves unrelated sessions untouched", async () => {
      const sessions = createSessionStore(
        runningSession(),
        runningSession({ id: "api-9" }),
        runningSession({ id: "api-2", pr: { number: 5, repo: "o/r", url: PR_URL } }),
        runningSession({ id: "api-3" }),
        runningSession({ id: "api-4" }),
      );
      ghMock.mockResolvedValue(prView("OPEN"));
      const service = await createService();
      spyOnReleaseDelivery(service);
      await holdFor(service, [...sessionWait("api-9")]);
      await holdFor(service, undefined, "api-3");
      sessions.set("api-9", runningSession({ id: "api-9", status: "completed" }));
      await sweep(service);
      expect(queued(sessions, "api-1")).toHaveLength(1);
      for (const id of ["api-2", "api-3", "api-4", "api-9"])
        expect(sessions.get(id)?.queuedMessages).toBeUndefined();
      expect(sessions.get("api-3")?.todoHoldWakes).toBeUndefined();
    });

    it("retries a failed parked wake at most 3 times across restart", async () => {
      const sessions = createSessionStore(
        runningSession({ status: "stopped", stopReason: "manual_pause" }),
        runningSession({ id: "api-9" }),
      );
      let service = await createService();
      await holdFor(service, sessionWait("api-9"));
      sessions.set("api-9", runningSession({ id: "api-9", status: "completed" }));
      const send = vi.fn().mockRejectedValue(new Error("pane gone"));
      const attach = (target: Service) => {
        vi.spyOn(internals(target), "ensureReadyForQueuedSend").mockImplementation(send);
      };
      attach(service);
      await sweep(service);
      expect(send).toHaveBeenCalledTimes(1);
      service.dispose();
      service = await createService();
      attach(service);
      await sweep(service);
      expect(send).toHaveBeenCalledTimes(1);
      await sweep(service, 10 * 60_000);
      expect(send).toHaveBeenCalledTimes(2);
      service.dispose();
      service = await createService();
      attach(service);
      await sweep(service, 10 * 60_000);
      expect(send).toHaveBeenCalledTimes(3);
      await sweep(service, 10 * 60_000);
      await sweep(service, 100 * 60_000);
      expect(send).toHaveBeenCalledTimes(3);
      expect(sessions.get("api-1")?.todoHoldWakes?.[0]?.wake?.attempts).toBe(3);
      expect(waitEvents("wait_wake_failed")).toHaveLength(3);
    });

    it("pending consent does not consume the wake", async () => {
      const { sessions, service } = await sessionWaitFixture();
      sessions.set("api-9", runningSession({ id: "api-9", status: "completed" }));
      const consent = vi.spyOn(internals(service), "hasPendingInterfaceConsent");
      consent.mockReturnValue(true);
      await sweep(service);
      expect(queued(sessions)).toEqual([]);
      expect(sessions.get("api-1")?.todoHoldWakes).toBeUndefined();
      expect(waitEvents("wait_wake_skipped")).toHaveLength(1);
      consent.mockReturnValue(false);
      await sweep(service, 11 * 60_000);
      expect(queued(sessions)).toHaveLength(1);
      expect(waitEvents("wait_wake_failed")).toHaveLength(0);
    });

    it("logs each skip and lookup failure once", async () => {
      ghMock.mockResolvedValue(prView("OPEN"));
      const sessions = createSessionStore(runningSession(), runningSession({ id: "api-9" }));
      const service = await createService();
      spyOnReleaseDelivery(service);
      await holdFor(service, [...sessionWait("api-9"), ...prWait]);
      sessions.set("api-9", runningSession({ id: "api-9", status: "completed" }));
      const holder = sessions.get("api-1");
      if (!holder) throw new Error("Missing holder");
      sessions.set("api-1", {
        ...holder,
        queuedMessages: {
          messages: [],
          awaitingPrompt: false,
          coldInput: { agentSessionId: "native", messages: [] },
        },
      });
      for (let sweeps = 0; sweeps < 20; sweeps += 1) await sweep(service, 11 * 60_000);
      expect(waitEvents("wait_wake_skipped")).toHaveLength(1);
      expect(sessions.get("api-1")?.todoHoldWakes).toBeUndefined();

      ghMock.mockClear();
      ghMock.mockRejectedValue(new Error("network down"));
      sessions.set("api-9", runningSession({ id: "api-9" }));
      sessions.set("api-1", holder);
      for (let sweeps = 0; sweeps < 20; sweeps += 1) await sweep(service, 11 * 60_000);
      expect(ghMock).toHaveBeenCalled();
      expect(waitEvents("wait_check_failed")).toHaveLength(1);
      expect(waitEvents("wait_check_failed")[0]?.[1]).toMatchObject({
        details: { kind: "pr_lookup" },
      });
    });

    it("stops checking a PR after 3 not-found answers", async () => {
      ghMock.mockResolvedValue(prView("OPEN"));
      createSessionStore(runningSession());
      const service = await createService();
      spyOnReleaseDelivery(service);
      await holdFor(service, prWait);
      ghMock.mockClear();
      ghMock.mockRejectedValue(notFound());
      for (let sweeps = 0; sweeps < 10; sweeps += 1) await sweep(service, 11 * 60_000);
      expect(ghMock).toHaveBeenCalledTimes(3);
      expect(waitEvents("wait_check_failed")).toHaveLength(1);
      expect(waitEvents("wait_check_failed")[0]?.[1]).toMatchObject({
        details: { kind: "pr_not_found" },
      });
    });

    it("caps free-text hold reminders at 3 per item", async () => {
      const sessions = createSessionStore(runningSession());
      const service = await createService();
      spyOnReleaseDelivery(service);
      const { itemId } = await holdFor(service);
      const hours = async (count: number) => {
        for (let hour = 0; hour < count; hour += 1) await sweep(service, 3_600_000);
      };
      await hours(3);
      expect(queued(sessions)).toEqual([]);
      await hours(21);
      const texts = queued(sessions);
      expect(texts).toHaveLength(3);
      expect(texts[0]).toContain("reminder 1/3");
      expect(texts[2]).toContain("reminder 3/3");
      expect(sessions.get("api-1")?.todoHoldWakes).toMatchObject([
        { itemId, reminders: { count: 3 } },
      ]);

      await service.mutateTodo("api-1", { action: "resume", itemId }, agent("api-1"));
      await service.mutateTodo(
        "api-1",
        { action: "hold", itemId, blocker: "external", reason: "Again" },
        agent("api-1"),
      );
      await hours(24);
      expect(queued(sessions)).toHaveLength(3);
      expect(waitEvents("wait_wake_sent")).toHaveLength(3);
    });

    it("resume drops a queued wait wake and pauses reminders", async () => {
      const { sessions, service, itemId } = await sessionWaitFixture();
      sessions.set("api-9", runningSession({ id: "api-9", status: "completed" }));
      await sweep(service);
      expect(queued(sessions)).toHaveLength(1);
      await service.mutateTodo("api-1", { action: "resume", itemId }, agent("api-1"));
      mockTimerPromisesSleepWithFakeTimers();
      const drain = internals(service).tryDeliverQueuedMessage("api-1");
      await vi.advanceTimersByTimeAsync(5_000);
      await drain;
      expect(sendMessageToTmuxMock).not.toHaveBeenCalled();
      expect(queued(sessions)).toEqual([]);

      const reminders = await holdFor(service);
      await service.mutateTodo(
        "api-1",
        { action: "resume", itemId: reminders.itemId },
        agent("api-1"),
      );
      for (let hour = 0; hour < 13; hour += 1) await sweep(service, 3_600_000);
      expect(queued(sessions)).toEqual([]);
    });

    it("delivers a queued wait wake while its hold is current", async () => {
      const { sessions, service } = await sessionWaitFixture();
      sessions.set("api-9", runningSession({ id: "api-9", status: "completed" }));
      await sweep(service);
      const [message] = queued(sessions);
      mockTimerPromisesSleepWithFakeTimers();
      const drain = internals(service).tryDeliverQueuedMessage("api-1");
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await drain).toBe(true);
      expect(sendMessageToTmuxMock).toHaveBeenCalledTimes(1);
      expect(sendMessageToTmuxMock.mock.calls[0]?.[1]).toBe(message);
    });

    it.each(["hold-time read sees the reopen", "hold-time read fails"] as const)(
      "does not reuse a closed PR after it reopens (%s)",
      async (mode) => {
        ghMock.mockResolvedValue(prView("OPEN"));
        const sessions = createSessionStore(runningSession());
        const service = await createService();
        spyOnReleaseDelivery(service);
        const { itemId } = await holdFor(service, prWait);
        ghMock.mockResolvedValue(prView("CLOSED"));
        await sweep(service, 6 * 60_000);
        expect(queued(sessions)).toHaveLength(1);

        await service.mutateTodo("api-1", { action: "resume", itemId }, agent("api-1"));
        if (mode === "hold-time read fails") ghMock.mockRejectedValue(new Error("network down"));
        else ghMock.mockResolvedValue(prView("OPEN"));
        await service.mutateTodo(
          "api-1",
          { action: "hold", itemId, blocker: "external", reason: "Again", waitFor: prWait },
          agent("api-1"),
        );
        ghMock.mockResolvedValue(prView("OPEN"));
        await sweep(service, 6 * 60_000);
        await sweep(service, 6 * 60_000);
        expect(queued(sessions)).toHaveLength(1);
        expect(waitEvents("wait_wake_sent")).toHaveLength(1);
      },
    );

    it("rolls back a parked attempt refused by pending consent", async () => {
      const sessions = createSessionStore(
        runningSession({ status: "stopped", stopReason: "manual_pause" }),
        runningSession({ id: "api-9" }),
      );
      const service = await createService();
      await holdFor(service, sessionWait("api-9"));
      sessions.set("api-9", runningSession({ id: "api-9", status: "completed" }));
      const restore = stubRestore(service, sessions);
      const consent = vi.spyOn(internals(service), "hasPendingInterfaceConsent");
      consent.mockReturnValue(true);
      await sweep(service);
      expect(restore).not.toHaveBeenCalled();
      expect(sessions.get("api-1")?.status).toBe("stopped");
      expect(sessions.get("api-1")?.todoHoldWakes).toBeUndefined();
      expect(waitEvents("wait_wake_failed")).toHaveLength(0);
      expect(waitEvents("wait_wake_skipped")).toHaveLength(1);

      consent.mockReturnValue(false);
      await sweep(service, 11 * 60_000);
      await sweep(service, 11 * 60_000);
      expect(queued(sessions)).toHaveLength(1);
      expect(restore).toHaveBeenCalledTimes(1);
      expect(sessions.get("api-1")?.todoHoldWakes?.[0]?.wake).toMatchObject({
        attempts: 1,
        delivered: true,
      });
      expect(waitEvents("wait_wake_failed")).toHaveLength(0);
    });

    it("drops a parked wake when the item is resumed during the restore", async () => {
      const sessions = createSessionStore(
        runningSession({ status: "stopped", stopReason: "manual_pause" }),
        runningSession({ id: "api-9" }),
      );
      const service = await createService();
      spyOnReleaseDelivery(service);
      const { itemId } = await holdFor(service, sessionWait("api-9"));
      sessions.set("api-9", runningSession({ id: "api-9", status: "completed" }));
      stubRestore(service, sessions, async () => {
        await service.mutateTodo("api-1", { action: "resume", itemId }, agent("api-1"));
      });
      await sweep(service);
      await sweep(service);
      expect(queued(sessions)).toEqual([]);
      expect(waitEvents("wait_wake_sent")).toHaveLength(0);
    });

    it("does not replay a parked wake after a restart that follows delivery", async () => {
      const sessions = createSessionStore(
        runningSession({ status: "stopped", stopReason: "manual_pause" }),
        runningSession({ id: "api-9" }),
      );
      const service = await createService();
      spyOnReleaseDelivery(service);
      await holdFor(service, sessionWait("api-9"));
      sessions.set("api-9", runningSession({ id: "api-9", status: "completed" }));
      stubRestore(service, sessions);
      await sweep(service);
      expect(queued(sessions)).toHaveLength(1);
      const delivered = sessions.get("api-1");
      if (!delivered) throw new Error("Missing holder");
      const { queuedMessages: _consumed, ...consumed } = delivered;
      sessions.set("api-1", { ...consumed, status: "stopped", stopReason: "manual_pause" });
      service.dispose();

      const restarted = await createService();
      const restore = stubRestore(restarted, sessions);
      spyOnReleaseDelivery(restarted);
      await sweep(restarted);
      await sweep(restarted, 11 * 60_000);
      expect(restore).not.toHaveBeenCalled();
      expect(queued(sessions)).toEqual([]);
    });

    it("shares one closed observation between holds on the same PR", async () => {
      ghMock.mockResolvedValue(prView("OPEN"));
      const sessions = createSessionStore(runningSession(), runningSession({ id: "api-2" }));
      const service = await createService();
      spyOnReleaseDelivery(service);
      await holdFor(service, prWait);
      await holdFor(service, prWait, "api-2");
      ghMock.mockClear();
      ghMock.mockResolvedValue(prView("CLOSED"));
      await sweep(service, 6 * 60_000);
      expect(ghMock).toHaveBeenCalledTimes(1);
      expect(queued(sessions, "api-1")).toHaveLength(1);
      expect(queued(sessions, "api-2")).toHaveLength(1);
      await sweep(service);
      expect(queued(sessions, "api-1")).toHaveLength(1);
      expect(queued(sessions, "api-2")).toHaveLength(1);
    });

    it("keeps a close observation for older holds when a newer hold reads OPEN", async () => {
      ghMock.mockResolvedValue(prView("OPEN"));
      const sessions = createSessionStore(runningSession(), runningSession({ id: "api-2" }));
      const service = await createService();
      spyOnReleaseDelivery(service);
      await holdFor(service, prWait);
      vi.setSystemTime(new Date(Date.now() + 1_000));
      ghMock.mockResolvedValue(prView("CLOSED"));
      await expect(holdFor(service, prWait, "api-2")).rejects.toMatchObject({
        code: "invalid_todo_request",
      });
      vi.setSystemTime(new Date(Date.now() + 1_000));
      ghMock.mockResolvedValue(prView("OPEN"));
      await holdFor(service, prWait, "api-2");
      await sweep(service, 1_000);
      expect(queued(sessions, "api-1")).toHaveLength(1);
      expect(queued(sessions, "api-2")).toHaveLength(0);
      expect(waitEvents("wait_wake_sent")).toHaveLength(1);
      await sweep(service);
      expect(queued(sessions, "api-1")).toHaveLength(1);
    });

    it("wakes a parked holder whose pane is live exactly once", async () => {
      const sessions = createSessionStore(
        runningSession({ status: "stopped", stopReason: "manual_pause" }),
        runningSession({ id: "api-9" }),
      );
      const service = await createService();
      spyOnReleaseDelivery(service);
      await holdFor(service, sessionWait("api-9"));
      sessions.set("api-9", runningSession({ id: "api-9", status: "completed" }));
      // A live pane: readiness leaves the stopped record untouched.
      const restore = vi
        .spyOn(internals(service), "ensureReadyForQueuedSend")
        .mockResolvedValue(undefined);
      await sweep(service);
      expect(restore).toHaveBeenCalledTimes(1);
      expect(queued(sessions)).toHaveLength(1);
      expect(sessions.get("api-1")?.status).toBe("running");
      expect(sessions.get("api-1")?.todoHoldWakes?.[0]?.wake).toMatchObject({ delivered: true });
      expect(waitEvents("wait_wake_sent")).toHaveLength(1);
      await sweep(service);
      await sweep(service, 11 * 60_000);
      expect(queued(sessions)).toHaveLength(1);
      expect(waitEvents("wait_wake_sent")).toHaveLength(1);
    });

    it("activates a live-pane parked holder although readiness rewrites its record", async () => {
      const sessions = createSessionStore(
        runningSession({ status: "stopped", stopReason: "manual_pause" }),
        runningSession({ id: "api-9" }),
      );
      const service = await createService();
      spyOnReleaseDelivery(service);
      await holdFor(service, sessionWait("api-9"));
      sessions.set("api-9", runningSession({ id: "api-9", status: "completed" }));
      vi.spyOn(internals(service), "ensureReadyForQueuedSend").mockImplementation(async () => {
        const holder = sessions.get("api-1");
        if (holder) sessions.set("api-1", { ...holder, updatedAt: "2026-03-18T10:09:00.000Z" });
      });
      await sweep(service);
      expect(queued(sessions)).toHaveLength(1);
      expect(sessions.get("api-1")?.status).toBe("running");
      expect(waitEvents("wait_wake_sent")).toHaveLength(1);
      await sweep(service, 11 * 60_000);
      expect(queued(sessions)).toHaveLength(1);
    });

    it("sends nothing when the user stops the parked holder during readiness", async () => {
      const sessions = createSessionStore(
        runningSession({ status: "stopped", stopReason: "manual_pause" }),
        runningSession({ id: "api-9" }),
      );
      const service = await createService();
      spyOnReleaseDelivery(service);
      await holdFor(service, sessionWait("api-9"));
      sessions.set("api-9", runningSession({ id: "api-9", status: "completed" }));
      vi.spyOn(internals(service), "ensureReadyForQueuedSend").mockImplementation(async () => {
        const holder = sessions.get("api-1");
        if (holder) sessions.set("api-1", { ...holder, status: "killed" });
      });
      await sweep(service);
      expect(queued(sessions)).toHaveLength(0);
      expect(sessions.get("api-1")?.status).toBe("killed");
      expect(waitEvents("wait_wake_sent")).toHaveLength(0);
      // The attempt this sweep charged is given back.
      expect(sessions.get("api-1")?.todoHoldWakes).toBeUndefined();
    });

    it("restores a holder whose readiness keeps changing it at most once per retry window", async () => {
      const sessions = createSessionStore(
        runningSession({ status: "stopped", stopReason: "manual_pause" }),
        runningSession({ id: "api-9" }),
      );
      const service = await createService();
      spyOnReleaseDelivery(service);
      await holdFor(service, sessionWait("api-9"));
      sessions.set("api-9", runningSession({ id: "api-9", status: "completed" }));
      let calls = 0;
      const restore = vi
        .spyOn(internals(service), "ensureReadyForQueuedSend")
        .mockImplementation(async () => {
          calls += 1;
          const holder = sessions.get("api-1");
          if (holder) sessions.set("api-1", { ...holder, tmuxSession: `api-1-${calls}` });
        });
      for (let minute = 0; minute < 9; minute += 1) await sweep(service);
      expect(restore).toHaveBeenCalledTimes(1);
      expect(queued(sessions)).toHaveLength(0);
      await sweep(service, 2 * 60_000);
      expect(restore).toHaveBeenCalledTimes(2);
      expect(waitEvents("wait_wake_failed")).toHaveLength(0);
    });

    it("a reopened source that runs again keeps the wait open though its successor completed", async () => {
      const sessions = createSessionStore(runningSession(), runningSession({ id: "api-9" }));
      const service = await createService();
      spyOnReleaseDelivery(service);
      await holdFor(service, sessionWait("api-9"));
      sessions.set(
        "api-12",
        runningSession({ id: "api-12", handoffSourceId: "api-9", status: "completed" }),
      );
      await sweep(service);
      await sweep(service);
      expect(queued(sessions)).toHaveLength(0);
      sessions.set("api-9", runningSession({ id: "api-9", status: "completed" }));
      await sweep(service);
      expect(queued(sessions)).toHaveLength(1);
    });

    it("a completed live successor does not hide a running archived branch", async () => {
      const sessions = createSessionStore(runningSession(), runningSession({ id: "api-9" }));
      const service = await createService();
      spyOnReleaseDelivery(service);
      await holdFor(service, sessionWait("api-9"));
      sessions.set(
        "api-9",
        runningSession({ id: "api-9", status: "stopped", stopReason: "manual_pause" }),
      );
      // A handed off to B (archived, completed) whose successor C runs; A was reopened and
      // handed off again to D, which completed.
      sessions.set(
        "api-12",
        runningSession({ id: "api-12", handoffSourceId: "api-9", status: "completed" }),
      );
      sessions.set("api-11", runningSession({ id: "api-11", handoffSourceId: "api-10" }));
      listArchivedSessionsMock.mockReturnValue([
        runningSession({ id: "api-10", status: "completed", handoffSourceId: "api-9" }),
      ]);
      await sweep(service);
      expect(queued(sessions)).toHaveLength(0);
      sessions.set(
        "api-11",
        runningSession({ id: "api-11", handoffSourceId: "api-10", status: "completed" }),
      );
      await sweep(service);
      expect(queued(sessions)).toHaveLength(1);
    });

    it("applies a CLOSED read that queued behind an OPEN poll", async () => {
      ghMock.mockResolvedValue(prView("OPEN"));
      const sessions = createSessionStore(runningSession(), runningSession({ id: "api-2" }));
      const service = await createService();
      spyOnReleaseDelivery(service);
      await holdFor(service, prWait);
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let calls = 0;
      ghMock.mockImplementation(async () => {
        calls += 1;
        if (calls > 1) return prView("CLOSED");
        await gate;
        return prView("OPEN");
      });
      const settle = async () => {
        for (let tick = 0; tick < 100; tick += 1) await Promise.resolve();
      };
      const sweeping = sweep(service, 6 * 60_000);
      await settle();
      // The hold-time read waits in the poll queue behind the sweep's OPEN request.
      const refused = holdFor(service, prWait, "api-2").catch((error: unknown) => error);
      await settle();
      expect(calls).toBe(1);
      vi.setSystemTime(new Date(Date.now() + 1_000));
      release();
      await sweeping;
      expect(await refused).toMatchObject({ code: "invalid_todo_request" });
      expect(calls).toBe(2);
      // Reads and cache writes are serialized: the later read is the cached state.
      const cache = (service as unknown as { todoWaitPrChecks: Map<string, { outcome: string }> })
        .todoWaitPrChecks;
      expect(cache.get(PR_URL)?.outcome).toBe("closed");
      await sweep(service);
      expect(queued(sessions, "api-1")).toHaveLength(1);
      expect(waitEvents("wait_wake_sent")).toHaveLength(1);
    });

    it("refuses a hold whose read queued behind a sweep that recorded MERGED", async () => {
      ghMock.mockResolvedValue(prView("OPEN"));
      const sessions = createSessionStore(runningSession(), runningSession({ id: "api-3" }));
      const service = await createService();
      spyOnReleaseDelivery(service);
      await holdFor(service, prWait);
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let calls = 0;
      ghMock.mockImplementation(async () => {
        calls += 1;
        if (calls > 1) throw new Error("network down");
        await gate;
        return prView("MERGED");
      });
      const settle = async () => {
        for (let tick = 0; tick < 100; tick += 1) await Promise.resolve();
      };
      const sweeping = sweep(service, 6 * 60_000);
      await settle();
      // A hold-time read of a new holder queues behind the sweep's request; its own gh call
      // would fail.
      const held = holdFor(service, prWait, "api-3").catch((error: unknown) => error);
      await settle();
      expect(calls).toBe(1);
      release();
      await sweeping;
      // The merge recorded by the sweep answers the queued read: refused, no second gh call.
      expect(await held).toMatchObject({
        code: "invalid_todo_request",
        message: expect.stringContaining("already merged"),
      });
      expect(calls).toBe(1);
      expect(waitEvents("wait_wake_sent")).toHaveLength(1);
      const cache = (service as unknown as { todoWaitPrChecks: Map<string, { outcome: string }> })
        .todoWaitPrChecks;
      expect(cache.get(PR_URL)?.outcome).toBe("merged");
      await sweep(service);
      expect(queued(sessions, "api-1")).toHaveLength(1);
      expect(queued(sessions, "api-3")).toHaveLength(0);
      expect(waitEvents("wait_wake_sent")).toHaveLength(1);
    });

    it("refuses a hold on a cached merge even when the poll budget skips the read", async () => {
      ghMock.mockResolvedValue(prView("OPEN"));
      const sessions = createSessionStore(runningSession(), runningSession({ id: "api-2" }));
      const service = await createService();
      spyOnReleaseDelivery(service);
      await holdFor(service, prWait);
      ghMock.mockResolvedValue(prView("MERGED"));
      await sweep(service, 6 * 60_000);
      expect(queued(sessions, "api-1")).toHaveLength(1);
      ghMock.mockClear();
      const gh = await import("../../src/gh.js");
      gh.noteGitHubRateLimitHit();
      try {
        // Cooldown: the admission callback never runs, so only the locked recheck can refuse.
        await expect(holdFor(service, prWait, "api-2")).rejects.toMatchObject({
          code: "invalid_todo_request",
          message: expect.stringContaining("already merged"),
        });
        expect(ghMock).not.toHaveBeenCalled();
        await sweep(service);
        expect(queued(sessions, "api-2")).toHaveLength(0);
        expect(waitEvents("wait_wake_sent")).toHaveLength(1);
      } finally {
        // The budget ledger is process-global: let the cooldown expire and clear it.
        vi.setSystemTime(new Date(Date.now() + 48 * 3_600_000));
        gh.pollBudgetState();
      }
    });

    it("a failed read keeps the cached outcome and close observation", async () => {
      ghMock.mockResolvedValue(prView("OPEN"));
      createSessionStore(runningSession(), runningSession({ id: "api-2" }));
      const service = await createService();
      spyOnReleaseDelivery(service);
      await holdFor(service, prWait);
      ghMock.mockResolvedValue(prView("CLOSED"));
      await sweep(service, 6 * 60_000);
      const cache = (
        service as unknown as {
          todoWaitPrChecks: Map<string, { outcome: string | null; closedObservedAt?: number }>;
        }
      ).todoWaitPrChecks;
      const closed = cache.get(PR_URL);
      expect(closed).toMatchObject({ outcome: "closed" });
      vi.setSystemTime(new Date(Date.now() + 1_000));
      ghMock.mockRejectedValue(new Error("network down"));
      await holdFor(service, prWait, "api-2");
      expect(cache.get(PR_URL)).toMatchObject({
        outcome: "closed",
        closedObservedAt: closed?.closedObservedAt,
      });
    });

    it("refuses a hold on a PR already known merged, with no worktree or a failing gh", async () => {
      ghMock.mockResolvedValue(prView("OPEN"));
      createSessionStore(
        runningSession(),
        runningSession({ id: "api-2" }),
        runningSession({ id: "api-3", worktreePath: "" }),
      );
      const service = await createService();
      spyOnReleaseDelivery(service);
      await holdFor(service, prWait);
      ghMock.mockResolvedValue(prView("MERGED"));
      await sweep(service, 6 * 60_000);
      ghMock.mockClear();
      ghMock.mockRejectedValue(new Error("network down"));
      for (const id of ["api-2", "api-3"])
        await expect(holdFor(service, prWait, id)).rejects.toMatchObject({
          code: "invalid_todo_request",
          message: expect.stringContaining("already merged"),
        });
      expect(ghMock).not.toHaveBeenCalled();
    });

    it("wakes a hold placed while the PR poll was in flight", async () => {
      ghMock.mockResolvedValue(prView("OPEN"));
      // An empty worktree path: this holder can read no PR itself and relies on the shared cache.
      const sessions = createSessionStore(
        runningSession(),
        runningSession({ id: "api-2", worktreePath: "" }),
      );
      const service = await createService();
      spyOnReleaseDelivery(service);
      await holdFor(service, prWait);
      ghMock.mockImplementation(async () => {
        vi.setSystemTime(new Date(Date.now() + 1_000));
        await holdFor(service, prWait, "api-2");
        vi.setSystemTime(new Date(Date.now() + 1_000));
        return prView("CLOSED");
      });
      await sweep(service, 6 * 60_000);
      expect(queued(sessions, "api-1")).toHaveLength(1);
      expect(queued(sessions, "api-2")).toHaveLength(1);
    });

    it("never activates a holder killed after the sweep read, pane live or not", async () => {
      const sessions = createSessionStore(
        runningSession({ status: "stopped", stopReason: "manual_pause" }),
        runningSession({ id: "api-9" }),
      );
      const service = await createService();
      spyOnReleaseDelivery(service);
      await holdFor(service, sessionWait("api-9"));
      sessions.set("api-9", runningSession({ id: "api-9", status: "completed" }));
      // Killed between the sweep's read and the claim; teardown left the pane alive.
      const block = internals(service).todoWaitDeliveryBlock.bind(service);
      vi.spyOn(internals(service), "todoWaitDeliveryBlock").mockImplementation(
        async (session, plan) => {
          const holder = sessions.get("api-1");
          if (holder) sessions.set("api-1", { ...holder, status: "killed" });
          return block(session, plan);
        },
      );
      const restore = vi
        .spyOn(internals(service), "ensureReadyForQueuedSend")
        .mockResolvedValue(undefined);
      await sweep(service);
      expect(restore).not.toHaveBeenCalled();
      expect(queued(sessions)).toHaveLength(0);
      expect(sessions.get("api-1")?.status).toBe("killed");
      expect(waitEvents("wait_wake_sent")).toHaveLength(0);
    });

    it("reads no archive while a handed-off source has a live successor", async () => {
      const sessions = createSessionStore(runningSession(), runningSession({ id: "api-9" }));
      const service = await createService();
      spyOnReleaseDelivery(service);
      await holdFor(service, sessionWait("api-9"));
      sessions.set(
        "api-9",
        runningSession({ id: "api-9", status: "stopped", stopReason: "manual_pause" }),
      );
      sessions.set("api-10", runningSession({ id: "api-10", handoffSourceId: "api-9" }));
      listArchivedSessionsMock.mockClear();
      await sweep(service);
      await sweep(service);
      expect(listArchivedSessionsMock).not.toHaveBeenCalled();
      expect(queued(sessions)).toHaveLength(0);
    });

    it("does not resolve a session wait through an archived intermediate", async () => {
      const sessions = createSessionStore(runningSession(), runningSession({ id: "api-9" }));
      const service = await createService();
      spyOnReleaseDelivery(service);
      await holdFor(service, sessionWait("api-9"));
      // GC archived the completed intermediate; its successor still runs.
      sessions.set(
        "api-9",
        runningSession({ id: "api-9", status: "stopped", stopReason: "manual_pause" }),
      );
      sessions.set("api-11", runningSession({ id: "api-11", handoffSourceId: "api-10" }));
      listArchivedSessionsMock.mockReturnValue([
        runningSession({ id: "api-10", status: "completed", handoffSourceId: "api-9" }),
      ]);
      await sweep(service);
      expect(queued(sessions)).toHaveLength(0);
      expect(waitEvents("wait_wake_sent")).toHaveLength(0);
      // One project's archive, read once per sweep.
      expect(listArchivedSessionsMock).toHaveBeenCalledTimes(1);
      expect(listArchivedSessionsMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.any(Function),
        new Set(["api"]),
      );
      sessions.set(
        "api-11",
        runningSession({ id: "api-11", handoffSourceId: "api-10", status: "completed" }),
      );
      await sweep(service);
      expect(queued(sessions)).toHaveLength(1);
      expect(waitEvents("wait_wake_sent")).toHaveLength(1);
    });

    it("drops in-memory wait state when its hold ends", async () => {
      ghMock.mockResolvedValue(prView("OPEN"));
      createSessionStore(runningSession());
      const service = await createService();
      spyOnReleaseDelivery(service);
      const { itemId } = await holdFor(service, prWait);
      ghMock.mockRejectedValue(new Error("network down"));
      await sweep(service, 6 * 60_000);
      const state = service as unknown as {
        todoWaitPrChecks: Map<string, unknown>;
        todoWaitSkipUntil: Map<string, unknown>;
        todoWaitLogged: Set<string>;
      };
      expect(state.todoWaitPrChecks.size).toBe(1);
      expect(state.todoWaitSkipUntil.size).toBe(1);
      expect(state.todoWaitLogged.size).toBe(1);
      await service.mutateTodo("api-1", { action: "resume", itemId }, agent("api-1"));
      await sweep(service);
      expect(state.todoWaitPrChecks.size).toBe(0);
      expect(state.todoWaitSkipUntil.size).toBe(0);
      expect(state.todoWaitLogged.size).toBe(0);
    });

    it("prunes the state of a completed item", async () => {
      const sessions = createSessionStore(runningSession());
      const service = await createService();
      spyOnReleaseDelivery(service);
      const { itemId } = await holdFor(service);
      for (let hour = 0; hour < 5; hour += 1) await sweep(service, 3_600_000);
      expect(sessions.get("api-1")?.todoHoldWakes).toHaveLength(1);
      await service.mutateTodo("api-1", { action: "resume", itemId }, agent("api-1"));
      await service.mutateTodo(
        "api-1",
        { action: "complete", itemId, reason: "done" },
        agent("api-1"),
      );
      await sweep(service);
      expect(sessions.get("api-1")?.todoHoldWakes).toBeUndefined();
    });

    it("hold replaced during sweep sends nothing", async () => {
      const { sessions, service, itemId } = await sessionWaitFixture();
      sessions.set("api-9", runningSession({ id: "api-9", status: "completed" }));
      const original = internals(service).todoWaitDeliveryBlock.bind(service);
      vi.spyOn(internals(service), "todoWaitDeliveryBlock").mockImplementationOnce(
        async (session, plan) => {
          await service.mutateTodo("api-1", { action: "resume", itemId }, agent("api-1"));
          await service.mutateTodo(
            "api-1",
            { action: "hold", itemId, blocker: "external", reason: "Replaced" },
            agent("api-1"),
          );
          return original(session, plan);
        },
      );
      await sweep(service);
      expect(queued(sessions)).toEqual([]);
      expect(sessions.get("api-1")?.todoHoldWakes).toBeUndefined();
      expect(waitEvents("wait_wake_sent")).toHaveLength(0);
    });

    it("writes wake and delivered mark together", async () => {
      const { sessions, service } = await sessionWaitFixture();
      sessions.set("api-9", runningSession({ id: "api-9", status: "completed" }));
      writeSessionMock.mockClear();
      await sweep(service);
      const writes = writeSessionMock.mock.calls.map(([, record]) => record as SessionRecord);
      const withQueue = writes.filter(
        (record) => (record.queuedMessages?.messages.length ?? 0) > 0,
      );
      const withMark = writes.filter((record) => record.todoHoldWakes?.[0]?.wake?.delivered);
      expect(withQueue).toHaveLength(1);
      expect(withMark).toEqual(withQueue);
      expect(withQueue[0]?.queuedMessages?.todoResumeWakes?.[0]?.origin.kind).toBe("wait");
    });

    it("marks a duplicate queued wake without a second copy", async () => {
      const { sessions, service } = await sessionWaitFixture();
      sessions.set("api-9", runningSession({ id: "api-9", status: "completed" }));
      await sweep(service);
      const woken = sessions.get("api-1");
      if (!woken) throw new Error("Missing holder");
      const { todoHoldWakes: _mark, ...unmarked } = woken;
      sessions.set("api-1", unmarked);
      await sweep(service);
      expect(queued(sessions)).toHaveLength(1);
      expect(sessions.get("api-1")?.todoHoldWakes?.[0]?.wake?.delivered).toBe(true);
      await sweep(service);
      expect(queued(sessions)).toHaveLength(1);
    });

    it("isolates a corrupt ledger", async () => {
      const sessions = createSessionStore(
        runningSession({ id: "api-2" }),
        runningSession(),
        runningSession({ id: "api-9" }),
      );
      const service = await createService();
      spyOnReleaseDelivery(service);
      await holdFor(service, sessionWait("api-9"));
      await holdFor(service, undefined, "api-2");
      writeFileSync(join(TEST_DATA_DIR, "sessions", "api-2", "todo.jsonl"), "not json\n");
      sessions.set("api-9", runningSession({ id: "api-9", status: "completed" }));
      for (let sweeps = 0; sweeps < 5; sweeps += 1) await sweep(service);
      expect(queued(sessions)).toHaveLength(1);
      expect(queued(sessions, "api-2")).toEqual([]);
      expect(waitEvents("wait_check_failed")).toHaveLength(1);
      expect(waitEvents("wait_check_failed")[0]?.[1]).toMatchObject({
        details: { kind: "ledger_unreadable" },
      });
    });

    it("checks each awaited PR at most once per recheck window", async () => {
      ghMock.mockResolvedValue(prView("OPEN"));
      createSessionStore(runningSession(), runningSession({ id: "api-2" }));
      const service = await createService();
      spyOnReleaseDelivery(service);
      await holdFor(service, prWait);
      await holdFor(service, prWait, "api-2");
      ghMock.mockClear();
      // The hold-time read counts as the last check.
      await sweep(service);
      expect(ghMock).not.toHaveBeenCalled();
      await sweep(service, 5 * 60_000);
      expect(ghMock).toHaveBeenCalledTimes(1);
      await sweep(service);
      expect(ghMock).toHaveBeenCalledTimes(1);
      await sweep(service, 5 * 60_000);
      expect(ghMock).toHaveBeenCalledTimes(2);
    });

    it("reads a task ledger once per sweep", async () => {
      const task = { taskId: "1", taskDataVersion: 1, todoLedgerVersion: 1 } as const;
      createSessionStore(runningSession(task), runningSession({ id: "api-2", ...task }));
      const service = await createService();
      spyOnReleaseDelivery(service);
      await holdFor(service);
      await holdFor(service, undefined, "api-2");
      readTaskLedgerSourcesMock.mockClear();
      await sweep(service);
      expect(readTaskLedgerSourcesMock).toHaveBeenCalledTimes(1);
    });
  });

  describe("declared question", () => {
    it("shows on the view and keeps its id, askedAt and answers on an identical re-declare", async () => {
      createSessionStore(runningSession({ agentLaunchId: "launch-a" }));
      const service = await createService();
      try {
        const first = await service.writeTaskStatus("api-1", twoQuestions);
        const view = await service.get("api-1");
        expect(view.request).toEqual({
          kind: "question",
          id: first.request?.id,
          askedAt: "2026-03-18T10:05:00.000Z",
          questions: twoQuestions.questions.map((question) => ({ ...question, imageBytes: [] })),
          answers: [],
          current: 0,
        });
        vi.spyOn(service, "send").mockResolvedValue({} as SessionView);
        await service.answerRequest("api-1", {
          kind: "option",
          requestId: first.request?.id ?? "",
          questionIndex: 0,
          value: "deploy",
        });
        await vi.advanceTimersByTimeAsync(1_000);
        const again = await service.writeTaskStatus("api-1", {
          ...twoQuestions,
          revision: first.revision,
        });
        expect(again.request).toMatchObject({
          id: first.request?.id,
          askedAt: "2026-03-18T10:05:00.000Z",
          answers: [{ kind: "option", value: "deploy" }],
        });
        const changed = await service.writeTaskStatus("api-1", {
          ...declaration,
          revision: again.revision,
          questions: [{ ...deployQuestion, question: "Deploy to staging?" }],
        });
        expect(changed.request?.id).not.toBe(first.request?.id);
        expect(changed.request?.askedAt).toBe("2026-03-18T10:05:01.000Z");
        expect(changed.request?.answers).toEqual([]);
      } finally {
        service.dispose();
      }
    });

    it("shows each request image with its size, null once the artifact is gone", async () => {
      const dir = await useRealArtifacts();
      writeFileSync(join(dir, "a.png"), png(10, 10));
      writeFileSync(join(dir, "b.png"), png(20, 10));
      createSessionStore(runningSession({ agentLaunchId: "launch-a" }));
      const service = await createService();
      try {
        await service.writeTaskStatus("api-1", {
          ...declaration,
          questions: [{ ...deployQuestion, images: ["b.png", "a.png"] }],
        });
        rmSync(join(dir, "a.png"));
        const view = await service.get("api-1");
        expect(view.request).toMatchObject({
          questions: [
            {
              images: ["b.png", "a.png"],
              imageBytes: [png(20, 10).length, null],
            },
          ],
        });
      } finally {
        service.dispose();
      }
    });

    it("points a stale-revision declaration at the newer work, never at the current revision", async () => {
      createSessionStore(runningSession({ agentLaunchId: "launch-a" }));
      const service = await createService();
      try {
        await expect(
          service.writeTaskStatus("api-1", { ...twoQuestions, revision: 3 }),
        ).rejects.toMatchObject({
          code: "stale_task_status",
          message:
            'Task revision 3 is stale: newer work arrived. Handle it first, then read the current revision with "$SPUR_STATUS_COMMAND" --json',
        });
      } finally {
        service.dispose();
      }
    });

    it("accepts an image from the artifacts dir of a desk session's workspace", async () => {
      const dir = await useRealArtifacts("desk-1");
      writeFileSync(join(dir, "a.png"), png(10, 10));
      createSessionStore(runningSession({ agentLaunchId: "launch-a", workspaceId: "desk-1" }));
      const service = await createService();
      try {
        await service.writeTaskStatus("api-1", {
          ...declaration,
          questions: [{ ...deployQuestion, images: ["a.png"] }],
        });
        expect((await service.get("api-1")).request).toMatchObject({
          questions: [{ images: ["a.png"], imageBytes: [png(10, 10).length] }],
        });
      } finally {
        service.dispose();
      }
    });

    it("delivers one answer with source-free text, then rejects the stale one", async () => {
      const store = createSessionStore(runningSession({ agentLaunchId: "launch-a" }));
      const service = await createService();
      try {
        const { request } = await service.writeTaskStatus("api-1", declaration);
        const at = { requestId: request?.id ?? "", questionIndex: 0 };
        const delivery = holdFinalAnswerDelivery(service);
        const events: SessionAttentionEvent[] = [];
        service.attentionEvents.subscribe((event) => events.push(event));

        await expect(
          service.answerRequest("api-1", { ...at, kind: "option", value: "nope" }, "ui"),
        ).rejects.toMatchObject({ statusCode: 400, code: "invalid_answer" });
        const answers = await Promise.allSettled([
          service.answerRequest("api-1", { ...at, kind: "option", value: "deploy" }, "ui"),
          service.answerRequest("api-1", { ...at, kind: "text", text: "ship it" }, "ui"),
        ]);

        expect(answers.map((answer) => answer.status).sort()).toEqual(["fulfilled", "rejected"]);
        expect(answers.find((answer) => answer.status === "rejected")).toMatchObject({
          reason: { statusCode: 409, code: "request_superseded" },
        });
        expect(delivery).toHaveBeenCalledOnce();
        expect(store.get("api-1")?.queuedMessages?.messages).toHaveLength(1);
        expect(store.get("api-1")?.queuedMessages?.messages[0]).toMatch(
          /^Answers to your questions:\n1\. Deploy now\?\n(deploy|Other: ship it)$/,
        );
        expect(events).toEqual([
          {
            kind: "request_answered",
            sessionId: "api-1",
            requestId: at.requestId,
          },
        ]);
        expect((await service.get("api-1")).request).toBeUndefined();
        expect(deleteTelegramMessageMock).not.toHaveBeenCalled();
      } finally {
        service.dispose();
      }
    });

    it("S10: advances through questions and delivers every answer once after the last", async () => {
      const store = createSessionStore(runningSession({ agentLaunchId: "launch-a" }));
      const service = await createService();
      try {
        const { request } = await service.writeTaskStatus("api-1", twoQuestions);
        const requestId = request?.id ?? "";
        const delivery = holdFinalAnswerDelivery(service);
        const events: SessionAttentionEvent[] = [];
        service.attentionEvents.subscribe((event) => events.push(event));

        await service.answerRequest("api-1", {
          kind: "option",
          requestId,
          questionIndex: 0,
          value: "wait",
        });
        expect(delivery).not.toHaveBeenCalled();
        expect(store.get("api-1")?.queuedMessages).toBeUndefined();
        expect(events).toEqual([
          { kind: "request_progress", sessionId: "api-1", requestId, questionIndex: 0 },
        ]);
        expect((await service.get("api-1")).request).toMatchObject({
          id: requestId,
          current: 1,
          answers: [{ kind: "option", value: "wait" }],
        });
        // S10b: the answered index is stale now.
        await expect(
          service.answerRequest("api-1", {
            kind: "option",
            requestId,
            questionIndex: 0,
            value: "deploy",
          }),
        ).rejects.toMatchObject({ statusCode: 409, reason: "index" });
        // A multi-select takes values, not one value.
        await expect(
          service.answerRequest("api-1", {
            kind: "option",
            requestId,
            questionIndex: 1,
            value: "web",
          }),
        ).rejects.toMatchObject({ statusCode: 400 });

        // S10c: racing final answers deliver once.
        const finals = await Promise.allSettled([
          service.answerRequest("api-1", {
            kind: "options",
            requestId,
            questionIndex: 1,
            values: ["cli", "web"],
          }),
          service.answerRequest("api-1", {
            kind: "text",
            requestId,
            questionIndex: 1,
            text: "mobile",
          }),
        ]);
        expect(finals.map((answer) => answer.status).sort()).toEqual(["fulfilled", "rejected"]);
        expect(delivery).toHaveBeenCalledOnce();
        expect(store.get("api-1")?.queuedMessages?.messages).toHaveLength(1);
        expect(store.get("api-1")?.queuedMessages?.messages[0]).toMatch(
          /^Answers to your questions:\n1\. Deploy now\?\nwait\n2\. Which targets\?\n(cli, web|Other: mobile)$/,
        );
        expect(events.at(-1)).toEqual({
          kind: "request_answered",
          sessionId: "api-1",
          requestId,
        });
        expect((await service.get("api-1")).request).toBeUndefined();
      } finally {
        service.dispose();
      }
    });

    it("keeps the session on the dashboard list across each answer", async () => {
      createSessionStore(runningSession({ agentLaunchId: "launch-a" }));
      const service = await createService();
      try {
        const { request } = await service.writeTaskStatus("api-1", twoQuestions);
        const requestId = request?.id ?? "";
        const delivery = holdFinalAnswerDelivery(service);
        const listed = async () => await service.list({ view: "dashboard" });
        expect((await listed()).map((row) => row.id)).toEqual(["api-1"]);
        await service.answerRequest("api-1", {
          kind: "option",
          requestId,
          questionIndex: 0,
          value: "wait",
        });
        expect(await listed()).toEqual([
          expect.objectContaining({
            id: "api-1",
            request: expect.objectContaining({ id: requestId, current: 1 }),
          }),
        ]);
        await service.answerRequest("api-1", {
          kind: "options",
          requestId,
          questionIndex: 1,
          values: ["web"],
        });
        const rows = await listed();
        expect(rows.map((row) => row.id)).toEqual(["api-1"]);
        expect(rows[0]?.request).toBeUndefined();
        expect(delivery).toHaveBeenCalledOnce();
      } finally {
        service.dispose();
      }
    });
  });

  it("keeps the session on the dashboard list while the answers are delivered", async () => {
    createSessionStore(runningSession({ agentLaunchId: "launch-a" }));
    const service = await createService();
    try {
      const { request } = await service.writeTaskStatus("api-1", {
        ...declaration,
        questions: [deployQuestion],
      });
      const listed = async () => (await service.list({ view: "dashboard" })).map((row) => row.id);
      expect(await listed()).toEqual(["api-1"]);
      const duringDelivery: string[][] = [];
      sendMessageInputMock.mockImplementationOnce(async () => {
        duringDelivery.push(await listed());
      });
      await service.answerRequest("api-1", {
        kind: "option",
        requestId: request?.id ?? "",
        questionIndex: 0,
        value: "deploy",
      });
      await service.settleBackgroundSpawns();
      expect(duringDelivery).toEqual([["api-1"]]);
      expect(await listed()).toEqual(["api-1"]);
    } finally {
      service.dispose();
    }
  });

  it("keeps the session on the dashboard list while a declaration's row rebuilds", async () => {
    createSessionStore(runningSession({ agentLaunchId: "launch-a" }));
    const service = await createService();
    try {
      const listed = async () => (await service.list({ view: "dashboard" })).map((row) => row.id);
      const { revision } = await service.writeTaskStatus("api-1", twoQuestions);
      expect(await listed()).toEqual(["api-1"]);
      const duringRebuild: string[][] = [];
      const internals = service as unknown as {
        refreshDashboardCacheEntry(record: SessionRecord): Promise<void>;
      };
      vi.spyOn(internals, "refreshDashboardCacheEntry").mockImplementationOnce(async () => {
        duringRebuild.push(await listed());
      });
      await service.writeTaskStatus("api-1", {
        state: "clear",
        revision,
        agentLaunchId: "launch-a",
      });
      expect(duringRebuild).toEqual([["api-1"]]);
    } finally {
      service.dispose();
    }
  });

  describe("final question durable acceptance", () => {
    const bundle = [
      "Answers to your questions:",
      "1. Deploy now?",
      "wait",
      "2. Which targets?",
      "cli, web",
    ].join("\n");

    async function fixture() {
      const config = baseConfig();
      config.projects.api.path = join(TEST_DATA_DIR, "repo");
      loadConfigMock.mockReturnValue(config);
      const store = createSessionStore(
        runningSession({
          agentLaunchId: "launch-a",
          agentSessionId: "native-a",
          worktreePath: join(TEST_DATA_DIR, "workspace"),
        }),
      );
      const service = await createService();
      const internals = service as unknown as {
        scheduleDeliveryRunner(id: string): void;
        ensureDeliveryRunner(id: string): void;
        ensureReadyForQueuedSend(...args: unknown[]): Promise<void>;
        tryDeliverQueuedMessage(id: string): Promise<boolean>;
        deliverQueuedMessage(
          session: SessionRecord,
          message: string,
        ): Promise<SessionRecord | null>;
        completeAgentMessage(...args: unknown[]): Promise<unknown>;
        recoverTypedQueuedMessage(id: string): Promise<void>;
        settleSubmitHold(
          session: SessionRecord,
          state: "waiting",
          activityAt: Date | null,
        ): Promise<SessionRecord>;
        paneGenerationMatches(...args: unknown[]): Promise<boolean>;
        relaunchSessionInPlace(...args: unknown[]): Promise<unknown>;
        writeRecoverySession(session: SessionRecord): SessionRecord;
        runDashboardCacheTick(): Promise<void>;
        lifecycle: SessionLifecycleRegister;
      };
      holdFinalAnswerDelivery(service);
      vi.spyOn(internals, "scheduleDeliveryRunner").mockImplementation(() => {});
      const baseline = {
        agent: "claude" as const,
        file: join(TEST_DATA_DIR, "turn.jsonl"),
        size: 0,
      };
      const scan = vi.fn().mockResolvedValue({ found: true, lastScannedFile: baseline.file });
      createAgentSubmitAckBindingMock.mockResolvedValue({ baseline, scan });
      const current = () => {
        const record = store.get("api-1");
        if (!record) throw new Error("missing fixture session");
        return record;
      };
      const { request } = await service.writeTaskStatus("api-1", twoQuestions);
      const requestId = request?.id ?? "";
      await service.answerRequest("api-1", {
        kind: "option",
        requestId,
        questionIndex: 0,
        value: "wait",
      });
      const finish = () =>
        service.answerRequest("api-1", {
          kind: "options",
          requestId,
          questionIndex: 1,
          values: ["cli", "web"],
        });
      return { service, internals, store, current, requestId, finish, baseline, scan };
    }

    it("retains accepted answers through pre-input readiness failure and one same-owner ack", async () => {
      const f = await fixture();
      try {
        const revision = f.current().taskStatusRevision ?? 0;
        const readiness = vi
          .spyOn(f.internals, "ensureReadyForQueuedSend")
          .mockRejectedValueOnce(new Error("ps-abort"));
        await f.finish();
        expect(readiness).not.toHaveBeenCalled();
        expect(f.current()).toMatchObject({
          taskStatusRevision: revision + 1,
          queuedMessages: { messages: [bundle] },
          finalQuestionAnswers: [{ message: bundle, requestId: f.requestId, revision }],
        });
        expect(f.current().taskStatus).toBeUndefined();
        expect(await f.service.get("api-1")).not.toHaveProperty("finalQuestionAnswers");
        expect((await f.service.list({ view: "dashboard" }))[0]).not.toHaveProperty(
          "finalQuestionAnswers",
        );
        await expect(f.finish()).rejects.toMatchObject({ code: "request_superseded" });
        await f.internals.tryDeliverQueuedMessage("api-1");
        expect(readiness).toHaveBeenCalledOnce();
        expect(f.current().queuedMessages?.messages).toEqual([bundle]);
        expect(sendMessageToTmuxMock).not.toHaveBeenCalled();
        readiness.mockRestore();

        await f.internals.tryDeliverQueuedMessage("api-1");
        expect(sendMessageToTmuxMock.mock.calls.map((call) => call[1])).toEqual([bundle]);
        expect(f.scan).toHaveBeenCalledWith(bundle);
        expect(f.current().queuedMessages?.messages ?? []).toEqual([]);
        expect(f.current().queuedMessageTyped).toBeUndefined();
        expect(f.current().finalQuestionAnswers).toBeUndefined();
        expect(f.current().taskStatus).toBeUndefined();
        const restarted = await createService();
        try {
          await (
            restarted as unknown as {
              recoverTypedQueuedMessage(id: string): Promise<void>;
            }
          ).recoverTypedQueuedMessage("api-1");
          expect(sendMessageToTmuxMock).toHaveBeenCalledOnce();
        } finally {
          restarted.dispose();
        }
      } finally {
        f.service.dispose();
      }
    });

    it("bound final input custody prevents replay after a partial native write and restart", async () => {
      const f = await fixture();
      try {
        await f.finish();
        const originalBinding = structuredClone(f.current().finalQuestionAnswers);
        await f.internals.runDashboardCacheTick();
        const dashboard = async () => (await f.service.list({ view: "dashboard" }))[0];
        expect(await dashboard()).toBeDefined();
        expect(await dashboard()).not.toHaveProperty("submitInputUnknown");
        const beforeSetup = structuredClone(f.current());
        sendMessageToTmuxMock.mockRejectedValueOnce(new Error("load-buffer setup failed"));
        await expect(f.internals.deliverQueuedMessage(f.current(), bundle)).rejects.toThrow(
          "load-buffer setup failed",
        );
        expect(sendMessageInputMock).not.toHaveBeenCalled();
        expect(f.current()).toEqual(beforeSetup);

        sendMessageInputMock.mockImplementationOnce(async () => {
          expect(f.current()).toMatchObject({
            submitInputReceipt: { message: bundle, at: f.current().submitUnconfirmedAt },
            finalQuestionAnswers: originalBinding,
          });
          expect(f.current().queuedMessages?.messages ?? []).not.toContain(bundle);
          expect(f.current().queuedMessageTyped).toBeUndefined();
          throw new Error("native input may have started");
        });
        await expect(f.internals.deliverQueuedMessage(f.current(), bundle)).rejects.toThrow(
          "native input may have started",
        );
        expect(sendMessageInputMock).toHaveBeenCalledExactlyOnceWith(bundle);
        expect(f.current().queuedMessageTyped).toBeUndefined();
        expect(f.current().finalQuestionAnswers).toEqual(originalBinding);
        const restarted = await createService();
        try {
          const recovery = restarted as unknown as {
            recoverTypedQueuedMessage(id: string): Promise<void>;
            tryDeliverQueuedMessage(id: string): Promise<boolean>;
          };
          await recovery.recoverTypedQueuedMessage("api-1");
          expect(await recovery.tryDeliverQueuedMessage("api-1")).toBe(false);
          await expect(restarted.flushQueuedMessage("api-1", bundle)).rejects.toThrow();
          await expect(restarted.submitPendingLaunch("api-1")).rejects.toThrow(
            "Delivery is unconfirmed",
          );
          for (const action of ["retry", "dismiss"] as const) {
            await expect(restarted.resolveSubmitFailure("api-1", action)).rejects.toThrow(
              "Delivery is unconfirmed",
            );
          }
          await restarted.send("api-1", { message: "unrelated" });
          await restarted.removeQueuedMessage("api-1", "unrelated");
          for (const view of [
            await restarted.get("api-1"),
            (await restarted.list({ view: "full" }))[0],
            await dashboard(),
          ]) {
            expect(view).toHaveProperty("submitInputUnknown", true);
            expect(view).not.toHaveProperty("submitInputReceipt");
          }
          expect(sendMessageInputMock).toHaveBeenCalledExactlyOnceWith(bundle);
          expect(sendSubmitKeyToTmuxMock).not.toHaveBeenCalled();
          expect(f.current().queuedMessages?.messages ?? []).toEqual([]);
          expect(f.current().submitInputReceipt).toMatchObject({ message: bundle });
          expect(f.current().finalQuestionAnswers).toEqual(originalBinding);
        } finally {
          restarted.dispose();
        }
      } finally {
        f.service.dispose();
      }
    });

    it("bound final input custody refuses provider preflight after interrupt with no receipt", async () => {
      const f = await fixture();
      try {
        await f.finish();
        const original = structuredClone(f.current());
        mockClaudeJsonlState("working", { lastMtimeMs: Date.now() });
        createAgentSubmitAckBindingMock.mockResolvedValueOnce({
          baseline: f.baseline,
          scan: f.scan,
          markWriteStart: vi.fn().mockRejectedValue(new Error("write preflight refused")),
        });
        await expect(f.service.flushQueuedMessage("api-1", bundle)).rejects.toThrow(
          "write preflight refused",
        );
        expect(sendInterruptKeysToTmuxMock).toHaveBeenCalledOnce();
        expect(sendMessageToTmuxMock).not.toHaveBeenCalled();
        expect(f.current().queuedMessages).toEqual(original.queuedMessages);
        expect(f.current().finalQuestionAnswers).toEqual(original.finalQuestionAnswers);
        expect(f.current().taskStatusRevision).toBe(original.taskStatusRevision);
        expect(f.current().submitInputReceipt).toBeUndefined();
        expect(f.current().submitUnconfirmedAt).toBeUndefined();
        mockClaudeJsonlState("waiting", { lastMtimeMs: Date.now() });
        await f.service.flushQueuedMessage("api-1", bundle);
        expect(sendMessageToTmuxMock).toHaveBeenCalledOnce();
        expect(f.current().finalQuestionAnswers).toBeUndefined();
      } finally {
        f.service.dispose();
      }
    });

    it.each([false, true])(
      "bound final input custody does not type after a reported receipt write error (committed=%s)",
      async (committed) => {
        const f = await fixture();
        try {
          await f.finish();
          const original = structuredClone(f.current());
          const write = writeSessionMock.getMockImplementation();
          writeSessionMock.mockImplementation((dataDir: string, record: SessionRecord) => {
            if (record.submitInputReceipt !== undefined) {
              if (committed) write?.(dataDir, record);
              throw new Error("receipt write failed");
            }
            return write?.(dataDir, record);
          });
          await expect(f.internals.deliverQueuedMessage(f.current(), bundle)).rejects.toThrow(
            "receipt write failed",
          );
          expect(sendMessageInputMock).not.toHaveBeenCalled();
          if (committed) {
            expect(f.current()).toMatchObject({
              submitInputReceipt: { message: bundle },
              submitUnconfirmedAt: expect.any(String),
              finalQuestionAnswers: original.finalQuestionAnswers,
            });
          } else {
            expect(f.current()).toEqual(original);
          }
        } finally {
          f.service.dispose();
        }
      },
    );

    it("bound final input custody rechecks manual Submit after its final pane probe", async () => {
      const f = await fixture();
      try {
        await f.finish();
        const hold = new Date().toISOString();
        f.store.set("api-1", { ...f.current(), submitUnconfirmedAt: hold });
        vi.spyOn(f.internals, "paneGenerationMatches").mockImplementationOnce(async () => {
          f.store.set("api-1", { ...f.current(), submitInputReceipt: null });
          return true;
        });
        await expect(f.service.submitPendingLaunch("api-1")).rejects.toThrow(
          "Delivery is unconfirmed",
        );
        expect(f.current().submitInputReceipt).toBeNull();
        expect(sendSubmitKeyToTmuxMock).not.toHaveBeenCalled();
      } finally {
        f.service.dispose();
      }
    });

    it("bound final input custody stops if the lifecycle changes at the durable fence", async () => {
      const f = await fixture();
      try {
        await f.finish();
        const write = writeSessionMock.getMockImplementation();
        writeSessionMock.mockImplementation((dataDir: string, record: SessionRecord) => {
          write?.(dataDir, record);
          if (record.submitInputReceipt) f.internals.lifecycle.begin("restore", ["api-1"]);
        });
        await expect(f.internals.deliverQueuedMessage(f.current(), bundle)).rejects.toThrow(
          "changed during message delivery",
        );
        expect(sendMessageInputMock).not.toHaveBeenCalled();
        expect(f.current()).toMatchObject({
          submitInputReceipt: { message: bundle },
          submitUnconfirmedAt: expect.any(String),
        });
        expect(f.current().queuedMessageTyped).toBeUndefined();
      } finally {
        f.service.dispose();
      }
    });

    it("bound final input custody transfers to the original typed and ACK path before append", async () => {
      const f = await fixture();
      try {
        await f.finish();
        await f.internals.runDashboardCacheTick();
        sendMessageInputMock.mockImplementationOnce(async () => {
          await f.internals.runDashboardCacheTick();
          expect((await f.service.list({ view: "dashboard" }))[0]).toHaveProperty(
            "submitInputUnknown",
            true,
          );
        });
        let scanStarted!: () => void;
        const scanning = new Promise<void>((resolve) => {
          scanStarted = resolve;
        });
        let confirm!: (result: { found: true }) => void;
        const ack = new Promise<{ found: true }>((resolve) => {
          confirm = resolve;
        });
        f.scan.mockImplementation(async () => {
          scanStarted();
          return ack;
        });
        const delivery = f.service.flushQueuedMessage("api-1", bundle);
        try {
          await Promise.race([scanning, delivery]);
          const placed = structuredClone(f.current());
          const typedAt = placed.queuedMessageTyped?.typedAt;
          expect(placed).toMatchObject({
            queuedMessageTyped: { message: bundle, ackBaseline: f.baseline },
            finalQuestionAnswers: [{ message: bundle, requestId: f.requestId }],
            submitInputReceipt: { message: bundle, at: typedAt },
            submitUnconfirmedAt: typedAt,
          });
          expect(placed.queuedMessages?.messages ?? []).toEqual([]);
          expect(await f.service.get("api-1")).not.toHaveProperty("submitInputUnknown");
          const dashboard = (await f.service.list({ view: "dashboard" }))[0];
          expect(dashboard).toBeDefined();
          expect(dashboard).not.toHaveProperty("submitInputUnknown");
          await f.service.send("api-1", { message: "queued behind placed input" });
          expect(f.current().queuedMessageTyped).toEqual(placed.queuedMessageTyped);
          expect(f.current().queuedMessages?.messages).toEqual(["queued behind placed input"]);
          expect(sendMessageToTmuxMock).toHaveBeenCalledOnce();
        } finally {
          confirm({ found: true });
          await delivery;
        }
        expect(f.scan).toHaveBeenCalledWith(bundle);
        expect(f.current().queuedMessages?.messages).toEqual(["queued behind placed input"]);
        expect(f.current().finalQuestionAnswers).toBeUndefined();
        expect(f.current().queuedMessageTyped).toBeUndefined();
        expect(f.current().submitUnconfirmedAt).toBeUndefined();
      } finally {
        f.service.dispose();
      }
    });

    it("bound final input custody ignores stale typed evidence across recovery writes", async () => {
      const f = await fixture();
      try {
        await f.finish();
        const at = "2026-03-18T10:03:00.000Z";
        const current = f.current();
        const binding = current.finalQuestionAnswers?.[0];
        if (!binding) throw new Error("missing final answer binding");
        const receipt = { message: binding.message, at };
        const unresolved: SessionRecord = {
          ...current,
          submitInputReceipt: receipt,
          submitUnconfirmedAt: at,
          queuedMessageTyped: {
            message: bundle,
            typedAt: "2026-03-18T10:02:00.000Z",
            ackBaseline: f.baseline,
          },
        };
        f.store.set("api-1", unresolved);
        await f.internals.settleSubmitHold(unresolved, "waiting", new Date());
        await f.internals.recoverTypedQueuedMessage("api-1");
        expect(resumeAgentSubmitAckBindingMock).not.toHaveBeenCalled();
        expect(f.current()).toEqual(unresolved);
        const successor = { ...unresolved, agentLaunchId: "launch-b" };
        f.internals.writeRecoverySession(successor);
        f.internals.writeRecoverySession(successor);
        expect(f.current()).toMatchObject({
          agentLaunchId: "launch-b",
          submitInputReceipt: receipt,
          submitUnconfirmedAt: at,
          finalQuestionAnswers: unresolved.finalQuestionAnswers,
          queuedMessages: { messages: [bundle] },
        });
        expect(f.current().queuedMessageTyped).toBeUndefined();
        await expect(f.service.flushQueuedMessage("api-1", bundle)).rejects.toThrow(
          "Delivery is unconfirmed",
        );
        expect(sendMessageToTmuxMock).not.toHaveBeenCalled();
      } finally {
        f.service.dispose();
      }
    });

    it("does not retire a newer partial request during bound flush", async () => {
      const f = await fixture();
      try {
        await f.finish();
        const newer = await f.service.writeTaskStatus("api-1", {
          ...twoQuestions,
          revision: f.current().taskStatusRevision ?? 0,
        });
        await f.service.answerRequest("api-1", {
          kind: "text",
          requestId: newer.request?.id ?? "",
          questionIndex: 0,
          text: "new answer",
        });
        await f.service.flushQueuedMessage("api-1", bundle);
        expect(sendMessageToTmuxMock.mock.calls.map((call) => call[1])).toEqual([bundle]);
        expect(f.current().finalQuestionAnswers).toBeUndefined();
        expect(f.current().taskStatus?.request).toMatchObject({
          id: newer.request?.id,
          answers: [{ kind: "text", text: "new answer" }],
        });
        expect(f.current().queuedMessages?.messages ?? []).toEqual([]);
      } finally {
        f.service.dispose();
      }
    });

    it("refuses direct delivery of a bound answer and flushes only its owned entry", async () => {
      const f = await fixture();
      try {
        await f.finish();
        f.store.set("api-1", {
          ...f.current(),
          queuedMessages: { messages: ["earlier", bundle, "later"], awaitingPrompt: true },
        });
        const before = structuredClone(f.current());
        await expect(
          f.service.send("api-1", { message: bundle, queue: false, interrupt: true }),
        ).rejects.toThrow("owned queue delivery");
        expect(sendInterruptKeysToTmuxMock).not.toHaveBeenCalled();
        expect(sendMessageToTmuxMock).not.toHaveBeenCalled();
        expect(f.current()).toEqual(before);
        await f.service.flushQueuedMessage("api-1", bundle);
        expect(sendMessageToTmuxMock.mock.calls.map((call) => call[1])).toEqual([bundle]);
        expect(f.current().queuedMessages?.messages).toEqual(["earlier", "later"]);
        expect(f.current().finalQuestionAnswers).toBeUndefined();
      } finally {
        f.service.dispose();
      }
    });

    it.each(["preflight rejected", "lifecycle advanced"] as const)(
      "leaves the bound queue intact when %s before native input",
      async (failure) => {
        const f = await fixture();
        try {
          await f.finish();
          const before = structuredClone(f.current());
          createAgentSubmitAckBindingMock.mockResolvedValueOnce({
            baseline: f.baseline,
            scan: f.scan,
            markWriteStart: async () => {
              expect(f.current()).toEqual(before);
              if (failure === "preflight rejected") throw new Error("preflight rejected");
              f.internals.lifecycle.begin("restore", ["api-1"]);
            },
          });
          await expect(f.internals.deliverQueuedMessage(f.current(), bundle)).rejects.toThrow();
          expect(sendInterruptKeysToTmuxMock).not.toHaveBeenCalled();
          expect(sendMessageToTmuxMock).not.toHaveBeenCalled();
          expect(f.current()).toEqual(before);
          if (failure === "preflight rejected") {
            await f.internals.deliverQueuedMessage(f.current(), bundle);
            expect(sendMessageToTmuxMock.mock.calls.map((call) => call[1])).toEqual([bundle]);
            expect(f.current().finalQuestionAnswers).toBeUndefined();
          }
        } finally {
          f.service.dispose();
        }
      },
    );

    it("preserves a bound answer when busy flush interrupts but the paste preflight fails", async () => {
      const f = await fixture();
      try {
        await f.finish();
        f.store.set("api-1", {
          ...f.current(),
          queuedMessages: { messages: ["earlier", bundle, "later"], awaitingPrompt: true },
        });
        const before = structuredClone(f.current());
        mockClaudeJsonlState("working");
        createAgentSubmitAckBindingMock.mockResolvedValueOnce({
          baseline: f.baseline,
          scan: f.scan,
          markWriteStart: async () => {
            expect(sendInterruptKeysToTmuxMock).toHaveBeenCalledOnce();
            expect(f.current()).toEqual(before);
            throw new Error("paste preflight failed");
          },
        });
        await expect(f.service.flushQueuedMessage("api-1", bundle)).rejects.toThrow(
          "paste preflight failed",
        );
        expect(sendMessageToTmuxMock).not.toHaveBeenCalled();
        expect(f.current()).toEqual(before);

        mockClaudeJsonlState("waiting");
        await f.service.flushQueuedMessage("api-1", bundle);
        expect(sendInterruptKeysToTmuxMock).toHaveBeenCalledOnce();
        expect(sendMessageToTmuxMock.mock.calls.map((call) => call[1])).toEqual([bundle]);
        expect(f.current().queuedMessages?.messages).toEqual(["earlier", "later"]);
        expect(f.current().finalQuestionAnswers).toBeUndefined();
      } finally {
        f.service.dispose();
      }
    });

    it("retains a weak completion until an exact acknowledgement clears the final hold", async () => {
      const f = await fixture();
      try {
        await f.finish();
        vi.spyOn(f.internals, "completeAgentMessage").mockResolvedValueOnce("submitted");
        await f.internals.deliverQueuedMessage(f.current(), bundle);
        expect(f.current()).toMatchObject({
          queuedMessageTyped: { message: bundle },
          submitUnconfirmedAt: expect.any(String),
          finalQuestionAnswers: [{ message: bundle }],
        });
        expect(f.current().submitFailedMessage).toBeUndefined();
        expect(f.current().queuedMessages?.messages ?? []).toEqual([]);
        resumeAgentSubmitAckBindingMock.mockResolvedValue({ scan: f.scan });
        await f.internals.settleSubmitHold(f.current(), "waiting", new Date());
        expect(f.scan).toHaveBeenCalledWith(bundle);
        expect(sendMessageToTmuxMock).toHaveBeenCalledOnce();
        expect(f.current().submitUnconfirmedAt).toBeUndefined();
        expect(f.current().queuedMessageTyped).toBeUndefined();
        expect(f.current().finalQuestionAnswers).toBeUndefined();
      } finally {
        f.service.dispose();
      }
    });

    it.each([false, true])(
      "does not replay partial native input before the pane-written callback (prior notice: %s)",
      async (priorNotice) => {
        const f = await fixture();
        try {
          await f.finish();
          const earlierFailure = { message: "earlier failure", at: new Date(0).toISOString() };
          if (priorNotice) {
            f.store.set("api-1", { ...f.current(), submitFailedMessage: earlierFailure });
          }
          sendMessageInputMock.mockRejectedValueOnce(new Error("partial native send"));
          await expect(f.internals.deliverQueuedMessage(f.current(), bundle)).rejects.toThrow(
            "partial native send",
          );
          expect(f.current()).toMatchObject({
            submitUnconfirmedAt: expect.any(String),
            finalQuestionAnswers: [{ message: bundle }],
          });
          expect(f.current().queuedMessageTyped).toBeUndefined();
          expect(f.current().queuedMessages?.messages ?? []).toEqual(priorNotice ? [bundle] : []);
          if (priorNotice) expect(f.current().submitFailedMessage).toEqual(earlierFailure);
          await f.internals.settleSubmitHold(f.current(), "waiting", new Date());
          const restarted = await createService();
          try {
            await (
              restarted as unknown as { recoverTypedQueuedMessage(id: string): Promise<void> }
            ).recoverTypedQueuedMessage("api-1");
            expect(sendMessageToTmuxMock).toHaveBeenCalledOnce();
            expect(f.current().finalQuestionAnswers).toHaveLength(1);
            expect(f.current().submitUnconfirmedAt).toBeDefined();
            if (priorNotice) expect(f.current().submitFailedMessage).toEqual(earlierFailure);
          } finally {
            restarted.dispose();
          }
        } finally {
          f.service.dispose();
        }
      },
    );

    it("preserves preceding queue order and rejects a colliding bundle before retirement", async () => {
      const f = await fixture();
      try {
        f.store.set("api-1", {
          ...f.current(),
          queuedMessages: { messages: ["earlier", bundle], awaitingPrompt: true },
        });
        const before = structuredClone(f.current());
        await expect(f.finish()).rejects.toMatchObject({ statusCode: 400, code: "invalid_answer" });
        expect(f.current()).toEqual(before);
        f.store.set("api-1", {
          ...before,
          queuedMessages: { messages: ["earlier"], awaitingPrompt: true },
        });
        await f.finish();
        expect(f.current().queuedMessages?.messages).toEqual(["earlier", bundle]);
        expect(f.current().finalQuestionAnswers).toHaveLength(1);
        const collision = await f.service.writeTaskStatus("api-1", {
          ...twoQuestions,
          revision: f.current().taskStatusRevision ?? 0,
        });
        await f.service.answerRequest("api-1", {
          kind: "option",
          requestId: collision.request?.id ?? "",
          questionIndex: 0,
          value: "wait",
        });
        const beforeCollision = structuredClone(f.current());
        await expect(
          f.service.answerRequest("api-1", {
            kind: "options",
            requestId: collision.request?.id ?? "",
            questionIndex: 1,
            values: ["cli", "web"],
          }),
        ).rejects.toMatchObject({ code: "invalid_answer" });
        expect(f.current()).toEqual(beforeCollision);
        const next = await f.service.writeTaskStatus("api-1", {
          ...declaration,
          revision: f.current().taskStatusRevision ?? 0,
        });
        await f.service.answerRequest("api-1", {
          kind: "option",
          requestId: next.request?.id ?? "",
          questionIndex: 0,
          value: "deploy",
        });
        const nextBundle = "Answers to your questions:\n1. Deploy now?\ndeploy";
        expect(f.current().finalQuestionAnswers).toHaveLength(2);
        await f.service.removeQueuedMessage("api-1", bundle);
        expect(f.current().queuedMessages?.messages).toEqual(["earlier", nextBundle]);
        expect(f.current().finalQuestionAnswers?.map((entry) => entry.requestId)).toEqual([
          next.request?.id,
        ]);
      } finally {
        f.service.dispose();
      }
    });

    const recoveryMarkerStates = ["absent", "stale-a", "valid-b", "consumed"] as const;
    it.each(recoveryMarkerStates)("two recovery writes: %s", async (markerState) => {
      const f = await fixture();
      try {
        vi.spyOn(f.internals, "ensureDeliveryRunner").mockImplementation(() => {});
        await f.finish();
        const accepted = structuredClone(f.current().finalQuestionAnswers);
        const newer = await f.service.writeTaskStatus("api-1", {
          ...twoQuestions,
          revision: f.current().taskStatusRevision ?? 0,
        });
        await f.service.answerRequest("api-1", {
          kind: "text",
          requestId: newer.request?.id ?? "",
          questionIndex: 0,
          text: "new partial",
        });
        await f.service.send("api-1", { message: "unrelated" }, { human: true });
        expect(f.current().finalQuestionAnswers).toEqual(accepted);
        expect(f.current().queuedMessages?.messages).toEqual([
          bundle,
          "Answers to your questions:\n1. Deploy now?\nOther: new partial\n2. Which targets?\n(unanswered)\n\nunrelated",
        ]);
        const typed = {
          message: bundle,
          typedAt: new Date().toISOString(),
          ackBaseline: f.baseline,
        };
        f.store.set("api-1", {
          ...f.current(),
          queuedMessageTyped: typed,
          submitUnconfirmedAt: typed.typedAt,
          queuedMessages: {
            messages:
              f.current().queuedMessages?.messages.filter((message) => message !== bundle) ?? [],
            awaitingPrompt: true,
          },
        });
        const original = structuredClone(f.current());
        const ownerB = {
          agentLaunchId: "launch-b",
          agentSessionId: "native-b",
          launchCommand: "fixture-b-command",
        };
        // First write carries the full A snapshot, including the copied A marker.
        f.internals.writeRecoverySession({ ...original, ...ownerB });
        expect(f.current().agentLaunchId).toBe("launch-b");
        expect(f.current().queuedMessageTyped).toBeUndefined();
        expect(f.current().submitUnconfirmedAt).toBeUndefined();
        expect(f.current().queuedMessages?.messages[0]).toBe(bundle);
        expect(f.current().finalQuestionAnswers).toEqual(accepted);

        await f.service.writeTaskStatus("api-1", {
          ...twoQuestions,
          agentLaunchId: ownerB.agentLaunchId,
          revision: f.current().taskStatusRevision ?? 0,
        });
        const typedB = {
          message: "B-owned input",
          // Equal timestamps do not transfer A's binding or invalidate B's write.
          typedAt: typed.typedAt,
          ackBaseline: { ...f.baseline, file: join(TEST_DATA_DIR, "native-b.jsonl"), size: 17 },
        };
        if (markerState === "valid-b" || markerState === "stale-a") {
          f.store.set("api-1", {
            ...f.current(),
            queuedMessageTyped: markerState === "valid-b" ? typedB : typed,
            submitUnconfirmedAt: typed.typedAt,
          });
        }
        if (markerState === "consumed") await f.service.removeQueuedMessage("api-1", bundle);
        f.store.set("api-1", {
          ...f.current(),
          queuedMessages: {
            messages: f.current().queuedMessages?.messages ?? [],
            awaitingPrompt: markerState === "valid-b" || markerState === "stale-a",
          },
        });
        const authoritative = structuredClone(f.current());
        // Second write is older A data stamped with the SAME B identity as stored.
        f.internals.writeRecoverySession({ ...original, ...ownerB });
        expect(f.current().queuedMessages).toEqual(authoritative.queuedMessages);
        expect(f.current().finalQuestionAnswers).toEqual(authoritative.finalQuestionAnswers);
        expect(f.current().taskStatus).toEqual(authoritative.taskStatus);
        expect(f.current().taskStatusRevision).toBe(authoritative.taskStatusRevision);
        if (markerState === "valid-b") {
          expect(f.current().queuedMessageTyped).toEqual(typedB);
          expect(f.current().submitUnconfirmedAt).toBe(typedB.typedAt);
          expect(f.current().queuedMessages?.messages).not.toContain(typedB.message);
        } else {
          expect(f.current().queuedMessageTyped).toBeUndefined();
          expect(f.current().submitUnconfirmedAt).toBeUndefined();
        }
        expect(
          f.current().queuedMessages?.messages.filter((message) => message === bundle),
        ).toHaveLength(markerState === "consumed" ? 0 : 1);
        const afterRecovery = structuredClone(f.current());
        await f.internals.recoverTypedQueuedMessage("api-1");
        expect(f.current()).toEqual(afterRecovery);
        expect(sendMessageToTmuxMock).not.toHaveBeenCalled();
      } finally {
        f.service.dispose();
      }
    });

    it("preserves final ownership on explicit Retry and prunes it on Dismiss", async () => {
      const f = await fixture();
      try {
        await f.finish();
        const accepted = structuredClone(f.current().finalQuestionAnswers);
        const failed = { message: bundle, at: new Date().toISOString() };
        f.store.set("api-1", {
          ...f.current(),
          queuedMessages: { messages: [], awaitingPrompt: true },
          submitFailedMessage: failed,
        });
        await f.service.resolveSubmitFailure("api-1", "retry");
        expect(f.current().queuedMessages?.messages).toEqual([bundle]);
        expect(f.current().finalQuestionAnswers).toEqual(accepted);
        expect(f.current().submitFailedMessage).toBeUndefined();
        f.store.set("api-1", {
          ...f.current(),
          agentLaunchId: "launch-b",
          submitFailedMessage: failed,
          queuedMessages: { messages: [], awaitingPrompt: true },
        });
        const before = structuredClone(f.current());
        await expect(f.service.resolveSubmitFailure("api-1", "retry")).rejects.toThrow("owner");
        expect(f.current()).toEqual(before);
        await f.service.resolveSubmitFailure("api-1", "dismiss");
        expect(f.current().submitFailedMessage).toBeUndefined();
        expect(f.current().finalQuestionAnswers).toBeUndefined();
        expect(sendMessageToTmuxMock).not.toHaveBeenCalled();
      } finally {
        f.service.dispose();
      }
    });

    it.each(["retry", "dismiss", "first wake failure"] as const)(
      "releases an expired wake without losing an ordinary failure (%s)",
      async (action) => {
        const f = await fixture();
        try {
          await f.finish();
          const itemId = await holdReleaseWork(f.service);
          await f.service.mutateTodo("api-1", { action: "resume", itemId }, operator);
          const record = f.current();
          const wake = record.queuedMessages?.todoResumeWakes?.[0];
          if (!wake) throw new Error("Missing fixture wake");
          const { SUBMIT_HOLD_CEILING_MS } = await loadSessionServiceModule();
          const typedAt = new Date(Date.now() - SUBMIT_HOLD_CEILING_MS).toISOString();
          const ordinary = { message: bundle, at: typedAt };
          const queue = { messages: ["Follower"], awaitingPrompt: true };
          f.store.set("api-1", {
            ...record,
            queuedMessages: queue,
            queuedMessageTyped: { message: wake.message, typedAt, todoResumeWake: wake.origin },
            submitUnconfirmedAt: typedAt,
            ...(action === "first wake failure" ? {} : { submitFailedMessage: ordinary }),
          });

          await f.internals.settleSubmitHold(f.current(), "waiting", null);

          const expired = f.current();
          expect(expired.submitUnconfirmedAt).toBeUndefined();
          expect(expired.queuedMessageTyped).toBeUndefined();
          expect(expired.queuedMessages).toEqual(queue);
          expect(expired.finalQuestionAnswers).toEqual(record.finalQuestionAnswers);
          if (action === "first wake failure") {
            expect(expired.submitFailedMessage).toMatchObject({
              message: wake.message,
              todoResumeWake: wake.origin,
            });
          } else {
            expect(expired.submitFailedMessage).toEqual(ordinary);
            expect((await f.service.get("api-1")).submitFailedMessage).toEqual(ordinary);
            await f.service.resolveSubmitFailure("api-1", action);
            expect(f.current().submitFailedMessage).toBeUndefined();
            expect(f.current().queuedMessages?.messages).toEqual(
              action === "retry" ? [bundle, "Follower"] : ["Follower"],
            );
            expect(f.current().finalQuestionAnswers).toEqual(
              action === "retry" ? record.finalQuestionAnswers : undefined,
            );
          }
          expect(sendMessageToTmuxMock).not.toHaveBeenCalled();
        } finally {
          f.service.dispose();
        }
      },
    );

    it("rejects a replaced request without accepting the old final answer", async () => {
      const f = await fixture();
      try {
        await f.service.writeTaskStatus("api-1", {
          ...declaration,
          revision: f.current().taskStatusRevision ?? 0,
        });
        const before = structuredClone(f.current());
        await expect(f.finish()).rejects.toMatchObject({ code: "request_superseded" });
        expect(f.current()).toEqual(before);
        expect(sendMessageToTmuxMock).not.toHaveBeenCalled();
      } finally {
        f.service.dispose();
      }
    });

    it.each(["launch", "workspace", "lifecycle", "pane"] as const)(
      "holds final answers when %s changes before paste",
      async (change) => {
        const f = await fixture();
        try {
          await f.finish();
          vi.spyOn(f.internals, "paneGenerationMatches").mockImplementationOnce(async () => {
            if (change === "launch")
              f.store.set("api-1", { ...f.current(), agentLaunchId: "launch-b" });
            if (change === "workspace")
              f.store.set("api-1", { ...f.current(), workspaceId: "other" });
            if (change === "lifecycle") f.internals.lifecycle.begin("restore", ["api-1"]);
            return change !== "pane";
          });
          await expect(f.internals.deliverQueuedMessage(f.current(), bundle)).rejects.toThrow();
          expect(sendMessageToTmuxMock).not.toHaveBeenCalled();
          expect(f.current().queuedMessages?.messages).toEqual([bundle]);
          expect(f.current().finalQuestionAnswers).toHaveLength(1);
        } finally {
          f.service.dispose();
        }
      },
    );

    it("refuses replacement-owner recovery and malformed ownership without relaunch", async () => {
      const f = await fixture();
      try {
        await f.finish();
        const relaunch = vi.spyOn(f.internals, "relaunchSessionInPlace");
        isProcessRunningInTmuxMock.mockResolvedValue(false);
        await f.internals.tryDeliverQueuedMessage("api-1");
        expect(relaunch).not.toHaveBeenCalled();
        expect(f.current().queuedMessages?.messages).toEqual([bundle]);
        isProcessRunningInTmuxMock.mockResolvedValue(true);
        f.store.set("api-1", { ...f.current(), agentLaunchId: "launch-b" });
        await f.internals.tryDeliverQueuedMessage("api-1");
        expect(relaunch).not.toHaveBeenCalled();
        f.store.set("api-1", { ...f.current(), finalQuestionAnswers: null });
        await f.internals.tryDeliverQueuedMessage("api-1");
        await expect(f.service.flushQueuedMessage("api-1", bundle)).rejects.toThrow("metadata");
        expect(relaunch).not.toHaveBeenCalled();
        expect(sendMessageToTmuxMock).not.toHaveBeenCalled();
      } finally {
        f.service.dispose();
      }
    });

    it("holds post-write UNKNOWN across restart and ignores a stale-owner acknowledgement", async () => {
      const f = await fixture();
      try {
        await f.finish();
        vi.spyOn(f.internals, "completeAgentMessage").mockRejectedValueOnce(
          new Error("ack unreadable"),
        );
        await expect(f.internals.deliverQueuedMessage(f.current(), bundle)).rejects.toThrow(
          "ack unreadable",
        );
        expect(f.current()).toMatchObject({
          queuedMessageTyped: { message: bundle },
          submitUnconfirmedAt: expect.any(String),
          finalQuestionAnswers: [{ message: bundle }],
        });
        expect(f.current().queuedMessages?.messages ?? []).toEqual([]);
        const { submitUnconfirmedAt: _hold, ...restartRecord } = f.current();
        f.store.set("api-1", restartRecord);
        resumeAgentSubmitAckBindingMock.mockResolvedValue({
          scan: vi.fn().mockResolvedValue({ found: false }),
        });
        await f.internals.recoverTypedQueuedMessage("api-1");
        expect(f.current().submitUnconfirmedAt).toBeDefined();
        expect(f.current().queuedMessages?.messages ?? []).toEqual([]);
        expect(sendMessageToTmuxMock).toHaveBeenCalledOnce();

        const { submitUnconfirmedAt: _retryHold, ...ackRecord } = f.current();
        f.store.set("api-1", ackRecord);
        resumeAgentSubmitAckBindingMock.mockResolvedValue({
          scan: vi.fn().mockImplementation(async () => {
            f.store.set("api-1", { ...f.current(), agentLaunchId: "launch-b" });
            return { found: true };
          }),
        });
        await f.internals.recoverTypedQueuedMessage("api-1");
        expect(f.current().queuedMessageTyped?.message).toBe(bundle);
        expect(f.current().finalQuestionAnswers).toHaveLength(1);
      } finally {
        f.service.dispose();
      }
    });
  });

  describe("partial answers retired by another delivery", () => {
    let store: Map<string, SessionRecord>;
    async function answeredFirst() {
      store = createSessionStore(runningSession({ agentLaunchId: "launch-a" }));
      const service = await createService();
      const { request } = await service.writeTaskStatus("api-1", twoQuestions);
      await service.answerRequest("api-1", {
        kind: "option",
        requestId: request?.id ?? "",
        questionIndex: 0,
        value: "deploy",
      });
      return service;
    }

    it("S12/S12c: a direct send carries the answers block ahead of its text", async () => {
      const service = await answeredFirst();
      try {
        await service.send(
          "api-1",
          { message: "CI failed on main", queue: false },
          { human: true },
        );
        expect(sendMessageToTmuxMock.mock.calls.map((call) => call[1])).toEqual([
          [
            "Answers to your questions:",
            "1. Deploy now?",
            "deploy",
            "2. Which targets?",
            "(unanswered)",
            "",
            "CI failed on main",
          ].join("\n"),
        ]);
        expect((await service.get("api-1")).request).toBeUndefined();
      } finally {
        service.dispose();
      }
    });

    it("S12b: without answers the delivered text is unchanged", async () => {
      createSessionStore(runningSession({ agentLaunchId: "launch-a" }));
      const service = await createService();
      try {
        await service.writeTaskStatus("api-1", twoQuestions);
        await service.send("api-1", { message: "CI failed on main", queue: false });
        expect(sendMessageToTmuxMock.mock.calls.map((call) => call[1])).toEqual([
          "CI failed on main",
        ]);
      } finally {
        service.dispose();
      }
    });

    const answeredBefore = [
      "Answers to your questions:",
      "1. Deploy now?",
      "deploy",
      "2. Which targets?",
      "(unanswered)",
      "",
    ].join("\n");

    it.each(["flush", "drain"] as const)(
      "a %sed queued message keeps the question and its answers",
      async (intent) => {
        store = createSessionStore(
          runningSession({
            agentLaunchId: "launch-a",
            queuedMessages: { messages: ["deliver me", "held"], awaitingPrompt: true },
          }),
        );
        const service = await createService();
        try {
          const { request } = await service.writeTaskStatus("api-1", twoQuestions);
          await service.answerRequest("api-1", {
            kind: "option",
            requestId: request?.id ?? "",
            questionIndex: 0,
            value: "deploy",
          });
          const declaredRevision = store.get("api-1")?.taskStatusRevision;
          if (intent === "flush") await service.flushQueuedMessage("api-1", "deliver me");
          else {
            const session = store.get("api-1");
            if (!session) throw new Error("missing session");
            await (
              service as unknown as {
                deliverQueuedMessage(session: SessionRecord, message: string): Promise<unknown>;
              }
            ).deliverQueuedMessage(session, "deliver me");
          }
          expect(sendMessageToTmuxMock.mock.calls.map((call) => call[1])).toEqual(["deliver me"]);
          expect(store.get("api-1")?.queuedMessages?.messages).toEqual(["held"]);
          expect(store.get("api-1")?.taskStatus?.request?.id).toBe(request?.id);
          expect(store.get("api-1")?.taskStatusRevision).toBe(declaredRevision);
          expect(store.get("api-1")?.queuedMessageTyped).toBeUndefined();
          // A restart finds no typed marker to recover and leaves the next entry queued.
          const restarted = await createService();
          try {
            await (
              restarted as unknown as {
                recoverTypedQueuedMessage(sessionId: string): Promise<void>;
              }
            ).recoverTypedQueuedMessage("api-1");
            expect(sendMessageToTmuxMock.mock.calls.map((call) => call[1])).toEqual(["deliver me"]);
            expect(store.get("api-1")?.queuedMessages?.messages).toEqual(["held"]);
          } finally {
            restarted.dispose();
          }
        } finally {
          service.dispose();
        }
      },
    );

    it("holds a drained submit under the text it typed when the tmux probe fails", async () => {
      store = createSessionStore(
        runningSession({
          agentLaunchId: "launch-a",
          queuedMessages: { messages: ["deliver me", "held"], awaitingPrompt: true },
        }),
      );
      const service = await createService();
      try {
        const { request } = await service.writeTaskStatus("api-1", twoQuestions);
        await service.answerRequest("api-1", {
          kind: "option",
          requestId: request?.id ?? "",
          questionIndex: 0,
          value: "deploy",
        });
        const { TmuxProbeUnknownError } = await import("../../src/runtime-tmux.js");
        const internals = service as unknown as {
          completeAgentMessage(...args: unknown[]): Promise<unknown>;
          deliverQueuedMessage(session: SessionRecord, message: string): Promise<unknown>;
        };
        vi.spyOn(internals, "completeAgentMessage").mockRejectedValueOnce(
          new TmuxProbeUnknownError("probe unknown"),
        );
        const session = store.get("api-1");
        if (!session) throw new Error("missing session");
        await expect(internals.deliverQueuedMessage(session, "deliver me")).rejects.toBeInstanceOf(
          TmuxProbeUnknownError,
        );
        expect(store.get("api-1")).toMatchObject({
          submitUnconfirmedAt: expect.any(String),
          queuedMessageTyped: { message: "deliver me" },
          queuedMessages: { messages: ["held"] },
        });
      } finally {
        service.dispose();
      }
    });

    it("holds an unconfirmed drained submit under the text it typed", async () => {
      store = createSessionStore(
        runningSession({
          agentLaunchId: "launch-a",
          queuedMessages: { messages: ["deliver me", "held"], awaitingPrompt: true },
        }),
      );
      const service = await createService();
      try {
        const { request } = await service.writeTaskStatus("api-1", twoQuestions);
        await service.answerRequest("api-1", {
          kind: "option",
          requestId: request?.id ?? "",
          questionIndex: 0,
          value: "deploy",
        });
        const { SubmitAckTimeoutError } = await import("../../src/session-service.js");
        const internals = service as unknown as {
          completeAgentMessage(...args: unknown[]): Promise<unknown>;
          deliverQueuedMessage(session: SessionRecord, message: string): Promise<unknown>;
        };
        vi.spyOn(internals, "completeAgentMessage").mockRejectedValueOnce(
          new SubmitAckTimeoutError({
            sessionId: "api-1",
            agent: "claude",
            elapsedMs: 10_000,
            lastScannedFile: "/x.jsonl",
            processAlive: true,
            probeUnresponsive: false,
          }),
        );
        const session = store.get("api-1");
        if (!session) throw new Error("missing session");
        await internals.deliverQueuedMessage(session, "deliver me");
        expect(store.get("api-1")).toMatchObject({
          submitUnconfirmedAt: expect.any(String),
          queuedMessageTyped: { message: "deliver me" },
          queuedMessages: { messages: ["held"] },
        });
      } finally {
        service.dispose();
      }
    });

    it("ignores a resend of a message queued behind retired answers", async () => {
      const service = await answeredFirst();
      try {
        mockClaudeJsonlState("working");
        await service.send("api-1", { message: "CI failed on main", queue: true }, { human: true });
        await service.send("api-1", { message: "CI failed on main", queue: true }, { human: true });
        expect(store.get("api-1")?.queuedMessages?.messages).toEqual([
          `${answeredBefore}\nCI failed on main`,
        ]);
      } finally {
        service.dispose();
      }
    });

    it("a queued message carries the answers it retires", async () => {
      const service = await answeredFirst();
      try {
        mockClaudeJsonlState("working");
        await service.send("api-1", { message: "CI failed on main", queue: true }, { human: true });
        expect(store.get("api-1")?.queuedMessages?.messages).toEqual([
          expect.stringMatching(
            /^Answers to your questions:\n[\s\S]*\(unanswered\)\n\nCI failed on main$/,
          ),
        ]);
        expect(store.get("api-1")?.taskStatus).toBeUndefined();
      } finally {
        service.dispose();
      }
    });
  });

  describe("pending question survives automated input", () => {
    type Service = Awaited<ReturnType<typeof createService>>;
    type Internals = {
      queueDeliveryInFlight: Set<string>;
      dispatchScheduledWakeNow(session: SessionRecord): Promise<void>;
      deliverQueuedMessage(session: SessionRecord, message: string): Promise<unknown>;
    };

    async function asking(overrides: Partial<SessionRecord> = {}) {
      const store = createSessionStore(runningSession({ agentLaunchId: "launch-a", ...overrides }));
      const service = await createService();
      const { request, revision } = await service.writeTaskStatus("api-1", declaration);
      const current = () => store.get("api-1") as SessionRecord;
      return { store, service, current, requestId: request?.id, revision };
    }

    async function expectKept(
      f: { service: Service; requestId: string | undefined; revision: number },
      current: () => SessionRecord,
    ) {
      expect(current().taskStatus?.request?.id).toBe(f.requestId);
      expect(current().taskStatusRevision ?? 0).toBe(f.revision);
    }

    it("automated direct send delivers the text and keeps the question", async () => {
      const f = await asking();
      try {
        await f.service.send("api-1", { message: "review lane notice", queue: false });
        expect(sendMessageToTmuxMock.mock.calls.map((call) => call[1])).toEqual([
          "review lane notice",
        ]);
        await expectKept(f, f.current);
        expect((await f.service.get("api-1")).request).toMatchObject({ id: f.requestId });
      } finally {
        f.service.dispose();
      }
    });

    it("automated queued send keeps the question through enqueue and drain", async () => {
      const f = await asking();
      try {
        mockClaudeJsonlState("working");
        await f.service.send("api-1", { message: "review lane notice", queue: true });
        expect(f.current().queuedMessages?.messages).toEqual(["review lane notice"]);
        await expectKept(f, f.current);
        mockClaudeJsonlState("waiting");
        await (f.service as unknown as Internals).deliverQueuedMessage(
          f.current(),
          "review lane notice",
        );
        expect(sendMessageToTmuxMock.mock.calls.map((call) => call[1])).toEqual([
          "review lane notice",
        ]);
        await expectKept(f, f.current);
      } finally {
        f.service.dispose();
      }
    });

    it("trigger deliver without human keeps the question; with human retires it", async () => {
      const f = await asking();
      try {
        await f.service.deliver("api-1", "ci alert", { sensitive: true });
        expect(sendSensitiveMessageToTmuxMock.mock.calls.map((call) => call[1])).toEqual([
          "ci alert",
        ]);
        await expectKept(f, f.current);
        await f.service.deliver("api-1", "from telegram", { sensitive: true, human: true });
        expect(f.current().taskStatus).toBeUndefined();
        expect(f.current().taskStatusRevision).toBe(f.revision + 1);
      } finally {
        f.service.dispose();
      }
    });

    it.each([
      ["queue:false", { queue: false }],
      ["queue:true", { queue: true }],
    ] as const)("an agent-caller sendFromRequest (%s) keeps the question", async (_name, extra) => {
      const f = await asking();
      try {
        await f.service.sendFromRequest("api-1", { message: "from agent", ...extra });
        await expectKept(f, f.current);
        await f.service.sendFromRequest(
          "api-1",
          { message: "from human", ...extra },
          { human: true },
        );
        expect(f.current().taskStatus).toBeUndefined();
        expect(f.current().taskStatusRevision).toBe(f.revision + 1);
      } finally {
        f.service.dispose();
      }
    });

    it("human send retires the question and carries partial answers", async () => {
      createSessionStore(runningSession({ agentLaunchId: "launch-a" }));
      const service = await createService();
      try {
        const { request, revision } = await service.writeTaskStatus("api-1", twoQuestions);
        await service.answerRequest("api-1", {
          kind: "option",
          requestId: request?.id ?? "",
          questionIndex: 0,
          value: "deploy",
        });
        await service.send("api-1", { message: "stop", queue: false }, { human: true });
        expect(sendMessageToTmuxMock.mock.calls[0]?.[1]).toMatch(
          /^Answers to your questions:\n[\s\S]*\n\nstop$/,
        );
        expect((await service.readTaskStatus("api-1")).revision).toBe(revision + 1);
        expect((await service.get("api-1")).request).toBeUndefined();
      } finally {
        service.dispose();
      }
    });

    it("a human resend of already-queued text is deduplicated and keeps the question", async () => {
      createSessionStore(runningSession({ agentLaunchId: "launch-a" }));
      const service = await createService();
      try {
        const { request, revision } = await service.writeTaskStatus("api-1", twoQuestions);
        await service.answerRequest("api-1", {
          kind: "option",
          requestId: request?.id ?? "",
          questionIndex: 0,
          value: "deploy",
        });
        mockClaudeJsonlState("working");
        await service.send("api-1", { message: "A", queue: true });
        await service.send("api-1", { message: "B", queue: true });
        await service.send("api-1", { message: "B", queue: true }, { human: true });
        const record = readSessionMock(TEST_DATA_DIR, "api-1");
        expect(record?.queuedMessages?.messages).toEqual(["A", "B"]);
        expect(record?.taskStatus?.request?.answers).toHaveLength(1);
        expect(record?.taskStatusRevision ?? 0).toBe(revision);
        mockClaudeJsonlState("waiting", { lastMtimeMs: Date.now() - 10_000 });
        expect((await service.get("api-1")).request).toMatchObject({ id: request?.id });
      } finally {
        service.dispose();
      }
    });

    it("a human duplicate of a cold prompt keeps its binding and the partial answers", async () => {
      const store = createSessionStore(
        runningSession({
          agentLaunchId: "launch-a",
          agentSessionId: "native-1",
          queuedMessages: {
            messages: ["cold text"],
            awaitingPrompt: false,
            coldInput: { agentSessionId: "native-1", messages: ["cold text"] },
          },
        }),
      );
      const service = await createService();
      try {
        const { request, revision } = await service.writeTaskStatus("api-1", twoQuestions);
        await service.answerRequest("api-1", {
          kind: "option",
          requestId: request?.id ?? "",
          questionIndex: 0,
          value: "deploy",
        });
        await service.send("api-1", { message: "cold text", queue: true }, { human: true });
        const record = store.get("api-1");
        expect(record?.queuedMessages?.messages).toEqual(["cold text"]);
        expect(record?.queuedMessages?.coldInput?.messages).toEqual(["cold text"]);
        expect(record?.taskStatus?.request?.answers).toHaveLength(1);
        expect(record?.taskStatusRevision ?? 0).toBe(revision);
      } finally {
        service.dispose();
      }
    });

    it("question survives a daemon restart between automated delivery and turn end", async () => {
      const f = await asking();
      mockClaudeJsonlState("working");
      await f.service.send("api-1", { message: "review lane notice", queue: true });
      f.service.dispose();
      const restarted = await createService();
      try {
        mockClaudeJsonlState("waiting");
        await (restarted as unknown as Internals).deliverQueuedMessage(
          f.current(),
          "review lane notice",
        );
        mockClaudeJsonlState("waiting", { lastMtimeMs: Date.now() - 10_000 });
        const view = await restarted.get("api-1");
        expect(view.state).toBe("needs_input");
        expect(view.request).toMatchObject({ id: f.requestId });
        expect(f.current().taskStatusRevision ?? 0).toBe(f.revision);
      } finally {
        restarted.dispose();
      }
    });

    it("busy no-key agent queues an automated send ahead and keeps the question", async () => {
      const f = await asking();
      try {
        agentInterruptKeysMock.mockReturnValue([]);
        mockClaudeJsonlState("working");
        const view = await f.service.send("api-1", { message: "notice", queue: false });
        expect(view.queuedAheadReason).toBe("no_interrupt");
        expect(f.current().queuedMessages?.messages).toEqual(["notice"]);
        await expectKept(f, f.current);
        const human = await f.service.send(
          "api-1",
          { message: "person", queue: false },
          { human: true },
        );
        expect(human.queuedAheadReason).toBe("no_interrupt");
        expect(f.current().taskStatus).toBeUndefined();
        expect(f.current().taskStatusRevision).toBe(f.revision + 1);
      } finally {
        f.service.dispose();
      }
    });

    it("send behind an in-flight queued write keeps the question", async () => {
      const f = await asking();
      try {
        (f.service as unknown as Internals).queueDeliveryInFlight.add("api-1");
        await f.service.send("api-1", { message: "notice", queue: true });
        expect(f.current().queuedMessages?.messages).toEqual(["notice"]);
        await expectKept(f, f.current);
        await f.service.send("api-1", { message: "person", queue: true }, { human: true });
        expect(f.current().taskStatus).toBeUndefined();
        expect(f.current().taskStatusRevision).toBe(f.revision + 1);
      } finally {
        (f.service as unknown as Internals).queueDeliveryInFlight.clear();
        f.service.dispose();
      }
    });

    it("guarded interrupt queues an automated send and keeps the question", async () => {
      const f = await asking();
      try {
        mockClaudeJsonlState("working");
        const immediate = { queue: false, interrupt: true } as const;
        await f.service.send("api-1", { message: "first", ...immediate });
        const second = await f.service.send("api-1", { message: "second", ...immediate });
        expect(second.sendOutcome).toEqual({ kind: "queued", reason: "interrupt_guard" });
        expect(f.current().queuedMessages?.messages).toEqual(["second"]);
        await expectKept(f, f.current);
      } finally {
        f.service.dispose();
      }
    });

    it("agent Spur ToDo add and resume after a wake keep the question", async () => {
      const f = await asking();
      const agent = { kind: "agent", sessionId: "api-1", agent: "claude" } as const;
      try {
        await f.service.deliver("api-1", "ci alert", { sensitive: true });
        const added = await f.service.mutateTodo(
          "api-1",
          { action: "add", text: "Fix CI", reason: "CI ping" },
          agent,
        );
        await expectKept(f, f.current);
        const itemId = added.items[0]?.id ?? "";
        await f.service.mutateTodo(
          "api-1",
          { action: "hold", itemId, reason: "wait", blocker: "external" },
          agent,
        );
        await f.service.mutateTodo("api-1", { action: "resume", itemId }, agent);
        await expectKept(f, f.current);
        expect((await f.service.get("api-1")).request).toMatchObject({ id: f.requestId });
      } finally {
        f.service.dispose();
      }
    });

    it("automated wake send queue:false keeps the question", async () => {
      const f = await asking({
        scheduledWake: { dueAt: "2026-03-18T10:04:00.000Z", message: "wake up" },
      });
      try {
        await (f.service as unknown as Internals).dispatchScheduledWakeNow(f.current());
        expect(sendMessageToTmuxMock.mock.calls.map((call) => call[1])).toEqual(["wake up"]);
        await expectKept(f, f.current);
      } finally {
        f.service.dispose();
      }
    });
  });

  describe("declaration notification", () => {
    type Poller = {
      pollAttentionStates(baseline: boolean): Promise<void>;
      withWorkspaceLifecycleLocks<T>(sessionId: string, task: () => Promise<T>): Promise<T>;
    };
    const bare = { state: "needs_input" as const, agentLaunchId: "launch-a" };

    function poller(service: Awaited<ReturnType<typeof createService>>): Poller {
      return service as unknown as Poller;
    }

    it("notifies once across a working gap and restart", async () => {
      const store = createSessionStore(runningSession({ agentLaunchId: "launch-a" }));
      const service = await createService();
      const attention: SessionAttentionEvent[] = [];
      service.attentionEvents.subscribe((event) => attention.push(event));
      const { request } = await service.writeTaskStatus("api-1", declaration);
      await poller(service).pollAttentionStates(false);
      expect(sendDesktopNotificationMock).toHaveBeenCalledTimes(1);
      expect(attention.filter((event) => event.kind === "attention")).toHaveLength(1);
      mockClaudeJsonlState("working");
      await poller(service).pollAttentionStates(false);
      mockClaudeJsonlState("waiting", { lastMtimeMs: Date.now() - 10_000 });
      await poller(service).pollAttentionStates(false);
      expect((await service.get("api-1")).state).toBe("needs_input");
      expect(sendDesktopNotificationMock).toHaveBeenCalledTimes(1);
      service.dispose();

      expect(store.get("api-1")?.notifiedDeclaration).toBeDefined();
      const restarted = await createService();
      try {
        await poller(restarted).pollAttentionStates(true);
        await poller(restarted).pollAttentionStates(false);
        mockClaudeJsonlState("working");
        await poller(restarted).pollAttentionStates(false);
        mockClaudeJsonlState("waiting", { lastMtimeMs: Date.now() - 10_000 });
        await poller(restarted).pollAttentionStates(false);
        expect(sendDesktopNotificationMock).toHaveBeenCalledTimes(1);
        expect((await restarted.get("api-1")).request).toMatchObject({ id: request?.id });
      } finally {
        restarted.dispose();
      }
    });

    it("declared mid-turn before a restart notifies once", async () => {
      createSessionStore(runningSession({ agentLaunchId: "launch-a" }));
      mockClaudeJsonlState("working");
      const first = await createService();
      await first.writeTaskStatus("api-1", declaration);
      first.dispose();
      const restarted = await createService();
      try {
        await poller(restarted).pollAttentionStates(true);
        expect(sendDesktopNotificationMock).not.toHaveBeenCalled();
        vi.setSystemTime(Date.now() + 30_000);
        mockClaudeJsonlState("waiting", { lastMtimeMs: Date.now() - 20_000 });
        await poller(restarted).pollAttentionStates(false);
        await poller(restarted).pollAttentionStates(false);
        expect(sendDesktopNotificationMock).toHaveBeenCalledTimes(1);
      } finally {
        restarted.dispose();
      }
    });

    it("a bare ask after clear at the same revision notifies again", async () => {
      createSessionStore(runningSession({ agentLaunchId: "launch-a" }));
      const service = await createService();
      const attention: SessionAttentionEvent[] = [];
      service.attentionEvents.subscribe((event) => attention.push(event));
      try {
        await service.writeTaskStatus("api-1", { ...bare, revision: 0 });
        await poller(service).pollAttentionStates(false);
        expect(sendDesktopNotificationMock).toHaveBeenCalledTimes(1);
        await service.writeTaskStatus("api-1", {
          state: "clear",
          agentLaunchId: "launch-a",
          revision: 0,
        });
        await poller(service).pollAttentionStates(false);
        await service.writeTaskStatus("api-1", { ...bare, revision: 0 });
        await poller(service).pollAttentionStates(false);
        expect(sendDesktopNotificationMock).toHaveBeenCalledTimes(2);
        expect(attention.filter((event) => event.kind === "attention")).toHaveLength(2);
      } finally {
        service.dispose();
      }
    });

    it("records the notified declaration after the attention gate", async () => {
      const store = createSessionStore(
        runningSession({ agentLaunchId: "launch-a" }),
        runningSession({
          id: "api-2",
          agentLaunchId: "launch-b",
          tmuxSession: "api-2",
          worktreePath: "/tmp/worktree-2",
        }),
      );
      const service = await createService();
      try {
        await service.writeTaskStatus("api-1", declaration);
        await service.writeTaskStatus("api-2", { ...declaration, agentLaunchId: "launch-b" });
        let release: () => void = () => {};
        const held = poller(service).withWorkspaceLifecycleLocks(
          "api-1",
          () => new Promise<void>((resolve) => (release = resolve)),
        );
        const polling = poller(service).pollAttentionStates(false);
        await vi.waitFor(() => expect(sendDesktopNotificationMock).toHaveBeenCalledTimes(2));
        expect(store.get("api-1")?.notifiedDeclaration).toBeUndefined();
        release();
        await held;
        await polling;
        expect(store.get("api-1")?.notifiedDeclaration).toBeDefined();
        expect(store.get("api-2")?.notifiedDeclaration).toBeDefined();
      } finally {
        service.dispose();
      }
    });
  });

  describe("Claude menu", () => {
    it("rejects a stale menu id with 409 and presses no key", async () => {
      const store = createSessionStore(runningSession());
      readClaudeJsonlStateMock.mockResolvedValue({
        state: "needs_input",
        reader: {
          filePath: "test.jsonl",
          lastOffset: 0,
          lastMtimeMs: 0,
          tailRecords: [
            {
              type: "assistant",
              requestsUserInput: true,
              pendingMenu: {
                id: "toolu_2",
                question: "Pick one",
                options: [
                  { text: "A", index: 0 },
                  { text: "B", index: 1 },
                ],
              },
            },
          ],
        },
      });
      const service = await createService();
      try {
        expect((await service.get("api-1")).request).toMatchObject({ kind: "menu", id: "toolu_2" });
        await expect(
          service.answerRequest("api-1", { kind: "menu", menuId: "toolu_1", optionIndex: 1 }),
        ).rejects.toMatchObject({ statusCode: 409, code: "request_superseded" });
        expect(sendMenuSelectionKeysMock).not.toHaveBeenCalled();

        const current = store.get("api-1");
        if (!current) throw new Error("missing fixture session");
        const events: SessionAttentionEvent[] = [];
        service.attentionEvents.subscribe((event) => events.push(event));
        store.set("api-1", { ...current, submitInputReceipt: null });
        await expect(
          service.answerRequest("api-1", { kind: "menu", menuId: "toolu_2", optionIndex: 1 }),
        ).rejects.toThrow("Delivery is unconfirmed");
        expect((await service.get("api-1")).request).toMatchObject({ kind: "menu", id: "toolu_2" });
        expect(events).not.toContainEqual(expect.objectContaining({ kind: "request_answered" }));
        expect(sendMenuSelectionKeysMock).not.toHaveBeenCalled();
        store.set("api-1", current);
        await service.answerRequest("api-1", { kind: "menu", menuId: "toolu_2", optionIndex: 1 });
        await expect(
          service.answerRequest("api-1", { kind: "menu", menuId: "toolu_2", optionIndex: 0 }),
        ).rejects.toMatchObject({ statusCode: 409 });
        expect(sendMenuSelectionKeysMock).toHaveBeenCalledExactlyOnceWith("api-1", 1);
      } finally {
        service.dispose();
      }
    });
  });

  describe("interface consent", () => {
    const consentQuestion = { question: "Approve run --dry-run?", options: [], images: [] };
    const consentDeclaration = {
      state: "needs_input" as const,
      revision: 0,
      agentLaunchId: "launch-a",
      questions: [consentQuestion],
      interfaceManifest: {
        version: 1,
        repository: "owner/repo",
        baseBranch: "main",
        surfaces: [
          {
            kind: "CLI",
            id: "run",
            before: ["old"],
            after: ["--dry-run"],
            constraints: ["no process created"],
          },
        ],
      },
    };

    // In-memory consent store plus a policy that admits the session's repo and branch.
    function allowConsent(): void {
      let current: InterfaceConsent | null = null;
      readInterfaceConsentMock.mockImplementation(() => current);
      writeInterfaceConsentMock.mockImplementation((_dir: string, record: InterfaceConsent) => {
        current = record;
      });
      consentPolicyMock.mockResolvedValue({ repositories: ["owner/repo"] });
      consentRepositoryMock.mockResolvedValue("owner/repo");
      readCurrentBranchMock.mockResolvedValue(runningSession().branch);
    }

    describe("Telegram consent reconciliation", () => {
      async function consentNotice(service: Awaited<ReturnType<typeof createService>>) {
        const view = await service.get("api-1");
        if (view.request?.kind !== "consent") throw new Error("expected consent request");
        const event: SessionAttentionEvent = {
          kind: "attention",
          sessionId: view.id,
          attention: "needs_input",
          origin: "declared",
          request: view.request,
          view,
        };
        return () =>
          (
            service as unknown as { telegramAttention(event: SessionAttentionEvent): Promise<void> }
          ).telegramAttention(event);
      }

      it("posts after binding on an unchanged edge and preserves the original request", async () => {
        allowConsent();
        const service = await telegramService();
        try {
          const config = service.config;
          const sources = requireApiProject(config).sources;
          const target = readTelegramReplyTargetMock();
          requireApiProject(config).sources = {};
          readTelegramReplyTargetMock.mockReturnValue(null);
          await service.writeTaskStatus("api-1", consentDeclaration);
          const original = await service.readTaskStatus("api-1");
          const consent = structuredClone(readInterfaceConsentMock());
          await advanceTicks(2);
          expect(sendTelegramReplyMock).not.toHaveBeenCalled();
          expect(writeTelegramOfferMock).not.toHaveBeenCalled();

          requireApiProject(config).sources = sources;
          readTelegramReplyTargetMock.mockReturnValue(target);
          await advanceTicks(3);
          expect(sendTelegramReplyMock).toHaveBeenCalledOnce();
          expect(readTelegramReplyTargetMock()).toMatchObject({
            attemptedNotices: [{ kind: "consent", id: consent.challenge }],
          });
          expect(await service.readTaskStatus("api-1")).toEqual(original);
          expect(readInterfaceConsentMock()).toEqual(consent);
          expect(writeTelegramOfferMock.mock.calls[0]?.[3]).toEqual([
            expect.objectContaining({
              interfaceConsent: { challenge: consent.challenge, decision: "approved" },
            }),
            expect.objectContaining({
              interfaceConsent: { challenge: consent.challenge, decision: "rejected" },
            }),
          ]);
          expect(sendDesktopNotificationMock).toHaveBeenCalledOnce();
        } finally {
          service.dispose();
        }
      });

      it("posts pending consent at startup and never repeats an acknowledged attempt after restart", async () => {
        allowConsent();
        const store = createSessionStore(runningSession({ agentLaunchId: "launch-a" }));
        const first = await createService();
        await first.writeTaskStatus("api-1", consentDeclaration);
        const record = store.get("api-1");
        if (!record) throw new Error("missing fixture session");
        first.dispose();

        const service = await telegramService(record);
        try {
          await vi.waitFor(() => expect(sendTelegramReplyMock).toHaveBeenCalledOnce());
          service.dispose();
          const { SessionService } = await loadSessionServiceModule();
          const restarted = new SessionService("/tmp/spur.yaml", "2026-03-18T10:00:00.000Z");
          try {
            await advanceTicks(3);
            expect(sendTelegramReplyMock).toHaveBeenCalledOnce();
            expect(sendDesktopNotificationMock).not.toHaveBeenCalled();
          } finally {
            restarted.dispose();
          }
        } finally {
          service.dispose();
        }
      });

      it("retains an ambiguous attempt across racing posts and restart", async () => {
        allowConsent();
        const service = await telegramService();
        try {
          await service.writeTaskStatus("api-1", consentDeclaration);
          const notify = await consentNotice(service);
          let failSend: (error: Error) => void = () => {};
          let signalStarted: () => void = () => {};
          const started = new Promise<void>((resolve) => {
            signalStarted = resolve;
          });
          sendTelegramReplyMock.mockImplementationOnce(() => {
            expect(readTelegramReplyTargetMock().attemptedNotices).toEqual([
              { kind: "consent", id: readInterfaceConsentMock().challenge },
            ]);
            signalStarted();
            return new Promise((_resolve, reject) => {
              failSend = reject;
            });
          });
          const posting = notify();
          await started;
          const racing = Promise.all([notify(), notify()]);
          expect(sendTelegramReplyMock).toHaveBeenCalledOnce();
          failSend(new Error("Telegram response lost after request initiation"));
          await Promise.all([posting, racing]);
          await advanceTicks(2);
          service.dispose();
          const { SessionService } = await loadSessionServiceModule();
          const restarted = new SessionService("/tmp/spur.yaml", "2026-03-18T10:00:00.000Z");
          try {
            await advanceTicks(3);
            expect(sendTelegramReplyMock).toHaveBeenCalledOnce();
          } finally {
            restarted.dispose();
          }
        } finally {
          service.dispose();
        }
      });

      it("keeps other attention and future sweeps progressing while consent transport stalls", async () => {
        allowConsent();
        const service = await telegramService();
        let release: () => void = () => {};
        const held = new Promise<{ messageIds: number[] }>((resolve) => {
          release = () => resolve({ messageIds: [] });
        });
        const poll = (baseline: boolean) =>
          (
            service as unknown as { pollAttentionStates(baseline: boolean): Promise<void> }
          ).pollAttentionStates(baseline);
        try {
          await service.writeTaskStatus("api-1", consentDeclaration);
          const current = readSessionMock(TEST_DATA_DIR, "api-1") as SessionRecord;
          createSessionStore(
            current,
            runningSession({
              id: "api-2",
              workspaceId: "api-1",
              tmuxSession: "api-2",
              agentLaunchId: "launch-b",
            }),
          );
          sendTelegramReplyMock.mockReturnValueOnce(held);
          await poll(true);
          await vi.waitFor(() => expect(sendTelegramReplyMock).toHaveBeenCalledOnce());
          await service.writeTaskStatus("api-2", {
            state: "needs_input",
            revision: 0,
            agentLaunchId: "launch-b",
          });
          await poll(false);
          await poll(false);
          expect(sendDesktopNotificationMock).toHaveBeenCalledOnce();
          expect(
            (service as unknown as { attentionStates: Map<string, string> }).attentionStates.has(
              "api-2",
            ),
          ).toBe(true);
          expect(
            (service as unknown as { telegramConsentPosts: Map<string, Promise<void>> })
              .telegramConsentPosts.size,
          ).toBe(1);
          expect(sendTelegramReplyMock).toHaveBeenCalledOnce();
        } finally {
          release();
          service.dispose();
          await service.settleBackgroundSpawns();
        }
      });

      it("retries zero-progress rate-limited consent after its deadline with a valid topic", async () => {
        allowConsent();
        const service = await telegramService();
        try {
          readTelegramReplyTargetMock.mockReturnValue({
            ...readTelegramReplyTargetMock(),
            attemptedNotices: [{ kind: "menu", id: "previous-menu" }],
          });
          await service.writeTaskStatus("api-1", consentDeclaration);
          const notify = await consentNotice(service);
          const fetch = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(
              Response.json({ ok: false, parameters: { retry_after: 60 } }, { status: 429 }),
            )
            .mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 55 } }));
          await useRealTelegramReplies();
          await notify();
          expect(fetch).toHaveBeenCalledOnce();
          expect(readTelegramReplyTargetMock().attemptedNotices).toEqual([
            { kind: "menu", id: "previous-menu" },
            { kind: "consent", id: readInterfaceConsentMock().challenge },
          ]);
          expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual([
            expect.objectContaining({ kind: "delivery", retryAt: Date.now() + 60_000 }),
          ]);
          vi.setSystemTime(Date.now() + 55_000);
          await notify();
          expect(fetch).toHaveBeenCalledOnce();
          vi.setSystemTime(Date.now() + 5_000);
          await notify();
          expect(fetch).toHaveBeenCalledTimes(2);
          expect(readTelegramReplyTargetMock().attemptedNotices).toEqual([
            { kind: "menu", id: "previous-menu" },
            { kind: "consent", id: readInterfaceConsentMock().challenge },
          ]);
          expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual([]);
        } finally {
          service.dispose();
        }
      });

      async function durableRateLimitFixture(kind: "create" | "delivery", placeholder?: number) {
        allowConsent();
        const service = await telegramService();
        if (kind === "create")
          readTelegramReplyTargetMock.mockReturnValue({
            ...readTelegramReplyTargetMock(),
            messageThreadId: undefined,
          });
        if (placeholder !== undefined)
          readTelegramReplyTargetMock.mockReturnValue({
            ...readTelegramReplyTargetMock(),
            statusMessageId: placeholder,
          });
        await service.writeTaskStatus("api-1", consentDeclaration);
        const fetch = vi
          .spyOn(globalThis, "fetch")
          .mockImplementation(async () =>
            Response.json({ ok: false, parameters: { retry_after: 120 } }, { status: 429 }),
          );
        if (kind === "create")
          createTelegramTopicMock.mockImplementation(telegramTransport.createTelegramTopic);
        else await useRealTelegramReplies();
        const notify = await consentNotice(service);
        await notify();
        expect(fetch).toHaveBeenCalledOnce();
        expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual([
          expect.objectContaining({ kind, retryAt: Date.now() + 120_000 }),
        ]);
        return { service, fetch, notify };
      }

      function replaceConsentChallenge(consent: InterfaceConsent): void {
        const session = readSessionMock(TEST_DATA_DIR, "api-1") as SessionRecord;
        if (!session.taskStatus) throw new Error("missing declared consent fixture");
        writeSessionMock(TEST_DATA_DIR, {
          ...session,
          taskStatus: { ...session.taskStatus, consentChallenge: consent.challenge },
        });
        writeInterfaceConsentMock(TEST_DATA_DIR, consent);
      }

      it.each([false, true])(
        "recovers a short rate-limit retry fenced by credential rotation restart=%s",
        async (restart) => {
          allowConsent();
          let service = await telegramService();
          let started: () => void = () => {};
          const rejected = new Promise<void>((resolve) => {
            started = resolve;
          });
          try {
            await service.writeTaskStatus("api-1", consentDeclaration);
            const challenge = readInterfaceConsentMock().challenge;
            const fetch = vi
              .spyOn(globalThis, "fetch")
              .mockRejectedValue(new Error("unexpected request"))
              .mockImplementationOnce(async () => {
                requireApiProject(service.config).sources.agentChat = {
                  ...telegramSource,
                  token: "rotated",
                };
                started();
                return Response.json(
                  { ok: false, parameters: { retry_after: 1 } },
                  { status: 429 },
                );
              });
            await useRealTelegramReplies();
            const posting = (await consentNotice(service))();
            await rejected;
            await vi.advanceTimersByTimeAsync(1000);
            await posting;
            expect(fetch).toHaveBeenCalledOnce();
            const proof = readTelegramConsentRetries(TEST_DATA_DIR, "api-1");
            expect(proof).toEqual([
              expect.objectContaining({
                kind: "delivery",
                requestId: challenge,
                retryAt: Date.now(),
              }),
            ]);
            expect(readTelegramReplyTargetMock().attemptedNotices).toEqual([
              { kind: "consent", id: challenge },
            ]);
            if (restart) {
              service.dispose();
              await service.settleBackgroundSpawns();
              service = await createService();
              await useRealTelegramReplies();
              requireApiProject(service.config).sources.agentChat = {
                ...telegramSource,
                token: "rotated",
              };
            }
            const notify = await consentNotice(service);
            await notify();
            expect(fetch).toHaveBeenCalledOnce();
            expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual(proof);
            requireApiProject(service.config).sources.agentChat = telegramSource;
            fetch.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 55 } }));
            await notify();
            expect(fetch).toHaveBeenCalledTimes(2);
            expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual([]);
            await notify();
            expect(fetch).toHaveBeenCalledTimes(2);
          } finally {
            service.dispose();
            await service.settleBackgroundSpawns();
          }
        },
      );

      it("never turns accepted photo progress into retry permission after a fenced short 429", async () => {
        allowConsent();
        const dir = await useRealArtifacts();
        writeFileSync(join(dir, "a.png"), png(10, 10));
        const service = await telegramService();
        let started: () => void = () => {};
        const rejected = new Promise<void>((resolve) => {
          started = resolve;
        });
        try {
          const actual = await vi.importActual<typeof metadata>("../../src/metadata.js");
          writeTelegramOfferMock.mockImplementation(actual.writeTelegramOffer);
          await service.writeTaskStatus("api-1", {
            ...consentDeclaration,
            questions: [{ ...consentQuestion, images: ["a.png"] }],
          });
          const fetch = vi
            .spyOn(globalThis, "fetch")
            .mockRejectedValue(new Error("unexpected request"))
            .mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 10 } }))
            .mockImplementationOnce(async () => {
              requireApiProject(service.config).sources.agentChat = {
                ...telegramSource,
                token: "rotated",
              };
              started();
              return Response.json({ ok: false, parameters: { retry_after: 1 } }, { status: 429 });
            });
          await useRealTelegramReplies();
          const notify = await consentNotice(service);
          const posting = notify();
          await rejected;
          await vi.advanceTimersByTimeAsync(1000);
          await posting;
          expect(fetch).toHaveBeenCalledTimes(2);
          expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual([]);
          expect(readTelegramReplyTargetMock().attemptedNotices).toEqual([
            { kind: "consent", id: readInterfaceConsentMock().challenge },
          ]);
          const choices = actual.readTelegramChoices(TEST_DATA_DIR, "api", "agentChat");
          expect(choices).toEqual([]);
          requireApiProject(service.config).sources.agentChat = telegramSource;
          await notify();
          expect(fetch).toHaveBeenCalledTimes(2);
          expect(actual.readTelegramChoices(TEST_DATA_DIR, "api", "agentChat")).toEqual(choices);
          expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual([]);
          expect(readTelegramReplyTargetMock().attemptedNotices).toEqual([
            { kind: "consent", id: readInterfaceConsentMock().challenge },
          ]);
        } finally {
          service.dispose();
          await service.settleBackgroundSpawns();
        }
      });

      it.each(["credential", "job"] as const)(
        "preserves unused delivery permission when %s changes before HTTP admission",
        async (change) => {
          const { service, fetch, notify } = await durableRateLimitFixture("delivery");
          try {
            const proof = readTelegramConsentRetries(TEST_DATA_DIR, "api-1");
            vi.setSystemTime(Date.now() + 120_000);
            const actual = await vi.importActual<typeof telegramSourceStateModule>(
              "../../src/telegram-source-state.js",
            );
            const posts = (
              service as unknown as { telegramConsentPosts: Map<string, Promise<void>> }
            ).telegramConsentPosts;
            sendTelegramReplyMock.mockImplementationOnce((source, target, text, options) => {
              if (change === "credential")
                requireApiProject(service.config).sources.agentChat = {
                  ...telegramSource,
                  token: "rotated",
                };
              else posts.set("api-1", Promise.resolve());
              return actual.sendTelegramReply(source, target, text, options);
            });
            await notify();
            expect(fetch).toHaveBeenCalledOnce();
            expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual(proof);
            requireApiProject(service.config).sources.agentChat = telegramSource;
            posts.delete("api-1");
            fetch.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 55 } }));
            await notify();
            expect(fetch).toHaveBeenCalledTimes(2);
            expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual([]);
          } finally {
            service.dispose();
            await service.settleBackgroundSpawns();
          }
        },
      );

      it.each([
        { status: 403, change: "challenge" },
        { status: 403, change: "credential" },
        { status: 429, change: "challenge" },
        { status: 429, change: "credential" },
        { status: 429, change: "expired" },
      ] as const)(
        "settles rejected create $status after $change changes and preserves server hold",
        async ({ status, change }) => {
          allowConsent();
          const service = await telegramService();
          let release: (response: Response) => void = () => {};
          let started: () => void = () => {};
          const sending = new Promise<void>((resolve) => {
            started = resolve;
          });
          const held = new Promise<Response>((resolve) => {
            release = resolve;
          });
          try {
            readTelegramReplyTargetMock.mockReturnValue({
              ...readTelegramReplyTargetMock(),
              messageThreadId: undefined,
            });
            await service.writeTaskStatus("api-1", consentDeclaration);
            const original = structuredClone(readInterfaceConsentMock()) as InterfaceConsent;
            const fetch = vi.spyOn(globalThis, "fetch").mockImplementationOnce(() => {
              started();
              return held;
            });
            createTelegramTopicMock.mockImplementation(telegramTransport.createTelegramTopic);
            const posting = (await consentNotice(service))();
            await sending;
            if (change === "credential")
              requireApiProject(service.config).sources.agentChat = {
                ...telegramSource,
                token: "rotated",
              };
            else
              replaceConsentChallenge({
                ...original,
                ...(change === "challenge"
                  ? { challenge: "replacement-challenge", generation: original.generation + 1 }
                  : { expiresAt: new Date(0).toISOString() }),
              });
            release(Response.json({ ok: false, parameters: { retry_after: 120 } }, { status }));
            await posting;
            const actual = await vi.importActual<typeof metadata>("../../src/metadata.js");
            expect(actual.readTelegramAllocation(TEST_DATA_DIR, "api-1")).toBeNull();
            expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual([
              expect.objectContaining({
                requestId: original.challenge,
                kind: "create",
                ...(status === 429 ? { serverRetryAt: Date.now() + 120_000 } : {}),
              }),
            ]);
            requireApiProject(service.config).sources.agentChat = telegramSource;
            replaceConsentChallenge({
              ...original,
              challenge: "replacement-challenge",
              generation: original.generation + 1,
            });
            const notify = await consentNotice(service);
            if (status === 429) {
              readTelegramReplyTargetMock.mockReturnValue({
                ...readTelegramReplyTargetMock(),
                messageThreadId: 55,
              });
              await notify();
              expect(sendTelegramReplyMock).not.toHaveBeenCalled();
              readTelegramReplyTargetMock.mockReturnValue({
                ...readTelegramReplyTargetMock(),
                messageThreadId: undefined,
              });
              vi.setSystemTime(Date.now() + 119_999);
              await notify();
              expect(fetch).toHaveBeenCalledOnce();
              vi.setSystemTime(Date.now() + 1);
            }
            createTelegramTopicMock.mockResolvedValueOnce(55);
            await notify();
            expect(createTelegramTopicMock).toHaveBeenCalledTimes(2);
            expect(sendTelegramReplyMock).toHaveBeenCalledOnce();
          } finally {
            release(Response.json({ ok: false }, { status }));
            service.dispose();
            await service.settleBackgroundSpawns();
          }
        },
      );

      it.each([false, true])(
        "reuses the rejected placeholder through repeated 429 and restart=%s",
        async (restart) => {
          const first = await durableRateLimitFixture("delivery", 77);
          let service = first.service;
          try {
            expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")[0]?.placeholder).toEqual({
              messageId: 77,
              messageThreadId: 22,
            });
            vi.setSystemTime(Date.now() + 120_000);
            await first.notify();
            expect(first.fetch).toHaveBeenCalledTimes(2);
            expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")[0]?.placeholder).toEqual({
              messageId: 77,
              messageThreadId: 22,
            });
            if (restart) {
              service.dispose();
              await service.settleBackgroundSpawns();
              service = await createService();
              await useRealTelegramReplies();
            }
            vi.setSystemTime(Date.now() + 120_000);
            first.fetch.mockImplementation(async () =>
              Response.json({ ok: true, result: { message_id: 77 } }),
            );
            await (
              await consentNotice(service)
            )();
            expect(first.fetch).toHaveBeenCalledTimes(3);
            for (const [url, init] of first.fetch.mock.calls) {
              expect(String(url)).toContain("/editMessageText");
              expect(String(init?.body)).toContain('"message_id":77');
            }
            expect(readTelegramReplyTargetMock().statusMessageId).toBeUndefined();
            expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual([]);
          } finally {
            service.dispose();
            await service.settleBackgroundSpawns();
          }
        },
      );

      it("prefers a newer placeholder and preserves another inbound during retry settlement", async () => {
        const { service, fetch, notify } = await durableRateLimitFixture("delivery", 77);
        try {
          readTelegramReplyTargetMock.mockReturnValue({
            ...readTelegramReplyTargetMock(),
            statusMessageId: 99,
          });
          vi.setSystemTime(Date.now() + 120_000);
          fetch.mockImplementationOnce(async (_url, init) => {
            expect(String(init?.body)).toContain('"message_id":99');
            readTelegramReplyTargetMock.mockReturnValue({
              ...readTelegramReplyTargetMock(),
              statusMessageId: 111,
            });
            return Response.json({ ok: true, result: { message_id: 99 } });
          });
          await notify();
          expect(fetch).toHaveBeenCalledTimes(2);
          expect(readTelegramReplyTargetMock().statusMessageId).toBe(111);
          expect(deleteTelegramMessageMock).toHaveBeenCalledExactlyOnceWith(
            telegramSource,
            -1001,
            77,
          );
          expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual([]);
        } finally {
          service.dispose();
        }
      });

      it("does not reuse rejected placeholder custody in a different physical thread", async () => {
        const { service, fetch, notify } = await durableRateLimitFixture("delivery", 77);
        try {
          readTelegramReplyTargetMock.mockReturnValue({
            ...readTelegramReplyTargetMock(),
            messageThreadId: 55,
          });
          vi.setSystemTime(Date.now() + 120_000);
          fetch.mockImplementationOnce(async () =>
            Response.json({ ok: true, result: { message_id: 99 } }),
          );
          await notify();
          expect(fetch).toHaveBeenCalledTimes(2);
          expect(String(fetch.mock.calls[1]?.[0])).toContain("/sendMessage");
          expect(String(fetch.mock.calls[1]?.[1]?.body)).toContain('"message_thread_id":55');
          expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual([]);
          expect(deleteTelegramMessageMock).not.toHaveBeenCalled();
        } finally {
          service.dispose();
        }
      });

      it("bounds old-placeholder deletion without replaying a delivered retry", async () => {
        const { service, fetch, notify } = await durableRateLimitFixture("delivery", 77);
        let release: (response: Response) => void = () => {};
        let started: () => void = () => {};
        const deleting = new Promise<void>((resolve) => {
          started = resolve;
        });
        const held = new Promise<Response>((resolve) => {
          release = resolve;
        });
        try {
          const actual = await vi.importActual<typeof telegramSourceStateModule>(
            "../../src/telegram-source-state.js",
          );
          deleteTelegramMessageMock.mockImplementation(actual.deleteTelegramMessage);
          readTelegramReplyTargetMock.mockReturnValue({
            ...readTelegramReplyTargetMock(),
            statusMessageId: 99,
          });
          vi.setSystemTime(Date.now() + 120_000);
          fetch.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 99 } }));
          fetch.mockImplementationOnce((_url, init) => {
            expect(String(init?.body)).toContain('"message_id":77');
            started();
            return held;
          });
          const timersBeforeDelete = vi.getTimerCount();
          const posting = notify();
          await deleting;
          await vi.advanceTimersByTimeAsync(10_000);
          await posting;
          expect(fetch).toHaveBeenCalledTimes(3);
          expect((fetch.mock.calls[2]?.[1]?.signal as AbortSignal).aborted).toBe(true);
          expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual([]);
          await notify();
          expect(fetch).toHaveBeenCalledTimes(3);
          expect(vi.getTimerCount()).toBe(timersBeforeDelete);
        } finally {
          release(Response.json({ ok: true, result: true }));
          service.dispose();
          await service.settleBackgroundSpawns();
        }
      });

      it("never deletes the old placeholder after an uncertain retry", async () => {
        const { service, fetch, notify } = await durableRateLimitFixture("delivery", 77);
        try {
          readTelegramReplyTargetMock.mockReturnValue({
            ...readTelegramReplyTargetMock(),
            statusMessageId: 99,
          });
          vi.setSystemTime(Date.now() + 120_000);
          fetch.mockRejectedValueOnce(new Error("edit accepted; response lost"));
          await notify();
          expect(deleteTelegramMessageMock).not.toHaveBeenCalled();
          expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual([]);
          await notify();
          expect(fetch).toHaveBeenCalledTimes(2);
        } finally {
          service.dispose();
          await service.settleBackgroundSpawns();
        }
      });

      it.each(["partial", "credential"] as const)(
        "preserves old-placeholder custody after %s retry progress",
        async (change) => {
          const { service, fetch, notify } = await durableRateLimitFixture("delivery", 77);
          try {
            readTelegramReplyTargetMock.mockReturnValue({
              ...readTelegramReplyTargetMock(),
              statusMessageId: 99,
            });
            vi.setSystemTime(Date.now() + 120_000);
            if (change === "partial") {
              const internals = service as unknown as {
                postTelegramRequest(
                  id: string,
                  request: Exclude<NonNullable<SessionView["request"]>, { kind: "question" }>,
                ): Promise<void>;
              };
              const original = internals.postTelegramRequest.bind(internals);
              vi.spyOn(internals, "postTelegramRequest").mockImplementation((id, request) =>
                original(
                  id,
                  request.kind === "consent" ? { ...request, summary: "x".repeat(9000) } : request,
                ),
              );
            }
            fetch.mockImplementationOnce(async () => {
              if (change === "credential")
                requireApiProject(service.config).sources.agentChat = {
                  ...telegramSource,
                  token: "rotated",
                };
              return Response.json({ ok: true, result: { message_id: 99 } });
            });
            await notify();
            expect(deleteTelegramMessageMock).not.toHaveBeenCalled();
            expect(fetch).toHaveBeenCalledTimes(change === "partial" ? 3 : 2);
            expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual([]);
          } finally {
            service.dispose();
            await service.settleBackgroundSpawns();
          }
        },
      );

      function unrelatedOffer(id: string): TelegramChoice {
        return {
          token: `token-${id}`,
          offerId: `offer-${id}`,
          sessionId: "api-other",
          chatId: -1001,
          messageThreadId: 99,
          text: "Continue",
          value: "yes",
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        };
      }

      it.each(["photo", "chunks", "keyboard"] as const)(
        "preserves live offers until the keyboard is accepted after %s progress",
        async (kind) => {
          allowConsent();
          if (kind === "photo") {
            const dir = await useRealArtifacts();
            writeFileSync(join(dir, "a.png"), png(10, 10));
          }
          const service = await telegramService();
          try {
            const actual = await vi.importActual<typeof metadata>("../../src/metadata.js");
            writeTelegramOfferMock.mockImplementation(actual.writeTelegramOffer);
            const live = Array.from({ length: 1000 }, (_, index) => unrelatedOffer(String(index)));
            actual.writeTelegramOffer(TEST_DATA_DIR, "api", "agentChat", live);
            await service.writeTaskStatus("api-1", {
              ...consentDeclaration,
              questions: [{ ...consentQuestion, images: kind === "photo" ? ["a.png"] : [] }],
            });
            if (kind === "chunks") {
              const internals = service as unknown as {
                postTelegramRequest(
                  id: string,
                  request: Exclude<NonNullable<SessionView["request"]>, { kind: "question" }>,
                ): Promise<void>;
              };
              const original = internals.postTelegramRequest.bind(internals);
              vi.spyOn(internals, "postTelegramRequest").mockImplementation((id, request) =>
                original(
                  id,
                  request.kind === "consent" ? { ...request, summary: "x".repeat(9000) } : request,
                ),
              );
            }
            const fetch = vi.spyOn(globalThis, "fetch").mockImplementationOnce(async () => {
              if (kind !== "keyboard") {
                const session = readSessionMock(TEST_DATA_DIR, "api-1") as SessionRecord;
                writeSessionMock(TEST_DATA_DIR, { ...session, taskStatus: undefined });
              }
              return Response.json({ ok: true, result: { message_id: 10 } });
            });
            await useRealTelegramReplies();
            const notify = await consentNotice(service);
            await notify();
            const stored = actual.readTelegramChoices(TEST_DATA_DIR, "api", "agentChat");
            expect(stored.filter((choice) => choice.sessionId === "api-other")).toEqual(
              kind === "keyboard" ? live.slice(2) : live,
            );
            expect(stored).toHaveLength(kind === "keyboard" ? 1000 : 1002);
            expect(recordTelegramMessagesMock).toHaveBeenCalled();
            await notify();
            expect(fetch).toHaveBeenCalledOnce();
            expect(deleteTelegramMessageMock).not.toHaveBeenCalled();
          } finally {
            service.dispose();
            await service.settleBackgroundSpawns();
          }
        },
      );

      it.each([8, 1000])(
        "preserves %i live choices across repeated rejected offers",
        async (count) => {
          allowConsent();
          const service = await telegramService();
          try {
            const actual = await vi.importActual<typeof metadata>("../../src/metadata.js");
            writeTelegramOfferMock.mockImplementation(actual.writeTelegramOffer);
            const unrelated = Array.from({ length: count }, (_, index) =>
              unrelatedOffer(String(index)),
            );
            actual.writeTelegramOffer(TEST_DATA_DIR, "api", "agentChat", unrelated);
            await service.writeTaskStatus("api-1", consentDeclaration);
            const fetch = vi
              .spyOn(globalThis, "fetch")
              .mockImplementation(async () =>
                Response.json({ ok: false, parameters: { retry_after: 120 } }, { status: 429 }),
              );
            await useRealTelegramReplies();
            const notify = await consentNotice(service);
            for (let attempt = 0; attempt < 4; attempt += 1) {
              if (attempt > 0) vi.setSystemTime(Date.now() + 120_000);
              await notify();
              expect(actual.readTelegramChoices(TEST_DATA_DIR, "api", "agentChat")).toEqual(
                unrelated,
              );
            }
            expect(fetch).toHaveBeenCalledTimes(4);
            expect(writeTelegramOfferMock).toHaveBeenCalledTimes(4);
          } finally {
            service.dispose();
          }
        },
      );

      it.each(["read", "write"] as const)(
        "recovers a rejected notice after offer cleanup %s fails and the service restarts",
        async (failure) => {
          allowConsent();
          let service = await telegramService();
          try {
            const actual = await vi.importActual<typeof metadata>("../../src/metadata.js");
            const choices = await import("../../src/metadata.js");
            writeTelegramOfferMock.mockImplementation(actual.writeTelegramOffer);
            await service.writeTaskStatus("api-1", consentDeclaration);
            const cleanup =
              failure === "read"
                ? vi.spyOn(choices, "findTelegramChoice")
                : vi.spyOn(choices, "takeTelegramChoice");
            cleanup.mockImplementationOnce(() => {
              throw new Error("choice ledger unavailable");
            });
            const fetch = vi
              .spyOn(globalThis, "fetch")
              .mockResolvedValueOnce(
                Response.json({ ok: false, parameters: { retry_after: 120 } }, { status: 429 }),
              )
              .mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 55 } }));
            await useRealTelegramReplies();
            await (
              await consentNotice(service)
            )();
            const proof = readTelegramConsentRetries(TEST_DATA_DIR, "api-1");
            expect(proof).toEqual([
              expect.objectContaining({
                kind: "delivery",
                requestId: readInterfaceConsentMock().challenge,
                retryAt: Date.now() + 120_000,
              }),
            ]);
            expect(actual.readTelegramChoices(TEST_DATA_DIR, "api", "agentChat")).toHaveLength(2);
            expect(readTelegramReplyTargetMock().attemptedNotices).toEqual([
              { kind: "consent", id: readInterfaceConsentMock().challenge },
            ]);
            service.dispose();
            await service.settleBackgroundSpawns();
            service = await createService();
            await useRealTelegramReplies();
            const notify = await consentNotice(service);
            vi.setSystemTime(Date.now() + 119_999);
            await notify();
            expect(fetch).toHaveBeenCalledOnce();
            expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual(proof);
            vi.setSystemTime(Date.now() + 1);
            await notify();
            expect(fetch).toHaveBeenCalledTimes(2);
            expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual([]);
            await notify();
            expect(fetch).toHaveBeenCalledTimes(2);
          } finally {
            service.dispose();
            await service.settleBackgroundSpawns();
          }
        },
      );

      it("preserves the offer when captured rejection proof cannot be persisted", async () => {
        allowConsent();
        const service = await telegramService();
        try {
          const actual = await vi.importActual<typeof metadata>("../../src/metadata.js");
          writeTelegramOfferMock.mockImplementation(actual.writeTelegramOffer);
          await service.writeTaskStatus("api-1", consentDeclaration);
          const persistence = await import("../../src/persisted-alerts.js");
          vi.spyOn(persistence, "writePersistedEntries").mockImplementationOnce(() => {
            throw new Error("proof write failed");
          });
          const fetch = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(
              Response.json({ ok: false, parameters: { retry_after: 120 } }, { status: 429 }),
            );
          await useRealTelegramReplies();
          const notify = await consentNotice(service);
          await notify();
          const offered = writeTelegramOfferMock.mock.calls[0]?.[3] as TelegramChoice[];
          expect(actual.readTelegramChoices(TEST_DATA_DIR, "api", "agentChat")).toEqual(offered);
          expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual([]);
          expect(readTelegramReplyTargetMock().attemptedNotices).toEqual([
            { kind: "consent", id: readInterfaceConsentMock().challenge },
          ]);
          await notify();
          expect(fetch).toHaveBeenCalledOnce();
        } finally {
          service.dispose();
          await service.settleBackgroundSpawns();
        }
      });

      it("retires only its rejected offer when a newer offer and source change race the response", async () => {
        allowConsent();
        const service = await telegramService();
        let release: (response: Response) => void = () => {};
        const held = new Promise<Response>((resolve) => {
          release = resolve;
        });
        let started: () => void = () => {};
        const sending = new Promise<void>((resolve) => {
          started = resolve;
        });
        try {
          const actual = await vi.importActual<typeof metadata>("../../src/metadata.js");
          writeTelegramOfferMock.mockImplementation(actual.writeTelegramOffer);
          const earlier = unrelatedOffer("earlier");
          actual.writeTelegramOffer(TEST_DATA_DIR, "api", "agentChat", [earlier]);
          await service.writeTaskStatus("api-1", consentDeclaration);
          const fetch = vi.spyOn(globalThis, "fetch").mockImplementationOnce(() => {
            started();
            return held;
          });
          await useRealTelegramReplies();
          const notify = await consentNotice(service);
          const posting = notify();
          await sending;
          const offered = (writeTelegramOfferMock.mock.calls[0]?.[3] as TelegramChoice[])[0];
          if (!offered) throw new Error("missing failed offer fixture");
          const newer = { ...offered, token: "newer-token", offerId: "newer-offer" };
          actual.writeTelegramOffer(TEST_DATA_DIR, "api", "agentChat", [newer]);
          requireApiProject(service.config).sources = {};
          release(Response.json({ ok: false, parameters: { retry_after: 120 } }, { status: 429 }));
          await posting;
          expect(actual.readTelegramChoices(TEST_DATA_DIR, "api", "agentChat")).toEqual([
            earlier,
            newer,
          ]);
          const proof = readTelegramConsentRetries(TEST_DATA_DIR, "api-1");
          expect(proof).toEqual([
            {
              id: expect.any(String),
              kind: "delivery",
              sessionId: "api-1",
              requestId: readInterfaceConsentMock().challenge,
              retryAt: Date.now() + 120_000,
              route: {
                projectId: "api",
                sourceId: "agentChat",
                chatId: -1001,
                credentialHash: createHash("sha256").update(telegramSource.token).digest("hex"),
                provenance: "retained",
              },
            },
          ]);
          await notify();
          expect(fetch).toHaveBeenCalledOnce();
          expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual(proof);
          expect(actual.readTelegramChoices(TEST_DATA_DIR, "api", "agentChat")).toEqual([
            earlier,
            newer,
          ]);
          expect(readTelegramReplyTargetMock().attemptedNotices).toEqual([
            { kind: "consent", id: readInterfaceConsentMock().challenge },
          ]);
        } finally {
          release(Response.json({ ok: false }, { status: 429 }));
          service.dispose();
          await service.settleBackgroundSpawns();
        }
      });

      it.each(["unknown", "partial"] as const)(
        "retains the real offer ledger after %s consent delivery",
        async (kind) => {
          allowConsent();
          const service = await telegramService();
          try {
            const actual = await vi.importActual<typeof metadata>("../../src/metadata.js");
            writeTelegramOfferMock.mockImplementation(actual.writeTelegramOffer);
            await service.writeTaskStatus("api-1", consentDeclaration);
            sendTelegramReplyMock.mockRejectedValue(
              kind === "partial"
                ? new TelegramReplyPartialError("accepted photos before response loss", [11, 12])
                : new Error("accepted notice; response lost"),
            );
            const notify = await consentNotice(service);
            await notify();
            const offered = writeTelegramOfferMock.mock.calls[0]?.[3] as TelegramChoice[];
            expect(
              actual
                .readTelegramChoices(TEST_DATA_DIR, "api", "agentChat")
                .map((entry) => entry.token),
            ).toEqual(offered.map((entry) => entry.token));
            await notify();
            expect(sendTelegramReplyMock).toHaveBeenCalledOnce();
            expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual([]);
          } finally {
            service.dispose();
          }
        },
      );

      it.each(["create", "delivery"] as const)(
        "retains the %s server deadline across restart and a temporary source gap",
        async (kind) => {
          const first = await durableRateLimitFixture(kind);
          let service = first.service;
          try {
            const proof = readTelegramConsentRetries(TEST_DATA_DIR, "api-1");
            service.dispose();
            await service.settleBackgroundSpawns();
            service = await createService();
            if (kind === "delivery") await useRealTelegramReplies();
            const notify = await consentNotice(service);
            vi.setSystemTime(Date.now() + 30_000);
            await notify();
            const sources = requireApiProject(service.config).sources;
            requireApiProject(service.config).sources = {};
            await notify();
            expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual(proof);
            requireApiProject(service.config).sources = sources;
            vi.setSystemTime(Date.now() + 60_000);
            await notify();
            expect(first.fetch).toHaveBeenCalledOnce();
            vi.setSystemTime(Date.now() + 30_000);
            if (kind === "create") createTelegramTopicMock.mockResolvedValue(55);
            else
              first.fetch.mockImplementation(async () =>
                Response.json({ ok: true, result: { message_id: 55 } }),
              );
            await notify();
            expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual([]);
            if (kind === "create") {
              expect(createTelegramTopicMock).toHaveBeenCalledTimes(2);
              expect(sendTelegramReplyMock).toHaveBeenCalledOnce();
            } else expect(first.fetch).toHaveBeenCalledTimes(2);
          } finally {
            service.dispose();
            await service.settleBackgroundSpawns();
          }
        },
      );

      it("does not bypass a create server deadline when a topic becomes available", async () => {
        const { service, fetch, notify } = await durableRateLimitFixture("create");
        try {
          readTelegramReplyTargetMock.mockReturnValue({
            ...readTelegramReplyTargetMock(),
            messageThreadId: 55,
          });
          vi.setSystemTime(Date.now() + 60_000);
          await notify();
          expect(fetch).toHaveBeenCalledOnce();
          expect(sendTelegramReplyMock).not.toHaveBeenCalled();
          vi.setSystemTime(Date.now() + 60_000);
          await notify();
          expect(createTelegramTopicMock).toHaveBeenCalledOnce();
          expect(sendTelegramReplyMock).toHaveBeenCalledOnce();
        } finally {
          service.dispose();
        }
      });

      it("recovers an available topic during an ordinary create-refusal cooldown", async () => {
        const { service, poll } = await rejectedCreateFixture();
        try {
          readTelegramReplyTargetMock.mockReturnValue({
            ...readTelegramReplyTargetMock(),
            messageThreadId: 55,
          });
          await poll();
          expect(createTelegramTopicMock).toHaveBeenCalledOnce();
          expect(sendTelegramReplyMock).toHaveBeenCalledOnce();
        } finally {
          service.dispose();
        }
      });

      it("keeps delivery proof through reallocation and consumes it only before notice HTTP", async () => {
        const { service, fetch, notify } = await durableRateLimitFixture("delivery");
        let release: (id: number) => void = () => {};
        const held = new Promise<number>((resolve) => {
          release = resolve;
        });
        let started: () => void = () => {};
        const creating = new Promise<void>((resolve) => {
          started = resolve;
        });
        try {
          const proof = readTelegramConsentRetries(TEST_DATA_DIR, "api-1");
          readTelegramReplyTargetMock.mockReturnValue({
            ...readTelegramReplyTargetMock(),
            messageThreadId: undefined,
          });
          vi.setSystemTime(Date.now() + 120_000);
          createTelegramTopicMock.mockImplementationOnce(() => {
            started();
            return held;
          });
          const posting = notify();
          await creating;
          expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual(proof);
          fetch.mockImplementation(async () =>
            Response.json({ ok: true, result: { message_id: 55 } }),
          );
          release(55);
          await posting;
          expect(fetch).toHaveBeenCalledTimes(2);
          expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual([]);
        } finally {
          release(55);
          service.dispose();
          await service.settleBackgroundSpawns();
        }
      });

      it.each(["unchanged", "challenge", "credential"] as const)(
        "recovers a known rejected create after a crash with %s authority",
        async (change) => {
          allowConsent();
          let service = await telegramService();
          const metadataModule = await import("../../src/metadata.js");
          const finish = metadataModule.finishTelegramAllocation;
          const crash = vi
            .spyOn(metadataModule, "finishTelegramAllocation")
            .mockImplementationOnce(() => {
              throw new Error("crash before rejected journal retirement");
            });
          try {
            readTelegramReplyTargetMock.mockReturnValue({
              ...readTelegramReplyTargetMock(),
              messageThreadId: undefined,
            });
            await service.writeTaskStatus("api-1", consentDeclaration);
            vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
              Response.json({ ok: false, parameters: { retry_after: 120 } }, { status: 429 }),
            );
            createTelegramTopicMock.mockImplementation(telegramTransport.createTelegramTopic);
            await (
              await consentNotice(service)
            )();
            const proof = readTelegramConsentRetries(TEST_DATA_DIR, "api-1")[0];
            expect(metadataModule.readTelegramAllocation(TEST_DATA_DIR, "api-1")).toMatchObject({
              phase: "creating",
              attemptId: proof?.allocationAttemptId,
            });
            crash.mockImplementation(finish);
            service.dispose();
            await service.settleBackgroundSpawns();
            service = await createService();
            if (change === "challenge") {
              const original = readInterfaceConsentMock() as InterfaceConsent;
              replaceConsentChallenge({
                ...original,
                challenge: "replacement-challenge",
                generation: original.generation + 1,
              });
            }
            if (change === "credential")
              requireApiProject(service.config).sources.agentChat = {
                ...telegramSource,
                token: "rotated",
              };
            vi.setSystemTime(Date.now() + 120_000);
            createTelegramTopicMock.mockResolvedValue(55);
            await (
              await consentNotice(service)
            )();
            expect(createTelegramTopicMock).toHaveBeenCalledTimes(2);
            expect(sendTelegramReplyMock).toHaveBeenCalledOnce();
            expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual(
              change === "unchanged" ? [] : [proof],
            );
            expect(metadataModule.readTelegramAllocation(TEST_DATA_DIR, "api-1")).toBeNull();
          } finally {
            service.dispose();
            await service.settleBackgroundSpawns();
          }
        },
      );

      it.each(["photo", "chunks", "unknown", "keyboard", "clicked", "moved"] as const)(
        "commits an ordinary offer at capacity only after keyboard acceptance outcome=%s",
        async (outcome) => {
          const service = await telegramService();
          try {
            const actual = await vi.importActual<typeof metadata>("../../src/metadata.js");
            writeTelegramOfferMock.mockImplementation(actual.writeTelegramOffer);
            const live = Array.from({ length: 1000 }, (_, index) => unrelatedOffer(String(index)));
            actual.writeTelegramOffer(TEST_DATA_DIR, "api", "agentChat", live);
            const newer = { ...unrelatedOffer("newer"), sessionId: "api-later" };
            const fetch = vi
              .spyOn(globalThis, "fetch")
              .mockRejectedValue(new Error("unexpected request"))
              .mockImplementationOnce(async () => {
                const offered = writeTelegramOfferMock.mock.calls[0]?.[3] ?? [];
                if (outcome === "photo" || outcome === "chunks") {
                  expect(writeTelegramOfferMock).not.toHaveBeenCalled();
                  expect(actual.readTelegramChoices(TEST_DATA_DIR, "api", "agentChat")).toEqual(
                    live,
                  );
                } else {
                  expect(writeTelegramOfferMock).toHaveBeenCalledOnce();
                  expect(writeTelegramOfferMock.mock.calls[0]?.[0]).toBe(TEST_DATA_DIR);
                  expect(writeTelegramOfferMock.mock.calls[0]?.[4]).toBe(true);
                  expect(actual.readTelegramChoices(TEST_DATA_DIR, "api", "agentChat")).toEqual([
                    ...live,
                    ...offered,
                  ]);
                }
                if (outcome === "unknown") throw new Error("reply accepted; response lost");
                if (outcome === "photo" || outcome === "chunks")
                  recordTelegramConsentRetry(TEST_DATA_DIR, {
                    kind: "delivery",
                    sessionId: "api-1",
                    requestId: "concurrent-consent",
                    route: {
                      projectId: "api",
                      sourceId: "agentChat",
                      chatId: -1001,
                      credentialHash: createHash("sha256")
                        .update(telegramSource.token)
                        .digest("hex"),
                      provenance: "retained",
                    },
                    retryAt: Date.now() + 120_000,
                  });
                if (outcome === "clicked") {
                  const first = offered[0];
                  if (!first) throw new Error("missing captured offer fixture");
                  expect(
                    actual.takeTelegramChoice(
                      TEST_DATA_DIR,
                      "api",
                      "agentChat",
                      first.token,
                      first.chatId,
                    ),
                  ).toEqual(first);
                  actual.writeTelegramOffer(TEST_DATA_DIR, "api", "agentChat", [newer], true);
                }
                if (outcome === "moved")
                  requireApiProject(service.config).sources.agentChat = {
                    ...telegramSource,
                    chatId: -2002,
                  };
                return Response.json({ ok: true, result: { message_id: 55 } });
              });
            await useRealTelegramReplies();
            const posting = service.replyToSource("api-1", {
              message: outcome === "chunks" ? "x".repeat(9000) : "ordinary reply",
              buttons: [
                { text: "Yes", value: "yes" },
                { text: "No", value: "no" },
              ],
              ...(outcome === "photo"
                ? { images: [{ name: "a.png", data: png(10, 10).toString("base64") }] }
                : {}),
            });
            if (outcome === "photo" || outcome === "chunks")
              await expect(posting).rejects.toMatchObject({
                message: expect.stringContaining("nothing resent: Telegram Retry-After"),
                messageIds: [55],
              });
            else if (outcome === "unknown") await expect(posting).rejects.toThrow("response lost");
            else await expect(posting).resolves.toMatchObject({ ok: true });
            const offered = writeTelegramOfferMock.mock.calls[0]?.[3] ?? [];
            const stored = actual.readTelegramChoices(TEST_DATA_DIR, "api", "agentChat");
            if (outcome === "keyboard" || outcome === "moved")
              expect(stored).toEqual([...live.slice(2), ...offered]);
            else if (outcome === "clicked") expect(stored).toEqual([...live, newer]);
            else expect(stored).toEqual([...live, ...offered]);
            if (outcome === "moved") expect(recordTelegramMessagesMock).not.toHaveBeenCalled();
            if (outcome === "photo" || outcome === "chunks")
              expect(writeTelegramOfferMock).not.toHaveBeenCalled();
            else expect(writeTelegramOfferMock).toHaveBeenCalledOnce();
            expect(fetch).toHaveBeenCalledOnce();
            await service.settleBackgroundSpawns();
            expect(fetch).toHaveBeenCalledOnce();
            expect(actual.readTelegramChoices(TEST_DATA_DIR, "api", "agentChat")).toEqual(stored);
          } finally {
            service.dispose();
            await service.settleBackgroundSpawns();
          }
        },
      );

      it("retires only the staged ordinary offer across repeated whole-notice rate limits", async () => {
        const service = await telegramService();
        try {
          const actual = await vi.importActual<typeof metadata>("../../src/metadata.js");
          writeTelegramOfferMock.mockImplementation(actual.writeTelegramOffer);
          const live = Array.from({ length: 1000 }, (_, index) => unrelatedOffer(String(index)));
          const newer = { ...unrelatedOffer("newer"), sessionId: "api-later" };
          actual.writeTelegramOffer(TEST_DATA_DIR, "api", "agentChat", live);
          let newerWritten = false;
          const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
            if (!newerWritten) {
              actual.writeTelegramOffer(TEST_DATA_DIR, "api", "agentChat", [newer], true);
              newerWritten = true;
            }
            return Response.json({ ok: false, parameters: { retry_after: 0 } }, { status: 429 });
          });
          await useRealTelegramReplies();
          for (let attempt = 0; attempt < 3; attempt += 1) {
            const before = fetch.mock.calls.length;
            const posting = service.replyToSource("api-1", {
              message: "ordinary reply",
              buttons: [{ text: "Yes", value: "yes" }],
            });
            const assertion = expect(posting).rejects.toMatchObject({ retryAfterMs: 0 });
            await vi.advanceTimersByTimeAsync(10);
            await assertion;
            expect(fetch.mock.calls.length - before).toBe(3);
            expect(writeTelegramOfferMock).toHaveBeenCalledTimes(attempt + 1);
            expect(actual.readTelegramChoices(TEST_DATA_DIR, "api", "agentChat")).toEqual([
              ...live,
              newer,
            ]);
          }
          expect(
            new Set(writeTelegramOfferMock.mock.calls.map((call) => call[3][0]?.offerId)).size,
          ).toBe(3);
          expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual([]);
        } finally {
          service.dispose();
          await service.settleBackgroundSpawns();
        }
      });

      it.each(["unknown", "429", "403"] as const)(
        "settles only the ordinary keyboard after photo progress and keyboard %s",
        async (failure) => {
          const service = await telegramService();
          try {
            const actual = await vi.importActual<typeof metadata>("../../src/metadata.js");
            writeTelegramOfferMock.mockImplementation(actual.writeTelegramOffer);
            const live = Array.from({ length: 1000 }, (_, index) => unrelatedOffer(String(index)));
            actual.writeTelegramOffer(TEST_DATA_DIR, "api", "agentChat", live);
            const fetch = vi
              .spyOn(globalThis, "fetch")
              .mockImplementation(async () => {
                expect(writeTelegramOfferMock).toHaveBeenCalledOnce();
                if (failure === "unknown") throw new Error("keyboard outcome unknown");
                return Response.json(
                  { ok: false, parameters: { retry_after: 0 } },
                  { status: failure === "403" ? 403 : 429 },
                );
              })
              .mockImplementationOnce(async () => {
                expect(writeTelegramOfferMock).not.toHaveBeenCalled();
                return Response.json({ ok: true, result: { message_id: 55 } });
              });
            await useRealTelegramReplies();
            const transport = await vi.importActual<typeof telegramSourceStateModule>(
              "../../src/telegram-source-state.js",
            );
            const errors = await import("../../src/telegram-reply-error.js");
            const producer = sendTelegramReplyMock.getMockImplementation();
            if (!producer) throw new Error("missing real reply fixture");
            let produced: unknown;
            sendTelegramReplyMock.mockImplementation((source, target, text, options) =>
              producer(source, target, text, options).catch((error: unknown) => {
                produced = error;
                throw error;
              }),
            );
            const posting = service.replyToSource("api-1", {
              message: "ordinary reply",
              buttons: [{ text: "Yes", value: "yes" }],
              images: [{ name: "a.png", data: png(10, 10).toString("base64") }],
            });
            const observed = posting.catch((error: unknown) => error);
            await vi.advanceTimersByTimeAsync(10);
            const error = await observed;
            expect(error).toBe(produced);
            expect(error).toBeInstanceOf(transport.TelegramReplyPartialError);
            expect(error).not.toBeInstanceOf(errors.TelegramReplyRateLimitError);
            expect(error).toMatchObject({ messageIds: [55] });
            if (!(error instanceof Error)) throw new Error("missing partial failure");
            if (failure !== "unknown")
              expect(error.cause).toBeInstanceOf(errors.TelegramReplyKeyboardRejectedError);
            else expect(error.cause).not.toBeInstanceOf(errors.TelegramReplyKeyboardRejectedError);
            expect(fetch).toHaveBeenCalledTimes(failure === "429" ? 4 : 2);
            const offered = writeTelegramOfferMock.mock.calls[0]?.[3] as TelegramChoice[];
            expect(actual.readTelegramChoices(TEST_DATA_DIR, "api", "agentChat")).toEqual(
              failure !== "unknown" ? live : [...live, ...offered],
            );
            expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual([]);
            expect(readTelegramReplyTargetMock().attemptedNotices).toBeUndefined();
            const calls = fetch.mock.calls.length;
            await service.settleBackgroundSpawns();
            expect(fetch).toHaveBeenCalledTimes(calls);
          } finally {
            service.dispose();
            await service.settleBackgroundSpawns();
          }
        },
      );

      it.each(["edit", "HTML"] as const)(
        "retires only its rejected ordinary keyboard when %s fallback loses authority before HTTP",
        async (kind) => {
          const service = await telegramService();
          try {
            const actual = await vi.importActual<typeof metadata>("../../src/metadata.js");
            const errors = await import("../../src/telegram-reply-error.js");
            writeTelegramOfferMock.mockImplementation(actual.writeTelegramOffer);
            if (kind === "edit")
              readTelegramReplyTargetMock.mockReturnValue({
                ...readTelegramReplyTargetMock(),
                statusMessageId: 77,
              });
            const live = [unrelatedOffer("live")];
            const newer = { ...unrelatedOffer("newer"), sessionId: "api-later" };
            actual.writeTelegramOffer(TEST_DATA_DIR, "api", "agentChat", live);
            const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
              if (init?.body instanceof FormData)
                return Response.json({ ok: true, result: { message_id: 55 } });
              actual.writeTelegramOffer(TEST_DATA_DIR, "api", "agentChat", [newer], true);
              requireApiProject(service.config).sources.agentChat = {
                ...telegramSource,
                token: "rotated",
              };
              return Response.json(
                {
                  ok: false,
                  description: kind === "edit" ? "edit refused" : "can't parse entities",
                },
                { status: kind === "edit" ? 403 : 400 },
              );
            });
            await useRealTelegramReplies();
            const transport = await vi.importActual<typeof telegramSourceStateModule>(
              "../../src/telegram-source-state.js",
            );
            const producer = sendTelegramReplyMock.getMockImplementation();
            if (!producer) throw new Error("missing real reply fixture");
            let produced: unknown;
            sendTelegramReplyMock.mockImplementation((source, target, text, options) =>
              producer(source, target, text, options).catch((error: unknown) => {
                produced = error;
                throw error;
              }),
            );
            const error: unknown = await service
              .replyToSource("api-1", {
                message: "ordinary reply",
                buttons: [{ text: "Yes", value: "yes" }],
                ...(kind === "HTML"
                  ? { images: [{ name: "a.png", data: png(10, 10).toString("base64") }] }
                  : {}),
              })
              .catch((failure: unknown) => failure);
            expect(error).toBe(produced);
            if (kind === "edit")
              expect(error).toBeInstanceOf(errors.TelegramReplyKeyboardRejectedError);
            else {
              expect(error).toBeInstanceOf(transport.TelegramReplyPartialError);
              expect(error).toMatchObject({
                messageIds: [55],
                cause: expect.any(errors.TelegramReplyKeyboardRejectedError),
              });
            }
            expect(error).not.toBeInstanceOf(errors.TelegramReplyRateLimitError);
            expect(actual.readTelegramChoices(TEST_DATA_DIR, "api", "agentChat")).toEqual([
              ...live,
              newer,
            ]);
            expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual([]);
            expect(readTelegramReplyTargetMock().attemptedNotices).toBeUndefined();
            expect(fetch).toHaveBeenCalledTimes(kind === "edit" ? 1 : 2);
            await service.settleBackgroundSpawns();
            expect(fetch).toHaveBeenCalledTimes(kind === "edit" ? 1 : 2);
          } finally {
            service.dispose();
            await service.settleBackgroundSpawns();
          }
        },
      );

      it("retires a rejected consent keyboard when its parse fallback loses authority before HTTP", async () => {
        allowConsent();
        const dir = await useRealArtifacts();
        writeFileSync(join(dir, "a.png"), png(10, 10));
        const service = await telegramService();
        try {
          const actual = await vi.importActual<typeof metadata>("../../src/metadata.js");
          const errors = await import("../../src/telegram-reply-error.js");
          writeTelegramOfferMock.mockImplementation(actual.writeTelegramOffer);
          const live = [unrelatedOffer("live")];
          actual.writeTelegramOffer(TEST_DATA_DIR, "api", "agentChat", live);
          await service.writeTaskStatus("api-1", {
            ...consentDeclaration,
            questions: [{ ...consentQuestion, images: ["a.png"] }],
          });
          const challenge = readInterfaceConsentMock().challenge;
          const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
            if (init?.body instanceof FormData)
              return Response.json({ ok: true, result: { message_id: 55 } });
            requireApiProject(service.config).sources.agentChat = {
              ...telegramSource,
              token: "rotated",
            };
            return Response.json(
              { ok: false, description: "can't parse entities" },
              { status: 400 },
            );
          });
          await useRealTelegramReplies();
          const producer = sendTelegramReplyMock.getMockImplementation();
          if (!producer) throw new Error("missing real reply fixture");
          let produced: unknown;
          sendTelegramReplyMock.mockImplementation((source, target, text, options) =>
            producer(source, target, text, options).catch((error: unknown) => {
              produced = error;
              throw error;
            }),
          );
          const transport = await vi.importActual<typeof telegramSourceStateModule>(
            "../../src/telegram-source-state.js",
          );
          const notify = await consentNotice(service);
          await notify();
          expect(produced).toBeInstanceOf(transport.TelegramReplyPartialError);
          expect(produced).toMatchObject({
            messageIds: [55],
            cause: expect.any(errors.TelegramReplyKeyboardRejectedError),
          });
          expect(produced).not.toBeInstanceOf(errors.TelegramReplyRateLimitError);
          expect(actual.readTelegramChoices(TEST_DATA_DIR, "api", "agentChat")).toEqual(live);
          expect(readTelegramReplyTargetMock().attemptedNotices).toEqual([
            { kind: "consent", id: challenge },
          ]);
          expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual([]);
          expect(fetch).toHaveBeenCalledTimes(2);
          await notify();
          expect(fetch).toHaveBeenCalledTimes(2);
          expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual([]);
          expect(readTelegramReplyTargetMock().attemptedNotices).toEqual([
            { kind: "consent", id: challenge },
          ]);
        } finally {
          service.dispose();
          await service.settleBackgroundSpawns();
        }
      });

      it.each([
        [429, true],
        [403, true],
        [429, false],
      ] as const)(
        "retires only rejected consent keyboard choices without granting replay status %s photo %s",
        async (status, withPhoto) => {
          allowConsent();
          const dir = await useRealArtifacts();
          writeFileSync(join(dir, "a.png"), png(10, 10));
          const service = await telegramService();
          try {
            const actual = await vi.importActual<typeof metadata>("../../src/metadata.js");
            const errors = await import("../../src/telegram-reply-error.js");
            writeTelegramOfferMock.mockImplementation(actual.writeTelegramOffer);
            const live = [unrelatedOffer("live")];
            actual.writeTelegramOffer(TEST_DATA_DIR, "api", "agentChat", live);
            await service.writeTaskStatus("api-1", {
              ...consentDeclaration,
              questions: [{ ...consentQuestion, ...(withPhoto ? { images: ["a.png"] } : {}) }],
            });
            const challenge = readInterfaceConsentMock().challenge;
            const fetch = vi
              .spyOn(globalThis, "fetch")
              .mockImplementation(async (_input, init) =>
                init?.body instanceof FormData
                  ? Response.json({ ok: true, result: { message_id: 55 } })
                  : Response.json(
                      { ok: false, ...(withPhoto ? { parameters: { retry_after: 0 } } : {}) },
                      { status },
                    ),
              );
            await useRealTelegramReplies();
            const transport = await vi.importActual<typeof telegramSourceStateModule>(
              "../../src/telegram-source-state.js",
            );
            const producer = sendTelegramReplyMock.getMockImplementation();
            if (!producer) throw new Error("missing real reply fixture");
            let produced: unknown;
            sendTelegramReplyMock.mockImplementation((source, target, text, options) =>
              producer(source, target, text, options).catch((error: unknown) => {
                produced = error;
                throw error;
              }),
            );
            const notify = await consentNotice(service);
            const posting = notify();
            await vi.advanceTimersByTimeAsync(10);
            await posting;
            expect(produced).toBeInstanceOf(
              withPhoto
                ? transport.TelegramReplyPartialError
                : errors.TelegramReplyKeyboardRejectedError,
            );
            expect(produced).not.toBeInstanceOf(errors.TelegramReplyRateLimitError);
            if (withPhoto)
              expect(produced).toMatchObject({
                messageIds: [55],
                cause: expect.any(errors.TelegramReplyKeyboardRejectedError),
              });
            expect(actual.readTelegramChoices(TEST_DATA_DIR, "api", "agentChat")).toEqual(live);
            expect(readTelegramReplyTargetMock().attemptedNotices).toEqual([
              { kind: "consent", id: challenge },
            ]);
            expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual([]);
            const expectedCalls = withPhoto ? (status === 429 ? 4 : 2) : 1;
            expect(fetch).toHaveBeenCalledTimes(expectedCalls);
            await notify();
            await notify();
            expect(fetch).toHaveBeenCalledTimes(expectedCalls);
            expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual([]);
            expect(readTelegramReplyTargetMock().attemptedNotices).toEqual([
              { kind: "consent", id: challenge },
            ]);
          } finally {
            service.dispose();
            await service.settleBackgroundSpawns();
          }
        },
      );

      it.each(["missing", "invalid"] as const)(
        "retires only the zero-progress ordinary keyboard with %s Retry-After",
        async (delay) => {
          const service = await telegramService();
          try {
            const actual = await vi.importActual<typeof metadata>("../../src/metadata.js");
            const errors = await import("../../src/telegram-reply-error.js");
            writeTelegramOfferMock.mockImplementation(actual.writeTelegramOffer);
            const live = [unrelatedOffer("live")];
            const newer = { ...unrelatedOffer("newer"), sessionId: "api-later" };
            actual.writeTelegramOffer(TEST_DATA_DIR, "api", "agentChat", live);
            const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
              actual.writeTelegramOffer(TEST_DATA_DIR, "api", "agentChat", [newer], true);
              return Response.json(
                {
                  ok: false,
                  description: "keyboard refused",
                  ...(delay === "invalid" ? { parameters: { retry_after: "invalid" } } : {}),
                },
                { status: 429 },
              );
            });
            await useRealTelegramReplies();
            const error: unknown = await service
              .replyToSource("api-1", {
                message: "ordinary reply",
                buttons: [{ text: "Yes", value: "yes" }],
              })
              .catch((failure: unknown) => failure);
            expect(error).toBeInstanceOf(errors.TelegramReplyKeyboardRejectedError);
            expect(error).not.toBeInstanceOf(errors.TelegramReplyRateLimitError);
            expect(error).toMatchObject({
              message: expect.stringContaining("keyboard refused"),
              cause: expect.any(Error),
            });
            expect(actual.readTelegramChoices(TEST_DATA_DIR, "api", "agentChat")).toEqual([
              ...live,
              newer,
            ]);
            expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual([]);
            expect(readTelegramReplyTargetMock().attemptedNotices).toBeUndefined();
            expect(fetch).toHaveBeenCalledOnce();
            await service.settleBackgroundSpawns();
            expect(fetch).toHaveBeenCalledOnce();
          } finally {
            service.dispose();
            await service.settleBackgroundSpawns();
          }
        },
      );

      it.each(["photo", "chunks"] as const)(
        "retires repeated keyboard rejections after accepted %s without retrying the partial reply",
        async (kind) => {
          const service = await telegramService();
          try {
            const actual = await vi.importActual<typeof metadata>("../../src/metadata.js");
            const transport = await vi.importActual<typeof telegramSourceStateModule>(
              "../../src/telegram-source-state.js",
            );
            const errors = await import("../../src/telegram-reply-error.js");
            writeTelegramOfferMock.mockImplementation(actual.writeTelegramOffer);
            const live = Array.from({ length: 1000 }, (_, index) => unrelatedOffer(String(index)));
            const newer = { ...unrelatedOffer("newer"), sessionId: "api-later" };
            actual.writeTelegramOffer(TEST_DATA_DIR, "api", "agentChat", live);
            let newerWritten = false;
            let accepted: number[] = [];
            let id = 54;
            const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
              if (typeof init?.body === "string" && init.body.includes('"reply_markup"')) {
                if (!newerWritten) {
                  actual.writeTelegramOffer(TEST_DATA_DIR, "api", "agentChat", [newer], true);
                  newerWritten = true;
                }
                return Response.json(
                  { ok: false, parameters: { retry_after: 0 } },
                  { status: 429 },
                );
              }
              accepted.push(++id);
              return Response.json({ ok: true, result: { message_id: id } });
            });
            await useRealTelegramReplies();
            for (let attempt = 0; attempt < 3; attempt += 1) {
              accepted = [];
              const before = fetch.mock.calls.length;
              const observed = service
                .replyToSource("api-1", {
                  message: kind === "chunks" ? "x".repeat(9000) : "ordinary reply",
                  buttons: [{ text: "Yes", value: "yes" }],
                  ...(kind === "photo"
                    ? { images: [{ name: "a.png", data: png(10, 10).toString("base64") }] }
                    : {}),
                })
                .catch((error: unknown) => error);
              await vi.advanceTimersByTimeAsync(10);
              const error = await observed;
              expect(error).toBeInstanceOf(transport.TelegramReplyPartialError);
              expect(error).not.toBeInstanceOf(errors.TelegramReplyRateLimitError);
              expect(error).toMatchObject({
                messageIds: accepted,
                cause: expect.any(errors.TelegramReplyKeyboardRejectedError),
              });
              expect(accepted).toHaveLength(kind === "photo" ? 1 : 2);
              expect(fetch.mock.calls.length - before).toBe(accepted.length + 3);
              expect(writeTelegramOfferMock).toHaveBeenCalledTimes(attempt + 1);
              expect(actual.readTelegramChoices(TEST_DATA_DIR, "api", "agentChat")).toEqual([
                ...live,
                newer,
              ]);
              expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual([]);
              expect(readTelegramReplyTargetMock().attemptedNotices).toBeUndefined();
            }
            const calls = fetch.mock.calls.length;
            await service.settleBackgroundSpawns();
            expect(fetch).toHaveBeenCalledTimes(calls);
          } finally {
            service.dispose();
            await service.settleBackgroundSpawns();
          }
        },
      );

      it("retires a rejected keyboard after partial progress and a later credential fence", async () => {
        const service = await telegramService();
        try {
          const actual = await vi.importActual<typeof metadata>("../../src/metadata.js");
          const errors = await import("../../src/telegram-reply-error.js");
          writeTelegramOfferMock.mockImplementation(actual.writeTelegramOffer);
          const live = [unrelatedOffer("live")];
          actual.writeTelegramOffer(TEST_DATA_DIR, "api", "agentChat", live);
          const fetch = vi
            .spyOn(globalThis, "fetch")
            .mockRejectedValue(new Error("unexpected request"))
            .mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 55 } }))
            .mockImplementationOnce(async () => {
              requireApiProject(service.config).sources.agentChat = {
                ...telegramSource,
                token: "rotated",
              };
              return Response.json({ ok: false, parameters: { retry_after: 1 } }, { status: 429 });
            });
          await useRealTelegramReplies();
          const observed = service
            .replyToSource("api-1", {
              message: "ordinary reply",
              buttons: [{ text: "Yes", value: "yes" }],
              images: [{ name: "a.png", data: png(10, 10).toString("base64") }],
            })
            .catch((error: unknown) => error);
          await vi.advanceTimersByTimeAsync(1000);
          expect(await observed).toMatchObject({
            messageIds: [55],
            cause: expect.any(errors.TelegramReplyKeyboardRejectedError),
          });
          expect(await observed).not.toBeInstanceOf(errors.TelegramReplyRateLimitError);
          expect(fetch).toHaveBeenCalledTimes(2);
          expect(actual.readTelegramChoices(TEST_DATA_DIR, "api", "agentChat")).toEqual(live);
          expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual([]);
          expect(readTelegramReplyTargetMock().attemptedNotices).toBeUndefined();
          await service.settleBackgroundSpawns();
          expect(fetch).toHaveBeenCalledTimes(2);
        } finally {
          service.dispose();
          await service.settleBackgroundSpawns();
        }
      });

      it("commits an accepted ordinary keyboard when later placeholder cleanup is unknown", async () => {
        const service = await telegramService();
        try {
          const actual = await vi.importActual<typeof metadata>("../../src/metadata.js");
          writeTelegramOfferMock.mockImplementation(actual.writeTelegramOffer);
          readTelegramReplyTargetMock.mockReturnValue({
            ...readTelegramReplyTargetMock(),
            statusMessageId: 77,
          });
          const live = Array.from({ length: 1000 }, (_, index) => unrelatedOffer(String(index)));
          actual.writeTelegramOffer(TEST_DATA_DIR, "api", "agentChat", live);
          let id = 54;
          const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
            if (String(input).endsWith("/deleteMessage")) throw new Error("cleanup response lost");
            return Response.json({ ok: true, result: { message_id: ++id } });
          });
          await useRealTelegramReplies();
          await expect(
            service.replyToSource("api-1", {
              message: "ordinary reply",
              buttons: [
                { text: "Yes", value: "yes" },
                { text: "No", value: "no" },
              ],
              images: [{ name: "a.png", data: png(10, 10).toString("base64") }],
            }),
          ).resolves.toMatchObject({ ok: true });
          const offered = writeTelegramOfferMock.mock.calls[0]?.[3] as TelegramChoice[];
          expect(actual.readTelegramChoices(TEST_DATA_DIR, "api", "agentChat")).toEqual([
            ...live.slice(2),
            ...offered,
          ]);
          expect(fetch).toHaveBeenCalledTimes(3);
        } finally {
          service.dispose();
          await service.settleBackgroundSpawns();
        }
      });

      it("preserves the original ordinary rate limit when exact-offer cleanup fails", async () => {
        const service = await telegramService();
        try {
          const actual = await vi.importActual<typeof metadata>("../../src/metadata.js");
          const choices = await import("../../src/metadata.js");
          writeTelegramOfferMock.mockImplementation(actual.writeTelegramOffer);
          vi.spyOn(choices, "takeTelegramChoice").mockImplementationOnce(() => {
            throw new Error("choice store unavailable");
          });
          const fetch = vi
            .spyOn(globalThis, "fetch")
            .mockImplementation(async () =>
              Response.json({ ok: false, parameters: { retry_after: 0 } }, { status: 429 }),
            );
          await useRealTelegramReplies();
          const posting = service.replyToSource("api-1", {
            message: "ordinary reply",
            buttons: [{ text: "Yes", value: "yes" }],
          });
          const assertion = expect(posting).rejects.toMatchObject({ retryAfterMs: 0 });
          await vi.advanceTimersByTimeAsync(10);
          await assertion;
          expect(fetch).toHaveBeenCalledTimes(3);
          const offered = writeTelegramOfferMock.mock.calls[0]?.[3] as TelegramChoice[];
          expect(actual.readTelegramChoices(TEST_DATA_DIR, "api", "agentChat")).toEqual(offered);
          expect(
            logSpurEventMock.mock.calls.some(([, entry]) =>
              (entry as { message?: string }).message?.includes("rejected offer retirement"),
            ),
          ).toBe(true);
        } finally {
          service.dispose();
          await service.settleBackgroundSpawns();
        }
      });

      it.each(["hold", "newer placeholder"] as const)(
        "preserves full-capacity offers and the placeholder when first admission sees %s",
        async (change) => {
          const service = await telegramService();
          try {
            readTelegramReplyTargetMock.mockReturnValue({
              ...readTelegramReplyTargetMock(),
              statusMessageId: 77,
            });
            const actual = await vi.importActual<typeof metadata>("../../src/metadata.js");
            writeTelegramOfferMock.mockImplementation(actual.writeTelegramOffer);
            const live = Array.from({ length: 1000 }, (_, index) => unrelatedOffer(String(index)));
            actual.writeTelegramOffer(TEST_DATA_DIR, "api", "agentChat", live);
            const internals = service as unknown as {
              enrich(session: SessionRecord): Promise<SessionView>;
            };
            const enrich = internals.enrich.bind(internals);
            vi.spyOn(internals, "enrich").mockImplementationOnce(async (record) => {
              const view = await enrich(record);
              if (change === "hold")
                recordTelegramConsentRetry(TEST_DATA_DIR, {
                  kind: "delivery",
                  sessionId: "api-1",
                  requestId: "concurrent-consent",
                  route: {
                    projectId: "api",
                    sourceId: "agentChat",
                    chatId: -1001,
                    credentialHash: createHash("sha256").update(telegramSource.token).digest("hex"),
                    provenance: "retained",
                  },
                  retryAt: Date.now() + 120_000,
                });
              else
                readTelegramReplyTargetMock.mockReturnValue({
                  ...readTelegramReplyTargetMock(),
                  statusMessageId: 88,
                });
              return view;
            });
            const fetch = vi
              .spyOn(globalThis, "fetch")
              .mockResolvedValue(Response.json({ ok: true, result: { message_id: 77 } }));
            await useRealTelegramReplies();
            const reply = () =>
              service.replyToSource("api-1", {
                message: "ordinary reply",
                buttons: [
                  { text: "Yes", value: "yes" },
                  { text: "No", value: "no" },
                ],
              });
            await expect(reply()).rejects.toThrow(
              change === "hold" ? "Retry-After" : "placeholder changed",
            );
            expect(fetch).not.toHaveBeenCalled();
            expect(writeTelegramOfferMock).not.toHaveBeenCalled();
            expect(actual.readTelegramChoices(TEST_DATA_DIR, "api", "agentChat")).toEqual(live);
            expect(readTelegramReplyTargetMock().statusMessageId).toBe(change === "hold" ? 77 : 88);
            if (change === "hold") {
              vi.setSystemTime(Date.now() + 120_000);
              await expect(reply()).resolves.toMatchObject({ ok: true });
              expect(fetch).toHaveBeenCalledOnce();
              expect(fetch.mock.calls[0]?.[0]).toContain("/editMessageText");
              expect(writeTelegramOfferMock).toHaveBeenCalledOnce();
            }
          } finally {
            service.dispose();
            await service.settleBackgroundSpawns();
          }
        },
      );

      it("leaves ordinary reply preparation untouched when a queued first admission is shut down", async () => {
        const service = await telegramService();
        let release: () => void = () => {};
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        let locked: () => void = () => {};
        const acquired = new Promise<void>((resolve) => {
          locked = resolve;
        });
        let blocking: Promise<void> | undefined;
        let posting: Promise<unknown> | undefined;
        try {
          readTelegramReplyTargetMock.mockReturnValue({
            ...readTelegramReplyTargetMock(),
            statusMessageId: 77,
          });
          const actual = await vi.importActual<typeof metadata>("../../src/metadata.js");
          writeTelegramOfferMock.mockImplementation(actual.writeTelegramOffer);
          const live = [unrelatedOffer("live")];
          actual.writeTelegramOffer(TEST_DATA_DIR, "api", "agentChat", live);
          await useRealTelegramReplies();
          const realReply = sendTelegramReplyMock.getMockImplementation();
          if (!realReply) throw new Error("missing real reply fixture");
          const internals = service as unknown as {
            withWorkspaceLifecycleLocks<T>(id: string, task: () => Promise<T>): Promise<T>;
          };
          sendTelegramReplyMock.mockImplementationOnce((source, target, text, options) => {
            blocking = internals.withWorkspaceLifecycleLocks("api-1", async () => {
              locked();
              await held;
            });
            return realReply(source, target, text, options);
          });
          const fetch = vi
            .spyOn(globalThis, "fetch")
            .mockRejectedValue(new Error("unexpected request"));
          posting = service
            .replyToSource("api-1", {
              message: "ordinary reply",
              buttons: [{ text: "Yes", value: "yes" }],
            })
            .catch((error: unknown) => error);
          await acquired;
          service.dispose();
          release();
          await blocking;
          expect(await posting).toMatchObject({
            message: "Telegram conversation changed before reply",
          });
          expect(fetch).not.toHaveBeenCalled();
          expect(writeTelegramOfferMock).not.toHaveBeenCalled();
          expect(actual.readTelegramChoices(TEST_DATA_DIR, "api", "agentChat")).toEqual(live);
          expect(readTelegramReplyTargetMock().statusMessageId).toBe(77);
        } finally {
          release();
          service.dispose();
          await blocking;
          await posting;
          await service.settleBackgroundSpawns();
        }
      });

      it.each(["chunks", "photo", "unknown"] as const)(
        "prepares ordinary reply custody once across %s transport",
        async (kind) => {
          const service = await telegramService();
          try {
            const actual = await vi.importActual<typeof metadata>("../../src/metadata.js");
            writeTelegramOfferMock.mockImplementation(actual.writeTelegramOffer);
            let id = 55;
            const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
              if (typeof init?.body === "string" && init.body.includes('"reply_markup"'))
                expect(writeTelegramOfferMock).toHaveBeenCalledOnce();
              else expect(writeTelegramOfferMock).not.toHaveBeenCalled();
              if (kind === "unknown") throw new Error("reply accepted; response lost");
              return Response.json({ ok: true, result: { message_id: ++id } });
            });
            await useRealTelegramReplies();
            const posting = service.replyToSource("api-1", {
              message: kind === "chunks" ? "x".repeat(9000) : "ordinary reply",
              buttons: [
                { text: "Yes", value: "yes" },
                { text: "No", value: "no" },
              ],
              ...(kind === "photo"
                ? { images: [{ name: "a.png", data: png(10, 10).toString("base64") }] }
                : {}),
            });
            if (kind === "unknown") await expect(posting).rejects.toThrow("response lost");
            else {
              await expect(posting).resolves.toMatchObject({ ok: true });
              expect(fetch.mock.calls.length).toBeGreaterThan(1);
            }
            expect(writeTelegramOfferMock).toHaveBeenCalledOnce();
            const offered = writeTelegramOfferMock.mock.calls[0]?.[3] as TelegramChoice[];
            expect(actual.readTelegramChoices(TEST_DATA_DIR, "api", "agentChat")).toEqual(offered);
            const markup: TelegramInlineButton[] | undefined =
              sendTelegramReplyMock.mock.calls[0]?.[3]?.buttons;
            expect(markup?.map((button) => button.callbackData.split(":").at(-1))).toEqual(
              offered.map((choice) => choice.token),
            );
            const calls = fetch.mock.calls.length;
            await service.settleBackgroundSpawns();
            expect(fetch).toHaveBeenCalledTimes(calls);
            expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual([]);
          } finally {
            service.dispose();
            await service.settleBackgroundSpawns();
          }
        },
      );

      it.each(["active", "expired", "other credential", "rotated credential"] as const)(
        "checks an ordinary reply's %s deadline after enrichment before HTTP",
        async (change) => {
          const service = await telegramService();
          try {
            const internals = service as unknown as {
              enrich(session: SessionRecord): Promise<SessionView>;
            };
            const enrich = internals.enrich.bind(internals);
            vi.spyOn(internals, "enrich").mockImplementationOnce(async (record) => {
              const view = await enrich(record);
              recordTelegramConsentRetry(TEST_DATA_DIR, {
                kind: "delivery",
                sessionId: "api-1",
                requestId: "concurrent-consent",
                route: {
                  projectId: "api",
                  sourceId: "agentChat",
                  chatId: -1001,
                  credentialHash: createHash("sha256")
                    .update(
                      change === "other credential" ? "different-token" : telegramSource.token,
                    )
                    .digest("hex"),
                  provenance: "retained",
                },
                retryAt: Date.now() + (change === "expired" ? 0 : 120_000),
              });
              if (change === "rotated credential")
                requireApiProject(service.config).sources.agentChat = {
                  ...telegramSource,
                  token: "rotated-token",
                };
              return view;
            });
            const fetch = vi
              .spyOn(globalThis, "fetch")
              .mockResolvedValue(Response.json({ ok: true, result: { message_id: 55 } }));
            await useRealTelegramReplies();
            const reply = () => service.replyToSource("api-1", { message: "ordinary reply" });
            if (change === "active" || change === "rotated credential") {
              await expect(reply()).rejects.toThrow(
                change === "active" ? "retry in 120 seconds" : "conversation changed",
              );
              expect(fetch).not.toHaveBeenCalled();
              expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toHaveLength(1);
              if (change === "rotated credential")
                expect(sendTelegramReplyMock.mock.calls[0]?.[0].token).toBe(telegramSource.token);
              else {
                vi.setSystemTime(Date.now() + 120_000);
                await expect(reply()).resolves.toMatchObject({ ok: true });
                expect(fetch).toHaveBeenCalledOnce();
              }
            } else {
              await expect(reply()).resolves.toMatchObject({ ok: true });
              expect(fetch).toHaveBeenCalledOnce();
              expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toHaveLength(1);
            }
          } finally {
            service.dispose();
            await service.settleBackgroundSpawns();
          }
        },
      );

      it.each(["chunk", "photo", "placeholder"] as const)(
        "fences an ordinary reply after accepted %s progress when a new deadline appears",
        async (kind) => {
          const service = await telegramService();
          try {
            const actual = await vi.importActual<typeof metadata>("../../src/metadata.js");
            writeTelegramOfferMock.mockImplementation(actual.writeTelegramOffer);
            if (kind === "placeholder")
              readTelegramReplyTargetMock.mockReturnValue({
                ...readTelegramReplyTargetMock(),
                statusMessageId: 54,
              });
            const fetch = vi.spyOn(globalThis, "fetch").mockImplementationOnce(async () => {
              recordTelegramConsentRetry(TEST_DATA_DIR, {
                kind: "delivery",
                sessionId: "api-1",
                requestId: "concurrent-consent",
                route: {
                  projectId: "api",
                  sourceId: "agentChat",
                  chatId: -1001,
                  credentialHash: createHash("sha256").update(telegramSource.token).digest("hex"),
                  provenance: "retained",
                },
                retryAt: Date.now() + 120_000,
              });
              return Response.json({
                ok: true,
                result: { message_id: kind === "placeholder" ? 54 : 55 },
              });
            });
            await useRealTelegramReplies();
            await expect(
              service.replyToSource("api-1", {
                message: kind === "photo" ? "ordinary reply" : "x".repeat(9000),
                buttons: [{ text: "Yes", value: "yes" }],
                ...(kind === "photo"
                  ? { images: [{ name: "a.png", data: png(10, 10).toString("base64") }] }
                  : {}),
              }),
            ).rejects.toMatchObject({
              message: expect.stringContaining("nothing resent: Telegram Retry-After"),
              messageIds: [kind === "placeholder" ? 54 : 55],
            });
            expect(fetch).toHaveBeenCalledOnce();
            expect(writeTelegramOfferMock).not.toHaveBeenCalled();
            expect(actual.readTelegramChoices(TEST_DATA_DIR, "api", "agentChat")).toEqual([]);
            const proof = readTelegramConsentRetries(TEST_DATA_DIR, "api-1");
            expect(proof).toHaveLength(1);
            expect(proof[0]?.requestId).toBe("concurrent-consent");
            expect(proof[0]?.retryAt).toBe(Date.now() + 120_000);
            expect(readTelegramReplyTargetMock().attemptedNotices).toBeUndefined();
            await service.settleBackgroundSpawns();
            expect(fetch).toHaveBeenCalledOnce();
            expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual(proof);
          } finally {
            service.dispose();
            await service.settleBackgroundSpawns();
          }
        },
      );

      it.each([
        { status: 403, reusable: false },
        { status: 429, reusable: false },
        { status: 429, reusable: true },
      ] as const)(
        "recovers ordinary replies after rejected-create crash status=$status reusable=$reusable",
        async ({ status, reusable }) => {
          allowConsent();
          let service = await telegramService();
          const metadataModule = await import("../../src/metadata.js");
          const finish = metadataModule.finishTelegramAllocation;
          const crash = vi
            .spyOn(metadataModule, "finishTelegramAllocation")
            .mockImplementationOnce(() => {
              throw new Error("crash before known rejection retirement");
            });
          try {
            readTelegramReplyTargetMock.mockReturnValue({
              ...readTelegramReplyTargetMock(),
              messageThreadId: undefined,
            });
            await service.writeTaskStatus("api-1", consentDeclaration);
            const fetch = vi
              .spyOn(globalThis, "fetch")
              .mockResolvedValueOnce(
                Response.json({ ok: false, parameters: { retry_after: 120 } }, { status }),
              );
            createTelegramTopicMock.mockImplementation(telegramTransport.createTelegramTopic);
            await (
              await consentNotice(service)
            )();
            const proof = readTelegramConsentRetries(TEST_DATA_DIR, "api-1")[0];
            if (!proof) throw new Error("missing known rejection fixture");
            expect(metadataModule.readTelegramAllocation(TEST_DATA_DIR, "api-1")).toMatchObject({
              phase: "creating",
              attemptId: proof.allocationAttemptId,
            });
            crash.mockImplementation(finish);
            service.dispose();
            await service.settleBackgroundSpawns();
            const record = readSessionMock(TEST_DATA_DIR, "api-1") as SessionRecord;
            writeSessionMock(TEST_DATA_DIR, { ...record, taskStatus: undefined });
            service = await createService();
            if (reusable)
              readTelegramReplyTargetMock.mockReturnValue({
                ...readTelegramReplyTargetMock(),
                messageThreadId: 55,
              });
            const reply = () => service.replyToSource("api-1", { message: "ordinary reply" });
            const retained = [proof];
            if (status === 429) {
              retained.push(
                recordTelegramConsentRetry(TEST_DATA_DIR, {
                  kind: "delivery",
                  sessionId: "api-1",
                  requestId: "later-rejected-notice",
                  route: proof.route,
                  retryAt: Date.now() + 180_000,
                }),
              );
              await expect(reply()).rejects.toThrow("retry in 180 seconds");
              expect(metadataModule.readTelegramAllocation(TEST_DATA_DIR, "api-1")).toBeNull();
              expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual(retained);
              vi.setSystemTime(Date.now() + 119_999);
              await expect(reply()).rejects.toThrow("Retry-After");
              vi.setSystemTime(Date.now() + 1);
              await expect(reply()).rejects.toThrow("retry in 60 seconds");
              vi.setSystemTime(Date.now() + 59_999);
              await expect(reply()).rejects.toThrow("retry in 1 seconds");
              expect(createTelegramTopicMock).toHaveBeenCalledOnce();
              expect(sendTelegramReplyMock).not.toHaveBeenCalled();
              expect(fetch).toHaveBeenCalledOnce();
              vi.setSystemTime(Date.now() + 1);
            }
            createTelegramTopicMock.mockImplementationOnce(async () => {
              const next = metadataModule.readTelegramAllocation(TEST_DATA_DIR, "api-1");
              expect(next?.phase).toBe("creating");
              expect(next?.attemptId).not.toBe(proof.allocationAttemptId);
              return 55;
            });
            sendTelegramReplyMock.mockResolvedValueOnce({ messageIds: [88] });
            await expect(reply()).resolves.toMatchObject({
              ok: true,
              source: "telegram",
              messageThreadId: 55,
            });
            expect(createTelegramTopicMock).toHaveBeenCalledTimes(reusable ? 1 : 2);
            expect(sendTelegramReplyMock).toHaveBeenCalledOnce();
            expect(fetch).toHaveBeenCalledOnce();
            expect(metadataModule.readTelegramAllocation(TEST_DATA_DIR, "api-1")).toBeNull();
            expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual(retained);
          } finally {
            service.dispose();
            await service.settleBackgroundSpawns();
          }
        },
      );

      it.each(["unknown", "attempt", "route", "handoff"] as const)(
        "preserves unresolved %s allocation custody on ordinary reply after restart",
        async (change) => {
          const first = await durableRateLimitFixture("create");
          let service = first.service;
          try {
            const proof = readTelegramConsentRetries(TEST_DATA_DIR, "api-1")[0];
            if (!proof?.allocationAttemptId) throw new Error("missing known rejection fixture");
            const metadataModule = await import("../../src/metadata.js");
            const journal = {
              sessionId: "api-1",
              attemptId: change === "attempt" ? "replacement-attempt" : proof.allocationAttemptId,
              route:
                change === "route"
                  ? { ...proof.route, credentialHash: "b".repeat(64) }
                  : proof.route,
              phase: change === "unknown" ? ("unknown" as const) : ("creating" as const),
              ...(change === "handoff" ? { handoffSourceId: "api-predecessor" } : {}),
            };
            metadataModule.writeTelegramAllocation(TEST_DATA_DIR, journal);
            const record = readSessionMock(TEST_DATA_DIR, "api-1") as SessionRecord;
            writeSessionMock(TEST_DATA_DIR, { ...record, taskStatus: undefined });
            service.dispose();
            await service.settleBackgroundSpawns();
            service = await createService();
            vi.setSystemTime(Date.now() + 120_000);
            await expect(
              service.replyToSource("api-1", { message: "ordinary reply" }),
            ).rejects.toThrow(change === "handoff" ? "handoff" : "allocation outcome unknown");
            expect(metadataModule.readTelegramAllocation(TEST_DATA_DIR, "api-1")).toEqual(journal);
            expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual([proof]);
            expect(createTelegramTopicMock).toHaveBeenCalledOnce();
            expect(sendTelegramReplyMock).not.toHaveBeenCalled();
            expect(first.fetch).toHaveBeenCalledOnce();
          } finally {
            service.dispose();
            await service.settleBackgroundSpawns();
          }
        },
      );

      it("retains the exact rejected journal when server-hold storage fails", async () => {
        allowConsent();
        const service = await telegramService();
        try {
          readTelegramReplyTargetMock.mockReturnValue({
            ...readTelegramReplyTargetMock(),
            messageThreadId: undefined,
          });
          await service.writeTaskStatus("api-1", consentDeclaration);
          const persistence = await import("../../src/persisted-alerts.js");
          vi.spyOn(persistence, "writePersistedEntries").mockImplementation(() => {
            throw new Error("server hold unavailable");
          });
          const fetch = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValue(
              Response.json({ ok: false, parameters: { retry_after: 120 } }, { status: 429 }),
            );
          createTelegramTopicMock.mockImplementation(telegramTransport.createTelegramTopic);
          const notify = await consentNotice(service);
          await notify();
          const actual = await vi.importActual<typeof metadata>("../../src/metadata.js");
          const journal = actual.readTelegramAllocation(TEST_DATA_DIR, "api-1");
          expect(journal?.phase).toBe("creating");
          expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual([]);
          await notify();
          expect(actual.readTelegramAllocation(TEST_DATA_DIR, "api-1")).toEqual({
            ...journal,
            fallbackNotices: [`consent:${readInterfaceConsentMock().challenge}`],
          });
          expect(createTelegramTopicMock).toHaveBeenCalledOnce();
          expect(fetch).toHaveBeenCalledOnce();
          expect(sendTelegramReplyMock).toHaveBeenCalledOnce();
          await notify();
          expect(sendTelegramReplyMock).toHaveBeenCalledOnce();
        } finally {
          service.dispose();
          await service.settleBackgroundSpawns();
        }
      });

      it.each(["creating", "unknown"] as const)(
        "does not retire a replacement %s allocation after a definite rejection",
        async (phase) => {
          allowConsent();
          const service = await telegramService();
          try {
            readTelegramReplyTargetMock.mockReturnValue({
              ...readTelegramReplyTargetMock(),
              messageThreadId: undefined,
            });
            await service.writeTaskStatus("api-1", consentDeclaration);
            const actual = await vi.importActual<typeof metadata>("../../src/metadata.js");
            vi.spyOn(globalThis, "fetch").mockImplementationOnce(async () => {
              const journal = actual.readTelegramAllocation(TEST_DATA_DIR, "api-1");
              if (!journal) throw new Error("missing allocation fixture");
              actual.writeTelegramAllocation(TEST_DATA_DIR, {
                ...journal,
                attemptId: "replacement-attempt",
                phase,
              });
              return Response.json({ ok: false }, { status: 403 });
            });
            createTelegramTopicMock.mockImplementation(telegramTransport.createTelegramTopic);
            await (
              await consentNotice(service)
            )();
            expect(actual.readTelegramAllocation(TEST_DATA_DIR, "api-1")).toMatchObject({
              attemptId: "replacement-attempt",
              phase,
            });
            expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual([]);
          } finally {
            service.dispose();
            await service.settleBackgroundSpawns();
          }
        },
      );

      it("keeps due retry proof after a queued guard expires and recovers after restart", async () => {
        const first = await durableRateLimitFixture("delivery");
        let service = first.service;
        let release: () => void = () => {};
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        let locked: () => void = () => {};
        const acquired = new Promise<void>((resolve) => {
          locked = resolve;
        });
        let blocking: Promise<void> | undefined;
        let posting: Promise<void> | undefined;
        const unhandled = vi.fn();
        process.on("unhandledRejection", unhandled);
        try {
          vi.setSystemTime(Date.now() + 120_000);
          const proof = readTelegramConsentRetries(TEST_DATA_DIR, "api-1");
          const marker = readTelegramReplyTargetMock().attemptedNotices;
          const internals = service as unknown as {
            withWorkspaceLifecycleLocks<T>(id: string, task: () => Promise<T>): Promise<T>;
          };
          const realReply = sendTelegramReplyMock.getMockImplementation();
          if (!realReply) throw new Error("missing real reply fixture");
          sendTelegramReplyMock.mockImplementationOnce((source, target, text, options) => {
            blocking = internals.withWorkspaceLifecycleLocks("api-1", async () => {
              locked();
              await held;
            });
            return realReply(source, target, text, options);
          });
          posting = (await consentNotice(service))();
          await acquired;
          await vi.advanceTimersByTimeAsync(10_000);
          release();
          await blocking;
          await posting;
          await service.settleBackgroundSpawns();
          expect(first.fetch).toHaveBeenCalledOnce();
          expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual(proof);
          expect(readTelegramReplyTargetMock().attemptedNotices).toEqual(marker);
          expect(unhandled).not.toHaveBeenCalled();
          service.dispose();
          await service.settleBackgroundSpawns();
          service = await createService();
          await useRealTelegramReplies();
          first.fetch.mockResolvedValueOnce(
            Response.json({ ok: true, result: { message_id: 55 } }),
          );
          const notify = await consentNotice(service);
          await notify();
          expect(first.fetch).toHaveBeenCalledTimes(2);
          expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual([]);
          await notify();
          expect(first.fetch).toHaveBeenCalledTimes(2);
          expect(unhandled).not.toHaveBeenCalled();
        } finally {
          release();
          service.dispose();
          try {
            await blocking;
            await posting;
            await service.settleBackgroundSpawns();
          } finally {
            process.off("unhandledRejection", unhandled);
          }
          expect(vi.getTimerCount()).toBe(0);
        }
      });

      it.each(["request", "source", "credential", "job", "write failure"] as const)(
        "starts no HTTP when retry consumption encounters %s",
        async (change) => {
          const { service, fetch, notify } = await durableRateLimitFixture("delivery");
          try {
            vi.setSystemTime(Date.now() + 120_000);
            const persistence = await import("../../src/persisted-alerts.js");
            const write = persistence.writePersistedEntries;
            vi.spyOn(persistence, "writePersistedEntries").mockImplementation(
              (path, entries, writer) => {
                if (entries.length !== 0) return write(path, entries, writer);
                if (change === "write failure") throw new Error("proof consumption write failed");
                write(path, entries, writer);
                if (change === "request") {
                  const record = readSessionMock(TEST_DATA_DIR, "api-1") as SessionRecord;
                  writeSessionMock(TEST_DATA_DIR, { ...record, taskStatus: undefined });
                }
                if (change === "source" || change === "credential")
                  requireApiProject(service.config).sources =
                    change === "source"
                      ? {}
                      : {
                          agentChat: { ...telegramSource, token: "replacement-token" },
                        };
                if (change === "job")
                  (
                    service as unknown as { telegramConsentPosts: Map<string, Promise<void>> }
                  ).telegramConsentPosts.set("api-1", Promise.resolve());
              },
            );
            await notify();
            expect(fetch).toHaveBeenCalledOnce();
            expect(readTelegramReplyTargetMock().attemptedNotices).toEqual([
              { kind: "consent", id: readInterfaceConsentMock().challenge },
            ]);
            if (change !== "write failure")
              expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual([]);
          } finally {
            service.dispose();
            await service.settleBackgroundSpawns();
          }
        },
      );

      it("consumes one delivery permission for concurrent callers and every later text chunk", async () => {
        const { service, fetch } = await durableRateLimitFixture("delivery");
        try {
          vi.setSystemTime(Date.now() + 120_000);
          const internals = service as unknown as {
            postTelegramRequest(
              id: string,
              request: Exclude<NonNullable<SessionView["request"]>, { kind: "question" }>,
            ): Promise<void>;
          };
          const original = internals.postTelegramRequest.bind(internals);
          vi.spyOn(internals, "postTelegramRequest").mockImplementation((id, request) =>
            original(
              id,
              request.kind === "consent" ? { ...request, summary: "x".repeat(9000) } : request,
            ),
          );
          let id = 54;
          fetch
            .mockResolvedValueOnce(
              Response.json({ ok: false, parameters: { retry_after: 0 } }, { status: 429 }),
            )
            .mockImplementation(async () =>
              Response.json({ ok: true, result: { message_id: ++id } }),
            );
          const notify = await consentNotice(service);
          const posting = Promise.all([notify(), notify(), notify()]);
          await vi.advanceTimersByTimeAsync(1);
          await posting;
          expect(fetch.mock.calls.length).toBeGreaterThan(2);
          expect(sendTelegramReplyMock).toHaveBeenCalledTimes(2);
          expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual([]);
          const calls = fetch.mock.calls.length;
          await notify();
          expect(fetch).toHaveBeenCalledTimes(calls);
        } finally {
          service.dispose();
        }
      });

      it.each(["source", "write failure"] as const)(
        "starts no create HTTP when proof consumption encounters %s",
        async (change) => {
          const { service, fetch, notify } = await durableRateLimitFixture("create");
          try {
            vi.setSystemTime(Date.now() + 120_000);
            const persistence = await import("../../src/persisted-alerts.js");
            const write = persistence.writePersistedEntries;
            vi.spyOn(persistence, "writePersistedEntries").mockImplementation(
              (path, entries, writer) => {
                if (entries.length !== 0) return write(path, entries, writer);
                if (change === "write failure") throw new Error("proof consumption write failed");
                write(path, entries, writer);
                requireApiProject(service.config).sources = {};
              },
            );
            await notify();
            expect(fetch).toHaveBeenCalledOnce();
            expect(createTelegramTopicMock).toHaveBeenCalledOnce();
            const actual = await vi.importActual<typeof metadata>("../../src/metadata.js");
            const pending = actual.readTelegramAllocation(TEST_DATA_DIR, "api-1");
            expect(pending).toBeNull();
          } finally {
            service.dispose();
            await service.settleBackgroundSpawns();
          }
        },
      );

      it("never replays an unknown notice after consuming its prior rejection proof and restarting", async () => {
        const first = await durableRateLimitFixture("delivery");
        let service = first.service;
        try {
          vi.setSystemTime(Date.now() + 120_000);
          first.fetch.mockRejectedValueOnce(new Error("notice accepted; response lost"));
          await first.notify();
          expect(first.fetch).toHaveBeenCalledTimes(2);
          expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual([]);
          service.dispose();
          await service.settleBackgroundSpawns();
          service = await createService();
          await useRealTelegramReplies();
          const notify = await consentNotice(service);
          await notify();
          await notify();
          expect(first.fetch).toHaveBeenCalledTimes(2);
          expect(readTelegramReplyTargetMock().attemptedNotices).toEqual([
            { kind: "consent", id: readInterfaceConsentMock().challenge },
          ]);
        } finally {
          service.dispose();
          await service.settleBackgroundSpawns();
        }
      });

      it("starts no HTTP for duplicate semantic retry proof with different ids", async () => {
        const { service, fetch, notify } = await durableRateLimitFixture("delivery");
        try {
          const proof = readTelegramConsentRetries(TEST_DATA_DIR, "api-1")[0];
          if (!proof) throw new Error("missing retry fixture");
          writeFileSync(
            join(TEST_DATA_DIR, "telegram-consent-retries", "api-1.json"),
            JSON.stringify({
              schema: 1,
              entries: [
                proof,
                {
                  ...proof,
                  id: "duplicate-proof",
                  route: { ...proof.route, provenance: "default" },
                },
              ],
            }),
          );
          vi.setSystemTime(Date.now() + 120_000);
          await notify();
          await notify();
          expect(fetch).toHaveBeenCalledOnce();
          expect(createTelegramTopicMock).not.toHaveBeenCalled();
          expect(readTelegramReplyTargetMock().attemptedNotices).toEqual([
            { kind: "consent", id: readInterfaceConsentMock().challenge },
          ]);
        } finally {
          service.dispose();
        }
      });

      it("never retires an unrelated unknown allocation using older create rejection proof", async () => {
        const { service, notify } = await durableRateLimitFixture("create");
        try {
          const proof = readTelegramConsentRetries(TEST_DATA_DIR, "api-1")[0];
          if (!proof) throw new Error("missing retry fixture");
          const actual = await vi.importActual<typeof metadata>("../../src/metadata.js");
          actual.writeTelegramAllocation(TEST_DATA_DIR, {
            sessionId: "api-1",
            attemptId: "unrelated-unknown-create",
            phase: "creating",
            route: proof.route,
          });
          vi.setSystemTime(Date.now() + 120_000);
          await notify();
          await notify();
          expect(createTelegramTopicMock).toHaveBeenCalledOnce();
          expect(actual.readTelegramAllocation(TEST_DATA_DIR, "api-1")).toMatchObject({
            phase: "creating",
            attemptId: "unrelated-unknown-create",
          });
          expect(sendTelegramReplyMock).toHaveBeenCalledOnce();
        } finally {
          service.dispose();
        }
      });

      it.each(["request", "source", "credential", "shutdown", "job"] as const)(
        "records passive rate-limit evidence when its %s changes after HTTP admission",
        async (change) => {
          allowConsent();
          const service = await telegramService();
          let release: (response: Response) => void = () => {};
          const held = new Promise<Response>((resolve) => {
            release = resolve;
          });
          let started: () => void = () => {};
          const sending = new Promise<void>((resolve) => {
            started = resolve;
          });
          const replacement = Promise.resolve();
          try {
            await service.writeTaskStatus("api-1", consentDeclaration);
            const challenge = readInterfaceConsentMock().challenge;
            vi.spyOn(globalThis, "fetch").mockImplementationOnce(() => {
              started();
              return held;
            });
            await useRealTelegramReplies();
            const posting = (await consentNotice(service))();
            await sending;
            if (change === "request")
              await service.writeTaskStatus("api-1", {
                state: "clear",
                revision: (await service.readTaskStatus("api-1")).revision,
                agentLaunchId: "launch-a",
              });
            if (change === "source" || change === "credential")
              requireApiProject(service.config).sources = {
                agentChat: {
                  ...telegramSource,
                  ...(change === "source" ? { chatId: -2002 } : { token: "replacement-token" }),
                },
              };
            if (change === "shutdown") service.dispose();
            if (change === "job")
              (
                service as unknown as { telegramConsentPosts: Map<string, Promise<void>> }
              ).telegramConsentPosts.set("api-1", replacement);
            release(Response.json({ ok: false, parameters: { retry_after: 60 } }, { status: 429 }));
            await posting;
            expect(readTelegramReplyTargetMock().attemptedNotices).toEqual([
              { kind: "consent", id: challenge },
            ]);
            expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual([
              expect.objectContaining({
                kind: "delivery",
                requestId: challenge,
                retryAt: Date.now() + 60_000,
              }),
            ]);
            if (change === "job")
              expect(
                (
                  service as unknown as { telegramConsentPosts: Map<string, Promise<void>> }
                ).telegramConsentPosts.get("api-1"),
              ).toBe(replacement);
          } finally {
            release(Response.json({ ok: false }, { status: 429 }));
            service.dispose();
            await service.settleBackgroundSpawns();
          }
        },
      );

      it.each(["credential", "challenge"] as const)(
        "preserves late delivery rejection through restart and %s changes",
        async (change) => {
          allowConsent();
          let service = await telegramService();
          let release: (response: Response) => void = () => {};
          let started: () => void = () => {};
          const held = new Promise<Response>((resolve) => {
            release = resolve;
          });
          const sending = new Promise<void>((resolve) => {
            started = resolve;
          });
          try {
            await service.writeTaskStatus("api-1", consentDeclaration);
            const original = structuredClone(readInterfaceConsentMock()) as InterfaceConsent;
            const fetch = vi.spyOn(globalThis, "fetch").mockImplementationOnce(() => {
              started();
              return held;
            });
            await useRealTelegramReplies();
            const posting = (await consentNotice(service))();
            await sending;
            if (change === "credential")
              requireApiProject(service.config).sources.agentChat = {
                ...telegramSource,
                token: "rotated",
              };
            else
              replaceConsentChallenge({
                ...original,
                challenge: "replacement-challenge",
                generation: original.generation + 1,
              });
            release(
              Response.json({ ok: false, parameters: { retry_after: 120 } }, { status: 429 }),
            );
            await posting;
            const proof = readTelegramConsentRetries(TEST_DATA_DIR, "api-1");
            expect(proof).toEqual([
              expect.objectContaining({
                kind: "delivery",
                requestId: original.challenge,
                retryAt: Date.now() + 120_000,
              }),
            ]);
            service.dispose();
            await service.settleBackgroundSpawns();
            service = await createService();
            await useRealTelegramReplies();
            const notify = await consentNotice(service);
            if (change === "credential") {
              requireApiProject(service.config).sources.agentChat = {
                ...telegramSource,
                token: "rotated",
              };
              await notify();
              expect(fetch).toHaveBeenCalledOnce();
              expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual(proof);
              requireApiProject(service.config).sources.agentChat = telegramSource;
            }
            await notify();
            vi.setSystemTime(Date.now() + 119_999);
            await notify();
            expect(fetch).toHaveBeenCalledOnce();
            vi.setSystemTime(Date.now() + 1);
            fetch.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 55 } }));
            await notify();
            expect(fetch).toHaveBeenCalledTimes(2);
            expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual([]);
          } finally {
            release(Response.json({ ok: false }, { status: 429 }));
            service.dispose();
            await service.settleBackgroundSpawns();
          }
        },
      );

      it("prunes stale history while preserving overdue current permission without a source", async () => {
        const { service, fetch, notify } = await durableRateLimitFixture("delivery");
        try {
          const proof = readTelegramConsentRetries(TEST_DATA_DIR, "api-1")[0];
          if (!proof) throw new Error("missing retry fixture");
          recordTelegramConsentRetry(TEST_DATA_DIR, {
            ...proof,
            requestId: "stale-request",
            retryAt: Date.now() - 1,
          });
          requireApiProject(service.config).sources = {};
          vi.setSystemTime(Date.now() + 120_000);
          await notify();
          expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual([proof]);
          expect(fetch).toHaveBeenCalledOnce();
          requireApiProject(service.config).sources.agentChat = telegramSource;
          fetch.mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 55 } }));
          await notify();
          expect(fetch).toHaveBeenCalledTimes(2);
          expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual([]);
        } finally {
          service.dispose();
          await service.settleBackgroundSpawns();
        }
      });

      it.each(["unknown", "partial"] as const)(
        "keeps the durable consent attempt after %s delivery",
        async (kind) => {
          allowConsent();
          const service = await telegramService();
          try {
            await service.writeTaskStatus("api-1", consentDeclaration);
            sendTelegramReplyMock.mockRejectedValue(
              kind === "partial"
                ? new TelegramReplyPartialError("accepted photos before rejection", [11, 12])
                : new Error("accepted notice; response lost"),
            );
            const notify = await consentNotice(service);
            await notify();
            vi.setSystemTime(Date.now() + 60_000);
            await notify();
            expect(sendTelegramReplyMock).toHaveBeenCalledOnce();
            expect(readTelegramReplyTargetMock().attemptedNotices).toEqual([
              { kind: "consent", id: readInterfaceConsentMock().challenge },
            ]);
            expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual([]);
          } finally {
            service.dispose();
          }
        },
      );

      it.each(["photo", "album"] as const)(
        "releases a stalled %s job for superseding consent without replaying the old request",
        async (kind) => {
          allowConsent();
          const dir = await useRealArtifacts();
          writeFileSync(join(dir, "a.png"), png(10, 10));
          writeFileSync(join(dir, "b.png"), png(20, 10));
          const service = await telegramService();
          let release: (response: Response) => void = () => {};
          const held = new Promise<Response>((resolve) => {
            release = resolve;
          });
          let started: () => void = () => {};
          const sending = new Promise<void>((resolve) => {
            started = resolve;
          });
          try {
            await service.writeTaskStatus("api-1", {
              ...consentDeclaration,
              questions: [
                {
                  ...consentQuestion,
                  images: kind === "album" ? ["a.png", "b.png"] : ["a.png"],
                },
              ],
            });
            const oldChallenge = readInterfaceConsentMock().challenge;
            const fetch = vi
              .spyOn(globalThis, "fetch")
              .mockImplementationOnce(() => {
                started();
                return held;
              })
              .mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 55 } }));
            await useRealTelegramReplies();
            const posting = (await consentNotice(service))();
            await sending;
            await service.writeTaskStatus("api-1", {
              ...consentDeclaration,
              interfaceManifest: {
                ...consentDeclaration.interfaceManifest,
                surfaces: [
                  {
                    ...consentDeclaration.interfaceManifest.surfaces[0],
                    after: ["--replacement"],
                  },
                ],
              },
            });
            const challenge = readInterfaceConsentMock().challenge;
            expect(challenge).not.toBe(oldChallenge);
            const notify = await consentNotice(service);
            const coalesced = notify();
            await vi.advanceTimersByTimeAsync(10_000);
            await Promise.all([posting, coalesced]);
            await notify();
            expect(fetch).toHaveBeenCalledTimes(2);
            expect((fetch.mock.calls[0]?.[1]?.signal as AbortSignal).aborted).toBe(true);
            expect(readTelegramReplyTargetMock().attemptedNotices).toEqual([
              { kind: "consent", id: oldChallenge },
              { kind: "consent", id: challenge },
            ]);
          } finally {
            release(Response.json({ ok: false }, { status: 500 }));
            service.dispose();
            await service.settleBackgroundSpawns();
          }
        },
      );

      async function rejectedCreateFixture(target: "forum" | "legacy DM" = "forum") {
        allowConsent();
        const service = await telegramService();
        readTelegramReplyTargetMock.mockReturnValue({
          ...readTelegramReplyTargetMock(),
          ...(target === "legacy DM" ? { chatId: 1234 } : {}),
          messageThreadId: undefined,
        });
        await service.writeTaskStatus("api-1", consentDeclaration);
        const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(
          new Response(JSON.stringify({ ok: false, description: "not enough rights" }), {
            status: 403,
          }),
        );
        createTelegramTopicMock.mockImplementation(telegramTransport.createTelegramTopic);
        const poll = async (baseline = false) => {
          await (
            service as unknown as {
              pollAttentionStates(baseline: boolean): Promise<void>;
            }
          ).pollAttentionStates(baseline);
          await service.settleBackgroundSpawns();
        };
        await poll(true);
        expect(createTelegramTopicMock).toHaveBeenCalledOnce();
        expect(createTelegramTopicMock).toHaveBeenCalledWith(
          { token: telegramSource.token },
          telegramSource.chatId,
          expect.any(String),
        );
        expect(fetch).toHaveBeenCalledOnce();
        expect(readTelegramReplyTargetMock().attemptedNotices).toBeUndefined();
        return { service, poll };
      }

      it.each(["forum", "legacy DM"] as const)(
        "backs off definite create rejection for a %s target and recovers when permissions return",
        async (target) => {
          const { service, poll } = await rejectedCreateFixture(target);
          try {
            for (let tick = 0; tick < 10; tick += 1) {
              vi.setSystemTime(Date.now() + 5_000);
              await poll();
            }
            expect(createTelegramTopicMock).toHaveBeenCalledOnce();
            expect(readTelegramReplyTargetMock().attemptedNotices).toBeUndefined();
            expect(
              logSpurEventMock.mock.calls.filter(
                ([, entry]) =>
                  (entry as { event?: string }).event === "source.telegram.notify_failed",
              ),
            ).toHaveLength(1);
            createTelegramTopicMock.mockResolvedValue(55);
            vi.setSystemTime(Date.now() + 10_000);
            await poll();
            await poll();
            expect(createTelegramTopicMock).toHaveBeenCalledTimes(2);
            expect(sendTelegramReplyMock).toHaveBeenCalledOnce();
            expect(sendTelegramReplyMock.mock.calls[0]?.[1]).toMatchObject({
              chatId: telegramSource.chatId,
              messageThreadId: 55,
            });
            expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual([]);
          } finally {
            service.dispose();
          }
        },
      );

      it.each(["route", "credential", "request"] as const)(
        "bypasses stale rejection cooldown for a changed %s",
        async (change) => {
          const { service, poll } = await rejectedCreateFixture();
          try {
            createTelegramTopicMock.mockResolvedValue(55);
            if (change === "route" || change === "credential") {
              requireApiProject(service.config).sources = {
                agentChat: {
                  ...telegramSource,
                  ...(change === "route" ? { chatId: -2002 } : { token: "replacement-token" }),
                },
              };
            } else {
              await service.writeTaskStatus("api-1", {
                ...consentDeclaration,
                interfaceManifest: {
                  ...consentDeclaration.interfaceManifest,
                  surfaces: [
                    {
                      ...consentDeclaration.interfaceManifest.surfaces[0],
                      after: ["--replacement"],
                    },
                  ],
                },
              });
            }
            await poll();
            expect(createTelegramTopicMock).toHaveBeenCalledTimes(2);
            expect(sendTelegramReplyMock).toHaveBeenCalledOnce();
          } finally {
            service.dispose();
          }
        },
      );

      it("does not retry an unknown topic creation or its fallback across reconciliation", async () => {
        allowConsent();
        const service = await telegramService();
        try {
          readTelegramReplyTargetMock.mockReturnValue({
            ...readTelegramReplyTargetMock(),
            messageThreadId: undefined,
          });
          await service.writeTaskStatus("api-1", consentDeclaration);
          createTelegramTopicMock.mockRejectedValue(new Error("response lost after create"));
          const poll = async () => {
            await (
              service as unknown as {
                pollAttentionStates(baseline: boolean): Promise<void>;
              }
            ).pollAttentionStates(true);
            await service.settleBackgroundSpawns();
          };
          await poll();
          await poll();
          await poll();
          expect(createTelegramTopicMock).toHaveBeenCalledOnce();
          expect(sendTelegramReplyMock).toHaveBeenCalledOnce();
          expect(readTelegramConsentRetries(TEST_DATA_DIR, "api-1")).toEqual([]);
        } finally {
          service.dispose();
        }
      });

      it("does not start deferred consent work after shutdown", async () => {
        allowConsent();
        const service = await telegramService();
        await service.writeTaskStatus("api-1", consentDeclaration);
        const posting = (
          service as unknown as {
            postTelegramConsent(sessionId: string): Promise<void>;
          }
        ).postTelegramConsent("api-1");
        service.dispose();
        await posting;
        expect(sendTelegramReplyMock).not.toHaveBeenCalled();
        expect(createTelegramTopicMock).not.toHaveBeenCalled();
      });

      it.each(["shutdown", "retirement"] as const)(
        "does not allocate after a held lifecycle lock and %s",
        async (change) => {
          allowConsent();
          const service = await telegramService();
          let release: () => void = () => {};
          let held: Promise<void> | undefined;
          let lockHeld = false;
          try {
            readTelegramReplyTargetMock.mockReturnValue({
              ...readTelegramReplyTargetMock(),
              messageThreadId: undefined,
            });
            await service.writeTaskStatus("api-1", consentDeclaration);
            const internals = service as unknown as {
              withWorkspaceLifecycleLocks<T>(id: string, task: () => Promise<T>): Promise<T>;
              postTelegramConsent(id: string): Promise<void>;
            };
            held = internals.withWorkspaceLifecycleLocks("api-1", () => {
              lockHeld = true;
              return new Promise<void>((resolve) => {
                release = resolve;
              });
            });
            await vi.waitFor(() => expect(lockHeld).toBe(true));
            const admission = vi.spyOn(internals, "withWorkspaceLifecycleLocks");
            const posting = internals.postTelegramConsent("api-1");
            await vi.waitFor(() => expect(admission).toHaveBeenCalled());
            if (change === "shutdown") service.dispose();
            else {
              const record = readSessionMock(TEST_DATA_DIR, "api-1") as SessionRecord;
              writeSessionMock(TEST_DATA_DIR, { ...record, taskStatus: undefined });
            }
            release();
            await held;
            await posting;
            expect(createTelegramTopicMock).not.toHaveBeenCalled();
            expect(sendTelegramReplyMock).not.toHaveBeenCalled();
          } finally {
            release();
            await held;
            service.dispose();
            await service.settleBackgroundSpawns();
          }
        },
      );

      it("does not post a preexisting attempted consent identity during startup", async () => {
        allowConsent();
        const store = createSessionStore(runningSession({ agentLaunchId: "launch-a" }));
        const first = await createService();
        await first.writeTaskStatus("api-1", consentDeclaration);
        const consent = readInterfaceConsentMock() as InterfaceConsent;
        const record = store.get("api-1");
        if (!record) throw new Error("missing fixture session");
        first.dispose();
        const service = await telegramService(record, consent.challenge);
        try {
          await advanceTicks(3);
          expect(sendTelegramReplyMock).not.toHaveBeenCalled();
          expect(writeTelegramOfferMock).not.toHaveBeenCalled();
          expect(readTelegramReplyTargetMock()).toMatchObject({
            attemptedNotices: [{ kind: "consent", id: consent.challenge }],
          });
          expect(readInterfaceConsentMock()).toEqual(consent);
        } finally {
          service.dispose();
        }
      });

      it.each<[string, Partial<InterfaceConsent>]>([
        ["expired", { expiresAt: "2026-03-18T10:04:00.000Z" }],
        ["superseded", { challenge: "other" }],
        ["foreign requester", { session: "api-2" }],
        ["foreign workspace", { authority: "other" }],
        ["changed project", { projectId: "other" }],
        ["changed branch", { branch: "feature/other" }],
        ["decided", { decision: "approved" }],
      ])("fences a stale consent event when %s", async (_reason, changes) => {
        allowConsent();
        const service = await telegramService();
        try {
          await service.writeTaskStatus("api-1", consentDeclaration);
          const notify = await consentNotice(service);
          writeInterfaceConsentMock(TEST_DATA_DIR, { ...readInterfaceConsentMock(), ...changes });
          await notify();
          expect(sendTelegramReplyMock).not.toHaveBeenCalled();
          expect(writeTelegramOfferMock).not.toHaveBeenCalled();
        } finally {
          service.dispose();
        }
      });

      it.each(["retired", "old launch", "stopped"] as const)(
        "fences a stale consent event when the session is %s",
        async (reason) => {
          allowConsent();
          const service = await telegramService();
          try {
            await service.writeTaskStatus("api-1", consentDeclaration);
            const notify = await consentNotice(service);
            const record = readSessionMock(TEST_DATA_DIR, "api-1") as SessionRecord;
            const updated = { ...record };
            if (reason === "retired") delete updated.taskStatus;
            if (reason === "old launch") updated.agentLaunchId = "launch-b";
            if (reason === "stopped") updated.status = "stopped";
            writeSessionMock(TEST_DATA_DIR, updated);
            await notify();
            expect(sendTelegramReplyMock).not.toHaveBeenCalled();
            expect(writeTelegramOfferMock).not.toHaveBeenCalled();
          } finally {
            service.dispose();
          }
        },
      );

      function foreignOwner(): void {
        readTelegramBindingsMock.mockReturnValue(
          new Map([["-1001:22", { chatId: -1001, messageThreadId: 22, sessionId: "api-2" }]]),
        );
      }

      it.each(["removed source", "changed forum", "foreign owner"] as const)(
        "fences consent when routing has %s",
        async (reason) => {
          allowConsent();
          const service = await telegramService();
          try {
            await service.writeTaskStatus("api-1", consentDeclaration);
            const notify = await consentNotice(service);
            if (reason === "removed source") requireApiProject(service.config).sources = {};
            if (reason === "changed forum")
              requireApiProject(service.config).sources = {
                agentChat: { ...telegramSource, chatId: -2002 },
              };
            if (reason === "foreign owner") foreignOwner();
            await notify();
            expect(sendTelegramReplyMock).not.toHaveBeenCalled();
            expect(createTelegramTopicMock).not.toHaveBeenCalled();
          } finally {
            service.dispose();
          }
        },
      );

      it.each(["retired request", "removed source", "foreign owner", "shutdown"] as const)(
        "fences transport initiation after preparation for %s",
        async (reason) => {
          allowConsent();
          const service = await telegramService();
          try {
            await service.writeTaskStatus("api-1", consentDeclaration);
            const notify = await consentNotice(service);
            sendTelegramReplyMock.mockImplementationOnce(
              async (
                _source: unknown,
                _target: unknown,
                _text: string,
                options: NonNullable<Parameters<typeof sendTelegramReply>[3]>,
              ) => {
                if (reason === "retired request") {
                  const record = readSessionMock(TEST_DATA_DIR, "api-1") as SessionRecord;
                  writeSessionMock(TEST_DATA_DIR, { ...record, taskStatus: undefined });
                }
                if (reason === "removed source") requireApiProject(service.config).sources = {};
                if (reason === "foreign owner") foreignOwner();
                if (reason === "shutdown") service.dispose();
                if (!options.startRequest) throw new Error("missing request-start guard");
                const start = vi.fn(async () => new Response());
                expect(await options.startRequest(start)).toBeNull();
                expect(start).not.toHaveBeenCalled();
                return { messageIds: [] };
              },
            );
            await notify();
            expect(sendTelegramReplyMock).toHaveBeenCalledOnce();
          } finally {
            service.dispose();
          }
        },
      );
    });

    it("preserves pending approval on human ToDo resume", async () => {
      const sessions = createSessionStore(runningSession({ agentLaunchId: "launch-a" }));
      allowConsent();
      const service = await createService();
      const runner = spyOnReleaseDelivery(service);
      const itemId = await holdReleaseWork(service);
      await service.writeTaskStatus("api-1", consentDeclaration);
      const before = (await service.get("api-1")).request;
      expect(before?.kind).toBe("consent");

      await service.mutateTodo("api-1", { action: "resume", itemId }, operator);

      expect((await service.get("api-1")).request).toEqual(before);
      expect(sessions.get("api-1")?.queuedMessages).toBeUndefined();
      expect(runner).not.toHaveBeenCalled();
    });

    async function staleConsentFixture() {
      const store = createSessionStore(
        runningSession({
          agentLaunchId: "launch-a",
          agentSessionId: "native-a",
          taskStatusRevision: 40,
        }),
      );
      loadConfigMock.mockReturnValue({ ...baseConfig(), staleAfterMinutes: 720 });
      const idleAt = Date.now();
      mockClaudeJsonlState("waiting", { lastMtimeMs: idleAt });
      mockTimerPromisesSleepWithFakeTimers();
      allowConsent();
      let paneAlive = true;
      killTmuxSessionMock.mockImplementation(async () => {
        paneAlive = false;
      });
      isProcessRunningInTmuxMock.mockImplementation(async () => paneAlive);
      const service = await createService();
      const internals = service as unknown as {
        parkStaleSession(view: { id: string }): Promise<void>;
        pollAttentionStates(baseline: boolean): Promise<void>;
      };
      const current = () => {
        const record = store.get("api-1");
        if (!record) throw new Error("missing fixture session");
        return record;
      };
      return {
        service,
        store,
        current,
        idleAt,
        park: () => internals.parkStaleSession({ id: "api-1" }),
        poll: () => internals.pollAttentionStates(false),
        declare: async () => {
          await service.writeTaskStatus("api-1", { ...consentDeclaration, revision: 40 });
          const consent: InterfaceConsent | null = readInterfaceConsentMock();
          if (!consent) throw new Error("missing fixture consent");
          return consent;
        },
      };
    }

    it("answers a handoff successor's pending consent while its agent is working", async () => {
      createSessionStore(
        runningSession({
          id: "api-0",
          status: "completed",
          branch: "api-1",
          worktreePath: "/tmp/spur-worktrees/api/api-1",
        }),
        runningSession({
          agentLaunchId: "launch-a",
          workspaceId: "api-0",
          handoffSourceId: "api-0",
        }),
      );
      allowConsent();
      const service = await createService();
      await service.writeTaskStatus("api-1", consentDeclaration);
      const consent: InterfaceConsent | null = readInterfaceConsentMock();
      if (!consent) throw new Error("missing fixture consent");
      expect(consent).toMatchObject({ session: "api-1", authority: "api-0", decision: "pending" });
      mockClaudeSessionStatus("working", "busy");
      expect(await service.get("api-1")).toMatchObject({ state: "working" });
      expect((await service.get("api-1")).request).toBeUndefined();

      await expect(
        service.answerRequest(
          "api-1",
          { kind: "consent_decision", challenge: "wrong", decision: "approved" },
          "ui",
        ),
      ).rejects.toMatchObject({ name: "ConsentRejectedError" });
      expect(readInterfaceConsentMock()).toMatchObject({ decision: "pending" });
      await expect(
        service.answerRequest(
          "api-0",
          { kind: "consent_decision", challenge: consent.challenge, decision: "approved" },
          "ui",
        ),
      ).rejects.toMatchObject({
        statusCode: 409,
        message: "Session has ended (completed): api-0",
      });
      expect(readInterfaceConsentMock()).toMatchObject({ decision: "pending" });

      await service.answerRequest(
        "api-1",
        { kind: "consent_decision", challenge: consent.challenge, decision: "approved" },
        "ui",
      );
      expect(readInterfaceConsentMock()).toMatchObject({ decision: "approved" });
    });

    it("prevents stale park while the current interface consent is pending", async () => {
      const f = await staleConsentFixture();
      const attention = vi.fn();
      const unsubscribe = f.service.attentionEvents.subscribe(attention);
      try {
        const consent = await f.declare();
        const before = (await f.service.get("api-1")).request;
        expect(before).toMatchObject({ kind: "consent", id: consent.challenge });
        await f.poll();
        expect(attention).toHaveBeenCalledTimes(1);
        expect(sendDesktopNotificationMock).toHaveBeenCalledTimes(1);
        const writes = writeInterfaceConsentMock.mock.calls.length;
        const record = structuredClone(f.current());

        vi.setSystemTime(Date.parse(consent.expiresAt) - 1);
        await f.poll();
        expect(killTmuxSessionMock).not.toHaveBeenCalled();
        await f.park();
        expect(killTmuxSessionMock).not.toHaveBeenCalled();
        expect(f.current()).toEqual(record);
        expect(Date.now()).toBe(Date.parse(consent.expiresAt) - 1);
        expect((await f.service.get("api-1")).request).toEqual(before);
        expect(readInterfaceConsentMock()).toEqual(consent);
        expect(writeInterfaceConsentMock).toHaveBeenCalledTimes(writes);
        expect(attention).toHaveBeenCalledTimes(1);
        expect(sendDesktopNotificationMock).toHaveBeenCalledTimes(1);
        expect(sendTelegramReplyMock).not.toHaveBeenCalled();
        expect(sendMessageToTmuxMock).not.toHaveBeenCalled();
      } finally {
        unsubscribe();
        f.service.dispose();
      }
    });

    it.each([
      ["no consent", {}, {}],
      ["expiry", {}, {}],
      ["old launch", { agentLaunchId: "launch-b" }, {}],
      ["old revision", { taskStatusRevision: 41 }, {}],
      ["wrong workspace", { workspaceId: "other-workspace" }, {}],
      ["wrong branch", { branch: "other-branch" }, {}],
      ["wrong challenge", {}, { challenge: "other" }],
      ["wrong session", {}, { session: "other" }],
      ["wrong project", {}, { projectId: "other" }],
    ] as const)("allows stale park with %s", async (condition, recordChange, consentChange) => {
      const f = await staleConsentFixture();
      try {
        const consent = condition === "no consent" ? undefined : await f.declare();
        f.store.set("api-1", { ...f.current(), ...recordChange });
        if (consent) readInterfaceConsentMock.mockReturnValue({ ...consent, ...consentChange });
        const at =
          condition === "expiry" && consent
            ? Date.parse(consent.expiresAt)
            : f.idleAt + 720 * 60_000;
        vi.setSystemTime(at);
        const writes = writeInterfaceConsentMock.mock.calls.length;
        await f.park();
        expect(killTmuxSessionMock).toHaveBeenCalledExactlyOnceWith("api-1");
        expect(f.current()).toMatchObject({ status: "stopped", stopReason: "stale_timeout" });
        expect(writeInterfaceConsentMock).toHaveBeenCalledTimes(writes);
        expect(sendDesktopNotificationMock).not.toHaveBeenCalled();
        expect(sendTelegramReplyMock).not.toHaveBeenCalled();
        expect(sendMessageToTmuxMock).not.toHaveBeenCalled();
      } finally {
        f.service.dispose();
      }
    });

    async function queuedConsentFixture(coldInput = false) {
      mockClaudeJsonlState("waiting", { lastMtimeMs: Date.now() - 5_000 });
      const messages: [string, string] = ["first queued message", "second queued message"];
      const store = createSessionStore();
      allowConsent();
      const service = await createService();
      store.set(
        "api-1",
        runningSession({
          agentLaunchId: "launch-a",
          agentSessionId: "native-a",
          taskStatusRevision: 23,
          queuedMessages: {
            messages,
            awaitingPrompt: false,
            ...(coldInput ? { coldInput: { messages, agentSessionId: "native-a" } } : {}),
          },
        }),
      );
      const internals = service as unknown as {
        tryDeliverQueuedMessage(id: string): Promise<boolean>;
        deliverQueuedMessage(...args: unknown[]): Promise<SessionRecord | null>;
        readRuntimeSnapshot(...args: unknown[]): Promise<{
          processAlive: boolean;
          probeUnresponsive: boolean;
        }>;
        ensureSessionReadyForSend(...args: unknown[]): Promise<unknown>;
        withPaneWriteLock<T>(pane: string, task: () => Promise<T>): Promise<T>;
        scheduleDeliveryRunner(id: string): void;
        ensureDeliveryRunner(id: string): void;
        runDeliveryLoop(id: string): Promise<void>;
        waitForQueuedMessage(id: string): Promise<"ready" | "exited">;
        reconcileConsentBestEffort(id: string): Promise<void>;
        lifecycle: SessionLifecycleRegister;
        launchesInFlight: Set<string>;
        coldRestoreContextAuthority(
          provisional: SessionRecord,
          latest: SessionRecord,
          nativeId: string,
          forceQuota: boolean,
        ): string;
      };
      holdFinalAnswerDelivery(service);
      vi.spyOn(internals, "scheduleDeliveryRunner").mockImplementation(() => {});
      vi.spyOn(internals, "ensureDeliveryRunner").mockImplementation(() => {});
      vi.spyOn(internals, "reconcileConsentBestEffort").mockResolvedValue(undefined);
      return {
        messages,
        store,
        service,
        internals,
        current: () => {
          const record = store.get("api-1");
          if (!record) throw new Error("missing fixture session");
          return record;
        },
        drain: () => internals.tryDeliverQueuedMessage("api-1"),
        declare: async (revision = 23) => {
          await service.writeTaskStatus("api-1", { ...consentDeclaration, revision });
          const consent: InterfaceConsent | null = readInterfaceConsentMock();
          if (!consent) throw new Error("missing fixture consent");
          return consent;
        },
      };
    }

    it("admits a held review receipt once and retains its stamp after the consent drain", async () => {
      const f = await queuedConsentFixture();
      const message = "Review receipts in /receipts/1779";
      const request = { message, holdForConsent: "code-1779-1" };
      const receipt = { sessionId: "api-1", queued: true, holdForConsent: request.holdForConsent };
      const baseline = { agent: "claude", file: join(TEST_DATA_DIR, "turn.jsonl"), size: 0 };
      createAgentSubmitAckBindingMock.mockResolvedValue({
        baseline,
        scan: vi.fn().mockResolvedValue({ found: true, lastScannedFile: baseline.file }),
      });
      try {
        const { challenge, generation } = await f.declare();
        const pending = structuredClone(f.current());
        const originalWrite = writeSessionMock.getMockImplementation();
        writeSessionMock.mockImplementationOnce((...args) => {
          originalWrite?.(...args);
          throw new Error("post-commit observer failed");
        });
        expect(
          await Promise.all([
            f.service.sendHeldFromRequest("api-1", request),
            f.service.sendHeldFromRequest("api-1", request),
          ]),
        ).toEqual([receipt, receipt]);
        await expect(
          f.service.sendHeldFromRequest("api-1", { ...request, message: "other receipt" }),
        ).rejects.toThrow("Held send key was used for another message");
        expect(f.current()).toMatchObject({
          taskStatusRevision: pending.taskStatusRevision,
          taskStatus: pending.taskStatus,
          queuedMessages: { messages: [...f.messages, message], consentHeld: [message] },
          heldSendStamps: [expect.objectContaining({ keyDigest: expect.any(String) })],
        });
        await expect(f.service.send("api-1", { message })).rejects.toMatchObject({
          statusCode: 409,
        });
        await expect(f.service.flushQueuedMessage("api-1", message)).rejects.toMatchObject({
          statusCode: 409,
        });
        expect(await f.drain()).toBe(false);
        expect(sendMessageToTmuxMock).not.toHaveBeenCalled();
        expect(readInterfaceConsentMock()).toMatchObject({
          challenge,
          generation,
          decision: "pending",
        });

        await f.service.answerRequest("api-1", {
          kind: "consent_decision",
          challenge,
          decision: "approved",
        });
        const queued = [
          ...f.messages,
          message,
          "Answer to your interface approval request: approved",
        ];
        for (const next of queued) {
          vi.setSystemTime(Date.now() + 5_000);
          mockClaudeJsonlState("waiting", { lastMtimeMs: Date.now() - 2_000 });
          expect(f.current().queuedMessages?.messages[0]).toBe(next);
          expect(await f.drain()).toBe(true);
        }
        expect(await f.service.sendHeldFromRequest("api-1", request)).toEqual(receipt);
        expect(await f.drain()).toBe(false);
        expect(f.current().queuedMessages?.consentHeld).toBeUndefined();
        expect(sendMessageToTmuxMock.mock.calls.map(([, text]) => text)).toEqual(queued);
      } finally {
        f.service.dispose();
      }
    });

    it("keeps a held receipt when consent retires a same-text ToDo wake", async () => {
      const f = await queuedConsentFixture();
      const message = "Review receipt";
      const unrelated = "Another ToDo wake";
      const origin = { itemId: "item", eventId: "hold", kind: "wait" } as const;
      f.store.set("api-1", {
        ...f.current(),
        queuedMessages: {
          messages: [...f.messages, message, unrelated],
          awaitingPrompt: true,
          todoResumeWakes: [
            { message, origin },
            { message: unrelated, origin: { ...origin, itemId: "other-item" } },
          ],
        },
      });
      try {
        const { challenge } = await f.declare();
        await f.service.sendHeldFromRequest("api-1", { message, holdForConsent: "lane" });
        expect(f.current().queuedMessages?.todoResumeWakes?.map((entry) => entry.message)).toEqual([
          unrelated,
        ]);
        await f.service.answerRequest("api-1", {
          kind: "consent_decision",
          challenge,
          decision: "approved",
        });
        expect(f.current().queuedMessages).toMatchObject({
          messages: [...f.messages, message, "Answer to your interface approval request: approved"],
          consentHeld: [message],
        });
      } finally {
        f.service.dispose();
      }
    });

    it("serializes held receipt admission with a consent declaration that awaits policy", async () => {
      function deferred<T>() {
        let resolve!: (value: T | PromiseLike<T>) => void;
        const promise = new Promise<T>((complete) => {
          resolve = complete;
        });
        return { promise, resolve };
      }

      const f = await queuedConsentFixture();
      const checkingPolicy = deferred<undefined>();
      const allowPolicy = deferred<{ repositories: string[] }>();
      consentPolicyMock.mockImplementationOnce(() => {
        checkingPolicy.resolve(undefined);
        return allowPolicy.promise;
      });
      const message = "Concurrent review receipt";
      try {
        const declaration = f.declare();
        await checkingPolicy.promise;
        const send = f.service.sendHeldFromRequest("api-1", {
          message,
          holdForConsent: "concurrent-lane",
        });
        allowPolicy.resolve({ repositories: ["owner/repo"] });
        const [consent, receipt] = await Promise.all([declaration, send]);
        expect(receipt.queued).toBe(true);
        expect(f.current()).toMatchObject({
          taskStatus: { consentChallenge: consent.challenge },
          queuedMessages: { messages: [...f.messages, message], consentHeld: [message] },
          heldSendStamps: [expect.objectContaining({ keyDigest: expect.any(String) })],
        });
      } finally {
        f.service.dispose();
      }
    });

    it("blocks a held flush when consent arrives during pane preparation", async () => {
      const f = await queuedConsentFixture();
      const message = "Review receipt";
      try {
        await f.service.sendHeldFromRequest("api-1", { message, holdForConsent: "lane" });
        createAgentSubmitAckBindingMock.mockImplementationOnce(async () => {
          await f.declare();
          return null;
        });
        await expect(f.service.flushQueuedMessage("api-1", message)).rejects.toMatchObject({
          statusCode: 409,
        });
        expect(f.current().queuedMessages?.consentHeld).toEqual([message]);
        expect(sendMessageToTmuxMock).not.toHaveBeenCalled();
        expect(sendSubmitKeyToTmuxMock).not.toHaveBeenCalled();
      } finally {
        f.service.dispose();
      }
    });

    it("blocks automatic and manual Enter retries of a flushed receipt during consent", async () => {
      const f = await queuedConsentFixture();
      mockTimerPromisesSleepWithFakeTimers();
      const message = "Review receipt";
      const baseline = { agent: "claude", file: join(TEST_DATA_DIR, "turn.jsonl"), size: 0 };
      const scan = vi.fn().mockResolvedValue({ found: false, lastScannedFile: baseline.file });
      const resend = vi
        .spyOn(
          f.service as unknown as { earlySubmitResendAllowed(): Promise<boolean> },
          "earlySubmitResendAllowed",
        )
        .mockResolvedValue(true);
      try {
        await f.service.sendHeldFromRequest("api-1", { message, holdForConsent: "lane" });
        scan.mockImplementationOnce(async () => {
          await f.declare(f.current().taskStatusRevision);
          return { found: false, lastScannedFile: baseline.file };
        });
        createAgentSubmitAckBindingMock.mockResolvedValue({ baseline, scan });
        await f.service.flushQueuedMessage("api-1", message);
        expect(resend).toHaveBeenCalled();
        expect(f.current().queuedMessageTyped).toMatchObject({ message, consentHeld: true });
        const consent: InterfaceConsent | null = readInterfaceConsentMock();
        if (!consent) throw new Error("Missing fixture consent");
        expect(consent.decision).toBe("pending");
        const held = structuredClone(f.current());
        for (let retries = 0; retries < 2; retries += 1) {
          await expect(f.service.submitPendingLaunch("api-1")).rejects.toMatchObject({
            statusCode: 409,
          });
        }
        expect(f.current()).toEqual(held);
        expect(readInterfaceConsentMock()).toEqual(consent);
        expect(sendMessageToTmuxMock).toHaveBeenCalledOnce();
        expect(sendSubmitKeyToTmuxMock).not.toHaveBeenCalled();

        await f.service.answerRequest("api-1", {
          kind: "consent_decision",
          challenge: consent.challenge,
          decision: "approved",
        });
        await f.service.submitPendingLaunch("api-1");
        expect(sendSubmitKeyToTmuxMock).toHaveBeenCalledExactlyOnceWith("api-1");
        expect(sendMessageToTmuxMock).toHaveBeenCalledOnce();
      } finally {
        f.service.dispose();
      }
    });

    it.each([true, false])(
      "checks consent declared during manual submit liveness for consentHeld=%s",
      async (consentHeld) => {
        const f = await queuedConsentFixture();
        const typedAt = new Date().toISOString();
        f.store.set("api-1", {
          ...f.current(),
          queuedMessageTyped: {
            message: "Pending prompt",
            typedAt,
            ...(consentHeld ? { consentHeld: true } : {}),
          },
          submitUnconfirmedAt: typedAt,
        });
        try {
          isProcessRunningInTmuxMock.mockImplementationOnce(async () => {
            await f.declare();
            return true;
          });
          const submit = f.service.submitPendingLaunch("api-1");
          if (consentHeld) {
            await expect(submit).rejects.toMatchObject({ statusCode: 409 });
            expect(sendSubmitKeyToTmuxMock).not.toHaveBeenCalled();
          } else {
            await submit;
            expect(sendSubmitKeyToTmuxMock).toHaveBeenCalledExactlyOnceWith("api-1");
          }
          expect(readInterfaceConsentMock()).toMatchObject({ decision: "pending" });
          expect(f.current().submitUnconfirmedAt).toBe(typedAt);
        } finally {
          f.service.dispose();
        }
      },
    );

    it("retains consent hold provenance when an unconfirmed delivery is put back in the queue", async () => {
      const f = await queuedConsentFixture();
      const message = "Retry review receipt";
      const internals = f.service as unknown as {
        requeueUnconfirmedSubmit(session: SessionRecord, message: string): SessionRecord;
      };
      try {
        const consent = await f.declare();
        const typedAt = new Date().toISOString();
        const unconfirmed: SessionRecord = {
          ...f.current(),
          queuedMessageTyped: { message, typedAt, consentHeld: true },
          submitUnconfirmedAt: typedAt,
        };
        f.store.set("api-1", unconfirmed);
        internals.requeueUnconfirmedSubmit(unconfirmed, message);
        expect(f.current().queuedMessages?.consentHeld).toEqual([message]);
        await expect(f.service.flushQueuedMessage("api-1", message)).rejects.toMatchObject({
          statusCode: 409,
        });
        expect(readInterfaceConsentMock()).toEqual(consent);
        expect(sendMessageToTmuxMock).not.toHaveBeenCalled();
      } finally {
        f.service.dispose();
      }
    });

    it("holds a subscription once while its owner is awaiting consent", async () => {
      const f = await queuedConsentFixture();
      const lane = runningSession({ id: "review-lane" });
      f.store.set(lane.id, lane);
      const dispatch = f.service as unknown as {
        dispatchStateSubscriptions(
          target: SessionRecord,
          transition: {
            at: string;
            fromState: "working";
            toState: "completed";
            source: "task_status";
          },
          declaration: string,
        ): Promise<void>;
      };
      try {
        await f.declare();
        const pending = structuredClone(f.current());
        const subscription = f.service.subscribeToSessionStates("api-1", {
          targetSessionId: lane.id,
          states: ["completed"],
          message: "Load the completed lane receipt",
        });
        const transition = {
          at: new Date().toISOString(),
          fromState: "working",
          toState: "completed",
          source: "task_status",
        } as const;
        await dispatch.dispatchStateSubscriptions(lane, transition, "lane-verdict");
        await dispatch.dispatchStateSubscriptions(lane, transition, "lane-verdict");
        expect(subscription.record.targetSessionId).toBe(lane.id);
        const queued = f.current().queuedMessages;
        expect(queued?.messages).toEqual([
          ...f.messages,
          expect.stringContaining("Load the completed lane receipt"),
        ]);
        expect(queued?.consentHeld).toEqual(queued?.messages.slice(-1));
        expect(f.current().stateSubscriptions?.[0]?.lastDeliveredDeclaration).toBe("lane-verdict");
        expect(f.current().taskStatus).toEqual(pending.taskStatus);
        expect(f.current().taskStatusRevision).toBe(pending.taskStatusRevision);
        expect(sendMessageToTmuxMock).not.toHaveBeenCalled();
        expect(logSpurEventMock).not.toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ event: "session.subscription.delivery_failed" }),
        );
      } finally {
        f.service.dispose();
      }
    });

    it.each([
      "before the attempt",
      "during settle",
      "waiting for the pane lock",
      "before input",
    ] as const)("holds ordinary queued delivery when consent is declared %s", async (when) => {
      const f = await queuedConsentFixture();
      let releasePane = () => {};
      const paneHeld = new Promise<void>((resolve) => {
        releasePane = resolve;
      });
      let paneOwner: Promise<void> | undefined;
      let consent: InterfaceConsent | undefined;
      const declare = async () => {
        consent = structuredClone(await f.declare());
      };
      try {
        if (when === "before the attempt") await declare();
        if (when === "during settle") {
          mockClaudeJsonlState("waiting", { lastMtimeMs: Date.now() });
          timerPromisesSleepMock.mockImplementationOnce(async (ms) => {
            await declare();
            await vi.advanceTimersByTimeAsync(ms);
          });
        }
        if (when === "before input") {
          createAgentSubmitAckBindingMock.mockImplementationOnce(async () => {
            await declare();
            return null;
          });
        }
        if (when === "waiting for the pane lock") {
          const drain = f.internals.deliverQueuedMessage.bind(f.internals);
          vi.spyOn(f.internals, "deliverQueuedMessage").mockImplementationOnce(async (...args) => {
            paneOwner = f.internals.withPaneWriteLock("api-1", () => paneHeld);
            const waiting = drain(...args);
            try {
              await declare();
            } finally {
              releasePane();
            }
            return waiting;
          });
        }
        const result = await f.drain();
        expect(consent).toMatchObject({ decision: "pending", generation: 1 });
        expect(f.current()).toMatchObject({
          taskStatusRevision: 23,
          taskStatus: { consentChallenge: consent?.challenge },
          queuedMessages: { messages: f.messages, awaitingPrompt: false },
        });
        expect(result).toBe(false);
        expect(f.current().queuedMessageTyped).toBeUndefined();
        expect(readInterfaceConsentMock()).toEqual(consent);
        expect(sendMessageToTmuxMock).not.toHaveBeenCalled();
      } finally {
        releasePane();
        await paneOwner;
        f.service.dispose();
      }
    });

    it("holds automatic recovery when consent is declared during the readiness probe", async () => {
      const f = await queuedConsentFixture();
      let consent: InterfaceConsent | undefined;
      const probe = f.internals.readRuntimeSnapshot.bind(f.internals);
      vi.spyOn(f.internals, "readRuntimeSnapshot").mockImplementationOnce(async (...args) => {
        const runtime = await probe(...args);
        consent = await f.declare();
        return { ...runtime, processAlive: false, probeUnresponsive: false };
      });
      const recover = vi
        .spyOn(f.internals, "ensureSessionReadyForSend")
        .mockRejectedValueOnce(new Error("recovery reached"));
      try {
        const result = await f.drain();
        expect(consent).toMatchObject({ decision: "pending", generation: 1 });
        expect(recover).not.toHaveBeenCalled();
        expect(result).toBe(false);
        expect(f.current()).toMatchObject({
          agentLaunchId: "launch-a",
          taskStatusRevision: 23,
          taskStatus: { consentChallenge: consent?.challenge },
          queuedMessages: { messages: f.messages, awaitingPrompt: false },
        });
        expect(sendMessageToTmuxMock).not.toHaveBeenCalled();
      } finally {
        f.service.dispose();
      }
    });

    it("rejects a human Codex override when consent expires after blocking input", async () => {
      createSessionStore(
        runningSession({ agent: "codex", launchCommand: "codex", agentLaunchId: "launch-a" }),
      );
      allowConsent();
      captureTmuxPaneOrEmptyMock.mockResolvedValue(CODEX_DIALOG);
      sendMenuSelectionKeysMock.mockImplementationOnce(async () => {
        captureTmuxPaneOrEmptyMock.mockResolvedValue("");
      });
      mockTimerPromisesSleepWithFakeTimers();
      const service = await createService();
      let expiresAt: string | undefined;
      createAgentSubmitAckBindingMock.mockImplementationOnce(async () => {
        await service.writeTaskStatus("api-1", consentDeclaration);
        const consent: InterfaceConsent | null = readInterfaceConsentMock();
        if (!consent) throw new Error("missing fixture consent");
        expiresAt = consent.expiresAt;
        readInterfaceConsentMock.mockImplementationOnce(() => {
          // The input check reads a pending consent. The caller's next check sees expiry.
          void Promise.resolve().then(() => vi.setSystemTime(new Date(consent.expiresAt)));
          return consent;
        });
        return null;
      });
      try {
        const result = await service
          .send("api-1", { message: "use the cache instead" }, { human: true })
          .then(
            () => ({ kind: "returned" }),
            (error: unknown) => ({ kind: "rejected", error }),
          );
        expect(expiresAt).toBe(new Date().toISOString());
        expect(sendMenuSelectionKeysMock).toHaveBeenCalledExactlyOnceWith("api-1", 3);
        expect(sendMessageToTmuxMock).not.toHaveBeenCalled();
        expect(result).toMatchObject({
          kind: "rejected",
          error: {
            statusCode: 409,
            message: "Answer the pending interface consent before queueing a message.",
          },
        });
      } finally {
        service.dispose();
      }
    });

    it.each([
      ["ordinary", "approved"],
      ["cold", "rejected"],
    ] as const)("resumes the %s queue in order after consent is %s", async (kind, decision) => {
      const f = await queuedConsentFixture(kind === "cold");
      const baseline = { agent: "claude", file: join(TEST_DATA_DIR, "turn.jsonl"), size: 0 };
      createAgentSubmitAckBindingMock.mockResolvedValue({
        baseline,
        scan: vi.fn().mockResolvedValue({ found: true, lastScannedFile: baseline.file }),
      });
      try {
        const { challenge, generation } = await f.declare();
        const pending = structuredClone(f.current());
        expect(await f.drain()).toBe(false);
        expect(f.current()).toEqual(pending);
        expect(sendMessageToTmuxMock).not.toHaveBeenCalled();

        const answer = { kind: "consent_decision", challenge, decision } as const;
        await f.service.answerRequest("api-1", answer);
        expect(f.current().taskStatus).toBeUndefined();
        expect(f.current().taskStatusRevision).toBe((pending.taskStatusRevision ?? 0) + 1);
        const reply = `Answer to your interface approval request: ${decision}`;
        expect(readInterfaceConsentMock()).toMatchObject({ challenge, generation, decision });
        expect(f.current().queuedMessages?.messages).toEqual([...f.messages, reply]);
        for (const message of [...f.messages, reply]) {
          vi.setSystemTime(Date.now() + 5_000);
          mockClaudeJsonlState("waiting", { lastMtimeMs: Date.now() - 2_000 });
          expect(f.current().queuedMessages?.messages[0]).toBe(message);
          expect(await f.drain()).toBe(true);
        }
        expect(await f.drain()).toBe(false);
        expect(sendMessageToTmuxMock.mock.calls.map(([, message]) => message)).toEqual([
          ...f.messages,
          reply,
        ]);
        expect(f.current().queuedMessageTyped).toBeUndefined();
        expect(f.current().queuedMessages?.coldInput).toBeUndefined();
      } finally {
        f.service.dispose();
      }
    });

    it.each([
      ["ready", true, true],
      ["ready", true, false],
      ["ready", false, false],
      ["exited", false, true],
    ] as const)(
      "keeps prompt readiness during restore after %s (cold %s to %s)",
      async (outcome, coldBefore, coldAfter) => {
        const f = await queuedConsentFixture();
        mockTimerPromisesSleepWithFakeTimers();
        const queue = (cold: boolean) => ({
          messages: f.messages,
          awaitingPrompt: true,
          ...(cold ? { coldInput: { agentSessionId: "native-a", messages: f.messages } } : {}),
        });
        f.store.set("api-1", { ...f.current(), queuedMessages: queue(coldBefore) });
        let restore: ReturnType<SessionLifecycleRegister["begin"]> | undefined;
        vi.spyOn(f.internals, "waitForQueuedMessage")
          .mockResolvedValue("ready")
          .mockImplementationOnce(async () => {
            restore = f.internals.lifecycle.begin("restore", ["api-1"]);
            f.store.set("api-1", { ...f.current(), queuedMessages: queue(coldAfter) });
            return outcome;
          });
        const deliver = vi.spyOn(f.internals, "tryDeliverQueuedMessage").mockResolvedValue(false);
        const runner = f.internals.runDeliveryLoop("api-1");
        try {
          await vi.advanceTimersByTimeAsync(0);
          expect(f.current().queuedMessages).toEqual(queue(coldAfter));
          expect(deliver).not.toHaveBeenCalled();
          if (!restore) throw new Error("Missing fixture restore");
          f.internals.lifecycle.settle(
            restore,
            true,
            () => "succeeded",
            () => true,
          );

          await vi.advanceTimersByTimeAsync(1_000);

          expect(f.current().queuedMessages).toEqual({
            ...queue(coldAfter),
            awaitingPrompt: false,
          });
          expect(deliver).toHaveBeenCalled();
        } finally {
          f.service.dispose();
          await vi.advanceTimersByTimeAsync(1_000);
          await runner;
        }
      },
    );

    it.each([
      ["ordinary", "approved"],
      ["cold", "rejected"],
    ] as const)(
      "clears queued ToDo wakes before delivering a %s consent decision (%s)",
      async (kind, decision) => {
        const f = await queuedConsentFixture();
        let resumeReply = () => {};
        let notifyReply = () => {};
        const replyStarted = new Promise<void>((resolve) => {
          notifyReply = resolve;
        });
        const replyPaused = new Promise<void>((resolve) => {
          resumeReply = resolve;
        });
        let answer: Promise<void> | undefined;
        try {
          const first = await holdReleaseWork(f.service);
          const second = await holdReleaseWork(f.service);
          const failedItem = await holdReleaseWork(f.service);
          await f.service.mutateTodo("api-1", { action: "resume", itemId: first }, operator);
          await f.service.mutateTodo("api-1", { action: "resume", itemId: failedItem }, operator);
          const record = f.current();
          const binding = record.queuedMessages?.todoResumeWakes?.[0];
          const failedBinding = record.queuedMessages?.todoResumeWakes?.[1];
          if (!binding || !failedBinding) throw new Error("Missing fixture wakes");
          const wake = binding.message;
          const quote = wake.replace("Release package", "Quoted example");
          let ordinary = [f.messages[0], quote, f.messages[1]];
          const coldInput = { messages: ordinary, agentSessionId: "native-a" };
          f.store.set("api-1", {
            ...record,
            submitFailedMessage: {
              message: failedBinding.message,
              at: record.updatedAt,
              todoResumeWake: failedBinding.origin,
            },
            queuedMessages: {
              ...record.queuedMessages,
              awaitingPrompt: true,
              messages: [wake, ...ordinary],
              todoResumeWakes: [binding],
              ...(kind === "cold" ? { coldInput } : {}),
            },
          });
          if (kind === "cold") {
            f.internals.lifecycle.begin("restore", ["api-1"]);
            f.internals.launchesInFlight.add("api-1");
          }
          const provisional = structuredClone(f.current());
          const consent = await f.declare(provisional.taskStatusRevision);
          const declaration = f.current().taskStatus;
          if (kind === "cold") {
            // The first ordinary message follows the original, protected wake.
            await f.service.removeQueuedMessage("api-1", f.messages[0]);
            ordinary = ordinary.slice(1);
          }
          const send = f.service.send.bind(f.service);
          vi.spyOn(f.service, "send").mockImplementationOnce(async (...args) => {
            notifyReply();
            await replyPaused;
            return send(...args);
          });
          answer = f.service.answerRequest("api-1", {
            kind: "consent_decision",
            challenge: consent.challenge,
            decision,
          });
          await Promise.race([replyStarted, answer]);
          const pruned = f.current();
          expect(readInterfaceConsentMock()).toMatchObject({ decision });
          expect(pruned.queuedMessages?.messages).toEqual(ordinary);
          expect(pruned.queuedMessages?.todoResumeWakes).toBeUndefined();
          expect(pruned.taskStatus).toEqual(declaration);
          if (kind === "cold") {
            const authority = f.internals.coldRestoreContextAuthority.bind(f.internals);
            expect(authority(provisional, pruned, "native-a", false)).toBe("withheld");
            const before = provisional.queuedMessages;
            const after = pruned.queuedMessages;
            if (!before || !after) throw new Error("Missing restore queues");
            const changedOrdinaryHead = {
              ...provisional,
              queuedMessages: { ...before, messages: [f.messages[0], wake, quote, f.messages[1]] },
            };
            expect(authority(changedOrdinaryHead, pruned, "native-a", false)).toBe("stale");
            const { coldInput: _scope, ...withoutCold } = after;
            for (const queue of [
              { ...after, messages: [...after.messages].reverse() },
              { ...after, messages: [...after.messages, "New prompt"] },
              { ...after, awaitingPrompt: !after.awaitingPrompt },
              withoutCold,
            ]) {
              expect(
                authority(provisional, { ...pruned, queuedMessages: queue }, "native-a", false),
              ).toBe("stale");
            }
          }

          // The declaration still owns the reply even past the former pending expiry.
          vi.setSystemTime(new Date(consent.expiresAt));
          await expect(f.service.resolveSubmitFailure("api-1", "retry")).rejects.toMatchObject({
            statusCode: 409,
            message: expect.stringContaining("interface approval reply"),
          });
          const resumed = await f.service.mutateTodo(
            "api-1",
            { action: "resume", itemId: second },
            operator,
          );
          expect(resumed.items.find((item) => item.id === second)?.status).toBe("open");
          expect(f.current()).toEqual(pruned);
          resumeReply();
          await answer;
          const reply = `Answer to your interface approval request: ${decision}`;
          if (kind === "cold") {
            await f.service.removeQueuedMessage("api-1", f.messages[1]);
            ordinary = ordinary.filter((message) => message !== f.messages[1]);
          }
          const decided = f.current();
          expect(decided.queuedMessages?.messages).toEqual([...ordinary, reply]);
          if (kind === "cold") {
            expect(decided.queuedMessages?.coldInput).toEqual({ ...coldInput, messages: ordinary });
            expect(
              f.internals.coldRestoreContextAuthority(provisional, decided, "native-a", false),
            ).toBe("withheld");
            await expect(f.service.resolveSubmitFailure("api-1", "retry")).rejects.toMatchObject({
              statusCode: 409,
              message: expect.stringContaining("session restore"),
            });
            expect(f.current()).toEqual(decided);
            // The lifecycle keeps authority even when the current queue has no cold scope.
            const { coldInput: _scope, ...unscoped } = decided.queuedMessages ?? {
              messages: [],
              awaitingPrompt: false,
            };
            const restoring = { ...decided, queuedMessages: unscoped };
            f.store.set("api-1", restoring);
            await expect(f.service.resolveSubmitFailure("api-1", "retry")).rejects.toMatchObject({
              statusCode: 409,
              message: expect.stringContaining("session restore"),
            });
            expect(f.current()).toEqual(restoring);
            f.store.set("api-1", decided);
            const owner = f.internals.lifecycle.snapshot("api-1");
            f.internals.lifecycle.settle(
              owner,
              true,
              () => "succeeded",
              () => true,
            );
            f.internals.launchesInFlight.delete("api-1");
          }

          await f.service.resolveSubmitFailure("api-1", "retry");
          const expected = [...ordinary, reply, failedBinding.message];
          const retried = f.current();
          expect(retried.queuedMessages?.messages).toEqual(expected);
          expect(retried.queuedMessages?.awaitingPrompt).toBe(
            decided.queuedMessages?.awaitingPrompt,
          );
          expect(retried.queuedMessages?.coldInput).toEqual(decided.queuedMessages?.coldInput);
          expect(retried.queuedMessages?.todoResumeWakes).toEqual([failedBinding]);
          expect(retried.submitFailedMessage).toBeUndefined();
          if (kind === "ordinary") {
            await expect(
              f.service.flushQueuedMessage("api-1", failedBinding.message),
            ).rejects.toThrow("changed before message delivery");
            expect(f.current()).toEqual(retried);
          }
          expect(sendMessageToTmuxMock).not.toHaveBeenCalled();

          const baseline = { agent: "claude", file: join(TEST_DATA_DIR, "turn.jsonl"), size: 0 };
          createAgentSubmitAckBindingMock.mockResolvedValue({
            baseline,
            scan: vi.fn().mockResolvedValue({ found: true, lastScannedFile: baseline.file }),
          });
          for (const message of expected) {
            vi.setSystemTime(Date.now() + 5_000);
            mockClaudeJsonlState("waiting", { lastMtimeMs: Date.now() - 2_000 });
            expect(f.current().queuedMessages?.messages[0]).toBe(message);
            expect(await f.drain()).toBe(true);
          }
          expect(sendMessageToTmuxMock.mock.calls.map(([, message]) => message)).toEqual(expected);
          expect(f.current().queuedMessages?.messages).toEqual([]);
        } finally {
          resumeReply();
          await answer?.catch(() => {});
          f.service.dispose();
        }
      },
    );

    it.each(["claude", "cursor"])("withholds %s consent after cold removal", async (agent) => {
      const f = await queuedConsentFixture();
      try {
        if (agent === "cursor") {
          f.store.set("api-1", { ...f.current(), agent, launchCommand: "cursor-agent" });
          readCursorJsonlStateMock.mockResolvedValue({
            state: "working",
            reader: {
              filePath: join(TEST_DATA_DIR, "cursor.jsonl"),
              lastOffset: 0,
              lastMtimeMs: Date.now(),
              tailRecords: [],
            },
          });
        }
        const itemId = await holdReleaseWork(f.service);
        await f.service.mutateTodo("api-1", { action: "resume", itemId }, operator);
        const record = f.current();
        const wake = record.queuedMessages?.todoResumeWakes?.[0];
        if (!wake) throw new Error("Missing fixture wake");
        f.store.set("api-1", {
          ...record,
          queuedMessages: {
            messages: [wake.message, ...f.messages],
            awaitingPrompt: false,
            todoResumeWakes: [wake],
            coldInput: { agentSessionId: "native-a", messages: f.messages },
          },
        });
        f.internals.lifecycle.begin("restore", ["api-1"]);
        f.internals.launchesInFlight.add("api-1");
        const provisional = structuredClone(f.current());
        const consent = await f.declare(provisional.taskStatusRevision);
        for (const message of f.messages) await f.service.removeQueuedMessage("api-1", message);
        expect(f.current().queuedMessages).toEqual({
          messages: [wake.message],
          awaitingPrompt: false,
          todoResumeWakes: [wake],
        });
        const authority = f.internals.coldRestoreContextAuthority.bind(f.internals);
        const answer = {
          kind: "consent_decision",
          challenge: consent.challenge,
          decision: "rejected",
        } as const;
        writeInterfaceConsentMock.mockImplementationOnce(() => {
          throw new Error("fixture consent write failed");
        });
        await expect(f.service.answerRequest("api-1", answer)).rejects.toThrow(
          "fixture consent write failed",
        );
        const pruned = f.current();
        expect(pruned.queuedMessages).toBeUndefined();
        expect(readInterfaceConsentMock()).toEqual(consent);
        expect(authority(provisional, pruned, "native-a", false)).toBe("withheld");
        readInterfaceConsentMock.mockReturnValueOnce({ ...consent, challenge: "foreign" });
        expect(authority(provisional, pruned, "native-a", false)).toBe("stale");

        await f.service.answerRequest("api-1", answer);

        const decided = f.current();
        expect(decided.queuedMessages).toEqual({
          messages: ["Answer to your interface approval request: rejected"],
          awaitingPrompt: agent === "cursor",
        });
        expect(authority(provisional, decided, "native-a", false)).toBe("withheld");
        expect(authority(provisional, decided, "foreign-native", false)).toBe("stale");
        if (!provisional.queuedMessages || !decided.queuedMessages)
          throw new Error("Missing restore queues");
        const awaiting = {
          ...provisional,
          queuedMessages: { ...provisional.queuedMessages, awaitingPrompt: true },
        };
        const premature = {
          ...decided,
          queuedMessages: { ...decided.queuedMessages, awaitingPrompt: false },
        };
        expect(authority(awaiting, premature, "native-a", false)).toBe("stale");
        expect(sendMessageToTmuxMock).not.toHaveBeenCalled();
      } finally {
        f.service.dispose();
      }
    });

    it.each(["queue", "consent"] as const)(
      "can retry consent after the %s write fails while pruning a ToDo wake",
      async (failure) => {
        const f = await queuedConsentFixture();
        try {
          const itemId = await holdReleaseWork(f.service);
          await f.service.mutateTodo("api-1", { action: "resume", itemId }, operator);
          const consent = await f.declare(f.current().taskStatusRevision);
          const send = vi.spyOn(f.service, "send").mockResolvedValue({} as SessionView);
          const before = f.current();
          const typed = { message: "Unconfirmed", typedAt: before.updatedAt };
          const failed = { message: "Older failure", at: before.updatedAt };
          f.store.set("api-1", {
            ...before,
            queuedMessageTyped: typed,
            submitUnconfirmedAt: typed.typedAt,
            submitFailedMessage: failed,
          });
          const write = failure === "queue" ? writeSessionMock : writeInterfaceConsentMock;
          write.mockImplementationOnce(() => {
            throw new Error("fixture storage error");
          });
          const answer = {
            kind: "consent_decision",
            challenge: consent.challenge,
            decision: "approved",
          } as const;

          await expect(f.service.answerRequest("api-1", answer)).rejects.toThrow(
            "fixture storage error",
          );

          expect(readInterfaceConsentMock()).toEqual(consent);
          expect(f.current().queuedMessages?.messages).toEqual(
            failure === "queue" ? before.queuedMessages?.messages : f.messages,
          );
          expect(f.current().taskStatus).toEqual(before.taskStatus);
          expect(send).not.toHaveBeenCalled();

          await f.service.answerRequest("api-1", answer);
          expect(f.current().queuedMessages?.messages).toEqual(f.messages);
          expect(f.current().queuedMessages?.todoResumeWakes).toBeUndefined();
          expect(f.current().queuedMessageTyped).toEqual(typed);
          expect(f.current().submitUnconfirmedAt).toBe(typed.typedAt);
          expect(f.current().submitFailedMessage).toEqual(failed);
          expect(readInterfaceConsentMock()).toMatchObject({ decision: "approved" });
          expect(send).toHaveBeenCalledOnce();
        } finally {
          f.service.dispose();
        }
      },
    );

    it.each(["expired consent", "declared question"] as const)(
      "drains an ordinary queued message with %s",
      async (control) => {
        const f = await queuedConsentFixture();
        try {
          if (control === "expired consent") {
            const consent = await f.declare();
            vi.setSystemTime(new Date(consent.expiresAt));
            mockClaudeJsonlState("waiting", { lastMtimeMs: Date.now() - 5_000 });
          } else {
            await f.service.writeTaskStatus("api-1", { ...declaration, revision: 23 });
          }
          const declaredRevision = f.current().taskStatusRevision;
          expect(await f.drain()).toBe(true);
          expect(sendMessageToTmuxMock.mock.calls.map(([, message]) => message)).toEqual([
            f.messages[0],
          ]);
          expect(f.current()).toMatchObject({
            taskStatusRevision: declaredRevision,
            queuedMessages: { messages: f.messages.slice(1) },
          });
          if (control === "declared question") expect(declaredRevision).toBe(23);
          expect(f.current().taskStatus).toBeDefined();
        } finally {
          f.service.dispose();
        }
      },
    );

    it("retains a typed receipt without resending Enter when consent arrives during ack", async () => {
      const f = await queuedConsentFixture();
      mockTimerPromisesSleepWithFakeTimers();
      const baseline = { agent: "claude", file: join(TEST_DATA_DIR, "turn.jsonl"), size: 0 };
      let consent: InterfaceConsent | undefined;
      const scan = vi.fn().mockResolvedValue({ found: false, lastScannedFile: baseline.file });
      scan.mockImplementationOnce(async () => {
        consent = await f.declare(24);
        return { found: false, lastScannedFile: baseline.file };
      });
      createAgentSubmitAckBindingMock.mockResolvedValue({ baseline, scan });
      try {
        expect(await f.drain()).toBe(true);
        expect(consent).toMatchObject({ generation: 1, decision: "pending" });
        const held = structuredClone(f.current());
        expect(held).toMatchObject({
          taskStatusRevision: 24,
          taskStatus: { consentChallenge: consent?.challenge },
          queuedMessageTyped: { message: f.messages[0], ackBaseline: baseline },
          submitUnconfirmedAt: expect.any(String),
          queuedMessages: { messages: f.messages.slice(1), awaitingPrompt: true },
        });
        expect(await f.drain()).toBe(false);
        expect(f.current()).toEqual(held);
        expect(sendMessageToTmuxMock.mock.calls.map(([, message]) => message)).toEqual([
          f.messages[0],
        ]);
        expect(sendSubmitKeyToTmuxMock).not.toHaveBeenCalled();
      } finally {
        f.service.dispose();
      }
    });

    it("shows the next question after delivery retires the consent declaration", async () => {
      allowConsent();
      const service = await telegramService();
      try {
        await service.writeTaskStatus("api-1", consentDeclaration);
        await advanceTicks(1);
        await vi.waitFor(() => expect(sendTelegramReplyMock).toHaveBeenCalledTimes(1));
        expect(sendTelegramReplyMock.mock.calls[0]?.[2]).toContain("Surfaces:");

        await service.send("api-1", { message: "keep going", queue: false }, { human: true });
        await advanceTicks(1);
        const { revision } = await service.readTaskStatus("api-1");
        await service.writeTaskStatus("api-1", { ...declaration, revision });
        expect((await service.get("api-1")).request).toMatchObject({ kind: "question" });
        await advanceTicks(3);

        await vi.waitFor(() => expect(sendTelegramReplyMock).toHaveBeenCalledTimes(2));
        expect(sendTelegramReplyMock.mock.calls[1]?.[2]).toContain("Deploy now?");
        expect(sendTelegramReplyMock.mock.calls[1]?.[2]).not.toContain("Surfaces:");
      } finally {
        service.dispose();
      }
    });

    it("requests consent through task-status and keeps the challenge on re-declare", async () => {
      createSessionStore(runningSession({ agentLaunchId: "launch-a" }));
      allowConsent();
      const service = await createService();
      try {
        const first = await service.writeTaskStatus("api-1", consentDeclaration);
        const request = (await service.get("api-1")).request;
        expect(request).toMatchObject({
          kind: "consent",
          summary: "Approve run --dry-run?",
          surfaces: ["CLI run"],
          manifestArtifact: expect.stringMatching(/^interface-manifest-g\d+\.md$/),
        });
        if (request?.kind !== "consent") throw new Error("expected a consent request");
        expect(
          readFileSync(join(artifactDirForSession("api-1"), request.manifestArtifact), "utf8"),
        ).toContain("--dry-run");

        await service.writeTaskStatus("api-1", { ...consentDeclaration, revision: first.revision });
        expect((await service.get("api-1")).request).toMatchObject({
          kind: "consent",
          id: request.id,
        });
      } finally {
        service.dispose();
      }
    });

    it("writes a desk session's manifest where its workspace artifacts are read", async () => {
      const dir = await useRealArtifacts("desk-1");
      writeFileSync(join(dir, "a.png"), png(10, 10));
      createSessionStore(runningSession({ agentLaunchId: "launch-a", workspaceId: "desk-1" }));
      allowConsent();
      const service = await createService();
      try {
        await service.writeTaskStatus("api-1", {
          ...consentDeclaration,
          questions: [{ question: "Approve run --dry-run?", options: [], images: ["a.png"] }],
        });
        const request = (await service.get("api-1")).request;
        if (request?.kind !== "consent") throw new Error("expected a consent request");
        expect(request.imageBytes).toEqual([png(10, 10).length]);
        expect(
          readFileSync(join(artifactDirForSession("desk-1"), request.manifestArtifact), "utf8"),
        ).toContain("--dry-run");
      } finally {
        service.dispose();
      }
    });

    it.each([
      ["cleared", { state: "clear" as const, agentLaunchId: "launch-a" }],
      ["replaced by a question", declaration],
    ])("rejects an answer to a consent whose declaration was %s", async (_label, next) => {
      createSessionStore(runningSession({ agentLaunchId: "launch-a" }));
      allowConsent();
      const service = await createService();
      try {
        const first = await service.writeTaskStatus("api-1", consentDeclaration);
        const request = (await service.get("api-1")).request;
        if (request?.kind !== "consent") throw new Error("expected a consent request");
        await service.writeTaskStatus("api-1", { ...next, revision: first.revision });
        const send = vi.spyOn(service, "send").mockResolvedValue({} as SessionView);
        const writes = writeInterfaceConsentMock.mock.calls.length;

        await expect(
          service.answerRequest("api-1", {
            kind: "consent_decision",
            challenge: request.id,
            decision: "approved",
          }),
        ).rejects.toMatchObject({ name: "ConsentRejectedError", reason: "superseded" });
        expect(writeInterfaceConsentMock.mock.calls.length).toBe(writes);
        expect(send).not.toHaveBeenCalled();
      } finally {
        service.dispose();
      }
    });
  });

  describe("Telegram questions, one at a time", () => {
    const firstPost = ["Question 1/2", "", "Deploy now?", "", "1. Yes", "2. Later"].join("\n");
    const secondPost = ["Question 2/2", "", "Which targets?", "", "1. Web", "2. CLI"].join("\n");

    it.each([false, true])(
      "deletes only the accepted app question after its pending post settles (partial=%s)",
      async (partial) => {
        const { recordTelegramMessages } =
          await vi.importActual<typeof metadata>("../../src/metadata.js");
        recordTelegramMessagesMock.mockImplementation(recordTelegramMessages);
        recordTelegramMessages(
          TEST_DATA_DIR,
          "api",
          "agentChat",
          { sessionId: "api-1", chatId: -1001 },
          [90],
        );
        const service = await telegramService();
        holdFinalAnswerDelivery(service);
        let releaseSend = () => {};
        const sendHeld = new Promise<void>((resolve) => {
          releaseSend = resolve;
        });
        try {
          sendTelegramReplyMock
            .mockImplementationOnce(async () => {
              await sendHeld;
              if (partial) throw new TelegramReplyPartialError("Incomplete album", [11, 12]);
              return { messageIds: [11, 12] };
            })
            .mockResolvedValueOnce({ messageIds: [13] });
          if (partial)
            deleteTelegramMessageMock.mockRejectedValueOnce(new Error("Delete rejected"));
          const { request } = await service.writeTaskStatus("api-1", twoQuestions);
          const post = (
            service as unknown as { postTelegramQuestion(sessionId: string): Promise<void> }
          ).postTelegramQuestion.bind(service);
          const posting = post("api-1");
          const overlapping = post("api-1");
          await vi.waitFor(() => expect(sendTelegramReplyMock).toHaveBeenCalledOnce());
          const answer = {
            kind: "option" as const,
            requestId: request?.id ?? "",
            questionIndex: 0,
            value: "deploy",
          };
          await expect(
            service.answerRequest("api-1", { ...answer, questionIndex: 1 }, "ui"),
          ).rejects.toThrow("Question 1/2 is current");
          await service.answerRequest("api-1", answer, "ui");
          await expect(service.answerRequest("api-1", answer, "ui")).rejects.toThrow(
            "Question 2/2 is current",
          );
          await vi.waitFor(() => expect(sendTelegramReplyMock).toHaveBeenCalledTimes(2));
          expect(sendTelegramReplyMock.mock.calls[1]?.[2]).toBe(secondPost);
          expect(deleteTelegramMessageMock).not.toHaveBeenCalled();

          releaseSend();
          await Promise.all([posting, overlapping]);
          await vi.waitFor(() => expect(deleteTelegramMessageMock).toHaveBeenCalledTimes(2));
          expect(deleteTelegramMessageMock.mock.calls).toEqual([
            [telegramSource, -1001, 11],
            [telegramSource, -1001, 12],
          ]);
          await service.answerRequest(
            "api-1",
            {
              kind: "options",
              requestId: answer.requestId,
              questionIndex: 1,
              values: ["web"],
            },
            "ui",
          );
          await vi.waitFor(() => expect(deleteTelegramMessageMock).toHaveBeenCalledTimes(3));
          expect(deleteTelegramMessageMock).toHaveBeenLastCalledWith(telegramSource, -1001, 13);
          expect(readSessionMock(TEST_DATA_DIR, "api-1")?.queuedMessages?.messages).toEqual([
            "Answers to your questions:\n1. Deploy now?\ndeploy\n2. Which targets?\nweb",
          ]);
          expect(sendTelegramReplyMock).toHaveBeenCalledTimes(2);
        } finally {
          releaseSend();
          service.dispose();
        }
      },
    );

    it("deletes an app-answered question from General without creating or settling a topic", async () => {
      const { recordTelegramMessages, writeTelegramAllocation, readTelegramAllocation } =
        await vi.importActual<typeof metadata>("../../src/metadata.js");
      recordTelegramMessagesMock.mockImplementation(recordTelegramMessages);
      const service = await telegramService();
      holdFinalAnswerDelivery(service);
      try {
        readTelegramReplyTargetMock.mockReturnValue(null);
        writeTelegramAllocation(TEST_DATA_DIR, {
          sessionId: "api-1",
          attemptId: "test-attempt",
          route: {
            projectId: "api",
            sourceId: "agentChat",
            chatId: -1001,
            credentialHash: createHash("sha256").update(telegramSource.token).digest("hex"),
            provenance: "retained",
          },
          phase: "unknown",
        });
        sendTelegramReplyMock.mockResolvedValueOnce({ messageIds: [21] });
        const { request } = await service.writeTaskStatus("api-1", declaration);
        await advanceTicks(1);
        await vi.waitFor(() => expect(recordTelegramMessagesMock).toHaveBeenCalledOnce());
        expect(sendTelegramReplyMock).toHaveBeenCalledWith(
          telegramSource,
          { chatId: -1001 },
          expect.stringContaining("Topic unavailable"),
          expect.anything(),
        );
        await service.answerRequest(
          "api-1",
          {
            kind: "option",
            requestId: request?.id ?? "",
            questionIndex: 0,
            value: "deploy",
          },
          "ui",
        );
        await vi.waitFor(() =>
          expect(deleteTelegramMessageMock).toHaveBeenCalledExactlyOnceWith(
            telegramSource,
            -1001,
            21,
          ),
        );
        expect(readTelegramAllocation(TEST_DATA_DIR, "api-1")?.phase).toBe("unknown");
        expect(createTelegramTopicMock).not.toHaveBeenCalled();
      } finally {
        service.dispose();
      }
    });

    it("S10/S10d/S10f: posts the current question, the next after an answer, never twice", async () => {
      const { recordTelegramMessages } =
        await vi.importActual<typeof metadata>("../../src/metadata.js");
      recordTelegramMessagesMock.mockImplementation(recordTelegramMessages);
      sendTelegramReplyMock.mockResolvedValueOnce({ messageIds: [41] });
      const service = await telegramService();
      try {
        const { request } = await service.writeTaskStatus("api-1", twoQuestions);
        await advanceTicks(1);
        await vi.waitFor(() => expect(sendTelegramReplyMock).toHaveBeenCalledTimes(1));
        await vi.waitFor(() => expect(recordTelegramMessagesMock).toHaveBeenCalledOnce());
        expect(sendTelegramReplyMock.mock.calls[0]?.[2]).toBe(firstPost);
        expect(sendTelegramReplyMock.mock.calls[0]?.[3]).toMatchObject({
          buttons: [
            expect.objectContaining({ text: "Yes" }),
            expect.objectContaining({ text: "Later" }),
          ],
        });
        expect(readTelegramReplyTargetMock()).toMatchObject({
          lastPostedQuestion: `${request?.id}:0`,
        });
        // Request-bound buttons keep the 24h expiry; plain agent buttons get 30 days.
        const offered = writeTelegramOfferMock.mock.calls[0]?.[3] as { expiresAt: string }[];
        const ttl = Date.parse(offered[0]?.expiresAt ?? "") - Date.now();
        expect(ttl).toBeGreaterThan(24 * 60 * 60_000 - 60_000);
        expect(ttl).toBeLessThanOrEqual(24 * 60 * 60_000);

        // Q1 answered by one source (a Telegram click), Q2 by another (HTTP).
        vi.spyOn(service, "send").mockResolvedValue({} as SessionView);
        await service.answerRequest("api-1", {
          kind: "option",
          requestId: request?.id ?? "",
          questionIndex: 0,
          value: "deploy",
        });
        await vi.waitFor(() => expect(sendTelegramReplyMock).toHaveBeenCalledTimes(2));
        expect(retireTelegramRequestChoicesMock).toHaveBeenCalledWith(
          TEST_DATA_DIR,
          "api",
          "agentChat",
          "api-1",
          request?.id,
          0,
        );
        expect(sendTelegramReplyMock.mock.calls[1]?.[2]).toBe(secondPost);
        expect(deleteTelegramMessageMock).not.toHaveBeenCalled();
        // A multi-select is answered by typing numbers: no buttons.
        expect(sendTelegramReplyMock.mock.calls[1]?.[3]).not.toHaveProperty("buttons");

        await advanceTicks(3);
        expect(sendTelegramReplyMock).toHaveBeenCalledTimes(2);
      } finally {
        service.dispose();
      }
    });

    it("posts the question once across restart and deletes the recorded post on app answer", async () => {
      const { recordTelegramMessages } =
        await vi.importActual<typeof metadata>("../../src/metadata.js");
      recordTelegramMessagesMock.mockImplementation(recordTelegramMessages);
      sendTelegramReplyMock.mockResolvedValueOnce({ messageIds: [31] });
      const first = await telegramService();
      let recorded: SessionRecord | null | undefined;
      let requestId: string | undefined;
      try {
        const { request } = await first.writeTaskStatus("api-1", declaration);
        requestId = request?.id;
        await advanceTicks(1);
        await vi.waitFor(() => expect(sendTelegramReplyMock).toHaveBeenCalledTimes(1));
        readTelegramReplyTargetMock.mockReturnValue({
          ...readTelegramReplyTargetMock(),
          lastPostedQuestion: `${requestId}:0`,
        });
        await first.send("api-1", { message: "review lane notice", queue: false });
        expect((await first.get("api-1")).request).toMatchObject({ id: requestId });
        mockClaudeJsonlState("working");
        await advanceTicks(1);
        recorded = readSessionMock(TEST_DATA_DIR, "api-1");
      } finally {
        first.dispose();
      }
      const service = await telegramService();
      try {
        createSessionStore({ ...(recorded as SessionRecord) });
        readTelegramReplyTargetMock.mockReturnValue({
          ...readTelegramReplyTargetMock(),
          lastPostedQuestion: `${requestId}:0`,
        });
        mockClaudeJsonlState("waiting", { lastMtimeMs: Date.now() - 30_000 });
        await advanceTicks(3);
        expect((await service.get("api-1")).request).toMatchObject({ id: requestId });
        expect(sendTelegramReplyMock).toHaveBeenCalledTimes(1);
        expect(sendDesktopNotificationMock).toHaveBeenCalledTimes(1);
        holdFinalAnswerDelivery(service);
        await service.answerRequest(
          "api-1",
          {
            kind: "option",
            requestId: requestId ?? "",
            questionIndex: 0,
            value: "wait",
          },
          "ui",
        );
        await vi.waitFor(() =>
          expect(deleteTelegramMessageMock).toHaveBeenCalledExactlyOnceWith(
            telegramSource,
            -1001,
            31,
          ),
        );
      } finally {
        service.dispose();
      }
    });

    it("posts a question once when two posts race", async () => {
      const service = await telegramService();
      try {
        await service.writeTaskStatus("api-1", twoQuestions);
        const post = (
          service as unknown as { postTelegramQuestion(sessionId: string): Promise<void> }
        ).postTelegramQuestion.bind(service);
        await Promise.all([post("api-1"), post("api-1")]);
        expect(sendTelegramReplyMock).toHaveBeenCalledOnce();
      } finally {
        service.dispose();
      }
    });

    it("S10e: after a restart between an answer and its post, the next question posts once", async () => {
      const store = createSessionStore(runningSession({ agentLaunchId: "launch-a" }));
      const first = await createService();
      const { request } = await first.writeTaskStatus("api-1", twoQuestions);
      vi.spyOn(first, "send").mockResolvedValue({} as SessionView);
      await first.answerRequest("api-1", {
        kind: "option",
        requestId: request?.id ?? "",
        questionIndex: 0,
        value: "wait",
      });
      first.dispose();
      const recorded = store.get("api-1");
      const service = await telegramService();
      try {
        // telegramService() reset the store: put the answered request back.
        createSessionStore({ ...(recorded as SessionRecord) });
        readTelegramReplyTargetMock.mockReturnValue({
          ...readTelegramReplyTargetMock(),
          lastPostedQuestion: `${request?.id}:0`,
        });
        await advanceTicks(1);
        await vi.waitFor(() => expect(sendTelegramReplyMock).toHaveBeenCalledTimes(1));
        expect(sendTelegramReplyMock.mock.calls[0]?.[2]).toBe(secondPost);
        await advanceTicks(3);
        expect(sendTelegramReplyMock).toHaveBeenCalledTimes(1);
      } finally {
        service.dispose();
      }
    });
  });

  describe("Telegram request notice", () => {
    it("posts photos in declared order once and never resends after a partial failure", async () => {
      const dir = await useRealArtifacts();
      writeFileSync(join(dir, "a.png"), png(10, 10));
      writeFileSync(join(dir, "b.png"), png(20, 10));
      const service = await telegramService();
      try {
        sendTelegramReplyMock.mockRejectedValueOnce(
          new Error("Telegram reply failed after 2 photo(s) were sent; resend the text"),
        );
        await service.writeTaskStatus("api-1", {
          ...declaration,
          questions: [{ ...deployQuestion, images: ["b.png", "a.png"] }],
        });
        await advanceTicks(1);
        await vi.waitFor(() => expect(sendTelegramReplyMock).toHaveBeenCalledTimes(1));
        expect(noticeImages()).toEqual(["b.png", "a.png"]);
        expect(sendTelegramReplyMock.mock.calls[0]?.[2]).toContain("Deploy now?");

        await advanceTicks(3);
        expect(sendTelegramReplyMock).toHaveBeenCalledTimes(1);
        expect(
          logSpurEventMock.mock.calls.filter(
            ([, entry]) => (entry as { event?: string }).event === "source.telegram.notify_failed",
          ),
        ).toHaveLength(1);
      } finally {
        service.dispose();
      }
    });

    it("drops an image swapped for an outside symlink and keeps text and buttons", async () => {
      const dir = await useRealArtifacts();
      writeFileSync(join(dir, "a.png"), png(10, 10));
      const service = await telegramService();
      try {
        await service.writeTaskStatus("api-1", {
          ...declaration,
          questions: [{ ...deployQuestion, images: ["a.png"] }],
        });
        const outside = join(TEST_DATA_DIR, "outside.png");
        writeFileSync(outside, png(10, 10));
        rmSync(join(dir, "a.png"));
        symlinkSync(outside, join(dir, "a.png"));

        await advanceTicks(1);
        await vi.waitFor(() => expect(sendTelegramReplyMock).toHaveBeenCalledTimes(1));
        expect(noticeImages()).toEqual([]);
        expect(sendTelegramReplyMock.mock.calls[0]?.[2]).toContain("Deploy now?");
        expect(sendTelegramReplyMock.mock.calls[0]?.[3]).toMatchObject({
          buttons: [
            expect.objectContaining({ text: "Yes" }),
            expect.objectContaining({ text: "Later" }),
          ],
        });
        expect(logSpurEventMock).toHaveBeenCalledWith(
          TEST_DATA_DIR,
          expect.objectContaining({ event: "source.telegram.request_images_skipped" }),
        );
      } finally {
        service.dispose();
      }
    });
  });

  describe("human send on a Codex MCP permission dialog", () => {
    function codexSession(overrides: Partial<SessionRecord> = {}) {
      return runningSession({ agent: "codex", launchCommand: "codex", ...overrides });
    }

    it("cancels the dialog with option 4, then types the text directly", async () => {
      createSessionStore(codexSession());
      captureTmuxPaneOrEmptyMock.mockResolvedValue(CODEX_DIALOG);
      sendMenuSelectionKeysMock.mockImplementationOnce(async () => {
        captureTmuxPaneOrEmptyMock.mockResolvedValue("");
      });
      mockTimerPromisesSleepWithFakeTimers();
      const service = await createService();
      try {
        await service.send("api-1", { message: "use the cache instead" }, { human: true });

        expect(sendMenuSelectionKeysMock).toHaveBeenCalledExactlyOnceWith("api-1", 3);
        expect(sendMessageToTmuxMock.mock.calls.map((call) => call[1])).toEqual([
          "use the cache instead",
        ]);
        expect(sendMenuSelectionKeysMock.mock.invocationCallOrder[0]).toBeLessThan(
          sendMessageToTmuxMock.mock.invocationCallOrder[0] ?? 0,
        );
      } finally {
        service.dispose();
      }
    });

    it("types nothing and rejects 409 native_prompt_active when the dialog stays up", async () => {
      createSessionStore(codexSession());
      captureTmuxPaneOrEmptyMock.mockResolvedValue(CODEX_DIALOG);
      mockTimerPromisesSleepWithFakeTimers();
      const service = await createService();
      try {
        await expect(
          service.send("api-1", { message: "use the cache instead" }, { human: true }),
        ).rejects.toMatchObject({ statusCode: 409, payload: { code: "native_prompt_active" } });
        expect(sendMenuSelectionKeysMock).toHaveBeenCalledOnce();
        expect(sendMessageToTmuxMock).not.toHaveBeenCalled();
      } finally {
        service.dispose();
      }
    });

    it("sends no key when no dialog renders", async () => {
      createSessionStore(codexSession());
      const service = await createService();
      try {
        await service.send("api-1", { message: "carry on", queue: false }, { human: true });
        expect(sendMenuSelectionKeysMock).not.toHaveBeenCalled();
        expect(sendMessageToTmuxMock.mock.calls.map((call) => call[1])).toEqual(["carry on"]);
      } finally {
        service.dispose();
      }
    });

    it("human dialog override retires the question and persists its attachment", async () => {
      createSessionStore(codexSession({ agentLaunchId: "launch-a" }));
      const service = await createService();
      try {
        const { revision } = await service.writeTaskStatus("api-1", declaration);
        captureTmuxPaneOrEmptyMock.mockResolvedValue(CODEX_DIALOG);
        sendMenuSelectionKeysMock.mockImplementationOnce(async () => {
          captureTmuxPaneOrEmptyMock.mockResolvedValue("");
        });
        mockTimerPromisesSleepWithFakeTimers();
        await service.send(
          "api-1",
          { message: "see file", attachments: [{ name: "data.csv", data: "eA==" }] },
          { human: true },
        );
        expect(sendMessageToTmuxMock.mock.calls[0]?.[1]).toMatch(/^\[Attached file: .*data\.csv\]/);
        expect(setSessionArtifactUserAddedMock).toHaveBeenCalledOnce();
        expect((await service.readTaskStatus("api-1")).revision).toBe(revision + 1);
        expect((await service.get("api-1")).request).toBeUndefined();
      } finally {
        service.dispose();
      }
    });

    it("a store gesture retires the question without cancelling the dialog", async () => {
      createSessionStore(codexSession({ agentLaunchId: "launch-a" }));
      const service = await createService();
      try {
        const { revision } = await service.writeTaskStatus("api-1", declaration);
        captureTmuxPaneOrEmptyMock.mockResolvedValue(CODEX_DIALOG);
        mockTimerPromisesSleepWithFakeTimers();
        await service.send(
          "api-1",
          { message: "from the page", queue: true },
          { human: true, keepDialog: true },
        );
        expect(sendMenuSelectionKeysMock).not.toHaveBeenCalled();
        expect((await service.readTaskStatus("api-1")).revision).toBeGreaterThan(revision);
        expect((await service.get("api-1")).request).toBeUndefined();
      } finally {
        service.dispose();
      }
    });

    it("deliver with dismissNativePrompt cancels before typing", async () => {
      createSessionStore(codexSession());
      captureTmuxPaneOrEmptyMock.mockResolvedValueOnce(CODEX_DIALOG).mockResolvedValue("");
      mockTimerPromisesSleepWithFakeTimers();
      const service = await createService();
      try {
        await service.deliver("api-1", "telegram text", { dismissNativePrompt: true });
        expect(sendMenuSelectionKeysMock).toHaveBeenCalledExactlyOnceWith("api-1", 3);
        expect(sendMessageToTmuxMock.mock.calls.map((call) => call[1])).toEqual(["telegram text"]);
      } finally {
        service.dispose();
      }
    });

    it.each(["capture", "cancel"] as const)(
      "stops guarded delivery when permission changes during dialog %s",
      async (phase) => {
        createSessionStore(codexSession());
        mockTimerPromisesSleepWithFakeTimers();
        const service = await createService();
        let allowed = true;
        const observeDelivery = vi.fn();
        captureTmuxPaneOrEmptyMock
          .mockImplementationOnce(async () => {
            if (phase === "capture") allowed = false;
            return CODEX_DIALOG;
          })
          .mockResolvedValue(CODEX_DIALOG);
        sendMenuSelectionKeysMock.mockImplementationOnce(async () => {
          allowed = false;
        });
        try {
          await service.deliver("api-1", "guarded trigger text", {
            dismissNativePrompt: true,
            allowDelivery: () => allowed,
            sensitive: true,
            human: true,
            observeDelivery,
          });

          expect(allowed).toBe(false);
          expect(sendMenuSelectionKeysMock).toHaveBeenCalledTimes(phase === "capture" ? 0 : 1);
          expect(sendMessageToTmuxMock).not.toHaveBeenCalled();
          expect(sendSensitiveMessageToTmuxMock).not.toHaveBeenCalled();
          expect(observeDelivery).not.toHaveBeenCalled();
        } finally {
          service.dispose();
        }
      },
    );

    it("bound final input custody prevents a native dialog action and lets a human queue", async () => {
      const store = createSessionStore({ ...codexSession(), submitInputReceipt: null });
      captureTmuxPaneOrEmptyMock.mockResolvedValue(CODEX_DIALOG);
      const service = await createService();
      try {
        await expect(
          service.deliver("api-1", "direct text", { dismissNativePrompt: true }),
        ).rejects.toThrow("Delivery is unconfirmed");
        const result = await service.send("api-1", { message: "queued text" }, { human: true });
        expect(result.submitInputUnknown).toBe(true);
        expect(store.get("api-1")?.queuedMessages?.messages).toEqual(["queued text"]);
        expect(sendMenuSelectionKeysMock).not.toHaveBeenCalled();
        expect(sendMessageToTmuxMock).not.toHaveBeenCalled();
      } finally {
        service.dispose();
      }
    });
  });
});
