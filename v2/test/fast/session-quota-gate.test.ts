import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthorizationCooldownError } from "../../src/auth-accounts.js";
import type { AuthRegistration } from "../../src/auth-proxy.js";
import type { AuthQuotaAccount, AuthQuotaCheck } from "../../src/auth-quota.js";
import type { SessionRecord } from "../../src/types.js";
import type * as UsageReportModule from "../../src/usage-report.js";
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
  hasPendingTelegramSendMock,
  isolateSessionSlotTool,
  loadConfigMock,
  loadSessionServiceModule,
  logSpurEventMock,
  readCgroupPressureMock,
  readHostMemoryMock,
  resetSessionServiceHarness,
  runningSession,
} from "../helpers/session-service-harness.js";

const { readFreshSessionQuotaMock } = vi.hoisted(() => ({ readFreshSessionQuotaMock: vi.fn() }));

vi.mock("../../src/usage-report.js", async (importOriginal) => ({
  ...(await importOriginal<typeof UsageReportModule>()),
  readFreshSessionQuota: readFreshSessionQuotaMock,
}));

const LIMITED_AT = "2026-03-18T10:00:00.000Z";
const NOW = "2026-03-18T10:05:00.000Z";
const PING = "Usage limit reset. Continue.";
const MINUTE = 60_000;
const HOUR = 3_600_000;

type Internals = {
  registerWithQuotaGate(
    selection: { sessionId: string; provider: "claude" | "codex"; accountId: string | null },
    forceQuota: boolean,
  ): Promise<AuthRegistration>;
  releaseQuotaLatches(accountId: string, readStartedAt: number): Promise<void>;
  runQuotaRecheckTick(): Promise<void>;
  probeLatch(sessionId: string): Promise<void>;
  quotaReleaseAttempt(
    session: SessionRecord,
    latchedAt: string,
    options: { basis: "usage" | "reset" | "unknown"; retryPendingClear?: boolean },
  ): { kind: string; attempt?: number; dueAt?: number };
  updateStateHistory(
    session: SessionRecord,
    state: string,
    source: string,
    historySourcePath: string | null,
    serverError: boolean,
    serverErrorEvidence?: "error" | "recovered",
    rateLimitResetAt?: string,
  ): Promise<unknown>;
  authQuota: {
    check(accounts: AuthQuotaAccount[]): Promise<Map<string, AuthQuotaCheck>>;
    releaseHeld(id: string, cooldown: object): boolean;
  };
  recordAuthRotation(rotation: {
    sessionId: string;
    generation: number;
    fromAccountId: string;
    toAccountId: string;
    provider: "claude";
  }): Promise<void>;
  classifySessionRecord(
    session: SessionRecord,
  ): Promise<{ state: string; session?: SessionRecord; runtime?: { runtimeAlive: boolean } }>;
  stateHistory: Map<string, { state: string; at: string; source: string }[]>;
  settleBackgroundSpawns(): Promise<void>;
  refreshDashboardCacheEntry(record: SessionRecord): Promise<void>;
  freshQuotaForClear(session: SessionRecord): Promise<{ status: string } | null>;
  withSessionLifecycleLock<T>(sessionId: string, task: () => Promise<T>): Promise<T>;
  sendWithAttempt(...args: unknown[]): Promise<unknown>;
  runDeliveryTransaction(...args: unknown[]): Promise<{ record: null; recovered: null }>;
};

function usageBody(used: number): string {
  return JSON.stringify({
    five_hour: { utilization: used, resets_at: "2026-03-18T15:00:00Z" },
    seven_day: { utilization: 10, resets_at: "2026-03-20T00:00:00Z" },
  });
}

function hostQuota(used: number, resetsAt: string | null = null) {
  return {
    provider: "claude",
    source: "default",
    label: "default",
    fetchedAt: NOW,
    status: "ok",
    plan: null,
    windows: [{ label: "5h", usedPercent: used, remainingPercent: 100 - used, resetsAt }],
  };
}

