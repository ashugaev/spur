import { availableParallelism, loadavg } from "node:os";
import { isPageProjectId } from "./pages.js";
import {
  AUTOMATIC_REMINDER_MAX_ATTEMPTS,
  type RuntimeRecoveryRecord,
  type SessionRecord,
} from "./types.js";

export const RUNTIME_RECOVERY_WINDOW_MS = 6 * 60 * 60_000;
export const RUNTIME_RECOVERY_BACKOFF_BASE_MS = 60_000;
export const RUNTIME_RECOVERY_MAX_IN_FLIGHT = 2;
export const RUNTIME_RECOVERY_MAX_PER_HOUR = 10;
export const RUNTIME_RECOVERY_MAX_LOAD_PER_CPU = 4;
export const RUNTIME_RECOVERY_TICK_MS = 30_000;
export const RUNTIME_RECOVERY_SURVIVAL_MS = 30 * 60_000;

export type RuntimeRecoveryVerdict =
  | "ineligible"
  | "backoff"
  | "eligible"
  | "exhausted"
  | "exhausted_reported";

export function runtimeRecoveryVerdict(
  record: SessionRecord,
  context: {
    nowMs: number;
    daemonStartedAtMs: number;
    workspacePresent: boolean;
    blockingError: boolean;
  },
): RuntimeRecoveryVerdict {
  const recovery = record.runtimeRecovery;
  if (
    !recovery ||
    !recovery.lostLaunchId?.trim() ||
    record.agentLaunchId !== recovery.lostLaunchId ||
    record.status !== "stopped" ||
    record.stopReason !== "runtime_lost" ||
    isPageProjectId(record.project) ||
    !context.workspacePresent ||
    context.blockingError ||
    record.serverErrorAt
  ) {
    return "ineligible";
  }
  const lostAtMs = Date.parse(recovery.lostAt);
  if (
    !(lostAtMs >= context.daemonStartedAtMs) ||
    lostAtMs > context.nowMs ||
    context.nowMs - lostAtMs >= RUNTIME_RECOVERY_WINDOW_MS
  ) {
    return "ineligible";
  }
  if (recovery.attempts >= AUTOMATIC_REMINDER_MAX_ATTEMPTS) {
    return recovery.exhaustedAt ? "exhausted_reported" : "exhausted";
  }
  // A refunded attempt keeps lastAttemptAt with attempts 0: base backoff.
  if (recovery.lastAttemptAt) {
    const dueAtMs =
      Date.parse(recovery.lastAttemptAt) +
      RUNTIME_RECOVERY_BACKOFF_BASE_MS * 2 ** Math.max(recovery.attempts - 1, 0);
    if (context.nowMs < dueAtMs) return "backoff";
  }
  return "eligible";
}

/** Start of the current recovery episode window: the last attempt, else the loss. */
export function runtimeRecoveryAnchorMs(recovery: RuntimeRecoveryRecord): number {
  return Date.parse(recovery.lastAttemptAt ?? recovery.lostAt);
}

export function runtimeRecoveryResetDue(recovery: RuntimeRecoveryRecord, nowMs: number): boolean {
  return nowMs - runtimeRecoveryAnchorMs(recovery) >= RUNTIME_RECOVERY_SURVIVAL_MS;
}

export function hostLoadPerCpu(): number {
  return (loadavg()[0] ?? 0) / availableParallelism();
}
