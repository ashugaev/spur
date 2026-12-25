import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthorizationCooldownError } from "../../src/auth-accounts.js";
import type { AuthRegistration } from "../../src/auth-proxy.js";
import type { AuthQuotaAccount, AuthQuotaCheck } from "../../src/auth-quota.js";
import type { SessionRecord } from "../../src/types.js";
import {
  authAccountsReadMock,
  authProxyClearCooldownMock,
  authProxyCooldownBlockedHandler,
  authProxyGetStateMock,
  authProxyGetUsageMock,
  authProxyRegisterSessionMock,
  baseConfig,
  createSessionStore,
  disposeSessionServiceHarness,
  isolateSessionSlotTool,
  loadConfigMock,
  loadSessionServiceModule,
  logSpurEventMock,
  readCgroupPressureMock,
  readHostMemoryMock,
  resetSessionServiceHarness,
  runningSession,
} from "../helpers/session-service-harness.js";

const LIMITED_AT = "2026-03-18T10:00:00.000Z";
const NOW = "2026-03-18T10:05:00.000Z";
const PING = "Usage limit reset. Continue.";

type Internals = {
  registerWithQuotaGate(
    selection: { sessionId: string; provider: "claude" | "codex"; accountId: string | null },
    forceQuota: boolean,
  ): Promise<AuthRegistration>;
  releaseQuotaLatches(accountId: string, readStartedAt: number): Promise<void>;
  runQuotaRecheckTick(): Promise<void>;
  refreshDashboardCacheEntry(record: SessionRecord): Promise<void>;
  freshQuotaForClear(session: SessionRecord): Promise<{ status: string } | null>;
  withSessionLifecycleLock<T>(sessionId: string, task: () => Promise<T>): Promise<T>;
  authQuota: { check(accounts: AuthQuotaAccount[]): Promise<Map<string, AuthQuotaCheck>> };
  sendWithAttempt(...args: unknown[]): Promise<unknown>;
  runDeliveryTransaction(...args: unknown[]): Promise<{ record: null; recovered: null }>;
};

function usageBody(used: number): string {
  return JSON.stringify({
    five_hour: { utilization: used, resets_at: "2026-03-18T15:00:00Z" },
    seven_day: { utilization: 10, resets_at: "2026-03-20T00:00:00Z" },
  });
}

function account(
  id: string,
  cooldown?: { until: string; since: string },
  provider: "claude" | "codex" = "claude",
) {
  return {
    id,
    provider,
    status: "ready" as const,
    credential: "oauth" as const,
    ...(cooldown ? { cooldownUntil: cooldown.until, cooldownSince: cooldown.since } : {}),
  };
}

const COOLED = { until: "2026-03-18T12:00:00.000Z", since: "2026-03-18T09:59:00.000Z" };

function managedAuth(accountId = "primary") {
  return {
    sessionId: "api-1",
    provider: "claude" as const,
    mode: "auto" as const,
    accountId: null,
    effectiveAccountId: accountId,
    generation: 1,
  };
}

