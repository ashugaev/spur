import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import type { HostInstallCheck } from "./host-install.js";
import { withTimeout } from "./promise-timeout.js";
import type { BranchExistsResponse } from "./types.js";

const execFileAsync = promisify(execFile);
const WORKSPACE_LOCK_RETRY_MS = 25;
const WORKSPACE_LOCK_TIMEOUT_MS = 5 * 60_000;
const WORKSPACE_LOCK_FILE = "spur-workspace.lock";
const workspaceGitLockTails = new Map<string, Promise<void>>();
// Doctor's per-project git probes (D2/D3) must never hang, unlike the much
// longer worktree-creation lock timeout above — this bounds `isGitWorktree`/
// `branchStatus` independently of that.
const PROJECT_GIT_CHECK_TIMEOUT_MS = 5_000;
// No git spawn may wait forever: a worktree on a hung mount, or an index lock
// held by a dead agent, would otherwise pin whatever awaits it (the attention
// sweep included). Mutating commands get the generous cap — `fetch` and
// `worktree add` are legitimately slow on a large repo — while the read probes
// that run per session per sweep get the short one.
const GIT_COMMAND_TIMEOUT_MS = 5 * 60_000;
const GIT_READ_TIMEOUT_MS = 5_000;

interface CreateWorktreeInput {
  repoPath: string;
  worktreeBaseDir: string;
  projectId: string;
  sessionId: string;
  defaultBranch: string;
  branch: string;
  symlinks: string[];
  /** Wraps the defaultBranch `merge --ff-only` in the project checkout; session branches are not wrapped. */
  aroundFastForward?: AroundFastForward;
}

type AroundFastForward = <T>(fastForward: () => Promise<T>) => Promise<T>;

interface GitWorktreeEntry {
  path: string;
  branch?: string;
}

// The path `createWorktree` builds and creates a worktree at. Exported so
// callers can compute the expected path up front (e.g. to refuse before
// touching git) instead of discovering it only from `createWorktree`'s
// return value.
export function worktreePathFor(
  worktreeBaseDir: string,
  projectId: string,
  sessionId: string,
): string {
  return join(worktreeBaseDir, projectId, sessionId);
}

interface LockOwner {
  pid: number;
  content: string;
}

const DEFAULT_BRANCH_HINT = "main";

async function runGit(cwd: string, args: string[], timeoutMs: number): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, timeout: timeoutMs });
  return stdout.trimEnd();
}

function removeGitLineEnding(stdout: string): string {
  return stdout.endsWith("\n") ? stdout.slice(0, -1) : stdout;
}

async function readGitPath(cwd: string, flag: "--show-toplevel" | "--git-common-dir") {
  const { stdout } = await execFileAsync("git", ["rev-parse", flag], {
    cwd,
    timeout: GIT_READ_TIMEOUT_MS,
  });
  return removeGitLineEnding(stdout);
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  return runGit(cwd, args, GIT_COMMAND_TIMEOUT_MS);
}

async function tryGit(cwd: string, ...args: string[]): Promise<string | undefined> {
  try {
    return await git(cwd, ...args);
  } catch {
    return undefined;
  }
}

function objectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function errorCode(error: unknown): string | undefined {
  if (!objectRecord(error)) {
    return undefined;
  }
  return typeof error.code === "string" ? error.code : undefined;
}

function errorExitCode(error: unknown): number | undefined {
  if (!objectRecord(error)) {
    return undefined;
  }
  return typeof error.code === "number" ? error.code : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = errorCode(error);
    if (code === "EPERM") {
      return true;
    }
    if (code === "ESRCH") {
      return false;
    }
    throw error;
  }
}

function parseLockOwner(raw: string): LockOwner | null {
  const content = raw.trim();
  const separatorIndex = content.indexOf(":");
  const pidText = separatorIndex === -1 ? content : content.slice(0, separatorIndex);
  const pid = Number(pidText);
  return Number.isInteger(pid) && pid > 0 ? { pid, content } : null;
}

function readLockOwner(lockPath: string): LockOwner | null {
  try {
    return parseLockOwner(readFileSync(lockPath, "utf-8"));
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return null;
    }
    throw error;
  }
}

