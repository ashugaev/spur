import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createWorktree, readBranchDestination, readBranchPushUrl } from "../../src/workspace.js";
import { execFileAsync } from "../helpers/common.js";

describe("branch push destination", () => {
  const roots: string[] = [];
  const branch = "feature/x";

  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  async function createRepo(): Promise<{ repo: string; remote: string }> {
    const root = await mkdtemp(join(tmpdir(), "spur-push-ref-"));
    roots.push(root);
    const repo = join(root, "repo");
    const remote = join(root, "remote.git");
    await mkdir(repo);
    await execFileAsync("git", ["init", "--bare", remote]);
    await execFileAsync("git", ["init", "-b", "main"], { cwd: repo });
    await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
    await execFileAsync("git", ["config", "user.name", "Spur Test"], { cwd: repo });
    await writeFile(join(repo, "README.md"), "fixture\n");
    await execFileAsync("git", ["add", "README.md"], { cwd: repo });
    await execFileAsync("git", ["commit", "-m", "initial"], { cwd: repo });
    await execFileAsync("git", ["remote", "add", "origin", remote], { cwd: repo });
    await execFileAsync("git", ["push", "-u", "origin", "main"], { cwd: repo });
    await execFileAsync("git", ["switch", "-c", branch], { cwd: repo });
    return { repo, remote };
  }

  async function createContextRepo(branch: string) {
    const repo = await mkdtemp(join(tmpdir(), "spur-push-context-"));
    roots.push(repo);
    const git = (...args: string[]) => execFileAsync("/usr/bin/git", args, { cwd: repo });
    await git("init", "-b", branch);
    await git(
      "-c",
      "user.name=Spur Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      "fixture",
    );
    await git("remote", "add", "origin", "https://github.com/acme/api.git");
    return { repo, git };
  }

  async function dryRun(repo: string): Promise<string> {
    const { stdout } = await execFileAsync("git", ["push", "--dry-run", "--porcelain"], {
      cwd: repo,
    });
    return stdout;
  }

  async function addSessionWorktree(repo: string, branch: string): Promise<string> {
    return createWorktree({
      repoPath: repo,
      worktreeBaseDir: join(repo, "..", "worktrees"),
      projectId: "test",
      sessionId: "session",
      branch,
      defaultBranch: "main",
      symlinks: [],
    });
  }

  it.each([
    ["main", "always"],
    ["origin/main", "true"],
    ["origin/main", "always"],
  ])("creates a session from %s without tracking under autoSetupMerge=%s", async (base, setup) => {
    const { repo } = await createRepo();
    const git = (...args: string[]) => execFileAsync("git", args, { cwd: repo });
    await git("config", "branch.autoSetupMerge", setup);
    await git("config", "push.default", "upstream");
    await git("config", "push.autoSetupRemote", "false");
    const baseCommit = (await git("rev-parse", base)).stdout.trim();
    if (base === "origin/main") await git("branch", "-D", "main");

    const fresh = "feature/session";
    const worktree = await addSessionWorktree(repo, fresh);
    const sessionGit = (...args: string[]) => execFileAsync("git", args, { cwd: worktree });
    expect((await sessionGit("rev-parse", "HEAD")).stdout.trim()).toBe(baseCommit);
    await expect(sessionGit("config", "--get", `branch.${fresh}.remote`)).rejects.toMatchObject({
      code: 1,
    });
    await expect(sessionGit("config", "--get", `branch.${fresh}.merge`)).rejects.toMatchObject({
      code: 1,
    });
    await expect(dryRun(worktree)).rejects.toThrow("has no upstream branch");

    await sessionGit("push", "-u", "origin", "HEAD");
    expect((await sessionGit("rev-parse", "--abbrev-ref", "@{u}")).stdout.trim()).toBe(
      `origin/${fresh}`,
    );
  });

  it.each(["existing local", "same-name remote"] as const)(
    "preserves tracking for an %s branch",
    async (kind) => {
      const { repo } = await createRepo();
      const git = (...args: string[]) => execFileAsync("git", args, { cwd: repo });
      const existing = "feature/existing";
      await git("config", "branch.autoSetupMerge", "always");
      const upstream = kind === "existing local" ? "origin/main" : `origin/${existing}`;
      if (kind === "existing local") {
        await git("branch", "--track", existing, upstream);
      } else {
        await git("push", "origin", `HEAD:refs/heads/${existing}`);
      }

      const worktree = await addSessionWorktree(repo, existing);
      const { stdout } = await execFileAsync("git", ["rev-parse", "--abbrev-ref", "@{u}"], {
        cwd: worktree,
      });
      expect(stdout.trim()).toBe(upstream);
    },
  );

  it.each(["current", "matching", "simple", "upstream", "nothing"])(
    "retains actual push and tracked ownership after rename in %s mode",
    async (mode) => {
      for (const tracking of [false, true]) {
        const { repo, git } = await createContextRepo("old");
        await git("config", "branch.old.remote", "origin");
        await git("config", "branch.old.merge", "refs/heads/old");
        await git("branch", "-m", "new");
        await git("config", "push.default", mode);
        if (tracking) {
          await git("update-ref", "refs/remotes/origin/old", "HEAD");
          await git("update-ref", "refs/remotes/origin/new", "HEAD");
        }
        const location = (branch: string) => ({ url: "https://github.com/acme/api.git", branch });
        await expect(readBranchDestination(repo, "new")).resolves.toEqual({
          status: "known",
          push:
            mode === "current" || mode === "matching"
              ? location("new")
              : mode === "upstream"
                ? location("old")
                : null,
          upstream: location("old"),
          pushed: null,
        });
      }
    },
  );

  it("knows an unpushed simple branch has no ownership locations", async () => {
    const { repo, git } = await createContextRepo("new");
    await git("config", "push.default", "simple");
    await expect(readBranchDestination(repo, "new")).resolves.toEqual({
      status: "known",
      push: null,
      upstream: null,
      pushed: null,
    });
  });

  it.each([false, true])("normalizes Git's tracking alias after rename: %s", async (renamed) => {
    const { repo, git } = await createContextRepo("old");
    await git("config", "branch.old.remote", "origin");
    await git("config", "branch.old.merge", "refs/heads/old");
    await git("update-ref", "refs/remotes/origin/old", "HEAD");
    if (renamed) await git("branch", "-m", "new");
    const branch = renamed ? "new" : "old";
    const args = ["for-each-ref", "--format=%(push)\t%(upstream)", `refs/heads/${branch}`];
    await git("config", "push.default", "upstream");
    const upstreamAtoms = await git(...args);
    const upstreamContext = await readBranchDestination(repo, branch);
    expect(upstreamContext).toEqual({
      status: "known",
      push: { url: "https://github.com/acme/api.git", branch: "old" },
      upstream: { url: "https://github.com/acme/api.git", branch: "old" },
      pushed: null,
    });
    await git("config", "push.default", "tracking");
    expect((await git(...args)).stdout).toBe(upstreamAtoms.stdout);
    await expect(readBranchDestination(repo, branch)).resolves.toEqual(upstreamContext);
    await expect(readBranchPushUrl(repo, branch)).resolves.toBe(
      renamed ? null : "https://github.com/acme/api.git",
    );
  });

  it("keeps an unsupported push mode unknown", async () => {
    const { repo, git } = await createContextRepo("new");
    await git("config", "push.default", "unsupported-mode");
    await expect(readBranchDestination(repo, "new")).resolves.toEqual({ status: "unknown" });
  });

  it.each(["simple", "current", "matching"])(
    "accepts a remote-only %s selector without upstream",
    async (mode) => {
      const { repo, git } = await createContextRepo("new");
      await git("config", "branch.new.remote", "origin");
      await git("config", "push.default", mode);
      const push =
        mode === "simple" ? null : { url: "https://github.com/acme/api.git", branch: "new" };
      await expect(readBranchDestination(repo, "new")).resolves.toEqual({
        status: "known",
        push,
        upstream: null,
        pushed: null,
      });
      await expect(readBranchPushUrl(repo, "new")).resolves.toBe(push?.url ?? null);
    },
  );

  it.each([false, true])("rejects an incomplete or ambiguous upstream (%s)", async (multiple) => {
    const { repo, git } = await createContextRepo("new");
    await git("config", "branch.new.merge", "refs/heads/old");
    if (multiple) {
      await git("config", "branch.new.remote", "origin");
      await git("config", "--add", "branch.new.merge", "refs/heads/new");
    }
    await expect(readBranchDestination(repo, "new")).resolves.toEqual({ status: "unknown" });
  });

  it.each(["current", "matching"])("proves unpushed %s without a remote atom", async (mode) => {
    const { repo, git } = await createContextRepo("new");
    await git("config", "push.default", mode);
    await expect(readBranchDestination(repo, "new")).resolves.toEqual({
      status: "known",
      push: { url: "https://github.com/acme/api.git", branch: "new" },
      upstream: null,
      pushed: null,
    });
    await expect(readBranchPushUrl(repo, "new")).resolves.toBe("https://github.com/acme/api.git");
  });

  it("keeps fetch and push repository identities separate for the same ref", async () => {
    const { repo, git } = await createContextRepo("new");
    await git("remote", "set-url", "--push", "origin", "https://github.com/contributor/api.git");
    await git("config", "branch.new.remote", "origin");
    await git("config", "branch.new.merge", "refs/heads/new");
    await git("config", "push.default", "current");
    await expect(readBranchDestination(repo, "new")).resolves.toEqual({
      status: "known",
      push: { url: "https://github.com/contributor/api.git", branch: "new" },
      upstream: { url: "https://github.com/acme/api.git", branch: "new" },
      pushed: null,
    });
  });

  it.each([
    { targets: ["first"], expected: "first", extra: false },
    { targets: ["first", "second"], expected: null, extra: false },
    { targets: ["first", "first"], expected: "first", extra: false },
    { targets: ["first"], expected: "first", extra: true },
    { targets: [branch], expected: branch, extra: true },
    { targets: [branch, "second"], expected: null, extra: false },
    { targets: [], expected: branch, extra: false, mirror: true },
    { targets: ["first"], expected: null, extra: false, mirror: true },
  ])("proves unique configured push mappings ($targets, $extra)", async (case_) => {
    const { repo, remote } = await createRepo();
    await execFileAsync("git", ["config", `branch.${branch}.remote`, "origin"], { cwd: repo });
    await execFileAsync("git", ["config", `branch.${branch}.merge`, "refs/heads/first"], {
      cwd: repo,
    });
    for (const target of ["first", "second", branch]) {
      await execFileAsync("git", ["update-ref", `refs/remotes/origin/${target}`, "HEAD"], {
        cwd: repo,
      });
    }
    for (const target of case_.targets) {
      await execFileAsync(
        "git",
        ["config", "--add", "remote.origin.push", `refs/heads/${branch}:refs/heads/${target}`],
        { cwd: repo },
      );
    }
    if (case_.extra) {
      await execFileAsync(
        "git",
        ["config", "--add", "remote.origin.push", "refs/heads/main:refs/heads/unrelated"],
        { cwd: repo },
      );
    }
    if (case_.mirror) {
      await execFileAsync(
        "git",
        ["config", "--add", "remote.origin.push", "refs/heads/*:refs/heads/*"],
        { cwd: repo },
      );
    }

    await expect(readBranchDestination(repo, branch)).resolves.toEqual(
      case_.expected
        ? {
            status: "known",
            push: { url: remote, branch: case_.expected },
            upstream: { url: remote, branch: "first" },
            pushed: null,
          }
        : { status: "unknown" },
    );
    await expect(readBranchPushUrl(repo, branch)).resolves.toBe(
      case_.expected === branch ? remote : null,
    );
  });

  it("accepts a current-mode push to the same branch", async () => {
    const { repo, remote } = await createRepo();
    await execFileAsync("git", ["config", "push.default", "current"], { cwd: repo });
    await execFileAsync("git", ["config", "remote.pushDefault", "origin"], { cwd: repo });

    expect(await dryRun(repo)).toContain("refs/heads/feature/x:refs/heads/feature/x");
    await expect(readBranchPushUrl(repo, branch)).resolves.toBe(remote);
  });

  it("rejects an upstream push to a different branch", async () => {
    const { repo } = await createRepo();
    await execFileAsync("git", ["push", "origin", "HEAD:refs/heads/other"], { cwd: repo });
    await execFileAsync("git", ["config", "branch.feature/x.remote", "origin"], { cwd: repo });
    await execFileAsync("git", ["config", "branch.feature/x.merge", "refs/heads/other"], {
      cwd: repo,
    });
    await execFileAsync("git", ["config", "push.default", "upstream"], { cwd: repo });

    expect(await dryRun(repo)).toContain("refs/heads/feature/x:refs/heads/other");
    await expect(readBranchPushUrl(repo, branch)).resolves.toBeNull();
  });

  it("rejects a custom fetch mapping that disguises the push destination", async () => {
    const { repo } = await createRepo();
    await execFileAsync("git", ["push", "origin", "HEAD:refs/heads/other"], { cwd: repo });
    await execFileAsync("git", ["config", "branch.feature/x.remote", "origin"], { cwd: repo });
    await execFileAsync("git", ["config", "branch.feature/x.merge", "refs/heads/other"], {
      cwd: repo,
    });
    await execFileAsync("git", ["config", "push.default", "upstream"], { cwd: repo });
    await execFileAsync(
      "git",
      [
        "config",
        "--replace-all",
        "remote.origin.fetch",
        "+refs/heads/other:refs/remotes/origin/feature/x",
      ],
      { cwd: repo },
    );
    await execFileAsync("git", ["fetch", "origin"], { cwd: repo });

    const { stdout } = await execFileAsync(
      "git",
      ["for-each-ref", "--format=%(push)", `refs/heads/${branch}`],
      { cwd: repo },
    );
    expect(stdout.trim()).toBe("refs/remotes/origin/feature/x");
    expect(await dryRun(repo)).toContain("refs/heads/feature/x:refs/heads/other");
    await expect(readBranchPushUrl(repo, branch)).resolves.toBeNull();
  });

  it("checks an explicit remote push refspec", async () => {
    const { repo, remote } = await createRepo();
    await execFileAsync("git", ["config", "push.default", "current"], { cwd: repo });
    await execFileAsync("git", ["config", "remote.pushDefault", "origin"], { cwd: repo });
    await execFileAsync(
      "git",
      ["config", "remote.origin.push", "refs/heads/feature/x:refs/heads/other"],
      {
        cwd: repo,
      },
    );

    expect(await dryRun(repo)).toContain("refs/heads/feature/x:refs/heads/other");
    await expect(readBranchPushUrl(repo, branch)).resolves.toBeNull();

    await execFileAsync(
      "git",
      [
        "config",
        "--replace-all",
        "remote.origin.push",
        "refs/heads/feature/x:refs/heads/feature/x",
      ],
      {
        cwd: repo,
      },
    );
    expect(await dryRun(repo)).toContain("refs/heads/feature/x:refs/heads/feature/x");
    await expect(readBranchPushUrl(repo, branch)).resolves.toBe(remote);
  });

  const git = (cwd: string, ...args: string[]) => execFileAsync("git", args, { cwd });

  it("push evidence: infers the destination from a past explicit push", async () => {
    const { repo, remote } = await createRepo();
    await execFileAsync("git", ["config", "push.default", "simple"], { cwd: repo });
    const { stdout } = await execFileAsync(
      "git",
      ["push", "--dry-run", "--porcelain", "origin", branch],
      {
        cwd: repo,
      },
    );
    expect(stdout).toContain("refs/heads/feature/x:refs/heads/feature/x");
    await execFileAsync("git", ["push", "origin", branch], { cwd: repo });
    await expect(
      execFileAsync("git", ["push", "--dry-run", "--porcelain"], { cwd: repo }),
    ).rejects.toThrow();
    await expect(readBranchDestination(repo, branch)).resolves.toEqual({
      status: "known",
      push: null,
      upstream: null,
      pushed: { url: remote, branch },
    });
    await expect(readBranchPushUrl(repo, branch)).resolves.toBe(remote);
  });

  it("push evidence: keeps ownership after a remote advance and fetch", async () => {
    const { repo, remote } = await createRepo();
    await git(repo, "commit", "--allow-empty", "-m", "own");
    await git(repo, "push", "origin", branch);
    const other = join(repo, "..", "other");
    await git(repo, "clone", "--branch", branch, remote, other);
    await git(other, "config", "user.email", "test@example.com");
    await git(other, "config", "user.name", "Spur Test");
    await git(other, "commit", "--allow-empty", "-m", "remote advance");
    await git(other, "push", "origin", branch);
    await git(repo, "fetch", "origin");
    await expect(readBranchPushUrl(repo, branch)).resolves.toBe(remote);
  });

  it("push evidence: ignores a fetch-only same-name ref on another remote", async () => {
    const { repo, remote } = await createRepo();
    const upstream = join(repo, "..", "upstream.git");
    await git(repo, "init", "--bare", upstream);
    await git(repo, "push", upstream, branch);
    await git(repo, "remote", "add", "upstream", upstream);
    await git(repo, "fetch", "upstream");
    await git(repo, "push", "origin", branch);
    await expect(readBranchPushUrl(repo, branch)).resolves.toBe(remote);
  });

  it("push evidence: rejects pushes to two remotes", async () => {
    const { repo } = await createRepo();
    const fork = join(repo, "..", "fork.git");
    await git(repo, "init", "--bare", fork);
    await git(repo, "remote", "add", "fork", fork);
    await git(repo, "push", "origin", branch);
    await git(repo, "push", "fork", branch);
    await expect(readBranchDestination(repo, branch)).resolves.toMatchObject({
      status: "known",
      pushed: null,
    });
    await expect(readBranchPushUrl(repo, branch)).resolves.toBeNull();
  });

  it("push evidence: newest push entry wins after amend and force push", async () => {
    const { repo, remote } = await createRepo();
    await git(repo, "commit", "--allow-empty", "-m", "own");
    await git(repo, "push", "origin", branch);
    await git(repo, "commit", "--amend", "--allow-empty", "-m", "own amended");
    await git(repo, "push", "--force", "origin", branch);
    await expect(readBranchDestination(repo, branch)).resolves.toMatchObject({
      pushed: { url: remote, branch },
    });
    await expect(readBranchPushUrl(repo, branch)).resolves.toBe(remote);
  });

  const intoOrigin = "+refs/heads/*:refs/remotes/origin/*";
  it.each([
    {
      name: "another remote's fetch map also writes",
      remote: "mirror",
      setup: async (repo: string, bare: string) => {
        await git(repo, "remote", "add", "mirror", bare);
        await git(repo, "config", "--replace-all", "remote.mirror.fetch", intoOrigin);
      },
    },
    {
      name: "a url-less remote's fetch map writes",
      remote: "sneaky",
      setup: async (repo: string, bare: string) => {
        await git(repo, "config", "remote.sneaky.pushurl", bare);
        await git(repo, "config", "remote.sneaky.fetch", intoOrigin);
      },
    },
    {
      name: "a legacy remotes file maps into",
      remote: "legacy",
      setup: async (repo: string, bare: string) => {
        await mkdir(join(repo, ".git", "remotes"));
        await writeFile(
          join(repo, ".git", "remotes", "legacy"),
          `URL: ${bare}\nPull: refs/heads/*:refs/remotes/origin/*\n`,
        );
      },
    },
    {
      name: "a remote whose name the config parse mangles maps into",
      remote: "x=y",
      setup: async (repo: string, bare: string) => {
        await git(repo, "remote", "add", "x=y", bare);
        await git(repo, "config", "--replace-all", "remote.x=y.fetch", intoOrigin);
      },
    },
  ])("push evidence: rejects a tracking ref $name", async ({ remote, setup }) => {
    const { repo } = await createRepo();
    const bare = join(repo, "..", "other.git");
    await git(repo, "init", "--bare", bare);
    await setup(repo, bare);
    await git(repo, "push", remote, branch);
    await expect(
      git(repo, "reflog", "show", `refs/remotes/origin/${branch}`),
    ).resolves.toMatchObject({ stdout: expect.stringContaining("update by push") });
    await expect(readBranchDestination(repo, branch)).resolves.toMatchObject({ pushed: null });
    await expect(readBranchPushUrl(repo, branch)).resolves.toBeNull();
  });

  it("push evidence: accepts a remote with a dotted name", async () => {
    const { repo } = await createRepo();
    const bare = join(repo, "..", "dotted.git");
    await git(repo, "init", "--bare", bare);
    await git(repo, "remote", "add", "team.fork", bare);
    await git(repo, "push", "team.fork", branch);
    await expect(readBranchPushUrl(repo, branch)).resolves.toBe(bare);
  });

  it("push evidence: withholds when a second remote's tracking ref is broken", async () => {
    const { repo } = await createRepo();
    const fork = join(repo, "..", "fork.git");
    await git(repo, "init", "--bare", fork);
    await git(repo, "remote", "add", "fork", fork);
    await git(repo, "push", "origin", branch);
    await git(repo, "push", "fork", branch);
    await writeFile(join(repo, ".git", "refs", "remotes", "fork", branch), "garbage\n");
    await expect(readBranchDestination(repo, branch)).resolves.toMatchObject({ pushed: null });
  });

  it("push evidence: rejects a branch created after another branch pushed the commit", async () => {
    const { repo } = await createRepo();
    await git(repo, "switch", "-c", "other");
    await git(repo, "commit", "--allow-empty", "-m", "other work");
    await git(repo, "push", "origin", `other:${branch}`);
    await git(repo, "branch", "-D", branch);
    const later = `${Math.floor(Date.now() / 1000) + 3600} +0000`;
    await execFileAsync("git", ["switch", "-c", branch, "other"], {
      cwd: repo,
      env: { ...process.env, GIT_COMMITTER_DATE: later },
    });
    await expect(readBranchDestination(repo, branch)).resolves.toMatchObject({ pushed: null });
    await expect(readBranchPushUrl(repo, branch)).resolves.toBeNull();
  });

  it("push evidence: keeps ownership when the branch moves on after the push", async () => {
    const { repo, remote } = await createRepo();
    await git(repo, "commit", "--allow-empty", "-m", "own");
    await git(repo, "push", "origin", branch);
    await git(repo, "commit", "--allow-empty", "-m", "later");
    await expect(readBranchPushUrl(repo, branch)).resolves.toBe(remote);
  });

  it("push evidence: rejects a push sha the session branch never pointed at", async () => {
    const { repo } = await createRepo();
    await git(repo, "switch", "-c", "other");
    await git(repo, "commit", "--allow-empty", "-m", "other work");
    await git(repo, "push", "origin", `other:${branch}`);
    await git(repo, "switch", branch);
    await git(repo, "merge", "--no-ff", "other", "-m", "merge other");
    await expect(readBranchDestination(repo, branch)).resolves.toMatchObject({ pushed: null });
    await expect(readBranchPushUrl(repo, branch)).resolves.toBeNull();
  });

  it("push evidence: rejects a push sha amended away locally", async () => {
    const { repo } = await createRepo();
    await git(repo, "commit", "--allow-empty", "-m", "own");
    await git(repo, "push", "origin", branch);
    await git(repo, "commit", "--amend", "--allow-empty", "-m", "own amended");
    await expect(readBranchDestination(repo, branch)).resolves.toMatchObject({ pushed: null });
    await expect(readBranchPushUrl(repo, branch)).resolves.toBeNull();
  });

  it("push evidence: keeps a never pushed branch known without evidence", async () => {
    const { repo } = await createRepo();
    await expect(readBranchDestination(repo, branch)).resolves.toEqual({
      status: "known",
      push: null,
      upstream: null,
      pushed: null,
    });
  });

  it("push evidence: keeps status known when the push URL is ambiguous", async () => {
    const { repo, remote } = await createRepo();
    await git(repo, "push", "origin", branch);
    await git(repo, "remote", "set-url", "--add", "--push", "origin", remote);
    await git(repo, "remote", "set-url", "--add", "--push", "origin", `${remote}-mirror`);
    await expect(readBranchDestination(repo, branch)).resolves.toEqual({
      status: "known",
      push: null,
      upstream: null,
      pushed: null,
    });
  });

  it("push evidence: proves a push from a worktree tracking origin main", async () => {
    const { repo, remote } = await createRepo();
    const worktree = join(repo, "..", "wt");
    await git(repo, "worktree", "add", "-b", "feature/y", worktree, "origin/main");
    await git(worktree, "commit", "--allow-empty", "-m", "own");
    await git(worktree, "push", "origin", "feature/y");
    await expect(readBranchDestination(worktree, "feature/y")).resolves.toEqual({
      status: "known",
      push: null,
      upstream: { url: remote, branch: "main" },
      pushed: { url: remote, branch: "feature/y" },
    });
    await expect(readBranchPushUrl(worktree, "feature/y")).resolves.toBe(remote);
  });
});
