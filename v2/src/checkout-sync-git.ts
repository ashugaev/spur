import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, mkdtemp, readdir, realpath, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { withWorkspaceGitLock } from "./workspace.js";

const NETWORK_TIMEOUT_MS = 60_000;
const LOCAL_TIMEOUT_MS = 60_000;
const SCAN_TIMEOUT_MS = 120_000;
const PROBE_TIMEOUT_MS = 10_000;
const MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const LS_TREE_CHUNK = 500;
const DEFAULT_SCANNER = "gitleaks";
const DEFAULT_GITLEAKS_CONFIG = "[extend]\nuseDefault = true\n";
const OPERATION_MARKERS = [
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "BISECT_LOG",
  "rebase-merge",
  "rebase-apply",
];

export type CheckoutSkipReason =
  | "not_git"
  | "not_repo_root"
  | "no_origin"
  | "index_locked"
  | "operation_in_progress"
  | "no_remote_branch"
  | "unborn_head"
  | "submodule_dirty"
  | "lfs_dirty"
  | "ignored_overwrite";

export interface CheckoutState {
  headSha: string;
  branch: string | null;
  localSha: string | null;
  originSha: string;
  root: string;
}

export type ProbeResult =
  | { kind: "skip"; reason: CheckoutSkipReason }
  | { kind: "fetch_failed"; message: string }
  | { kind: "clean_equal" }
  | { kind: "align"; state: CheckoutState }
  | { kind: "rescue"; state: CheckoutState };

export type ScanResult =
  | { kind: "clean" }
  | { kind: "leak" }
  | { kind: "scanner_missing" }
  | { kind: "scan_error"; message: string };

export type PushResult = { ok: true } | { ok: false; message: string };

export type MutationResult =
  | { kind: "done"; skippedLinks: string[] }
  | { kind: "changed" }
  | { kind: "skip"; reason: CheckoutSkipReason | "live_session" }
  | { kind: "failed"; message: string };

export interface CheckoutSyncGit {
  probe(path: string, defaultBranch: string): Promise<ProbeResult>;
  snapshotTree(path: string): Promise<string>;
  scannerAvailable(): Promise<boolean>;
  createRescueCommit(
    path: string,
    defaultBranch: string,
    state: CheckoutState,
    tree: string,
    message: { projectId: string; stamp: string },
  ): Promise<string>;
  createRescueRef(path: string, ref: string, commit: string): Promise<void>;
  scan(path: string, defaultBranch: string, commit: string): Promise<ScanResult>;
  push(path: string, commit: string, branch: string): Promise<PushResult>;
  // `isLive` is asked under the workspace lock right before the checkout.
  align(
    path: string,
    defaultBranch: string,
    state: CheckoutState,
    isLive: () => Promise<boolean>,
  ): Promise<MutationResult>;
  reset(
    path: string,
    defaultBranch: string,
    state: CheckoutState,
    snapshot: string,
    isLive: () => Promise<boolean>,
  ): Promise<MutationResult>;
}

interface GitRun {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

interface GitRunOptions {
  timeoutMs?: number;
  env?: Record<string, string>;
  readOnly?: boolean;
  input?: string;
}

function runGit(cwd: string, args: string[], options: GitRunOptions = {}): Promise<GitRun> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    LC_ALL: "C",
    ...(options.readOnly ? { GIT_OPTIONAL_LOCKS: "0" } : {}),
    ...options.env,
  };
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, options.timeoutMs ?? LOCAL_TIMEOUT_MS);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      if (stdout.length > MAX_BUFFER_BYTES) child.kill("SIGKILL");
    });
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < 64 * 1024) stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(options.input);
  });
}

async function gitOk(cwd: string, args: string[], options: GitRunOptions = {}): Promise<string> {
  const result = await runGit(cwd, args, options);
  if (result.code !== 0) {
    const why = result.timedOut ? "timed out" : result.stderr.trim() || `exit ${result.code}`;
    throw new Error(`git ${args[0] ?? ""} failed: ${why}`);
  }
  return result.stdout;
}

