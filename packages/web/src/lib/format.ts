import type { DashboardSession } from "./types";
import { getDisplayTaskLine } from "./session-prompt";

export function humanizeBranch(branch: string): string {
  const withoutPrefix = branch.replace(
    /^(?:feat|fix|chore|refactor|docs|test|ci|session|release|hotfix|feature|bugfix|build|wip|improvement)\//,
    "",
  );

  return withoutPrefix
    .replace(/[-_]/g, " ")
    .replace(/\b\w/g, (character) => character.toUpperCase())
    .trim();
}

export function getSessionTitle(session: DashboardSession): string {
  if (session.title) return session.title;

  const taskLine = getDisplayTaskLine(session);
  if (taskLine && taskLine !== session.id) {
    return taskLine;
  }

  if (session.branch) return humanizeBranch(session.branch);
  return session.id;
}

export function getSessionSubtitle(_session: DashboardSession): string | null {
  return null;
}

/** `seconds`: under a minute reads "12s ago" in place of "just now". */
export function formatRelativeTime(iso: string, options: { seconds?: boolean } = {}): string {
  const timestamp = Date.parse(iso);
  if (Number.isNaN(timestamp)) return "unknown";

  const diffMs = Date.now() - timestamp;
  const diffMinutes = Math.floor(diffMs / 60_000);
  if (diffMinutes < 1) {
    return options.seconds ? `${Math.max(0, Math.floor(diffMs / 1000))}s ago` : "just now";
  }
  if (diffMinutes < 60) return `${diffMinutes}m ago`;

  const diffHours = Math.floor(diffMinutes / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  return `${Math.floor(diffHours / 24)}d ago`;
}

export function formatAbsoluteTime(iso: string): string {
  const timestamp = Date.parse(iso);
  if (Number.isNaN(timestamp)) return "unknown";
  return new Date(timestamp).toLocaleString();
}

const SHORT_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

// Locale-independent "Oct 27 03:00:02" in host-local time.
export function formatShortTimestamp(iso: string): string {
  const timestamp = Date.parse(iso);
  if (Number.isNaN(timestamp)) return "unknown";
  const date = new Date(timestamp);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${SHORT_MONTHS[date.getMonth()]} ${date.getDate()} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

// Locale-independent "03:00" in host-local time.
export function formatClockTime(iso: string): string {
  const timestamp = Date.parse(iso);
  if (Number.isNaN(timestamp)) return "unknown";
  const date = new Date(timestamp);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function truncateMiddle(value: string, maxLength = 64): string {
  if (value.length <= maxLength) return value;
  const keep = Math.max(8, Math.floor((maxLength - 1) / 2));
  return `${value.slice(0, keep)}…${value.slice(-keep)}`;
}

// Single largest unit, no rounding-up — matches the sidecar row's other
// tokens (name, port) in being a terse glance value, not a precise duration.
// Shared by SessionDetail's sidecar row and the dashboard's sidecar
// indicator so both surfaces render the same value the same way.
export function formatSidecarAge(ageSeconds: number): string {
  if (ageSeconds < 60) return `${ageSeconds}s`;
  const minutes = Math.floor(ageSeconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  return `${days}d`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const compactTokenFormat = new Intl.NumberFormat("en-US", { notation: "compact" });
const detailedTokenFormat = new Intl.NumberFormat("en-US", {
  notation: "compact",
  maximumFractionDigits: 1,
});

// Compact token counts shared by TokenCount's badge (default) and its card
// / footer (detail): 980, 4.1K, 184K, 1.2M default; 22.4K, 184.2K, 500K detail.
export function formatTokenCount(tokens: number, detail = false): string {
  return (detail ? detailedTokenFormat : compactTokenFormat).format(tokens);
}