function hostError(error = "http_error") {
  return {
    provider: "claude",
    source: "default",
    label: "default",
    fetchedAt: NOW,
    status: "error",
    error,
    message: error,
    httpStatus: null,
  };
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
    readFreshSessionQuotaMock.mockReset().mockResolvedValue(null);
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
    "keeps clearPending=%s, release counters and the probe private in detail and list projections",
    async (clearPending) => {
      const claim = { key: `quota:${LIMITED_AT}@${NOW}`, attempts: 0, pinged: false };
      const chain = { releaseAttempt: 2, unknownAttempt: 3, releasedAt: NOW };
      const probe = { rateLimitedAt: LIMITED_AT, reads: 1, held: "no_usage_api" as const };
      const sessions = createSessionStore(
        runningSession({
          authChangePing: { ...claim, clearPending, ...chain },
          rateLimitProbe: probe,
        }),
      );
      const { service: created, internals } = await service();
      const detail = await created.get("api-1");
      expect(detail.authChangePing).toEqual(claim);
      expect(detail).not.toHaveProperty("rateLimitProbe");
      await internals.refreshDashboardCacheEntry(sessions.get("api-1")!);
      for (const view of ["full", "dashboard"] as const) {
        const listed = (await created.list({ view })).find((item) => item.id === "api-1");
        expect(listed).toBeDefined();
        expect(listed?.authChangePing).toEqual(claim);
        expect(listed).not.toHaveProperty("rateLimitProbe");
      }
      expect(sessions.get("api-1")?.authChangePing).toEqual({ ...claim, clearPending, ...chain });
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
        releaseAttempt: 1,
        releasedAt: expect.stringMatching(/^2026-03-18T10:05:/),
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
        releaseAttempt: 1,
        releasedAt: NOW,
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
      const fresh = readFreshSessionQuotaMock.mockResolvedValue(hostQuota(20));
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
      const fresh = readFreshSessionQuotaMock.mockResolvedValue(hostQuota(20));
      await internals.runQuotaRecheckTick();
      expect(pings(send)).toHaveLength(1);
      await internals.runQuotaRecheckTick();
      expect(fresh).toHaveBeenCalledTimes(1);
      expect(pings(send)).toHaveLength(1);
      created.dispose();
    });
  });

  describe("latch probe", () => {
    const at = (offsetMs: number) => new Date(Date.parse(LIMITED_AT) + offsetMs).toISOString();
    type Fixture = Awaited<ReturnType<typeof service>>;

    // The real clear ends the latch; the default spy leaves the record latched.
    function endLatchOnClear(sessions: Map<string, SessionRecord>, clear: Fixture["clear"]) {
      clear.mockImplementation(async (sessionId: string) => {
        const {
          rateLimitedAt: _limit,
          rateLimitResetAt: _reset,
          rateLimitProbe: _probe,
          ...rest
        } = sessions.get(sessionId)!;
        sessions.set(sessionId, rest);
        return { sessionId, state: "waiting", deliveryScheduled: true };
      });
    }

    function chainClaim(fields: {
      releasedAt: string;
      releaseAttempt?: number;
      unknownAttempt?: number;
    }) {
      return {
        key: `quota:2026-03-18T08:00:00.000Z@${fields.releasedAt}`,
        attempts: 2,
        pinged: true,
        ...fields,
      };
    }

    it.each([
      [1, "usage", 0],
      [1, "reset", 0],
      [2, "usage", 10 * MINUTE],
      [3, "reset", 20 * MINUTE],
      [4, "usage", 40 * MINUTE],
      [5, "usage", 80 * MINUTE],
      [6, "usage", null],
      [1, "unknown", HOUR],
      [2, "unknown", 2 * HOUR],
      [3, "unknown", 4 * HOUR],
      [4, "unknown", 8 * HOUR],
      [5, "unknown", 16 * HOUR],
      [6, "unknown", 24 * HOUR],
      [10, "unknown", 24 * HOUR],
      [11, "unknown", null],
    ] as const)("quotaReleaseDelayMs(%i, %s) is %s", async (attempt, basis, delay) => {
      const { quotaReleaseDelayMs } = await loadSessionServiceModule();
      expect(quotaReleaseDelayMs(attempt, basis)).toBe(delay);
    });

    it.each([
      {
        name: "due without a claim",
        basis: "usage",
        claim: undefined,
        latch: LIMITED_AT,
        kind: "due",
      },
      {
        name: "wait on a repeat limit",
        basis: "usage",
        claim: chainClaim({ releasedAt: "2026-03-18T09:58:00.000Z", releaseAttempt: 1 }),
        latch: LIMITED_AT,
        kind: "wait",
      },
      {
        name: "spent at the usage cap",
        basis: "reset",
        claim: chainClaim({ releasedAt: "2026-03-18T09:58:00.000Z", releaseAttempt: 5 }),
        latch: LIMITED_AT,
        kind: "spent",
      },
      {
        name: "spent at the unknown cap",
        basis: "unknown",
        claim: chainClaim({ releasedAt: "2026-03-18T09:58:00.000Z", unknownAttempt: 10 }),
        latch: "2026-03-18T08:00:00.000Z",
        kind: "spent",
      },
      {
        name: "spent for a released latch",
        basis: "unknown",
        claim: chainClaim({ releasedAt: "2026-03-18T09:58:00.000Z", unknownAttempt: 1 }),
        latch: "2026-03-18T08:00:00.000Z",
        kind: "spent",
      },
    ] as const)("quotaReleaseAttempt is $kind: $name", async ({ basis, claim, latch, kind }) => {
      createSessionStore();
      const { service: created, internals } = await service();
      const session = runningSession({
        rateLimitedAt: latch,
        ...(claim ? { authChangePing: claim } : {}),
      });
      expect(internals.quotaReleaseAttempt(session, latch, { basis }).kind).toBe(kind);
      created.dispose();
    });

    it("reads host usage immediately after a reset-less latch and releases on headroom", async () => {
      const sessions = createSessionStore(runningSession());
      readFreshSessionQuotaMock.mockResolvedValue(hostQuota(20));
      const { service: created, internals, send, clear } = await service();
      await internals.updateStateHistory(
        sessions.get("api-1")!,
        "rate_limited",
        "jsonl",
        null,
        false,
      );
      await vi.waitFor(() => expect(pings(send)).toHaveLength(1));
      expect(readFreshSessionQuotaMock).toHaveBeenCalledOnce();
      expect(clear).toHaveBeenCalledExactlyOnceWith("api-1", true, "auth-change");
      expect(sessions.get("api-1")?.authChangePing).toMatchObject({
        releaseAttempt: 1,
        pinged: true,
      });
      created.dispose();
    });

    it("probes codex host usage through its own source", async () => {
      createSessionStore(runningSession({ agent: "codex", rateLimitedAt: LIMITED_AT }));
      readFreshSessionQuotaMock.mockResolvedValue({ ...hostQuota(20), provider: "codex" });
      const { service: created, internals, send } = await service();
      await internals.runQuotaRecheckTick();
      expect(readFreshSessionQuotaMock).toHaveBeenCalledExactlyOnceWith(
        expect.any(Object),
        expect.objectContaining({ agent: "codex" }),
      );
      expect(pings(send)).toHaveLength(1);
      created.dispose();
    });

    it.each([
      {
        kind: "leased",
        overrides: { auth: { ...managedAuth("remote"), leaseUrl: "http://127.0.0.1:4320" } },
        reads: 0,
      },
      { kind: "cursor", overrides: { agent: "cursor" as const }, reads: 0 },
      { kind: "opencode", overrides: { agent: "opencode" as const }, reads: 0 },
      { kind: "managed api_key", overrides: { auth: managedAuth("keyed") }, reads: 0 },
      { kind: "host no_credentials", overrides: {}, reads: 1 },
    ])("pings a $kind latch with unknown usage after one hour", async ({ overrides, reads }) => {
      authProxyGetStateMock.mockResolvedValue({
        accounts: [account("primary"), { ...account("keyed"), credential: "api_key" }],
        sessions: [],
      });
      readFreshSessionQuotaMock.mockResolvedValue(hostError("no_credentials"));
      const sessions = createSessionStore(
        runningSession({ rateLimitedAt: LIMITED_AT, ...overrides }),
      );
      const { service: created, internals, send, clear } = await service();
      endLatchOnClear(sessions, clear);
      await internals.runQuotaRecheckTick();
      expect(sessions.get("api-1")?.rateLimitProbe).toMatchObject({ held: "no_usage_api" });
      vi.setSystemTime(Date.parse(LIMITED_AT) + HOUR - 1);
      await internals.runQuotaRecheckTick();
      expect(send).not.toHaveBeenCalled();
      vi.setSystemTime(Date.parse(LIMITED_AT) + HOUR);
      await internals.runQuotaRecheckTick();
      await internals.runQuotaRecheckTick();
      expect(pings(send)).toHaveLength(1);
      expect(readFreshSessionQuotaMock).toHaveBeenCalledTimes(reads);
      expect(sessions.get("api-1")?.authChangePing).toMatchObject({
        unknownAttempt: 1,
        pinged: true,
      });
      expect(sessions.get("api-1")?.authChangePing?.releaseAttempt).toBeUndefined();
      created.dispose();
    });

    it("retries a failed usage read at 10, 20, 40, 80 minutes, then holds", async () => {
      const sessions = createSessionStore(
        runningSession({
          rateLimitedAt: LIMITED_AT,
          // Unknown-usage chain spent: only the read schedule runs.
          authChangePing: chainClaim({
            releasedAt: "2026-03-18T09:30:00.000Z",
            unknownAttempt: 10,
          }),
        }),
      );
      const start = Date.parse(NOW);
      const readAt: number[] = [];
      readFreshSessionQuotaMock.mockImplementation(async () => {
        readAt.push((Date.now() - start) / MINUTE);
        return hostError();
      });
      const { service: created, internals, send } = await service();
      for (let minute = 0; minute <= 200; minute += 5) {
        vi.setSystemTime(start + minute * MINUTE);
        await internals.runQuotaRecheckTick();
      }
      expect(readAt).toEqual([0, 10, 30, 70, 150]);
      expect(sessions.get("api-1")?.rateLimitProbe).toMatchObject({
        reads: 5,
        held: "reads_exhausted",
        lastOutcome: "failed",
      });
      expect(send).not.toHaveBeenCalled();
      created.dispose();
    });

    it("releases once when a retried read succeeds", async () => {
      const sessions = createSessionStore(runningSession({ rateLimitedAt: LIMITED_AT }));
      readFreshSessionQuotaMock.mockResolvedValueOnce(hostError()).mockResolvedValue(hostQuota(30));
      const { service: created, internals, send, clear } = await service();
      endLatchOnClear(sessions, clear);
      const start = Date.parse(NOW);
      for (const minute of [0, 5]) {
        vi.setSystemTime(start + minute * MINUTE);
        await internals.runQuotaRecheckTick();
      }
      expect(send).not.toHaveBeenCalled();
      for (const minute of [10, 15, 20]) {
        vi.setSystemTime(start + minute * MINUTE);
        await internals.runQuotaRecheckTick();
      }
      expect(pings(send)).toHaveLength(1);
      expect(readFreshSessionQuotaMock).toHaveBeenCalledTimes(2);
      created.dispose();
    });

    it("releases at the exhausted window reset time, not before, across a restart", async () => {
      const reset = at(35 * MINUTE);
      const sessions = createSessionStore(runningSession({ rateLimitedAt: LIMITED_AT }));
      readFreshSessionQuotaMock.mockResolvedValue(hostQuota(100, reset));
      const first = await service();
      await first.internals.runQuotaRecheckTick();
      expect(sessions.get("api-1")?.rateLimitProbe).toEqual({
        rateLimitedAt: LIMITED_AT,
        reads: 0,
        resetAt: reset,
      });
      const persisted = structuredClone(sessions.get("api-1")!);
      first.service.dispose();

      createSessionStore(persisted);
      const restarted = await service();
      endLatchOnClear(sessions, restarted.clear);
      await restarted.internals.runQuotaRecheckTick();
      await vi.advanceTimersByTimeAsync(30 * MINUTE - 1);
      expect(restarted.send).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(() => expect(pings(restarted.send)).toHaveLength(1));
      expect(readFreshSessionQuotaMock).toHaveBeenCalledOnce();
      expect(logSpurEventMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          event: "session.rate_limit.quota_released",
          details: { rateLimitedAt: LIMITED_AT, releaseAttempt: 1, basis: "reset" },
        }),
      );
      restarted.service.dispose();
    });

    describe("known transcript reset", () => {
      const reset = at(35 * MINUTE);

      async function latchedWithReset(overrides: Partial<SessionRecord> = {}) {
        const sessions = createSessionStore(
          runningSession({ rateLimitedAt: LIMITED_AT, rateLimitResetAt: reset, ...overrides }),
        );
        const fixture = await service();
        vi.spyOn(fixture.internals, "classifySessionRecord").mockResolvedValue({
          state: "waiting",
        });
        await fixture.internals.runQuotaRecheckTick();
        expect(sessions.get("api-1")?.rateLimitProbe).toMatchObject({ resetAt: reset });
        return { sessions, ...fixture };
      }

      // What the classifier does once the reset passes: the latch ends, the probe stays.
      async function classifierFrees(fixture: { sessions: Map<string, SessionRecord> } & Fixture) {
        await fixture.internals.updateStateHistory(
          fixture.sessions.get("api-1")!,
          "waiting",
          "jsonl",
          null,
          false,
        );
      }

      it.each(["timer first", "classifier first", "extra limit record after the latch"])(
        "pings once when a known reset passes (%s)",
        async (order) => {
          const fixture = await latchedWithReset();
          const { sessions, internals, send, clear } = fixture;
          endLatchOnClear(sessions, clear);
          if (order === "extra limit record after the latch") {
            await internals.updateStateHistory(
              sessions.get("api-1")!,
              "rate_limited",
              "jsonl",
              null,
              false,
            );
            expect(sessions.get("api-1")?.rateLimitedAt).toBe(LIMITED_AT);
          }
          await vi.advanceTimersByTimeAsync(30 * MINUTE - 1);
          expect(send).not.toHaveBeenCalled();
          if (order === "timer first") {
            await vi.advanceTimersByTimeAsync(1);
            await vi.waitFor(() => expect(pings(send)).toHaveLength(1));
            expect(clear).toHaveBeenCalledOnce();
          } else {
            vi.setSystemTime(Date.parse(reset) + 1);
            await classifierFrees(fixture);
            await vi.waitFor(() => expect(pings(send)).toHaveLength(1));
            expect(clear).not.toHaveBeenCalled();
          }
          await vi.advanceTimersByTimeAsync(MINUTE);
          await internals.runQuotaRecheckTick();
          expect(pings(send)).toHaveLength(1);
          expect(sessions.get("api-1")?.rateLimitProbe).toBeUndefined();
          fixture.service.dispose();
        },
      );

      it.each(["queued messages", "pending telegram batch"])(
        "does not ping at a known reset when %s resume the session",
        async (input) => {
          if (input === "pending telegram batch") hasPendingTelegramSendMock.mockReturnValue(true);
          const fixture = await latchedWithReset(
            input === "queued messages"
              ? { queuedMessages: { messages: ["held"], awaitingPrompt: true } }
              : {},
          );
          vi.setSystemTime(Date.parse(reset) + 1);
          await classifierFrees(fixture);
          await vi.waitFor(() =>
            expect(fixture.sessions.get("api-1")?.authChangePing).toMatchObject({
              clearPending: false,
            }),
          );
          expect(fixture.send).not.toHaveBeenCalled();
          fixture.service.dispose();
        },
      );

      it("keeps one reset ping across a restart after the ping", async () => {
        const fixture = await latchedWithReset();
        vi.setSystemTime(Date.parse(reset) + 1);
        await classifierFrees(fixture);
        await vi.waitFor(() => expect(pings(fixture.send)).toHaveLength(1));
        const persisted = structuredClone(fixture.sessions.get("api-1")!);
        fixture.service.dispose();

        createSessionStore(persisted);
        const restarted = await service();
        vi.spyOn(restarted.internals, "classifySessionRecord").mockResolvedValue({
          state: "waiting",
        });
        await restarted.internals.runQuotaRecheckTick();
        await vi.advanceTimersByTimeAsync(HOUR);
        expect(restarted.send).not.toHaveBeenCalled();
        restarted.service.dispose();
      });

      it("keeps one reset ping after an account rotation replaces the claim", async () => {
        const fixture = await latchedWithReset();
        vi.setSystemTime(Date.parse(reset) + 1);
        await classifierFrees(fixture);
        await vi.waitFor(() => expect(pings(fixture.send)).toHaveLength(1));
        // The claim a later account rotation writes in place of the quota claim.
        fixture.sessions.set("api-1", {
          ...fixture.sessions.get("api-1")!,
          authChangePing: { key: "2:backup", attempts: 1, pinged: true },
        });
        await fixture.internals.runQuotaRecheckTick();
        await vi.advanceTimersByTimeAsync(HOUR);
        await fixture.internals.probeLatch("api-1");
        expect(pings(fixture.send)).toHaveLength(1);
        fixture.service.dispose();
      });

      it("drops the reset probe on a manual clear", async () => {
        const sessions = createSessionStore(
          runningSession({ agent: "opencode", rateLimitedAt: LIMITED_AT, rateLimitResetAt: reset }),
        );
        const { service: created, internals, send, clear } = await service();
        clear.mockRestore();
        vi.spyOn(internals, "classifySessionRecord").mockImplementation(async (session) => ({
          state: "waiting",
          session,
          runtime: { runtimeAlive: true },
        }));
        await internals.runQuotaRecheckTick();
        expect(sessions.get("api-1")?.rateLimitProbe).toMatchObject({ resetAt: reset });
        await created.clearRateLimit("api-1", true, "cli");
        expect(sessions.get("api-1")?.rateLimitProbe).toBeUndefined();
        await vi.advanceTimersByTimeAsync(HOUR);
        await internals.runQuotaRecheckTick();
        expect(send).not.toHaveBeenCalled();
        created.dispose();
      });

      it("finishes a reset ping interrupted by a restart after its claim", async () => {
        const releasedAt = at(2 * MINUTE);
        const sessions = createSessionStore(
          runningSession({
            authChangePing: {
              key: `quota:${LIMITED_AT}@${releasedAt}`,
              attempts: 0,
              pinged: false,
              clearPending: true,
              releaseAttempt: 1,
              releasedAt,
            },
          }),
        );
        const { service: created, internals, send, clear } = await service();
        vi.spyOn(internals, "classifySessionRecord").mockResolvedValue({ state: "waiting" });
        await internals.runQuotaRecheckTick();
        await internals.runQuotaRecheckTick();
        expect(pings(send)).toHaveLength(1);
        expect(clear).not.toHaveBeenCalled();
        expect(sessions.get("api-1")?.authChangePing).toMatchObject({
          pinged: true,
          clearPending: false,
        });
        created.dispose();
      });

      it("drops the probe of an expired reset whose release chain is spent", async () => {
        const sessions = createSessionStore(
          runningSession({
            rateLimitProbe: { rateLimitedAt: LIMITED_AT, reads: 0, resetAt: at(2 * MINUTE) },
            authChangePing: chainClaim({ releasedAt: at(-10 * MINUTE), releaseAttempt: 5 }),
          }),
        );
        const { service: created, internals, send } = await service();
        await internals.runQuotaRecheckTick();
        expect(sessions.get("api-1")?.rateLimitProbe).toBeUndefined();
        expect(send).not.toHaveBeenCalled();
        created.dispose();
      });

      it("does not ping at a known reset after the agent resumed", async () => {
        const fixture = await latchedWithReset();
        vi.setSystemTime(Date.parse(reset) + 1);
        const {
          rateLimitedAt: _limit,
          rateLimitResetAt: _reset,
          ...freed
        } = fixture.sessions.get("api-1")!;
        fixture.sessions.set("api-1", freed);
        fixture.internals.stateHistory.set("api-1", [
          { state: "working", at: at(36 * MINUTE), source: "jsonl" },
          { state: "waiting", at: at(37 * MINUTE), source: "jsonl" },
        ]);
        await fixture.internals.probeLatch("api-1");
        expect(fixture.send).not.toHaveBeenCalled();
        expect(fixture.sessions.get("api-1")?.authChangePing).toMatchObject({
          clearPending: false,
          pinged: false,
        });
        fixture.service.dispose();
      });

      it("does not ping at a known reset after the agent resumed and went idle before it", async () => {
        const fixture = await latchedWithReset();
        await fixture.internals.updateStateHistory(
          fixture.sessions.get("api-1")!,
          "waiting",
          "jsonl",
          null,
          false,
        );
        expect(fixture.sessions.get("api-1")?.rateLimitProbe).toBeUndefined();
        await vi.advanceTimersByTimeAsync(HOUR);
        await fixture.internals.runQuotaRecheckTick();
        expect(fixture.send).not.toHaveBeenCalled();
        fixture.service.dispose();
      });
    });

    it("walks the unknown-usage gradient from persisted records and holds after ten releases", async () => {
      const hours = [1, 2, 4, 8, 16, 24, 24, 24, 24, 24];
      for (let done = 0; done <= 10; done += 1) {
        vi.setSystemTime(Date.parse(NOW));
        const sessions = createSessionStore(
          runningSession({
            agent: "cursor",
            rateLimitedAt: LIMITED_AT,
            ...(done > 0
              ? {
                  authChangePing: chainClaim({
                    releasedAt: "2026-03-18T09:30:00.000Z",
                    unknownAttempt: done,
                  }),
                }
              : {}),
          }),
        );
        const { service: created, internals, send } = await service();
        const step = hours[done] ?? 30 * 24;
        vi.setSystemTime(Date.parse(LIMITED_AT) + step * HOUR - 1);
        await internals.runQuotaRecheckTick();
        expect(send).not.toHaveBeenCalled();
        vi.setSystemTime(Date.parse(LIMITED_AT) + step * HOUR);
        await internals.runQuotaRecheckTick();
        expect(pings(send)).toHaveLength(done < 10 ? 1 : 0);
        if (done < 10)
          expect(sessions.get("api-1")?.authChangePing).toMatchObject({
            unknownAttempt: done + 1,
          });
        created.dispose();
      }
    });

    it("restarts the gradient after an hour without a new limit", async () => {
      createSessionStore(
        runningSession({
          agent: "cursor",
          rateLimitedAt: LIMITED_AT,
          authChangePing: chainClaim({ releasedAt: at(-61 * MINUTE), unknownAttempt: 10 }),
        }),
      );
      const { service: created, internals, send } = await service();
      vi.setSystemTime(Date.parse(LIMITED_AT) + HOUR);
      await internals.runQuotaRecheckTick();
      expect(pings(send)).toHaveLength(1);
      created.dispose();
    });

    it("counts gradient pings across knowledge releases in one chain", async () => {
      createSessionStore(
        runningSession({
          agent: "cursor",
          rateLimitedAt: LIMITED_AT,
          authChangePing: chainClaim({
            releasedAt: at(-5 * MINUTE),
            releaseAttempt: 1,
            unknownAttempt: 4,
          }),
        }),
      );
      const { service: created, internals, send } = await service();
      vi.setSystemTime(Date.parse(LIMITED_AT) + 16 * HOUR);
      await internals.runQuotaRecheckTick();
      expect(pings(send)).toHaveLength(1);
      created.dispose();
    });

    it("sends one gradient ping for repeated limit events within one step", async () => {
      const sessions = createSessionStore(
        runningSession({ agent: "cursor", rateLimitedAt: LIMITED_AT }),
      );
      const { service: created, internals, send } = await service();
      vi.setSystemTime(Date.parse(LIMITED_AT) + HOUR);
      for (let event = 0; event < 3; event += 1)
        await internals.updateStateHistory(
          sessions.get("api-1")!,
          "rate_limited",
          "jsonl",
          null,
          false,
        );
      await Promise.all([
        internals.runQuotaRecheckTick(),
        internals.probeLatch("api-1"),
        internals.probeLatch("api-1"),
      ]);
      await internals.runQuotaRecheckTick();
      expect(sessions.get("api-1")?.rateLimitedAt).toBe(LIMITED_AT);
      expect(pings(send)).toHaveLength(1);
      created.dispose();
    });

    it("skips the gradient ping when held input resumes the session", async () => {
      const sessions = createSessionStore(
        runningSession({
          agent: "cursor",
          rateLimitedAt: LIMITED_AT,
          queuedMessages: { messages: ["held"], awaitingPrompt: true },
        }),
      );
      const { service: created, internals, send, clear } = await service();
      vi.setSystemTime(Date.parse(LIMITED_AT) + HOUR);
      await internals.runQuotaRecheckTick();
      expect(clear).toHaveBeenCalledOnce();
      expect(send).not.toHaveBeenCalled();
      expect(sessions.get("api-1")?.authChangePing).toMatchObject({
        unknownAttempt: 1,
        clearPending: false,
      });
      created.dispose();
    });

    it("keeps the read schedule running under the gradient", async () => {
      const sessions = createSessionStore(runningSession({ rateLimitedAt: LIMITED_AT }));
      const start = Date.parse(NOW);
      const readAt: number[] = [];
      readFreshSessionQuotaMock.mockImplementation(async () => {
        readAt.push((Date.now() - start) / MINUTE);
        return hostError();
      });
      const { service: created, internals, send, clear } = await service();
      endLatchOnClear(sessions, clear);
      for (let minute = 0; minute <= 120; minute += 5) {
        vi.setSystemTime(start + minute * MINUTE);
        await internals.runQuotaRecheckTick();
        if (minute < 55) expect(send).not.toHaveBeenCalled();
      }
      expect(readAt).toEqual([0, 10, 30]);
      expect(pings(send)).toHaveLength(1);
      created.dispose();
    });

    it.each(["headroom read", "exhausted window with reset", "structured reset"])(
      "knowledge pre-empts the gradient (%s)",
      async (knowledge) => {
        const reset = at(2 * HOUR);
        const sessions = createSessionStore(
          runningSession({
            rateLimitedAt: LIMITED_AT,
            ...(knowledge === "structured reset" ? { rateLimitResetAt: reset } : {}),
          }),
        );
        readFreshSessionQuotaMock
          .mockResolvedValueOnce(hostError())
          .mockResolvedValueOnce(hostError())
          .mockResolvedValue(knowledge === "headroom read" ? hostQuota(30) : hostQuota(100, reset));
        const { service: created, internals, send, clear } = await service();
        endLatchOnClear(sessions, clear);
        for (let minute = 0; minute <= 60; minute += 5) {
          await internals.runQuotaRecheckTick();
          await vi.advanceTimersByTimeAsync(5 * MINUTE);
        }
        if (knowledge === "headroom read") {
          expect(pings(send)).toHaveLength(1);
          expect(sessions.get("api-1")?.authChangePing).toMatchObject({ releaseAttempt: 1 });
          expect(sessions.get("api-1")?.authChangePing?.unknownAttempt).toBeUndefined();
        } else {
          expect(send).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(HOUR);
          await vi.waitFor(() => expect(pings(send)).toHaveLength(1));
          expect(sessions.get("api-1")?.authChangePing?.unknownAttempt).toBeUndefined();
        }
        created.dispose();
      },
    );

    it("holds the gradient while the latest read shows an exhausted window without reset", async () => {
      const sessions = createSessionStore(runningSession({ rateLimitedAt: LIMITED_AT }));
      readFreshSessionQuotaMock
        .mockResolvedValueOnce(hostQuota(100))
        .mockResolvedValueOnce(hostQuota(100))
        .mockResolvedValueOnce(hostQuota(100))
        .mockResolvedValue(hostError());
      const { service: created, internals, send, clear } = await service();
      endLatchOnClear(sessions, clear);
      const start = Date.parse(NOW);
      for (let minute = 0; minute <= 65; minute += 5) {
        vi.setSystemTime(start + minute * MINUTE);
        await internals.runQuotaRecheckTick();
      }
      expect(send).not.toHaveBeenCalled();
      expect(sessions.get("api-1")?.rateLimitProbe).toMatchObject({
        reads: 3,
        lastOutcome: "exhausted_no_reset",
      });
      vi.setSystemTime(start + 70 * MINUTE);
      await internals.runQuotaRecheckTick();
      expect(pings(send)).toHaveLength(1);
      created.dispose();
    });

    it("falls back to reads and the gradient when the reset chain is spent", async () => {
      const reset = at(25 * MINUTE);
      const sessions = createSessionStore(
        runningSession({
          rateLimitedAt: LIMITED_AT,
          authChangePing: chainClaim({ releasedAt: at(-10 * MINUTE), releaseAttempt: 5 }),
        }),
      );
      readFreshSessionQuotaMock
        .mockResolvedValueOnce(hostQuota(100, reset))
        .mockResolvedValue(hostError());
      const { service: created, internals, send, clear } = await service();
      endLatchOnClear(sessions, clear);
      await internals.runQuotaRecheckTick();
      expect(sessions.get("api-1")?.rateLimitProbe).toMatchObject({ resetAt: reset });
      await vi.advanceTimersByTimeAsync(20 * MINUTE);
      await vi.waitFor(() =>
        expect(sessions.get("api-1")?.rateLimitProbe).toMatchObject({ reads: 1 }),
      );
      expect(sessions.get("api-1")?.rateLimitProbe?.resetAt).toBeUndefined();
      expect(send).not.toHaveBeenCalled();
      vi.setSystemTime(Date.parse(LIMITED_AT) + HOUR);
      await internals.runQuotaRecheckTick();
      expect(pings(send)).toHaveLength(1);
      expect(sessions.get("api-1")?.authChangePing).toMatchObject({
        releaseAttempt: 5,
        unknownAttempt: 1,
      });
      created.dispose();
    });

    it("keeps the gradient running after the usage chain is spent", async () => {
      createSessionStore(
        runningSession({
          rateLimitedAt: LIMITED_AT,
          authChangePing: chainClaim({ releasedAt: at(-10 * MINUTE), releaseAttempt: 5 }),
        }),
      );
      readFreshSessionQuotaMock.mockResolvedValue(hostQuota(20));
      const { service: created, internals, send } = await service();
      await internals.runQuotaRecheckTick();
      expect(send).not.toHaveBeenCalled();
      vi.setSystemTime(Date.parse(LIMITED_AT) + HOUR);
      await internals.runQuotaRecheckTick();
      expect(pings(send)).toHaveLength(1);
      created.dispose();
    });

    it("waits out an account cooldown before the unknown-usage ping, re-arming when extended", async () => {
      const keyed = { ...account("keyed"), credential: "api_key" as const };
      const cooled = (minutes: number) => ({
        cooldownUntil: at(minutes * MINUTE),
        cooldownSince: LIMITED_AT,
      });
      authProxyGetStateMock.mockResolvedValue({
        accounts: [{ ...keyed, ...cooled(90) }],
        sessions: [],
      });
      createSessionStore(runningSession({ auth: managedAuth("keyed"), rateLimitedAt: LIMITED_AT }));
      const { service: created, internals, send } = await service();
      await internals.runQuotaRecheckTick();
      await vi.advanceTimersByTimeAsync(55 * MINUTE);
      await internals.runQuotaRecheckTick();
      expect(send).not.toHaveBeenCalled();
      authProxyGetStateMock.mockResolvedValue({
        accounts: [{ ...keyed, ...cooled(120) }],
        sessions: [],
      });
      await vi.advanceTimersByTimeAsync(30 * MINUTE);
      expect(send).not.toHaveBeenCalled();
      authProxyGetStateMock.mockResolvedValue({ accounts: [keyed], sessions: [] });
      await vi.advanceTimersByTimeAsync(30 * MINUTE);
      await vi.waitFor(() => expect(pings(send)).toHaveLength(1));
      expect(authProxyClearCooldownMock).not.toHaveBeenCalled();
      created.dispose();
    });

    it.each(["cooldown active", "release held"])(
      "defers a declined managed headroom read (%s), then releases on a later read",
      async (reason) => {
        const lapsed = { until: at(30 * MINUTE), since: LIMITED_AT };
        authProxyGetStateMock.mockResolvedValue({
          accounts: [account("primary", lapsed)],
          sessions: [],
        });
        if (reason === "cooldown active")
          authProxyClearCooldownMock.mockResolvedValue({ cleared: false, active: true });
        const sessions = createSessionStore(
          runningSession({ auth: managedAuth(), rateLimitedAt: LIMITED_AT }),
        );
        const { service: created, internals, send } = await service();
        const held = vi
          .spyOn(internals.authQuota, "releaseHeld")
          .mockReturnValue(reason === "release held");
        // Past the first unknown-usage step: a declined read must not fall through to it.
        vi.setSystemTime(Date.parse(LIMITED_AT) + 2 * HOUR);
        await internals.runQuotaRecheckTick();
        await internals.runQuotaRecheckTick();
        expect(send).not.toHaveBeenCalled();
        expect(sessions.get("api-1")?.rateLimitProbe).toEqual({
          rateLimitedAt: LIMITED_AT,
          reads: 0,
          lastOutcome: "declined",
          nextReadAt: new Date(Date.now() + 10 * MINUTE).toISOString(),
        });

        held.mockReturnValue(false);
        authProxyClearCooldownMock.mockResolvedValue({ cleared: true, active: false });
        vi.setSystemTime(Date.now() + 10 * MINUTE);
        await internals.runQuotaRecheckTick();
        await vi.waitFor(() => expect(pings(send)).toHaveLength(1));
        await internals.runQuotaRecheckTick();
        expect(pings(send)).toHaveLength(1);
        expect(sessions.get("api-1")?.authChangePing).toMatchObject({ releaseAttempt: 1 });
        created.dispose();
      },
    );

    it("stops after a managed headroom read whose usage release still waits", async () => {
      authProxyGetStateMock.mockResolvedValue({ accounts: [account("primary")], sessions: [] });
      createSessionStore(
        runningSession({
          auth: managedAuth(),
          rateLimitedAt: LIMITED_AT,
          authChangePing: chainClaim({ releasedAt: at(-5 * MINUTE), releaseAttempt: 4 }),
          // A probe persisted with its read due.
          rateLimitProbe: { rateLimitedAt: LIMITED_AT, reads: 0 },
        }),
      );
      const { service: created, internals, send } = await service();
      // Unknown-usage step 1 is due; usage attempt 5 waits until 80 min.
      vi.setSystemTime(Date.parse(LIMITED_AT) + 65 * MINUTE);
      await internals.runQuotaRecheckTick();
      await vi.advanceTimersByTimeAsync(20);
      expect(send).not.toHaveBeenCalled();
      created.dispose();
    });

    it("sends one gradient ping for repeated cooldownBlocked events within one step", async () => {
      authProxyGetStateMock.mockResolvedValue({ accounts: [account("primary")], sessions: [] });
      authProxyGetUsageMock.mockImplementation(async (ids: string[]) =>
        ids.map((accountId) => ({ accountId, status: "error", httpStatus: 500 })),
      );
      createSessionStore(runningSession({ auth: managedAuth(), rateLimitedAt: LIMITED_AT }));
      const { service: created, internals, send } = await service();
      vi.setSystemTime(Date.parse(LIMITED_AT) + HOUR);
      for (let event = 0; event < 3; event += 1) {
        authProxyCooldownBlockedHandler.current!("primary");
        await internals.runQuotaRecheckTick();
        await vi.advanceTimersByTimeAsync(20);
      }
      expect(pings(send)).toHaveLength(1);
      created.dispose();
    });

    it("re-runs a probe triggered while one is in flight", async () => {
      const reset = at(40 * MINUTE);
      const sessions = createSessionStore(runningSession());
      let fail!: (value: unknown) => void;
      readFreshSessionQuotaMock.mockReturnValue(
        new Promise((resolve) => {
          fail = resolve;
        }),
      );
      const { service: created, internals, send, clear } = await service();
      endLatchOnClear(sessions, clear);
      await internals.updateStateHistory(
        sessions.get("api-1")!,
        "rate_limited",
        "jsonl",
        null,
        false,
      );
      await vi.waitFor(() => expect(readFreshSessionQuotaMock).toHaveBeenCalledOnce());
      // The reset record lands while the first read is still running.
      await internals.updateStateHistory(
        sessions.get("api-1")!,
        "rate_limited",
        "jsonl",
        null,
        false,
        undefined,
        reset,
      );
      fail(hostError());
      await vi.waitFor(() =>
        expect(sessions.get("api-1")?.rateLimitProbe).toMatchObject({ resetAt: reset }),
      );
      await vi.advanceTimersByTimeAsync(Date.parse(reset) - Date.now());
      await vi.waitFor(() => expect(pings(send)).toHaveLength(1));
      created.dispose();
    });

    it.each(["cursor", "opencode"] as const)(
      "never lends a cached Claude headroom read to a %s session",
      async (agent) => {
        const sessions = createSessionStore(
          runningSession({ id: "api-c", rateLimitedAt: LIMITED_AT }),
          runningSession({ agent, rateLimitedAt: LIMITED_AT }),
        );
        readFreshSessionQuotaMock.mockResolvedValue(hostQuota(20));
        const { service: created, internals, clear } = await service();
        await expect(internals.freshQuotaForClear(sessions.get("api-c")!)).resolves.toMatchObject({
          status: "ok",
        });
        expect(readFreshSessionQuotaMock).toHaveBeenCalledOnce();

        await expect(internals.freshQuotaForClear(sessions.get("api-1")!)).resolves.toBeNull();
        clear.mockRestore();
        await expect(created.clearRateLimit("api-1", false, "cli")).rejects.toThrow(
          "Quota unavailable",
        );
        vi.spyOn(internals, "sendWithAttempt").mockResolvedValue({ view: {}, attempt: null });
        await created.sendFromRequest("api-1", { message: "continue please" });
        expect(sessions.get("api-1")?.rateLimitedAt).toBe(LIMITED_AT);
        expect(sessions.get("api-1")?.authChangePing).toBeUndefined();
        await internals.probeLatch("api-1");
        expect(sessions.get("api-1")?.rateLimitProbe).toMatchObject({ held: "no_usage_api" });
        expect(readFreshSessionQuotaMock).toHaveBeenCalledOnce();
        created.dispose();
      },
    );

    it("shares one host usage read across sessions on one account and with the send gate", async () => {
      const sessions = createSessionStore(
        runningSession({ rateLimitedAt: LIMITED_AT }),
        runningSession({ id: "api-2", rateLimitedAt: LIMITED_AT }),
        runningSession({ id: "api-3", rateLimitedAt: LIMITED_AT }),
      );
      let answer!: (value: unknown) => void;
      readFreshSessionQuotaMock.mockReturnValue(
        new Promise((resolve) => {
          answer = resolve;
        }),
      );
      const { service: created, internals, send } = await service();
      const gate = internals.freshQuotaForClear(sessions.get("api-3")!);
      const tick = internals.runQuotaRecheckTick();
      await vi.advanceTimersByTimeAsync(10);
      answer(hostQuota(20));
      await tick;
      await expect(gate).resolves.toMatchObject({ status: "ok" });
      expect(readFreshSessionQuotaMock).toHaveBeenCalledOnce();
      expect(
        pings(send)
          .map(([id]) => id)
          .sort(),
      ).toEqual(["api-1", "api-2", "api-3"]);
      created.dispose();
    });

    describe("latch-less rate-limited sessions", () => {
      it("stamps one after its first classification and probes it", async () => {
        const sessions = createSessionStore(runningSession({ agent: "cursor" }));
        const { service: created, internals, send } = await service();
        await internals.runQuotaRecheckTick();
        expect(sessions.get("api-1")?.rateLimitedAt).toBeUndefined();
        internals.stateHistory.set("api-1", [{ state: "rate_limited", at: NOW, source: "jsonl" }]);
        await internals.runQuotaRecheckTick();
        expect(sessions.get("api-1")?.rateLimitedAt).toBe(NOW);
        expect(sessions.get("api-1")?.rateLimitProbe).toMatchObject({ held: "no_usage_api" });
        vi.setSystemTime(Date.parse(NOW) + HOUR);
        await internals.runQuotaRecheckTick();
        expect(pings(send)).toHaveLength(1);
        created.dispose();
      });

      it("skips the stamp when the session classifies waiting before the lock", async () => {
        const sessions = createSessionStore(runningSession({ agent: "cursor" }));
        const { service: created, internals } = await service();
        internals.stateHistory.set("api-1", [{ state: "rate_limited", at: NOW, source: "jsonl" }]);
        const lock = internals.withSessionLifecycleLock.bind(internals);
        vi.spyOn(internals, "withSessionLifecycleLock").mockImplementation(async (id, task) => {
          internals.stateHistory.get("api-1")?.push({ state: "waiting", at: NOW, source: "jsonl" });
          return lock(id, task);
        });
        await internals.runQuotaRecheckTick();
        expect(sessions.get("api-1")?.rateLimitedAt).toBeUndefined();
        created.dispose();
      });

      it("leaves it alone while rate-limit reactivation is enabled", async () => {
        const config = baseConfig();
        config.rateLimitReactivation.afterHours = 2;
        loadConfigMock.mockReturnValue(config);
        const sessions = createSessionStore(runningSession({ agent: "cursor" }));
        const { service: created, internals } = await service();
        internals.stateHistory.set("api-1", [{ state: "rate_limited", at: NOW, source: "jsonl" }]);
        await internals.runQuotaRecheckTick();
        expect(sessions.get("api-1")?.rateLimitedAt).toBeUndefined();
        created.dispose();
      });
    });
  });

  describe("release chain and held input", () => {
    it.each([
      {
        name: "queued messages",
        record: { queuedMessages: { messages: ["held"], awaitingPrompt: true } },
      },
      { name: "pending telegram batch", record: {}, telegram: true },
      {
        name: "runner drains first",
        record: { queuedMessages: { messages: ["held"], awaitingPrompt: true } },
        drain: true,
      },
    ])(
      "skips the continue ping when held input resumes the session ($name)",
      async ({ record, telegram, drain }) => {
        if (telegram) hasPendingTelegramSendMock.mockReturnValue(true);
        const sessions = createSessionStore(
          runningSession({ auth: managedAuth(), rateLimitedAt: LIMITED_AT, ...record }),
        );
        const { service: created, internals, send, clear } = await service();
        if (drain)
          clear.mockImplementation(async () => {
            const { queuedMessages: _queued, ...drained } = sessions.get("api-1")!;
            sessions.set("api-1", drained);
            return { sessionId: "api-1", state: "waiting", deliveryScheduled: true };
          });
        await internals.releaseQuotaLatches("primary", Date.parse(NOW));
        expect(clear).toHaveBeenCalledOnce();
        expect(send).not.toHaveBeenCalled();
        expect(sessions.get("api-1")?.authChangePing).toMatchObject({
          clearPending: false,
          pinged: false,
        });
        created.dispose();
      },
    );

    it("pings once when no input is held", async () => {
      createSessionStore(runningSession({ auth: managedAuth(), rateLimitedAt: LIMITED_AT }));
      const { service: created, internals, send } = await service();
      await internals.releaseQuotaLatches("primary", Date.parse(NOW));
      expect(pings(send)).toHaveLength(1);
      created.dispose();
    });

    it.each([2, 3, 4, 5])(
      "re-latch attempt %i waits its backoff, then releases once",
      async (attempt) => {
        const minutes = 10 * 2 ** (attempt - 2);
        const sessions = createSessionStore(
          runningSession({
            auth: managedAuth(),
            rateLimitedAt: LIMITED_AT,
            authChangePing: {
              key: `quota:2026-03-18T09:00:00.000Z@${"2026-03-18T09:30:00.000Z"}`,
              attempts: 1,
              pinged: true,
              releaseAttempt: attempt - 1,
              releasedAt: "2026-03-18T09:30:00.000Z",
            },
          }),
        );
        const { service: created, internals, send } = await service();
        vi.setSystemTime(Date.parse(LIMITED_AT) + minutes * MINUTE - 1);
        await internals.releaseQuotaLatches("primary", Date.now());
        expect(send).not.toHaveBeenCalled();
        vi.setSystemTime(Date.parse(LIMITED_AT) + minutes * MINUTE);
        await internals.releaseQuotaLatches("primary", Date.now());
        await internals.releaseQuotaLatches("primary", Date.now() + 1);
        expect(pings(send)).toHaveLength(1);
        expect(sessions.get("api-1")?.authChangePing).toMatchObject({ releaseAttempt: attempt });
        created.dispose();
      },
    );

    it("stops automatic release after the fifth attempt", async () => {
      createSessionStore(
        runningSession({
          auth: managedAuth(),
          rateLimitedAt: LIMITED_AT,
          authChangePing: {
            key: "quota:2026-03-18T09:00:00.000Z@2026-03-18T09:30:00.000Z",
            attempts: 1,
            pinged: true,
            releaseAttempt: 5,
            releasedAt: "2026-03-18T09:30:00.000Z",
          },
        }),
      );
      const { service: created, internals, send } = await service();
      vi.setSystemTime(Date.parse(LIMITED_AT) + 24 * HOUR);
      await internals.releaseQuotaLatches("primary", Date.now());
      expect(send).not.toHaveBeenCalled();
      created.dispose();
    });

    it("keeps the release chain across an account rotation", async () => {
      const releasedAt = "2026-03-18T09:30:00.000Z";
      const sessions = createSessionStore(
        runningSession({
          auth: managedAuth(),
          rateLimitedAt: LIMITED_AT,
          authChangePing: {
            key: `quota:2026-03-18T09:00:00.000Z@${releasedAt}`,
            attempts: 1,
            pinged: true,
            releaseAttempt: 3,
            unknownAttempt: 2,
            releasedAt,
          },
        }),
      );
      const { service: created, internals } = await service();
      await internals.recordAuthRotation({
        sessionId: "api-1",
        generation: 1,
        fromAccountId: "primary",
        toAccountId: "backup",
        provider: "claude",
      });
      const rotated = sessions.get("api-1")!;
      expect(rotated.authChangePing).toMatchObject({
        key: "1:backup",
        releaseAttempt: 3,
        unknownAttempt: 2,
        releasedAt,
      });
      const pinged = { ...rotated, authChangePing: { ...rotated.authChangePing!, pinged: true } };
      const relatch = "2026-03-18T10:00:00.000Z";
      expect(internals.quotaReleaseAttempt(pinged, relatch, { basis: "usage" })).toEqual({
        kind: "wait",
        attempt: 4,
        dueAt: Date.parse(relatch) + 40 * MINUTE,
      });
      created.dispose();
    });

    it.each([
      { gapMinutes: 59, kind: "spent" },
      { gapMinutes: 61, kind: "due" },
    ])(
      "a carried chain at the cap with a $gapMinutes min gap is $kind",
      async ({ gapMinutes, kind }) => {
        createSessionStore();
        const { service: created, internals } = await service();
        const releasedAt = new Date(Date.parse(LIMITED_AT) - gapMinutes * MINUTE).toISOString();
        const session = runningSession({
          rateLimitedAt: LIMITED_AT,
          authChangePing: {
            key: "2:backup",
            attempts: 1,
            pinged: true,
            releaseAttempt: 5,
            releasedAt,
          },
        });
        expect(internals.quotaReleaseAttempt(session, LIMITED_AT, { basis: "usage" }).kind).toBe(
          kind,
        );
        created.dispose();
      },
    );

    it("treats an account-change claim without a release chain as attempt 1", async () => {
      createSessionStore();
      const { service: created, internals } = await service();
      const session = runningSession({
        rateLimitedAt: LIMITED_AT,
        authChangePing: { key: "2:backup", attempts: 1, pinged: true },
      });
      expect(internals.quotaReleaseAttempt(session, LIMITED_AT, { basis: "usage" })).toEqual({
        kind: "due",
        attempt: 1,
      });
      created.dispose();
    });
  });
});
