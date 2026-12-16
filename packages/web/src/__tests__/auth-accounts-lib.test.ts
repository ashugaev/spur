import { describe, expect, it } from "vitest";
import { isTerminalLogin, quotaText } from "@/lib/auth-accounts";
import { isQuotaBlockedPayload } from "@/lib/types";

describe("isTerminalLogin", () => {
  const login = {
    id: "auth-login-a",
    tmuxSession: "auth-login-a",
    status: "running",
    command: "claude auth login",
  };

  it("accepts a login that carries the daemon command", () => {
    expect(isTerminalLogin(login)).toBe(true);
  });

  it.each([
    ["no command", { ...login, command: undefined }],
    ["a non-string command", { ...login, command: 7 }],
    ["no id", { ...login, id: undefined }],
    ["null", null],
  ])("rejects %s", (_name, value) => {
    expect(isTerminalLogin(value)).toBe(false);
  });
});

describe("quotaText", () => {
  const until = new Date(2026, 10, 16, 14, 38).toISOString();
  const resets = new Date(2026, 10, 16, 19, 41).toISOString();
  const quota = (leftPercent: number) => ({
    leftPercent,
    resetsAt: resets,
    windows: [],
    fetchedAt: until,
  });
  const ready = { status: "ready" as const, credential: "oauth" as const };

  it("shows Limited until the cooldown end for a limited account with quota left", () => {
    expect(quotaText({ ...ready, limited: true, cooldownUntil: until, quota: quota(100) })).toEqual(
      { left: "Limited", resets: "until 14:38", limited: true, title: "" },
    );
  });

  it("keeps 0% left for a limited account without quota or with none left", () => {
    expect(quotaText({ ...ready, limited: true, cooldownUntil: until, quota: quota(0) })).toEqual({
      left: "0% left",
      resets: "resets 19:41",
      title: "",
    });
    expect(quotaText({ ...ready, limited: true, cooldownUntil: until })).toEqual({
      left: "0% left",
      resets: "resets 14:38",
      title: "",
    });
  });
});

describe("isQuotaBlockedPayload", () => {
  it.each([
    [{ code: "account_cooldown", error: "x", provider: "claude", cooldownUntil: null }, true],
    [
      { code: "session_rate_limited", error: "x", sessionId: "s", resetAt: "2026-11-16T10:00:00Z" },
      true,
    ],
    [{ code: "session_rate_limited", error: "x", resetAt: null }, false],
    [{ code: "account_cooldown", cooldownUntil: null }, false],
    [{ error: "plain" }, false],
    [null, false],
  ])("%j -> %s", (value, expected) => {
    expect(isQuotaBlockedPayload(value)).toBe(expected);
  });
});
