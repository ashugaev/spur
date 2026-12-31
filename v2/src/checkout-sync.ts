import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CheckoutSkipReason, CheckoutState, CheckoutSyncGit } from "./checkout-sync-git.js";
import type { SpurLogEntry } from "./event-log.js";

const STATE_FILE = "checkout-sync-state.json";
const PUSH_MAX_ATTEMPTS = 3;
const CHANGED_MAX_ABORTS = 3;
const HOLD_RETRY_MS = 24 * 60 * 60 * 1000;
const PUSHED_KEEP = 20;
const SILENT_SKIPS: ReadonlySet<CheckoutSkipReason> = new Set(["index_locked"]);

type HoldReason = "scan_leak" | "scan_error" | "scanner_missing" | "push_failed" | "unstable";

interface RescueRecord {
  key: string;
  ref: string;
  commit: string;
  branch: string;
}

interface PushedRecord extends RescueRecord {
  at: string;
}

interface CheckoutEntry {
  projectId: string;
  lastRunAt: string;
  notified: string[];
  changedAborts: number;
  hold?: { reason: HoldReason; since: string; lastAttemptAt: string };
  pushAttempts: number;
  rescue?: RescueRecord;
  pushed: PushedRecord[];
}

interface CheckoutSyncState {
  version: 1;
  checkouts: Record<string, CheckoutEntry>;
}

export interface CheckoutSyncProject {
  id: string;
  path: string;
  defaultBranch: string;
  intervalMinutes: number;
}

// `roots` are resolved checkout roots; `unresolved` are cwds of live in-place
// sessions whose root lookup failed (fail closed: live for any root containing them).
export interface LiveCheckouts {
  roots: string[];
  unresolved: string[];
}

function usesRoot(live: LiveCheckouts, root: string): boolean {
  return (
    live.roots.includes(root) ||
    live.unresolved.some((cwd) => cwd === root || cwd.startsWith(`${root}/`))
  );
}

export interface RunCheckoutSyncTickDeps {
  now: () => number;
  projects: CheckoutSyncProject[];
  statePath: string;
  realpath: (path: string) => string;
  listLiveWorktreePaths: () => Promise<LiveCheckouts>;
  // Serializes a whole per-root sync section with in-place spawn admission.
  // Lock order everywhere: this fence, then the workspace git lock.
  withMutationFence: <T>(root: string, run: () => Promise<T>) => Promise<T>;
  git: CheckoutSyncGit;
  notify: (projectId: string, text: string) => Promise<void>;
  log: (event: string, entry: Omit<SpurLogEntry, "timestamp" | "event">) => void;
}

export function checkoutSyncStatePath(dataDir: string): string {
  return join(dataDir, STATE_FILE);
}

const HOLD_REASONS: readonly string[] = [
  "scan_leak",
  "scan_error",
  "scanner_missing",
  "push_failed",
  "unstable",
];

const HOLD_WHY: Record<HoldReason, string> = {
  scan_leak: "secret scan found a possible secret",
  scanner_missing: "gitleaks not found",
  scan_error: "secret scan failed",
  push_failed: "push to origin failed 3 times",
  unstable: "checkout kept changing during sync",
};

const SKIP_WHY: Record<CheckoutSkipReason, string> = {
  not_git: "path is not a git repository",
  not_repo_root: "path is not the repository root",
  no_origin: "no origin remote",
  no_remote_branch: "origin/<D> not found",
  unborn_head: "HEAD has no commit",
  operation_in_progress: "merge, rebase, cherry-pick, revert or bisect in progress",
  submodule_dirty: "a submodule has changes",
  lfs_dirty: "a Git LFS file has changes",
  ignored_overwrite: "an ignored file would be overwritten by origin/<D>",
  index_locked: "index.lock present",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isIso(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function isHex(value: unknown, length: number): value is string {
  return typeof value === "string" && new RegExp(`^[0-9a-f]{${length}}$`).test(value);
}

function parseRescue(value: unknown): RescueRecord | undefined {
  if (!isRecord(value)) return undefined;
  const { key, ref, commit, branch } = value;
  if (!isHex(key, 16) || !isHex(commit, 40)) return undefined;
  if (typeof ref !== "string" || typeof branch !== "string") return undefined;
  return { key, ref, commit, branch };
}

function parseEntry(value: unknown): CheckoutEntry | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value["projectId"] !== "string" || !isIso(value["lastRunAt"])) return undefined;
  const count = (field: unknown, max: number): number =>
    typeof field === "number" && Number.isInteger(field) && field >= 0 && field <= max ? field : 0;
  const notified = Array.isArray(value["notified"])
    ? value["notified"].filter((item): item is string => typeof item === "string")
    : [];
  const holdRaw = value["hold"];
  const hold =
    isRecord(holdRaw) &&
    typeof holdRaw["reason"] === "string" &&
    HOLD_REASONS.includes(holdRaw["reason"]) &&
    isIso(holdRaw["since"]) &&
    isIso(holdRaw["lastAttemptAt"])
      ? {
          reason: holdRaw["reason"] as HoldReason,
          since: holdRaw["since"],
          lastAttemptAt: holdRaw["lastAttemptAt"],
        }
      : undefined;
  const rescue = parseRescue(value["rescue"]);
  const pushed = Array.isArray(value["pushed"])
    ? value["pushed"].flatMap((item): PushedRecord[] => {
        const record = parseRescue(item);
        const at = isRecord(item) ? item["at"] : undefined;
        return record && isIso(at) ? [{ ...record, at }] : [];
      })
    : [];
  return {
    projectId: value["projectId"],
    lastRunAt: value["lastRunAt"],
    notified,
    changedAborts: count(value["changedAborts"], CHANGED_MAX_ABORTS),
    ...(hold ? { hold } : {}),
    pushAttempts: count(value["pushAttempts"], PUSH_MAX_ATTEMPTS),
    ...(rescue ? { rescue } : {}),
    pushed: pushed.slice(-PUSHED_KEEP),
  };
}

