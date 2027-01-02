import type { GitHubCiReady } from "./metadata.js";
import { reviewPrIdentity } from "./review-providers/shared.js";
import type { PersistedSendBatch, ReviewEventData, ReviewSignal } from "./types.js";

export const GITHUB_CI_PASSED_EVENT = "github:ci_passed";

export function githubCiHeadKey(
  pr: Pick<ReviewEventData, "prUrl" | "prNumber" | "repo">,
  head: string,
): string {
  return JSON.stringify([reviewPrIdentity(pr), head]);
}

export function githubCiPassedSignal(wake: GitHubCiReady): ReviewSignal {
  return {
    kind: "ci_passed",
    key: "ci_passed",
    text: "Required CI checks passed.",
    changeKey: wake.head,
    revision: wake.revision,
  };
}

export function githubCiWakeFromBatch(batch: PersistedSendBatch) {
  if (batch.kind !== "review" || batch.providerId !== "github" || !batch.prUrl || !batch.repo)
    return null;
  const signal = batch.signals.find((item) => item.kind === "ci_passed");
  if (!signal?.changeKey || !signal.revision) return null;
  return {
    key: githubCiHeadKey(batch, signal.changeKey),
    head: signal.changeKey,
    revision: signal.revision,
    pr: { prUrl: batch.prUrl, prNumber: batch.prNumber, repo: batch.repo },
  };
}

export function githubCiQueueKey(
  projectId: string,
  sourceId: string,
  triggerId: string,
  key: string,
): string {
  return JSON.stringify([GITHUB_CI_PASSED_EVENT, projectId, sourceId, triggerId, key]);
}