async function gitText(
  cwd: string,
  args: string[],
  options: GitRunOptions = {},
): Promise<string | null> {
  const result = await runGit(cwd, args, { readOnly: true, ...options });
  return result.code === 0 ? result.stdout.trim() : null;
}

function nulList(output: string): string[] {
  return output.split("\0").filter((entry) => entry.length > 0);
}

async function isAncestor(cwd: string, sha: string, of: string): Promise<boolean> {
  const result = await runGit(cwd, ["merge-base", "--is-ancestor", sha, of], { readOnly: true });
  if (result.code === 0) return true;
  if (result.code === 1) return false;
  throw new Error(`git merge-base failed: ${result.stderr.trim() || `exit ${result.code}`}`);
}

async function networkEnv(cwd: string): Promise<Record<string, string>> {
  if (process.env["GIT_SSH_COMMAND"]) return {};
  const configured = await gitText(cwd, ["config", "core.sshCommand"]);
  return configured ? {} : { GIT_SSH_COMMAND: "ssh -o BatchMode=yes" };
}

function originRef(defaultBranch: string): string {
  return `refs/remotes/origin/${defaultBranch}`;
}

interface StatusEntry {
  path: string;
  unmerged: boolean;
  submoduleDirty: boolean;
}

function parseStatus(output: string): { entries: StatusEntry[]; embedded: string[] } {
  const tokens = output.split("\0");
  const entries: StatusEntry[] = [];
  const embedded: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] ?? "";
    if (token.length === 0) continue;
    const kind = token[0];
    if (kind === "?") {
      // An untracked embedded repository shows as "dir/"; never captured, never touched.
      if (token.endsWith("/")) {
        embedded.push(token.slice(2));
        continue;
      }
      entries.push({ path: token.slice(2), unmerged: false, submoduleDirty: false });
    } else if (kind === "1" || kind === "2") {
      const fields = token.split(" ");
      const sub = fields[2] ?? "N...";
      const head = kind === "1" ? 8 : 9;
      entries.push({
        path: fields.slice(head).join(" "),
        unmerged: false,
        submoduleDirty: sub.startsWith("S") && /[CMU]/.test(sub.slice(1)),
      });
      if (kind === "2") index += 1;
    } else if (kind === "u") {
      const fields = token.split(" ");
      entries.push({ path: fields.slice(10).join(" "), unmerged: true, submoduleDirty: false });
    }
  }
  return { entries, embedded };
}

async function operationBusy(gitDir: string): Promise<"index_locked" | "operation" | null> {
  if (existsSync(join(gitDir, "index.lock"))) return "index_locked";
  if (OPERATION_MARKERS.some((marker) => existsSync(join(gitDir, marker)))) return "operation";
  return null;
}

async function statusOutput(path: string): Promise<string> {
  return gitOk(
    path,
    ["status", "--porcelain=v2", "-z", "--untracked-files=all", "--ignore-submodules=none"],
    { readOnly: true },
  );
}

async function readStatus(path: string): Promise<StatusEntry[]> {
  return parseStatus(await statusOutput(path)).entries;
}

async function resolveRefs(
  path: string,
  defaultBranch: string,
): Promise<{ headSha: string | null; branch: string | null; localSha: string | null }> {
  return {
    branch: await gitText(path, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
    headSha: await gitText(path, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]),
    localSha: await gitText(path, [
      "rev-parse",
      "--verify",
      "--quiet",
      `refs/heads/${defaultBranch}^{commit}`,
    ]),
  };
}

async function lfsPaths(path: string, paths: string[]): Promise<boolean> {
  if (paths.length === 0) return false;
  const result = await runGit(path, ["check-attr", "-z", "--stdin", "filter"], {
    readOnly: true,
    input: `${paths.join("\0")}\0`,
  });
  if (result.code !== 0) throw new Error("git check-attr failed");
  const fields = result.stdout.split("\0");
  for (let index = 0; index + 2 < fields.length; index += 3) {
    if (fields[index + 2] === "lfs") return true;
  }
  return false;
}

