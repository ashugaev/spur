"use client";

import {
  type KeyboardEvent,
  type MutableRefObject,
  type ReactNode,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { skipToken, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ActivityIcon,
  GithubIcon,
  GitlabIcon,
  isReviewLinkLabel,
  reviewProviderFromUrl,
} from "@/lib/link-icons";
import { useFooterPopover } from "@/lib/footer-popover";
import {
  AUTH_ACCOUNTS_QUERY_KEY,
  authProviderName,
  postAuthJson,
  useAuthAccounts,
} from "@/lib/auth-accounts";
import { quotaSummary, useUsageReport, type QuotaSummary } from "@/lib/usage";
import { useTheme, type ThemeMode } from "@/lib/theme-context";
import { PHONE_QUERY, useMediaQuery } from "@/hooks/useMediaQuery";
import {
  AuthAccountsPanel,
  type PoolMutation,
  type SetDefaultRequest,
} from "@/components/AuthAccountsMenu";
import { AuthSignInFlow, type SignInTarget } from "@/components/AuthSignInFlow";
import { ALERT_BOX_CLASS, FOOTER_SLOT_CLASS, FooterPanel } from "@/components/FooterPanel";
import { Segmented } from "@/components/Segmented";
import { SetDefaultDialog } from "@/components/SetDefaultDialog";
import { UsagePanel, type UsageTab } from "@/components/UsagePanel";
import { VersionMenu } from "@/components/VersionMenu";
import { AccountsIcon } from "@/components/icons/AccountsIcon";
import { KebabIcon } from "@/components/icons/KebabIcon";
import { FOCUS_RING_CLASS, SAFE_GAP_X_CLASS } from "@/design/classes";
import type { GitHubStatusResponse } from "@/lib/github-status";
import type { GitLabStatusResponse } from "@/lib/gitlab-status";
import type { PlatformStatusResponse } from "@/lib/platform-status";
import type { ResourceSnapshot } from "@/lib/resource-monitoring";
import type { SpurSessionsResponse } from "@/lib/types";

const RESOURCE_POLL_MS = 15_000;
const CPU_RAM_ATTENTION_THRESHOLD = 85;
const DISK_ERROR_THRESHOLD = 85;
const PLATFORM_STATUS_POLL_MS = 120_000;
const FOOTER_CLOSE_GRACE_MS = 150;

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

/** Bar level: a shown platform in error raises it; a platform still checking never does. */
function footerLevel(
  online: HealthLevel,
  platforms: (PlatformStatusResponse | null)[],
): HealthLevel {
  return platforms.some((status) => status?.ok === false) ? "error" : online;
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

// PENDING P15: status rows 28px on phones, 40px on touch from sm.
const STATUS_ROW_CLASS = "flex items-center justify-between gap-4 max-sm:min-h-7 sm:touch:min-h-10";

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
    <div className={STATUS_ROW_CLASS}>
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

function PlatformStatusRow({
  platform,
  status,
}: {
  platform: PlatformKind;
  status: PlatformStatusResponse | null;
}) {
  const label = platform === "github" ? "GitHub" : "GitLab";
  const Icon = platform === "github" ? GithubIcon : GitlabIcon;
  const level: HealthLevel = status === null ? "unknown" : status.ok ? "ready" : "error";
  const word = status === null ? "Checking" : status.ok ? "Healthy" : "Error";
  return (
    <>
      <div className={STATUS_ROW_CLASS} data-testid={`status-platform-${platform}`}>
        <span className="flex items-center gap-2 text-[var(--color-text-secondary)]">
          <Icon />
          <span>{label}</span>
        </span>
        <span
          aria-label={`${label} connection ${word.toLowerCase()}`}
          className="font-bold"
          style={{ color: healthColor(level) }}
        >
          {word}
        </span>
      </div>
      {status && !status.ok ? (
        <div className={`${ALERT_BOX_CLASS} flex flex-col gap-0.5 px-2 py-1.5`} role="alert">
          {status.error}
        </div>
      ) : null}
    </>
  );
}

function StatusSlot() {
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
  const phone = useMediaQuery(PHONE_QUERY);
  const popover = useFooterPopover({ hover: !phone });
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const showGithub =
    githubStatus === null || githubStatus.configured === true || providersInUse.has("github");
  const showGitlab =
    gitlabStatus === null || gitlabStatus.configured === true || providersInUse.has("gitlab");
  const level = footerLevel(aggregateOnlineLevel(resourceMetrics, daemonAlive), [
    ...(showGithub ? [githubStatus] : []),
    ...(showGitlab ? [gitlabStatus] : []),
  ]);
  const verdict =
    level === "error"
      ? "Critical"
      : level === "attention"
        ? "Warning"
        : level === "ready"
          ? "Healthy"
          : "Unavailable";
  const daemonLevel: HealthLevel =
    daemonAlive === undefined ? "unknown" : daemonAlive ? "ready" : "error";
  const daemonValue =
    daemonAlive === undefined ? "unavailable" : daemonAlive ? "online" : "offline";
  const metric = (kind: "cpu" | "memory" | "disk"): { level: HealthLevel; value: string } => {
    if (!resourceMetrics.available) return { level: "unknown", value: "unavailable" };
    const value =
      kind === "cpu"
        ? resourceMetrics.cpuPercent
        : kind === "memory"
          ? resourceMetrics.memoryPercent
          : resourceMetrics.diskPercent;
    return { level: resourceLevel(kind, value), value: `${value}%` };
  };

  return (
    <div
      ref={popover.containerRef}
      className="shrink-0"
      onBlur={popover.onBlur}
      onMouseEnter={popover.onMouseEnter}
      onMouseLeave={popover.onMouseLeave}
    >
      <button
        ref={triggerRef}
        aria-expanded={popover.open}
        aria-label={`Show aggregated system status: ${verdict}`}
        className={`${FOOTER_SLOT_CLASS} px-1.5`}
        data-status={level}
        data-testid="status-slot"
        type="button"
        onClick={popover.toggle}
      >
        <ActivityIcon />
        <StatusDot level={level} />
      </button>
      <FooterPanel
        align="left"
        label="System status"
        open={popover.open}
        title="Status"
        triggerRef={triggerRef}
        variant="compact"
        widthClass="w-[256px]"
        onClose={popover.dismiss}
      >
        {/* PENDING P13: tapping the status content closes it, popover and sheet alike. */}
        <div className="flex flex-col gap-2 max-sm:gap-3" onClick={popover.dismiss}>
          <div className="flex items-center justify-between gap-3 border-b border-[var(--color-border-subtle)] pb-2">
            <span className="text-[var(--color-text-secondary)]">System</span>
            <span className="font-bold" style={{ color: healthColor(level) }}>
              {verdict}
            </span>
          </div>
          <ResourceStatusRow label="Daemon" level={daemonLevel} value={daemonValue} />
          <ResourceStatusRow label="CPU" {...metric("cpu")} />
          <ResourceStatusRow label="RAM" {...metric("memory")} />
          <ResourceStatusRow label="HDD" {...metric("disk")} />
          {showGithub || showGitlab ? (
            <div className="border-t border-[var(--color-border-subtle)]" />
          ) : null}
          {showGithub ? <PlatformStatusRow platform="github" status={githubStatus} /> : null}
          {showGitlab ? <PlatformStatusRow platform="gitlab" status={gitlabStatus} /> : null}
        </div>
      </FooterPanel>
    </div>
  );
}

const QUOTA_COLOR: Record<"normal" | "attention" | "error" | "none" | "fail", string> = {
  normal: "var(--color-text-secondary)",
  attention: "var(--color-status-attention)",
  error: "var(--color-status-error)",
  none: "var(--color-text-tertiary)",
  fail: "var(--color-status-error)",
};

const QUOTA_TEXT_CLASS: Record<"normal" | "attention" | "error" | "none" | "fail", string> = {
  normal: "font-bold text-[var(--color-text-primary)]",
  attention: "font-bold text-[var(--color-status-attention)]",
  error: "font-bold text-[var(--color-status-error)]",
  none: "font-normal text-[var(--color-text-tertiary)]",
  fail: "font-bold text-[var(--color-status-error)]",
};

function quotaLabel(summary: QuotaSummary): string {
  if (summary.kind === "value") return `Usage: quota ${summary.percent}%`;
  return summary.kind === "fail" ? "Usage: quota failed to load" : "Usage: quota not reported";
}

/** Battery: frame and fill share the tone colour; an empty frame while no value. */
function QuotaBattery({ summary }: { summary: QuotaSummary }) {
  const tone = summary.kind === "value" ? summary.tone : summary.kind;
  const color = QUOTA_COLOR[tone];
  return (
    <span
      aria-hidden="true"
      className="relative block h-[9px] w-4 shrink-0"
      data-tone={tone}
      data-testid="quota-battery"
      style={{ boxShadow: `inset 0 0 0 1px ${color}` }}
    >
      {summary.kind === "value" ? (
        <span
          className="absolute inset-y-0 left-0"
          style={{ background: color, width: `${Math.min(100, Math.max(0, summary.percent))}%` }}
        />
      ) : null}
    </span>
  );
}

function QuotaSlot() {
  const usage = useUsageReport();
  const summary = quotaSummary(usage.data, usage.isError);
  const phone = useMediaQuery(PHONE_QUERY);
  const popover = useFooterPopover({ hover: !phone, closeDelayMs: FOOTER_CLOSE_GRACE_MS });
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const [tab, setTab] = useState<UsageTab>("quota");
  const tabsId = useId();
  const [signIn, setSignIn] = useState<SignInTarget | null>(null);
  const tone = summary.kind === "value" ? summary.tone : summary.kind;

  return (
    <div
      ref={popover.containerRef}
      className="shrink-0"
      onBlur={popover.onBlur}
      onMouseEnter={popover.onMouseEnter}
      onMouseLeave={popover.onMouseLeave}
    >
      <button
        ref={triggerRef}
        aria-expanded={popover.open}
        aria-label={quotaLabel(summary)}
        className={`${FOOTER_SLOT_CLASS} px-1.5`}
        data-testid="quota-slot"
        data-tone={tone}
        type="button"
        onClick={popover.toggle}
      >
        <QuotaBattery summary={summary} />
        <span className={`tabular-nums ${QUOTA_TEXT_CLASS[tone]}`}>
          {summary.kind === "value" ? `${summary.percent}%` : "—"}
        </span>
      </button>
      <FooterPanel
        align="left"
        closeOnEscape={signIn === null}
        open={popover.open}
        tabs={
          <Segmented
            label="Usage view"
            options={[
              { value: "quota", label: "Quota" },
              { value: "stats", label: "Stats" },
            ]}
            idPrefix={tabsId}
            role="tab"
            size="panel"
            value={tab}
            onChange={setTab}
          />
        }
        testId="usage-panel"
        title="Usage"
        triggerRef={triggerRef}
        variant="panel"
        wide={tab === "stats"}
        onClose={popover.dismiss}
      >
        <UsagePanel tab={tab} tabsId={tabsId} onSignIn={setSignIn} />
      </FooterPanel>
      {signIn ? <AuthSignInFlow target={signIn} onClose={() => setSignIn(null)} /> : null}
    </div>
  );
}

const THEME_OPTIONS: readonly { value: ThemeMode; label: string }[] = [
  { value: "auto", label: "Auto" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
];

// PENDING P15: More sheet items 48px on phones, 40px on touch from sm.
const MENU_ITEM_CLASS = `flex w-full items-center gap-2.5 px-2.5 py-1.5 text-left normal-case text-[var(--color-text-secondary)] transition-colors hover:bg-[var(--color-hover-overlay)] hover:text-[var(--color-text-primary)] focus-visible:bg-[var(--color-hover-overlay)] focus-visible:text-[var(--color-text-primary)] ${FOCUS_RING_CLASS} focus-visible:-outline-offset-1 max-sm:min-h-12 max-sm:px-4 max-sm:py-0 max-sm:text-body sm:touch:min-h-10`;

function CronIcon() {
  return (
    <svg
      aria-hidden="true"
      className="h-3.5 w-3.5 shrink-0"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeWidth="2"
      viewBox="0 0 24 24"
    >
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </svg>
  );
}

function MenuItem({
  icon,
  detail,
  first,
  onSelect,
  children,
}: {
  icon: ReactNode;
  detail?: ReactNode;
  /** The menu's one tab stop; arrows reach the rest. */
  first: boolean;
  onSelect: () => void;
  children: ReactNode;
}) {
  return (
    <button
      className={MENU_ITEM_CLASS}
      role="menuitem"
      tabIndex={first ? 0 : -1}
      type="button"
      onClick={onSelect}
    >
      {icon}
      <span>{children}</span>
      {detail}
    </button>
  );
}

/** WAI-ARIA menu keys: Up/Down wrap through the items, Home/End jump to the ends. */
function moveMenuFocus(event: KeyboardEvent<HTMLDivElement>) {
  const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  const index = items.findIndex((item) => item === document.activeElement);
  const target =
    event.key === "ArrowDown"
      ? items[(index + 1) % items.length]
      : event.key === "ArrowUp"
        ? items[(index - 1 + items.length) % items.length]
        : event.key === "Home"
          ? items[0]
          : event.key === "End"
            ? items.at(-1)
            : undefined;
  if (!target) return;
  event.preventDefault();
  target.focus();
}

function MoreSlot({ onOpenCron }: { onOpenCron: () => void }) {
  const queryClient = useQueryClient();
  const phone = useMediaQuery(PHONE_QUERY);
  const popover = useFooterPopover({ hover: !phone, closeDelayMs: FOOTER_CLOSE_GRACE_MS });
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const focusHandoff: MutableRefObject<boolean> = useRef(false);
  const [view, setView] = useState<"menu" | "accounts">("menu");
  const [signIn, setSignIn] = useState<SignInTarget | null>(null);
  const [setDefault, setSetDefault] = useState<SetDefaultRequest | null>(null);
  const { mode, setMode } = useTheme();
  const accounts = useAuthAccounts(true, { poll: true });
  const signInCount = (accounts.data?.accounts ?? []).filter(
    (account) => account.status !== "ready",
  ).length;
  const closeSetDefault = () => {
    focusHandoff.current = false;
    setSetDefault(null);
  };
  // The request and dialog survive dismissal of the Accounts panel.
  const poolMutation: PoolMutation = useMutation({
    mutationFn: ({ provider, update }) =>
      postAuthJson(
        `/api/auth-pools/${provider}`,
        "PATCH",
        update,
        `Failed to update ${authProviderName(provider)} rotation`,
      ),
    onError: () => {
      setView("accounts");
      popover.pin();
    },
    onSettled: () => {
      closeSetDefault();
      void queryClient.invalidateQueries({ queryKey: AUTH_ACCOUNTS_QUERY_KEY });
    },
  });

  // Every close path (dismiss, blur, outside tap, Escape) reopens on the menu.
  useEffect(() => {
    if (!popover.open) setView("menu");
  }, [popover.open]);

  return (
    <>
      <div
        ref={popover.containerRef}
        className="shrink-0"
        onBlur={(event) => {
          if (!focusHandoff.current) popover.onBlur(event);
        }}
        onMouseEnter={popover.onMouseEnter}
        onMouseLeave={popover.onMouseLeave}
      >
        <button
          ref={triggerRef}
          aria-expanded={popover.open}
          aria-haspopup="menu"
          aria-label={`More: cron jobs, accounts, theme${
            signInCount > 0 ? `, ${signInCount} sign in` : ""
          }`}
          className={`${FOOTER_SLOT_CLASS} w-6`}
          data-testid="more-slot"
          type="button"
          onClick={popover.toggle}
        >
          <KebabIcon className="h-3 w-3" />
          {signInCount > 0 ? (
            <span
              aria-hidden="true"
              className="absolute right-[3px] top-1 h-[5px] w-[5px] rounded-dot bg-[var(--color-status-attention)]"
              data-testid="more-attention-dot"
            />
          ) : null}
        </button>
        <FooterPanel
          align="right"
          open={popover.open && view === "menu"}
          title="More"
          triggerRef={triggerRef}
          variant="menu"
          widthClass="w-[240px]"
          onClose={popover.dismiss}
        >
          {/* role="menu" holds only menuitems; the theme radiogroup sits beside it. */}
          <div aria-label="More" className="flex flex-col" role="menu" onKeyDown={moveMenuFocus}>
            <MenuItem
              first
              icon={<CronIcon />}
              onSelect={() => {
                popover.dismiss();
                onOpenCron();
              }}
            >
              Cron jobs
            </MenuItem>
            <MenuItem
              first={false}
              detail={
                signInCount > 0 ? (
                  <span className="ml-auto inline-flex items-center gap-1.5 text-[var(--color-status-attention)]">
                    <span
                      aria-hidden="true"
                      className="h-1.5 w-1.5 rounded-dot bg-[var(--color-status-attention)]"
                    />
                    {signInCount} sign in
                  </span>
                ) : null
              }
              icon={<AccountsIcon className="h-3.5 w-3.5 shrink-0" />}
              onSelect={() => {
                setView("accounts");
                popover.pin();
              }}
            >
              Accounts
            </MenuItem>
          </div>
          <div className="my-1 border-t border-[var(--color-border-subtle)]" role="separator" />
          <div
            aria-hidden="true"
            className="px-2.5 pt-0.5 text-label font-bold uppercase tracking-label text-[var(--color-text-tertiary)]"
          >
            Theme
          </div>
          <Segmented
            className={phone ? "mx-4 my-2" : "mx-2.5 my-1.5"}
            label="Theme"
            options={THEME_OPTIONS}
            role="radio"
            size={phone ? "sheet" : "menu"}
            value={mode}
            onChange={(next) => {
              if (next !== mode) setMode(next);
            }}
          />
        </FooterPanel>
        <FooterPanel
          align="right"
          closeOnEscape={signIn === null && setDefault === null}
          open={popover.open && view === "accounts"}
          testId="auth-accounts-popover"
          title="Accounts"
          triggerRef={triggerRef}
          variant="panel"
          onClose={popover.dismiss}
        >
          <AuthAccountsPanel
            focusHandoff={focusHandoff}
            poolMutation={poolMutation}
            onSetDefault={setSetDefault}
            onSignIn={setSignIn}
          />
        </FooterPanel>
        {signIn ? <AuthSignInFlow target={signIn} onClose={() => setSignIn(null)} /> : null}
      </div>
      {setDefault ? (
        <SetDefaultDialog
          account={setDefault.account}
          active={setDefault.active}
          pending={poolMutation.isPending}
          pinned={setDefault.pinned}
          provider={setDefault.account.provider}
          replaces={setDefault.replaces}
          onCancel={closeSetDefault}
          onConfirm={(applyToActive) =>
            poolMutation.mutate({
              provider: setDefault.account.provider,
              update: { defaultAccountId: setDefault.account.id, applyToActive },
            })
          }
        />
      ) : null}
    </>
  );
}

export function StatusBar({ onOpenCron }: { onOpenCron: () => void }) {
  return (
    // No transform, filter, backdrop-filter or contain on the footer: it stays the
    // stacking context for phone sheets (z-50) and the dialogs they open (z-[60]).
    // PENDING A1: no bottom inset padding. PENDING A2: below sm the side floor is the
    // design's recommended 20px; from sm retain the approved 16px minimum.
    <footer
      aria-label="Status bar"
      className={`fixed bottom-0 left-0 right-0 z-40 h-6 border-t border-[var(--color-border-default)] text-label uppercase tracking-meta text-[var(--color-text-secondary)] max-sm:[--safe-gap-min:20px] sm:[--safe-gap-min:1rem] ${SAFE_GAP_X_CLASS}`}
      data-testid="status-bar"
    >
      {/* Bar fill and 8px backdrop blur on a childless layer: the footer itself takes no filter. */}
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 -z-10 bg-[var(--color-bg-surface)] backdrop-blur-[8px]"
        data-testid="status-bar-fill"
      />
      {/* Slots are 24px under the 1px top border: top-aligned, they hang 1px past the bar as drawn. */}
      <div className="relative flex h-full items-start gap-0.5 sm:gap-1">
        <StatusSlot />
        <QuotaSlot />
        <span className="flex-1" />
        <div className="min-w-0" data-testid="status-bar-version">
          <VersionMenu />
        </div>
        <MoreSlot onOpenCron={onOpenCron} />
      </div>
    </footer>
  );
}
