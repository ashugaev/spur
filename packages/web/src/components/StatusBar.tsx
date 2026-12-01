"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { skipToken, useQuery } from "@tanstack/react-query";
import { useAnchoredMenu } from "@/hooks/useAnchoredMenu";
import { PHONE_QUERY, useMediaQuery } from "@/hooks/useMediaQuery";
import { cn } from "@/lib/cn";
import {
  ActivityIcon,
  GithubIcon,
  GitlabIcon,
  isReviewLinkLabel,
  reviewProviderFromUrl,
} from "@/lib/link-icons";
import { formatAbsoluteTime } from "@/lib/format";
import { FooterPopoverCloseSignal, useFooterPopover } from "@/lib/footer-popover";
import { AuthAccountsMenu } from "@/components/AuthAccountsMenu";
import { ThemeToggle } from "@/components/ThemeToggle";
import { VersionMenu, VersionWarningGlyph, useRuntimeVersionState } from "@/components/VersionMenu";
import type { GitHubStatusResponse } from "@/lib/github-status";
import type { GitLabStatusResponse } from "@/lib/gitlab-status";
import type { PlatformStatusResponse } from "@/lib/platform-status";
import type { ResourceSnapshot } from "@/lib/resource-monitoring";
import type { SpurSessionsResponse } from "@/lib/types";

const RESOURCE_POLL_MS = 15_000;
const CPU_RAM_ATTENTION_THRESHOLD = 85;
const DISK_ERROR_THRESHOLD = 85;
const PLATFORM_STATUS_POLL_MS = 120_000;
// Footer right padding below sm; the strip layer repeats it so the strip's
// right edge meets the footer's inset edge.
const FOOTER_PHONE_INSET_RIGHT_CLASS =
  "pr-[max(0.5rem,calc(var(--safe-right)_+_2px),var(--safe-bottom))]";
const FOOTER_ICON_BUTTON_CLASS =
  "-m-1.5 flex items-center gap-1.5 p-1.5 text-[var(--color-text-secondary)] outline-none transition-colors hover:text-[var(--color-text-primary)] focus-visible:text-[var(--color-text-primary)]";

type HealthLevel = "ready" | "attention" | "error" | "unknown";
type PlatformKind = "github" | "gitlab";

function usePlatformStatus<TStatus extends PlatformStatusResponse>(
  path: string,
  unavailableMessage: string,
) {
  const { data } = useQuery<TStatus>({
    queryKey: ["platform-status", path],
    queryFn: async ({ signal }) => {
      const response = await fetch(path, { signal });
      if (!response.ok) {
        return {
          ok: false,
          error: `${unavailableMessage} (${response.status})`,
          requestedAt: null,
          configured: true,
        } as TStatus;
      }
      return (await response.json()) as TStatus;
    },
    refetchInterval: PLATFORM_STATUS_POLL_MS,
    refetchIntervalInBackground: false,
    staleTime: PLATFORM_STATUS_POLL_MS,
  });

  return data ?? null;
}

function useResourceMetrics(): ResourceSnapshot {
  const { data } = useQuery<ResourceSnapshot>({
    queryKey: ["runtime", "resources"],
    queryFn: async ({ signal }) => {
      const response = await fetch("/api/runtime/resources", { signal });
      if (!response.ok) return { available: false };
      const payload = (await response.json()) as ResourceSnapshot;
      if (
        payload.available &&
        Number.isFinite(payload.cpuPercent) &&
        Number.isFinite(payload.memoryPercent) &&
        Number.isFinite(payload.diskPercent)
      ) {
        return payload;
      }
      return { available: false };
    },
    refetchInterval: RESOURCE_POLL_MS,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    staleTime: RESOURCE_POLL_MS,
  });

  return data ?? { available: false };
}

function useDaemonAlive(): boolean | undefined {
  const { data, status, isError } = useQuery<SpurSessionsResponse>({
    queryKey: ["sessions"],
    queryFn: skipToken,
  });
  if (isError) return false;
  if (status === "pending" && data === undefined) return undefined;
  if (data === undefined) return undefined;
  return data.daemonAlive !== false;
}

function useReviewProvidersInUse(): Set<PlatformKind> {
  const { data } = useQuery<SpurSessionsResponse>({
    queryKey: ["sessions"],
    queryFn: skipToken,
  });
  return useMemo(() => {
    const providers = new Set<PlatformKind>();
    for (const session of data?.sessions ?? []) {
      for (const link of session.slots?.links ?? []) {
        if (!isReviewLinkLabel(link.label)) continue;
        const provider = reviewProviderFromUrl(link.url);
        if (provider) providers.add(provider);
      }
    }
    return providers;
  }, [data?.sessions]);
}

