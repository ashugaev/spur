import { useQuery } from "@tanstack/react-query";
import type { QuotaErrorKind, UsageReport } from "@/lib/types";

export type MeterTone = "normal" | "attention" | "error";
export type QuotaSummary =
  | { kind: "none" }
  | { kind: "fail" }
  | { kind: "value"; percent: number; tone: MeterTone };

const ATTENTION_PERCENT = 75;
const ERROR_PERCENT = 90;
const USAGE_POLL_MS = 60_000;
export const USAGE_QUERY_KEY = ["usage"] as const;

export async function fetchUsage(signal: AbortSignal): Promise<UsageReport> {
  const response = await fetch("/api/usage", { cache: "no-store", signal });
  if (!response.ok) throw new Error(`Usage request failed: ${response.status}`);
  const payload: unknown = await response.json();
  if (!isUsageReport(payload)) throw new Error("Unexpected usage report shape");
  return payload;
}

function isUsageReport(value: unknown): value is UsageReport {
  if (typeof value !== "object" || value === null) return false;
  const report = value as { quotas?: unknown; tokens?: unknown };
  return Array.isArray(report.quotas) && Array.isArray(report.tokens);
}

/** One usage cache from page load, refetched every 60s while the tab is visible. */
export function useUsageReport() {
  return useQuery<UsageReport>({
    queryKey: USAGE_QUERY_KEY,
    queryFn: ({ signal }) => fetchUsage(signal),
    refetchInterval: USAGE_POLL_MS,
    staleTime: USAGE_POLL_MS,
  });
}

/**
 * Footer quota: mean over ok sources of each source's highest window, rounded.
 * Ok sources without windows are skipped. A failed request with no cached
 * report, or errors with no ok source, is "fail" unless every error is pending,
 * which reads as "none". A failed background poll keeps the cached report.
 */
export function quotaSummary(report: UsageReport | undefined, failed: boolean): QuotaSummary {
  if (!report) return failed ? { kind: "fail" } : { kind: "none" };
  if (report.quotas.length === 0) return { kind: "none" };
  const peaks = report.quotas.flatMap((quota) =>
    quota.status === "ok" && quota.windows.length > 0
      ? [Math.max(...quota.windows.map((window) => window.usedPercent))]
      : [],
  );
  if (peaks.length > 0) {
    const percent = Math.round(peaks.reduce((sum, peak) => sum + peak, 0) / peaks.length);
    return { kind: "value", percent, tone: meterTone(percent) };
  }
  // PENDING P12: zero-window ok sources and all-pending errors read as "none".
  const okSource = report.quotas.some((quota) => quota.status === "ok");
  const allPending = report.quotas.every(
    (quota) => quota.status === "error" && quota.error === "pending",
  );
  return okSource || allPending ? { kind: "none" } : { kind: "fail" };
}

export function meterTone(usedPercent: number): MeterTone {
  if (usedPercent >= ERROR_PERCENT) return "error";
  if (usedPercent >= ATTENTION_PERCENT) return "attention";
  return "normal";
}

export function formatResetIn(resetsAt: string | null, nowMs: number): string {
  if (resetsAt === null) return "no reset time";
  const target = Date.parse(resetsAt);
  if (Number.isNaN(target)) return "no reset time";
  const totalMinutes = Math.floor(Math.max(0, target - nowMs) / 60_000);
  if (totalMinutes < 1) return "<1m";
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

export function errorKindLabel(kind: QuotaErrorKind): string {
  return kind.replaceAll("_", " ");
}

export function errorKindTone(kind: QuotaErrorKind): "warn" | "error" {
  return kind === "rate_limited" || kind === "network_error" || kind === "pending"
    ? "warn"
    : "error";
}
