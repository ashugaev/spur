// First import: registers the harness's vi.mock()s before any src module below loads.
import {
  type TestAccount,
  TEST_DATA_DIR,
  artifactDirForSession,
  baseConfig,
  captureTmuxPaneOrEmptyMock,
  consentPolicyMock,
  consentRepositoryMock,
  createSessionStore,
  createAgentSubmitAckBindingMock,
  disposeSessionServiceHarness,
  loadConfigMock,
  isProcessRunningInTmuxMock,
  loadSessionServiceModule,
  logSpurEventMock,
  mockClaudeJsonlState,
  mockTimerPromisesSleepWithFakeTimers,
  readClaudeJsonlStateMock,
  readCurrentBranchMock,
  readInterfaceConsentMock,
  readSessionArtifactMock,
  readTelegramReplyTargetMock,
  resetSessionServiceHarness,
  resumeAgentSubmitAckBindingMock,
  retireTelegramRequestChoicesMock,
  runningSession,
  sendInterruptKeysToTmuxMock,
  sendMenuSelectionKeysMock,
  sendMessageToTmuxMock,
  sendSubmitKeyToTmuxMock,
  sendTelegramReplyMock,
  writeInterfaceConsentMock,
  writeSessionMock,
  writeTelegramOfferMock,
} from "../helpers/session-service-harness.js";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as sessionArtifactsModule from "../../src/session-artifacts.js";
import type { InterfaceConsent } from "../../src/review-interface-consent.js";
import type { SessionAttentionEvent } from "../../src/session-request.js";
import type { TelegramPhoto } from "../../src/telegram-source-state.js";
import type { SessionRecord, SessionView } from "../../src/types.js";
import type { SessionLifecycleRegister } from "../../src/session-lifecycle.js";
import type { sendMessageToTmux } from "../../src/runtime-tmux.js";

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

