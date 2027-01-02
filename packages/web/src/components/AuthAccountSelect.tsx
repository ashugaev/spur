"use client";

import { useId, useRef, type KeyboardEvent } from "react";
import { CheckIcon } from "@/components/icons/CheckIcon";
import { DeskAgentMark, SessionHeaderIcon } from "@/components/icons/SessionHeaderIcons";
import { Spinner } from "@/components/icons/Spinner";
import { FOCUS_RING_CLASS } from "@/design/classes";
import { AGENT_OPTIONS, type AgentName } from "@/lib/agents";
import { autoAccount, isAuthProvider, quotaText, useAuthAccounts } from "@/lib/auth-accounts";
import { cn } from "@/lib/cn";
import { HOST_AUTH_CHOICE, type SpawnAuthChoice } from "@/lib/spawn-payload";
import type { AuthAccountSummary, AuthAccountsResponse } from "@/lib/types";

const ROW = `flex min-h-11 w-full min-w-0 items-center gap-2 px-3 py-1.5 text-left enabled:hover:bg-[var(--color-hover-overlay)] disabled:opacity-50 sm:min-h-7 sm:pointer-coarse:min-h-10 ${FOCUS_RING_CLASS}`;
const SELECTED = "bg-[var(--color-hover-overlay)] text-[var(--color-text-primary)]";
const META = "text-meta text-[var(--color-text-secondary)]";
const AGENT_LABELS: Record<AgentName, string> = {
  claude: "Claude",
  codex: "Codex",
  cursor: "Cursor",
  opencode: "OpenCode",
};

export function focusNextModelMenuItem(event: KeyboardEvent<HTMLElement>) {
  const { key, target, currentTarget } = event;
  if (
    !(target instanceof HTMLButtonElement) ||
    !["ArrowUp", "ArrowDown", "Home", "End"].includes(key)
  ) {
    return;
  }
  const items = Array.from(
    currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"),
  );
  const index = items.indexOf(target);
  if (index < 0) return;
  const offset = key === "ArrowUp" ? -1 : 1;
  const next =
    key === "Home"
      ? 0
      : key === "End"
        ? items.length - 1
        : (index + offset + items.length) % items.length;
  event.preventDefault();
  items[next]?.focus();
}

export function useSpawnAuthAccounts(
  agent: AgentName,
  open: boolean,
  auth?: { projectId: string },
) {
  const query = useAuthAccounts(Boolean(auth) && (isAuthProvider(agent) || open), {
    pickerProjectId: auth?.projectId,
  });
  const accounts = auth ? query.data : undefined;
  return {
    accounts:
      accounts?.hostIdentities && !auth?.projectId
        ? { accounts: accounts.accounts, pools: accounts.pools }
        : accounts,
    loading: Boolean(auth) && query.isPending,
    unavailable: Boolean(auth) && query.isError,
  };
}

function accountChoices(accounts: AuthAccountsResponse | undefined, agent: AgentName) {
  if (!isAuthProvider(agent)) return { identified: [], automatic: undefined, host: undefined };
  const providerAccounts = accounts?.accounts.filter((account) => account.provider === agent) ?? [];
  return {
    identified: providerAccounts.filter((account) => account.identity !== undefined),
    automatic: autoAccount(providerAccounts, accounts?.pools[agent]),
    host: accounts?.hostIdentities?.[agent],
  };
}

function AccountQuota({ account }: { account?: AuthAccountSummary }) {
  const quota = account ? quotaText(account) : null;
  if (!quota || quota.limited) return null;
  return (
    <span aria-label={quota.left} className={cn(META, "shrink-0")} title={quota.left}>
      {quota.left.replace(/ left$/, "")}
    </span>
  );
}

