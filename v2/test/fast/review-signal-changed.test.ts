import { describe, expect, it } from "vitest";
import { reviewSignalChanged } from "../../src/review-providers/shared.js";
import type { ReviewSignal } from "../../src/types.js";

const comment = (text: string, revision?: string, extra: Partial<ReviewSignal> = {}) => ({
  key: "review-comment:1",
  kind: "comment" as const,
  text,
  ...(revision !== undefined ? { revision } : {}),
  ...extra,
});
const ci = (text: string, revision: string): ReviewSignal => ({
  key: "ci_failed",
  kind: "ci_failed",
  text,
  revision,
});

describe("reviewSignalChanged", () => {
  it.each<[string, ReviewSignal | undefined, ReviewSignal, boolean]>([
    ["absent comment", undefined, comment("on a.ts:3", "b1"), true],
    [
      "comment line moved, same body",
      comment("on a.ts:3", "b1"),
      comment("on a.ts:9", "b1"),
      false,
    ],
    ["comment body edited", comment("on a.ts:3", "b1"), comment("on a.ts:3", "b2"), true],
    ["legacy comment, same text", comment("on a.ts:3"), comment("on a.ts:3", "b1"), false],
    ["legacy comment, line moved", comment("on a.ts:3"), comment("on a.ts:9", "b1"), true],
    [
      "absent root of a resolved thread",
      undefined,
      comment("on a.ts:3", "b1", { resolvedThread: "root" }),
      false,
    ],
    [
      "absent reply in a resolved thread",
      undefined,
      comment("on a.ts:3", "b1", { resolvedThread: "reply" }),
      true,
    ],
    [
      "edited reply in a resolved thread",
      comment("on a.ts:3", "b1"),
      comment("on a.ts:3", "b2", { resolvedThread: "reply" }),
      false,
    ],
    [
      "failing check set changed under one comma-joined revision",
      ci("CI is failing: build,lint.", "h:build,lint"),
      ci("CI is failing: build, lint.", "h:build,lint"),
      true,
    ],
    ["same failing checks", ci("CI is failing: a.", "h:a"), ci("CI is failing: a.", "h:a"), false],
  ])("%s", (_name, prior, next, changed) => {
    expect(reviewSignalChanged(prior, next)).toBe(changed);
  });
});
