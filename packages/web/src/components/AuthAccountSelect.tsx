"use client";

import { INPUT_CLASS } from "@/design/classes";
import type { AgentName } from "@/lib/agents";
import { autoAccount, isAuthProvider, useAuthAccounts } from "@/lib/auth-accounts";

interface AuthAccountSelectProps {
  agent: AgentName;
  /** `null` is Auto. */
  value: string | null;
  onChange: (next: string | null) => void;
}

const SELECT_CLASS = `min-w-24 flex-1 ${INPUT_CLASS}`;

/**
 * Spawn-time account picker. Loading and load failure render a disabled
 * placeholder; a loaded agent with no identified accounts renders nothing.
 */
export function AuthAccountSelect({ agent, value, onChange }: AuthAccountSelectProps) {
  const managed = isAuthProvider(agent);
  const query = useAuthAccounts(managed);
  if (!managed) return null;
  if (query.isPending || query.isError) {
    return (
      <label className="flex min-w-0 flex-col gap-1 text-label text-[var(--color-text-secondary)]">
        <span className="font-bold uppercase">Account</span>
        <select
          aria-busy={query.isPending || undefined}
          aria-label="Spawn account"
          className={SELECT_CLASS}
          disabled
          value=""
        >
          <option value="">{query.isError ? "Account · unavailable" : "Account"}</option>
        </select>
      </label>
    );
  }
  const providerAccounts = query.data.accounts.filter((account) => account.provider === agent);
  const accounts = providerAccounts.filter((account) => account.identity !== undefined);
  if (accounts.length === 0) return null;
  const auto = autoAccount(providerAccounts, query.data.pools[agent]);

  return (
    <label className="flex min-w-0 flex-col gap-1 text-label text-[var(--color-text-secondary)]">
      <span className="font-bold uppercase">Account</span>
      <select
        aria-label="Spawn account"
        className={SELECT_CLASS}
        onChange={(event) => onChange(event.target.value || null)}
        value={value ?? ""}
      >
        <option value="">
          {auto ? `Account · Auto (now ${auto.displayName})` : "Account · Auto"}
        </option>
        {accounts.map((account) => (
          <option disabled={!account.authenticated} key={account.id} value={account.id}>
            {`Account · ${account.displayName}${account.authenticated ? "" : " — signed out"}`}
          </option>
        ))}
      </select>
    </label>
  );
}
