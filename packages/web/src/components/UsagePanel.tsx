"use client";

import { useState, type ReactNode } from "react";
import { CenteredLoader } from "@/components/CenteredLoader";
import {
  ALERT_BOX_CLASS,
  ALERT_RETRY_CLASS,
  PANEL_BUTTON_WEIGHT_CLASS,
  TOUCH_BUTTON_CLASS,
} from "@/components/FooterPanel";
import { Segmented, segmentedPanelId, segmentedTabId } from "@/components/Segmented";
import type { SignInTarget } from "@/components/AuthSignInFlow";
import { AgentLogoIcon } from "@/components/icons/AgentLogoIcon";
import { AlertIcon } from "@/components/icons/AlertIcon";
import { PRIMARY_BUTTON_CLASS, SECONDARY_BUTTON_CLASS } from "@/design/classes";
import { useAuthAccounts } from "@/lib/auth-accounts";
import { formatRelativeTime, formatShortTimestamp, formatTokenCount } from "@/lib/format";
import type {
  AuthAccountSummary,
  ProviderTokenUsage,
  QuotaErrorKind,
  QuotaProvider,
  QuotaSourceResult,
  QuotaWindow,
  TokenUsageTotals,
  TokenUsageWindow,
  TokenUsageWindowSummary,
  UsageReport,
} from "@/lib/types";
import {
  errorKindLabel,
  errorKindTone,
  formatResetIn,
  meterTone,
  useUsageReport,
  type MeterTone,
} from "@/lib/usage";

export type UsageTab = "quota" | "stats";

const PRIMARY_TEXT = "text-[var(--color-text-primary)]";
const SECONDARY_TEXT = "text-[var(--color-text-secondary)]";
const TERTIARY_TEXT = "text-[var(--color-text-tertiary)]";
// Board 04: source-row Sign in and Retry read at weight 400; the load-failure Retry stays bold.
const SOURCE_BUTTON = `${PANEL_BUTTON_WEIGHT_CLASS} ${TOUCH_BUTTON_CLASS}`;

const TOKEN_WINDOWS: { value: TokenUsageWindow; label: string }[] = [
  { value: "today", label: "Today" },
  { value: "7d", label: "7D" },
  { value: "30d", label: "30D" },
];

const PROVIDER_NAMES: Record<ProviderTokenUsage["provider"], string> = {
  claude: "Claude",
  codex: "Codex",
  cursor: "Cursor",
  opencode: "OpenCode",
};

const TONE_TEXT: Record<MeterTone, string> = {
  normal: PRIMARY_TEXT,
  attention: "text-[var(--color-status-attention)]",
  error: "text-[var(--color-status-error)]",
};

const TONE_FILL: Record<MeterTone, string> = {
  normal: "bg-[var(--color-text-secondary)]",
  attention: "bg-[var(--color-status-attention)]",
  error: "bg-[var(--color-status-error)]",
};

const SIGN_IN_KINDS: ReadonlySet<QuotaErrorKind> = new Set([
  "no_credentials",
  "expired",
  "unauthorized",
]);

// PENDING P16: host sources carry the daemon ids "default" (Claude) and "codex".
const HOST_SOURCE_IDS: Record<QuotaProvider, string> = { claude: "default", codex: "codex" };

/** Managed account → its sign-in dialog; host source → host terminal; unknown → none. */
function signInTarget(
  quota: QuotaSourceResult,
  accounts: AuthAccountSummary[] | undefined,
): SignInTarget | null {
  const account = accounts?.find((entry) => entry.id === quota.source);
  if (account) return { kind: "account", account };
  if (HOST_SOURCE_IDS[quota.provider] === quota.source) {
    return { kind: "host", provider: quota.provider };
  }
  return null;
}