function createLockFile(lockPath: string): string {
  const ownerContent = `${process.pid}:${randomUUID()}`;
  const tempPath = `${lockPath}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tempPath, `${ownerContent}\n`, { encoding: "utf-8", flag: "wx" });
  try {
    linkSync(tempPath, lockPath);
    return ownerContent;
  } finally {
    rmSync(tempPath, { force: true });
  }
}

function releaseLockFile(lockPath: string, ownerContent: string): void {
  try {
    if (readLockOwner(lockPath)?.content === ownerContent) {
      unlinkSync(lockPath);
    }
  } catch {
    // Best effort cleanup only.
  }
}

function reapDeadLock(lockPath: string, owner: LockOwner): boolean {
  if (isProcessAlive(owner.pid)) {
    return false;
  }

  const reapLockPath = `${lockPath}.reap`;
  let reapOwnerContent: string;
  try {
    reapOwnerContent = createLockFile(reapLockPath);
  } catch (error) {
    if (errorCode(error) === "EEXIST") {
      return false;
    }
    throw error;
  }

  try {
    const currentOwner = readLockOwner(lockPath);
    if (currentOwner?.content !== owner.content || isProcessAlive(currentOwner.pid)) {
      return false;
    }
    try {
      unlinkSync(lockPath);
      return true;
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        return false;
      }
      throw error;
    }
  } finally {
    releaseLockFile(reapLockPath, reapOwnerContent);
  }
}

async function resolveWorkspaceLockPath(repoPath: string): Promise<string> {
  const gitCommonDir = await git(
    repoPath,
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  );
  return join(realpathSync(gitCommonDir), WORKSPACE_LOCK_FILE);
}

export async function withWorkspaceGitLock<T>(
  repoPath: string,
  run: () => Promise<T>,
  waitMs = WORKSPACE_LOCK_TIMEOUT_MS,
): Promise<T> {
  const queueKey = realpathSync(repoPath);
  const queued = workspaceGitLockTails.get(queueKey);
  if (queued && waitMs === 0) throw new Error("Workspace Git metadata is busy");
  const previous = queued ?? Promise.resolve();
  let release: () => void = () => {};
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  workspaceGitLockTails.set(queueKey, tail);
  void tail.finally(() => {
    if (workspaceGitLockTails.get(queueKey) === tail) {
      workspaceGitLockTails.delete(queueKey);
    }
  });

  try {
    await withTimeout(
      previous,
      waitMs,
      `Timed out waiting for workspace git metadata queue: ${queueKey}`,
    );

    const lockPath = await resolveWorkspaceLockPath(repoPath);
    const deadline = Date.now() + waitMs;

    for (;;) {
      try {
        const ownerContent = createLockFile(lockPath);
        try {
          return await run();
        } finally {
          releaseLockFile(lockPath, ownerContent);
        }
      } catch (error) {
        if (errorCode(error) !== "EEXIST") {
          throw error;
        }

        const owner = readLockOwner(lockPath);
        if (owner !== null && reapDeadLock(lockPath, owner)) {
          continue;
        }

        if (Date.now() >= deadline) {
          throw new Error(`Timed out waiting for workspace git metadata lock: ${lockPath}`, {
            cause: error,
          });
        }

        await sleep(WORKSPACE_LOCK_RETRY_MS);
      }
    }
  } finally {
    release();
  }
}

function parseWorktreeList(output: string): GitWorktreeEntry[] {
  const entries: GitWorktreeEntry[] = [];
  let current: GitWorktreeEntry | null = null;
  for (const line of output.split("\n")) {
    if (!line.trim()) {
      if (current) {
        entries.push(current);
        current = null;
      }
      continue;
    }
    if (line.startsWith("worktree ")) {
      if (current) {
        entries.push(current);
      }
      current = { path: line.slice("worktree ".length) };
      continue;
    }
    if (line.startsWith("branch ") && current) {
      const ref = line.slice("branch ".length);
      current.branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
    }
  }
  if (current) {
    entries.push(current);
  }
  return entries;
}

export async function readCurrentBranch(repoPath: string): Promise<string> {
  return runGit(repoPath, ["rev-parse", "--abbrev-ref", "HEAD"], GIT_READ_TIMEOUT_MS);
}

export async function readGitWorkspaceRoot(cwd: string): Promise<string> {
  return realpathSync(await readGitPath(cwd, "--show-toplevel"));
}

export async function readAttachedBranch(cwd: string): Promise<string | null> {
  const result = await execFileAsync("git", ["symbolic-ref", "--quiet", "HEAD"], {
    cwd,
    timeout: GIT_READ_TIMEOUT_MS,
  }).catch((error) => {
    if (errorExitCode(error) === 1) return null;
    throw error;
  });
  if (result === null) return null;
  const ref = result.stdout.replace(/\r?\n$/, "");
  const heads = "refs/heads/";
  if (!ref.startsWith(heads) || ref.length === heads.length)
    throw new Error("HEAD does not reference a local branch");
  return ref.slice(heads.length);
}

export async function readAttachedBranchAtCommit(cwd: string): Promise<string | null> {
  const branch = await readAttachedBranch(cwd);
  if (branch === null) return null;
  const ref = `refs/heads/${branch}`;
  const { stdout } = await readLocalBranchRef(cwd, ref);
  return stdout.trimEnd() === `${ref} commit` ? branch : null;
}

function readLocalBranchRef(cwd: string, ref: string) {
  return execFileAsync(
    "git",
    ["for-each-ref", "--count=1", "--format=%(refname) %(objecttype)", ref],
    { cwd, timeout: GIT_READ_TIMEOUT_MS },
  );
}

export async function readGitWorkspaceIdentity(
  cwd: string,
): Promise<{ root: string; commonDir: string; branch: string }> {
  const [root, commonDir, branch] = await Promise.all([
    readGitWorkspaceRoot(cwd),
    readGitPath(cwd, "--git-common-dir"),
    readAttachedBranch(cwd),
  ]);
  return {
    root,
    commonDir: realpathSync(resolve(cwd, commonDir)),
    branch: branch ?? "HEAD",
  };
}

export async function renameWorkspaceBranch(
  cwd: string,
  previous: string,
  name: string,
): Promise<void> {
  await git(cwd, "branch", "-m", "--", previous, name);
}

export function canonicalPathIfPresent(path: string): string | null {
  try {
    return realpathSync(path);
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(errorCode(error) ?? "")) return null;
    throw error;
  }
}

export async function readInPlaceCheckout(
  path: string,
): Promise<{ cwd: string; root: null } | { cwd: string; root: string; branch: string | null }> {
  const cwd = realpathSync(path);
  let topLevel: string;
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      timeout: GIT_READ_TIMEOUT_MS,
      env: { ...process.env, LC_ALL: "C" },
    });
    topLevel = realpathSync(removeGitLineEnding(stdout));
  } catch (error) {
    if (
      errorExitCode(error) !== 128 ||
      !objectRecord(error) ||
      typeof error.stderr !== "string" ||
      error.stderr.trim() !==
        "fatal: not a git repository (or any of the parent directories): .git" ||
      ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_CEILING_DIRECTORIES"].some(
        (name) => process.env[name] !== undefined,
      )
    )
      throw error;
    for (let directory = cwd; ; directory = dirname(directory)) {
      let hasGitEntry = true;
      try {
        lstatSync(join(directory, ".git"));
      } catch (probeError) {
        if (errorCode(probeError) !== "ENOENT") throw probeError;
        hasGitEntry = false;
      }
      if (hasGitEntry) throw error;
      if (directory === dirname(directory)) return { cwd, root: null };
    }
  }
  const identity = await readGitWorkspaceIdentity(cwd);
  if (identity.root !== topLevel) throw new Error("In-place checkout changed during branch read");
  const { root, branch } = identity;
  if (branch === "HEAD") return { cwd, root, branch };
  const ref = `refs/heads/${branch}`;
  const { stdout, stderr } = await readLocalBranchRef(cwd, ref);
  const tip = stdout.trimEnd();
  if (!stderr.trim()) {
    if (tip === `${ref} commit`) return { cwd, root, branch };
    if (!tip || tip.startsWith(`${ref}/`)) return { cwd, root, branch: null };
  }
  throw new Error("Cannot verify the in-place checkout branch");
}

export interface WorktreeHead {
  branch: string | null;
  headSha: string | null;
  dirty: boolean | null;
}

/** Git state of a worktree; each field is null when its git call fails. */
export async function readWorktreeHead(worktreePath: string): Promise<WorktreeHead> {
  const read = async (args: string[]): Promise<string | null> => {
    if (!worktreePath.trim() || !existsSync(worktreePath)) return null;
    try {
      return await runGit(worktreePath, args, GIT_READ_TIMEOUT_MS);
    } catch {
      return null;
    }
  };
  const [branch, headSha, status] = await Promise.all([
    read(["rev-parse", "--abbrev-ref", "HEAD"]),
    read(["rev-parse", "HEAD"]),
    read(["status", "--porcelain"]),
  ]);
  return {
    branch: branch || null,
    headSha: headSha || null,
    dirty: status === null ? null : status.trim().length > 0,
  };
}

/**
 * Commits on HEAD after `sha`. Null when the worktree is gone, `sha` or `branch` was not
 * recorded, HEAD left that branch, or `sha` is no longer an ancestor of HEAD (amend, rebase).
 */
export async function countCommitsSince(
  worktreePath: string,
  sha: string | null,
  branch: string | null,
): Promise<number | null> {
  if (sha === null || branch === null || !worktreePath.trim() || !existsSync(worktreePath)) {
    return null;
  }
  try {
    const current = await runGit(
      worktreePath,
      ["rev-parse", "--abbrev-ref", "HEAD"],
      GIT_READ_TIMEOUT_MS,
    );
    if (current !== branch) return null;
    await runGit(worktreePath, ["merge-base", "--is-ancestor", sha, "HEAD"], GIT_READ_TIMEOUT_MS);
    const count = await runGit(
      worktreePath,
      ["rev-list", "--count", `${sha}..HEAD`],
      GIT_READ_TIMEOUT_MS,
    );
    return Number(count);
  } catch {
    return null;
  }
}

/**
 * Configured URL of every git remote, keyed by remote name. One spawn for the
 * whole set instead of one `remote get-url` per candidate remote, and no GitHub
 * budget at all. Empty when the repo is unreadable or has no remote.
 */
export async function readRemoteUrls(repoPath: string): Promise<Map<string, string>> {
  const urls = new Map<string, string>();
  let output: string;
  try {
    output = await runGit(
      repoPath,
      ["config", "--get-regexp", "^remote\\..*\\.url$"],
      GIT_READ_TIMEOUT_MS,
    );
  } catch {
    // Exit code 1 means "no remote configured"; anything else (missing repo,
    // hung mount hitting the timeout) reads the same way here: no remotes.
    return urls;
  }
  for (const line of output.split("\n")) {
    const match = /^remote\.(.+)\.url\s+(\S.*)$/.exec(line.trim());
    const name = match?.[1];
    const url = match?.[2]?.trim();
    if (name && url) {
      urls.set(name, url);
    }
  }
  return urls;
}

export interface BranchDestination {
  url: string;
  branch: string;
}

interface ReflogEntry {
  sha: string;
  time: number;
  subject: string;
}

// Only a clean ENOENT means "absent"; any other fs error propagates so the caller withholds.
function readIfPresent<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") return undefined;
    throw error;
  }
}

// Parses `log -g --date=unix --format=%H%x09%gd%x09%gs`, newest entry first.
function parseReflog(output: string): ReflogEntry[] {
  return output.split("\n").flatMap((line) => {
    const [sha, selector, ...subject] = line.split("\t");
    const time = /@\{(\d+)\}$/.exec(selector ?? "")?.[1];
    return sha && time ? [{ sha, time: Number(time), subject: subject.join("\t") }] : [];
  });
}

export type BranchDestinationContext =
  | {
      status: "known";
      push: BranchDestination | null;
      upstream: BranchDestination | null;
      pushed: BranchDestination | null;
    }
  | { status: "unknown" };

export async function readBranchDestination(
  repoPath: string,
  branch: string,
): Promise<BranchDestinationContext> {
  const ref = `refs/heads/${branch}`;
  try {
    const refs = await runGit(
      repoPath,
      [
        "for-each-ref",
        "--format=%(refname)\t%(push:remotename)\t%(push)\t%(upstream:remotename)\t%(upstream)",
        ref,
      ],
      GIT_READ_TIMEOUT_MS,
    );
    const rows = refs.split("\n");
    if (rows.length !== 1) return { status: "unknown" };
    const [name, atomPushRemote, pushRef, atomUpstreamRemote, upstreamRef] =
      rows[0]?.split("\t") ?? [];
    if (name !== ref) return { status: "unknown" };
    const rawConfig = await runGit(repoPath, ["config", "--list"], GIT_READ_TIMEOUT_MS);
    const config = new Map<string, string[]>();
    for (const line of rawConfig.split("\n")) {
      const equals = line.indexOf("=");
      if (equals < 0) continue;
      const key = line.slice(0, equals);
      if (
        !key.startsWith("remote.") &&
        !key.startsWith(`branch.${branch}.`) &&
        key !== "push.default"
      )
        continue;
      const values = config.get(key) ?? [];
      values.push(line.slice(equals + 1));
      config.set(key, values);
    }
    const last = (key: string): string | undefined => config.get(key)?.at(-1);
    const configuredMode = last("push.default") ?? "simple";
    const mode = configuredMode === "tracking" ? "upstream" : configuredMode;
    if (!["simple", "current", "matching", "upstream", "nothing"].includes(mode)) {
      return { status: "unknown" };
    }
    const remoteNames = [...config.keys()].flatMap((key) => {
      const match = /^remote\.(.+)\.url$/.exec(key);
      return match?.[1] ? [match[1]] : [];
    });
    const trackedRemote = last(`branch.${branch}.remote`);
    const merges = config.get(`branch.${branch}.merge`) ?? [];
    if (merges.length > 1 || (merges.length === 1 && !trackedRemote)) {
      return { status: "unknown" };
    }
    const trackedRef = merges[0];
    if (
      trackedRef &&
      (!trackedRef.startsWith("refs/heads/") ||
        (atomUpstreamRemote && atomUpstreamRemote !== trackedRemote) ||
        (upstreamRef && upstreamRef !== `refs/remotes/${trackedRemote}/${trackedRef.slice(11)}`))
    )
      return { status: "unknown" };
    if (!trackedRef && (atomUpstreamRemote || upstreamRef)) return { status: "unknown" };
    let pushRemote =
      atomPushRemote ||
      last(`branch.${branch}.pushremote`) ||
      last("remote.pushdefault") ||
      trackedRemote;
    if (pushRef && !pushRemote) {
      const candidates = remoteNames.filter((remote) =>
        pushRef.startsWith(`refs/remotes/${remote}/`),
      );
      if (candidates.length !== 1) return { status: "unknown" };
      pushRemote = candidates[0];
    }
    const prefix = `refs/remotes/${pushRemote}/`;
    if (pushRef && (!pushRemote || !pushRef.startsWith(prefix))) return { status: "unknown" };
    const pushBranch = pushRef?.slice(prefix.length);
    if (pushRef && !pushBranch) return { status: "unknown" };
    const pushSpecs = pushRemote ? (config.get(`remote.${pushRemote}.push`) ?? []) : [];
    const pushTargets = new Set<string>();
    for (const pushSpec of pushSpecs) {
      const spec = pushSpec.startsWith("+") ? pushSpec.slice(1) : pushSpec;
      if (spec === "refs/heads/*:refs/heads/*") {
        pushTargets.add(ref);
        continue;
      }
      const [source, destination = source, ...extra] = spec.split(":");
      if (!source || extra.length > 0 || source.includes("*")) return { status: "unknown" };
      if (source !== ref && source !== branch) {
        if (source.startsWith("refs/heads/") || source.startsWith("refs/tags/")) continue;
        return { status: "unknown" };
      }
      if (!destination || destination.includes("*")) return { status: "unknown" };
      pushTargets.add(destination.startsWith("refs/") ? destination : `refs/heads/${destination}`);
    }
    if (
      pushTargets.size > 1 ||
      (pushTargets.size === 1 && (!pushBranch || !pushTargets.has(`refs/heads/${pushBranch}`))) ||
      (pushRef && pushSpecs.length > 0 && pushTargets.size === 0)
    ) {
      return { status: "unknown" };
    }
    if (
      !pushRef &&
      (mode === "current" || mode === "matching") &&
      remoteNames.length > 0 &&
      pushSpecs.length === 0
    )
      return { status: "unknown" };
    const canonicalFetch = (remote: string): boolean => {
      const fetches = config.get(`remote.${remote}.fetch`) ?? [];
      const canonical = `refs/heads/*:refs/remotes/${remote}/*`;
      return fetches.length === 1 && (fetches[0] === canonical || fetches[0] === `+${canonical}`);
    };
    const location = async (
      remote: string,
      remoteBranch: string,
      pushing: boolean,
    ): Promise<BranchDestination> => {
      if (!remoteBranch || !canonicalFetch(remote))
        throw new Error("Unproven remote fetch mapping");
      const urls = await runGit(
        repoPath,
        ["remote", "get-url", ...(pushing ? ["--push"] : []), "--all", remote],
        GIT_READ_TIMEOUT_MS,
      );
      const candidates = urls.split("\n").filter(Boolean);
      const url = candidates.length === 1 ? candidates[0] : undefined;
      if (!url) throw new Error("Ambiguous remote URL");
      return { url, branch: remoteBranch };
    };
    const push = pushRemote && pushBranch ? await location(pushRemote, pushBranch, true) : null;
    const upstream =
      trackedRemote && trackedRef
        ? await location(trackedRemote, trackedRef.slice(11), false)
        : null;
    // An explicit `git push <remote> <branch>` leaves no configured push ref; the remote-tracking
    // reflog is the only proof of where it went.
    const readPushed = async (): Promise<BranchDestination | null> => {
      try {
        // Another remote whose fetch refspec writes into refs/remotes/<remote>/ also records
        // "update by push" there, so the tracking ref no longer names its own remote.
        // Includes url-less remotes (e.g. pushurl only): they can still be pushed to.
        const fetchRemotes = [...config.keys()].flatMap((key) => {
          const match = /^remote\.(.+)\.fetch$/.exec(key);
          return match?.[1] ? [match[1]] : [];
        });
        const exclusive = (remote: string): boolean => {
          const base = `refs/remotes/${remote}/`;
          return fetchRemotes.every(
            (other) =>
              other === remote ||
              (config.get(`remote.${other}.fetch`) ?? []).every((spec) => {
                const destination = (spec.startsWith("+") ? spec.slice(1) : spec).split(":")[1];
                if (!destination) return true;
                const [head = "", ...glob] = destination.split("*");
                return glob.length > 0
                  ? !head.startsWith(base) && !base.startsWith(head)
                  : !destination.startsWith(base);
              }),
          );
        };
        const candidates = remoteNames.filter(
          (remote) => canonicalFetch(remote) && exclusive(remote),
        );
        if (candidates.length === 0) return null;
        // `git remote` lists config remotes only. A name with no parsed `remote.<name>.*` key was
        // mangled by the config parse, so its fetch map is unproven.
        const configured = new Set(
          [...config.keys()].flatMap((key) => {
            const match = /^remote\.(.+)\.[^.]+$/.exec(key);
            return match?.[1] ? [match[1]] : [];
          }),
        );
        const listed = (await runGit(repoPath, ["remote"], GIT_READ_TIMEOUT_MS))
          .split("\n")
          .filter(Boolean);
        if (listed.some((name) => !configured.has(name))) return null;
        const gitDir = resolve(
          repoPath,
          await runGit(repoPath, ["rev-parse", "--git-common-dir"], GIT_READ_TIMEOUT_MS),
        );
        // Git still honors $GIT_DIR/remotes and $GIT_DIR/branches files, which `git remote` omits.
        const hasLegacyRemotes = (dir: string): boolean =>
          (readIfPresent(() => readdirSync(join(gitDir, dir))) ?? []).length > 0;
        if (hasLegacyRemotes("remotes") || hasLegacyRemotes("branches")) return null;
        const reflog = async (refName: string): Promise<ReflogEntry[]> =>
          parseReflog(
            await runGit(
              repoPath,
              ["log", "-g", "--date=unix", "--format=%H%x09%gd%x09%gs", refName, "--"],
              GIT_READ_TIMEOUT_MS,
            ),
          );
        let branchLog: ReflogEntry[] | undefined;
        const proven: string[] = [];
        for (const remote of candidates) {
          const trackingRef = `refs/remotes/${remote}/${branch}`;
          // for-each-ref and `reflog exists` both hide a broken ref, so test the reflog file.
          if (readIfPresent(() => statSync(join(gitDir, "logs", trackingRef))) === undefined)
            continue;
          const pushEntry = (await reflog(trackingRef)).find(
            (entry) => entry.subject === "update by push",
          );
          if (!pushEntry) continue;
          // The branch itself must have pointed at the pushed commit when the push happened.
          branchLog ??= await reflog(ref);
          // Reflog times have 1s resolution: any entry in the push's second may precede it.
          const before = branchLog.find((entry) => entry.time < pushEntry.time);
          if (
            !branchLog.some(
              (entry) =>
                entry.sha === pushEntry.sha && (entry === before || entry.time === pushEntry.time),
            )
          )
            continue;
          try {
            await runGit(
              repoPath,
              ["merge-base", "--is-ancestor", pushEntry.sha, ref],
              GIT_READ_TIMEOUT_MS,
            );
          } catch (error) {
            if ((error as { code?: unknown }).code === 1) continue;
            throw error;
          }
          proven.push(remote);
        }
        const [only] = proven;
        return proven.length === 1 && only ? await location(only, branch, true) : null;
      } catch {
        return null;
      }
    };
    return { status: "known", push, upstream, pushed: push ? null : await readPushed() };
  } catch {
    return { status: "unknown" };
  }
}

export async function readBranchPushUrl(repoPath: string, branch: string): Promise<string | null> {
  const context = await readBranchDestination(repoPath, branch);
  if (context.status !== "known") return null;
  return context.push
    ? context.push.branch === branch
      ? context.push.url
      : null
    : (context.pushed?.url ?? null);
}

function normalizeBranchHint(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || trimmed === "HEAD") {
    return undefined;
  }
  return trimmed.startsWith("origin/") ? trimmed.slice("origin/".length) : trimmed;
}

export async function readDoctorBranchHint(repoPath: string): Promise<string> {
  const currentBranch = normalizeBranchHint(
    await tryGit(repoPath, "symbolic-ref", "--quiet", "--short", "HEAD"),
  );
  if (currentBranch) {
    return currentBranch;
  }

  const checkedOutBranch = normalizeBranchHint(await tryGit(repoPath, "branch", "--show-current"));
  if (checkedOutBranch) {
    return checkedOutBranch;
  }

  const remoteDefaultBranch = normalizeBranchHint(
    await tryGit(repoPath, "symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"),
  );
  if (remoteDefaultBranch) {
    return remoteDefaultBranch;
  }

  return (
    normalizeBranchHint(await tryGit(repoPath, "config", "--get", "init.defaultBranch")) ??
    DEFAULT_BRANCH_HINT
  );
}

export async function resolveDoctorRepoRoot(startDir: string): Promise<string> {
  const repoRoot = await tryGit(startDir, "rev-parse", "--path-format=absolute", "--show-toplevel");
  return repoRoot ? resolve(repoRoot) : resolve(startDir);
}

export async function findWorktreePathForBranch(
  repoPath: string,
  branch: string,
): Promise<string | null> {
  return withWorkspaceGitLock(repoPath, async () => {
    await pruneWorktrees(repoPath);
    const output = await git(repoPath, "worktree", "list", "--porcelain");
    const match = parseWorktreeList(output).find((entry) => entry.branch === branch);
    return match?.path ?? null;
  });
}

export async function branchStatus(
  repoPath: string,
  branch: string,
): Promise<BranchExistsResponse> {
  const exists = await refExists(repoPath, `refs/heads/${branch}`);
  const remote = await refExists(repoPath, `refs/remotes/origin/${branch}`);
  // Reuse the spawn path's checkout lookup so the warning agrees with what a
  // real spawn would see (it prunes stale worktrees under the workspace lock).
  const checkedOutAt = await findWorktreePathForBranch(repoPath, branch);
  return { exists, remote, checkedOutAt };
}

async function pruneWorktrees(repoPath: string): Promise<void> {
  try {
    await git(repoPath, "worktree", "prune", "--expire", "now");
  } catch {
    // Best effort only.
  }
}

// Public entry point for a caller outside this module (session GC) that
// needs to prune stale worktree metadata after removing one out from under
// git's back (removeWorktree's rmSync/sudo-rm fallback path can leave a
// worktree entry registered in .git/worktrees even though the directory is
// gone, which would block a later `git worktree add`/reopen at the same
// path). Every other caller of pruneWorktrees already runs inside its own
// withWorkspaceGitLock; this one takes the lock itself since GC calls it
// standalone, after its own removeWorktree calls have already released theirs.
export async function pruneRepoWorktrees(repoPath: string): Promise<void> {
  await withWorkspaceGitLock(repoPath, () => pruneWorktrees(repoPath));
}

async function gitExitCode(cwd: string, ...args: string[]): Promise<number> {
  try {
    await execFileAsync("git", args, { cwd, timeout: GIT_READ_TIMEOUT_MS });
    return 0;
  } catch (error) {
    return errorExitCode(error) ?? 1;
  }
}

async function refExists(repoPath: string, ref: string): Promise<boolean> {
  return (await gitExitCode(repoPath, "show-ref", "--verify", "--quiet", ref)) === 0;
}

// Lock-free counterpart to `branchStatus`'s two ref checks, deliberately
// without `checkedOutAt` (which routes through `findWorktreePathForBranch` ->
// `withWorkspaceGitLock` -> a real lock-file write plus `git worktree prune`
// under `.git`). `checkProjectWorkspace` (D3) only ever needs
// exists/remote — a read-only doctor check must never write to the repo's
// `.git`, and must never contend with a live spawn's workspace lock.
export async function branchRefsExist(
  repoPath: string,
  branch: string,
): Promise<{ exists: boolean; remote: boolean }> {
  const exists = await refExists(repoPath, `refs/heads/${branch}`);
  const remote = await refExists(repoPath, `refs/remotes/origin/${branch}`);
  return { exists, remote };
}

async function hasOriginRemote(repoPath: string): Promise<boolean> {
  return (await gitExitCode(repoPath, "remote", "get-url", "origin")) === 0;
}

export interface ProjectCheckoutState {
  /** Attached local branch, or null for a detached HEAD. */
  branch: string | null;
  /**
   * Matches the spawn fast-forward gate (`status --short -- .`, scoped to `path`), except it always
   * counts untracked files; the gate follows `status.showUntrackedFiles`.
   */
  uncommittedChanges: boolean;
}