function readState(statePath: string): CheckoutSyncState {
  const state: CheckoutSyncState = { version: 1, checkouts: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(statePath, "utf8"));
  } catch {
    return state;
  }
  if (!isRecord(parsed) || parsed["version"] !== 1 || !isRecord(parsed["checkouts"])) return state;
  for (const [key, value] of Object.entries(parsed["checkouts"])) {
    const entry = parseEntry(value);
    if (entry) state.checkouts[key] = entry;
  }
  return state;
}

function writeState(statePath: string, state: CheckoutSyncState): void {
  mkdirSync(dirname(statePath), { recursive: true });
  const tmp = `${statePath}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, statePath);
}

function utcStamp(ms: number): string {
  return new Date(ms)
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
}

function rescueKey(state: CheckoutState, tree: string): string {
  return createHash("sha256")
    .update(`${state.headSha}\0${state.branch ?? ""}\0${state.localSha ?? ""}\0${tree}`)
    .digest("hex")
    .slice(0, 16);
}

function clearSuccess(entry: CheckoutEntry): void {
  entry.notified = [];
  entry.changedAborts = 0;
  delete entry.hold;
  entry.pushAttempts = 0;
  delete entry.rescue;
  entry.pushed = [];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Pure decision over injected deps, like auto-update.ts. One tick walks every
// due checkout sequentially; the caller guarantees one tick in flight.
export async function runCheckoutSyncTick(deps: RunCheckoutSyncTickDeps): Promise<void> {
  if (deps.projects.length === 0) return;
  const owners = new Map<string, { owner: CheckoutSyncProject; others: CheckoutSyncProject[] }>();
  for (const project of [...deps.projects].sort((a, b) => a.id.localeCompare(b.id))) {
    let key = project.path;
    try {
      key = deps.realpath(project.path);
    } catch {
      // Missing path: keyed by the raw path, classified not_git by the probe.
    }
    const group = owners.get(key);
    if (group) group.others.push(project);
    else owners.set(key, { owner: project, others: [] });
  }

  const state = readState(deps.statePath);
  for (const [key, { owner, others }] of owners) {
    const previous = state.checkouts[key];
    const now = deps.now();
    if (previous && now - Date.parse(previous.lastRunAt) < owner.intervalMinutes * 60_000) continue;
    const entry: CheckoutEntry = previous ?? {
      projectId: owner.id,
      lastRunAt: new Date(now).toISOString(),
      notified: [],
      changedAborts: 0,
      pushAttempts: 0,
      pushed: [],
    };
    entry.projectId = owner.id;
    entry.lastRunAt = new Date(now).toISOString();
    state.checkouts[key] = entry;
    const save = (): void => writeState(deps.statePath, state);
    save();

    for (const other of others) {
      deps.log("project.checkout_sync.skipped", {
        level: "info",
        projectId: other.id,
        message: `Checkout sync skipped for ${other.id}: path owned by ${owner.id}.`,
        details: { path: key, reason: "shared_path", owner: owner.id },
      });
    }
    // The per-root fence spans the whole section (live check through mutation):
    // in-place admission for this root waits, so the live check stays true.
    let sync: CheckoutSync | undefined;
    try {
      await deps.withMutationFence(key, async () => {
        if (usesRoot(await deps.listLiveWorktreePaths(), key)) {
          deps.log("project.checkout_sync.skipped", {
            level: "info",
            projectId: owner.id,
            message: `Checkout sync skipped for ${owner.id}: a live session uses the checkout.`,
            details: { path: key, reason: "live_session" },
          });
          return;
        }
        sync = new CheckoutSync(deps, owner, key, entry, save);
        await sync.run();
      });
    } catch (error) {
      deps.log("project.checkout_sync.failed", {
        level: "warn",
        projectId: owner.id,
        message: `Checkout sync failed for ${owner.id}: ${errorMessage(error)}`,
        details: { path: key, stage: "tick" },
      });
    }
    // Notices go out after the fence is released: admission never waits on the
    // network. Their dedupe keys were persisted inside the fence.
    await sync?.flushNotices();
  }
}

class CheckoutSync {
  constructor(
    private readonly deps: RunCheckoutSyncTickDeps,
    private readonly project: CheckoutSyncProject,
    private readonly key: string,
    private readonly entry: CheckoutEntry,
    private readonly save: () => void,
  ) {}

  async run(): Promise<void> {
    const { git } = this.deps;
    const { path, defaultBranch } = this.project;
    const probe = await git.probe(path, defaultBranch);
    switch (probe.kind) {
      case "skip":
        return this.skipped(probe.reason);
      case "fetch_failed":
        this.failed("fetch", probe.message);
        return;
      case "clean_equal":
        clearSuccess(this.entry);
        this.save();
        return;
      case "align":
        return this.align(probe.state);
      case "rescue":
        return this.rescue(probe.state);
    }
  }

  private base(extra: Record<string, unknown>): Record<string, unknown> {
    return { path: this.key, ...extra };
  }

  private failed(stage: string, message: string, extra: Record<string, unknown> = {}): void {
    this.deps.log("project.checkout_sync.failed", {
      level: "warn",
      projectId: this.project.id,
      message: `Checkout sync failed for ${this.project.id} at ${stage}: ${message}`,
      details: this.base({ stage, ...extra }),
    });
  }

  private info(reason: string, extra: Record<string, unknown> = {}): void {
    this.deps.log("project.checkout_sync.skipped", {
      level: "info",
      projectId: this.project.id,
      message: `Checkout sync skipped for ${this.project.id}: ${reason}.`,
      details: this.base({ reason, ...extra }),
    });
  }

  private async notice(reasonKey: string, text: string): Promise<void> {
    if (this.entry.notified.includes(reasonKey)) return;
    this.entry.notified.push(reasonKey);
    this.save();
    await this.send(text);
  }

  private readonly outbox: string[] = [];

  private async send(text: string): Promise<void> {
    this.outbox.push(text);
  }

  async flushNotices(): Promise<void> {
    for (const text of this.outbox.splice(0)) {
      try {
        await this.deps.notify(this.project.id, text);
      } catch (error) {
        this.failed("notify", errorMessage(error));
      }
    }
  }

  // Fresh read at the write boundary: a session may have started since the tick began.
  private async isLive(): Promise<boolean> {
    return usesRoot(await this.deps.listLiveWorktreePaths(), this.key);
  }

  private async mutationSkipped(reason: CheckoutSkipReason | "live_session"): Promise<void> {
    if (reason === "live_session") this.info(reason);
    else await this.skipped(reason);
  }

  private async skipped(reason: CheckoutSkipReason): Promise<void> {
    if (SILENT_SKIPS.has(reason)) {
      this.info(reason);
      return;
    }
    const why = SKIP_WHY[reason].replace("<D>", this.project.defaultBranch);
    this.deps.log("project.checkout_sync.skipped", {
      level: "warn",
      projectId: this.project.id,
      message: `Checkout sync skipped for ${this.project.id}: ${why}.`,
      details: this.base({ reason }),
    });
    await this.notice(
      `skipped:${reason}`,
      `Checkout sync ${this.project.id}: skipped, ${why}. Checkout left as is.`,
    );
  }

  private async align(state: CheckoutState): Promise<void> {
    const result = await this.deps.git.align(
      this.project.path,
      this.project.defaultBranch,
      state,
      () => this.isLive(),
    );
    if (result.kind === "skip") return this.mutationSkipped(result.reason);
    if (result.kind === "failed") {
      this.failed("align", result.message);
      return;
    }
    if (result.kind === "changed") {
      this.info("changed");
      return;
    }
    this.deps.log("project.checkout_sync.aligned", {
      level: "info",
      projectId: this.project.id,
      message: `Checkout of ${this.project.id} aligned to origin/${this.project.defaultBranch}.`,
      details: this.base({ from: state.headSha, to: state.originSha }),
    });
    clearSuccess(this.entry);
    this.save();
  }

  private async enterHold(reason: HoldReason): Promise<void> {
    const at = new Date(this.deps.now()).toISOString();
    this.entry.hold = { reason, since: at, lastAttemptAt: at };
    this.save();
    const ref = this.entry.rescue?.ref ?? "none";
    this.deps.log("project.checkout_sync.held", {
      level: "warn",
      projectId: this.project.id,
      message: `Checkout sync held for ${this.project.id}: ${HOLD_WHY[reason]}.`,
      details: this.base({ reason, ref }),
    });
    await this.notice(
      `held:${reason}`,
      `Checkout sync ${this.project.id}: local work kept at ${ref}, not pushed, checkout not reset: ${HOLD_WHY[reason]}.`,
    );
  }

  private async rescue(state: CheckoutState): Promise<void> {
    const { git } = this.deps;
    const { path, defaultBranch, id } = this.project;
    const entry = this.entry;
    const tree = await git.snapshotTree(path);
    const rkey = rescueKey(state, tree);
    const alreadyPushed = entry.pushed.find((record) => record.key === rkey);

    let retry = false;
    if (entry.hold) {
      if (entry.hold.reason === "scanner_missing") {
        if (!(await git.scannerAvailable())) {
          this.info("held_wait", { reason_held: entry.hold.reason });
          return;
        }
        delete entry.hold;
        this.save();
      } else {
        const sinceAttempt = this.deps.now() - Date.parse(entry.hold.lastAttemptAt);
        if (sinceAttempt < HOLD_RETRY_MS) {
          this.info("held_wait", { reason_held: entry.hold.reason });
          return;
        }
        entry.hold.lastAttemptAt = new Date(this.deps.now()).toISOString();
        this.save();
        retry = true;
      }
    }

    if (!alreadyPushed) {
      const stored = entry.rescue?.key === rkey ? entry.rescue : undefined;
      let record = stored;
      if (!record) {
        const stamp = utcStamp(this.deps.now());
        const commit = await git.createRescueCommit(path, defaultBranch, state, tree, {
          projectId: id,
          stamp,
        });
        record = {
          key: rkey,
          ref: `refs/spur-rescue/${id}/${stamp}`,
          commit,
          branch: `rescue/${id}/${stamp}`,
        };
        if (!retry) {
          await git.createRescueRef(path, record.ref, commit);
          entry.rescue = record;
          this.save();
        }
      }

      const commit = record.commit;
      const scan = await git.scan(path, defaultBranch, commit);
      if (scan.kind !== "clean") {
        if (retry) {
          this.info("held_wait", { reason_held: entry.hold?.reason, retry: "scan_not_clean" });
          return;
        }
        await this.enterHold(
          scan.kind === "leak"
            ? "scan_leak"
            : scan.kind === "scanner_missing"
              ? "scanner_missing"
              : "scan_error",
        );
        return;
      }
      if (retry && !stored) {
        await git.createRescueRef(path, record.ref, commit);
        entry.rescue = record;
        this.save();
      }

      const pushed = await git.push(path, commit, record.branch);
      if (!pushed.ok) {
        if (retry) {
          this.failed("push", pushed.message, { retry: true });
          return;
        }
        entry.pushAttempts += 1;
        this.save();
        if (entry.pushAttempts >= PUSH_MAX_ATTEMPTS) {
          await this.enterHold("push_failed");
        } else {
          this.failed("push", pushed.message, { attempt: entry.pushAttempts });
        }
        return;
      }
      entry.pushed.push({ ...record, at: new Date(this.deps.now()).toISOString() });
      entry.pushed = entry.pushed.slice(-PUSHED_KEEP);
      entry.pushAttempts = 0;
      this.save();
    }
    await this.reset(state, tree, rkey);
  }

  private async reset(state: CheckoutState, tree: string, rkey: string): Promise<void> {
    const { path, defaultBranch, id } = this.project;
    const result = await this.deps.git.reset(path, defaultBranch, state, tree, () => this.isLive());
    if (result.kind === "skip") return this.mutationSkipped(result.reason);
    const record = this.entry.pushed.find((pushed) => pushed.key === rkey);
    if (result.kind === "failed") {
      this.failed("reset", result.message);
      return;
    }
    if (result.kind === "changed") {
      this.entry.changedAborts += 1;
      this.save();
      if (this.entry.changedAborts >= CHANGED_MAX_ABORTS) {
        await this.enterHold("unstable");
      } else {
        this.info("changed", { attempt: this.entry.changedAborts });
      }
      return;
    }
    for (const skipped of result.skippedLinks) {
      this.failed("reset", "skipped_link", { detail: "skipped_link", file: skipped });
    }
    this.deps.log("project.checkout_sync.rescued", {
      level: "warn",
      projectId: id,
      message: `Checkout of ${id} rescued to ${record?.branch ?? "unknown"} and reset to origin/${defaultBranch}.`,
      details: this.base({ key: rkey, ref: record?.ref, branch: record?.branch }),
    });
    clearSuccess(this.entry);
    this.save();
    await this.send(
      `Checkout sync ${id}: local work saved to branch ${record?.branch ?? "unknown"} on origin. Checkout reset to origin/${defaultBranch}.`,
    );
  }
}