function WindowRow({ window: quotaWindow }: { window: QuotaWindow }) {
  const tone = meterTone(quotaWindow.usedPercent);
  const reset = formatResetIn(quotaWindow.resetsAt, Date.now());
  const fill = Math.min(100, Math.max(0, quotaWindow.usedPercent));
  return (
    <div className="grid grid-cols-[52px_minmax(0,1fr)_40px_48px] items-center gap-x-2.5 py-[3px]">
      <span className={`min-w-0 truncate ${SECONDARY_TEXT}`}>{quotaWindow.label}</span>
      <div
        aria-label={quotaWindow.label}
        aria-valuemax={100}
        aria-valuemin={0}
        aria-valuenow={quotaWindow.usedPercent}
        className="relative h-1.5 bg-[var(--color-border-default)]"
        data-tone={tone}
        role="meter"
      >
        <span
          className={`absolute inset-y-0 left-0 ${TONE_FILL[tone]}`}
          style={{ width: `${fill}%` }}
        />
      </div>
      <span className={`text-right font-bold tabular-nums ${TONE_TEXT[tone]}`} data-tone={tone}>
        {Math.round(quotaWindow.usedPercent)}%
      </span>
      <span
        className={`text-right tabular-nums ${TERTIARY_TEXT}`}
        title={quotaWindow.resetsAt ? formatShortTimestamp(quotaWindow.resetsAt) : undefined}
      >
        {reset === "no reset time" ? "—" : reset}
      </span>
    </div>
  );
}

function SourceStatus({
  quota,
  target,
  onRetry,
  onSignIn,
}: {
  quota: Extract<QuotaSourceResult, { status: "error" }>;
  target: SignInTarget | null;
  onRetry: () => void;
  onSignIn: (target: SignInTarget) => void;
}) {
  const title = `${quota.message}${quota.httpStatus !== null ? ` (HTTP ${quota.httpStatus})` : ""}`;
  if (SIGN_IN_KINDS.has(quota.error)) {
    return (
      <button
        aria-label={`Sign in ${quota.label}`}
        className={`${PRIMARY_BUTTON_CLASS} ml-auto ${SOURCE_BUTTON}`}
        disabled={target === null}
        title={title}
        type="button"
        onClick={() => {
          if (target) onSignIn(target);
        }}
      >
        Sign in
      </button>
    );
  }
  if (quota.error === "pending") {
    return (
      <span className={`ml-auto ${SECONDARY_TEXT}`} title={title}>
        fetching
      </span>
    );
  }
  return (
    <>
      <span
        className={`ml-auto inline-flex items-center gap-1.5 font-bold ${
          errorKindTone(quota.error) === "warn"
            ? "text-[var(--color-status-attention)]"
            : "text-[var(--color-status-error)]"
        }`}
        data-kind={quota.error}
        title={title}
      >
        <AlertIcon className="h-3 w-3 shrink-0" />
        {errorKindLabel(quota.error)}
      </span>
      {/* PENDING P9: Retry refetches; the daemon may serve the same cached error for 180s. */}
      <button
        className={`${SECONDARY_BUTTON_CLASS} ${SOURCE_BUTTON}`}
        type="button"
        onClick={onRetry}
      >
        Retry
      </button>
    </>
  );
}

function QuotaSource({
  quota,
  target,
  onRetry,
  onSignIn,
}: {
  quota: QuotaSourceResult;
  target: SignInTarget | null;
  onRetry: () => void;
  onSignIn: (target: SignInTarget) => void;
}) {
  return (
    <div
      className="pb-1.5 pl-[35px] pr-[13px] pt-1 [&+&]:mt-1"
      data-testid={`usage-source-${quota.provider}-${quota.source}`}
    >
      <div className="mb-1.5 flex items-center gap-2 whitespace-nowrap">
        <b className={`min-w-0 truncate font-bold ${PRIMARY_TEXT}`} title={quota.label}>
          {quota.label}
        </b>
        {quota.status === "ok" ? (
          <>
            {quota.plan ? <span className={`uppercase ${TERTIARY_TEXT}`}>{quota.plan}</span> : null}
            <span className={`ml-auto ${TERTIARY_TEXT}`}>
              {formatRelativeTime(quota.fetchedAt, { seconds: true })}
            </span>
          </>
        ) : (
          <SourceStatus onRetry={onRetry} onSignIn={onSignIn} quota={quota} target={target} />
        )}
      </div>
      {quota.status === "ok" ? (
        quota.windows.length === 0 ? (
          // PENDING A7: undrawn empty state keeps today's copy.
          <div className={TERTIARY_TEXT}>no windows reported</div>
        ) : (
          quota.windows.map((quotaWindow) => (
            <WindowRow key={quotaWindow.label} window={quotaWindow} />
          ))
        )
      ) : null}
    </div>
  );
}

