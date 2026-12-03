import {
  resetSessionServiceHarness,
  disposeSessionServiceHarness,
  loadSessionServiceModule,
  createSessionStore,
  runningSession,
  readCodexConversationTailMock,
  readAgentConversationMock,
} from "../helpers/session-service-harness.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type * as Codex from "../../src/agents/codex.js";
import type { SessionRecord } from "../../src/types.js";

beforeEach(async () => {
  await resetSessionServiceHarness(() => []);
});
afterEach(disposeSessionServiceHarness);

async function fixture(native = true) {
  const owner = runningSession({
    agent: "codex",
    ...(native ? { agentSessionId: "root" } : {}),
    agentLaunchId: "launch-1",
  });
  const sessions = createSessionStore(owner);
  const codex = await vi.importActual<typeof Codex>("../../src/agents/codex.js");
  let sessionsDir = "";
  readCodexConversationTailMock.mockImplementation(
    async (
      dir: string,
      reader: Codex.CodexConversationReaderState | undefined,
      threadId?: string,
    ) => {
      sessionsDir = dir;
      await mkdir(dir, { recursive: true });
      const file = join(dir, "rollout-root.jsonl");
      const lines = [
        { type: "session_meta", payload: { id: "root" } },
        { type: "event_msg", payload: { type: "task_started", turn_id: "turn" } },
        {
          type: "event_msg",
          payload: {
            type: "item_completed",
            thread_id: "root",
            turn_id: "turn",
            item: {
              type: "AgentMessage",
              id: "question",
              delivery: "async",
              questions: [{ title: "Color?", options: ["Blue", "Green"] }],
            },
          },
        },
        ...Array.from({ length: 1100 }, (_, index) => ({
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: `Progress ${index}` }],
          },
        })),
      ];
      await writeFile(file, lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
      return codex.readCodexConversationTail(dir, reader, threadId);
    },
  );
  readAgentConversationMock.mockImplementation(
    async (_agent: string, context: { agentSessionId?: string }) =>
      codex.readCodexTranscriptEntries(sessionsDir, context.agentSessionId),
  );
  const { SessionService } = await loadSessionServiceModule();
  const service = new SessionService("/tmp/spur.yaml", "2026-03-18T10:00:00.000Z", {
    deferBackgroundLoops: true,
  });
  return { service, owner, sessions, codex, getSessionsDir: () => sessionsDir };
}

describe("Codex native question conversation bridge", () => {
  it("exposes owning native pending state independently of current or older transcript page", async () => {
    const { service } = await fixture();
    const latest = await service.getConversation("api-1");
    const older = await service.getConversation("api-1", { from: 0 });
    expect(latest.startIndex).toBe(1000);
    expect(older.startIndex).toBe(0);
    expect(latest.codexQuestions).toEqual({
      threadId: "root",
      turnId: "turn",
      questions: [{ itemId: "question", index: 0, prompt: "Color?", options: ["Blue", "Green"] }],
    });
    expect(older.codexQuestions).toEqual(latest.codexQuestions);
    expect(readCodexConversationTailMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.anything(),
      "root",
    );
  });

  it.each([
    { tmuxSession: "replacement-pane" },
    { workspaceId: "replacement-workspace" },
    { agentLaunchId: "launch-2" },
    { agentSessionId: "replacement-native" },
    { status: "stopped" as const },
    { status: "completed" as const },
  ])(
    "returns null if captured owner changes during awaited pagination: %j",
    async (change: Partial<SessionRecord>) => {
      const { service, owner, sessions, codex, getSessionsDir } = await fixture();
      let enter!: () => void;
      let release!: () => void;
      const entered = new Promise<void>((resolve) => {
        enter = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      readAgentConversationMock.mockImplementationOnce(async () => {
        enter();
        await gate;
        return codex.readCodexTranscriptEntries(getSessionsDir(), "root");
      });
      const pending = service.getConversation(owner.id, { from: 0 });
      await entered;
      sessions.set(owner.id, { ...owner, ...change });
      release();
      const result = await pending;
      expect(result.entries).toHaveLength(1100);
      expect(result.codexQuestions).toBeNull();
    },
  );

  it("returns null if the session is deleted while pagination awaits", async () => {
    const { service, owner, sessions } = await fixture();
    readAgentConversationMock.mockImplementationOnce(async () => {
      sessions.delete(owner.id);
      return [];
    });
    expect((await service.getConversation(owner.id, { from: 0 })).codexQuestions).toBeNull();
  });

  it("preserves legacy history without exposing questions when the native session id is missing", async () => {
    const { service } = await fixture(false);
    const response = await service.getConversation("api-1");
    expect(response.totalEntries).toBe(1100);
    expect(response.entries).toHaveLength(100);
    expect(response.entries[0]).toMatchObject({ kind: "message", text: "Progress 1000" });
    expect(response.codexQuestions).toBeNull();
    expect(readCodexConversationTailMock).toHaveBeenCalledWith(
      expect.any(String),
      undefined,
      undefined,
    );
  });
});
