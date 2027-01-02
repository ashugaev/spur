import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as persistence from "../../src/persisted-alerts.js";
import {
  consumeTelegramConsentRetry,
  pruneTelegramConsentRetries,
  readTelegramConsentRetries,
  recordTelegramConsentRetry,
} from "../../src/telegram-consent-retry.js";
import { createTempDir } from "../helpers/common.js";

describe("durable Telegram consent retry authority", () => {
  let dataDir: string;
  const route = {
    projectId: "api",
    sourceId: "chat",
    chatId: -1001,
    credentialHash: "a".repeat(64),
    provenance: "retained" as const,
  };
  const delivery = () => ({
    sessionId: "api-1",
    requestId: "challenge-a",
    kind: "delivery" as const,
    route,
    retryAt: Date.now() + 120_000,
  });
  const path = () => join(dataDir, "telegram-consent-retries", "api-1.json");

  beforeEach(async () => {
    dataDir = await createTempDir("telegram-consent-retry-");
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("persists independent creation and delivery proof in a private document", () => {
    const first = recordTelegramConsentRetry(dataDir, {
      ...delivery(),
      placeholder: { messageId: 77, messageThreadId: 7 },
    });
    const creation = recordTelegramConsentRetry(dataDir, {
      ...delivery(),
      kind: "create",
      allocationAttemptId: "allocation-a",
      serverRetryAt: Date.now() + 120_000,
    });
    expect(readTelegramConsentRetries(dataDir, "api-1")).toEqual([first, creation]);
    expect(statSync(path()).mode & 0o777).toBe(0o600);
    vi.setSystemTime(Date.now() + 120_000);
    expect(consumeTelegramConsentRetry(dataDir, creation)).toBe(true);
    expect(readTelegramConsentRetries(dataDir, "api-1")).toEqual([first]);
  });

  it("consumes a due proof once and refuses early, stale and concurrent claims", async () => {
    const original = recordTelegramConsentRetry(dataDir, delivery());
    expect(consumeTelegramConsentRetry(dataDir, original)).toBe(false);
    const current = recordTelegramConsentRetry(dataDir, delivery());
    vi.setSystemTime(Date.now() + 120_000);
    expect(consumeTelegramConsentRetry(dataDir, original)).toBe(false);
    expect(
      await Promise.all([
        Promise.resolve().then(() => consumeTelegramConsentRetry(dataDir, current)),
        Promise.resolve().then(() => consumeTelegramConsentRetry(dataDir, current)),
      ]),
    ).toEqual([true, false]);
    expect(readTelegramConsentRetries(dataDir, "api-1")).toEqual([]);
  });

  it("preserves newer request permission when a late rejected create records an older hold", () => {
    const newer = recordTelegramConsentRetry(dataDir, {
      ...delivery(),
      requestId: "challenge-b",
    });
    const older = recordTelegramConsentRetry(dataDir, {
      ...delivery(),
      kind: "create",
      allocationAttemptId: "old-allocation",
      serverRetryAt: Date.now() + 120_000,
    });
    expect(readTelegramConsentRetries(dataDir, "api-1")).toEqual([newer, older]);
    vi.setSystemTime(Date.now() + 120_000);
    expect(consumeTelegramConsentRetry(dataDir, older)).toBe(true);
    expect(readTelegramConsentRetries(dataDir, "api-1")).toEqual([newer]);
  });

  it("prunes stale history while retaining current permission, deadlines and exact unresolved evidence", () => {
    const template = recordTelegramConsentRetry(dataDir, delivery());
    writeFileSync(
      path(),
      JSON.stringify({
        schema: 1,
        entries: Array.from({ length: 100 }, (_, index) => ({
          ...template,
          id: `old-${index}`,
          requestId: `old-${index}`,
          retryAt: Date.now() - 1,
        })),
      }),
    );
    const current = recordTelegramConsentRetry(dataDir, { ...delivery(), retryAt: Date.now() - 1 });
    const oldCredential = recordTelegramConsentRetry(dataDir, {
      ...delivery(),
      route: { ...route, credentialHash: "b".repeat(64) },
      retryAt: Date.now() - 1,
    });
    const createHold = recordTelegramConsentRetry(dataDir, {
      ...delivery(),
      requestId: "old-create",
      kind: "create",
      allocationAttemptId: "rejected",
      serverRetryAt: Date.now() + 120_000,
    });
    const deliveryHold = recordTelegramConsentRetry(dataDir, {
      ...delivery(),
      requestId: "old-delivery",
    });
    const unresolved = recordTelegramConsentRetry(dataDir, {
      ...delivery(),
      requestId: "old-unresolved",
      kind: "create",
      allocationAttemptId: "unresolved",
      retryAt: Date.now() - 1,
    });
    const journal = {
      sessionId: "api-1",
      attemptId: "unresolved",
      route,
      phase: "creating" as const,
    };
    pruneTelegramConsentRetries(dataDir, "api-1", "challenge-a", journal);
    expect(readTelegramConsentRetries(dataDir, "api-1")).toEqual([
      current,
      oldCredential,
      createHold,
      deliveryHold,
      unresolved,
    ]);
    vi.setSystemTime(Date.now() + 120_000);
    pruneTelegramConsentRetries(dataDir, "api-1", "challenge-a", { ...journal, phase: "unknown" });
    expect(readTelegramConsentRetries(dataDir, "api-1")).toEqual([
      current,
      oldCredential,
      unresolved,
    ]);
    pruneTelegramConsentRetries(dataDir, "api-1", undefined, null);
    expect(readTelegramConsentRetries(dataDir, "api-1")).toEqual([]);
  });

  it("never lets late old rejection recording prune newer current permission", () => {
    const newer = recordTelegramConsentRetry(dataDir, {
      ...delivery(),
      requestId: "new-current",
      retryAt: Date.now() - 1,
    });
    pruneTelegramConsentRetries(dataDir, "api-1", "new-current", null);
    const late = recordTelegramConsentRetry(dataDir, delivery());
    pruneTelegramConsentRetries(dataDir, "api-1", "new-current", null);
    expect(readTelegramConsentRetries(dataDir, "api-1")).toEqual([newer, late]);
    vi.setSystemTime(Date.now() + 120_000);
    pruneTelegramConsentRetries(dataDir, "api-1", "new-current", null);
    expect(readTelegramConsentRetries(dataDir, "api-1")).toEqual([newer]);
  });

  it.each(["attempt", "route"] as const)(
    "does not retain stale evidence for a different journal %s",
    (change) => {
      recordTelegramConsentRetry(dataDir, {
        ...delivery(),
        kind: "create",
        allocationAttemptId: "old-attempt",
        retryAt: Date.now() - 1,
      });
      pruneTelegramConsentRetries(dataDir, "api-1", "new-current", {
        sessionId: "api-1",
        attemptId: change === "attempt" ? "other-attempt" : "old-attempt",
        route: change === "route" ? { ...route, chatId: -2002 } : route,
        phase: "creating",
      });
      expect(readTelegramConsentRetries(dataDir, "api-1")).toEqual([]);
    },
  );

  it("keeps storage untouched on failed pruning and avoids no-op writes", () => {
    const current = recordTelegramConsentRetry(dataDir, { ...delivery(), retryAt: Date.now() - 1 });
    const before = readFileSync(path(), "utf8");
    const write = vi.spyOn(persistence, "writePersistedEntries").mockImplementation(() => {
      throw new Error("prune unavailable");
    });
    pruneTelegramConsentRetries(dataDir, "api-1", current.requestId, null);
    expect(write).not.toHaveBeenCalled();
    expect(() => pruneTelegramConsentRetries(dataDir, "api-1", "new-current", null)).toThrow(
      "prune unavailable",
    );
    expect(readFileSync(path(), "utf8")).toBe(before);
  });

  it("retains route and credential deadlines without shortening an existing hold", () => {
    recordTelegramConsentRetry(dataDir, delivery());
    recordTelegramConsentRetry(dataDir, { ...delivery(), retryAt: Date.now() + 60_000 });
    recordTelegramConsentRetry(dataDir, {
      ...delivery(),
      route: { ...route, credentialHash: "b".repeat(64) },
    });
    recordTelegramConsentRetry(dataDir, { ...delivery(), route: { ...route, chatId: -2002 } });
    expect(readTelegramConsentRetries(dataDir, "api-1")).toHaveLength(3);
    expect(readTelegramConsentRetries(dataDir, "api-1").map((entry) => entry.retryAt)).toEqual([
      Date.now() + 120_000,
      Date.now() + 120_000,
      Date.now() + 120_000,
    ]);
  });

  it.each([
    "malformed JSON",
    "foreign session",
    "duplicate id",
    "duplicate authority",
    "duplicate create authority",
    "invalid deadline",
    "invalid placeholder",
  ] as const)("fails closed for %s instead of treating damaged proof as absent", (kind) => {
    const proof = recordTelegramConsentRetry(dataDir, delivery());
    const other = { ...proof, id: "other-proof" };
    const entries =
      kind === "duplicate create authority"
        ? [
            { ...proof, kind: "create", allocationAttemptId: "allocation-a" },
            { ...other, kind: "create", allocationAttemptId: "allocation-b" },
          ]
        : kind === "foreign session"
          ? [{ ...proof, sessionId: "foreign" }]
          : kind === "invalid placeholder"
            ? [{ ...proof, placeholder: { messageId: 0, messageThreadId: 7 } }]
            : kind === "invalid deadline"
              ? [{ ...proof, serverRetryAt: proof.retryAt + 1 }]
              : [
                  proof,
                  kind === "duplicate id"
                    ? proof
                    : {
                        ...other,
                        route: { ...route, provenance: "default" },
                        retryAt: proof.retryAt + 1,
                      },
                ];
    writeFileSync(path(), kind === "malformed JSON" ? "{" : JSON.stringify({ schema: 1, entries }));
    expect(() => readTelegramConsentRetries(dataDir, "api-1")).toThrow(/consent retry proof/);
    expect(() => consumeTelegramConsentRetry(dataDir, proof)).toThrow(/consent retry proof/);
    expect(() => pruneTelegramConsentRetries(dataDir, "api-1", undefined, null)).toThrow(
      /consent retry proof/,
    );
  });

  it("fails closed when the canonical proof cannot be read", () => {
    mkdirSync(path(), { recursive: true });
    expect(() => readTelegramConsentRetries(dataDir, "api-1")).toThrow();
  });

  it("retains the original authority when a proof update or consumption cannot be written", () => {
    const proof = recordTelegramConsentRetry(dataDir, delivery());
    const original = readFileSync(path(), "utf8");
    vi.spyOn(persistence, "writePersistedEntries").mockImplementation(() => {
      throw new Error("proof write unavailable");
    });
    vi.setSystemTime(Date.now() + 120_000);
    expect(() => consumeTelegramConsentRetry(dataDir, proof)).toThrow("proof write unavailable");
    expect(() => recordTelegramConsentRetry(dataDir, delivery())).toThrow(
      "proof write unavailable",
    );
    expect(readFileSync(path(), "utf8")).toBe(original);
  });
});