function healthColor(level: HealthLevel): string {
  if (level === "error") return "var(--color-status-error)";
  if (level === "attention") return "var(--color-status-attention)";
  if (level === "ready") return "var(--color-status-ready)";
  return "var(--color-text-tertiary)";
}

function resourceLevel(kind: "cpu" | "memory" | "disk", value: number): HealthLevel {
  if (kind === "disk") {
    return value >= DISK_ERROR_THRESHOLD ? "error" : "ready";
  }
  return value >= CPU_RAM_ATTENTION_THRESHOLD ? "attention" : "ready";
}

function aggregateOnlineLevel(
  metrics: ResourceSnapshot,
  daemonAlive: boolean | undefined,
): HealthLevel {
  if (daemonAlive === false) return "error";
  if (daemonAlive === undefined) return "unknown";
  if (!metrics.available) return "ready";

  const cpu = resourceLevel("cpu", metrics.cpuPercent);
  const memory = resourceLevel("memory", metrics.memoryPercent);
  const disk = resourceLevel("disk", metrics.diskPercent);
  if (disk === "error") return "error";
  if (cpu === "attention" || memory === "attention") return "attention";
  return "ready";
}

function StatusDot({ level }: { level: HealthLevel }) {
  const color = healthColor(level);
  return (
    <span
      aria-hidden="true"
      className="h-1.5 w-1.5 shrink-0 rounded-dot"
      style={{ backgroundColor: color, boxShadow: `0 0 4px ${color}` }}
    />
  );
}

function statusText(level: HealthLevel): string {
  if (level === "error") return "critical";
  if (level === "attention") return "warning";
  if (level === "ready") return "healthy";
  return "unavailable";
}

function ResourceStatusRow({
  label,
  level,
  value,
}: {
  label: "CPU" | "RAM" | "HDD" | "Daemon";
  level: HealthLevel;
  value: string;
}) {
  return (
    <div className="flex items-center justify-between gap-4">
      <span className="flex items-center gap-2 text-[var(--color-text-secondary)]">
        <StatusDot level={level} />
        <span>{label}</span>
      </span>
      <span
        aria-label={`${label} ${value} ${statusText(level)}`}
        className="font-bold"
        style={{ color: healthColor(level) }}
      >
        {value}
      </span>
    </div>
  );
}

function platformStatusLevel(status: PlatformStatusResponse | null): HealthLevel {
  if (status === null) return "unknown";
  return status.ok ? "ready" : "error";
}

function platformStatusText(status: PlatformStatusResponse | null): string {
  if (status === null) return "Checking";
  return status.ok ? "Healthy" : "Error";
}

