"use client";

import { useId, useRef, type KeyboardEvent } from "react";
import { CheckIcon } from "@/components/icons/CheckIcon";
import { DeskAgentMark, SessionHeaderIcon } from "@/components/icons/SessionHeaderIcons";
import { Spinner } from "@/components/icons/Spinner";
import { FOCUS_RING_CLASS } from "@/design/classes";
import { AGENT_OPTIONS, type AgentName } from "@/lib/agents";
import { autoAccount, isAuthProvider, quotaText, useAuthAccounts } from "@/lib/auth-accounts";
import { cn } from "@/lib/cn";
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
  allowAccountSelection: boolean,
) {
  const query = useAuthAccounts(allowAccountSelection && (isAuthProvider(agent) || open));
  return {
    accounts: allowAccountSelection ? query.data : undefined,
    loading: allowAccountSelection && query.isPending,
    unavailable: allowAccountSelection && query.isError,
  };
}

function accountChoices(accounts: AuthAccountsResponse | undefined, agent: AgentName) {
  if (!isAuthProvider(agent)) return { identified: [], automatic: undefined };
  const providerAccounts = accounts?.accounts.filter((account) => account.provider === agent) ?? [];
  return {
    identified: providerAccounts.filter((account) => account.identity !== undefined),
    automatic: autoAccount(providerAccounts, accounts?.pools[agent]),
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
  accountId,
  accounts,
  loading,
  unavailable,
  expanded,
  onExpand,
  onSelect,
  disabled,
}: {
  agent: AgentName;
  accountId: string | null;
  accounts?: AuthAccountsResponse;
  loading: boolean;
  unavailable: boolean;
  expanded: boolean;
  onExpand: (expanded: boolean) => void;
  onSelect: (agent: AgentName, accountId: string | null) => void;
  disabled: boolean;
}) {
  const headerRef = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const selectionId = useId();
  const availableAccounts = unavailable ? undefined : accounts;
  const { identified, automatic } = accountChoices(availableAccounts, agent);
  const selected =
    accountId === null ? automatic : identified.find((account) => account.id === accountId);
  const managed = isAuthProvider(agent);
  const unavailablePin = managed && unavailable && accountId !== null;
  const pinnedLabel = unavailablePin
    ? (accounts?.accounts.find((account) => account.id === accountId && account.provider === agent)
        ?.displayName ?? "Pinned account")
    : undefined;
  const select = (nextAgent: AgentName, nextAccountId: string | null) => {
    onSelect(nextAgent, nextAccountId);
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
              title={pinnedLabel ?? selected?.displayName}
            >
              {unavailablePin ? (
                <>
                  <span>{pinnedLabel}</span>
                  <span className={cn(META, "ml-2 font-normal")}>Accounts unavailable</span>
                </>
              ) : managed && unavailable ? (
                "Accounts unavailable"
              ) : (
                (selected?.displayName ?? AGENT_LABELS[agent])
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
          {loading ? (
            <div aria-label="Loading accounts" className="px-3 py-1.5" role="status">
              <Spinner className="size-3.5" />
            </div>
          ) : null}
          {AGENT_OPTIONS.map((option) => {
            const label = AGENT_LABELS[option];
            const { identified, automatic } = accountChoices(availableAccounts, option);
            const isSelected = option === agent && accountId === null;
            if (!isAuthProvider(option)) {
              return (
                <button
                  aria-checked={isSelected}
                  className={cn(ROW, isSelected && SELECTED)}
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
                  <AccountChoice
                    account={automatic}
                    disabled={disabled}
                    label={automatic?.displayName ?? label}
                    onClick={() => select(option, null)}
                    selected={isSelected}
                    tag="Default"
                  />
                  {identified.map((account) => (
                    <AccountChoice
                      account={account}
                      disabled={disabled || !account.authenticated}
                      key={account.id}
                      label={account.displayName}
                      selected={option === agent && accountId === account.id}
                      tag={
                        !account.authenticated
                          ? "Signed out"
                          : account.id === automatic?.id
                            ? "Pin account"
                            : undefined
                      }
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