function QuotaTab({
  report,
  onRetry,
  onSignIn,
}: {
  report: UsageReport;
  onRetry: () => void;
  onSignIn: (target: SignInTarget) => void;
}) {
  const accounts = useAuthAccounts();
  if (report.quotas.length === 0) {
    return <div className={`px-[13px] pb-2 pt-1.5 ${TERTIARY_TEXT}`}>No quota sources</div>;
  }
  const providers = [...new Set(report.quotas.map((quota) => quota.provider))];
  return providers.map((provider, index) => {
    const sources = report.quotas.filter((quota) => quota.provider === provider);
    const okCount = sources.filter((quota) => quota.status === "ok").length;
    return (
      <section
        key={provider}
        className={index > 0 ? "mt-2.5" : undefined}
        data-testid={`usage-group-${provider}`}
      >
        <div
          className={`flex items-center gap-2 px-[13px] pb-0.5 pt-2 font-bold uppercase tracking-label ${PRIMARY_TEXT}`}
        >
          <AgentLogoIcon provider={provider} />
          <span>{PROVIDER_NAMES[provider]}</span>
          <span className={`ml-auto font-normal tracking-normal tabular-nums ${TERTIARY_TEXT}`}>
            {okCount}/{sources.length}
          </span>
        </div>
        {sources.map((quota) => (
          <QuotaSource
            key={`${quota.provider}/${quota.source}`}
            quota={quota}
            target={quota.status === "error" ? signInTarget(quota, accounts.data?.accounts) : null}
            onRetry={onRetry}
            onSignIn={onSignIn}
          />
        ))}
      </section>
    );
  });
}

const CELL = "py-[5px] pr-[13px] text-right tabular-nums";
const HEAD_CELL =
  "border-b border-[var(--color-border-default)] py-1 pr-[13px] text-right text-label font-bold uppercase tracking-meta text-[var(--color-text-tertiary)]";
const OPTIONAL_COL = "hidden sm:table-cell";

function optionalCount(value: number | undefined): ReactNode {
  return value === undefined ? (
    <span className={`font-normal ${TERTIARY_TEXT}`}>—</span>
  ) : (
    formatTokenCount(value, true)
  );
}

function TokenRow({
  label,
  logo,
  model,
  sessionCount,
  totals,
}: {
  label: string;
  logo: QuotaProvider | null;
  model: boolean;
  sessionCount: number;
  totals: TokenUsageTotals;
}) {
  const rowClass = `border-b border-[var(--color-border-subtle)] ${
    model ? SECONDARY_TEXT : `font-bold ${PRIMARY_TEXT}`
  }`;
  return (
    <tr className={rowClass}>
      <td className={`py-[5px] pr-[13px] text-left ${model ? "pl-[35px]" : "pl-[13px]"}`}>
        <span className="inline-flex items-center gap-1.5">
          {logo ? <AgentLogoIcon provider={logo} /> : null}
          {label}
        </span>
      </td>
      <td className={CELL}>{sessionCount}</td>
      <td className={CELL}>{formatTokenCount(totals.inputTokens, true)}</td>
      <td className={CELL}>{formatTokenCount(totals.outputTokens, true)}</td>
      <td className={`${CELL} ${OPTIONAL_COL}`}>{optionalCount(totals.cacheReadInputTokens)}</td>
      <td className={`${CELL} ${OPTIONAL_COL}`}>{optionalCount(totals.cacheWriteInputTokens)}</td>
      <td className={`${CELL} ${OPTIONAL_COL}`}>{optionalCount(totals.reasoningOutputTokens)}</td>
      <td className={CELL}>{formatTokenCount(totals.totalTokens, true)}</td>
    </tr>
  );
}

function ProviderRows({ provider }: { provider: ProviderTokenUsage }) {
  const logo =
    provider.provider === "claude" || provider.provider === "codex" ? provider.provider : null;
  return (
    <>
      <TokenRow
        label={PROVIDER_NAMES[provider.provider]}
        logo={logo}
        model={false}
        sessionCount={provider.sessionCount}
        totals={provider.totals}
      />
      {provider.byModel.map((entry) => (
        <TokenRow
          key={entry.model ?? "default"}
          label={entry.model ?? "default"}
          logo={null}
          model
          sessionCount={entry.sessionCount}
          totals={entry.totals}
        />
      ))}
    </>
  );
}

