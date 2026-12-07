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
  readTelegramReplyTargetMock,
  resetSessionServiceHarness,
  runningSession,
  sendMenuSelectionKeysMock,
  sendMessageToTmuxMock,
  sendTelegramReplyMock,
  writeInterfaceConsentMock,
} from "../helpers/session-service-harness.js";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as sessionArtifactsModule from "../../src/session-artifacts.js";
import type { InterfaceConsent } from "../../src/review-interface-consent.js";
import type { SessionAttentionEvent } from "../../src/session-request.js";
import type { TelegramPhoto } from "../../src/telegram-source-state.js";
import type { SessionView } from "../../src/types.js";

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

const declaration = {
  state: "needs_input" as const,
  revision: 0,
  agentLaunchId: "launch-a",
  question: "Deploy now?",
  options: [
    { text: "Yes", value: "deploy" },
    { text: "Later", value: "wait" },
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
async function useRealArtifacts(): Promise<string> {
  const actual = await vi.importActual<typeof sessionArtifactsModule>(
    "../../src/session-artifacts.js",
  );
  readSessionArtifactMock.mockImplementation(actual.readSessionArtifact);
  const dir = actual.sessionArtifactsDir(TEST_DATA_DIR, "api-1");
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
  beforeEach(async () => {
    testAccounts = [];
    await resetSessionServiceHarness(() => testAccounts);
    mockClaudeJsonlState("waiting");
  });
  afterEach(async () => {
    await disposeSessionServiceHarness();
  });

  describe("declared question", () => {
    it("shows on the view and keeps its id on an identical re-declare", async () => {
      createSessionStore(runningSession({ agentLaunchId: "launch-a" }));
      const service = await createService();
      try {
        const first = await service.writeTaskStatus("api-1", declaration);
        const view = await service.get("api-1");
        expect(view.request).toEqual({
          kind: "question",
          id: first.request?.id,
          question: "Deploy now?",
          options: declaration.options,
          images: [],
        });
        const again = await service.writeTaskStatus("api-1", {
          ...declaration,
          revision: first.revision,
        });
        expect(again.request?.id).toBe(first.request?.id);
        const changed = await service.writeTaskStatus("api-1", {
          ...declaration,
          revision: again.revision,
          question: "Deploy to staging?",
        });
        expect(changed.request?.id).not.toBe(first.request?.id);
      } finally {
        service.dispose();
      }
    });

    it("delivers one answer with source-free text, then rejects the stale one", async () => {
      createSessionStore(runningSession({ agentLaunchId: "launch-a" }));
      const service = await createService();
      try {
        const { request } = await service.writeTaskStatus("api-1", declaration);
        const requestId = request?.id ?? "";
        const send = vi.spyOn(service, "send").mockResolvedValue({} as SessionView);
        const events: SessionAttentionEvent[] = [];
        service.attentionEvents.subscribe((event) => events.push(event));

        await expect(
          service.answerRequest("api-1", { kind: "option", requestId, value: "nope" }),
        ).rejects.toMatchObject({ statusCode: 400, code: "invalid_answer" });
        const answers = await Promise.allSettled([
          service.answerRequest("api-1", { kind: "option", requestId, value: "deploy" }),
          service.answerRequest("api-1", { kind: "text", requestId, text: "ship it" }),
        ]);

        expect(answers.map((answer) => answer.status).sort()).toEqual(["fulfilled", "rejected"]);
        expect(answers.find((answer) => answer.status === "rejected")).toMatchObject({
          reason: { statusCode: 409, code: "request_superseded" },
        });
        expect(send).toHaveBeenCalledOnce();
        expect(send.mock.calls[0]?.[1].message).toMatch(
          /^Answer to your question: Deploy now\?\n(deploy|ship it)$/,
        );
        expect(events).toEqual([{ kind: "request_answered", sessionId: "api-1", requestId }]);
        expect((await service.get("api-1")).request).toBeUndefined();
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
      question: "Approve run --dry-run?",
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
        await service.writeTaskStatus("api-1", { ...declaration, images: ["b.png", "a.png"] });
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
        await service.writeTaskStatus("api-1", { ...declaration, images: ["a.png"] });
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
