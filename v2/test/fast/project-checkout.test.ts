import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { readEventLog, resetEventLogCollapse } from "../../src/event-log.js";
import {
  followProjectConfig,
  observeProjectCheckouts,
  ProjectCheckoutAlerts,
  registryPathsInCheckout,
  sharedCheckoutSessionIds,
  type CheckoutObservation,
} from "../../src/project-checkout.js";
import {
  checkProjectWorkspace,
  createWorktree,
  inspectProjectCheckout,
} from "../../src/workspace.js";
import { createTempDir, execFileAsync } from "../helpers/common.js";

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    "git",
    [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      ...args,
    ],
    { cwd },
  );
  return stdout.trim();
}

interface RepoFixture {
  root: string;
  origin: string;
  checkout: string;
  /** Pushes a new spur.yaml body to origin/main from a second clone. */
  pushConfig: (body: string) => Promise<void>;
}

/** origin + clone on main with spur.yaml at the repo root and a sub directory. */
async function makeRepo(): Promise<RepoFixture> {
  const root = realpathSync(await createTempDir("spur-checkout-"));
  const origin = join(root, "origin.git");
  const checkout = join(root, "checkout");
  await execFileAsync("git", ["init", "--bare", "-b", "main", origin]);
  await execFileAsync("git", ["clone", origin, checkout]);
  await git(checkout, "config", "core.hooksPath", "/dev/null");
  await git(checkout, "checkout", "-b", "main");
  mkdirSync(join(checkout, "sub"));
  writeFileSync(join(checkout, "spur.yaml"), "v: 1\n");
  writeFileSync(join(checkout, "sub", "file.txt"), "a\n");
  await git(checkout, "add", ".");
  await git(checkout, "commit", "-m", "init");
  // Origin is fed by fetch, never push, so the fixture works under any push guard.
  await git(origin, "fetch", checkout, "main:main");
  await git(checkout, "fetch", "origin");
  await git(checkout, "branch", "--set-upstream-to=origin/main", "main");
  const pusher = join(root, "pusher");
  return {
    root,
    origin,
    checkout,
    pushConfig: async (body) => {
      await execFileAsync("git", ["clone", origin, pusher]).catch(() => undefined);
      await git(pusher, "pull", "--ff-only", "origin", "main");
      writeFileSync(join(pusher, "spur.yaml"), body);
      await git(pusher, "commit", "-am", "config");
      await git(origin, "fetch", pusher, "HEAD:main");
    },
  };
}

describe("inspectProjectCheckout", () => {
  it("reports the attached branch, detached HEAD and uncommitted changes", async () => {
    const repo = await makeRepo();
    await expect(inspectProjectCheckout(repo.checkout)).resolves.toEqual({
      branch: "main",
      uncommittedChanges: false,
    });

    await git(repo.checkout, "checkout", "-b", "feature/x");
    await expect(inspectProjectCheckout(repo.checkout)).resolves.toMatchObject({
      branch: "feature/x",
    });

    await git(repo.checkout, "checkout", "--detach");
    await expect(inspectProjectCheckout(repo.checkout)).resolves.toMatchObject({ branch: null });

    writeFileSync(join(repo.checkout, "untracked.txt"), "x\n");
    await expect(inspectProjectCheckout(repo.checkout)).resolves.toMatchObject({
      uncommittedChanges: true,
    });
    rmSync(join(repo.checkout, "untracked.txt"));

    writeFileSync(join(repo.checkout, "spur.yaml"), "v: 2\n");
    await expect(inspectProjectCheckout(repo.checkout)).resolves.toMatchObject({
      uncommittedChanges: true,
    });

    await git(repo.checkout, "add", "spur.yaml");
    await expect(inspectProjectCheckout(repo.checkout)).resolves.toMatchObject({
      uncommittedChanges: true,
    });
  });

  it("scopes the reading to the project path, like the spawn gate", async () => {
    const repo = await makeRepo();
    writeFileSync(join(repo.checkout, "root-only.txt"), "x\n");
    await expect(inspectProjectCheckout(join(repo.checkout, "sub"))).resolves.toMatchObject({
      uncommittedChanges: false,
    });
    writeFileSync(join(repo.checkout, "sub", "new.txt"), "x\n");
    await expect(inspectProjectCheckout(join(repo.checkout, "sub"))).resolves.toMatchObject({
      uncommittedChanges: true,
    });
  });
});