// One collision rule for every local entry git will not capture and the
// checkout will not preserve: ignored files and directories, and untracked
// embedded repositories. Against the full target tree, a conflict is
// (a) a target blob at the entry or at any ancestor of it, or
// (b) a non-directory entry (file, symlink, embedded repo root) where the
//     target needs a directory, i.e. has a path beneath it.
// An ignored plain directory only merges with target files beneath it.
// Case-insensitive checkouts alias spellings (Foo.txt is foo.txt): every path
// comparison against the target tree folds both sides with this one helper.
async function pathFolding(
  path: string,
): Promise<{ fold: (value: string) => string; active: boolean }> {
  const active = (await gitText(path, ["config", "--bool", "core.ignorecase"])) === "true";
  return {
    active,
    fold: active ? (value) => value.normalize("NFC").toLowerCase() : (value) => value,
  };
}

async function targetCollision(path: string, defaultBranch: string): Promise<boolean> {
  const ignored = nulList(
    await gitOk(
      path,
      ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"],
      { readOnly: true },
    ),
  );
  const embedded = parseStatus(await statusOutput(path)).embedded;
  // Case-insensitive checkouts collide on spelling aliases: fold both sides.
  const { fold } = await pathFolding(path);
  const protectedEntries = [
    ...ignored.map((entry) => ({
      path: fold(entry.replace(/\/$/, "")),
      plainDir: entry.endsWith("/"),
    })),
    ...embedded.map((entry) => ({ path: fold(entry.replace(/\/$/, "")), plainDir: false })),
  ];
  if (protectedEntries.length === 0) return false;
  const blobList = nulList(
    await gitOk(path, ["ls-tree", "-r", "-z", "--name-only", originRef(defaultBranch)], {
      readOnly: true,
    }),
  );
  const blobs = new Set(blobList.map(fold));
  const directories = new Set<string>();
  for (const blob of blobs) {
    const parts = blob.split("/");
    for (let end = 1; end < parts.length; end += 1) directories.add(parts.slice(0, end).join("/"));
  }
  for (const entry of protectedEntries) {
    const parts = entry.path.split("/");
    for (let end = 1; end <= parts.length; end += 1) {
      if (blobs.has(parts.slice(0, end).join("/"))) return true;
    }
    if (!entry.plainDir && directories.has(entry.path)) return true;
    if (entry.plainDir) {
      // Wholly ignored directory: any target file under it that already exists
      // on disk (or whose parent chain holds a non-directory) would be overwritten.
      for (const blob of blobList) {
        if (fold(blob).startsWith(`${entry.path}/`) && (await occupiesDisk(path, blob))) {
          return true;
        }
      }
    }
  }
  return false;
}

async function occupiesDisk(root: string, blob: string): Promise<boolean> {
  const parts = blob.split("/");
  let current = root;
  for (let index = 0; index < parts.length; index += 1) {
    current = join(current, parts[index] ?? "");
    try {
      const info = await lstat(current);
      if (index === parts.length - 1 || !info.isDirectory()) return true;
    } catch {
      return false;
    }
  }
  return false;
}

async function withScratch<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "spur-checkout-sync-"));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// Opaque snapshot id: "<worktree tree>", plus ":<index tree>" when the staged
// state differs from both HEAD and the worktree (staged content would be lost).
async function snapshotTree(path: string): Promise<string> {
  const worktree = await withScratch(async (dir) => {
    const env = { GIT_INDEX_FILE: join(dir, "index") };
    await gitOk(path, ["read-tree", "HEAD"], { env });
    // Untracked embedded repos stay out of the snapshot entirely (an unborn
    // one would make `add -A` fail).
    const embedded = parseStatus(await statusOutput(path)).embedded;
    await gitOk(
      path,
      [
        "add",
        "-A",
        "--",
        ".",
        ...embedded.map((entry) => `:(exclude,literal)${entry.replace(/\/$/, "")}`),
      ],
      { env },
    );
    return (await gitOk(path, ["write-tree"], { env })).trim();
  });
  const index = (await gitOk(path, ["write-tree"])).trim();
  const head = (await gitOk(path, ["rev-parse", "HEAD^{tree}"], { readOnly: true })).trim();
  return index === head || index === worktree ? worktree : `${worktree}:${index}`;
}

