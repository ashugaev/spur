import { describe, expect, it } from "vitest";
import {
  formatRequestAnswer,
  InvalidRequestAnswerError,
  menuOptionDescription,
  parseChoiceOptions,
  parseImages,
  parseRequestAnswerBody,
  parseRequestDeclaration,
  requestAnswerValue,
  retiredAnswersBlock,
  type QuestionRequest,
} from "../../src/session-request.js";

const fail = (message: string): never => {
  throw new Error(message);
};

function png(width: number, height: number): Buffer {
  const bytes = Buffer.alloc(24);
  bytes.write("\x89PNG\r\n\x1a\n", 0, "latin1");
  bytes.write("IHDR", 12, "latin1");
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

describe("session-request", () => {
  it("caps choice options", () => {
    expect(parseChoiceOptions([{ text: " Yes ", value: " yes " }], fail)).toEqual([
      { text: "Yes", value: "yes" },
    ]);
    const nine = Array.from({ length: 9 }, (_, i) => ({ text: `o${i}`, value: "v" }));
    expect(() => parseChoiceOptions(nine, fail)).toThrow("at most 8");
    expect(() => parseChoiceOptions([{ text: "x".repeat(65), value: "v" }], fail)).toThrow();
    expect(() => parseChoiceOptions([{ text: "a", value: "v".repeat(201) }], fail)).toThrow();
    expect(() =>
      parseChoiceOptions(
        [
          { text: "a", value: "1" },
          { text: "a", value: "2" },
        ],
        fail,
      ),
    ).toThrow("unique");
  });

  const declare = (questions: unknown, extra: Record<string, unknown> = {}) =>
    parseRequestDeclaration({ state: "needs_input", questions, ...extra }, fail);

  it("parses the questions of a declaration", () => {
    expect(parseRequestDeclaration({ state: "needs_input" }, fail)).toBeUndefined();
    expect(
      declare([
        {
          question: " Ship? ",
          options: [{ text: "Yes", value: "yes", description: " Deploy now " }],
          images: ["shot.png"],
        },
        { question: "Notes?" },
      ]),
    ).toEqual({
      questions: [
        {
          question: "Ship?",
          options: [{ text: "Yes", value: "yes", description: "Deploy now" }],
          images: ["shot.png"],
        },
        { question: "Notes?", options: [], images: [] },
      ],
    });
    expect(() =>
      parseRequestDeclaration({ state: "completed", questions: [{ question: "Q" }] }, fail),
    ).toThrow("needs_input");
    expect(() => declare([{ question: "x".repeat(501) }])).toThrow("1-500");
    expect(() => declare([])).toThrow("1-10");
    expect(declare(Array.from({ length: 10 }, () => ({ question: "Q" })))?.questions).toHaveLength(
      10,
    );
    expect(() => declare(Array.from({ length: 11 }, () => ({ question: "Q" })))).toThrow("1-10");
  });

  it("caps images across every question of the request", () => {
    const images = (count: number) => Array.from({ length: count }, () => "a.png");
    expect(
      declare([
        { question: "A", images: images(6) },
        { question: "B", images: images(4) },
      ])?.questions,
    ).toHaveLength(2);
    expect(() =>
      declare([
        { question: "A", images: images(6) },
        { question: "B", images: images(5) },
      ]),
    ).toThrow("at most 10");
  });

  it("validates option descriptions and multiSelect", () => {
    const option = (description: string) => [{ text: "a", value: "a", description }];
    expect(declare([{ question: "Q", options: option("d".repeat(120)) }])).toBeDefined();
    expect(() => declare([{ question: "Q", options: option("d".repeat(121)) }])).toThrow("1-120");
    expect(() =>
      declare([{ question: "Q", multiSelect: true, options: [{ text: "a", value: "a" }] }]),
    ).toThrow("2 or more");
    expect(
      declare([
        {
          question: "Q",
          multiSelect: true,
          options: [
            { text: "a", value: "a" },
            { text: "b", value: "b" },
          ],
        },
      ])?.questions[0]?.multiSelect,
    ).toBe(true);
  });

  it("binds interface approval to exactly one question without options", () => {
    const manifest = { interfaceManifest: { version: 1 } };
    expect(declare([{ question: "Approve?" }], manifest)?.interfaceManifest).toEqual({
      version: 1,
    });
    expect(() => declare([{ question: "A" }, { question: "B" }], manifest)).toThrow(
      "exactly one question",
    );
    expect(() =>
      declare([{ question: "A", options: [{ text: "y", value: "y" }] }], manifest),
    ).toThrow("exactly one question");
    expect(() => parseRequestDeclaration({ state: "needs_input", ...manifest }, fail)).toThrow(
      "requires a question",
    );
  });

  it("checks an answer against the kind of its question", () => {
    const single = { question: "Q", options: [{ text: "A", value: "a" }], images: [] };
    const multi = {
      question: "Q",
      multiSelect: true as const,
      options: [
        { text: "A", value: "a" },
        { text: "B", value: "b" },
      ],
      images: [],
    };
    const at = { requestId: "r", questionIndex: 0 };
    expect(requestAnswerValue(single, { ...at, kind: "option", value: "a" })).toEqual({
      kind: "option",
      value: "a",
    });
    expect(requestAnswerValue(multi, { ...at, kind: "options", values: ["b", "a"] })).toEqual({
      kind: "options",
      values: ["b", "a"],
    });
    expect(requestAnswerValue(multi, { ...at, kind: "text", text: "x" })).toEqual({
      kind: "text",
      text: "x",
    });
    const rejected: Parameters<typeof requestAnswerValue>[] = [
      [single, { ...at, kind: "option", value: "z" }],
      [multi, { ...at, kind: "option", value: "a" }],
      [single, { ...at, kind: "options", values: ["a"] }],
      [multi, { ...at, kind: "options", values: ["a", "a"] }],
      [multi, { ...at, kind: "options", values: ["a", "z"] }],
    ];
    for (const [question, answer] of rejected) {
      expect(() => requestAnswerValue(question, answer)).toThrow(InvalidRequestAnswerError);
    }
  });

  it("validates images against count and total byte caps", () => {
    const read = (bytes: Buffer) => (name: string) => ({ name, bytes });
    expect(
      parseImages(["a.png"], { maxCount: 1, maxBytes: 100 }, read(png(10, 10)), fail),
    ).toHaveLength(1);
    expect(() =>
      parseImages(["a.png", "b.png"], { maxCount: 1, maxBytes: 100 }, read(png(1, 1)), fail),
    ).toThrow("at most 1");
    expect(() =>
      parseImages(["a.png"], { maxCount: 1, maxBytes: 23 }, read(png(1, 1)), fail),
    ).toThrow("total at most 23");
    expect(() =>
      parseImages(["a.gif"], { maxCount: 1, maxBytes: 100 }, read(png(1, 1)), fail),
    ).toThrow(".png");
    expect(() =>
      parseImages(["a.png"], { maxCount: 1, maxBytes: 100 }, read(Buffer.from("nope")), fail),
    ).toThrow("readable png");
  });

  it("accepts exactly one answer body shape", () => {
    expect(parseRequestAnswerBody({ optionIndex: 1 })).toEqual({ kind: "native", optionIndex: 1 });
    expect(parseRequestAnswerBody({ menuId: "tu_1", optionIndex: 0 })).toEqual({
      kind: "menu",
      menuId: "tu_1",
      optionIndex: 0,
    });
    expect(parseRequestAnswerBody({ requestId: "r", questionIndex: 1, value: "yes" })).toEqual({
      kind: "option",
      requestId: "r",
      questionIndex: 1,
      value: "yes",
    });
    expect(
      parseRequestAnswerBody({ requestId: "r", questionIndex: 0, values: ["a", " b "] }),
    ).toEqual({ kind: "options", requestId: "r", questionIndex: 0, values: ["a", "b"] });
    expect(parseRequestAnswerBody({ requestId: "r", questionIndex: 0, text: " hi " })).toEqual({
      kind: "text",
      requestId: "r",
      questionIndex: 0,
      text: "hi",
    });
    expect(parseRequestAnswerBody({ challenge: "c", decision: "rejected" })).toEqual({
      kind: "consent_decision",
      challenge: "c",
      decision: "rejected",
    });
    for (const body of [
      null,
      {},
      { optionIndex: -1 },
      { requestId: "r", value: "v" },
      { requestId: "r", questionIndex: -1, value: "v" },
      { requestId: "r", questionIndex: 0, value: "v", text: "t" },
      { requestId: "r", questionIndex: 0, values: [] },
      { requestId: "r", questionIndex: 0, values: "a" },
      { requestId: "r", questionIndex: 0, text: "x".repeat(4001) },
      { challenge: "c", decision: "revoked" },
      { kind: "consent", challenge: "c", decision: "approved" },
    ]) {
      expect(() => parseRequestAnswerBody(body)).toThrow(InvalidRequestAnswerError);
    }
  });

  const request: QuestionRequest = {
    id: "r",
    askedAt: "2026-12-08T00:00:00.000Z",
    questions: [
      { question: "Ship?", options: [{ text: "Yes", value: "yes" }], images: [] },
      {
        question: "Targets?",
        multiSelect: true,
        options: [
          { text: "Web", value: "web" },
          { text: "CLI", value: "cli" },
        ],
        images: [],
      },
      { question: "Notes?", options: [], images: [] },
      { question: "Color?", options: [{ text: "Red", value: "red" }], images: [] },
    ],
    answers: [
      { kind: "option", value: "yes" },
      { kind: "options", values: ["web", "cli"] },
      { kind: "text", text: "none" },
      { kind: "text", text: "teal" },
    ],
  };

  it("formats every answer in one source-free message", () => {
    expect(formatRequestAnswer({ kind: "questions", request })).toBe(
      [
        "Answers to your questions:",
        "1. Ship?",
        "yes",
        "2. Targets?",
        "web, cli",
        "3. Notes?",
        "none",
        "4. Color?",
        "Other: teal",
      ].join("\n"),
    );
    expect(formatRequestAnswer({ kind: "consent", decision: "approved" })).toBe(
      "Answer to your interface approval request: approved",
    );
  });

  it("lists retired answers with unanswered questions marked", () => {
    expect(retiredAnswersBlock({ ...request, answers: [] })).toBeUndefined();
    expect(retiredAnswersBlock(undefined)).toBeUndefined();
    expect(retiredAnswersBlock({ ...request, answers: request.answers.slice(0, 1) })).toBe(
      [
        "Answers to your questions:",
        "1. Ship?",
        "yes",
        "2. Targets?",
        "(unanswered)",
        "3. Notes?",
        "(unanswered)",
        "4. Color?",
        "(unanswered)",
      ].join("\n"),
    );
  });

  it("caps a detected menu option description", () => {
    expect(menuOptionDescription(` ${"d".repeat(130)} `)).toBe("d".repeat(120));
    expect(menuOptionDescription("  ")).toBeUndefined();
    expect(menuOptionDescription(5)).toBeUndefined();
  });
});
