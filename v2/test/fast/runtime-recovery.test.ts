import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof os>();
  return {
    ...actual,
    loadavg: vi.fn(actual.loadavg),
    availableParallelism: vi.fn(actual.availableParallelism),
  };
});

import * as os from "node:os";
import {
  hostLoadPerCpu,
  RUNTIME_RECOVERY_SURVIVAL_MS,
  RUNTIME_RECOVERY_WINDOW_MS,
  runtimeRecoveryResetDue,
  runtimeRecoveryVerdict,
} from "../../src/runtime-recovery.js";
import type { SessionRecord } from "../../src/types.js";

const DAEMON_START = Date.parse("2026-12-09T10:00:00.000Z");
const LOST_AT = "2026-12-09T11:00:00.000Z";
const LOST_MS = Date.parse(LOST_AT);

function lostRecord(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: "api-1",
    project: "api",
    agentLaunchId: "launch-1",
    status: "stopped",
    stopReason: "runtime_lost",
    ...overrides,
    runtimeRecovery: {
      lostAt: LOST_AT,
      lostLaunchId: "launch-1",
      attempts: 0,
      ...overrides.runtimeRecovery,
    },
  } as SessionRecord;
}

function withoutRecovery(): SessionRecord {
  const { runtimeRecovery: _runtimeRecovery, ...record } = lostRecord();
  return record;
}

function withoutLaunch(): SessionRecord {
  const { agentLaunchId: _agentLaunchId, ...record } = lostRecord();
  return record;
}

const context = (
  nowMs: number,
  overrides: Partial<{ workspacePresent: boolean; blockingError: boolean }> = {},
) => ({
  nowMs,
  daemonStartedAtMs: DAEMON_START,
  workspacePresent: true,
  blockingError: false,
  ...overrides,
});

afterEach(() => {
  vi.mocked(os.loadavg).mockReset();
  vi.mocked(os.availableParallelism).mockReset();
});

