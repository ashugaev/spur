import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AuthQuota,
  quotaFromWindows,
  type AuthQuotaAccount,
  type UsageEntry,
} from "../../src/auth-quota.js";

const claude = (id: string): AuthQuotaAccount => ({
  id,
  provider: "claude",
  status: "ready",
  credential: "oauth",
});
const codex = (id: string): AuthQuotaAccount => ({
  id,
  provider: "codex",
  status: "ready",
  credential: "oauth",
});

const claudeBody = (five: number, week: number): string =>
  JSON.stringify({
    five_hour: { utilization: five, resets_at: "2026-11-16T20:00:00Z" },
    seven_day: { utilization: week, resets_at: "2026-11-20T00:00:00Z" },
  });
const ok = (accountId: string, body: string): UsageEntry => ({
  accountId,
  status: "ok",
  httpStatus: 200,
  body,
});

describe("AuthQuota", () => {
  let dataDir: string;
  let clock: number;
  let calls: string[][];
  let answer: (ids: string[]) => Promise<UsageEntry[]>;

  const onSaveError = vi.fn();
  const onHeadroom = vi.fn();
  const create = (): AuthQuota =>
    new AuthQuota({
      dataDir,
      now: () => clock,
      onSaveError,
      onHeadroom,
      fetchUsage: (ids) => {
        calls.push(ids);
        return answer(ids);
      },
    });
  const settle = async (): Promise<void> => {
    await vi.waitFor(() => expect(calls.length).toBeGreaterThan(0));
    await new Promise((resolve) => setTimeout(resolve, 5));
  };

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "spur-auth-quota-"));
    clock = Date.parse("2026-11-16T12:00:00Z");
    calls = [];
    answer = (ids) => Promise.resolve(ids.map((id) => ok(id, claudeBody(10, 40))));
    onHeadroom.mockReset().mockResolvedValue(true);
  });
  afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

  it("reads synchronously while the provider call never resolves, and starts one call for 10 reads", () => {
    answer = () => new Promise(() => undefined);
    const quota = create();
    for (let i = 0; i < 10; i += 1) expect(quota.read([claude("a")]).size).toBe(0);
    expect(calls).toEqual([["a"]]);
  });

  it("stores the tightest window and serves it", async () => {
    const quota = create();
    quota.read([claude("a")]);
    await settle();
    const served = quota.read([claude("a")]).get("a");
    expect(served).toMatchObject({ leftPercent: 60, resetsAt: "2026-11-20T00:00:00Z" });
    expect(served?.windows).toHaveLength(2);
    expect(served?.fetchedAt).toBe("2026-11-16T12:00:00.000Z");
    expect(statSync(join(dataDir, "auth-quota.json")).mode & 0o777).toBe(0o600);
  });

  it("parses Codex bodies", async () => {
    answer = (ids) =>
      Promise.resolve(
        ids.map((id) =>
          ok(
            id,
            JSON.stringify({
              plan_type: "pro",
              rate_limit: {
                primary_window: { used_percent: 25, reset_at: 1_800_000_000 },
                secondary_window: { used_percent: 5, reset_at: 1_800_100_000 },
              },
            }),
          ),
        ),
      );
    const quota = create();
    quota.read([codex("c")]);
    await settle();
    expect(quota.read([codex("c")]).get("c")?.leftPercent).toBe(75);
  });

  it("reports headroom only for a cooled account whose every window has room left", async () => {
    const codexBody = (primary: number, secondary: number): string =>
      JSON.stringify({
        plan_type: "prolite",
        rate_limit: {
          primary_window: { used_percent: primary, reset_at: 1_800_000_000 },
          secondary_window: { used_percent: secondary, reset_at: 1_800_100_000 },
        },
      });
    const bodies: Record<string, string> = {
      reset: codexBody(0, 0),
      exhausted: codexBody(20, 100),
      uncooled: codexBody(0, 0),
      credits: JSON.stringify({ plan_type: null, rate_limit: {}, credits: { has_credits: false } }),
    };
    answer = (ids) => Promise.resolve(ids.map((id) => ok(id, bodies[id] ?? "")));
    const until = "2026-11-20T08:53:15Z";
    const quota = create();
    quota.read([
      { ...codex("reset"), cooldownUntil: until },
      { ...codex("exhausted"), cooldownUntil: until },
      codex("uncooled"),
      { ...codex("credits"), cooldownUntil: until },
    ]);
    await settle();
    expect(onHeadroom.mock.calls).toEqual([["reset", "2026-11-16T12:00:00.000Z"]]);
  });

  describe("early cooldown clear budget", () => {
    const resetSeconds = 1_800_000_000;
    const codexBody = (resetAt: number): string =>
      JSON.stringify({ rate_limit: { secondary_window: { used_percent: 0, reset_at: resetAt } } });
    const cooled = { ...codex("c"), cooldownUntil: "2026-11-20T08:53:15Z" };
    const refreshAt = async (quota: AuthQuota, at: number): Promise<void> => {
      clock = at;
      calls = [];
      quota.read([cooled]);
      await settle();
    };
    beforeEach(() => {
      answer = (ids) => Promise.resolve(ids.map((id) => ok(id, codexBody(resetSeconds))));
    });

    it("clears once per window: a re-cool on the same window stays, even across a restart", async () => {
      await refreshAt(create(), clock);
      expect(onHeadroom).toHaveBeenCalledTimes(1);
      // Provider rejects again; the next reads still show headroom, rolling the reset forward.
      answer = (ids) => Promise.resolve(ids.map((id) => ok(id, codexBody(resetSeconds + 600))));
      await refreshAt(create(), clock + 180_000);
      await refreshAt(create(), clock + 180_000);
      expect(onHeadroom).toHaveBeenCalledTimes(1);
    });

    it("clears again once the window the last clear spent has reset", async () => {
      const quota = create();
      await refreshAt(quota, clock);
      answer = (ids) => Promise.resolve(ids.map((id) => ok(id, codexBody(resetSeconds + 604_800))));
      await refreshAt(quota, resetSeconds * 1000 + 1);
      expect(onHeadroom).toHaveBeenCalledTimes(2);
    });

    it("keeps a spent budget across a failed usage read", async () => {
      const quota = create();
      await refreshAt(quota, clock);
      const good = answer;
      answer = () => Promise.reject(new Error("offline"));
      await refreshAt(quota, clock + 180_000);
      answer = good;
      await refreshAt(quota, clock + 3_600_000);
      expect(calls).toEqual([["c"]]);
      expect(onHeadroom).toHaveBeenCalledTimes(1);
    });

    it("keeps the budget when the proxy refuses the clear", async () => {
      onHeadroom.mockResolvedValue(false);
      const quota = create();
      await refreshAt(quota, clock);
      await refreshAt(quota, clock + 180_000);
      expect(onHeadroom).toHaveBeenCalledTimes(2);
    });

    it("loads a cache written without the budget field", async () => {
      writeFileSync(
        join(dataDir, "auth-quota.json"),
        JSON.stringify({
          schema: 1,
          entries: {
            c: {
              fetchedAt: "2026-11-16T11:59:00.000Z",
              quota: { leftPercent: 0, resetsAt: null, windows: [] },
              nextAt: 0,
              failures: 0,
            },
          },
        }),
        { mode: 0o600 },
      );
      const quota = create();
      expect(quota.read([cooled]).get("c")?.fetchedAt).toBe("2026-11-16T11:59:00.000Z");
      await settle();
      expect(onHeadroom).toHaveBeenCalledTimes(1);
    });
  });

  it("chunks due accounts by 4 and runs chunks one after another", async () => {
    const releases: (() => void)[] = [];
    answer = (ids) =>
      new Promise((resolve) => {
        releases.push(() => resolve(ids.map((id) => ok(id, claudeBody(1, 1)))));
      });
    const quota = create();
    const accounts = ["a", "b", "c", "d", "e", "f"].map(claude);
    quota.read(accounts);
    expect(calls).toEqual([["a", "b", "c", "d"]]);
    releases[0]?.();
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]).toEqual(["e", "f"]);
    releases[1]?.();
    await vi.waitFor(() => expect(quota.read(accounts).size).toBe(6));
    expect(calls).toHaveLength(2);
  });

  it("holds a 429 for Retry-After capped at 3600 s and keeps the prior quota", async () => {
    const quota = create();
    quota.read([claude("a")]);
    await settle();
    clock += 180_000;
    answer = (ids) =>
      Promise.resolve(
        ids.map((id) => ({
          accountId: id,
          status: "error" as const,
          httpStatus: 429,
          retryAfterSeconds: 99_999,
        })),
      );
    quota.read([claude("a")]);
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(quota.read([claude("a")]).get("a")?.leftPercent).toBe(60);
    const stored = JSON.parse(readFileSync(join(dataDir, "auth-quota.json"), "utf8")) as {
      entries: Record<string, { nextAt: number }>;
    };
    expect(stored.entries.a?.nextAt).toBe(clock + 3_600_000);
  });

  it("backs off 180, 360 then 720 s on consecutive errors and drops the quota", async () => {
    answer = (ids) =>
      Promise.resolve(ids.map((id) => ({ accountId: id, status: "error" as const })));
    const quota = create();
    const holds: number[] = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      quota.read([claude("a")]);
      await vi.waitFor(() => expect(calls).toHaveLength(attempt + 1));
      await new Promise((resolve) => setTimeout(resolve, 5));
      const stored = JSON.parse(readFileSync(join(dataDir, "auth-quota.json"), "utf8")) as {
        entries: Record<string, { nextAt: number }>;
      };
      holds.push(((stored.entries.a?.nextAt ?? 0) - clock) / 1000);
      clock = stored.entries.a?.nextAt ?? clock;
    }
    expect(holds).toEqual([180, 360, 720]);
    expect(quota.read([claude("a")]).size).toBe(0);
  });

  it("counts a rejected call as one error for every requested id", async () => {
    answer = () => Promise.reject(new Error("timeout"));
    const quota = create();
    quota.read([claude("a"), claude("b")]);
    await settle();
    const stored = JSON.parse(readFileSync(join(dataDir, "auth-quota.json"), "utf8")) as {
      entries: Record<string, { nextAt: number; failures: number }>;
    };
    expect(stored.entries.a).toMatchObject({ failures: 1, nextAt: clock + 180_000 });
    expect(stored.entries.b).toMatchObject({ failures: 1, nextAt: clock + 180_000 });
  });

  it("records the last failure kind, keeps it through a 429 hold of cached quota, clears it on success", async () => {
    const quota = create();
    answer = (ids) =>
      Promise.resolve(
        ids.map((id) => ({ accountId: id, status: "error" as const, httpStatus: 401 })),
      );
    quota.read([claude("a")]);
    await settle();
    expect(quota.read([claude("a")]).size).toBe(0);
    expect(quota.lastErrors().get("a")).toBe("unauthorized");

    clock += 3_600_000;
    calls = [];
    answer = (ids) => Promise.resolve(ids.map((id) => ok(id, claudeBody(10, 40))));
    quota.read([claude("a")]);
    await settle();
    expect(quota.read([claude("a")]).has("a")).toBe(true);
    expect(quota.lastErrors().has("a")).toBe(false);

    clock += 3_600_000;
    calls = [];
    answer = (ids) =>
      Promise.resolve(
        ids.map((id) => ({ accountId: id, status: "error" as const, httpStatus: 429 })),
      );
    quota.read([claude("a")]);
    await settle();
    expect(quota.read([claude("a")]).has("a")).toBe(true);
    expect(quota.lastErrors().get("a")).toBe("rate_limited");

    clock += 3_600_000;
    calls = [];
    answer = (ids) =>
      Promise.resolve(
        ids.map((id) => ({ accountId: id, status: "error" as const, httpStatus: 500 })),
      );
    quota.read([claude("a")]);
    await settle();
    expect(quota.lastErrors().get("a")).toBe("http_error");
  });

  it("backs off only the id the companion could not read", async () => {
    answer = (ids) =>
      Promise.resolve(
        ids.map((id) =>
          id === "gone" ? { accountId: id, status: "error" as const } : ok(id, claudeBody(10, 40)),
        ),
      );
    const quota = create();
    quota.read([claude("a"), claude("gone")]);
    await settle();
    const served = quota.read([claude("a"), claude("gone")]);
    expect(served.has("a")).toBe(true);
    expect(served.has("gone")).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it("does not burst after a restart inside the hold", async () => {
    create().read([claude("a")]);
    await settle();
    clock += 60_000;
    const restarted = create();
    restarted.read([claude("a")]);
    expect(calls).toHaveLength(1);
    expect(restarted.read([claude("a")]).get("a")?.leftPercent).toBe(60);
  });

  it("never requests API-key or not-ready accounts", () => {
    const quota = create();
    quota.read([
      { id: "key", provider: "claude", status: "ready", credential: "api_key" },
      { id: "out", provider: "claude", status: "sign_in_required", credential: "oauth" },
      { id: "pending", provider: "codex", status: "pending", credential: "oauth" },
      { id: "unknown", provider: "codex", status: "ready" },
    ]);
    expect(calls).toEqual([]);
  });

  it("stops serving quota older than 3600 s", async () => {
    answer = (ids) => Promise.resolve(ids.map((id) => ok(id, claudeBody(10, 40))));
    const quota = create();
    quota.read([claude("a")]);
    await settle();
    clock += 3_601_000;
    answer = () => new Promise(() => undefined);
    expect(quota.read([claude("a")]).size).toBe(0);
  });

  it("prunes removed accounts and keeps other providers on a full-list read", async () => {
    answer = (ids) =>
      Promise.resolve(
        ids.map((id) =>
          ok(
            id,
            id === "c"
              ? JSON.stringify({ rate_limit: { primary_window: { used_percent: 5 } } })
              : claudeBody(10, 40),
          ),
        ),
      );
    const quota = create();
    quota.read([claude("a"), codex("c")]);
    await settle();
    await vi.waitFor(() => expect(quota.read([claude("a"), codex("c")]).size).toBe(2));
    expect(quota.read([codex("c")]).has("a")).toBe(false);
    const stored = JSON.parse(readFileSync(join(dataDir, "auth-quota.json"), "utf8")) as {
      entries: Record<string, unknown>;
    };
    expect(Object.keys(stored.entries)).toEqual(["c"]);
  });

  it("keeps a Codex hold across reads that include every account", async () => {
    answer = (ids) =>
      Promise.resolve(
        ids.map((id) => ({
          accountId: id,
          status: "error" as const,
          httpStatus: 429,
          retryAfterSeconds: 900,
        })),
      );
    const quota = create();
    quota.read([codex("c"), claude("a")]);
    await settle();
    const before = calls.length;
    clock += 60_000;
    quota.read([codex("c"), claude("a")]);
    expect(calls).toHaveLength(before);
  });

  it("makes an account due at once when it becomes ready again", async () => {
    const quota = create();
    quota.read([claude("a")]);
    await settle();
    quota.read([{ ...claude("a"), status: "pending" }]);
    quota.read([claude("a")]);
    await vi.waitFor(() => expect(calls).toHaveLength(2));
  });

  it("survives a failing cache write: reports once, keeps the hold in memory and never throws", async () => {
    // A directory where the cache file belongs makes every write fail.
    mkdirSync(join(dataDir, "auth-quota.json"));
    const quota = create();
    expect(() => quota.read([claude("a")])).not.toThrow();
    await settle();
    await vi.waitFor(() => expect(onSaveError).toHaveBeenCalledTimes(1));
    expect(quota.read([claude("a")]).get("a")?.leftPercent).toBe(60);
    clock += 60_000;
    quota.read([claude("a")]);
    expect(calls).toHaveLength(1);
    // A prune write that fails does not throw into the read either.
    expect(() => quota.read([])).not.toThrow();
    expect(onSaveError).toHaveBeenCalledTimes(1);
  });

  it("returns no quota for zero windows", () => {
    expect(quotaFromWindows([])).toBeUndefined();
  });
});