describe("usage limit gates and automatic release", () => {
  let usedPercent: number;

  beforeEach(async () => {
    await resetSessionServiceHarness(() => []);
    isolateSessionSlotTool();
    usedPercent = 10;
    authAccountsReadMock.mockReturnValue({
      schema: 1,
      accounts: [
        { id: "primary", provider: "claude", createdAt: "2026-03-18T09:00:00.000Z" },
        { id: "backup", provider: "claude", createdAt: "2026-03-18T09:00:00.000Z" },
      ],
      pools: { claude: { defaultAccountId: "primary", defaultGeneration: 0, autoRotate: true } },
    });
    authProxyGetStateMock.mockResolvedValue({
      accounts: [account("primary", COOLED), account("backup")],
      sessions: [],
    });
    authProxyGetUsageMock.mockImplementation(async (ids: string[]) =>
      ids.map((accountId) => ({
        accountId,
        status: "ok",
        httpStatus: 200,
        body: usageBody(usedPercent),
      })),
    );
    authProxyClearCooldownMock.mockResolvedValue({ cleared: true, active: false });
  });

  afterEach(disposeSessionServiceHarness);

  // loadSessionServiceModule resets modules: errors must come from the instance the service loaded.
  let CooldownError: typeof AuthorizationCooldownError;

  async function service() {
    const { SessionService, RateLimitClearError } = await loadSessionServiceModule();
    ({ AuthorizationCooldownError: CooldownError } = await import("../../src/auth-accounts.js"));
    const created = new SessionService("/tmp/spur.yaml", "2026-03-18T10:00:00.000Z", {
      deferBackgroundLoops: true,
    });
    const send = vi.spyOn(created, "send").mockResolvedValue({} as never);
    const clear = vi
      .spyOn(created, "clearRateLimit")
      .mockResolvedValue({ sessionId: "api-1", state: "waiting", deliveryScheduled: true });
    return {
      service: created,
      internals: created as unknown as Internals,
      send,
      clear,
      RateLimitClearError,
    };
  }

  const pings = (send: ReturnType<typeof vi.fn>) =>
    send.mock.calls.filter(([, request]) => (request as { message: string }).message === PING);

  it.each([true, false])(
    "keeps clearPending=%s private in detail and list projections",
    async (clearPending) => {
      const claim = { key: `quota:${LIMITED_AT}@${NOW}`, attempts: 0, pinged: false };
      const sessions = createSessionStore(
        runningSession({ authChangePing: { ...claim, clearPending } }),
      );
      const { service: created, internals } = await service();
      const detail = await created.get("api-1");
      expect(detail.authChangePing).toEqual(claim);
      await internals.refreshDashboardCacheEntry(sessions.get("api-1")!);
      for (const view of ["full", "dashboard"] as const) {
        const listed = (await created.list({ view })).find((item) => item.id === "api-1");
        expect(listed).toBeDefined();
        expect(listed?.authChangePing).toEqual(claim);
      }
      expect(sessions.get("api-1")?.authChangePing).toEqual({ ...claim, clearPending });
      created.dispose();
    },
  );

  describe("register gate", () => {
    const selection = { sessionId: "api-1", provider: "claude" as const, accountId: null };
    function cooledUntilCleared() {
      let cleared = false;
      authProxyClearCooldownMock.mockImplementation(async () => {
        cleared = true;
        return { cleared: true, active: false };
      });
      authProxyRegisterSessionMock.mockImplementation(async (input, force?: boolean) => {
        if (!cleared && force !== true)
          throw new CooldownError("no account is ready outside the shared cooldown");
        return {
          ...input,
          mode: "auto",
          effectiveAccountId: "primary",
          generation: 1,
          endpoint: "http://127.0.0.1:9999",
          token: "t",
        };
      });
    }

    it("binds without force when a fresh read shows headroom", async () => {
      cooledUntilCleared();
      const { service: created, internals } = await service();
      await expect(internals.registerWithQuotaGate(selection, false)).resolves.toMatchObject({
        effectiveAccountId: "primary",
      });
      expect(authProxyGetUsageMock).toHaveBeenCalledExactlyOnceWith(["primary"]);
      expect(authProxyClearCooldownMock).toHaveBeenCalledExactlyOnceWith("primary", NOW);
      expect(authProxyRegisterSessionMock.mock.calls.every((call) => call.length === 1)).toBe(true);
      created.dispose();
    });

    it("refuses with a typed account_cooldown when the read is exhausted", async () => {
      usedPercent = 100;
      cooledUntilCleared();
      const { service: created, internals } = await service();
      const error = await internals
        .registerWithQuotaGate(selection, false)
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(CooldownError);
      expect((error as AuthorizationCooldownError).payload).toEqual({
        code: "account_cooldown",
        error: "no account is ready outside the shared cooldown",
        provider: "claude",
        cooldownUntil: COOLED.until,
      });
      expect(authProxyClearCooldownMock).not.toHaveBeenCalled();
      created.dispose();
    });

    it.each(["codex", "claude"] as const)(
      "admits a real %s spawn request after the observed exhausted window expires",
      async (provider) => {
        const accountId = "primary";
        const resetAt = Date.parse(NOW) + 60_000;
        authAccountsReadMock.mockReturnValue({
          schema: 1,
          accounts: [{ id: accountId, provider, createdAt: LIMITED_AT }],
          pools: {
            [provider]: { defaultAccountId: accountId, defaultGeneration: 0, autoRotate: true },
          },
        });
        authProxyGetStateMock.mockResolvedValue({
          accounts: [account(accountId, COOLED, provider)],
          sessions: [],
        });
        const body =
          provider === "codex"
            ? {
                rate_limit: {
                  primary_window: { used_percent: 100, reset_at: resetAt / 1000 },
                  secondary_window: { used_percent: 10 },
                },
              }
            : {
                five_hour: { utilization: 100, resets_at: LIMITED_AT },
                seven_day: { utilization: 10, resets_at: "2026-03-20T00:00:00Z" },
                seven_day_sonnet: { utilization: 100, resets_at: new Date(resetAt).toISOString() },
              };
        authProxyGetUsageMock.mockResolvedValue([
          { accountId, status: "ok", httpStatus: 200, body: JSON.stringify(body) },
        ]);
        createSessionStore();
        const { service: created, internals } = await service();
        cooledUntilCleared();
        const request = { project: "api", prompt: "quota reset", agent: provider };
        try {
          await expect(created.spawnInBackground(request)).rejects.toBeInstanceOf(CooldownError);
          expect(authProxyClearCooldownMock).not.toHaveBeenCalled();
          expect(
            (await internals.authQuota.check([account(accountId, COOLED, provider)])).get(accountId)
              ?.quota?.leftPercent,
          ).toBe(0);

          vi.setSystemTime(resetAt + 1);
          const spawned = await created.spawnInBackground(request);
          expect(spawned.auth).toMatchObject({ provider, effectiveAccountId: accountId });
          expect(authProxyClearCooldownMock).toHaveBeenCalledExactlyOnceWith(
            accountId,
            new Date(resetAt + 1).toISOString(),
          );
          expect(
            (await internals.authQuota.check([account(accountId, COOLED, provider)])).get(accountId)
              ?.quota,
          ).toMatchObject({ leftPercent: 90 });
        } finally {
          created.dispose();
          await created.settleBackgroundSpawns();
        }
      },
    );

    it("prefers observed backup headroom over an exhausted default without changing the pool", async () => {
      authProxyGetStateMock.mockResolvedValue({
        accounts: [account("primary"), account("backup")],
        sessions: [],
      });
      authProxyGetUsageMock.mockImplementation(async (ids: string[]) =>
        ids.map((accountId) => ({
          accountId,
          status: "ok",
          httpStatus: 200,
          body: usageBody(accountId === "primary" ? 100 : 0),
        })),
      );
      const { service: created, internals } = await service();
      await internals.authQuota.check([account("primary"), account("backup")]);
      await internals.registerWithQuotaGate(selection, false);
      expect(authProxyRegisterSessionMock).toHaveBeenCalledExactlyOnceWith({
        ...selection,
        quotaPreference: { exhaustedDefaultId: "primary", eligibleAccountIds: ["backup"] },
      });
      await internals.registerWithQuotaGate({ ...selection, accountId: "primary" }, false);
      expect(authProxyRegisterSessionMock).toHaveBeenLastCalledWith({
        ...selection,
        accountId: "primary",
      });
      expect(authProxyGetUsageMock).toHaveBeenCalledExactlyOnceWith(["primary", "backup"]);
      created.dispose();
    });

    it("forceQuota binds through the companion force", async () => {
      usedPercent = 100;
      cooledUntilCleared();
      const { service: created, internals } = await service();
      await expect(internals.registerWithQuotaGate(selection, true)).resolves.toMatchObject({
        effectiveAccountId: "primary",
      });
      expect(authProxyRegisterSessionMock).toHaveBeenCalledExactlyOnceWith(selection, true);
      expect(authProxyGetUsageMock).not.toHaveBeenCalled();
      expect(logSpurEventMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          event: "auth.cooldown.cleared",
          level: "warn",
          details: { accountId: "primary", actor: "force" },
        }),
      );
      created.dispose();
    });

    it("keeps force on the live background request through launch admission", async () => {
      const config = baseConfig();
      config.admission.memoryGuard.shedEnabled = false;
      loadConfigMock.mockReturnValue(config);
      createSessionStore();
      cooledUntilCleared();
      const { service: created } = await service();
      try {
        const spawned = await created.spawnInBackground({
          project: "api",
          prompt: "force through both gates",
          forceQuota: true,
        });
        await vi.waitFor(() => expect(authProxyRegisterSessionMock).toHaveBeenCalledTimes(2));
        const selected = { sessionId: spawned.id, provider: "claude", accountId: null };
        expect(authProxyRegisterSessionMock.mock.calls).toEqual([
          [selected, true],
          [selected, true],
        ]);
        expect(authProxyGetUsageMock).not.toHaveBeenCalled();
      } finally {
        created.dispose();
        await created.settleBackgroundSpawns();
      }
    });

    it("never persists forceQuota in the durable spawn intent", async () => {
      const config = baseConfig();
      config.admission.memoryGuard.shedEnabled = false;
      loadConfigMock.mockReturnValue(config);
      readHostMemoryMock.mockReturnValue({
        totalBytes: 65_000_000 * 1024,
        availableBytes: 1,
        swapTotalBytes: 4_000_000_000,
        swapFreeBytes: 4_000_000_000,
      });
      readCgroupPressureMock.mockReturnValue({ someAvg10: 1, someAvg60: 1, fullAvg10: 0 });
      const sessions = createSessionStore();
      const { SessionService } = await loadSessionServiceModule();
      const created = new SessionService("/tmp/spur.yaml", "2026-03-18T10:00:00.000Z");
      try {
        const accepted = await created.spawn(
          { project: "api", prompt: "durable", forceQuota: true },
          { triggerBirthKey: "queued-birth:quota", acceptQueued: true },
        );
        const record = sessions.get(accepted.id);
        expect(record?.spawnIntent).toBeDefined();
        expect(JSON.stringify(record)).not.toContain("forceQuota");
      } finally {
        created.dispose();
        await created.settleBackgroundSpawns();
      }
    });
  });

  describe("automatic release", () => {
    it("clears the cooldown and resumes latched sessions on the account once", async () => {
      const sessions = createSessionStore(
        runningSession({ auth: managedAuth(), rateLimitedAt: LIMITED_AT }),
        runningSession({ id: "api-2", auth: managedAuth("backup"), rateLimitedAt: LIMITED_AT }),
        runningSession({
          id: "api-3",
          auth: managedAuth(),
          rateLimitedAt: "2026-03-18T10:06:00.000Z",
        }),
      );
      const { service: created, send, clear } = await service();
      authProxyCooldownBlockedHandler.current!("primary");
      await vi.waitFor(() => expect(pings(send)).toHaveLength(1));
      expect(send).toHaveBeenCalledWith("api-1", { message: PING });
      expect(clear).toHaveBeenCalledExactlyOnceWith("api-1", true, "auth-change");
      expect(sessions.get("api-1")?.authChangePing).toEqual({
        key: expect.stringMatching(new RegExp(`^quota:${LIMITED_AT}@2026-03-18T10:05:`)),
        attempts: 1,
        pinged: true,
        clearPending: false,
      });
      authProxyCooldownBlockedHandler.current!("primary");
      await vi.advanceTimersByTimeAsync(20);
      expect(authProxyGetUsageMock).toHaveBeenCalledTimes(1);
      expect(pings(send)).toHaveLength(1);
      created.dispose();
    });

    it("holds a rapid re-latch until a new scoped reset, then releases it once", async () => {
      const first = runningSession({ auth: managedAuth(), rateLimitedAt: LIMITED_AT });
      const sessions = createSessionStore(first);
      const { service: created, internals, send, clear } = await service();
      const limitedAccount = { ...account("primary", COOLED), limited: true };
      await internals.authQuota.check([limitedAccount]);
      await vi.waitFor(() => expect(pings(send)).toHaveLength(1));
      const spent = sessions.get("api-1")?.authChangePing;
      if (!spent) throw new Error("Expected the first quota release to spend its claim");

      const newLatch = "2026-03-18T10:06:00.000Z";
      const reapplied = { since: newLatch, until: COOLED.until };
      const relatched = { ...first, rateLimitedAt: newLatch, authChangePing: spent };
      sessions.set("api-1", relatched);
      sessions.set("api-2", { ...relatched, id: "api-2", auth: managedAuth("backup") });
      authProxyGetStateMock.mockResolvedValue({
        accounts: [account("primary", reapplied), account("backup")],
        sessions: [],
      });
      vi.setSystemTime(new Date("2026-03-18T10:07:00.000Z"));
      await internals.authQuota.check([{ ...account("primary", reapplied), limited: true }]);
      expect(authProxyClearCooldownMock).toHaveBeenCalledOnce();
      expect(pings(send)).toHaveLength(1);

      authProxyGetUsageMock.mockResolvedValue([
        {
          accountId: "primary",
          status: "ok",
          httpStatus: 200,
          body: JSON.stringify({
            five_hour: { utilization: 100, resets_at: "2026-03-18T10:07:30.000Z" },
            seven_day: { utilization: 10, resets_at: "2026-03-20T00:00:00Z" },
          }),
        },
      ]);
      vi.setSystemTime(new Date("2026-03-18T10:08:00.000Z"));
      await internals.authQuota.check([{ ...account("primary", reapplied), limited: true }]);
      await vi.waitFor(() => expect(pings(send)).toHaveLength(2));
      expect(authProxyClearCooldownMock).toHaveBeenCalledTimes(2);
      expect(clear.mock.calls.every(([id]) => id === "api-1")).toBe(true);
      expect(sessions.get("api-2")?.authChangePing).toEqual(spent);

      vi.setSystemTime(new Date("2026-03-18T10:09:00.000Z"));
      await internals.authQuota.check([{ ...account("primary", reapplied), limited: true }]);
      expect(pings(send)).toHaveLength(2);
      created.dispose();
    });

    it("releases no session while the cooldown stays active", async () => {
      createSessionStore(runningSession({ auth: managedAuth(), rateLimitedAt: LIMITED_AT }));
      authProxyClearCooldownMock.mockResolvedValue({ cleared: false, active: true });
      const { service: created, send, clear } = await service();
      authProxyCooldownBlockedHandler.current!("primary");
      await vi.waitFor(() => expect(authProxyClearCooldownMock).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(20);
      expect(clear).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      created.dispose();
    });

    it("retries a failed clear on the next headroom read without spending delivery", async () => {
      const sessions = createSessionStore(
        runningSession({ auth: managedAuth(), rateLimitedAt: LIMITED_AT }),
      );
      const { service: created, internals, send, clear, RateLimitClearError } = await service();
      clear.mockRejectedValueOnce(new RateLimitClearError("Rate-limit source unavailable"));
      await internals.releaseQuotaLatches("primary", Date.parse(NOW));
      const pending = sessions.get("api-1")?.authChangePing;
      expect(pending).toMatchObject({ attempts: 0, pinged: false, clearPending: true });
      expect(sessions.get("api-1")?.rateLimitedAt).toBe(LIMITED_AT);
      expect(send).not.toHaveBeenCalled();

      await internals.releaseQuotaLatches("primary", Date.parse(NOW) + 60_000);
      expect(clear).toHaveBeenCalledTimes(2);
      expect(pings(send)).toHaveLength(1);
      expect(sessions.get("api-1")?.authChangePing).toEqual({
        ...pending,
        attempts: 1,
        pinged: true,
        clearPending: false,
      });
      await internals.releaseQuotaLatches("primary", Date.parse(NOW) + 120_000);
      expect(clear).toHaveBeenCalledTimes(2);
      expect(pings(send)).toHaveLength(1);
      created.dispose();
    });

    it("recovers a persisted pending clear after a daemon restart", async () => {
      const sessions = createSessionStore(
        runningSession({ auth: managedAuth(), rateLimitedAt: LIMITED_AT }),
      );
      const first = await service();
      first.clear.mockRejectedValue(new first.RateLimitClearError("Rate-limit source unavailable"));
      await first.internals.releaseQuotaLatches("primary", Date.parse(NOW));
      const persisted = structuredClone(sessions.get("api-1")!);
      first.service.dispose();

      createSessionStore(persisted);
      const restarted = await service();
      await restarted.internals.releaseQuotaLatches("primary", Date.parse(NOW) + 60_000);
      await restarted.internals.releaseQuotaLatches("primary", Date.parse(NOW) + 120_000);
      expect(restarted.clear).toHaveBeenCalledTimes(1);
      expect(pings(restarted.send)).toHaveLength(1);
      restarted.service.dispose();
    });

    it("keeps one owner while a pending clear is in flight", async () => {
      createSessionStore(runningSession({ auth: managedAuth(), rateLimitedAt: LIMITED_AT }));
      const { service: created, internals, send, clear } = await service();
      let finish!: () => void;
      const clearing = new Promise<void>((resolve) => {
        finish = resolve;
      });
      clear.mockImplementation(async () => {
        await clearing;
        return { sessionId: "api-1", state: "waiting", deliveryScheduled: true };
      });
      const first = internals.releaseQuotaLatches("primary", Date.parse(NOW));
      await vi.waitFor(() => expect(clear).toHaveBeenCalledTimes(1));
      await internals.releaseQuotaLatches("primary", Date.parse(NOW));
      finish();
      await first;
      expect(clear).toHaveBeenCalledTimes(1);
      expect(pings(send)).toHaveLength(1);
      created.dispose();
    });

    it.each(["accepted", "UNKNOWN"])("never replays %s delivery after restart", async (outcome) => {
      const sessions = createSessionStore(
        runningSession({ auth: managedAuth(), rateLimitedAt: LIMITED_AT }),
      );
      const first = await service();
      first.send.mockImplementation(async () => {
        expect(sessions.get("api-1")?.authChangePing).toMatchObject({ clearPending: false });
        if (outcome === "UNKNOWN") throw new Error("provider delivery UNKNOWN");
        return {} as never;
      });
      await first.internals.releaseQuotaLatches("primary", Date.parse(NOW));
      expect(first.send).toHaveBeenCalledTimes(1);
      first.service.dispose();
      const restarted = await service();
      await restarted.internals.releaseQuotaLatches("primary", Date.parse(NOW) + 60_000);
      expect(restarted.clear).not.toHaveBeenCalled();
      expect(restarted.send).not.toHaveBeenCalled();
      restarted.service.dispose();
    });

    it("stops after the attempt cap and skips an owed account-change ping", async () => {
      const sessions = createSessionStore(
        runningSession({ auth: managedAuth(), rateLimitedAt: LIMITED_AT }),
        runningSession({
          id: "api-2",
          auth: managedAuth(),
          rateLimitedAt: LIMITED_AT,
          authChangePing: { key: "2:backup", attempts: 0, pinged: false },
        }),
      );
      const { service: created, internals, send, clear } = await service();
      clear.mockResolvedValue({ sessionId: "api-1", state: "working", deliveryScheduled: false });
      await internals.releaseQuotaLatches("primary", Date.parse(NOW));
      expect(send).not.toHaveBeenCalled();
      expect(sessions.get("api-1")?.authChangePing).toMatchObject({ attempts: 2, pinged: false });
      expect(sessions.get("api-2")?.authChangePing).toEqual({
        key: "2:backup",
        attempts: 0,
        pinged: false,
      });
      expect(clear).toHaveBeenCalledTimes(1);
      created.dispose();
    });

    it.each([
      {
        name: "a spent unpinged claim of the same latch",
        latch: LIMITED_AT,
        claim: { key: `quota:${LIMITED_AT}@2026-03-18T10:01:00.000Z`, attempts: 2, pinged: false },
        released: false,
      },
      {
        name: "a re-latch 59 minutes after a release",
        latch: "2026-03-18T09:59:00.000Z",
        claim: {
          key: "quota:2026-03-18T08:00:00.000Z@2026-03-18T09:00:00.000Z",
          attempts: 1,
          pinged: true,
        },
        released: false,
      },
      {
        name: "a re-latch 61 minutes after a release",
        latch: "2026-03-18T10:01:00.000Z",
        claim: {
          key: "quota:2026-03-18T08:00:00.000Z@2026-03-18T09:00:00.000Z",
          attempts: 1,
          pinged: true,
        },
        released: true,
      },
    ])("one release per latch episode: $name", async ({ latch, claim, released }) => {
      createSessionStore(
        runningSession({ auth: managedAuth(), rateLimitedAt: latch, authChangePing: claim }),
      );
      const { service: created, internals, send } = await service();
      await internals.releaseQuotaLatches("primary", Date.parse(NOW));
      expect(pings(send)).toHaveLength(released ? 1 : 0);
      created.dispose();
    });

    it("keeps a released latch episode across a daemon restart", async () => {
      createSessionStore(
        runningSession({
          auth: managedAuth(),
          rateLimitedAt: LIMITED_AT,
          authChangePing: {
            key: `quota:${LIMITED_AT}@2026-03-18T10:02:00.000Z`,
            attempts: 1,
            pinged: true,
          },
        }),
      );
      const { service: restarted, internals, send, clear } = await service();
      await internals.releaseQuotaLatches("primary", Date.parse(NOW));
      expect(send).not.toHaveBeenCalled();
      expect(clear).not.toHaveBeenCalled();
      restarted.dispose();
    });

    it("a gate check under a lifecycle lock resolves before the release waits on that lock", async () => {
      createSessionStore(runningSession({ auth: managedAuth(), rateLimitedAt: LIMITED_AT }));
      const { service: created, internals, send } = await service();
      await internals.withSessionLifecycleLock("api-1", async () => {
        const checked = await internals.authQuota.check([{ ...account("primary"), limited: true }]);
        expect(checked.get("primary")?.readStartedAt).toBe(Date.parse(NOW));
        expect(send).not.toHaveBeenCalled();
      });
      await vi.waitFor(() => expect(pings(send)).toHaveLength(1));
      created.dispose();
    });
  });

  describe("send gate", () => {
    async function sendService() {
      const fixture = await service();
      fixture.send.mockRestore();
      const deliver = vi
        .spyOn(fixture.internals, "sendWithAttempt")
        .mockResolvedValue({ view: {}, attempt: null });
      return { ...fixture, deliver };
    }

    it("clears a latch with fresh headroom, spends the episode and sends no ping", async () => {
      const sessions = createSessionStore(
        runningSession({ auth: managedAuth(), rateLimitedAt: LIMITED_AT }),
      );
      const { service: created, clear, deliver } = await sendService();
      await created.sendFromRequest("api-1", { message: "continue please" });
      expect(clear).toHaveBeenCalledExactlyOnceWith("api-1", false, "send-gate");
      expect(deliver).toHaveBeenCalledTimes(1);
      expect(sessions.get("api-1")?.authChangePing).toEqual({
        key: `quota:${LIMITED_AT}@${NOW}`,
        attempts: 2,
        pinged: true,
      });
      const auto = vi.spyOn(created, "send");
      authProxyCooldownBlockedHandler.current!("primary");
      await vi.waitFor(() => expect(authProxyGetUsageMock).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(20);
      expect(pings(auto)).toHaveLength(0);
      created.dispose();
    });

    it("falls through to the send when the usage gate fails", async () => {
      createSessionStore(runningSession({ auth: managedAuth(), rateLimitedAt: LIMITED_AT }));
      authProxyGetStateMock.mockRejectedValue(new Error("companion down"));
      const { service: created, clear, deliver } = await sendService();
      clear.mockRestore();
      await expect(created.sendFromRequest("api-1", { message: "hi" })).resolves.toBeDefined();
      expect(deliver).toHaveBeenCalledTimes(1);
      created.dispose();
    });

    it("skips the release for a disputed latch and within one minute of the last read", async () => {
      createSessionStore(
        runningSession({
          auth: managedAuth(),
          rateLimitedAt: LIMITED_AT,
          authChangePing: {
            key: `quota:${LIMITED_AT}@2026-03-18T10:02:00.000Z`,
            attempts: 1,
            pinged: true,
          },
        }),
      );
      const { service: created, clear } = await sendService();
      await created.sendFromRequest("api-1", { message: "hi", queue: false });
      expect(clear).not.toHaveBeenCalled();
      created.dispose();
    });

    it("forceQuota clears the account cooldown and the latch without a ping", async () => {
      const sessions = createSessionStore(
        runningSession({
          auth: managedAuth(),
          rateLimitedAt: LIMITED_AT,
          authChangePing: {
            key: `quota:${LIMITED_AT}@2026-03-18T10:02:00.000Z`,
            attempts: 1,
            pinged: true,
          },
        }),
      );
      const { service: created, clear, deliver } = await sendService();
      await created.sendFromRequest("api-1", { message: "go", forceQuota: true });
      expect(authProxyRegisterSessionMock).toHaveBeenCalledExactlyOnceWith(
        { sessionId: "api-1", provider: "claude", accountId: null },
        true,
      );
      expect(clear).toHaveBeenCalledExactlyOnceWith("api-1", true, "force-quota");
      expect(deliver).toHaveBeenCalledTimes(1);
      expect(sessions.get("api-1")?.authChangePing).toMatchObject({ attempts: 2, pinged: true });
      created.dispose();
    });

    it("forceQuota on a leased session clears the latch without a local re-bind", async () => {
      createSessionStore(
        runningSession({
          auth: { ...managedAuth(), leaseUrl: "http://127.0.0.1:4320" },
          rateLimitedAt: LIMITED_AT,
        }),
      );
      const { service: created, clear } = await sendService();
      await created.sendFromRequest("api-1", { message: "go", forceQuota: true });
      expect(authProxyRegisterSessionMock).not.toHaveBeenCalled();
      expect(clear).toHaveBeenCalledExactlyOnceWith("api-1", true, "force-quota");
      created.dispose();
    });

    it("force-sends to the live rotated account before the daemon records its latch or rotation", async () => {
      createSessionStore(runningSession({ auth: managedAuth() }));
      authProxyRegisterSessionMock.mockResolvedValue({
        ...managedAuth("backup"),
        generation: 2,
        endpoint: "http://127.0.0.1:9999",
        token: "existing-routing-key",
      });
      const { service: created, clear, deliver } = await sendService();
      await created.sendFromRequest("api-1", { message: "go", forceQuota: true });
      expect(authProxyRegisterSessionMock).toHaveBeenCalledExactlyOnceWith(
        { sessionId: "api-1", provider: "claude", accountId: null },
        true,
      );
      expect(authProxyClearCooldownMock).not.toHaveBeenCalled();
      expect(clear).not.toHaveBeenCalled();
      expect(deliver).toHaveBeenCalledOnce();
      expect(logSpurEventMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          event: "auth.cooldown.cleared",
          level: "warn",
          details: { accountId: "backup", actor: "force" },
        }),
      );
      created.dispose();
    });

    it("force-sends past a latch published during the proxy call", async () => {
      const running = runningSession({ auth: managedAuth() });
      const sessions = createSessionStore(running);
      authProxyRegisterSessionMock.mockImplementation(async () => {
        sessions.set("api-1", { ...running, rateLimitedAt: LIMITED_AT });
        return {
          ...managedAuth(),
          endpoint: "http://127.0.0.1:9999",
          token: "existing-routing-key",
        };
      });
      const { service: created, clear, deliver } = await sendService();
      await created.sendFromRequest("api-1", { message: "go", forceQuota: true });
      expect(clear).toHaveBeenCalledExactlyOnceWith("api-1", true, "force-quota");
      expect(deliver).toHaveBeenCalledOnce();
      created.dispose();
    });

    it("keeps direct force delivery available when the transcript latch cannot be cleared", async () => {
      createSessionStore(runningSession({ auth: managedAuth(), rateLimitedAt: LIMITED_AT }));
      const { service: created, internals, send, clear, RateLimitClearError } = await service();
      send.mockRestore();
      clear.mockRejectedValue(new RateLimitClearError("Rate-limit source unavailable"));
      const transact = vi
        .spyOn(internals, "runDeliveryTransaction")
        .mockResolvedValue({ record: null, recovered: null });
      await expect(
        created.sendFromRequest("api-1", { message: "go", queue: false }),
      ).rejects.toMatchObject({ code: "session_rate_limited" });
      expect(transact).not.toHaveBeenCalled();
      await created.sendFromRequest("api-1", { message: "go", forceQuota: true });
      expect(transact).toHaveBeenCalledExactlyOnceWith(
        "api-1",
        "go",
        { kind: "direct", forceQuota: true },
        expect.any(Object),
      );
      const queue = vi.spyOn(created, "send").mockResolvedValue({} as never);
      await created.sendFromRequest("api-1", { message: "hold", queue: true, forceQuota: true });
      expect(queue).toHaveBeenCalledExactlyOnceWith(
        "api-1",
        { message: "hold", queue: true, forceQuota: true },
        undefined,
      );
      created.dispose();
    });
  });

  describe("managed rate-limit clear", () => {
    it("reads the managed account and needs a read newer than the latch", async () => {
      authProxyGetStateMock.mockResolvedValue({
        accounts: [account("primary"), account("backup")],
        sessions: [],
      });
      const { service: created, internals } = await service();
      const latched = runningSession({ auth: managedAuth(), rateLimitedAt: LIMITED_AT });
      await expect(internals.freshQuotaForClear(latched)).resolves.toMatchObject({ status: "ok" });
      const later = runningSession({
        auth: managedAuth(),
        rateLimitedAt: "2026-03-18T10:06:00.000Z",
      });
      await expect(internals.freshQuotaForClear(later)).resolves.toBeNull();
      created.dispose();
    });

    it.each(["429 keeping cached quota", "timed-out read"] as const)(
      "never clears on a %s after the latch",
      async (failure) => {
        authProxyGetStateMock.mockResolvedValue({
          accounts: [account("primary"), account("backup")],
          sessions: [],
        });
        const { service: created, internals } = await service();
        // A successful read before the latch fills the cache.
        await internals.authQuota.check([{ ...account("primary"), limited: true }]);
        const latched = runningSession({
          auth: managedAuth(),
          rateLimitedAt: "2026-03-18T10:05:30.000Z",
        });
        vi.setSystemTime(new Date("2026-03-18T10:07:00.000Z"));
        authProxyGetUsageMock.mockImplementation(async (ids: string[]) =>
          failure === "timed-out read"
            ? new Promise(() => undefined)
            : ids.map((accountId) => ({ accountId, status: "error", httpStatus: 429 })),
        );
        const result = internals.freshQuotaForClear(latched);
        await vi.advanceTimersByTimeAsync(11_000);
        await expect(result).resolves.toBeNull();
        expect(authProxyGetUsageMock).toHaveBeenCalledTimes(2);
        created.dispose();
      },
    );
  });

  describe("accounts list quota reads", () => {
    it("a background refresh from listAuthorizationAccounts clears a limited account", async () => {
      const { service: created } = await service();
      await created.listAuthorizationAccounts(undefined, { quota: true });
      await vi.waitFor(() =>
        expect(authProxyClearCooldownMock).toHaveBeenCalledWith("primary", NOW),
      );
      created.dispose();
    });
  });

  describe("recheck timer", () => {
    it.each([false, true])("retries a failed host Claude clear; restart=%s", async (restart) => {
      const sessions = createSessionStore(runningSession({ rateLimitedAt: LIMITED_AT }));
      authProxyGetStateMock.mockResolvedValue({ accounts: [account("primary")], sessions: [] });
      const first = await service();
      const quota = {
        status: "ok",
        windows: [{ label: "5h", usedPercent: 20, remainingPercent: 80, resetsAt: null }],
      };
      const fresh = vi.spyOn(first.internals, "freshQuotaForClear").mockResolvedValue(quota);
      first.clear.mockRejectedValueOnce(
        new first.RateLimitClearError("Rate-limit source unavailable"),
      );
      await first.internals.runQuotaRecheckTick();
      expect(sessions.get("api-1")?.authChangePing).toMatchObject({
        clearPending: true,
        attempts: 0,
        pinged: false,
      });
      expect(first.send).not.toHaveBeenCalled();
      await first.internals.runQuotaRecheckTick();
      expect(fresh).toHaveBeenCalledTimes(1);

      let recovering = first;
      if (restart) {
        const persisted = structuredClone(sessions.get("api-1")!);
        first.service.dispose();
        createSessionStore(persisted);
        recovering = await service();
        vi.spyOn(recovering.internals, "freshQuotaForClear").mockResolvedValue(quota);
      }
      vi.setSystemTime(new Date(Date.parse(NOW) + 60_000));
      await recovering.internals.runQuotaRecheckTick();
      await recovering.internals.runQuotaRecheckTick();
      expect(recovering.clear).toHaveBeenCalledTimes(restart ? 1 : 2);
      expect(pings(recovering.send)).toHaveLength(1);
      recovering.service.dispose();
    });

    it("makes no usage read while nothing is blocked", async () => {
      authProxyGetStateMock.mockResolvedValue({
        accounts: [account("primary"), account("backup")],
        sessions: [],
      });
      createSessionStore(runningSession({ auth: managedAuth() }));
      const { service: created, internals } = await service();
      await internals.runQuotaRecheckTick();
      expect(authProxyGetUsageMock).not.toHaveBeenCalled();
      created.dispose();
    });

    it("reads only blocked accounts and skips a tick while one runs", async () => {
      createSessionStore(
        runningSession({ auth: managedAuth("backup"), rateLimitedAt: LIMITED_AT }),
      );
      authProxyGetStateMock.mockResolvedValue({
        accounts: [account("primary", COOLED), account("backup"), account("idle")],
        sessions: [],
      });
      const { service: created, internals } = await service();
      const first = internals.runQuotaRecheckTick();
      await internals.runQuotaRecheckTick();
      await first;
      expect(authProxyGetUsageMock).toHaveBeenCalledExactlyOnceWith(["primary", "backup"]);
      created.dispose();
    });

    it("clears a latched host Claude session once and does not reread inside a minute", async () => {
      createSessionStore(runningSession({ rateLimitedAt: LIMITED_AT }));
      authProxyGetStateMock.mockResolvedValue({ accounts: [account("primary")], sessions: [] });
      const { service: created, internals, send } = await service();
      const fresh = vi.spyOn(internals, "freshQuotaForClear").mockResolvedValue({
        status: "ok",
        windows: [{ label: "5h", usedPercent: 20, remainingPercent: 80, resetsAt: null }],
      } as never);
      await internals.runQuotaRecheckTick();
      expect(pings(send)).toHaveLength(1);
      await internals.runQuotaRecheckTick();
      expect(fresh).toHaveBeenCalledTimes(1);
      expect(pings(send)).toHaveLength(1);
      created.dispose();
    });
  });
});
