import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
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
  const create = (): AuthQuota =>
    new AuthQuota({
      dataDir,
      now: () => clock,
      onSaveError,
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
    expect(quotaFromWindows([], clock)).toBeUndefined();
  });
});

describe("AuthQuota gate reads and release records", () => {
  let dataDir: string;
  let clock: number;
  let calls: string[][];
  let answer: (ids: string[]) => Promise<UsageEntry[]>;
  let headroom: { id: string; readStartedAt: number; resetObservedAt?: number }[];
  let fetchClock: number[];

  const create = (): AuthQuota =>
    new AuthQuota({
      dataDir,
      now: () => clock,
      onSaveError: () => undefined,
      fetchUsage: (ids) => {
        calls.push(ids);
        fetchClock.push(clock);
        return answer(ids);
      },
      onHeadroom: (account, readStartedAt, resetObservedAt) => {
        headroom.push({
          id: account.id,
          readStartedAt,
          ...(resetObservedAt !== undefined ? { resetObservedAt } : {}),
        });
        return Promise.resolve();
      },
    });
  const limited = (id: string): AuthQuotaAccount => ({ ...claude(id), limited: true });

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "spur-auth-quota-gate-"));
    clock = Date.parse("2026-11-16T12:00:00Z");
    calls = [];
    headroom = [];
    fetchClock = [];
    answer = (ids) => Promise.resolve(ids.map((id) => ok(id, claudeBody(10, 40))));
  });
  afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

  it("calls onHeadroom only for limited accounts with every window under 100", async () => {
    answer = (ids) =>
      Promise.resolve(
        ids.map((id) => ok(id, id === "full" ? claudeBody(100, 40) : claudeBody(10, 40))),
      );
    const quota = create();
    const result = await quota.check([limited("a"), claude("free"), limited("full")]);
    expect(headroom).toEqual([{ id: "a", readStartedAt: clock }]);
    expect(result.get("a")).toMatchObject({ readStartedAt: clock, quota: { leftPercent: 60 } });
    answer = (ids) => Promise.resolve(ids.map((id) => ok(id, "{}")));
    clock += 61_000;
    await quota.check([limited("a")]);
    expect(headroom).toHaveLength(1);
  });

  it("stamps readStartedAt before the provider call", async () => {
    answer = (ids) => {
      clock += 5_000;
      return Promise.resolve(ids.map((id) => ok(id, claudeBody(10, 40))));
    };
    const start = clock;
    const result = await create().check([limited("a")]);
    expect(fetchClock).toEqual([start]);
    expect(result.get("a")?.readStartedAt).toBe(start);
  });

  it("expires a window that resets during the read without advancing its observation fence", async () => {
    const start = clock;
    const boundary = start + 1_000;
    const future = new Date(boundary + 86_400_000).toISOString();
    answer = (ids) => {
      clock = boundary;
      return Promise.resolve(
        ids.map((id) =>
          ok(
            id,
            JSON.stringify({
              five_hour: { utilization: 100, resets_at: new Date(boundary).toISOString() },
              seven_day: { utilization: 0, resets_at: future },
            }),
          ),
        ),
      );
    };
    const quota = create();
    const result = await quota.check([limited("a")]);
    expect(headroom).toEqual([{ id: "a", readStartedAt: start, resetObservedAt: boundary }]);
    expect(result.get("a")).toMatchObject({
      readStartedAt: start,
      quota: { leftPercent: 100, resetsAt: future, fetchedAt: new Date(boundary).toISOString() },
    });
    const stored = JSON.parse(readFileSync(join(dataDir, "auth-quota.json"), "utf8"));
    expect(stored.entries.a.quota).toMatchObject({
      leftPercent: 100,
      resetsAt: future,
      windows: [
        { label: "5h", usedPercent: 0, remainingPercent: 100 },
        { label: "weekly", usedPercent: 0, remainingPercent: 100 },
      ],
    });
  });

  it.each([null, "invalid timestamp"])(
    "keeps an exhausted window with reset %s",
    async (resetAt) => {
      answer = (ids) =>
        Promise.resolve(
          ids.map((id) =>
            ok(id, JSON.stringify({ five_hour: { utilization: 100, resets_at: resetAt } })),
          ),
        );
      const result = await create().check([limited("a")]);
      expect(result.get("a")?.quota?.leftPercent).toBe(0);
      expect(headroom).toHaveLength(0);
    },
  );

  it("reports a rolled-over window's previous reset without inventing a newer timestamp", async () => {
    const quota = create();
    const reset = clock + 60_000;
    let nextReset = reset;
    answer = (ids) =>
      Promise.resolve(
        ids.map((id) =>
          ok(
            id,
            JSON.stringify({
              five_hour: { utilization: 10, resets_at: new Date(nextReset).toISOString() },
            }),
          ),
        ),
      );
    await quota.check([limited("a")]);
    clock = reset + 1_000;
    nextReset += 18_000_000;
    await quota.check([limited("a")]);
    expect(headroom[1]).toEqual({ id: "a", readStartedAt: clock, resetObservedAt: reset });
  });

  it("serves the cache within 60 s and joins an in-flight read", async () => {
    let release: (() => void) | undefined;
    answer = (ids) =>
      new Promise((resolve) => {
        release = () => resolve(ids.map((id) => ok(id, claudeBody(10, 40))));
      });
    const quota = create();
    const first = quota.check([claude("a")]);
    const joined = quota.check([claude("a")]);
    expect(calls).toEqual([["a"]]);
    release?.();
    await Promise.all([first, joined]);
    clock += 30_000;
    expect((await quota.check([claude("a")])).get("a")?.quota?.leftPercent).toBe(60);
    expect(calls).toHaveLength(1);
    clock += 31_000;
    answer = (ids) => Promise.resolve(ids.map((id) => ok(id, claudeBody(10, 40))));
    await quota.check([claude("a")]);
    expect(calls).toHaveLength(2);
  });

  it("returns after the timeout and applies a late answer", async () => {
    let release: (() => void) | undefined;
    answer = (ids) =>
      new Promise((resolve) => {
        release = () => resolve(ids.map((id) => ok(id, claudeBody(10, 40))));
      });
    const quota = create();
    expect((await quota.check([limited("a")], 10)).get("a")?.quota).toBeUndefined();
    release?.();
    await vi.waitFor(() => expect(headroom).toHaveLength(1));
    expect(quota.read([claude("a")]).get("a")?.leftPercent).toBe(60);
  });

  it("reports only a successful read start: a timeout keeps the older one with cached quota", async () => {
    const quota = create();
    const firstStart = clock;
    await quota.check([claude("a")]);
    clock += 61_000;
    answer = () => new Promise(() => undefined);
    const timedOut = (await quota.check([claude("a")], 10)).get("a");
    expect(timedOut?.quota?.leftPercent).toBe(60);
    expect(timedOut?.readStartedAt).toBe(firstStart);
  });

  it("keeps the older read start when a 429 holds the cached quota", async () => {
    const quota = create();
    const firstStart = clock;
    await quota.check([claude("a")]);
    clock += 61_000;
    answer = (ids) =>
      Promise.resolve(
        ids.map((id) => ({ accountId: id, status: "error" as const, httpStatus: 429 })),
      );
    const held = (await quota.check([claude("a")])).get("a");
    expect(calls).toHaveLength(2);
    expect(held?.quota?.leftPercent).toBe(60);
    expect(held?.readStartedAt).toBe(firstStart);
  });

  it("never overlaps a gate read with a background refresh", async () => {
    let inFlight = 0;
    let overlap = false;
    const releases: (() => void)[] = [];
    answer = (ids) => {
      inFlight += 1;
      if (inFlight > 1) overlap = true;
      return new Promise((resolve) => {
        releases.push(() => {
          inFlight -= 1;
          resolve(ids.map((id) => ok(id, claudeBody(10, 40))));
        });
      });
    };
    const quota = create();
    quota.read([claude("a"), claude("b")]);
    const gate = quota.check([claude("c")]);
    expect(calls).toHaveLength(1);
    releases[0]?.();
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    releases[1]?.();
    await gate;
    expect(overlap).toBe(false);
  });

  it("makes no getUsage call during failure backoff and returns the cached quota", async () => {
    const quota = create();
    await quota.check([claude("a")]);
    clock += 61_000;
    answer = (ids) =>
      Promise.resolve(
        ids.map((id) => ({ accountId: id, status: "error" as const, httpStatus: 429 })),
      );
    await quota.check([claude("a")]);
    expect(calls).toHaveLength(2);
    clock += 61_000;
    const result = await quota.check([claude("a")]);
    expect(calls).toHaveLength(2);
    expect(result.get("a")?.quota?.leftPercent).toBe(60);
  });

  it("holds automatic clears after a refusal re-arms a released cooldown, across restart", async () => {
    const quota = create();
    await quota.check([limited("a")]);
    quota.recordRelease("a");
    const since = new Date(clock + 60_000).toISOString();
    const until = new Date(clock + 3_600_000).toISOString();
    expect(quota.releaseHeld("a", { cooldownUntil: until, cooldownSince: since })).toBe(true);
    const restarted = create();
    expect(restarted.releaseHeld("a", {})).toBe(true);
    clock += 3_600_001;
    expect(restarted.releaseHeld("a", {})).toBe(false);
    const stored = JSON.parse(readFileSync(join(dataDir, "auth-quota.json"), "utf8")) as {
      entries: Record<string, { release?: unknown }>;
    };
    expect(stored.entries.a?.release).toBeUndefined();
  });

  it("does not hold for a cooldown older than the release or after a human clear", async () => {
    const quota = create();
    await quota.check([limited("a")]);
    quota.recordRelease("a");
    const until = new Date(clock + 3_600_000).toISOString();
    const before = new Date(clock - 1).toISOString();
    expect(quota.releaseHeld("a", { cooldownUntil: until, cooldownSince: before })).toBe(false);
    quota.dropRelease("a");
    const after = new Date(clock + 1).toISOString();
    expect(quota.releaseHeld("a", { cooldownUntil: until, cooldownSince: after })).toBe(false);
  });

  it("keeps the release record through apply and sign-in loss until it lapses", async () => {
    const quota = create();
    await quota.check([limited("a")]);
    quota.recordRelease("a");
    quota.releaseHeld("a", {
      cooldownUntil: new Date(clock + 3_600_000).toISOString(),
      cooldownSince: new Date(clock + 1).toISOString(),
    });
    clock += 61_000;
    await quota.check([limited("a")]);
    clock += 61_000;
    answer = (ids) =>
      Promise.resolve(ids.map((id) => ({ accountId: id, status: "error" as const })));
    await quota.check([limited("a")]);
    quota.read([{ ...claude("a"), status: "sign_in_required" }]);
    const stored = (): { release?: { disputedUntil?: string } } | undefined =>
      (
        JSON.parse(readFileSync(join(dataDir, "auth-quota.json"), "utf8")) as {
          entries: Record<string, { release?: { disputedUntil?: string } }>;
        }
      ).entries.a;
    expect(stored()?.release?.disputedUntil).toBeDefined();
    clock += 3_600_000;
    quota.read([{ ...claude("a"), status: "sign_in_required" }]);
    expect(stored()).toBeUndefined();
    const other = create();
    await other.check([limited("b")]);
    other.recordRelease("b");
    other.releaseHeld("b", {
      cooldownUntil: new Date(clock + 3_600_000).toISOString(),
      cooldownSince: new Date(clock + 1).toISOString(),
    });
    other.read([]);
    const entries = (
      JSON.parse(readFileSync(join(dataDir, "auth-quota.json"), "utf8")) as {
        entries: Record<string, unknown>;
      }
    ).entries;
    expect(entries.b).toBeUndefined();
  });
});
