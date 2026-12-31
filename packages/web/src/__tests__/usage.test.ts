import { afterEach, describe, expect, it, vi } from "vitest";
import type { QuotaErrorKind, QuotaSourceResult, UsageReport } from "@/lib/types";
import {
  errorKindLabel,
  errorKindTone,
  fetchUsage,
  formatResetIn,
  meterTone,
  quotaSummary,
} from "@/lib/usage";

const NOW = Date.parse("2026-11-06T12:00:00.000Z");
const at = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();

const base = { provider: "claude", source: "s", label: "L", fetchedAt: at(0) } as const;
const failed: QuotaSourceResult = {
  ...base,
  status: "error",
  error: "expired",
  message: "m",
  httpStatus: null,
};

afterEach(() => vi.unstubAllGlobals());

describe("meterTone", () => {
  it.each([
    [0, "normal"],
    [74.9, "normal"],
    [75, "attention"],
    [89.9, "attention"],
    [90, "error"],
    [100, "error"],
  ] as const)("%s -> %s", (percent, tone) => {
    expect(meterTone(percent)).toBe(tone);
  });
});

describe("formatResetIn", () => {
  it("renders null and unparsable as no reset time", () => {
    expect(formatResetIn(null, NOW)).toBe("no reset time");
    expect(formatResetIn("garbage", NOW)).toBe("no reset time");
  });

  it("renders <1m, minutes, hours and days", () => {
    expect(formatResetIn(at(59_000), NOW)).toBe("<1m");
    expect(formatResetIn(at(-5_000), NOW)).toBe("<1m");
    expect(formatResetIn(at(7 * 60_000), NOW)).toBe("7m");
    expect(formatResetIn(at((3 * 60 + 5) * 60_000), NOW)).toBe("3h 5m");
    expect(formatResetIn(at((2 * 24 * 60 + 4 * 60) * 60_000), NOW)).toBe("2d 4h");
  });
});

describe("error kinds", () => {
  const kinds: [QuotaErrorKind, string, "warn" | "error"][] = [
    ["no_credentials", "no credentials", "error"],
    ["expired", "expired", "error"],
    ["unauthorized", "unauthorized", "error"],
    ["rate_limited", "rate limited", "warn"],
    ["http_error", "http error", "error"],
    ["network_error", "network error", "warn"],
    ["unparsable", "unparsable", "error"],
  ];

  it.each(kinds)("%s -> %s (%s)", (kind, label, tone) => {
    expect(errorKindLabel(kind)).toBe(label);
    expect(errorKindTone(kind)).toBe(tone);
  });
});

describe("quotaSummary", () => {
  const windowAt = (usedPercent: number) => ({
    label: `${usedPercent}`,
    usedPercent,
    remainingPercent: 100 - usedPercent,
    resetsAt: null,
  });
  const okWith = (...used: number[]): QuotaSourceResult => ({
    ...base,
    status: "ok",
    plan: null,
    windows: used.map(windowAt),
  });
  const pending: QuotaSourceResult = {
    ...base,
    status: "error",
    error: "pending",
    message: "m",
    httpStatus: null,
  };
  const report = (...quotas: QuotaSourceResult[]): UsageReport => ({
    generatedAt: at(0),
    quotas,
    tokens: [],
  });

  it("means each ok source's highest window and rounds", () => {
    expect(quotaSummary(report(okWith(12, 71), okWith(25)), false)).toEqual({
      kind: "value",
      percent: 48,
      tone: "normal",
    });
    expect(quotaSummary(report(okWith(70), okWith(81)), false)).toEqual({
      kind: "value",
      percent: 76,
      tone: "attention",
    });
    expect(quotaSummary(report(okWith(95)), false)).toMatchObject({ tone: "error" });
  });

  it("skips error, pending and zero-window sources in the mean", () => {
    expect(quotaSummary(report(okWith(40), failed, pending, okWith()), false)).toMatchObject({
      kind: "value",
      percent: 40,
    });
  });

  it("keeps the cached report when a background poll fails", () => {
    expect(quotaSummary(report(okWith(10)), true)).toEqual({
      kind: "value",
      percent: 10,
      tone: "normal",
    });
  });

  it("is none while loading, with no sources, and when every error is pending", () => {
    expect(quotaSummary(undefined, false)).toEqual({ kind: "none" });
    expect(quotaSummary(report(), false)).toEqual({ kind: "none" });
    expect(quotaSummary(report(pending, pending), false)).toEqual({ kind: "none" });
    expect(quotaSummary(report(okWith()), false)).toEqual({ kind: "none" });
  });

  it("is fail on a request error with no cached report, or with no ok source", () => {
    expect(quotaSummary(undefined, true)).toEqual({ kind: "fail" });
    expect(quotaSummary(report(failed, pending), false)).toEqual({ kind: "fail" });
  });
});

describe("fetchUsage", () => {
  it("returns the report and requests /api/usage uncached", async () => {
    const report = { generatedAt: at(0), quotas: [], tokens: [] };
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => report });
    vi.stubGlobal("fetch", fetchMock);
    const signal = new AbortController().signal;

    await expect(fetchUsage(signal)).resolves.toEqual(report);
    expect(fetchMock).toHaveBeenCalledWith("/api/usage", { cache: "no-store", signal });
  });

  it("rejects a payload without quota and token lists", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) }));
    await expect(fetchUsage(new AbortController().signal)).rejects.toThrow("shape");
  });

  it("throws on a non-ok response", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 502 }));
    await expect(fetchUsage(new AbortController().signal)).rejects.toThrow("502");
  });
});
