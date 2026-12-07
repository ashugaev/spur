import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  CACHE_TTL_MS,
  MAX_RETRY_AFTER_S,
  parseClaudeUsage,
  parseCodexUsage,
  type QuotaWindow,
} from "./usage-report.js";

/** One account's usage read as the companion reports it; the body is the provider answer on 2xx. */
export interface UsageEntry {
  accountId: string;
  status: "ok" | "error";
  httpStatus?: number | undefined;
  retryAfterSeconds?: number | undefined;
  body?: string | undefined;
}

export interface AuthQuotaSummary {
  /** Smallest remaining percent over all windows. */
  leftPercent: number;
  /** Reset time of the window that sets leftPercent. */
  resetsAt: string | null;
  windows: QuotaWindow[];
  fetchedAt: string;
}

export interface AuthQuotaAccount {
  id: string;
  provider: "claude" | "codex";
  status: string;
  credential?: "oauth" | "api_key";
  /** The companion holds an active quota cooldown for the account. */
  limited?: boolean;
}

/** One account's answer to a gate check: cached or fresh quota and the start of its last successful read. */
export interface AuthQuotaCheck {
  quota?: AuthQuotaSummary;
  /** Start of the last read that parsed; a failed, timed-out or still-running read never sets it. */
  readStartedAt?: number;
}

/** A gate reads one account at most once per minute. */
export const GATE_MIN_INTERVAL_MS = 60_000;
/** A gate waits at most this long for usage reads; late answers still apply. */
export const GATE_READ_TIMEOUT_MS = 10_000;
/** A quota refusal within this window after an automatic release disputes the release. */
export const QUOTA_RELEASE_DISPUTE_MS = 3_600_000;

const QUOTA_FAILURE_KINDS = [
  "unauthorized",
  "rate_limited",
  "http_error",
  "network_error",
  "unparsable",
] as const;
export type QuotaFailureKind = (typeof QUOTA_FAILURE_KINDS)[number];

function failureKind(answer: UsageEntry | undefined): QuotaFailureKind {
  if (answer?.status === "ok") return "unparsable";
  if (answer?.httpStatus === undefined) return "network_error";
  if (answer.httpStatus === 401 || answer.httpStatus === 403) return "unauthorized";
  return answer.httpStatus === 429 ? "rate_limited" : "http_error";
}

const MAX_SERVED_AGE_MS = MAX_RETRY_AFTER_S * 1000;
const CHUNK = 4;

const windowSchema = z.object({
  label: z.string(),
  usedPercent: z.number(),
  remainingPercent: z.number(),
  resetsAt: z.string().nullable(),
});
const entrySchema = z.object({
  fetchedAt: z.string().optional(),
  quota: z
    .object({
      leftPercent: z.number(),
      resetsAt: z.string().nullable(),
      windows: z.array(windowSchema),
    })
    .optional(),
  nextAt: z.number(),
  failures: z.number().int().nonnegative(),
  error: z.enum(QUOTA_FAILURE_KINDS).optional(),
  /** Last automatic cooldown clear; disputedUntil holds automatic clears after a refusal re-armed it. */
  release: z.object({ clearedAt: z.string(), disputedUntil: z.string().optional() }).optional(),
});
const fileSchema = z.object({ schema: z.literal(1), entries: z.record(z.string(), entrySchema) });
type Entry = z.infer<typeof entrySchema>;

export function quotaWindowExhausted(window: QuotaWindow, now: number): boolean {
  const reset = Date.parse(window.resetsAt ?? "");
  return window.usedPercent >= 100 && !(reset <= now);
}

/** The quota of the window with the least remaining, or undefined when there are no windows. */
export function quotaFromWindows(
  windows: QuotaWindow[],
  now: number,
): Pick<AuthQuotaSummary, "leftPercent" | "resetsAt" | "windows"> | undefined {
  if (windows.length === 0) return undefined;
  let tightest: QuotaWindow | undefined;
  const current = windows.map((window) => {
    if (Date.parse(window.resetsAt ?? "") <= now)
      return { ...window, usedPercent: 0, remainingPercent: 100 };
    if (!tightest || window.remainingPercent < tightest.remainingPercent) tightest = window;
    return window;
  });
  return {
    leftPercent: tightest?.remainingPercent ?? 100,
    resetsAt: tightest?.resetsAt ?? null,
    windows: current,
  };
}

function parseBody(provider: "claude" | "codex", body: string): QuotaWindow[] | null {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return null;
  }
  return provider === "claude" ? parseClaudeUsage(json) : (parseCodexUsage(json)?.windows ?? null);
}

