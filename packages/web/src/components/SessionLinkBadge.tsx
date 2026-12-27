"use client";

import { type CSSProperties, useState } from "react";
import {
  checkCardRows,
  type PrCardId,
  PrHoverCardTrigger,
  reviewerCardRows,
} from "@/components/PrHoverCard";
import {
  CiStatusDot,
  extractLinkId,
  GithubIcon,
  GitlabIcon,
  isReviewLinkLabel,
  isTrackerLinkLabel,
  JiraIcon,
  MergeConflictBadge,
  type PrInfo,
  prStateColor,
  reviewProviderFromUrl,
  ReviewCommentsBadge,
  ReviewDecisionDot,
  ReviewersBadge,
  reviewersBadgeVisible,
  reviewersSummary,
  usePrInfo,
} from "@/lib/link-icons";
import type { SpurSessionLink } from "@/lib/types";
import { isCiFailingWhileRunning, prStatusIndicator } from "@/lib/pr-status-shape";
import { FOCUS_RING_CLASS } from "@/design/classes";
import styles from "./SessionHeader.module.css";

interface SessionLinkBadgeProps {
  link: SpurSessionLink;
  prInfo?: PrInfo;
  /** Render only the status inside an existing button. */
  displayOnly?: boolean;
  phone?: boolean;
}

function hoverClassForLink(link: SpurSessionLink): string {
  if (isTrackerLinkLabel(link.label)) {
    return "hover:text-[var(--color-status-attention)]";
  }
  return "hover:text-[var(--color-text-primary)]";
}

// Merge conflict has its own titled badge. `includeCi` is false when a check
// card already lists the checks, leaving the review facts for a native title.
function statusTitle(
  info: PrInfo,
  github: boolean,
  ciRunning: boolean,
  includeCi = true,
): string | undefined {
  const facts: string[] = [];
  if (includeCi && info.ciStatus === "success") facts.push("CI passing");
  if (includeCi && ciRunning) facts.push("CI failing, checks still running");
  else if (includeCi && info.ciStatus === "failure") facts.push("CI failing");
  else if (includeCi && info.ciStatus === "pending") facts.push("CI pending");
  if (info.reviewDecision === "approved") facts.push("Review approved");
  if (info.reviewDecision === "changes_requested") facts.push("Changes requested");
  if (info.reviewDecision === "review_required") {
    facts.push(github ? "GitHub requires review" : "Review required");
  }
  if (github && (info.reviewRequirement ?? "unavailable") === "unavailable")
    facts.push("Native review policy unavailable");
  return facts.length > 0 ? facts.join("\n") : undefined;
}

export function useSessionLinkPrInfo(link: SpurSessionLink | undefined) {
  return usePrInfo(link && isReviewLinkLabel(link.label) ? link.url : undefined);
}

export function SessionLinkBadge({
  link,
  prInfo: providedPrInfo,
  displayOnly,
  phone,
}: SessionLinkBadgeProps) {
  const Badge = displayOnly ? "span" : "a";
  const isPr = isReviewLinkLabel(link.label);
  const reviewProvider = isPr ? reviewProviderFromUrl(link.url) : null;
  const fetchedPrInfo = useSessionLinkPrInfo(providedPrInfo ? undefined : link);
  const prInfo = providedPrInfo ?? fetchedPrInfo;
  const [slot, setSlot] = useState<HTMLSpanElement | null>(null);
  const [activeCard, setActiveCard] = useState<PrCardId | null>(null);
  const indicator = prStatusIndicator(prInfo);
  const hasStatus = indicator.kind === "review" || indicator.status !== null;
  const github = reviewProvider === "github";
  const checkRows = checkCardRows(prInfo.checks);
  const ciRunning = isCiFailingWhileRunning(prInfo);
  const labelStyle: CSSProperties | undefined = isPr
    ? (() => {
        const color = prStateColor(prInfo.state);
        return color ? { color } : undefined;
      })()
    : undefined;
  const classes = [
    "inline-flex items-center gap-1 border border-[var(--color-border-default)] px-2 py-0.5 text-[var(--color-text-secondary)] hover:no-underline",
    hoverClassForLink(link),
    phone ? `${styles.phoneBadge} ${FOCUS_RING_CLASS}` : "",
  ].join(" ");

  return (
    <span className="relative inline-flex">
      <Badge
        className={classes}
        {...(displayOnly ? {} : { href: link.url, rel: "noreferrer", target: "_blank" })}
      >
        {isPr ? (
          reviewProvider === "gitlab" ? (
            <GitlabIcon />
          ) : (
            <GithubIcon />
          )
        ) : isTrackerLinkLabel(link.label) ? (
          <JiraIcon />
        ) : null}
        <span
          className="text-label"
          style={labelStyle}
          title={
            isPr && checkRows.length > 0 ? statusTitle(prInfo, github, ciRunning, false) : undefined
          }
        >
          {extractLinkId(link)}
        </span>
        {isPr ? (
          <>
            {hasStatus ? (
              <PrHoverCardTrigger
                cardId="ci"
                activeCard={activeCard}
                onActiveCardChange={setActiveCard}
                slot={slot}
                rows={displayOnly ? [] : checkRows}
                fallbackTitle={statusTitle(prInfo, github, ciRunning)}
              >
                {indicator.kind === "review" ? (
                  <ReviewDecisionDot decision={indicator.decision} showTitle={false} />
                ) : (
                  <CiStatusDot status={indicator.status} running={ciRunning} />
                )}
              </PrHoverCardTrigger>
            ) : null}
            {prInfo.mergeConflict ? (
              <span className="inline-flex" title="Merge conflict">
                <MergeConflictBadge />
              </span>
            ) : null}
            {github && reviewersBadgeVisible(prInfo) ? (
              <PrHoverCardTrigger
                cardId="reviewers"
                activeCard={activeCard}
                onActiveCardChange={setActiveCard}
                slot={slot}
                rows={displayOnly ? [] : reviewerCardRows(prInfo.reviewers)}
                fallbackTitle={reviewersSummary(prInfo)}
              >
                <ReviewersBadge info={prInfo} />
              </PrHoverCardTrigger>
            ) : null}
            <ReviewCommentsBadge
              total={prInfo.totalThreads}
              unresolved={prInfo.unresolvedThreads}
            />
          </>
        ) : null}
      </Badge>
      <span ref={setSlot} />
    </span>
  );
}