function splitSnapshot(snapshot: string): { worktree: string; index: string | null } {
  const [worktree = "", index] = snapshot.split(":");
  return { worktree, index: index ?? null };
}

async function probe(path: string, defaultBranch: string): Promise<ProbeResult> {
  const skip = (reason: CheckoutSkipReason): ProbeResult => ({ kind: "skip", reason });
  if (!existsSync(path)) return skip("not_git");
  const toplevel = await gitText(path, [
    "rev-parse",
    "--path-format=absolute",
    "--show-toplevel",
    "--git-dir",
  ]);
  if (toplevel === null) return skip("not_git");
  const [top = "", gitDir = ""] = toplevel.split("\n");
  const root = await realpath(top);
  if (root !== (await realpath(path))) return skip("not_repo_root");
  if ((await gitText(path, ["remote", "get-url", "origin"])) === null) return skip("no_origin");
  const busy = await operationBusy(gitDir);
  if (busy === "index_locked") return skip("index_locked");
  if (busy === "operation") return skip("operation_in_progress");

  const fetched = await withWorkspaceGitLock(path, async () =>
    runGit(
      path,
      [
        "fetch",
        "--quiet",
        "--no-tags",
        "origin",
        `+refs/heads/${defaultBranch}:${originRef(defaultBranch)}`,
      ],
      { timeoutMs: NETWORK_TIMEOUT_MS, env: await networkEnv(path) },
    ),
  ).catch((error: unknown) => ({
    code: -1,
    stdout: "",
    stderr: error instanceof Error ? error.message : String(error),
    timedOut: false,
  }));
  if (fetched.code !== 0) {
    return {
      kind: "fetch_failed",
      message: fetched.timedOut ? "fetch timed out" : fetched.stderr.trim() || "fetch failed",
    };
  }

  const originSha = await gitText(path, [
    "rev-parse",
    "--verify",
    "--quiet",
    `${originRef(defaultBranch)}^{commit}`,
  ]);
  if (originSha === null) return skip("no_remote_branch");
  const { headSha, branch, localSha } = await resolveRefs(path, defaultBranch);
  if (headSha === null) return skip("unborn_head");

  const entries = await readStatus(path);
  if (entries.some((entry) => entry.unmerged)) return skip("operation_in_progress");
  if (entries.some((entry) => entry.submoduleDirty)) return skip("submodule_dirty");
  if (
    await lfsPaths(
      path,
      entries.map((entry) => entry.path),
    )
  )
    return skip("lfs_dirty");

  const state: CheckoutState = { headSha, branch, localSha, originSha, root };
  const clean = entries.length === 0;
  if (clean && branch === defaultBranch && headSha === originSha && localSha === headSha) {
    return { kind: "clean_equal" };
  }
  if (await targetCollision(path, defaultBranch)) {
    return skip("ignored_overwrite");
  }
  const origin = originRef(defaultBranch);
  const unique =
    !clean ||
    !(await isAncestor(path, headSha, origin)) ||
    (localSha !== null && !(await isAncestor(path, localSha, origin)));
  return { kind: unique ? "rescue" : "align", state };
}