/** Read-only probe: no optional index lock, no fetch, no workspace lock. */
export async function inspectProjectCheckout(path: string): Promise<ProjectCheckoutState> {
  const [branch, uncommittedChanges] = await Promise.all([
    readAttachedBranch(path),
    hasUncommittedChanges(path, [], { readOnly: true }),
  ]);
  return { branch, uncommittedChanges };
}

async function fetchOrigin(repoPath: string): Promise<void> {
  if (!(await hasOriginRemote(repoPath))) {
    return;
  }
  try {
    await git(repoPath, "fetch", "origin", "--quiet");
  } catch (error) {
    throw new Error(`Failed to fetch origin: ${errorMessage(error)}`, { cause: error });
  }
}

interface ResolveFreshBranchRefOptions {
  useRemoteWhenCheckedOutDirty?: boolean;
  aroundFastForward?: AroundFastForward;
}

async function resolveFreshBranchRef(
  repoPath: string,
  branch: string,
  options?: ResolveFreshBranchRefOptions,
): Promise<string> {
  const remoteBranch = `origin/${branch}`;
  if (!(await refExists(repoPath, `refs/remotes/origin/${branch}`))) {
    return branch;
  }
  if (!(await refExists(repoPath, `refs/heads/${branch}`))) {
    return remoteBranch;
  }

  const localBehindRemote =
    (await gitExitCode(repoPath, "merge-base", "--is-ancestor", branch, remoteBranch)) === 0;
  const remoteBehindOrEqualLocal =
    (await gitExitCode(repoPath, "merge-base", "--is-ancestor", remoteBranch, branch)) === 0;
  if (!localBehindRemote || remoteBehindOrEqualLocal) {
    return branch;
  }

  try {
    if ((await readCurrentBranch(repoPath)) === branch) {
      if (options?.useRemoteWhenCheckedOutDirty && (await hasUncommittedChanges(repoPath))) {
        return remoteBranch;
      }
      const fastForward = () => git(repoPath, "merge", "--ff-only", remoteBranch);
      await (options?.aroundFastForward ? options.aroundFastForward(fastForward) : fastForward());
      return branch;
    }
    await git(repoPath, "branch", "-f", branch, remoteBranch);
  } catch (error) {
    throw new Error(
      `Failed to fast-forward local branch "${branch}" to ${remoteBranch}: ${errorMessage(error)}`,
      { cause: error },
    );
  }
  return branch;
}

