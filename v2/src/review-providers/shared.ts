import { parseSessionPrBinding } from "../session-pr.js";
import type { ReviewCheck, ReviewDecision, ReviewRequestSummary, ReviewSignal } from "../types.js";

const FAILING_CI_STATES = new Set([
  "FAILURE",
  "TIMED_OUT",
  "CANCELLED",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
  "STALE",
  "FAILED",
  "CANCELED",
  "SKIPPED",
]);

/**
 * Canonical PR identity `host/owner/repo#number`, lowercased. The owner/repo comes from the URL
 * path when it parses as a PR URL (suffixes like `/files` or `#frag` ignored), else from `repo`;
 * host is empty when no URL is known.
 */
export function reviewPrIdentity(pr: {
  prUrl?: string | undefined;
  repo?: string | undefined;
  prNumber: number;
}): string {
  const binding = pr.prUrl === undefined ? null : parseSessionPrBinding(pr.prUrl);
  const host = binding && pr.prUrl !== undefined ? new URL(pr.prUrl).hostname : "";
  return `${host}/${binding?.repo ?? pr.repo ?? ""}#${pr.prNumber}`.toLowerCase();
}

export function shortText(value: string, limit = 140): string {
  const clean = value.replace(/\s+/g, " ").trim();
  if (clean.length <= limit) return clean;
  return `${clean.slice(0, limit - 1).trimEnd()}…`;
}

export function normalizeReviewDecision(value: string | null | undefined): ReviewDecision {
  const normalized = (value ?? "").trim().toUpperCase();
  if (normalized === "APPROVED") return "approved";
  if (normalized === "CHANGES_REQUESTED") return "changes_requested";
  if (normalized === "REVIEW_REQUIRED") return "pending";
  return "none";
}

export function normalizeReviewState(value: string | null | undefined): string {
  return (value ?? "").trim().toUpperCase();
}

export function summarizeFailingCi(checks: ReviewCheck[]): string | null {
  const failing = checks.filter((check) => FAILING_CI_STATES.has(check.state.toUpperCase()));
  return failing.length > 0
    ? `CI is failing: ${failing.map((check) => check.name).join(", ")}.`
    : null;
}

// A signal is new when it was absent, its text moved, or its occurrence
// revision moved. A comment whose prior and next both carry a revision compares
// on the revision alone: its text holds the review comment's line, which moves
// with every push. A prior without a revision (legacy snapshot) with the same
// text is unchanged: the next snapshot adopts the revision without an emit. In a
// resolved thread the root never fires and a reply fires only when absent.
export function reviewSignalChanged(prior: ReviewSignal | undefined, next: ReviewSignal): boolean {
  if (next.resolvedThread === "root") return false;
  if (!prior) return true;
  if (next.resolvedThread === "reply") return false;
  if (next.kind === "comment" && prior.revision !== undefined && next.revision !== undefined) {
    return prior.revision !== next.revision;
  }
  if (prior.text !== next.text) return true;
  return prior.revision !== undefined && prior.revision !== next.revision;
}

export function hasMergeConflict(review: ReviewRequestSummary): boolean {
  return (
    normalizeReviewState(review.mergeable) === "CONFLICTING" ||
    normalizeReviewState(review.mergeStateStatus) === "DIRTY" ||
    normalizeReviewState(review.mergeStateStatus) === "CANNOT_BE_MERGED"
  );
}