/**
 * Persisted managed-account quota cache. read() never waits on a provider: it returns what is
 * cached and starts at most one background refresh for accounts that are due. check() is the gate
 * read. All provider reads run on one serial chain: the companion allows one usage read at a time.
 */
export class AuthQuota {
  private entries: Record<string, Entry> | undefined;
  private refreshing = false;
  private saveFailing = false;
  private chain: Promise<void> = Promise.resolve();
  /** Steps queued or running on the chain. */
  private queued = 0;
  /** Queued or running read per account id. */
  private readonly pending = new Map<string, Promise<void>>();
  /** Start of the last read attempt per account id, in memory; bounds gate reads. */
  private readonly readStarts = new Map<string, number>();
  /** Start of the last successful read per account id, in memory. */
  private readonly successStarts = new Map<string, number>();

  constructor(
    private readonly options: {
      dataDir: string;
      fetchUsage: (accountIds: string[]) => Promise<UsageEntry[]>;
      now: () => number;
      /** Called once per run of failed writes; the in-memory entries keep holding meanwhile. */
      onSaveError: (error: unknown) => void;
      /**
       * Awaited inside the read chain for a limited account whose fresh read shows every window under
       * 100%. It must not wait on session locks. A rejection is reported through onHeadroomError.
       */
      onHeadroom?: (
        account: AuthQuotaAccount,
        readStartedAt: number,
        resetObservedAt?: number,
      ) => Promise<void>;
      onHeadroomError?: (error: unknown) => void;
    },
  ) {}

  private get path(): string {
    return join(this.options.dataDir, "auth-quota.json");
  }

  private load(): Record<string, Entry> {
    if (this.entries) return this.entries;
    try {
      const parsed = fileSchema.safeParse(JSON.parse(readFileSync(this.path, "utf8")));
      this.entries = parsed.success ? parsed.data.entries : {};
    } catch {
      this.entries = {};
    }
    return this.entries;
  }

  /** Best effort: a failed write never fails a read or a refresh, and is reported once per run of failures. */
  private save(): void {
    try {
      mkdirSync(this.options.dataDir, { recursive: true });
      const temporary = `${this.path}.tmp.${process.pid}.${randomUUID()}`;
      writeFileSync(
        temporary,
        `${JSON.stringify({ schema: 1, entries: this.load() }, null, 2)}\n`,
        { mode: 0o600 },
      );
      renameSync(temporary, this.path);
      chmodSync(this.path, 0o600);
      this.saveFailing = false;
    } catch (error) {
      if (!this.saveFailing) this.options.onSaveError(error);
      this.saveFailing = true;
    }
  }

  /** Cached quota per account id. accounts must be every store account, not a provider subset. */
  read(accounts: AuthQuotaAccount[]): Map<string, AuthQuotaSummary> {
    const now = this.options.now();
    const eligible = new Map(
      accounts
        .filter((account) => account.status === "ready" && account.credential === "oauth")
        .map((account) => [account.id, account]),
    );
    const known = new Set(accounts.map((account) => account.id));
    const loaded = Object.entries(this.load());
    // A non-eligible entry stays only to hold a live dispute; it is never refreshed or served.
    const kept = loaded.filter(
      ([id, entry]) =>
        known.has(id) &&
        (eligible.has(id) ||
          (entry.release?.disputedUntil !== undefined &&
            Date.parse(entry.release.disputedUntil) > now)),
    );
    if (kept.length !== loaded.length) {
      this.entries = Object.fromEntries(kept);
      this.save();
    }
    const entries = this.load();

    const due = [...eligible.values()].filter((account) => {
      const entry = entries[account.id];
      return (!entry || now >= entry.nextAt) && !this.pending.has(account.id);
    });
    if (due.length > 0 && !this.refreshing) {
      this.refreshing = true;
      void this.enqueue(due)
        .catch((error: unknown) => this.options.onSaveError(error))
        .finally(() => {
          this.refreshing = false;
        });
    }

    const served = new Map<string, AuthQuotaSummary>();
    for (const [id, entry] of Object.entries(entries)) {
      if (!eligible.has(id)) continue;
      const quota = this.served(entry, now);
      if (quota) served.set(id, quota);
    }
    return served;
  }

  private served(entry: Entry | undefined, now: number): AuthQuotaSummary | undefined {
    if (!entry?.quota || !entry.fetchedAt) return undefined;
    if (!(now - Date.parse(entry.fetchedAt) <= MAX_SERVED_AGE_MS)) return undefined;
    const quota = quotaFromWindows(entry.quota.windows, now);
    return quota ? { ...quota, fetchedAt: entry.fetchedAt } : undefined;
  }