function PlatformStatusButton({
  platform,
  status,
}: {
  platform: PlatformKind;
  status: PlatformStatusResponse | null;
}) {
  const popover = useFooterPopover();
  const label = platform === "github" ? "GitHub" : "GitLab";
  const Icon = platform === "github" ? GithubIcon : GitlabIcon;
  const level = platformStatusLevel(status);
  const statusLabel = platformStatusText(status).toLowerCase();

  return (
    <div
      ref={popover.containerRef}
      className="relative"
      onBlur={popover.onBlur}
      onMouseEnter={popover.onMouseEnter}
      onMouseLeave={popover.onMouseLeave}
    >
      <button
        aria-expanded={popover.open}
        aria-label={`${label} connection ${statusLabel}`}
        className="-m-1.5 flex items-center gap-1.5 p-1.5 text-[var(--color-text-secondary)] outline-none transition-colors hover:text-[var(--color-text-primary)] focus-visible:text-[var(--color-text-primary)]"
        type="button"
        onClick={popover.toggle}
      >
        <Icon />
        <StatusDot level={level} />
      </button>
      {popover.open ? (
        <div className="absolute bottom-full left-0 z-50 mb-1.5 min-w-[180px] border border-[var(--color-border-default)] bg-[var(--color-bg-elevated)] p-2 shadow-raised">
          <div className="mb-2 flex items-center justify-between gap-3 border-b border-[var(--color-border-subtle)] pb-2">
            <span className="text-[var(--color-text-secondary)]">{label}</span>
            <span className="font-bold" style={{ color: healthColor(level) }}>
              {platformStatusText(status)}
            </span>
          </div>
          <div
            className="normal-case tracking-normal text-[var(--color-text-secondary)]"
            onClick={popover.dismiss}
          >
            {status === null ? (
              "Checking authentication and API availability."
            ) : status.ok ? (
              <>Last request: {formatAbsoluteTime(status.requestedAt)}</>
            ) : (
              status.error
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function StatusBar({
  onOpenCron,
  onOpenUsage,
}: {
  onOpenCron: () => void;
  onOpenUsage: () => void;
}) {
  const githubStatus = usePlatformStatus<GitHubStatusResponse>(
    "/api/github-status",
    "GitHub status unavailable",
  );
  const gitlabStatus = usePlatformStatus<GitLabStatusResponse>(
    "/api/gitlab-status",
    "GitLab status unavailable",
  );
  const resourceMetrics = useResourceMetrics();
  const daemonAlive = useDaemonAlive();
  const providersInUse = useReviewProvidersInUse();
  const onlinePopover = useFooterPopover();
  const onlineLevel = aggregateOnlineLevel(resourceMetrics, daemonAlive);
  const daemonLevel: HealthLevel =
    daemonAlive === undefined ? "unknown" : daemonAlive ? "ready" : "error";
  const daemonValue =
    daemonAlive === undefined ? "unavailable" : daemonAlive ? "online" : "offline";
  const onlineLabel =
    onlineLevel === "error"
      ? "Critical"
      : onlineLevel === "attention"
        ? "Warning"
        : onlineLevel === "ready"
          ? "Healthy"
          : "Unavailable";
  const showGithub =
    githubStatus === null || githubStatus.configured === true || providersInUse.has("github");
  const showGitlab =
    gitlabStatus === null || gitlabStatus.configured === true || providersInUse.has("gitlab");
  const { severity: versionSeverity, updateFailure } = useRuntimeVersionState();

  // Below sm, Theme, accounts and version live in a strip opened by the
  // ellipsis; at sm and wider the strip wrappers are display:contents.
  const [moreOpen, setMoreOpen] = useState(false);
  const [stripCloseCount, setStripCloseCount] = useState(0);
  const restoreFocusRef = useRef(false);
  const closeStrip = () => {
    setMoreOpen(false);
    setStripCloseCount((count) => count + 1);
  };
  const moreMenu = useAnchoredMenu({
    open: moreOpen,
    contentDeps: [],
    onClose: (reason) => {
      if (reason === "escape") {
        // A modal opened from a strip control owns Escape; the strip stays.
        if (moreMenu.containerRef.current?.querySelector('[aria-modal="true"]')) return;
        restoreFocusRef.current = true;
      }
      closeStrip();
    },
  });
  // After the close commits: child Escape handlers focus their own trigger
  // first, and that trigger is hidden once the strip closes.
  useEffect(() => {
    if (moreOpen || !restoreFocusRef.current) return;
    restoreFocusRef.current = false;
    moreMenu.buttonRef.current?.focus();
  }, [moreOpen, moreMenu.buttonRef]);
  // At sm and wider the strip is display:contents and its ellipsis is hidden;
  // an open strip left over from a rotation or resize would keep dismissal live.
  const isPhone = useMediaQuery(PHONE_QUERY);
  useEffect(() => {
    if (!isPhone) setMoreOpen(false);
  }, [isPhone]);

  return (
    <footer
      className={cn(
        "fixed bottom-0 left-0 right-0 z-40 flex min-h-6 flex-nowrap items-center gap-x-3 gap-y-1 border-t border-[var(--color-border-default)] bg-[var(--color-bg-surface)] py-1 pl-[max(0.5rem,calc(var(--safe-left)_+_2px),var(--safe-bottom))] text-label uppercase tracking-meta sm:flex-wrap sm:pl-[max(1rem,calc(var(--safe-left)_+_2px),var(--safe-bottom))] sm:pr-[max(1rem,calc(var(--safe-right)_+_2px),var(--safe-bottom))]",
        FOOTER_PHONE_INSET_RIGHT_CLASS,
      )}
    >
      <div className="flex min-w-0 flex-1 flex-nowrap items-center gap-x-3 gap-y-1 sm:flex-wrap sm:gap-x-6">
        <div
          ref={onlinePopover.containerRef}
          className="group/status relative"
          onBlur={onlinePopover.onBlur}
          onMouseEnter={onlinePopover.onMouseEnter}
          onMouseLeave={onlinePopover.onMouseLeave}
        >
          <button
            aria-expanded={onlinePopover.open}
            aria-label="Show aggregated system status"
            className="-m-1.5 flex items-center gap-1.5 p-1.5 text-[var(--color-text-secondary)] outline-none transition-colors hover:text-[var(--color-text-primary)] focus-visible:text-[var(--color-text-primary)]"
            data-status={onlineLevel}
            type="button"
            onClick={onlinePopover.toggle}
          >
            <ActivityIcon />
            <StatusDot level={onlineLevel} />
          </button>

          {onlinePopover.open ? (
            <div
              className="absolute bottom-full left-0 z-50 mb-1.5 w-[min(16rem,calc(100vw-1rem))] border border-[var(--color-border-default)] bg-[var(--color-bg-elevated)] p-2 shadow-raised"
              onClick={onlinePopover.dismiss}
            >
              <div className="mb-2 flex items-center justify-between gap-3 border-b border-[var(--color-border-subtle)] pb-2">
                <span className="text-[var(--color-text-secondary)]">System</span>
                <span className="font-bold" style={{ color: healthColor(onlineLevel) }}>
                  {onlineLabel}
                </span>
              </div>
              <div className="flex flex-col gap-2">
                <ResourceStatusRow label="Daemon" level={daemonLevel} value={daemonValue} />
                <ResourceStatusRow
                  label="CPU"
                  level={
                    resourceMetrics.available
                      ? resourceLevel("cpu", resourceMetrics.cpuPercent)
                      : "unknown"
                  }
                  value={
                    resourceMetrics.available ? `${resourceMetrics.cpuPercent}%` : "unavailable"
                  }
                />
                <ResourceStatusRow
                  label="RAM"
                  level={
                    resourceMetrics.available
                      ? resourceLevel("memory", resourceMetrics.memoryPercent)
                      : "unknown"
                  }
                  value={
                    resourceMetrics.available ? `${resourceMetrics.memoryPercent}%` : "unavailable"
                  }
                />
                <ResourceStatusRow
                  label="HDD"
                  level={
                    resourceMetrics.available
                      ? resourceLevel("disk", resourceMetrics.diskPercent)
                      : "unknown"
                  }
                  value={
                    resourceMetrics.available ? `${resourceMetrics.diskPercent}%` : "unavailable"
                  }
                />
              </div>
            </div>
          ) : null}
        </div>
        {showGithub ? <PlatformStatusButton platform="github" status={githubStatus} /> : null}
        {showGitlab ? <PlatformStatusButton platform="gitlab" status={gitlabStatus} /> : null}
      </div>

      <div
        className="ml-auto flex shrink-0 items-center gap-3 text-[var(--color-text-tertiary)]"
        data-testid="status-bar-right-cluster"
      >
        <button
          aria-label="Cron jobs"
          className={FOOTER_ICON_BUTTON_CLASS}
          onClick={onOpenCron}
          title="Cron jobs"
          type="button"
        >
          <svg
            aria-hidden="true"
            className="h-4 w-4"
            fill="none"
            stroke="currentColor"
            strokeLinecap="round"
            strokeWidth="2"
            viewBox="0 0 24 24"
          >
            <circle cx="12" cy="12" r="9" />
            <path d="M12 7v5l3 2" />
          </svg>
        </button>
        <button
          aria-label="Usage"
          className={FOOTER_ICON_BUTTON_CLASS}
          onClick={onOpenUsage}
          title="Usage"
          type="button"
        >
          <svg
            aria-hidden="true"
            className="h-4 w-4"
            fill="none"
            stroke="currentColor"
            strokeLinecap="round"
            strokeWidth="2"
            viewBox="0 0 24 24"
          >
            <path d="M5 20v-6" />
            <path d="M10 20V8" />
            <path d="M15 20v-9" />
            <path d="M20 20V4" />
          </svg>
        </button>
        <div ref={moreMenu.containerRef} className="contents">
          <button
            ref={moreMenu.buttonRef}
            aria-expanded={moreOpen}
            aria-haspopup="true"
            aria-label="More footer controls"
            className={cn(FOOTER_ICON_BUTTON_CLASS, "sm:hidden")}
            title="More footer controls"
            type="button"
            onClick={() => (moreOpen ? closeStrip() : setMoreOpen(true))}
          >
            <svg aria-hidden="true" className="h-4 w-4" fill="currentColor" viewBox="0 0 24 24">
              <circle cx="5" cy="12" r="1.5" />
              <circle cx="12" cy="12" r="1.5" />
              <circle cx="19" cy="12" r="1.5" />
            </svg>
            <VersionWarningGlyph
              severity={versionSeverity}
              testIdPrefix="more-version"
              updateFailure={updateFailure}
            />
          </button>
          <div
            className={cn(
              moreOpen ? "flex" : "hidden",
              "pointer-events-none absolute inset-x-0 bottom-full mb-1.5 justify-end sm:contents",
              FOOTER_PHONE_INSET_RIGHT_CLASS,
            )}
            data-testid="status-bar-more-layer"
          >
            <div
              className="pointer-events-auto flex items-center gap-3 border border-[var(--color-border-default)] bg-[var(--color-bg-elevated)] p-3 shadow-raised sm:contents"
              data-testid="status-bar-more-strip"
            >
              <FooterPopoverCloseSignal.Provider value={stripCloseCount}>
                <ThemeToggle />
                <AuthAccountsMenu />
                <VersionMenu />
              </FooterPopoverCloseSignal.Provider>
            </div>
          </div>
        </div>
      </div>
    </footer>
  );
}
