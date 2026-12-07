import { describe, expect, it } from "vitest";
import {
  formatRequestAnswer,
  InvalidRequestAnswerError,
  parseChoiceOptions,
  parseImages,
  parseRequestAnswerBody,
  parseRequestDeclaration,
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

  it("parses the question part of a declaration", () => {
    expect(parseRequestDeclaration({ state: "needs_input" }, fail)).toBeUndefined();
    expect(
      parseRequestDeclaration(
        {
          state: "needs_input",
          question: " Ship? ",
          options: [{ text: "Yes", value: "yes" }],
          images: ["shot.png"],
        },
        fail,
      ),
    ).toEqual({
      question: "Ship?",
      options: [{ text: "Yes", value: "yes" }],
      images: ["shot.png"],
    });
    expect(() => parseRequestDeclaration({ state: "completed", question: "Q" }, fail)).toThrow(
      "needs_input",
    );
    expect(() =>
      parseRequestDeclaration({ state: "needs_input", options: [{ text: "a", value: "b" }] }, fail),
    ).toThrow("require a question");
    expect(() =>
      parseRequestDeclaration({ state: "needs_input", question: "x".repeat(501) }, fail),
    ).toThrow("1-500");
    expect(
      parseRequestDeclaration(
        { state: "needs_input", question: "Q", images: Array.from({ length: 10 }, () => "a.png") },
        fail,
      )?.images,
    ).toHaveLength(10);
    expect(() =>
      parseRequestDeclaration(
        { state: "needs_input", question: "Q", images: Array.from({ length: 11 }, () => "a.png") },
        fail,
      ),
    ).toThrow("at most 10");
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
    expect(parseRequestAnswerBody({ requestId: "r", value: "yes" })).toEqual({
      kind: "option",
      requestId: "r",
      value: "yes",
    });
    expect(parseRequestAnswerBody({ requestId: "r", text: " hi " })).toEqual({
      kind: "text",
      requestId: "r",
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
      { requestId: "r", value: "v", text: "t" },
      { requestId: "r", text: "x".repeat(4001) },
      { challenge: "c", decision: "revoked" },
      { kind: "consent", challenge: "c", decision: "approved" },
    ]) {
      expect(() => parseRequestAnswerBody(body)).toThrow(InvalidRequestAnswerError);
    }
  });

  it("formats answers without a source", () => {
    expect(formatRequestAnswer({ kind: "question", question: "Ship?", answer: "yes" })).toBe(
      "Answer to your question: Ship?\nyes",
    );
    expect(formatRequestAnswer({ kind: "consent", decision: "approved" })).toBe(
      "Answer to your interface approval request: approved",
    );
  });
});