  /** Successful, current usage from the cache without triggering a refresh. */
  peek(id: string): AuthQuotaSummary | undefined {
    const now = this.options.now();
    const entry = this.load()[id];
    if (
      !entry?.fetchedAt ||
      entry.failures > 0 ||
      !(now - Date.parse(entry.fetchedAt) <= CACHE_TTL_MS)
    )
      return undefined;
    return this.served(entry, now);
  }

  /**
   * Gate read. An account is read when its last read started over a minute ago and no failure
   * backoff holds it; a queued or running read is joined. Waits at most timeoutMs.
   */
  async check(
    accounts: AuthQuotaAccount[],
    timeoutMs = GATE_READ_TIMEOUT_MS,
  ): Promise<Map<string, AuthQuotaCheck>> {
    const now = this.options.now();
    const entries = this.load();
    const waits: Promise<void>[] = [];
    const due: AuthQuotaAccount[] = [];
    for (const account of accounts) {
      if (account.status !== "ready" || account.credential !== "oauth") continue;
      const queued = this.pending.get(account.id);
      if (queued) {
        waits.push(queued);
        continue;
      }
      const entry = entries[account.id];
      const started = this.readStarts.get(account.id);
      const recent = started !== undefined && now - started < GATE_MIN_INTERVAL_MS;
      const backoff = entry !== undefined && entry.failures > 0 && now < entry.nextAt;
      if (!recent && !backoff) due.push(account);
    }
    if (due.length > 0) {
      waits.push(this.enqueue(due).catch((error: unknown) => this.options.onSaveError(error)));
    }
    if (waits.length > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.all(waits),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
          timer.unref();
        }),
      ]);
      clearTimeout(timer);
    }
    const result = new Map<string, AuthQuotaCheck>();
    const at = this.options.now();
    for (const account of accounts) {
      const quota = this.served(this.load()[account.id], at);
      const readStartedAt = this.successStarts.get(account.id);
      result.set(account.id, {
        ...(quota ? { quota } : {}),
        ...(readStartedAt !== undefined ? { readStartedAt } : {}),
      });
    }
    return result;
  }

  /**
   * Updates the account's release record from its cooldown and reports whether automatic clears
   * are held. A refusal after an automatic clear holds them until that cooldown ends.
   */
  releaseHeld(
    id: string,
    cooldown: { cooldownUntil?: string | undefined; cooldownSince?: string | undefined },
  ): boolean {
    const entry = this.load()[id];
    const release = entry?.release;
    if (!entry || !release) return false;
    const now = this.options.now();
    const clearedAt = Date.parse(release.clearedAt);
    if (release.disputedUntil !== undefined && Date.parse(release.disputedUntil) <= now) {
      delete entry.release;
      this.save();
      return false;
    }
    const since = cooldown.cooldownSince ? Date.parse(cooldown.cooldownSince) : undefined;
    if (since !== undefined && since > clearedAt && cooldown.cooldownUntil) {
      if (since - clearedAt <= QUOTA_RELEASE_DISPUTE_MS) {
        const until = Date.parse(cooldown.cooldownUntil);
        const held = release.disputedUntil ? Date.parse(release.disputedUntil) : 0;
        if (until > held) {
          release.disputedUntil = new Date(until).toISOString();
          this.save();
        }
      } else if (release.disputedUntil === undefined) {
        // A refusal long after the clear opens a new episode.
        delete entry.release;
        this.save();
        return false;
      }
    }
    return release.disputedUntil !== undefined && Date.parse(release.disputedUntil) > now;
  }

  /** Records an automatic cooldown clear of the account. */
  recordRelease(id: string): void {
    const entry = this.load()[id];
    if (!entry) return;
    entry.release = { clearedAt: new Date(this.options.now()).toISOString() };
    this.save();
  }

  /** A human clear or override ends the account's release history. */
  dropRelease(id: string): void {
    const entry = this.load()[id];
    if (!entry?.release) return;
    delete entry.release;
    this.save();
  }

  /** Kind of each account's last failed refresh; absent once a refresh succeeds. Call after read(), which prunes. */
  lastErrors(): Map<string, QuotaFailureKind> {
    const errors = new Map<string, QuotaFailureKind>();
    for (const [id, entry] of Object.entries(this.load())) {
      if (entry.error) errors.set(id, entry.error);
    }
    return errors;
  }

  /** Queues reads of the accounts on the serial chain; resolves when they are applied. */
  private enqueue(accounts: AuthQuotaAccount[]): Promise<void> {
    // An idle chain starts the read at once, so the provider call begins in the caller's turn.
    const step =
      this.queued === 0 ? this.refresh(accounts) : this.chain.then(() => this.refresh(accounts));
    this.queued += 1;
    this.chain = step.catch(() => undefined);
    for (const account of accounts) this.pending.set(account.id, step);
    void step
      .catch(() => undefined)
      .finally(() => {
        this.queued -= 1;
        for (const account of accounts) {
          if (this.pending.get(account.id) === step) this.pending.delete(account.id);
        }
      });
    return step;
  }

  private async refresh(due: AuthQuotaAccount[]): Promise<void> {
    for (let index = 0; index < due.length; index += CHUNK) {
      const chunk = due.slice(index, index + CHUNK);
      let answers: UsageEntry[] | undefined;
      const readStartedAt = this.options.now();
      for (const account of chunk) this.readStarts.set(account.id, readStartedAt);
      try {
        answers = await this.options.fetchUsage(chunk.map((account) => account.id));
      } catch {
        // A rejected call counts as one error for every requested id.
      }
      const appliedAt = this.options.now();
      const headroom: { account: AuthQuotaAccount; resetObservedAt?: number }[] = [];
      for (const account of chunk) {
        const previous = this.load()[account.id];
        const outcome = this.apply(
          account,
          answers?.find((answer) => answer.accountId === account.id),
          appliedAt,
        );
        if (outcome === "failed") continue;
        this.successStarts.set(account.id, readStartedAt);
        if (outcome !== "headroom") continue;
        const windows = this.load()[account.id]?.quota?.windows ?? [];
        let resetObservedAt = -Infinity;
        for (const window of windows) {
          const reset = Date.parse(window.resetsAt ?? "");
          if (reset <= appliedAt) resetObservedAt = Math.max(resetObservedAt, reset);
          const old = previous?.quota?.windows.find(
            (candidate) => candidate.label === window.label,
          );
          if (old) {
            const oldFetchedAt = Date.parse(previous?.fetchedAt ?? "");
            const oldReset = Date.parse(old.resetsAt ?? "");
            if (oldFetchedAt < oldReset && oldReset <= appliedAt && oldReset < reset) {
              resetObservedAt = Math.max(resetObservedAt, oldReset);
            } else if (
              !(reset <= appliedAt) &&
              !(oldReset <= appliedAt) &&
              quotaWindowExhausted(old, oldFetchedAt)
            ) {
              resetObservedAt = Math.max(resetObservedAt, readStartedAt);
            }
          }
        }
        headroom.push({
          account,
          ...(Number.isFinite(resetObservedAt) ? { resetObservedAt } : {}),
        });
      }
      this.save();
      for (const { account, resetObservedAt } of headroom) {
        if (!account.limited || !this.options.onHeadroom) continue;
        try {
          await this.options.onHeadroom(account, readStartedAt, resetObservedAt);
        } catch (error) {
          this.options.onHeadroomError?.(error);
        }
      }
    }
  }

  /** Applies one answer: headroom when parsed with every window under 100% used, else ok or failed. */
  private apply(
    account: AuthQuotaAccount,
    answer: UsageEntry | undefined,
    now: number,
  ): "headroom" | "ok" | "failed" {
    const entries = this.load();
    const previous = entries[account.id];
    const release = previous?.release ? { release: previous.release } : {};
    if (answer?.status === "ok" && answer.body !== undefined) {
      const windows = parseBody(account.provider, answer.body);
      if (windows) {
        const quota = quotaFromWindows(windows, now);
        entries[account.id] = {
          fetchedAt: new Date(now).toISOString(),
          ...(quota ? { quota } : {}),
          nextAt: now + CACHE_TTL_MS,
          failures: 0,
          ...release,
        };
        return quota && quota.leftPercent > 0 ? "headroom" : "ok";
      }
    }
    const failures = (previous?.failures ?? 0) + 1;
    const holdSeconds = Math.min(
      MAX_RETRY_AFTER_S,
      Math.max(answer?.retryAfterSeconds ?? 0, (CACHE_TTL_MS / 1000) * 2 ** (failures - 1)),
    );
    const keepQuota = answer?.httpStatus === 429 && previous?.quota !== undefined;
    entries[account.id] = {
      ...(keepQuota ? { fetchedAt: previous.fetchedAt, quota: previous.quota } : {}),
      nextAt: now + holdSeconds * 1000,
      failures,
      error: failureKind(answer),
      ...release,
    };
    return "failed";
  }
}