describe("runtimeRecoveryVerdict", () => {
  it("is eligible for a fresh in-process loss", () => {
    expect(runtimeRecoveryVerdict(lostRecord(), context(LOST_MS + 1))).toBe("eligible");
  });

  it.each<[string, SessionRecord, ReturnType<typeof context>]>([
    [
      "lost before daemon start",
      lostRecord({
        runtimeRecovery: { lostAt: new Date(DAEMON_START - 1).toISOString(), attempts: 0 },
      }),
      context(LOST_MS),
    ],
    ["lost 6h ago", lostRecord(), context(LOST_MS + RUNTIME_RECOVERY_WINDOW_MS)],
    ["no runtimeRecovery", withoutRecovery(), context(LOST_MS + 1)],
    ["manual_pause", lostRecord({ stopReason: "manual_pause" }), context(LOST_MS + 1)],
    ["missing launch", withoutLaunch(), context(LOST_MS + 1)],
    ["empty launch", lostRecord({ agentLaunchId: "" }), context(LOST_MS + 1)],
    ["different launch", lostRecord({ agentLaunchId: "launch-2" }), context(LOST_MS + 1)],
    ["future loss", lostRecord(), context(LOST_MS - 1)],
    ["stale_timeout", lostRecord({ stopReason: "stale_timeout" }), context(LOST_MS + 1)],
    ["memory_shed", lostRecord({ stopReason: "memory_shed" }), context(LOST_MS + 1)],
    ["token_budget", lostRecord({ stopReason: "token_budget" }), context(LOST_MS + 1)],
    ["status errored", lostRecord({ status: "errored" }), context(LOST_MS + 1)],
    ["status paused", lostRecord({ status: "paused" }), context(LOST_MS + 1)],
    ["workspace absent", lostRecord(), context(LOST_MS + 1, { workspacePresent: false })],
    ["blocking error", lostRecord(), context(LOST_MS + 1, { blockingError: true })],
    ["server error", lostRecord({ serverErrorAt: LOST_AT }), context(LOST_MS + 1)],
    ["page project", lostRecord({ project: "spur-page-notes" }), context(LOST_MS + 1)],
  ])("is ineligible: %s", (_label, record, ctx) => {
    expect(runtimeRecoveryVerdict(record, ctx)).toBe("ineligible");
  });

  it("is eligible 1ms inside the 6h window", () => {
    expect(
      runtimeRecoveryVerdict(lostRecord(), context(LOST_MS + RUNTIME_RECOVERY_WINDOW_MS - 1)),
    ).toBe("eligible");
  });

  it("backs off 60s after attempt 1 and 120s after attempt 2", () => {
    const lastAttemptMs = LOST_MS + 1_000;
    const lastAttemptAt = new Date(lastAttemptMs).toISOString();
    const one = lostRecord({ runtimeRecovery: { lostAt: LOST_AT, attempts: 1, lastAttemptAt } });
    expect(runtimeRecoveryVerdict(one, context(lastAttemptMs + 59_999))).toBe("backoff");
    expect(runtimeRecoveryVerdict(one, context(lastAttemptMs + 60_000))).toBe("eligible");
    const refunded = lostRecord({
      runtimeRecovery: { lostAt: LOST_AT, attempts: 0, lastAttemptAt },
    });
    expect(runtimeRecoveryVerdict(refunded, context(lastAttemptMs + 59_999))).toBe("backoff");
    expect(runtimeRecoveryVerdict(refunded, context(lastAttemptMs + 60_000))).toBe("eligible");
    const two = lostRecord({ runtimeRecovery: { lostAt: LOST_AT, attempts: 2, lastAttemptAt } });
    expect(runtimeRecoveryVerdict(two, context(lastAttemptMs + 119_999))).toBe("backoff");
    expect(runtimeRecoveryVerdict(two, context(lastAttemptMs + 120_000))).toBe("eligible");
  });

  it("is exhausted at 3 attempts and exhausted_reported once exhaustedAt is set", () => {
    const lastAttemptAt = LOST_AT;
    const three = lostRecord({ runtimeRecovery: { lostAt: LOST_AT, attempts: 3, lastAttemptAt } });
    expect(runtimeRecoveryVerdict(three, context(LOST_MS + 1))).toBe("exhausted");
    const reported = lostRecord({
      runtimeRecovery: { lostAt: LOST_AT, attempts: 3, lastAttemptAt, exhaustedAt: LOST_AT },
    });
    expect(runtimeRecoveryVerdict(reported, context(LOST_MS + 1))).toBe("exhausted_reported");
  });
});

describe("runtimeRecoveryResetDue", () => {
  it("is due 30 min after the last attempt, else after the loss", () => {
    const lastAttemptAt = new Date(LOST_MS + 5_000).toISOString();
    const attempted = { lostAt: LOST_AT, attempts: 1, lastAttemptAt };
    expect(
      runtimeRecoveryResetDue(attempted, LOST_MS + 5_000 + RUNTIME_RECOVERY_SURVIVAL_MS - 1),
    ).toBe(false);
    expect(runtimeRecoveryResetDue(attempted, LOST_MS + 5_000 + RUNTIME_RECOVERY_SURVIVAL_MS)).toBe(
      true,
    );
    const unattempted = { lostAt: LOST_AT, attempts: 0 };
    expect(runtimeRecoveryResetDue(unattempted, LOST_MS + RUNTIME_RECOVERY_SURVIVAL_MS)).toBe(true);
  });
});

describe("hostLoadPerCpu", () => {
  it("divides the 1 minute load average by available parallelism", () => {
    vi.mocked(os.loadavg).mockReturnValue([10, 1, 1]);
    vi.mocked(os.availableParallelism).mockReturnValue(4);
    expect(hostLoadPerCpu()).toBe(2.5);
  });
});