async function createRescueCommit(
  path: string,
  defaultBranch: string,
  state: CheckoutState,
  snapshot: string,
  message: { projectId: string; stamp: string },
): Promise<string> {
  const { worktree: tree, index } = splitSnapshot(snapshot);
  const identity = "Spur";
  const email = "spur-checkout-sync@localhost";
  const commitEnv = {
    GIT_AUTHOR_NAME: identity,
    GIT_COMMITTER_NAME: identity,
    GIT_AUTHOR_EMAIL: email,
    GIT_COMMITTER_EMAIL: email,
  };
  const parents = ["-p", state.headSha];
  if (index !== null) {
    const staged = (
      await gitOk(
        path,
        [
          "commit-tree",
          index,
          "-p",
          state.headSha,
          "-m",
          `Spur checkout sync staged ${message.stamp}`,
        ],
        { env: commitEnv },
      )
    ).trim();
    parents.push("-p", staged);
  }
  if (
    state.localSha !== null &&
    state.localSha !== state.headSha &&
    !(await isAncestor(path, state.localSha, originRef(defaultBranch))) &&
    !(await isAncestor(path, state.localSha, state.headSha))
  ) {
    parents.push("-p", state.localSha);
  }
  const body = [
    `HEAD ${state.headSha} ${state.branch ?? "detached"}`,
    `${defaultBranch} ${state.localSha ?? "none"}`,
    `origin/${defaultBranch} ${state.originSha}`,
  ].join("\n");
  return (
    await gitOk(
      path,
      [
        "commit-tree",
        tree,
        ...parents,
        "-m",
        `Spur checkout sync rescue ${message.projectId} ${message.stamp}`,
        "-m",
        body,
      ],
      {
        env: commitEnv,
      },
    )
  ).trim();
}

async function createRescueRef(path: string, ref: string, commit: string): Promise<void> {
  await gitOk(path, ["update-ref", ref, commit, ""]);
}

function pipeScan(
  git: ChildProcess,
  scanner: ChildProcess,
  timeoutMs: number,
): Promise<ScanResult> {
  return new Promise((resolve) => {
    let gitCode: number | null | undefined;
    let scannerCode: number | null | undefined;
    let settled = false;
    let gitErr = "";
    const finish = (result: ScanResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      git.kill("SIGKILL");
      scanner.kill("SIGKILL");
      resolve(result);
    };
    const timer = setTimeout(
      () => finish({ kind: "scan_error", message: "scan timed out" }),
      timeoutMs,
    );
    const settle = (): void => {
      if (gitCode === undefined || scannerCode === undefined) return;
      if (gitCode !== 0) {
        finish({ kind: "scan_error", message: gitErr.trim() || `git log exit ${gitCode}` });
      } else if (scannerCode === 0) {
        finish({ kind: "clean" });
      } else if (scannerCode === 3) {
        finish({ kind: "leak" });
      } else {
        finish({ kind: "scan_error", message: `scanner exit ${scannerCode}` });
      }
    };
    git.stderr?.on("data", (chunk: Buffer) => {
      if (gitErr.length < 4096) gitErr += chunk.toString("utf8");
    });
    scanner.stdin?.on("error", () => {});
    scanner.stdout?.resume();
    scanner.stderr?.resume();
    git.on("error", (error) => finish({ kind: "scan_error", message: error.message }));
    scanner.on("error", (error: NodeJS.ErrnoException) =>
      finish(
        error.code === "ENOENT"
          ? { kind: "scanner_missing" }
          : { kind: "scan_error", message: error.message },
      ),
    );
    git.on("close", (code) => {
      gitCode = code;
      settle();
    });
    scanner.on("close", (code) => {
      scannerCode = code;
      settle();
    });
    if (git.stdout && scanner.stdin) git.stdout.pipe(scanner.stdin);
  });
}

