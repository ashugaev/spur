"use client";

import { type MutableRefObject, useEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { CheckIcon } from "@/components/icons/CheckIcon";
import { AgentLogoIcon } from "@/components/icons/AgentLogoIcon";
import { Spinner } from "@/components/icons/Spinner";
import { TrashIcon } from "@/components/icons/TrashIcon";
import type { SignInTarget } from "@/components/AuthSignInFlow";
import { BusyContent } from "@/components/BusyContent";
import { CenteredLoader } from "@/components/CenteredLoader";
import {
  ALERT_BOX_CLASS,
  ALERT_RETRY_CLASS,
  PANEL_BUTTON_WEIGHT_CLASS,
  TOUCH_BUTTON_CLASS,
} from "@/components/FooterPanel";
import {
  CHECKBOX_CLASS,
  DANGER_BUTTON_CLASS,
  FOCUS_RING_CLASS,
  PRIMARY_BUTTON_CLASS,
  SECONDARY_BUTTON_CLASS,
} from "@/design/classes";
import {
  AUTH_ACCOUNTS_QUERY_KEY,
  AUTH_PROVIDERS,
  accountLines,
  authProviderName,
  postAuthJson,
  quotaText,
  useAuthAccounts,
} from "@/lib/auth-accounts";
import type { AuthAccountSummary, AuthPool, AuthProvider } from "@/lib/types";

const INDENT_CLASS = "pl-[35px] pr-[13px]";
// Board 05 draws every Accounts button at weight 400.
const TOUCH_BUTTON = `${PANEL_BUTTON_WEIGHT_CLASS} ${TOUCH_BUTTON_CLASS}`;

type SignInRequest = Extract<SignInTarget, { kind: "account" }>;

const SECTION_DOT: Record<"attention" | "ready" | "neutral", string> = {
  attention: "var(--color-status-attention)",
  ready: "var(--color-status-ready)",
  neutral: "var(--color-text-tertiary)",
};

function ProviderSection({
  provider,
  accounts,
  pool,
  onSignIn,
  focusHandoff,
}: {
  provider: AuthProvider;
  accounts: AuthAccountSummary[];
  pool: AuthPool | undefined;
  onSignIn: (request: SignInRequest) => void;
  /** Set while this section moves focus itself, so the unmounting element's blur never closes the popover. */
  focusHandoff: MutableRefObject<boolean>;
}) {
  const queryClient = useQueryClient();
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const trashRefs = useRef(new Map<string, HTMLButtonElement>());
  const restoreTrashId = useRef<string | null>(null);
  // Focus enters the confirm row when it opens and returns to the row's trash button when cancelled.
  const swapRow = (confirmId: string | null) => {
    focusHandoff.current = true;
    setConfirmRemoveId(confirmId);
    window.setTimeout(() => {
      focusHandoff.current = false;
    }, 0);
  };
  useEffect(() => {
    if (confirmRemoveId) {
      cancelRef.current?.focus();
    } else if (restoreTrashId.current) {
      trashRefs.current.get(restoreTrashId.current)?.focus();
      restoreTrashId.current = null;
    }
  }, [confirmRemoveId]);
  const addRef = useRef<HTMLButtonElement | null>(null);
  const pendingRemoval = useRef<{ id: string; focusId: string | null } | null>(null);
  // A removed row hands focus to the next row's trash button, else the Add button.
  useEffect(() => {
    const pending = pendingRemoval.current;
    if (!pending || accounts.some((account) => account.id === pending.id)) return;
    pendingRemoval.current = null;
    const next = pending.focusId ? trashRefs.current.get(pending.focusId) : undefined;
    (next ?? addRef.current)?.focus();
    // Focus has moved: release now so a real outside blur during the rest of the refetch closes the popover.
    focusHandoff.current = false;
  }, [accounts]);
  // One error per section: each action clears it on start, sets it on failure.
  const [lastError, setLastError] = useState<string | null>(null);
  const name = authProviderName(provider);
  const refresh = () => queryClient.invalidateQueries({ queryKey: AUTH_ACCOUNTS_QUERY_KEY });
  const errorHandlers = {
    onMutate: () => setLastError(null),
    onError: (error: Error) => setLastError(error.message),
  };

  const poolMutation = useMutation<
    unknown,
    Error,
    { defaultAccountId: string | null } | { autoRotate: boolean }
  >({
    mutationFn: (update) =>
      postAuthJson(
        `/api/auth-pools/${provider}`,
        "PATCH",
        update,
        `Failed to update ${name} rotation`,
      ),
    ...errorHandlers,
    onSettled: () => void refresh(),
  });

  const removeMutation = useMutation<unknown, Error, string>({
    mutationFn: (id) =>
      postAuthJson(
        `/api/auth-accounts/${encodeURIComponent(id)}`,
        "DELETE",
        undefined,
        `Failed to remove ${name} account`,
      ),
    ...errorHandlers,
    onSettled: (_data, error, id) => {
      if (error) {
        restoreTrashId.current = id;
        swapRow(null);
        void refresh();
        return;
      }
      // The row unmounts when the refetch lands: hold the blur guard until focus has moved on.
      const index = accounts.findIndex((account) => account.id === id);
      pendingRemoval.current = { id, focusId: accounts[index + 1]?.id ?? null };
      focusHandoff.current = true;
      setConfirmRemoveId(null);
      void refresh().finally(() => {
        window.setTimeout(() => {
          focusHandoff.current = false;
        }, 50);
      });
    },
  });

  const clearLimitMutation = useMutation<unknown, Error, string>({
    mutationFn: (id) =>
      postAuthJson(
        `/api/auth-accounts/${encodeURIComponent(id)}/clear-limit`,
        "POST",
        {},
        `Failed to clear ${name} usage limit`,
      ),
    ...errorHandlers,
    onSettled: () => void refresh(),
  });

  const addMutation = useMutation<{ id: string; createdAt: string }, Error>({
    mutationFn: async () => {
      const result = (await postAuthJson(
        "/api/auth-accounts",
        "POST",
        { provider },
        `Failed to add ${name} account`,
      )) as { account?: { id?: unknown; createdAt?: unknown } };
      const { id, createdAt } = result.account ?? {};
      if (typeof id !== "string" || typeof createdAt !== "string") {
        throw new Error(`Failed to add ${name} account`);
      }
      return { id, createdAt };
    },
    ...errorHandlers,
    onSuccess: ({ id, createdAt }) =>
      onSignIn({
        kind: "account",
        isNew: true,
        account: { id, provider, displayName: `New ${name} account`, createdAt },
      }),
    onSettled: () => void refresh(),
  });

  const defaultId = pool?.defaultAccountId ?? null;
  const rotating = poolMutation.isPending && "autoRotate" in (poolMutation.variables ?? {});
  const busy =
    poolMutation.isPending ||
    removeMutation.isPending ||
    addMutation.isPending ||
    clearLimitMutation.isPending;
  const clearingId = clearLimitMutation.isPending ? clearLimitMutation.variables : null;
  const dot =
    accounts.length === 0
      ? "neutral"
      : accounts.some((account) => account.status !== "ready")
        ? "attention"
        : "ready";

  return (
    <section className="flex flex-col" data-testid={`auth-section-${provider}`}>
      <div className="flex items-center gap-2 px-[13px] pb-1.5 pt-3">
        <span
          aria-hidden="true"
          className="h-1.5 w-1.5 shrink-0"
          data-level={dot}
          data-testid={`auth-section-dot-${provider}`}
          style={{ background: SECTION_DOT[dot] }}
        />
        <AgentLogoIcon
          className="h-3.5 w-3.5 text-[var(--color-text-primary)]"
          provider={provider}
        />
        <span className="font-bold uppercase tracking-label text-[var(--color-text-secondary)]">
          {name}
        </span>
        <span className="flex-1 border-t border-[var(--color-border-default)]" />
        <label
          className="inline-flex items-center gap-1.5 whitespace-nowrap text-[var(--color-text-secondary)]"
          title="Switch to the next account when this one hits its limit"
        >
          <input
            aria-busy={rotating || undefined}
            aria-label={`Auto-rotate ${name} accounts`}
            checked={pool?.autoRotate ?? false}
            className={CHECKBOX_CLASS}
            disabled={busy}
            type="checkbox"
            onChange={(event) => poolMutation.mutate({ autoRotate: event.target.checked })}
          />
          Auto-rotate
          {rotating ? <Spinner className="h-3 w-3" strokeWidth={1.5} /> : null}
        </label>
      </div>
      {accounts.length === 0 ? (
        <div className={`py-1.5 ${INDENT_CLASS} text-[var(--color-text-tertiary)]`}>
          No {name} accounts.
        </div>
      ) : (
        <ul className="flex flex-col">
          {accounts.map((account) => {
            const lines = accountLines(account);
            const quota = quotaText(account);
            const inUse = account.id === defaultId && account.status === "ready";
            const confirming = confirmRemoveId === account.id;
            const removing = removeMutation.isPending && removeMutation.variables === account.id;
            if (confirming) {
              return (
                <li
                  key={account.id}
                  className={`flex items-center justify-between gap-2 bg-[var(--color-hover-overlay)] py-1.5 ${INDENT_CLASS}`}
                  data-testid={`auth-account-${account.id}`}
                >
                  <span aria-label="Confirm remove" className="flex min-w-0 flex-col" role="group">
                    <b
                      className="truncate text-[var(--color-text-primary)]"
                      title={account.displayName}
                    >
                      Remove {account.displayName}?
                    </b>
                    <span className="text-[var(--color-text-secondary)]">
                      Its sign-in is deleted from Spur.
                    </span>
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5">
                    <button
                      ref={cancelRef}
                      className={`${SECONDARY_BUTTON_CLASS} ${TOUCH_BUTTON}`}
                      disabled={removing}
                      type="button"
                      onClick={() => {
                        restoreTrashId.current = account.id;
                        swapRow(null);
                      }}
                    >
                      Cancel
                    </button>
                    <button
                      aria-busy={removing || undefined}
                      aria-label={removing ? "Removing account" : undefined}
                      className={`${DANGER_BUTTON_CLASS} ${TOUCH_BUTTON}`}
                      disabled={busy}
                      type="button"
                      onClick={() => removeMutation.mutate(account.id)}
                    >
                      <BusyContent busy={removing}>Remove</BusyContent>
                    </button>
                  </span>
                </li>
              );
            }
            return (
              <li
                key={account.id}
                className={`grid grid-cols-[minmax(0,1fr)_auto_28px] items-start gap-x-2 pb-2 pt-1.5 ${INDENT_CLASS}`}
                data-testid={`auth-account-${account.id}`}
              >
                <span className="flex min-w-0 flex-col">
                  <span
                    className={`truncate ${
                      account.identity
                        ? "font-bold text-[var(--color-text-primary)]"
                        : "text-[var(--color-text-secondary)]"
                    }`}
                    title={lines.primary}
                  >
                    {lines.primary}
                  </span>
                  {lines.secondary || quota ? (
                    <span
                      className="flex min-w-0 items-baseline gap-1 text-[var(--color-text-secondary)]"
                      data-testid={`auth-account-meta-${account.id}`}
                    >
                      {lines.secondary ? (
                        <span className="truncate" title={lines.secondary}>
                          {lines.secondary}
                        </span>
                      ) : null}
                      {quota ? (
                        <>
                          {lines.secondary ? <span aria-hidden="true">·</span> : null}
                          <span
                            className={`shrink-0 whitespace-nowrap ${
                              account.limited || quota.limited
                                ? "text-[var(--color-status-attention)]"
                                : ""
                            }`}
                            data-testid={`auth-account-quota-${account.id}`}
                            title={
                              [quota.resets, quota.title].filter(Boolean).join("\n") || undefined
                            }
                          >
                            {quota.left}
                          </span>
                        </>
                      ) : null}
                      {account.limited ? (
                        <>
                          <span aria-hidden="true">·</span>
                          <button
                            aria-busy={clearingId === account.id || undefined}
                            aria-label={`Clear usage limit of ${account.displayName}`}
                            className={`shrink-0 whitespace-nowrap text-[var(--color-accent)] underline-offset-2 hover:underline focus-visible:underline disabled:cursor-not-allowed disabled:opacity-50 ${FOCUS_RING_CLASS}`}
                            disabled={busy}
                            type="button"
                            onClick={() => clearLimitMutation.mutate(account.id)}
                          >
                            <BusyContent busy={clearingId === account.id}>Clear limit</BusyContent>
                          </button>
                        </>
                      ) : null}
                    </span>
                  ) : null}
                </span>
                <span className="flex min-h-6 items-center justify-end">
                  {account.status !== "ready" ? (
                    <button
                      aria-label={`Sign in ${account.displayName}`}
                      className={`${PRIMARY_BUTTON_CLASS} ${TOUCH_BUTTON}`}
                      disabled={busy}
                      type="button"
                      onClick={() => onSignIn({ kind: "account", account })}
                    >
                      Sign in
                    </button>
                  ) : inUse ? (
                    <span
                      aria-label="In use"
                      className="inline-flex items-center gap-1.5 text-label font-bold uppercase tracking-meta text-[var(--color-text-primary)]"
                      role="img"
                      title="In use: new and Auto sessions run on this account"
                    >
                      <CheckIcon className="h-3 w-3" />
                      In use
                    </span>
                  ) : (
                    <button
                      aria-label={`Switch ${name} to ${account.displayName}`}
                      className={`${SECONDARY_BUTTON_CLASS} ${TOUCH_BUTTON}`}
                      disabled={busy}
                      type="button"
                      onClick={() => poolMutation.mutate({ defaultAccountId: account.id })}
                    >
                      Switch
                    </button>
                  )}
                </span>
                <button
                  ref={(element) => {
                    if (element) trashRefs.current.set(account.id, element);
                    else trashRefs.current.delete(account.id);
                  }}
                  aria-label={`Remove ${account.displayName}`}
                  className={`inline-flex h-6 w-7 items-center justify-center text-[var(--color-text-secondary)] transition-colors hover:text-[var(--color-text-primary)] disabled:cursor-not-allowed disabled:opacity-50 ${FOCUS_RING_CLASS}`}
                  disabled={busy}
                  title="Remove"
                  type="button"
                  onClick={() => swapRow(account.id)}
                >
                  <TrashIcon className="h-3 w-3" />
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {lastError ? (
        <div className={`${ALERT_BOX_CLASS} py-1.5 ${INDENT_CLASS}`} role="alert">
          {lastError}
        </div>
      ) : null}
      <button
        ref={addRef}
        aria-busy={addMutation.isPending || undefined}
        className={`self-start pb-1 pt-1.5 ${INDENT_CLASS} uppercase text-[var(--color-text-secondary)] transition-colors hover:text-[var(--color-text-primary)] focus-visible:text-[var(--color-text-primary)] ${FOCUS_RING_CLASS} disabled:cursor-not-allowed disabled:opacity-50`}
        data-testid={`add-account-${provider}`}
        disabled={busy}
        type="button"
        onClick={() => addMutation.mutate()}
      >
        + Add {name} account
      </button>
    </section>
  );
}

/**
 * Accounts panel content: every managed provider account and its global pool.
 * The owner renders the sign-in flow outside the panel and guards its blur with focusHandoff.
 */
export function AuthAccountsPanel({
  onSignIn,
  focusHandoff,
}: {
  onSignIn: (request: SignInRequest) => void;
  /** Set while a section moves focus itself, so the unmounting element's blur never closes the panel. */
  focusHandoff: MutableRefObject<boolean>;
}) {
  const accountsQuery = useAuthAccounts();

  if (accountsQuery.isPending) {
    return (
      <div data-testid="auth-accounts-loading">
        <CenteredLoader className="py-6" label="Loading accounts" />
      </div>
    );
  }
  if (accountsQuery.isError) {
    return (
      <div className="px-[13px] py-4">
        <div
          className={`${ALERT_BOX_CLASS} flex items-center justify-between gap-3 py-2 pl-2.5 pr-2`}
          role="alert"
        >
          <b className="min-w-0 font-bold">{accountsQuery.error.message}</b>
          <button
            aria-busy={accountsQuery.isFetching || undefined}
            className={`${ALERT_RETRY_CLASS} ${TOUCH_BUTTON}`}
            disabled={accountsQuery.isFetching}
            type="button"
            onClick={() => void accountsQuery.refetch()}
          >
            <BusyContent busy={accountsQuery.isFetching}>Retry</BusyContent>
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="flex flex-col pb-2">
      {AUTH_PROVIDERS.map((provider) => (
        <ProviderSection
          key={provider}
          focusHandoff={focusHandoff}
          accounts={accountsQuery.data.accounts.filter((account) => account.provider === provider)}
          pool={accountsQuery.data.pools[provider]}
          provider={provider}
          onSignIn={onSignIn}
        />
      ))}
    </div>
  );
}