describe("checkProjectWorkspace D4", () => {
  const input = (repo: RepoFixture, sharedSessionIds: string[] = []) => ({
    projectId: "api",
    path: repo.checkout,
    defaultBranch: "main",
    worktree: true,
    sharedSessionIds,
  });
  const d4 = (checks: Awaited<ReturnType<typeof checkProjectWorkspace>>) =>
    checks.find((check) => check.id === "project-checkout-current:api");

  it("passes on a clean defaultBranch checkout", async () => {
    const repo = await makeRepo();
    expect(d4(await checkProjectWorkspace(input(repo)))).toMatchObject({
      ok: true,
      severity: "warn",
    });
  });

  it("warns with branch, uncommitted changes and shared session ids", async () => {
    const repo = await makeRepo();
    await git(repo.checkout, "checkout", "-b", "feature/x");
    writeFileSync(join(repo.checkout, "spur.yaml"), "v: 2\n");
    const check = d4(await checkProjectWorkspace(input(repo, ["api-1", "api-2"])));
    expect(check).toMatchObject({ ok: false, severity: "warn" });
    expect(check?.detail).toContain("feature/x");
    expect(check?.detail).toContain("uncommitted changes present");
    expect(check?.detail).toContain("shared sessions: api-1, api-2");
  });

  it("warns on a tracked edit while on defaultBranch", async () => {
    const repo = await makeRepo();
    writeFileSync(join(repo.checkout, "spur.yaml"), "v: 2\n");
    const check = d4(await checkProjectWorkspace(input(repo)));
    expect(check).toMatchObject({ ok: false, severity: "warn" });
    expect(check?.detail).toContain("uncommitted changes present");
    expect(check?.detail).not.toContain("not defaultBranch");
  });

  it("warns on an untracked file alone while on defaultBranch", async () => {
    const repo = await makeRepo();
    writeFileSync(join(repo.checkout, "untracked.txt"), "x\n");
    const check = d4(await checkProjectWorkspace(input(repo)));
    expect(check).toMatchObject({ ok: false, severity: "warn" });
    expect(check?.detail).toContain("uncommitted changes present");
  });

  it("warns on an untracked file even when status.showUntrackedFiles is no", async () => {
    const repo = await makeRepo();
    await git(repo.checkout, "config", "status.showUntrackedFiles", "no");
    writeFileSync(join(repo.checkout, "untracked.txt"), "x\n");
    expect(d4(await checkProjectWorkspace(input(repo)))).toMatchObject({ ok: false });
  });

  it("names a detached HEAD", async () => {
    const repo = await makeRepo();
    await git(repo.checkout, "checkout", "--detach");
    expect(d4(await checkProjectWorkspace(input(repo)))?.detail).toContain("detached HEAD");
  });

  it("is absent when worktree is off or defaultBranch does not resolve", async () => {
    const repo = await makeRepo();
    expect(d4(await checkProjectWorkspace({ ...input(repo), worktree: false }))).toBeUndefined();
    expect(
      d4(await checkProjectWorkspace({ ...input(repo), defaultBranch: "missing" })),
    ).toBeUndefined();
  });
});

describe("sharedCheckoutSessionIds", () => {
  it("returns non-terminal shared sessions at the project path only", async () => {
    const repo = await makeRepo();
    const base = { project: "api", worktree: false, worktreePath: repo.checkout } as const;
    expect(
      sharedCheckoutSessionIds(
        [
          { ...base, id: "live", status: "running" },
          { ...base, id: "done", status: "completed" },
          { ...base, id: "wt", status: "running", worktree: true },
          { ...base, id: "elsewhere", status: "running", worktreePath: repo.root },
          { ...base, id: "other-project", status: "running", project: "web" },
        ],
        "api",
        repo.checkout,
      ),
    ).toEqual(["live"]);
  });
});