async function scan(
  path: string,
  defaultBranch: string,
  commit: string,
  scannerBinary: string,
): Promise<ScanResult> {
  const origin = originRef(defaultBranch);
  return withScratch(async (dir) => {
    const configPath = join(dir, "gitleaks.toml");
    const originConfig = await gitText(path, ["show", `${origin}:.gitleaks.toml`]);
    await writeFile(
      configPath,
      originConfig !== null ? `${originConfig}\n` : DEFAULT_GITLEAKS_CONFIG,
    );
    return withScratch(async (emptyDir) => {
      const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" };
      const scannerEnv = { ...process.env };
      delete scannerEnv["GITLEAKS_CONFIG"];
      delete scannerEnv["GITLEAKS_CONFIG_TOML"];
      const gitChild = spawn(
        "git",
        [
          "-c",
          "core.hooksPath=/dev/null",
          "--no-pager",
          "log",
          "-p",
          "-m",
          "--text",
          "--no-ext-diff",
          "--no-textconv",
          "--no-color",
          commit,
          `^${origin}`,
        ],
        { cwd: path, env: gitEnv, stdio: ["ignore", "pipe", "pipe"] },
      );
      const scannerChild = spawn(
        scannerBinary,
        [
          "stdin",
          "--no-banner",
          "--no-color",
          "--redact",
          "--log-level",
          "error",
          "--exit-code",
          "3",
          "--ignore-gitleaks-allow",
          "-c",
          configPath,
          "-i",
          emptyDir,
        ],
        { cwd: emptyDir, env: scannerEnv, stdio: ["pipe", "pipe", "pipe"] },
      );
      return pipeScan(gitChild, scannerChild, SCAN_TIMEOUT_MS);
    });
  });
}

