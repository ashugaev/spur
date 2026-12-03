import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile, appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  newCodexQuestionFold,
  foldCodexQuestionLine,
  codexQuestionState,
} from "../../src/agents/codex-questions.js";
import { readCodexConversationTail } from "../../src/agents/codex.js";

const meta = { type: "session_meta", payload: { id: "root" } };
const start = { type: "event_msg", payload: { type: "task_started", turn_id: "turn" } };
const event = (item: unknown, turn = "turn", thread = "root") => ({
  type: "event_msg",
  payload: { type: "item_completed", thread_id: thread, turn_id: turn, item },
});
// AgentMessage/UserMessage envelopes captured from a real native async question.
const question = event({
  type: "AgentMessage",
  id: "call-question",
  delivery: "async",
  questions: [{ title: "Choose color", options: ["Blue", "Green"] }, { title: "Explain" }],
});
const reply = (index: number, title: string) =>
  event({
    type: "UserMessage",
    content: [
      {
        type: "text",
        text: `<send_user_message_question_reply>\n${JSON.stringify([{ answer: "Blue", question: title, questionItemId: JSON.stringify(["request_user_input_async", "call-question", index]) }])}\n</send_user_message_question_reply>`,
      },
    ],
  });

function fold(...lines: Record<string, unknown>[]) {
  const state = newCodexQuestionFold();
  for (const line of [meta, start, ...lines]) foldCodexQuestionLine(state, line);
  return state;
}

describe("Codex native question provenance", () => {
  it("retains options and free answers; tool acceptance and ordinary followups do not consume questions", () => {
    const state = fold(
      question,
      { type: "response_item", payload: { type: "function_call_output", output: "accepted" } },
      event({ type: "UserMessage", content: [{ type: "text", text: "ordinary followup" }] }),
    );
    expect(codexQuestionState(state)).toEqual({
      threadId: "root",
      turnId: "turn",
      questions: [
        { itemId: "call-question", index: 0, prompt: "Choose color", options: ["Blue", "Green"] },
        { itemId: "call-question", index: 1, prompt: "Explain", options: [] },
      ],
    });
  });
  it("consumes only a matching committed answer; ignores replay and unrelated identities", () => {
    const state = fold(
      question,
      reply(7, "Choose color"),
      reply(0, "Wrong prompt"),
      reply(0, "Choose color"),
      question,
    );
    expect(codexQuestionState(state)?.questions.map((q) => q.index)).toEqual([1]);
  });
  it("rejects historical, foreign-thread and malformed candidates", () => {
    const state = fold(
      event(question.payload.item, "prior"),
      event(question.payload.item, "turn", "child"),
      event({
        type: "AgentMessage",
        id: "bad",
        delivery: "async",
        questions: [{ title: "Fine" }, { title: "Bad", options: [5] }],
      }),
    );
    expect(codexQuestionState(state)?.questions).toEqual([]);
  });
  it("clears at completion or abort; late events cannot resurrect a finished turn", () => {
    for (const type of ["task_complete", "turn_aborted"]) {
      const state = fold(
        question,
        { type: "event_msg", payload: { type, turn_id: "turn" } },
        question,
        start,
      );
      expect(codexQuestionState(state)?.questions).toEqual([]);
    }
  });
  it("resets pending questions on a new turn; rejects malformed reply JSON", () => {
    const state = fold(
      question,
      event({
        type: "UserMessage",
        content: [
          {
            type: "text",
            text: "<send_user_message_question_reply>\n{bad\n</send_user_message_question_reply>",
          },
        ],
      }),
    );
    expect(codexQuestionState(state)?.questions).toHaveLength(2);
    foldCodexQuestionLine(state, {
      type: "event_msg",
      payload: { type: "task_started", turn_id: "next" },
    });
    expect(codexQuestionState(state)).toMatchObject({ turnId: "next", questions: [] });
  });
});

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

it("shares the append-only conversation cursor and preserves prior snapshots and pending questions beyond the transcript page", async () => {
  const dir = await mkdtemp(join(tmpdir(), "spur-codex-questions-"));
  dirs.push(dir);
  const file = join(dir, "rollout-root.jsonl");
  await writeFile(
    file,
    [meta, start, question].map((line) => JSON.stringify(line)).join("\n") + "\n",
  );
  const first = await readCodexConversationTail(dir, undefined, "root");
  expect(first?.codexQuestions?.questions).toHaveLength(2);
  const unchanged = await readCodexConversationTail(dir, first?.reader, "root");
  expect(unchanged?.reader.cursor).toBe(first?.reader.cursor);
  const progress = {
    type: "response_item",
    payload: {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "progress" }],
    },
  };
  await appendFile(
    file,
    Array.from({ length: 1100 }, () => JSON.stringify(progress)).join("\n") +
      "\n" +
      JSON.stringify(reply(0, "Choose color")) +
      "\n",
  );
  const next = await readCodexConversationTail(dir, first?.reader, "root");
  expect(next?.codexQuestions?.questions.map((q) => q.index)).toEqual([1]);
  expect(first?.codexQuestions?.questions).toHaveLength(2);
  expect(await readCodexConversationTail(dir, undefined, "unrelated")).toBeNull();
});
