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
  disposeSessionServiceHarness,
  loadConfigMock,
  loadSessionServiceModule,
  logSpurEventMock,
  mockClaudeJsonlState,
  mockTimerPromisesSleepWithFakeTimers,
  readClaudeJsonlStateMock,
  readCurrentBranchMock,
  readInterfaceConsentMock,
  readSessionArtifactMock,
  readTelegramBindingsMock,
  readTelegramReplyTargetMock,
  resetSessionServiceHarness,
  retireTelegramRequestChoicesMock,
  runningSession,
  sendMenuSelectionKeysMock,
  sendMessageToTmuxMock,
  sendTelegramReplyMock,
  writeInterfaceConsentMock,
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

const CODEX_DIALOG = [
  'Allow the docs MCP server to run tool "search"?',
  "› 1. Allow                   Run the tool and continue.",
  "  2. Allow for this session",
  "  3. Always allow",
  "  4. Cancel",
].join("\n");

async function createService() {
  const { SessionService } = await loadSessionServiceModule();
  return new SessionService("/tmp/spur.yaml", "2026-03-18T10:00:00.000Z", {
    deferBackgroundLoops: true,
  });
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
async function telegramService(record?: SessionRecord) {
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
  beforeEach(async () => {
    testAccounts = [];
    await resetSessionServiceHarness(() => testAccounts);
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
      createSessionStore(runningSession({ agentLaunchId: "launch-a" }));
      const service = await createService();
      try {
        const { request } = await service.writeTaskStatus("api-1", declaration);
        const at = { requestId: request?.id ?? "", questionIndex: 0 };
        const send = vi.spyOn(service, "send").mockResolvedValue({} as SessionView);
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
        expect(send).toHaveBeenCalledOnce();
        expect(send.mock.calls[0]?.[1].message).toMatch(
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
      createSessionStore(runningSession({ agentLaunchId: "launch-a" }));
      const service = await createService();
      try {
        const { request } = await service.writeTaskStatus("api-1", twoQuestions);
        const requestId = request?.id ?? "";
        const send = vi.spyOn(service, "send").mockResolvedValue({} as SessionView);
        const events: SessionAttentionEvent[] = [];
        service.attentionEvents.subscribe((event) => events.push(event));

        await service.answerRequest("api-1", {
          kind: "option",
          requestId,
          questionIndex: 0,
          value: "wait",
        });
        expect(send).not.toHaveBeenCalled();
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
        expect(send).toHaveBeenCalledOnce();
        expect(send.mock.calls[0]?.[1].message).toMatch(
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
        const send = vi.spyOn(service, "send").mockResolvedValue({} as SessionView);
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
        expect(send).toHaveBeenCalledOnce();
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
      sendMessageToTmuxMock.mockImplementationOnce(async () => {
        duringDelivery.push(await listed());
      });
      await service.answerRequest("api-1", {
        kind: "option",
        requestId: request?.id ?? "",
        questionIndex: 0,
        value: "deploy",
      });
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
      createSessionStore(runningSession());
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

    async function consentEvent(service: Awaited<ReturnType<typeof createService>>) {
      const view = await service.get("api-1");
      if (view.request?.kind !== "consent") throw new Error("expected a consent request");
      const event: SessionAttentionEvent = {
        kind: "attention",
        sessionId: view.id,
        attention: "needs_input",
        origin: "declared",
        request: view.request,
        view,
      };
      const notify = () =>
        (
          service as unknown as { telegramAttention(event: SessionAttentionEvent): Promise<void> }
        ).telegramAttention(event);
      return { notify };
    }

    it("reconciles consent after binding on an unchanged edge without changing the request", async () => {
      allowConsent();
      const service = await telegramService();
      try {
        const target = readTelegramReplyTargetMock();
        readTelegramReplyTargetMock.mockReturnValue(null);
        await service.writeTaskStatus("api-1", consentDeclaration);
        const original = await service.readTaskStatus("api-1");
        const consent = readInterfaceConsentMock();
        await advanceTicks(2);
        expect(sendTelegramReplyMock).not.toHaveBeenCalled();
        expect(writeTelegramOfferMock).not.toHaveBeenCalled();
        expect(readInterfaceConsentMock().telegramDelivery).toBe("unattempted");

        readTelegramReplyTargetMock.mockReturnValue(target);
        await advanceTicks(3);
        expect(sendTelegramReplyMock).toHaveBeenCalledOnce();
        expect(readInterfaceConsentMock()).toMatchObject({
          challenge: consent.challenge,
          generation: consent.generation,
          telegramDelivery: "delivered",
        });
        expect(await service.readTaskStatus("api-1")).toEqual(original);
        expect(writeTelegramOfferMock.mock.calls[0]?.[3]).toEqual([
          expect.objectContaining({
            sessionId: "api-1",
            interfaceConsent: { challenge: consent.challenge, decision: "approved" },
          }),
          expect.objectContaining({
            interfaceConsent: { challenge: consent.challenge, decision: "rejected" },
          }),
        ]);
      } finally {
        service.dispose();
      }
    });

    it("reconciles unattempted consent on startup and keeps acknowledged delivery across restart", async () => {
      allowConsent();
      const store = createSessionStore(runningSession({ agentLaunchId: "launch-a" }));
      const first = await createService();
      await first.writeTaskStatus("api-1", consentDeclaration);
      first.dispose();
      const record = store.get("api-1") as SessionRecord;
      const second = await telegramService(record);
      await vi.waitFor(() => expect(sendTelegramReplyMock).toHaveBeenCalledOnce());
      second.dispose();
      const third = await telegramService(record);
      try {
        await advanceTicks(3);
        expect(sendTelegramReplyMock).toHaveBeenCalledOnce();
        expect(readInterfaceConsentMock().telegramDelivery).toBe("delivered");
      } finally {
        third.dispose();
      }
    });

    it("claims consent before sending so racing posts and ambiguous failures never replay", async () => {
      allowConsent();
      const service = await telegramService();
      try {
        await service.writeTaskStatus("api-1", consentDeclaration);
        const { notify } = await consentEvent(service);
        let rejectSend: (error: Error) => void = () => {};
        let started: () => void = () => {};
        const sending = new Promise<void>((resolve) => {
          started = resolve;
        });
        sendTelegramReplyMock.mockImplementationOnce(() => {
          expect(readInterfaceConsentMock().telegramDelivery).toBe("unknown");
          started();
          return new Promise((_resolve, reject) => {
            rejectSend = reject;
          });
        });
        const first = notify();
        await sending;
        await Promise.all([notify(), notify()]);
        expect(sendTelegramReplyMock).toHaveBeenCalledOnce();
        rejectSend(new Error("Reply outcome unknown after partial photo delivery"));
        await first;
        await advanceTicks(3);
        expect(sendTelegramReplyMock).toHaveBeenCalledOnce();
        expect(readInterfaceConsentMock().telegramDelivery).toBe("unknown");

        service.dispose();
        // Keep the declaration and consent metadata; rebuild only the service.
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

    it.each([undefined, "unknown", "delivered"] as const)(
      "never replays consent with legacy or attempted delivery state %s",
      async (telegramDelivery) => {
        allowConsent();
        const service = await telegramService();
        try {
          await service.writeTaskStatus("api-1", consentDeclaration);
          const { telegramDelivery: _delivery, ...record } =
            readInterfaceConsentMock() as InterfaceConsent;
          writeInterfaceConsentMock(TEST_DATA_DIR, {
            ...record,
            ...(telegramDelivery ? { telegramDelivery } : {}),
          });
          await advanceTicks(3);
          expect(sendTelegramReplyMock).not.toHaveBeenCalled();
          expect(writeTelegramOfferMock).not.toHaveBeenCalled();
        } finally {
          service.dispose();
        }
      },
    );

    it.each<[string, Partial<InterfaceConsent>]>([
      ["expired", { expiresAt: "2026-03-18T10:04:00.000Z" }],
      ["superseded", { challenge: "another-challenge" }],
      ["another requester", { session: "api-2" }],
      ["another authority", { authority: "desk-2" }],
      ["another project", { projectId: "other" }],
      ["another branch", { branch: "feature/other" }],
      ["decided", { decision: "approved" }],
    ])("rejects a stale attention event when consent is %s", async (_reason, changes) => {
      allowConsent();
      const service = await telegramService();
      try {
        await service.writeTaskStatus("api-1", consentDeclaration);
        const { notify } = await consentEvent(service);
        writeInterfaceConsentMock(TEST_DATA_DIR, { ...readInterfaceConsentMock(), ...changes });
        await notify();
        expect(sendTelegramReplyMock).not.toHaveBeenCalled();
        expect(writeTelegramOfferMock).not.toHaveBeenCalled();
      } finally {
        service.dispose();
      }
    });

    it.each(["removed", "changed forum", "foreign owner"] as const)(
      "keeps consent unattempted when its binding is %s",
      async (reason) => {
        allowConsent();
        const service = await telegramService();
        try {
          await service.writeTaskStatus("api-1", consentDeclaration);
          const { notify } = await consentEvent(service);
          const config = (service as unknown as { config: ReturnType<typeof baseConfig> }).config;
          if (reason === "removed") config.projects.api.sources = {};
          if (reason === "changed forum")
            config.projects.api.sources = { agentChat: { ...telegramSource, chatId: -2002 } };
          if (reason === "foreign owner")
            readTelegramBindingsMock.mockReturnValue(
              new Map([["-1001:22", { chatId: -1001, messageThreadId: 22, sessionId: "api-2" }]]),
            );
          await notify();
          expect(sendTelegramReplyMock).not.toHaveBeenCalled();
          expect(writeTelegramOfferMock).not.toHaveBeenCalled();
          expect(readInterfaceConsentMock().telegramDelivery).toBe("unattempted");
        } finally {
          service.dispose();
        }
      },
    );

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
  });
});