function applySymlink(repoPath: string, worktreePath: string, relativePath: string): void {
  const sourcePath = join(repoPath, relativePath);
  const targetPath = join(worktreePath, relativePath);

  if (!existsSync(sourcePath)) {
    process.stderr.write(`Symlink source not found (skipping): ${sourcePath}\n`);
    return;
  }

  mkdirSync(dirname(targetPath), { recursive: true });
  rmSync(targetPath, { recursive: true, force: true });
  symlinkSync(sourcePath, targetPath);
}

export async function createWorktree(input: CreateWorktreeInput): Promise<string> {
  const projectDir = join(input.worktreeBaseDir, input.projectId);
  const worktreePath = worktreePathFor(input.worktreeBaseDir, input.projectId, input.sessionId);
  mkdirSync(projectDir, { recursive: true });

  await withWorkspaceGitLock(input.repoPath, async () => {
    await pruneWorktrees(input.repoPath);
    await fetchOrigin(input.repoPath);
    const defaultBranchRef = await resolveFreshBranchRef(input.repoPath, input.defaultBranch, {
      useRemoteWhenCheckedOutDirty: true,
      ...(input.aroundFastForward ? { aroundFastForward: input.aroundFastForward } : {}),
    });
    const branchExistsLocally = await refExists(input.repoPath, `refs/heads/${input.branch}`);

    if (branchExistsLocally) {
      if (input.branch !== input.defaultBranch) {
        await resolveFreshBranchRef(input.repoPath, input.branch);
      }
      await git(input.repoPath, "worktree", "add", worktreePath, input.branch);
    } else {
      let baseRef = defaultBranchRef;
      let baseIsDefaultBranch = true;
      if (input.branch !== input.defaultBranch) {
        const branchRef = await resolveFreshBranchRef(input.repoPath, input.branch);
        if (branchRef !== input.branch) {
          baseRef = branchRef;
          baseIsDefaultBranch = false;
        }
      }
      if (
        baseIsDefaultBranch &&
        (await gitExitCode(
          input.repoPath,
          "rev-parse",
          "--verify",
          "--quiet",
          `${baseRef}^{commit}`,
        )) !== 0
      ) {
        throw new Error(
          `defaultBranch "${input.defaultBranch}" does not exist in ${input.repoPath} (project ${input.projectId}): spawn with --worktree <branch>, or fix projects.${input.projectId}.defaultBranch (an isolated stand regenerates it on restart)`,
        );
      }
      const tracking =
        baseIsDefaultBranch && input.branch !== input.defaultBranch ? ["--no-track"] : [];
      await git(
        input.repoPath,
        "worktree",
        "add",
        ...tracking,
        "-b",
        input.branch,
        worktreePath,
        baseRef,
      );
    }
  });

  try {
    for (const relativePath of input.symlinks) {
      applySymlink(input.repoPath, worktreePath, relativePath);
    }
  } catch (error) {
    await removeWorktree(input.repoPath, worktreePath);
    throw error;
  }

  return worktreePath;
}