function drifted(projectId = "api", overrides: Partial<CheckoutObservation> = {}) {
  return {
    kind: "observed",
    projectId,
    path: "/repo/api",
    defaultBranch: "main",
    branch: "feature/x",
    uncommittedChanges: false,
    sharedSessionIds: [],
    ...overrides,
  } as CheckoutObservation;
}
const healthy = (projectId = "api") =>
  drifted(projectId, { branch: "main", uncommittedChanges: false });

describe("ProjectCheckoutAlerts", () => {
  beforeEach(() => resetEventLogCollapse());

  const lines = (dataDir: string) =>
    readEventLog(dataDir)
      .filter((entry) => entry.event.startsWith("daemon.project.checkout_"))
      .map((entry) => entry.event);

  it("logs one drift line per episode and one restored line when it clears", async () => {
    const dataDir = await createTempDir("spur-checkout-alerts-");
    const alerts = new ProjectCheckoutAlerts({ dataDir });
    await alerts.evaluate([drifted()], new Date());
    await alerts.evaluate([drifted()], new Date());
    await alerts.evaluate(
      [drifted("api", { uncommittedChanges: true, branch: "other" })],
      new Date(),
    );
    expect(lines(dataDir)).toEqual(["daemon.project.checkout_drift"]);
    const [entry] = readEventLog(dataDir);
    expect(entry).toMatchObject({
      level: "warn",
      projectId: "api",
      details: { path: "/repo/api", branch: "feature/x", defaultBranch: "main" },
    });

    await alerts.evaluate([healthy()], new Date());
    await alerts.evaluate([healthy()], new Date());
    expect(lines(dataDir)).toEqual([
      "daemon.project.checkout_drift",
      "daemon.project.checkout_restored",
    ]);
    expect(readEventLog(dataDir)[1]).toMatchObject({ level: "info" });
  });

  it("adds no line on a restart with unchanged state", async () => {
    const dataDir = await createTempDir("spur-checkout-alerts-");
    await new ProjectCheckoutAlerts({ dataDir }).evaluate([drifted()], new Date());
    await new ProjectCheckoutAlerts({ dataDir }).evaluate([drifted()], new Date());
    expect(lines(dataDir)).toEqual(["daemon.project.checkout_drift"]);
  });

  it.each([
    [
      "dirty on defaultBranch",
      { uncommittedChanges: true },
      ["has uncommitted changes"],
      ["is on", "spawn will"],
    ],
    ["off defaultBranch", { branch: "feature/x" }, ["is on feature/x, not main"], ["uncommitted"]],
    ["detached HEAD", { branch: null }, ["is on detached HEAD, not main"], ["uncommitted"]],
    [
      "both",
      { branch: "feature/x", uncommittedChanges: true },
      ["is on feature/x, not main", "and has uncommitted changes"],
      [],
    ],
  ] as const)(
    "drift message names only the actual cause: %s",
    async (_label, overrides, present, absent) => {
      const dataDir = await createTempDir("spur-checkout-alerts-");
      await new ProjectCheckoutAlerts({ dataDir }).evaluate(
        [drifted("api", { branch: "main", ...overrides } as Partial<CheckoutObservation>)],
        new Date(),
      );
      const message = readEventLog(dataDir)[0]?.message ?? "";
      for (const text of present) expect(message).toContain(text);
      for (const text of absent) expect(message).not.toContain(text);
    },
  );

  it("logs a drift line for an untracked file alone on defaultBranch, once", async () => {
    const repo = await makeRepo();
    writeFileSync(join(repo.checkout, "untracked.txt"), "x\n");
    const dataDir = await createTempDir("spur-checkout-alerts-");
    const alerts = new ProjectCheckoutAlerts({ dataDir });
    const project = { path: repo.checkout, defaultBranch: "main", worktree: true };
    for (let run = 0; run < 2; run += 1) {
      await alerts.evaluate(await observeProjectCheckouts({ api: project }, []), new Date());
    }
    expect(lines(dataDir)).toEqual(["daemon.project.checkout_drift"]);
    expect(readEventLog(dataDir)[0]).toMatchObject({ details: { uncommittedChanges: true } });
  });

  it("keeps the episode open while a shared session lives, then closes it once", async () => {
    const dataDir = await createTempDir("spur-checkout-alerts-");
    const alerts = new ProjectCheckoutAlerts({ dataDir });
    await alerts.evaluate([drifted()], new Date());
    await alerts.evaluate(
      [healthy()].map((o) => ({ ...o, sharedSessionIds: ["api-1"] })) as CheckoutObservation[],
      new Date(),
    );
    expect(lines(dataDir)).toEqual(["daemon.project.checkout_drift"]);
    await alerts.evaluate([drifted()], new Date());
    expect(lines(dataDir)).toEqual(["daemon.project.checkout_drift"]);
    await alerts.evaluate([healthy()], new Date());
    expect(lines(dataDir)).toHaveLength(2);
  });

  it("keeps the stored entry and logs nothing when the checkout is unknown", async () => {
    const dataDir = await createTempDir("spur-checkout-alerts-");
    const alerts = new ProjectCheckoutAlerts({ dataDir });
    await alerts.evaluate([drifted()], new Date());
    await alerts.evaluate([{ kind: "unknown", projectId: "api" }], new Date());
    await alerts.evaluate([drifted()], new Date());
    expect(lines(dataDir)).toEqual(["daemon.project.checkout_drift"]);
    await alerts.evaluate([healthy()], new Date());
    expect(lines(dataDir)).toHaveLength(2);
  });

  it("drops a project that left the observations without a restored line", async () => {
    const dataDir = await createTempDir("spur-checkout-alerts-");
    const alerts = new ProjectCheckoutAlerts({ dataDir });
    await alerts.evaluate([drifted()], new Date());
    await alerts.evaluate([], new Date());
    expect(lines(dataDir)).toEqual(["daemon.project.checkout_drift"]);
    await alerts.evaluate([drifted()], new Date());
    expect(lines(dataDir)).toHaveLength(2);
  });

  it("logs nothing on a failed write and one line after the next good write", async () => {
    const dataDir = await createTempDir("spur-checkout-alerts-");
    let fail = true;
    const alerts = new ProjectCheckoutAlerts({
      dataDir,
      write: (path, content) => {
        if (fail) throw new Error("disk full");
        mkdirSync(dataDir, { recursive: true });
        writeFileSync(path, content);
      },
    });
    await alerts.evaluate([drifted()], new Date());
    expect(lines(dataDir)).toEqual([]);
    fail = false;
    await alerts.evaluate([drifted()], new Date());
    await alerts.evaluate([drifted()], new Date());
    expect(lines(dataDir)).toEqual(["daemon.project.checkout_drift"]);
  });
});