export function AuthAccountSelect({
  agent,
  choice,
  inheritedAccount,
  accounts,
  loading,
  unavailable,
  expanded,
  onExpand,
  onSelect,
  disabled,
}: {
  agent: AgentName;
  choice: SpawnAuthChoice;
  /** Previous account ID, or null if Respawn can inherit without a known pin. */
  inheritedAccount?: string | null;
  accounts?: AuthAccountsResponse;
  loading: boolean;
  unavailable: boolean;
  expanded: boolean;
  onExpand: (expanded: boolean) => void;
  onSelect: (agent: AgentName, choice: SpawnAuthChoice) => void;
  disabled: boolean;
}) {
  const headerRef = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const selectionId = useId();
  const availableAccounts = unavailable ? undefined : accounts;
  const { identified, automatic, host } = accountChoices(availableAccounts, agent);
  const usesHost = choice === HOST_AUTH_CHOICE;
  const hostUnavailable = usesHost && !host && !loading && !unavailable;
  const inherits = choice === undefined && inheritedAccount !== undefined;
  const accountId = inherits ? inheritedAccount : choice;
  const selected =
    typeof accountId === "string"
      ? identified.find((account) => account.id === accountId)
      : choice === null
        ? automatic
        : undefined;
  const managed = isAuthProvider(agent);
  const unavailablePin = managed && unavailable && typeof accountId === "string";
  const pinnedLabel = unavailablePin
    ? (accounts?.accounts.find((account) => account.id === accountId && account.provider === agent)
        ?.displayName ?? "Pinned account")
    : undefined;
  const selectedLabel =
    pinnedLabel ??
    (usesHost
      ? (host?.email ?? (hostUnavailable ? "System default unavailable" : "System default"))
      : (selected?.displayName ??
        (inherits && managed ? "Use previous account" : AGENT_LABELS[agent])));
  const select = (nextAgent: AgentName, nextChoice: SpawnAuthChoice) => {
    onSelect(nextAgent, nextChoice);
    headerRef.current?.focus();
  };

  return (
    <>
      <button
        aria-controls={expanded ? listId : undefined}
        aria-describedby={expanded ? undefined : selectionId}
        aria-expanded={expanded}
        aria-label="Agent and account"
        className={cn(ROW, "shrink-0 border-b border-[var(--color-border-subtle)]")}
        disabled={disabled}
        onClick={() => onExpand(!expanded)}
        ref={headerRef}
        type="button"
      >
        {expanded ? (
          <span className={cn(META, "min-w-0 flex-1 uppercase")}>Agent · account</span>
        ) : (
          <>
            <DeskAgentMark agent={agent} />
            <span
              className="min-w-0 flex-1 truncate font-bold"
              id={selectionId}
              title={selectedLabel}
            >
              {unavailablePin ? (
                <>
                  <span>{pinnedLabel}</span>
                  <span className={cn(META, "ml-2 font-normal")}>Accounts unavailable</span>
                </>
              ) : managed && unavailable ? (
                "Accounts unavailable"
              ) : (
                selectedLabel
              )}
            </span>
            {managed && loading ? (
              <span aria-label="Loading accounts" role="status">
                <Spinner className="size-3.5" />
              </span>
            ) : (
              <AccountQuota account={selected} />
            )}
          </>
        )}
        <SessionHeaderIcon>
          <path d={expanded ? "m6 15 6-6 6 6" : "m6 9 6 6 6-6"} />
        </SessionHeaderIcon>
      </button>
      {expanded ? (
        <div
          aria-label="Agent and account choices"
          className="min-h-0 overflow-y-auto"
          id={listId}
          onKeyDown={focusNextModelMenuItem}
          role="menu"
        >
          {unavailable ? (
            <div className={cn(META, "px-3 py-1.5")} role="status">
              Accounts unavailable{unavailablePin ? ". Your account stays pinned." : null}
            </div>
          ) : null}
          {hostUnavailable ? (
            <div className={cn(META, "px-3 py-1.5")} role="status">
              System default unavailable. Choose another account.
            </div>
          ) : null}
          {loading ? (
            <div aria-label="Loading accounts" className="px-3 py-1.5" role="status">
              <Spinner className="size-3.5" />
            </div>
          ) : null}
          {AGENT_OPTIONS.map((option) => {
            const label = AGENT_LABELS[option];
            const { identified, host } = accountChoices(availableAccounts, option);
            const current = option === agent;
            const isSelected = current && (choice === null || (choice === undefined && !inherits));
            if (!isAuthProvider(option)) {
              return (
                <button
                  aria-checked={current}
                  className={cn(ROW, current && SELECTED)}
                  disabled={disabled}
                  key={option}
                  onClick={() => select(option, null)}
                  role="menuitemradio"
                  type="button"
                >
                  <DeskAgentMark agent={option} />
                  <span className="min-w-0 flex-1">{label}</span>
                  <span className={META}>No accounts</span>
                  <span className="flex w-3.5 shrink-0 justify-end">
                    {isSelected ? <CheckIcon className="size-3" /> : null}
                  </span>
                </button>
              );
            }
            return (
              <div aria-label={label} key={option} role="group">
                <div
                  aria-hidden="true"
                  className={cn(META, "flex items-center gap-2 px-3 py-1.5 uppercase")}
                >
                  <DeskAgentMark agent={option} />
                  {label}
                </div>
                <div className="mb-1 ml-5 border-l border-[var(--color-border-default)]">
                  {current && inheritedAccount !== undefined ? (
                    <AccountChoice
                      disabled={disabled}
                      label="Use previous account"
                      onClick={() => select(option, undefined)}
                      selected={inherits}
                    />
                  ) : null}
                  <AccountChoice
                    disabled={disabled}
                    label={label}
                    onClick={() => select(option, null)}
                    selected={isSelected}
                    tag="Auto"
                  />
                  {host ? (
                    <AccountChoice
                      disabled={disabled}
                      label={host.email}
                      onClick={() => select(option, HOST_AUTH_CHOICE)}
                      selected={current && usesHost}
                      tag="System default"
                    />
                  ) : null}
                  {identified.map((account) => (
                    <AccountChoice
                      account={account}
                      disabled={disabled || !account.authenticated}
                      key={account.id}
                      label={account.displayName}
                      selected={current && choice === account.id}
                      tag={account.authenticated ? undefined : "Signed out"}
                      onClick={() => select(option, account.id)}
                    />
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      ) : null}
    </>
  );
}

function AccountChoice({
  account,
  label,
  tag,
  selected,
  disabled,
  onClick,
}: {
  account?: AuthAccountSummary;
  label: string;
  tag?: string;
  selected: boolean;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      aria-checked={selected}
      className={cn(ROW, selected && SELECTED)}
      disabled={disabled}
      onClick={onClick}
      role="menuitemradio"
      type="button"
    >
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate font-medium" title={label}>
          {label}
        </span>
        {tag ? <span className={META}>{tag}</span> : null}
      </span>
      <AccountQuota account={account} />
      <span className="flex w-3.5 shrink-0 justify-end">
        {selected ? <CheckIcon className="size-3" /> : null}
      </span>
    </button>
  );
}