export async function removeWorktree(
  repoPath: string,
  worktreePath: string,
  guard?: () => Promise<void> | void,
): Promise<void> {
  // The fallback stays under the lock: a join that binds meanwhile (any process) waits, then
  // finds the checkout gone. No lock, no deletion.
  await withWorkspaceGitLock(repoPath, async () => {
    await guard?.();
    try {
      await git(repoPath, "worktree", "remove", "--force", worktreePath);
      return;
    } catch {
      // Fall back to direct removal below.
    }
    await guard?.();
    try {
      rmSync(worktreePath, { recursive: true, force: true });
    } catch {
      // Root-owned files (e.g. from Docker) block rmSync; escalate via sudo.
      execFileSync("sudo", ["rm", "-rf", worktreePath]);
    }
  });
}

export async function resolveRepoPathFromWorktree(
  worktreePath: string,
): Promise<string | undefined> {
  try {
    const gitCommonDir = await git(
      worktreePath,
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    );
    return basename(gitCommonDir) === ".git" ? dirname(gitCommonDir) : undefined;
  } catch {
    return undefined;
  }
}

export function workspaceExists(worktreePath: string): boolean {
  try {
    return statSync(worktreePath).isDirectory();
  } catch {
    return false;
  }
}

export function probeWorkspace(worktreePath: string): {
  exists: boolean;
  missing: boolean;
  diagnostic?: string;
} {
  if (!worktreePath) {
    return { exists: false, missing: false };
  }
  try {
    return { exists: statSync(worktreePath).isDirectory(), missing: false };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { exists: false, missing: true };
    return {
      exists: false,
      missing: false,
      diagnostic: `workspace stat failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export async function isGitWorktree(worktreePath: string): Promise<boolean> {
  if (!workspaceExists(worktreePath)) {
    return false;
  }
  return (await gitExitCode(worktreePath, "rev-parse", "--git-dir")) === 0;
}

export interface ProjectWorkspaceCheckInput {
  projectId: string;
  path: string;
  defaultBranch: string;
  worktree: boolean;
  /** Non-terminal --shared sessions working in `path`; named in the D4 detail. */
  sharedSessionIds: string[];
}

// D1-D3: doctor's per-project path/git/branch validation, composed from the
// already-exported `probeWorkspace`/`isGitWorktree` primitives plus the
// lock-free `branchRefsExist` (D3 deliberately does NOT use `branchStatus`
// production spawn logic uses — that routes through a real `.git` lock-file
// write and `git worktree prune`, which a read-only doctor check must never
// do). D2/D3 are only attempted once the prior check in the chain passed
// (matching `isGitWorktree`'s own internal `workspaceExists` guard), and are
// skipped entirely when `worktree` is off (a non-worktree project never needs a git
// repo at `path` or a resolvable `defaultBranch`).
export async function checkProjectWorkspace(
  input: ProjectWorkspaceCheckInput,
): Promise<HostInstallCheck[]> {
  const { projectId, path, defaultBranch, worktree } = input;
  const checks: HostInstallCheck[] = [];

  const { exists } = probeWorkspace(path);
  checks.push({
    id: `project-path-exists:${projectId}`,
    ok: exists,
    severity: "error",
    detail: exists ? `${path} exists` : `${path} does not exist`,
    ...(exists ? {} : { fix: `create ${path} or fix projects.${projectId}.path in spur.yaml` }),
  });
  if (!exists || !worktree) {
    return checks;
  }

  // `isGitWorktree`/`branchRefsExist` route every git failure through an exit
  // code (never a throw), so the only way `withTimeout` rejects is the timeout
  // itself. A timeout is "could not determine within the budget" (slow disk /
  // heavy I/O), not a proven failure — surface it as a `warn` rather than a
  // hard `error` that would exit non-zero on an otherwise-healthy repo.
  let isRepo: boolean;
  try {
    isRepo = await withTimeout(
      isGitWorktree(path),
      PROJECT_GIT_CHECK_TIMEOUT_MS,
      `git rev-parse --git-dir timed out for ${path}`,
    );
  } catch (error) {
    checks.push({
      id: `project-path-is-git-repo:${projectId}`,
      ok: false,
      severity: "warn",
      detail: `could not determine whether ${path} is a git repository: ${errorMessage(error)}`,
    });
    return checks;
  }
  checks.push({
    id: `project-path-is-git-repo:${projectId}`,
    ok: isRepo,
    severity: "error",
    detail: isRepo ? `${path} is a git repository` : `${path} is not a git repository`,
    ...(isRepo
      ? {}
      : { fix: `initialize a git repo at ${path} or fix projects.${projectId}.path in spur.yaml` }),
  });
  if (!isRepo) {
    return checks;
  }

  let status: { exists: boolean; remote: boolean };
  try {
    status = await withTimeout(
      branchRefsExist(path, defaultBranch),
      PROJECT_GIT_CHECK_TIMEOUT_MS,
      `branch lookup timed out for ${path}`,
    );
  } catch (error) {
    checks.push({
      id: `project-default-branch-resolves:${projectId}`,
      ok: false,
      severity: "warn",
      detail: `could not determine whether defaultBranch "${defaultBranch}" resolves in ${path}: ${errorMessage(error)}`,
    });
    return checks;
  }
  // A branch that only exists as a local ref (never pushed) or only as
  // `origin/<branch>` (never checked out) are both legitimately resolvable at
  // spawn time — matches `resolveFreshBranchRef`'s own precedence.
  const resolvable = status.exists || status.remote;
  checks.push({
    id: `project-default-branch-resolves:${projectId}`,
    ok: resolvable,
    severity: "error",
    detail: resolvable
      ? `defaultBranch "${defaultBranch}" resolves (local:${status.exists} remote:${status.remote})`
      : `defaultBranch "${defaultBranch}" does not exist locally or at origin`,
    ...(resolvable
      ? {}
      : { fix: `fix projects.${projectId}.defaultBranch or push/create the branch` }),
  });
  if (!resolvable) {
    return checks;
  }

  // D4: the checkout spawn fast-forwards defaultBranch in. Off defaultBranch or
  // dirty, spawn updates only the ref and a merged spur.yaml never reaches disk.
  let checkout: ProjectCheckoutState;
  try {
    checkout = await withTimeout(
      inspectProjectCheckout(path),
      PROJECT_GIT_CHECK_TIMEOUT_MS,
      `checkout inspection timed out for ${path}`,
    );
  } catch (error) {
    checks.push({
      id: `project-checkout-current:${projectId}`,
      ok: false,
      severity: "warn",
      detail: `could not determine the checkout state of ${path}: ${errorMessage(error)}`,
    });
    return checks;
  }
  const onDefaultBranch = checkout.branch === defaultBranch;
  const current = onDefaultBranch && !checkout.uncommittedChanges;
  const problems = [
    ...(onDefaultBranch
      ? []
      : [
          `${path} is on ${checkout.branch ?? "detached HEAD"}, not defaultBranch "${defaultBranch}"`,
        ]),
    ...(checkout.uncommittedChanges ? ["uncommitted changes present"] : []),
    ...(!current && input.sharedSessionIds.length > 0
      ? [`shared sessions: ${input.sharedSessionIds.join(", ")}`]
      : []),
  ];
  checks.push({
    id: `project-checkout-current:${projectId}`,
    ok: current,
    severity: "warn",
    detail: current ? `${path} is on defaultBranch "${defaultBranch}", clean` : problems.join("; "),
    ...(current
      ? {}
      : {
          fix: `commit work on its own branch, end shared sessions, check out ${defaultBranch} in ${path}`,
        }),
  });
  return checks;
}

/** `readOnly` adds --no-optional-locks so a doctor read never writes .git. */
export async function hasUncommittedChanges(
  worktreePath: string,
  ignoredPaths: string[] = [],
  options: { readOnly?: boolean } = {},
): Promise<boolean> {
  const output = await git(
    worktreePath,
    ...(options.readOnly ? ["--no-optional-locks"] : []),
    "status",
    "--short",
    // The probe names untracked files itself: `status.showUntrackedFiles=no` must not hide them.
    ...(options.readOnly ? ["--untracked-files=normal"] : []),
    "--",
    ".",
    ...ignoredPaths.map((path) => `:(exclude)${path}`),
  );
  return output.trim().length > 0;
}

export async function hasUnpushedCommits(worktreePath: string): Promise<boolean> {
  const upstream = await tryGit(
    worktreePath,
    "rev-parse",
    "--abbrev-ref",
    "--symbolic-full-name",
    "@{upstream}",
  );
  if (upstream) {
    return (await gitExitCode(worktreePath, "merge-base", "--is-ancestor", "HEAD", upstream)) !== 0;
  }

  const remoteContainingHead = await git(worktreePath, "branch", "-r", "--contains", "HEAD");
  return remoteContainingHead.trim().length === 0;
}
