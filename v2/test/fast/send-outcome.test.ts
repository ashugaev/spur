import { describe, expect, it } from "vitest";
import {
  isInputConfirmationUnknown,
  readSendOutcome,
  sendErrorOutcome,
  withSendOutcome,
} from "../../src/send-outcome.js";

describe("send outcome evidence", () => {
  it("holds unknown input even when an unrelated older failed notice is retained", () => {
    const session = {
      submitUnconfirmedAt: "new",
      submitFailedMessage: { message: "older", at: "old" },
    };
    expect(isInputConfirmationUnknown(session)).toBe(true);
    expect(
      isInputConfirmationUnknown({
        ...session,
        queuedMessageTyped: { message: "newer", typedAt: "new" },
      }),
    ).toBe(false);
  });
  it("holds malformed input custody as unknown, with or without a hold", () => {
    expect(isInputConfirmationUnknown({ submitInputReceipt: null })).toBe(true);
    expect(
      isInputConfirmationUnknown({ submitInputReceipt: null, submitUnconfirmedAt: "at" }),
    ).toBe(true);
  });
  it("preserves specialized errors and the original outcome", () => {
    const failure = Object.assign(new Error("quota held"), {
      statusCode: 409,
      payload: { code: "held" },
    });
    const annotated = withSendOutcome(failure, { kind: "queued" });
    expect(annotated).toBe(failure);
    expect(annotated).toMatchObject({
      statusCode: 409,
      payload: { code: "held" },
      message: "quota held",
    });
    expect(sendErrorOutcome(withSendOutcome(annotated, { kind: "unknown" }))).toEqual({
      kind: "queued",
    });
  });

  it("validates external outcomes without inventing native confirmation", () => {
    expect(readSendOutcome({ kind: "sent", interrupted: false })).toEqual({
      kind: "sent",
      interrupted: false,
    });
    expect(readSendOutcome({ kind: "sent", interrupted: false, confirmed: true })).toEqual({
      kind: "sent",
      interrupted: false,
      confirmed: true,
    });
    for (const value of [
      null,
      {},
      { kind: "queued", reason: "busy" },
      { kind: "sent", interrupted: "false" },
      { kind: "sent", interrupted: false, confirmed: "true" },
    ])
      expect(readSendOutcome(value)).toBeUndefined();
  });
});
