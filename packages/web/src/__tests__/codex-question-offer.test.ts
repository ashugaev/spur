import { describe, expect, it } from "vitest";
import type { Terminal } from "xterm";
import { parseCodexQuestionState, readCodexQuestionFrame } from "@/lib/codex-question-offer";

function terminal(lines: string[], baseY = 0, rows = lines.length): Terminal {
  const rendered = [
    ...lines.slice(0, baseY),
    "• Queued follow-up inputs",
    ...lines.slice(baseY),
    "",
    "› Ask Codex to do anything",
  ];
  return {
    rows: rows + 3,
    cols: 100,
    buffer: {
      active: {
        baseY,
        cursorY: rows + 2,
        getLine: (index: number) =>
          rendered[index] === undefined ? undefined : { translateToString: () => rendered[index] },
      },
    },
  } as unknown as Terminal;
}

describe("native rendered Codex question offer", () => {
  it.each([
    ["shift+←", "\x1b[1;2D"],
    ["shift+→", "\x1b[1;2C"],
    ["alt+↑", "\x1b[1;3A"],
  ])("uses the rendered %s binding", (label, key) => {
    expect(
      readCodexQuestionFrame(terminal(["  ? 2 questions · 28s", `    ${label} to answer`])).offer,
    ).toEqual({ count: 2, label, key });
  });
  it("retains the offer after countdown disappears", () => {
    expect(
      readCodexQuestionFrame(terminal(["? 1 question", "shift+← to answer"])).offer?.count,
    ).toBe(1);
  });
  it("excludes scrollback even when scrolled back; does not retain erased or partial hints", () => {
    const lines = ["? 1 question", "shift+← to answer", "working", ""];
    expect(readCodexQuestionFrame(terminal(lines, 2, 2)).offer).toBeNull();
    expect(readCodexQuestionFrame(terminal(["? 1 question", ""])).offer).toBeNull();
    expect(readCodexQuestionFrame(terminal(["", "shift+← to answer"])).offer).toBeNull();
  });
  it.each([
    ["Any questions?", "shift+← to answer"],
    ["? 0 questions", "shift+← to answer"],
    ["? 1 question", "ctrl+x to answer"],
    ["? 1 question", "shift+← to edit"],
  ])("rejects prose, empty offers, unknown bindings and unrelated native hints", (...lines) => {
    expect(readCodexQuestionFrame(terminal(lines)).offer).toBeNull();
  });
  it("recognizes the expanded editor separately", () => {
    const screen = {
      rows: 4,
      cols: 80,
      buffer: {
        active: {
          baseY: 0,
          cursorY: 1,
          getLine: (index: number) => ({
            translateToString: () =>
              [
                "• Queued follow-up inputs",
                "Choose color",
                "",
                "enter submit   ctrl+] skip   shift+→ main prompt",
              ][index] ?? "",
          }),
        },
      },
    } as unknown as Terminal;
    expect(readCodexQuestionFrame(screen)).toEqual({
      offer: null,
      expanded: true,
    });
  });
  it("rejects body lookalikes outside the live composer/footer context", () => {
    const screen = terminal(["? 1 question", "shift+← to answer", "ordinary body output"]);
    expect(readCodexQuestionFrame(screen).offer).toBeNull();
    const noHeader = {
      ...screen,
      buffer: {
        active: {
          ...screen.buffer.active,
          getLine: (index: number) => ({
            translateToString: () =>
              ["? 1 question", "shift+← to answer", "", "› Main prompt"][index] ?? "",
          }),
        },
      },
    } as unknown as Terminal;
    expect(readCodexQuestionFrame(noHeader).offer).toBeNull();
  });
  it("validates the bound API payload before using its native candidate", () => {
    const state = {
      threadId: "root",
      turnId: "turn",
      questions: [{ itemId: "call", index: 0, prompt: "Color?", options: ["Blue"] }],
    };
    expect(parseCodexQuestionState({ codexQuestions: state })).toEqual(state);
    for (const invalid of [
      null,
      {},
      { codexQuestions: { ...state, questions: [{ ...state.questions[0], index: -1 }] } },
      { codexQuestions: { ...state, questions: [{ ...state.questions[0], options: [4] }] } },
    ])
      expect(parseCodexQuestionState(invalid)).toBeNull();
  });
});
