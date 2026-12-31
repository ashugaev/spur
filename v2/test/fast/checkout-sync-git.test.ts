import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createCheckoutSyncGit,
  type CheckoutState,
  type CheckoutSyncGit,
} from "../../src/checkout-sync-git.js";
import { withWorkspaceGitLock } from "../../src/workspace.js";
import { createTempDir } from "../helpers/common.js";

const STAMP = "20260101T000000Z";
const notLive = async (): Promise<boolean> => false;

function git(cwd: string, ...args: string[]): string {
  // Test setup must not run the host's global hooks; the code under test disables them itself.
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function commitFile(cwd: string, name: string, content: string, message = `add ${name}`): void {
  mkdirSync(join(cwd, name, ".."), { recursive: true });
  writeFileSync(join(cwd, name), content);
  git(cwd, "add", name);
  git(cwd, "commit", "-m", message);
}

interface Repos {
  origin: string;
  work: string;
  other: string;
}

async function setupRepos(): Promise<Repos> {
  const root = await createTempDir("spur-checkout-sync-git-");
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  const other = join(root, "other");
  git(root, "init", "--bare", "-b", "main", origin);
  git(root, "clone", origin, work);
  for (const dir of [work]) {
    git(dir, "config", "user.name", "Test");
    git(dir, "config", "user.email", "test@example.com");
    git(dir, "checkout", "-b", "main");
  }
  commitFile(work, "README.md", "hello\n");
  git(work, "push", "origin", "main");
  git(root, "clone", origin, other);
  git(other, "config", "user.name", "Test");
  git(other, "config", "user.email", "test@example.com");
  return { origin, work, other };
}

function advanceOrigin(repos: Repos, name = "upstream.txt", content = "up\n"): string {
  git(repos.other, "pull", "-q", "origin", "main");
  commitFile(repos.other, name, content);
  git(repos.other, "push", "-q", "origin", "main");
  return git(repos.other, "rev-parse", "HEAD");
}

function addNestedRepo(work: string, name: string): void {
  const nested = join(work, name);
  mkdirSync(nested);
  git(nested, "init", "-q", "-b", "main");
  git(nested, "config", "user.name", "Test");
  git(nested, "config", "user.email", "test@example.com");
  commitFile(nested, "n.txt", "n\n");
}

function fakeScanner(dir: string, body: string): string {
  const path = join(dir, "fake-scanner.sh");
  writeFileSync(path, `#!/bin/sh\ncat >/dev/null\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

async function probeRescue(sync: CheckoutSyncGit, work: string): Promise<CheckoutState> {
  const probe = await sync.probe(work, "main");
  if (probe.kind !== "rescue") throw new Error(`expected rescue, got ${JSON.stringify(probe)}`);
  return probe.state;
}

async function rescueCommit(
  sync: CheckoutSyncGit,
  work: string,
  state: CheckoutState,
): Promise<{ tree: string; commit: string }> {
  const tree = await sync.snapshotTree(work);
  const commit = await sync.createRescueCommit(work, "main", state, tree, {
    projectId: "p",
    stamp: STAMP,
  });
  return { tree, commit };
}

const HAS_GITLEAKS = spawnSync("gitleaks", ["version"], { stdio: "ignore" }).status === 0;

describe("checkout sync git", () => {
  const sync = createCheckoutSyncGit();

  it("leaves an up-to-date checkout alone", async () => {
    const { work } = await setupRepos();
    const refsBefore = git(work, "for-each-ref");
    expect(await sync.probe(work, "main")).toEqual({ kind: "clean_equal" });
    expect(git(work, "for-each-ref")).toBe(refsBefore);
  });

  it("aligns a clean behind checkout without rescue", async () => {
    const repos = await setupRepos();
    const tip = advanceOrigin(repos);
    const probe = await sync.probe(repos.work, "main");
    expect(probe.kind).toBe("align");
    if (probe.kind !== "align") return;
    expect(await sync.align(repos.work, "main", probe.state, notLive)).toEqual({
      kind: "done",
      skippedLinks: [],
    });
    expect(git(repos.work, "rev-parse", "HEAD")).toBe(tip);
    expect(git(repos.work, "for-each-ref", "refs/spur-rescue")).toBe("");

    const tip2 = advanceOrigin(repos, "second.txt");
    git(repos.work, "checkout", "-q", "--detach", "HEAD");
    const detached = await sync.probe(repos.work, "main");
    expect(detached.kind).toBe("align");
    if (detached.kind !== "align") return;
    await sync.align(repos.work, "main", detached.state, notLive);
    expect(git(repos.work, "rev-parse", "HEAD")).toBe(tip2);
    expect(git(repos.work, "symbolic-ref", "--short", "HEAD")).toBe("main");
  });

  it("rescues stray work then resets", async () => {
    const repos = await setupRepos();
    const { work } = repos;
    commitFile(work, "local-main.txt", "local main\n");
    git(work, "checkout", "-q", "-b", "feature", "HEAD~1");
    commitFile(work, "feature.txt", "feature\n");
    writeFileSync(join(work, "README.md"), "dirty\n");
    writeFileSync(join(work, "untracked.txt"), "stray\n");
    writeFileSync(join(work, ".git", "info", "exclude"), "ignored.log\n");
    writeFileSync(join(work, "ignored.log"), "keep\n");
    const nested = join(work, "nested");
    mkdirSync(nested);
    git(nested, "init", "-q", "-b", "main");
    git(nested, "config", "user.name", "Test");
    git(nested, "config", "user.email", "test@example.com");
    commitFile(nested, "n.txt", "n\n");
    const tip = advanceOrigin(repos);

    const state = await probeRescue(sync, work);
    const { tree, commit } = await rescueCommit(sync, work, state);
    expect(git(work, "ls-tree", "-r", "--name-only", tree)).toContain("untracked.txt");
    expect(git(work, "show", `${tree}:README.md`)).toBe("dirty");
    const parents = git(work, "rev-list", "--parents", "-n", "1", commit).split(" ").slice(1);
    expect(parents).toEqual([state.headSha, state.localSha]);

    const ref = `refs/spur-rescue/p/${STAMP}`;
    await sync.createRescueRef(work, ref, commit);
    await expect(sync.createRescueRef(work, ref, commit)).rejects.toThrow();
    expect(await sync.push(work, commit, `rescue/p/${STAMP}`)).toEqual({ ok: true });
    expect(git(repos.origin, "rev-parse", `refs/heads/rescue/p/${STAMP}`)).toBe(commit);

    expect(await sync.reset(work, "main", state, tree, notLive)).toEqual({
      kind: "done",
      skippedLinks: [],
    });
    expect(git(work, "rev-parse", "HEAD")).toBe(tip);
    expect(git(work, "symbolic-ref", "--short", "HEAD")).toBe("main");
    expect(git(work, "status", "--porcelain")).toBe("?? nested/");
    expect(existsSync(join(work, "untracked.txt"))).toBe(false);
    expect(existsSync(join(work, "feature.txt"))).toBe(false);
    expect(readFileSync(join(work, "README.md"), "utf8")).toBe("hello\n");
    expect(existsSync(join(work, "nested", "n.txt"))).toBe(true);
    expect(git(work, "rev-parse", ref)).toBe(commit);
  });

  it("keeps files ignored only by a dirty gitignore", async () => {
    const repos = await setupRepos();
    const { work } = repos;
    writeFileSync(join(work, ".gitignore"), "local-only.txt\n");
    writeFileSync(join(work, "local-only.txt"), "mine\n");
    advanceOrigin(repos);
    const state = await probeRescue(sync, work);
    const { tree, commit } = await rescueCommit(sync, work, state);
    expect(git(work, "ls-tree", "-r", "--name-only", tree)).not.toContain("local-only.txt");
    expect(await sync.push(work, commit, `rescue/p/${STAMP}`)).toEqual({ ok: true });
    expect((await sync.reset(work, "main", state, tree, notLive)).kind).toBe("done");
    expect(readFileSync(join(work, "local-only.txt"), "utf8")).toBe("mine\n");
  });

  it("never deletes through a symlinked parent", async () => {
    const repos = await setupRepos();
    const { work, other } = repos;
    const outside = await createTempDir("spur-checkout-sync-outside-");
    writeFileSync(join(outside, "x"), "outside\n");
    mkdirSync(join(work, "dir"));
    writeFileSync(join(work, "dir", "x"), "captured\n");
    git(other, "pull", "-q", "origin", "main");
    symlinkSync(outside, join(other, "dir"));
    git(other, "add", "dir");
    git(other, "commit", "-q", "-m", "dir becomes symlink");
    git(other, "push", "-q", "origin", "main");

    const state = await probeRescue(sync, work);
    const { tree, commit } = await rescueCommit(sync, work, state);
    expect(await sync.push(work, commit, `rescue/p/${STAMP}`)).toEqual({ ok: true });
    const result = await sync.reset(work, "main", state, tree, notLive);
    expect(result).toEqual({ kind: "done", skippedLinks: ["dir/x"] });
    expect(readFileSync(join(outside, "x"), "utf8")).toBe("outside\n");
  });

  it("preserves staged content in the rescue", async () => {
    const repos = await setupRepos();
    const { work } = repos;
    writeFileSync(join(work, "a.txt"), "staged\n");
    git(work, "add", "a.txt");
    writeFileSync(join(work, "a.txt"), "worktree\n");
    advanceOrigin(repos);
    const state = await probeRescue(sync, work);
    const snapshot = await sync.snapshotTree(work);
    expect(snapshot).toContain(":");
    const commit = await sync.createRescueCommit(work, "main", state, snapshot, {
      projectId: "p",
      stamp: STAMP,
    });
    expect(git(work, "show", `${commit}:a.txt`)).toBe("worktree");
    const parents = git(work, "rev-list", "--parents", "-n", "1", commit).split(" ").slice(1);
    expect(git(work, "show", `${parents[1]}:a.txt`)).toBe("staged");
    expect(await sync.push(work, commit, `rescue/p/${STAMP}`)).toEqual({ ok: true });
    git(work, "rm", "-q", "-f", "--cached", "a.txt");
    expect(await sync.reset(work, "main", state, snapshot, notLive)).toEqual({ kind: "changed" });
    expect(readFileSync(join(work, "a.txt"), "utf8")).toBe("worktree\n");
  });

  it("never unlinks through a symlink that stays inside the repo", async () => {
    const repos = await setupRepos();
    const { work, other } = repos;
    commitFile(work, "target/x", "tracked\n");
    git(work, "push", "-q", "origin", "main");
    mkdirSync(join(work, "d"));
    writeFileSync(join(work, "d", "x"), "captured\n");
    git(other, "pull", "-q", "origin", "main");
    symlinkSync("target", join(other, "d"));
    git(other, "add", "d");
    git(other, "commit", "-q", "-m", "d links to target");
    git(other, "push", "-q", "origin", "main");
    const state = await probeRescue(sync, work);
    const { tree, commit } = await rescueCommit(sync, work, state);
    expect(await sync.push(work, commit, `rescue/p/${STAMP}`)).toEqual({ ok: true });
    const result = await sync.reset(work, "main", state, tree, notLive);
    expect(result).toEqual({ kind: "done", skippedLinks: ["d/x"] });
    expect(readFileSync(join(work, "target", "x"), "utf8")).toBe("tracked\n");
  });

  it("rechecks ignored collisions and live sessions under the lock", async () => {
    const repos = await setupRepos();
    const { work } = repos;
    advanceOrigin(repos);
    const aligning = await sync.probe(work, "main");
    if (aligning.kind !== "align") throw new Error("expected align");
    writeFileSync(join(work, ".git", "info", "exclude"), "upstream.txt\n");
    writeFileSync(join(work, "upstream.txt"), "ignored later\n");
    expect(await sync.align(work, "main", aligning.state, notLive)).toEqual({
      kind: "skip",
      reason: "ignored_overwrite",
    });
    expect(readFileSync(join(work, "upstream.txt"), "utf8")).toBe("ignored later\n");
    expect(await sync.align(work, "main", aligning.state, async () => true)).toEqual({
      kind: "skip",
      reason: "live_session",
    });
  });

  it("rechecks ignored collisions and live sessions before reset", async () => {
    const repos = await setupRepos();
    const { work } = repos;
    writeFileSync(join(work, "stray.txt"), "s\n");
    advanceOrigin(repos);
    const state = await probeRescue(sync, work);
    const { tree, commit } = await rescueCommit(sync, work, state);
    expect(await sync.push(work, commit, `rescue/p/${STAMP}`)).toEqual({ ok: true });
    expect(await sync.reset(work, "main", state, tree, async () => true)).toEqual({
      kind: "skip",
      reason: "live_session",
    });
    writeFileSync(join(work, ".git", "info", "exclude"), "upstream.txt\n");
    writeFileSync(join(work, "upstream.txt"), "ignored later\n");
    expect(await sync.reset(work, "main", state, tree, notLive)).toEqual({
      kind: "skip",
      reason: "ignored_overwrite",
    });
    expect(readFileSync(join(work, "stray.txt"), "utf8")).toBe("s\n");
    expect(readFileSync(join(work, "upstream.txt"), "utf8")).toBe("ignored later\n");
  });

  it("rechecks embedded repo collisions before align and reset", async () => {
    const repos = await setupRepos();
    const { work } = repos;
    advanceOrigin(repos, "nested/f.txt", "x\n");
    const aligning = await sync.probe(work, "main");
    if (aligning.kind !== "align") throw new Error("expected align");
    addNestedRepo(work, "nested");
    expect(await sync.align(work, "main", aligning.state, notLive)).toEqual({
      kind: "skip",
      reason: "ignored_overwrite",
    });
    expect(existsSync(join(work, "nested", "n.txt"))).toBe(true);
    expect(git(work, "rev-parse", "HEAD")).toBe(aligning.state.headSha);
  });

  it("aligns when an ignored directory holds only unrelated files", async () => {
    const repos = await setupRepos();
    const { work } = repos;
    writeFileSync(join(work, ".git", "info", "exclude"), "build/\n");
    mkdirSync(join(work, "build"));
    writeFileSync(join(work, "build", "local.txt"), "local ignored\n");
    const tip = advanceOrigin(repos, "build/other", "origin\n");
    const probe = await sync.probe(work, "main");
    expect(probe.kind).toBe("align");
    if (probe.kind !== "align") return;
    expect((await sync.align(work, "main", probe.state, notLive)).kind).toBe("done");
    expect(git(work, "rev-parse", "HEAD")).toBe(tip);
    expect(readFileSync(join(work, "build", "local.txt"), "utf8")).toBe("local ignored\n");
  });

  it("rescues around an untracked embedded repo that has no commit", async () => {
    const repos = await setupRepos();
    const { work } = repos;
    const unborn = join(work, "unborn");
    mkdirSync(unborn);
    git(unborn, "init", "-q", "-b", "main");
    writeFileSync(join(unborn, "wip.txt"), "wip\n");
    writeFileSync(join(work, "README.md"), "dirty\n");
    advanceOrigin(repos);
    const state = await probeRescue(sync, work);
    const snapshot = await sync.snapshotTree(work);
    expect(git(work, "ls-tree", "-r", "--name-only", snapshot)).not.toContain("unborn");
    const commit = await sync.createRescueCommit(work, "main", state, snapshot, {
      projectId: "p",
      stamp: STAMP,
    });
    expect(await sync.push(work, commit, `rescue/p/${STAMP}`)).toEqual({ ok: true });
    expect((await sync.reset(work, "main", state, snapshot, notLive)).kind).toBe("done");
    expect(readFileSync(join(unborn, "wip.txt"), "utf8")).toBe("wip\n");
  });

  it("never unlinks a tracked file aliased by a captured spelling", async () => {
    const repos = await setupRepos();
    const { work } = repos;
    git(work, "config", "core.ignorecase", "true");
    writeFileSync(join(work, "Foo.txt"), "captured\n");
    advanceOrigin(repos, "foo.txt", "tracked\n");
    const state = await probeRescue(sync, work);
    const { tree, commit } = await rescueCommit(sync, work, state);
    expect(await sync.push(work, commit, `rescue/p/${STAMP}`)).toEqual({ ok: true });
    expect((await sync.reset(work, "main", state, tree, notLive)).kind).toBe("done");
    expect(readFileSync(join(work, "foo.txt"), "utf8")).toBe("tracked\n");
    expect(existsSync(join(work, "Foo.txt"))).toBe(true);
  });

  it("bounds the scanner availability probe", async () => {
    const dir = await createTempDir("spur-checkout-sync-probe-");
    const hung = fakeScanner(dir, "sleep 5");
    const started = Date.now();
    expect(
      await createCheckoutSyncGit({ scanner: hung, probeTimeoutMs: 200 }).scannerAvailable(),
    ).toBe(false);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("leaves untracked embedded repositories out of the sync", async () => {
    const repos = await setupRepos();
    const { work } = repos;
    const nested = join(work, "nested");
    mkdirSync(nested);
    git(nested, "init", "-q", "-b", "main");
    git(nested, "config", "user.name", "Test");
    git(nested, "config", "user.email", "test@example.com");
    commitFile(nested, "n.txt", "n\n");
    expect(await sync.probe(work, "main")).toEqual({ kind: "clean_equal" });

    writeFileSync(join(work, "stray.txt"), "s\n");
    const state = await probeRescue(sync, work);
    const snapshot = await sync.snapshotTree(work);
    expect(git(work, "ls-tree", "-r", "--name-only", snapshot)).not.toContain("nested");
    const commit = await sync.createRescueCommit(work, "main", state, snapshot, {
      projectId: "p",
      stamp: STAMP,
    });
    expect(await sync.push(work, commit, `rescue/p/${STAMP}`)).toEqual({ ok: true });
    expect((await sync.reset(work, "main", state, snapshot, notLive)).kind).toBe("done");
    expect(await sync.probe(work, "main")).toEqual({ kind: "clean_equal" });
    expect(existsSync(join(nested, "n.txt"))).toBe(true);
  });

  it("aborts reset when tree changed", async () => {
    const repos = await setupRepos();
    const { work } = repos;
    writeFileSync(join(work, "a.txt"), "a\n");
    advanceOrigin(repos);
    const state = await probeRescue(sync, work);
    const { tree, commit } = await rescueCommit(sync, work, state);
    expect(await sync.push(work, commit, `rescue/p/${STAMP}`)).toEqual({ ok: true });
    writeFileSync(join(work, "a.txt"), "changed after probe\n");
    expect(await sync.reset(work, "main", state, tree, notLive)).toEqual({ kind: "changed" });
    expect(readFileSync(join(work, "a.txt"), "utf8")).toBe("changed after probe\n");
    expect(git(work, "rev-parse", "HEAD")).toBe(state.headSha);
  });

  describe("skips", () => {
    const cases: [string, (repos: Repos) => void | Promise<void>][] = [
      [
        "operation_in_progress",
        (repos) => {
          writeFileSync(
            join(repos.work, ".git", "MERGE_HEAD"),
            `${git(repos.work, "rev-parse", "HEAD")}\n`,
          );
        },
      ],
      [
        "index_locked",
        (repos) => {
          writeFileSync(join(repos.work, ".git", "index.lock"), "");
        },
      ],
      [
        "submodule_dirty",
        async (repos) => {
          const sub = await createTempDir("spur-checkout-sync-sub-");
          git(sub, "init", "-q", "-b", "main");
          git(sub, "config", "user.name", "Test");
          git(sub, "config", "user.email", "test@example.com");
          commitFile(sub, "s.txt", "s\n");
          execFileSync(
            "git",
            ["-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "sub"],
            { cwd: repos.work },
          );
          git(repos.work, "commit", "-q", "-m", "add submodule");
          git(repos.work, "push", "-q", "origin", "main");
          writeFileSync(join(repos.work, "sub", "dirty.txt"), "x\n");
        },
      ],
      [
        "lfs_dirty",
        (repos) => {
          commitFile(repos.work, ".gitattributes", "*.bin filter=lfs\n");
          git(repos.work, "push", "-q", "origin", "main");
          writeFileSync(join(repos.work, "big.bin"), "x\n");
        },
      ],
      [
        "ignored_overwrite",
        (repos) => {
          writeFileSync(join(repos.work, ".gitignore"), "upstream.txt\n");
          git(repos.work, "add", ".gitignore");
          git(repos.work, "commit", "-q", "-m", "ignore");
          writeFileSync(join(repos.work, "upstream.txt"), "ignored local\n");
          advanceOrigin(repos);
        },
      ],
      [
        "ignored_overwrite",
        (repos) => {
          writeFileSync(join(repos.work, ".gitignore"), "dir\n");
          git(repos.work, "add", ".gitignore");
          git(repos.work, "commit", "-q", "-m", "ignore");
          writeFileSync(join(repos.work, "dir"), "ignored file\n");
          advanceOrigin(repos, "dir/file", "x\n");
        },
      ],
      [
        "ignored_overwrite",
        (repos) => {
          commitFile(repos.work, ".gitignore", "*.log\n");
          commitFile(repos.work, "a/x", "x\n");
          git(repos.work, "push", "-q", "origin", "main");
          writeFileSync(join(repos.work, "a", "keep.log"), "ignored\n");
          git(repos.other, "pull", "-q", "origin", "main");
          git(repos.other, "rm", "-q", "-r", "a");
          commitFile(repos.other, "a", "now a file\n");
          git(repos.other, "push", "-q", "origin", "main");
        },
      ],
      [
        "ignored_overwrite",
        (repos) => {
          commitFile(repos.work, "dir/x", "x\n");
          commitFile(repos.work, ".gitignore", "dir\n");
          git(repos.work, "push", "-q", "origin", "main");
          advanceOrigin(repos);
          rmSync(join(repos.work, "dir"), { recursive: true });
          writeFileSync(join(repos.work, "dir"), "ignored file over a tracked directory\n");
        },
      ],
      [
        "ignored_overwrite",
        (repos) => {
          addNestedRepo(repos.work, "nested");
          advanceOrigin(repos, "nested/f.txt", "x\n");
        },
      ],
      [
        "ignored_overwrite",
        (repos) => {
          addNestedRepo(repos.work, "nested");
          advanceOrigin(repos, "nested", "a file\n");
        },
      ],
      [
        "ignored_overwrite",
        (repos) => {
          writeFileSync(join(repos.work, ".git", "info", "exclude"), "build/\n");
          mkdirSync(join(repos.work, "build"));
          writeFileSync(join(repos.work, "build", "keep"), "local ignored\n");
          advanceOrigin(repos, "build/keep", "origin\n");
        },
      ],
      [
        "ignored_overwrite",
        (repos) => {
          git(repos.work, "config", "core.ignorecase", "true");
          writeFileSync(join(repos.work, ".git", "info", "exclude"), "*.log\n");
          writeFileSync(join(repos.work, "Foo.log"), "local ignored\n");
          advanceOrigin(repos, "foo.log", "origin\n");
        },
      ],
    ];
    it.each(cases)("skips %s", async (reason, arrange) => {
      const repos = await setupRepos();
      await arrange(repos);
      const refs = git(repos.work, "for-each-ref", "refs/heads", "refs/spur-rescue");
      const head = git(repos.work, "rev-parse", "HEAD");
      const status = git(repos.work, "status", "--porcelain");
      expect(await sync.probe(repos.work, "main")).toEqual({ kind: "skip", reason });
      expect(git(repos.work, "for-each-ref", "refs/heads", "refs/spur-rescue")).toBe(refs);
      expect(git(repos.work, "rev-parse", "HEAD")).toBe(head);
      expect(git(repos.work, "status", "--porcelain")).toBe(status);
    });

    it("skips not_git for a missing path", async () => {
      const { work } = await setupRepos();
      expect(await sync.probe(join(work, "gone"), "main")).toEqual({
        kind: "skip",
        reason: "not_git",
      });
    });

    it("skips not_repo_root", async () => {
      const { work } = await setupRepos();
      mkdirSync(join(work, "sub"));
      expect(await sync.probe(join(work, "sub"), "main")).toEqual({
        kind: "skip",
        reason: "not_repo_root",
      });
    });
  });

  it("fetches under the workspace lock", async () => {
    const repos = await setupRepos();
    advanceOrigin(repos);
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered: () => void = () => {};
    const inside = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const holder = withWorkspaceGitLock(repos.work, async () => {
      entered();
      await held;
    });
    await inside;
    let settled = false;
    const probing = sync.probe(repos.work, "main").then((result) => {
      settled = true;
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(settled).toBe(false);
    release();
    await holder;
    expect((await probing).kind).toBe("align");
  });

  it("ignores repository hooks", async () => {
    const repos = await setupRepos();
    const { work } = repos;
    for (const hook of ["pre-push", "post-checkout", "reference-transaction"]) {
      const hookPath = join(work, ".git", "hooks", hook);
      mkdirSync(join(work, ".git", "hooks"), { recursive: true });
      writeFileSync(hookPath, "#!/bin/sh\nexit 1\n");
      chmodSync(hookPath, 0o755);
    }
    writeFileSync(join(work, "stray.txt"), "s\n");
    advanceOrigin(repos);
    const state = await probeRescue(sync, work);
    const { tree, commit } = await rescueCommit(sync, work, state);
    expect(await sync.push(work, commit, `rescue/p/${STAMP}`)).toEqual({ ok: true });
    expect((await sync.reset(work, "main", state, tree, notLive)).kind).toBe("done");
    expect(existsSync(join(work, "stray.txt"))).toBe(false);
  });

  it("maps scanner outcomes", async () => {
    const repos = await setupRepos();
    const { work } = repos;
    writeFileSync(join(work, "stray.txt"), "s\n");
    const state = await probeRescue(sync, work);
    const { commit } = await rescueCommit(sync, work, state);
    const dir = await createTempDir("spur-checkout-sync-scanner-");
    const scanWith = (body: string) =>
      createCheckoutSyncGit({ scanner: fakeScanner(dir, body) }).scan(work, "main", commit);
    expect(await scanWith("exit 0")).toEqual({ kind: "clean" });
    expect(await scanWith("exit 3")).toEqual({ kind: "leak" });
    expect((await scanWith("exit 1")).kind).toBe("scan_error");
    expect(
      await createCheckoutSyncGit({ scanner: join(dir, "absent") }).scan(work, "main", commit),
    ).toEqual({ kind: "scanner_missing" });
    expect(
      (
        await createCheckoutSyncGit({ scanner: fakeScanner(dir, "exit 0") }).scan(
          work,
          "main",
          "0".repeat(40),
        )
      ).kind,
    ).toBe("scan_error");
    expect(await createCheckoutSyncGit({ scanner: join(dir, "absent") }).scannerAvailable()).toBe(
      false,
    );
    expect(
      await createCheckoutSyncGit({ scanner: fakeScanner(dir, "exit 0") }).scannerAvailable(),
    ).toBe(true);
  });

  it.skipIf(!HAS_GITLEAKS)("real gitleaks scan", async () => {
    const secret = "ghp_" + "aB3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0eF3hJ6";
    const secretFile = "secret.txt";
    const secretLine = `token = "${secret}"\n`;
    const cases: Record<string, (work: string) => void> = {
      baseline: () => {},
      "working-tree .gitleaks.toml allowlist": (work) =>
        writeFileSync(
          join(work, ".gitleaks.toml"),
          `[extend]\nuseDefault = true\n[allowlist]\nregexes = ['''ghp_.*''']\npaths = ['''secret.txt''']\n`,
        ),
      "working-tree .gitleaksignore": (work) =>
        writeFileSync(
          join(work, ".gitleaksignore"),
          `${secretFile}:github-pat:1\n*:${secretFile}:github-pat:1\n`,
        ),
      "gitleaks:allow": (work) =>
        writeFileSync(join(work, secretFile), `token = "${secret}" # gitleaks:allow\n`),
      "gitattributes -diff": (work) =>
        writeFileSync(join(work, ".gitattributes"), `${secretFile} -diff\n`),
      "gitattributes binary": (work) =>
        writeFileSync(join(work, ".gitattributes"), `${secretFile} binary\n`),
    };
    for (const [name, arrange] of Object.entries(cases)) {
      const repos = await setupRepos();
      const { work } = repos;
      // Merge-shaped rescue: local main tip and HEAD both unique, secret only in the snapshot.
      commitFile(work, "local-main.txt", "local\n");
      git(work, "checkout", "-q", "-b", "feature", "HEAD~1");
      commitFile(work, "feature.txt", "feature\n");
      writeFileSync(join(work, secretFile), secretLine);
      arrange(work);
      const state = await probeRescue(sync, work);
      const { commit } = await rescueCommit(sync, work, state);
      expect(git(work, "rev-list", "--parents", "-n", "1", commit).split(" ").length, name).toBe(3);
      expect(await sync.scan(work, "main", commit), name).toEqual({ kind: "leak" });
    }
  });
});