describe("followProjectConfig", () => {
  const input = (repo: RepoFixture, sessionId: string) => ({
    repoPath: repo.checkout,
    worktreeBaseDir: join(repo.root, "worktrees"),
    projectId: "api",
    sessionId,
    defaultBranch: "main",
    branch: `feature/${sessionId}`,
    symlinks: [],
  });

  it("reports the registered spur.yaml once when createWorktree fast-forwards it", async () => {
    const repo = await makeRepo();
    const configPath = join(repo.checkout, "spur.yaml");
    await repo.pushConfig("v: 2\n");
    const changed: string[] = [];
    await createWorktree({
      ...input(repo, "s1"),
      aroundFastForward: followProjectConfig([configPath], (p) => changed.push(p)),
    });
    expect(changed).toEqual([configPath]);
    expect(readFileSync(configPath, "utf8")).toBe("v: 2\n");
  });

  it("reports nothing when a dirty checkout skips the fast-forward", async () => {
    const repo = await makeRepo();
    const configPath = join(repo.checkout, "spur.yaml");
    await repo.pushConfig("v: 2\n");
    writeFileSync(join(repo.checkout, "sub", "file.txt"), "edited\n");
    const changed: string[] = [];
    await createWorktree({
      ...input(repo, "dirty"),
      aroundFastForward: followProjectConfig([configPath], (p) => changed.push(p)),
    });
    expect(changed).toEqual([]);
    expect(readFileSync(configPath, "utf8")).toBe("v: 1\n");
  });

  it("ignores a manual save outside the fast-forward window", async () => {
    const repo = await makeRepo();
    const configPath = join(repo.checkout, "spur.yaml");
    const changed: string[] = [];
    const around = followProjectConfig([configPath], (p) => changed.push(p));
    writeFileSync(configPath, "v: manual\n");
    await around(async () => undefined);
    expect(changed).toEqual([]);
  });

  it("reports the new content hash, and a different hash for different content", async () => {
    const repo = await makeRepo();
    const configPath = join(repo.checkout, "spur.yaml");
    const hashes: string[] = [];
    const around = followProjectConfig([configPath], (_p, hash) => hashes.push(hash));
    await around(async () => writeFileSync(configPath, "v: 2\n"));
    await around(async () => writeFileSync(configPath, "v: 3\n"));
    expect(hashes).toHaveLength(2);
    expect(hashes[0]).not.toBe(hashes[1]);
  });

  it("reports nothing when the checkout is off defaultBranch and the file stays stale", async () => {
    const repo = await makeRepo();
    const configPath = join(repo.checkout, "spur.yaml");
    await git(repo.checkout, "checkout", "-b", "feature/parked");
    await repo.pushConfig("v: 2\n");
    const changed: string[] = [];
    await createWorktree({
      ...input(repo, "s2"),
      aroundFastForward: followProjectConfig([configPath], (p) => changed.push(p)),
    });
    expect(changed).toEqual([]);
    expect(readFileSync(configPath, "utf8")).toBe("v: 1\n");
  });

  it("does not wrap a session-branch fast-forward", async () => {
    const repo = await makeRepo();
    const configPath = join(repo.checkout, "spur.yaml");
    const live = join(repo.root, "live");
    await execFileAsync("git", ["clone", "-b", "main", repo.origin, live]);
    await git(live, "config", "core.hooksPath", "/dev/null");
    await git(live, "checkout", "-b", "feature/live");
    await git(repo.origin, "fetch", live, "feature/live:feature/live");
    await git(repo.checkout, "fetch", "origin");
    await git(repo.checkout, "checkout", "-b", "feature/live", "origin/feature/live");
    writeFileSync(join(live, "spur.yaml"), "v: live\n");
    await git(live, "commit", "-am", "live config");
    await git(repo.origin, "fetch", live, "feature/live:feature/live");
    const changed: string[] = [];
    // The branch is checked out in the project checkout, so worktree add fails after the merge.
    await createWorktree({
      ...input(repo, "live"),
      branch: "feature/live",
      aroundFastForward: followProjectConfig([configPath], (p) => changed.push(p)),
    }).catch(() => undefined);
    expect(readFileSync(configPath, "utf8")).toBe("v: live\n");
    expect(changed).toEqual([]);
  });

  it("reports a change made before the fast-forward throws", async () => {
    const repo = await makeRepo();
    const configPath = join(repo.checkout, "spur.yaml");
    const changed: string[] = [];
    await expect(
      followProjectConfig([configPath], (p) => changed.push(p))(async () => {
        writeFileSync(configPath, "v: 3\n");
        throw new Error("merge failed");
      }),
    ).rejects.toThrow("merge failed");
    expect(changed).toEqual([configPath]);
  });

  it("detects a root spur.yaml when the project path is a subdirectory", async () => {
    const repo = await makeRepo();
    const configPath = join(repo.checkout, "spur.yaml");
    const outside = join(repo.root, "elsewhere", "spur.yaml");
    mkdirSync(join(repo.root, "elsewhere"));
    writeFileSync(outside, "x: 1\n");
    const tracked = await registryPathsInCheckout(join(repo.checkout, "sub"), [
      configPath,
      outside,
    ]);
    expect(tracked).toEqual([configPath]);
    await repo.pushConfig("v: 2\n");
    const changed: string[] = [];
    await createWorktree({
      ...input(repo, "s3"),
      repoPath: join(repo.checkout, "sub"),
      aroundFastForward: followProjectConfig(tracked, (p) => changed.push(p)),
    });
    expect(changed).toEqual([configPath]);
  });

  it("tracks nothing when the project path is not a git checkout", async () => {
    const dir = await createTempDir("spur-not-git-");
    await expect(registryPathsInCheckout(dir, [join(dir, "spur.yaml")])).resolves.toEqual([]);
  });
});
