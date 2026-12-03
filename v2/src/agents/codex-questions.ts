import type { CodexQuestionState } from "../types.js";

export interface CodexQuestionFold {
  threadId: string | null;
  turnId: string | null;
  active: boolean;
  seen: Set<string>;
  pending: Map<string, CodexQuestionState["questions"][number]>;
}

export function newCodexQuestionFold(): CodexQuestionFold {
  return { threadId: null, turnId: null, active: false, seen: new Set(), pending: new Map() };
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function foldCodexQuestionLine(
  fold: CodexQuestionFold,
  line: Record<string, unknown>,
): void {
  const payload = line["payload"];
  if (!record(payload)) return;
  if (line["type"] === "session_meta" && nonempty(payload["id"])) {
    if (fold.threadId !== payload["id"]) Object.assign(fold, newCodexQuestionFold());
    fold.threadId = payload["id"];
    return;
  }
  if (line["type"] !== "event_msg" || !fold.threadId) return;
  if (payload["thread_id"] !== undefined && payload["thread_id"] !== fold.threadId) return;
  if (payload["type"] === "task_started" && nonempty(payload["turn_id"])) {
    if (fold.turnId !== payload["turn_id"]) {
      fold.pending.clear();
      fold.seen.clear();
      fold.turnId = payload["turn_id"];
      fold.active = true;
    }
    return;
  }
  if (payload["turn_id"] !== fold.turnId) return;
  if (payload["type"] === "task_complete" || payload["type"] === "turn_aborted") {
    fold.pending.clear();
    fold.active = false;
    return;
  }
  if (
    !fold.active ||
    payload["type"] !== "item_completed" ||
    payload["thread_id"] !== fold.threadId
  )
    return;
  const item = payload["item"];
  if (!record(item)) return;
  if (item["type"] === "AgentMessage" && item["delivery"] === "async") {
    const id = item["id"];
    const questions = item["questions"];
    if (!nonempty(id) || fold.seen.has(id) || !Array.isArray(questions) || !questions.length)
      return;
    const validated: CodexQuestionState["questions"] = [];
    for (const [index, question] of questions.entries()) {
      if (!record(question) || !nonempty(question["title"])) return;
      const options = question["options"];
      if (options !== undefined && (!Array.isArray(options) || !options.every(nonempty))) return;
      validated.push({ itemId: id, index, prompt: question["title"], options: options ?? [] });
    }
    fold.seen.add(id);
    for (const question of validated) {
      fold.pending.set(JSON.stringify([question.itemId, question.index]), question);
    }
    return;
  }
  if (item["type"] !== "UserMessage" || !Array.isArray(item["content"])) return;
  for (const content of item["content"]) {
    if (!record(content) || (content["type"] !== "text" && content["type"] !== "Text")) continue;
    if (typeof content["text"] !== "string") continue;
    const match =
      /^<send_user_message_question_reply>\n([\s\S]*)\n<\/send_user_message_question_reply>$/.exec(
        content["text"].trim(),
      );
    const envelope = match?.[1];
    if (envelope === undefined) continue;
    try {
      const replies: unknown = JSON.parse(envelope);
      if (!Array.isArray(replies)) continue;
      for (const reply of replies) {
        if (
          !record(reply) ||
          typeof reply["answer"] !== "string" ||
          typeof reply["questionItemId"] !== "string"
        )
          continue;
        const identity: unknown = JSON.parse(reply["questionItemId"]);
        if (
          !Array.isArray(identity) ||
          identity.length !== 3 ||
          identity[0] !== "request_user_input_async" ||
          !nonempty(identity[1]) ||
          !Number.isInteger(identity[2])
        )
          continue;
        const key = JSON.stringify([identity[1], identity[2]]);
        const question = fold.pending.get(key);
        if (question && question.prompt === reply["question"]) fold.pending.delete(key);
      }
    } catch {
      // An incomplete or malformed envelope is not a committed answer.
    }
  }
}

export function codexQuestionState(fold: CodexQuestionFold): CodexQuestionState | null {
  return fold.threadId && fold.turnId
    ? { threadId: fold.threadId, turnId: fold.turnId, questions: [...fold.pending.values()] }
    : null;
}
