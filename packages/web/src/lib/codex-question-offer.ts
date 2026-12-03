import type { Terminal } from "xterm";
import type { CodexQuestionState } from "@/lib/types";

export interface CodexQuestionFrame {
  offer: { count: number; key: string; label: string } | null;
  expanded: boolean;
}

export function readCodexQuestionFrame(terminal: Terminal | null): CodexQuestionFrame {
  const frame: CodexQuestionFrame = { offer: null, expanded: false };
  if (!terminal) return frame;
  const buffer = terminal.buffer.active;
  const rows: string[] = [];
  for (let index = buffer.baseY; index < buffer.baseY + terminal.rows; index += 1) {
    rows.push(buffer.getLine(index)?.translateToString(true, 0, terminal.cols).trim() ?? "");
  }
  const cursorRow = buffer.cursorY;
  const headerRow = rows.lastIndexOf("• Queued follow-up inputs", cursorRow);
  // The native summary sits between the queue header and the live main composer.
  // Transcript/body lookalikes and retained history are not actionable footers.
  for (let index = headerRow + 1; headerRow >= 0 && index < cursorRow - 1; index += 1) {
    const count = /^\? ([1-9]\d*) questions?(?: · .+)?$/.exec(rows[index]);
    const binding = /^(shift\+[←→]|alt\+↑) to answer$/.exec(rows[index + 1]);
    if (!count || !binding || !rows[cursorRow]?.startsWith("› ")) continue;
    if (rows.slice(index + 2, cursorRow).some((row) => row !== "")) continue;
    const label = binding[1];
    const key = label === "shift+←" ? "\x1b[1;2D" : label === "shift+→" ? "\x1b[1;2C" : "\x1b[1;3A";
    frame.offer = { count: Number(count[1]), key, label };
  }
  frame.expanded =
    headerRow >= 0 &&
    /^enter submit\s+ctrl\+\] skip\s+shift\+[←→] main prompt$/.test(
      rows.filter(Boolean).at(-1) ?? "",
    );
  return frame;
}

export function parseCodexQuestionState(value: unknown): CodexQuestionState | null {
  if (typeof value !== "object" || value === null || !("codexQuestions" in value)) return null;
  const state = value.codexQuestions;
  if (typeof state !== "object" || state === null) return null;
  if (!("threadId" in state) || typeof state.threadId !== "string" || !state.threadId) return null;
  if (!("turnId" in state) || typeof state.turnId !== "string" || !state.turnId) return null;
  if (!("questions" in state) || !Array.isArray(state.questions)) return null;
  const questions: CodexQuestionState["questions"] = [];
  for (const question of state.questions) {
    if (typeof question !== "object" || question === null) return null;
    if (
      typeof question.itemId !== "string" ||
      !question.itemId ||
      !Number.isInteger(question.index) ||
      question.index < 0 ||
      typeof question.prompt !== "string" ||
      !question.prompt.trim() ||
      !Array.isArray(question.options) ||
      !question.options.every((option: unknown) => typeof option === "string")
    )
      return null;
    questions.push({
      itemId: question.itemId,
      index: question.index,
      prompt: question.prompt,
      options: question.options,
    });
  }
  return { threadId: state.threadId, turnId: state.turnId, questions };
}