function TokenTable({ summary }: { summary: TokenUsageWindowSummary | undefined }) {
  if (!summary || summary.byProvider.length === 0) {
    return (
      // PENDING A7: undrawn empty state keeps today's copy.
      <div className={`px-[13px] py-5 text-center ${SECONDARY_TEXT}`}>
        No sessions in this window
      </div>
    );
  }
  return (
    <table className="w-full border-collapse">
      <thead>
        <tr>
          <th className={`${HEAD_CELL} pl-[13px] !text-left`}>Model</th>
          <th className={HEAD_CELL}>Sess</th>
          <th className={HEAD_CELL}>Input</th>
          <th className={HEAD_CELL}>Output</th>
          <th className={`${HEAD_CELL} ${OPTIONAL_COL}`}>Cache read</th>
          <th className={`${HEAD_CELL} ${OPTIONAL_COL}`}>Cache write</th>
          <th className={`${HEAD_CELL} ${OPTIONAL_COL}`}>Reasoning</th>
          <th className={HEAD_CELL}>Total</th>
        </tr>
      </thead>
      <tbody>
        {summary.byProvider.map((provider) => (
          <ProviderRows key={provider.provider} provider={provider} />
        ))}
      </tbody>
    </table>
  );
}

function StatsTab({ report }: { report: UsageReport }) {
  const [tokenWindow, setTokenWindow] = useState<TokenUsageWindow>("today");
  const summary = report.tokens.find((entry) => entry.window === tokenWindow);
  return (
    <>
      <div className="flex items-center gap-2 px-[13px] pb-1.5 pt-3">
        <span
          aria-hidden="true"
          className="h-1.5 w-1.5 shrink-0 bg-[var(--color-status-working)]"
        />
        <span className={`font-bold uppercase tracking-label ${SECONDARY_TEXT}`}>Tokens</span>
        <span className="flex-1" />
        <Segmented
          label="Token window"
          options={TOKEN_WINDOWS}
          role="radio"
          size="panel"
          value={tokenWindow}
          onChange={setTokenWindow}
        />
      </div>
      {summary ? (
        <div className={`px-[13px] pb-1.5 ${TERTIARY_TEXT}`}>
          since {formatShortTimestamp(summary.since)}
        </div>
      ) : null}
      <TokenTable summary={summary} />
    </>
  );
}

/** Usage content for the quota slot panel; reads the shared usage cache. */
export function UsagePanel({
  tab,
  tabsId,
  onSignIn,
}: {
  tab: UsageTab;
  /** idPrefix of the Quota/Stats tabs that control this panel. */
  tabsId: string;
  onSignIn: (target: SignInTarget) => void;
}) {
  return (
    <div
      aria-labelledby={segmentedTabId(tabsId, tab)}
      id={segmentedPanelId(tabsId)}
      role="tabpanel"
    >
      <UsageBody tab={tab} onSignIn={onSignIn} />
    </div>
  );
}

function UsageBody({ tab, onSignIn }: { tab: UsageTab; onSignIn: (target: SignInTarget) => void }) {
  const usage = useUsageReport();
  const retry = () => void usage.refetch();
  if (!usage.data) {
    if (!usage.isError) return <CenteredLoader className="py-6" label="Loading usage" />;
    return (
      <div className="px-[13px] py-4">
        <div
          className={`${ALERT_BOX_CLASS} flex items-center justify-between gap-3 py-2 pl-2.5 pr-2`}
          role="alert"
        >
          <b className="font-bold">Could not load usage</b>
          <button
            aria-busy={usage.isFetching || undefined}
            className={`${ALERT_RETRY_CLASS} ${TOUCH_BUTTON_CLASS}`}
            disabled={usage.isFetching}
            type="button"
            onClick={retry}
          >
            Retry
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="pb-2">
      {tab === "quota" ? (
        <QuotaTab report={usage.data} onRetry={retry} onSignIn={onSignIn} />
      ) : (
        <StatsTab report={usage.data} />
      )}
    </div>
  );
}