// Monitor-driven service bound to a forum topic; the first tick is the baseline.
async function telegramService() {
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
  });
  createSessionStore(runningSession({ agentLaunchId: "launch-a" }));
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
          service.answerRequest("api-1", { ...at, kind: "option", value: "nope" }),
        ).rejects.toMatchObject({ statusCode: 400, code: "invalid_answer" });
        const answers = await Promise.allSettled([
          service.answerRequest("api-1", { ...at, kind: "option", value: "deploy" }),
          service.answerRequest("api-1", { ...at, kind: "text", text: "ship it" }),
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
          activity: Date,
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
            submitInputReceipt: {
              requestId: f.requestId,
              revision: originalBinding?.[0]?.revision,
              at: f.current().submitUnconfirmedAt,
            },
            queuedMessages: { messages: [bundle] },
            finalQuestionAnswers: originalBinding,
          });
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
          await expect(restarted.flushQueuedMessage("api-1", bundle)).rejects.toThrow(
            "Input placement is unconfirmed",
          );
          await expect(restarted.submitPendingLaunch("api-1")).rejects.toThrow(
            "Input placement is unconfirmed",
          );
          for (const action of ["retry", "dismiss"] as const) {
            await expect(restarted.resolveSubmitFailure("api-1", action)).rejects.toThrow(
              "Input placement is unconfirmed",
            );
          }
          await expect(restarted.removeQueuedMessage("api-1", bundle)).rejects.toThrow(
            "Input placement is unconfirmed",
          );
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
          expect(f.current().queuedMessages?.messages).toEqual([bundle]);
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
              submitInputReceipt: { requestId: f.requestId },
              submitUnconfirmedAt: expect.any(String),
              queuedMessages: original.queuedMessages,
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
          "Input placement is unconfirmed",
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
          "Final question answer changed during delivery",
        );
        expect(sendMessageInputMock).not.toHaveBeenCalled();
        expect(f.current().submitInputReceipt).toMatchObject({ requestId: f.requestId });
        expect(f.current().queuedMessages?.messages).toEqual([bundle]);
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
          expect(placed).toMatchObject({
            queuedMessageTyped: { message: bundle, ackBaseline: f.baseline },
            queuedMessages: { messages: [], awaitingPrompt: true },
            finalQuestionAnswers: [{ message: bundle, requestId: f.requestId }],
          });
          expect(placed.submitInputReceipt).toBeUndefined();
          expect(placed.submitUnconfirmedAt).toBeUndefined();
          expect(await f.service.get("api-1")).not.toHaveProperty("submitInputUnknown");
          const dashboard = (await f.service.list({ view: "dashboard" }))[0];
          expect(dashboard).toBeDefined();
          expect(dashboard).not.toHaveProperty("submitInputUnknown");
          expect(dashboard).not.toHaveProperty("submitUnconfirmedAt");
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
        const receipt = { requestId: f.requestId, revision: binding.revision, at };
        const unresolved: SessionRecord = {
          ...current,
          submitInputReceipt: receipt,
          submitUnconfirmedAt: at,
          queuedMessageTyped: { message: bundle, typedAt: at, ackBaseline: f.baseline },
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
          "Input placement is unconfirmed",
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
        await f.service.send("api-1", { message: "unrelated" });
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
        await service.send("api-1", { message: "CI failed on main", queue: false });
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
      "a %sed queued message carries the answers it retires ahead of its text",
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
          expect(sendMessageToTmuxMock.mock.calls.map((call) => call[1])).toEqual([
            `${answeredBefore}\ndeliver me`,
          ]);
          expect(store.get("api-1")?.queuedMessages?.messages).toEqual(["held"]);
          expect(store.get("api-1")?.taskStatus).toBeUndefined();
          expect(store.get("api-1")?.queuedMessageTyped).toBeUndefined();
          // A restart finds no typed marker to recover: nothing is typed again.
          const restarted = await createService();
          try {
            await (
              restarted as unknown as {
                recoverTypedQueuedMessage(sessionId: string): Promise<void>;
              }
            ).recoverTypedQueuedMessage("api-1");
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
          queuedMessageTyped: { message: `${answeredBefore}\ndeliver me` },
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
          queuedMessageTyped: { message: `${answeredBefore}\ndeliver me` },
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
        await service.send("api-1", { message: "CI failed on main", queue: true });
        await service.send("api-1", { message: "CI failed on main", queue: true });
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
        await service.send("api-1", { message: "CI failed on main", queue: true });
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
        ).rejects.toThrow("Input placement is unconfirmed");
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
    const consentDeclaration = {
      state: "needs_input" as const,
      revision: 0,
      agentLaunchId: "launch-a",
      questions: [{ question: "Approve run --dry-run?", options: [], images: [] }],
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

    it("shows the next question after delivery retires the consent declaration", async () => {
      allowConsent();
      const service = await telegramService();
      try {
        await service.writeTaskStatus("api-1", consentDeclaration);
        await advanceTicks(1);
        await vi.waitFor(() => expect(sendTelegramReplyMock).toHaveBeenCalledTimes(1));
        expect(sendTelegramReplyMock.mock.calls[0]?.[2]).toContain("Surfaces:");

        await service.send("api-1", { message: "keep going", queue: false });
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

    it("S10/S10d/S10f: posts the current question, the next after an answer, never twice", async () => {
      const service = await telegramService();
      try {
        const { request } = await service.writeTaskStatus("api-1", twoQuestions);
        await advanceTicks(1);
        await vi.waitFor(() => expect(sendTelegramReplyMock).toHaveBeenCalledTimes(1));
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
        // A multi-select is answered by typing numbers: no buttons.
        expect(sendTelegramReplyMock.mock.calls[1]?.[3]).not.toHaveProperty("buttons");

        await advanceTicks(3);
        expect(sendTelegramReplyMock).toHaveBeenCalledTimes(2);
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
    function codexSession() {
      return runningSession({ agent: "codex", launchCommand: "codex" });
    }

    it("cancels the dialog with option 4, then types the text directly", async () => {
      createSessionStore(codexSession());
      captureTmuxPaneOrEmptyMock.mockResolvedValueOnce(CODEX_DIALOG).mockResolvedValue("");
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

    it("bound final input custody prevents a native dialog action and lets a human queue", async () => {
      const store = createSessionStore({ ...codexSession(), submitInputReceipt: null });
      captureTmuxPaneOrEmptyMock.mockResolvedValue(CODEX_DIALOG);
      const service = await createService();
      try {
        await expect(
          service.deliver("api-1", "direct text", { dismissNativePrompt: true }),
        ).rejects.toThrow("Input placement is unconfirmed");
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