async function scannerAvailable(scannerBinary: string, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(scannerBinary, ["version"], { stdio: "ignore" });
    // A hung probe counts as unavailable: it runs inside the sync fence.
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve(false);
    }, timeoutMs);
    child.on("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
    child.on("close", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

async function push(path: string, commit: string, branch: string): Promise<PushResult> {
  try {
    const result = await runGit(
      path,
      ["push", "--no-verify", "--porcelain", "origin", `${commit}:refs/heads/${branch}`],
      { timeoutMs: NETWORK_TIMEOUT_MS, env: await networkEnv(path) },
    );
    if (result.code === 0) return { ok: true };
    return {
      ok: false,
      message: result.timedOut ? "push timed out" : result.stderr.trim() || "push failed",
    };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

// Re-reads under the workspace lock what the probe saw. Any drift means the
// operator or an agent touched the checkout since: abort, never reset.
async function stateUnchanged(
  path: string,
  defaultBranch: string,
  state: CheckoutState,
): Promise<{ same: boolean; entries: StatusEntry[] }> {
  const gitDir = await gitText(path, ["rev-parse", "--path-format=absolute", "--git-dir"]);
  if (gitDir === null || (await operationBusy(gitDir)) !== null)
    return { same: false, entries: [] };
  const refs = await resolveRefs(path, defaultBranch);
  const entries = await readStatus(path);
  const same =
    refs.headSha === state.headSha &&
    refs.branch === state.branch &&
    refs.localSha === state.localSha &&
    (await gitText(path, ["rev-parse", "--verify", "--quiet", originRef(defaultBranch)])) ===
      state.originSha;
  return { same, entries };
}

async function align(
  path: string,
  defaultBranch: string,
  state: CheckoutState,
  isLive: () => Promise<boolean>,
): Promise<MutationResult> {
  try {
    return await withWorkspaceGitLock(path, async (): Promise<MutationResult> => {
      const current = await stateUnchanged(path, defaultBranch, state);
      if (!current.same || current.entries.length > 0) return { kind: "changed" };
      if (await isLive()) return { kind: "skip", reason: "live_session" };
      if (await targetCollision(path, defaultBranch)) {
        return { kind: "skip", reason: "ignored_overwrite" };
      }
      await gitOk(path, ["checkout", "-B", defaultBranch, originRef(defaultBranch)]);
      return { kind: "done", skippedLinks: [] };
    });
  } catch (error) {
    return { kind: "failed", message: error instanceof Error ? error.message : String(error) };
  }
}

function insideRoot(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root + sep);
}

// True when every component of `dir` below `root` is a real directory, never a
// symlink: unlink/rmdir must not follow a link, even one that stays in the repo.
async function isPlainDirChain(root: string, dir: string): Promise<boolean> {
  let current = root;
  for (const part of dir
    .slice(root.length)
    .split(sep)
    .filter((item) => item.length > 0)) {
    current = join(current, part);
    try {
      if (!(await lstat(current)).isDirectory()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

async function removeCaptured(root: string, paths: string[]): Promise<string[]> {
  const skipped: string[] = [];
  const parents = new Set<string>();
  for (const entry of paths) {
    const full = join(root, entry);
    if (!(await isPlainDirChain(root, dirname(full)))) {
      // Missing parent: nothing to remove. Link or file in the way: leave alone.
      try {
        await lstat(dirname(full));
        skipped.push(entry);
      } catch {
        // already gone
      }
      continue;
    }
    try {
      const info = await lstat(full);
      if (info.isFile() || info.isSymbolicLink()) await unlink(full);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    parents.add(dirname(full));
  }
  const ordered = [...parents].sort((left, right) => right.length - left.length);
  for (const start of ordered) {
    let dir = start;
    while (dir !== root && insideRoot(root, dir)) {
      if (!(await isPlainDirChain(root, dir)) || (await readdir(dir)).length > 0) break;
      try {
        await rmdir(dir);
      } catch {
        break;
      }
      dir = dirname(dir);
    }
  }
  return skipped;
}

async function reset(
  path: string,
  defaultBranch: string,
  state: CheckoutState,
  snapshot: string,
  isLive: () => Promise<boolean>,
): Promise<MutationResult> {
  const { worktree: tree } = splitSnapshot(snapshot);
  try {
    return await withWorkspaceGitLock(path, async (): Promise<MutationResult> => {
      const current = await stateUnchanged(path, defaultBranch, state);
      if (!current.same) return { kind: "changed" };
      if ((await snapshotTree(path)) !== snapshot) return { kind: "changed" };
      if (await isLive()) return { kind: "skip", reason: "live_session" };
      if (await targetCollision(path, defaultBranch)) {
        return { kind: "skip", reason: "ignored_overwrite" };
      }
      const captured = nulList(
        await gitOk(
          path,
          ["diff", "--name-only", "-z", "--no-renames", "--diff-filter=A", "HEAD", tree],
          { readOnly: true },
        ),
      );
      await gitOk(path, ["checkout", "-f", "-B", defaultBranch, originRef(defaultBranch)]);
      const { fold, active } = await pathFolding(path);
      const onOrigin = new Set<string>();
      if (active) {
        // An aliased spelling is not listed by a literal pathspec: take the whole tree.
        const listed = await gitOk(
          path,
          ["ls-tree", "-r", "-z", "--name-only", originRef(defaultBranch)],
          { readOnly: true },
        );
        for (const entry of nulList(listed)) onOrigin.add(fold(entry));
      } else {
        for (let start = 0; start < captured.length; start += LS_TREE_CHUNK) {
          const listed = await gitOk(
            path,
            [
              "ls-tree",
              "-r",
              "-z",
              "--name-only",
              originRef(defaultBranch),
              "--",
              ...captured.slice(start, start + LS_TREE_CHUNK),
            ],
            { readOnly: true, env: { GIT_LITERAL_PATHSPECS: "1" } },
          );
          for (const entry of nulList(listed)) onOrigin.add(entry);
        }
      }
      const skippedLinks = await removeCaptured(
        state.root,
        captured.filter((entry) => !onOrigin.has(fold(entry))),
      );
      return { kind: "done", skippedLinks };
    });
  } catch (error) {
    return { kind: "failed", message: error instanceof Error ? error.message : String(error) };
  }
}

export function createCheckoutSyncGit(
  options: { scanner?: string; probeTimeoutMs?: number } = {},
): CheckoutSyncGit {
  const scannerBinary = options.scanner ?? DEFAULT_SCANNER;
  return {
    probe,
    snapshotTree,
    scannerAvailable: () =>
      scannerAvailable(scannerBinary, options.probeTimeoutMs ?? PROBE_TIMEOUT_MS),
    createRescueCommit,
    createRescueRef,
    scan: (path, defaultBranch, commit) => scan(path, defaultBranch, commit, scannerBinary),
    push,
    align,
    reset,
  };
}
