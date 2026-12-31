import { existsSync, symlinkSync, writeFileSync } from "node:fs";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { listSessions, writeSession } from "../../src/metadata.js";
import {
  createGcDeps,
  executeSessionGc,
  planSessionGc,
  type GcOpenPrIndex,
  type SessionGcExecutorDeps,
} from "../../src/session-gc.js";
import { SessionTaskBinder } from "../../src/session-tasks.js";
import { removeWorktree, withWorkspaceGitLock, workspaceExists } from "../../src/workspace.js";
import * as workspace from "../../src/workspace.js";
import type { AppConfig, SessionRecord } from "../../src/types.js";
import { createTempDir, execFileAsync } from "../helpers/common.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function git(cwd: string, ...args: string[]): Promise<void> {
  await execFileAsync("git", args, { cwd });
}

interface Fixture {
  config: AppConfig;
  repoPath: string;
  worktreePath: string;
  session: SessionRecord;
}

// Real git repo + real `git worktree add`, so the removal path under test is
// the same `git worktree remove` the daemon runs — a mocked git cannot show
// that the parent repo's worktree metadata ends up consistent.
async function createFixture(): Promise<Fixture> {
  const root = await createTempDir("spur-gc-worktree-");
  tempDirs.push(root);

  const originPath = join(root, "origin.git");
  const repoPath = join(root, "repo");
  const dataDir = join(root, "data");
  const worktreeDir = join(root, "worktrees");
  await mkdir(originPath, { recursive: true });
  await mkdir(repoPath, { recursive: true });
  await mkdir(worktreeDir, { recursive: true });

  await execFileAsync("git", ["init", "--bare", "--initial-branch=main", originPath]);
  await git(repoPath, "init", "--initial-branch=main");
  await git(repoPath, "config", "user.email", "gc@example.com");
  await git(repoPath, "config", "user.name", "GC Test");
  await writeFile(join(repoPath, "README.md"), "gc fixture\n", "utf8");
  await git(repoPath, "add", "README.md");
  await git(repoPath, "commit", "-m", "init");
  await git(originPath, "fetch", repoPath, "main:main");
  await git(repoPath, "remote", "add", "origin", originPath);
  await git(repoPath, "fetch", "origin");

  const worktreePath = join(worktreeDir, "api", "api-1");
  await git(repoPath, "worktree", "add", "-b", "feature/gc-one", worktreePath, "main");

  const configPath = join(root, "spur.yaml");
  await writeFile(
    configPath,
    [
      `dataDir: ${dataDir}`,
      `worktreeDir: ${worktreeDir}`,
      "projects:",
      "  api:",
      `    path: ${repoPath}`,
      "",
    ].join("\n"),
    "utf8",
  );
  const config = loadConfig(configPath);

  const session: SessionRecord = {
    id: "api-1",
    project: "api",
    workspaceId: "api-1",
    agent: "claude",
    prompt: "ship it",
    branch: "feature/gc-one",
    worktree: true,
    worktreePath,
    tmuxSession: "api-1",
    launchCommand: "claude",
    status: "completed",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  writeSession(config.dataDir, session);

  return { config, repoPath, worktreePath, session };
}

// Only the gh probe is faked; removal, archival, sizing, and the dirty and
// unpushed guards all run for real against the fixture repo.
function depsWithoutGh(config: AppConfig, openPrs: GcOpenPrIndex): SessionGcExecutorDeps {
  return {
    ...createGcDeps(config),
    openPrIndex: async () => openPrs,
  };
}

function planFor(config: AppConfig, limit = 100) {
  return planSessionGc({
    sessions: listSessions(config.dataDir),
    worktreeDir: config.worktreeDir,
    now: new Date("2026-08-01T00:00:00.000Z"),
    olderThanDays: 30,
    statuses: ["completed", "killed", "stopped"],
    limit,
    pathExists: (path) => workspaceExists(path),
  });
}

const NO_OPEN_PRS: GcOpenPrIndex = { numbers: new Set(), branches: new Set() };

describe("session gc against a real git worktree", () => {
  it("rechecks retained error before git removal after waiting for the workspace lock", async () => {
    const fixture = await createFixture();
    const stopped = { ...fixture.session, status: "stopped" as const };
    writeSession(fixture.config.dataDir, stopped);
    const group = planFor(fixture.config).groups[0];
    if (!group) throw new Error("fixture has no GC group");
    const lockPath = join(fixture.repoPath, ".git", "spur-workspace.lock");
    writeFileSync(lockPath, `${process.pid}:test`);
    const ownerProbe = vi.spyOn(process, "kill");
    const removal = createGcDeps(fixture.config).removeWorktree(group, [stopped]);
    const outcome = expect(removal).resolves.toEqual({
      status: "blocked",
      reason: "retained_error",
    });
    try {
      await vi.waitFor(() => expect(ownerProbe).toHaveBeenCalledWith(process.pid, 0));
    } finally {
      ownerProbe.mockRestore();
    }
    writeSession(fixture.config.dataDir, { ...stopped, error: "probe failed" });
    await rm(lockPath);
    await outcome;

    expect(existsSync(fixture.worktreePath)).toBe(true);
    expect(listSessions(fixture.config.dataDir)[0]?.error).toBe("probe failed");
    const { stdout } = await execFileAsync("git", ["worktree", "list", "--porcelain"], {
      cwd: fixture.repoPath,
    });
    expect(stdout).toContain(fixture.worktreePath);
  });

  it("rechecks for a spawn that joined the workspace after waiting for the workspace lock", async () => {
    const fixture = await createFixture();
    const group = planFor(fixture.config).groups[0];
    if (!group) throw new Error("fixture has no GC group");
    const lockPath = join(fixture.repoPath, ".git", "spur-workspace.lock");
    writeFileSync(lockPath, `${process.pid}:test`);
    const ownerProbe = vi.spyOn(process, "kill");
    const removal = createGcDeps(fixture.config).removeWorktree(group, [fixture.session]);
    const outcome = expect(removal).resolves.toEqual({
      status: "blocked",
      reason: "changed_during_run",
    });
    try {
      await vi.waitFor(() => expect(ownerProbe).toHaveBeenCalledWith(process.pid, 0));
    } finally {
      ownerProbe.mockRestore();
    }
    writeSession(fixture.config.dataDir, {
      ...fixture.session,
      id: "api-2",
      status: "spawning",
      tmuxSession: "api-2",
    });
    await rm(lockPath);
    await outcome;

    expect(existsSync(fixture.worktreePath)).toBe(true);
  });

  it("rechecks for a peer recorded under a symlink of the checkout after waiting for the lock", async () => {
    const fixture = await createFixture();
    const group = planFor(fixture.config).groups[0];
    if (!group) throw new Error("fixture has no GC group");
    const alias = join(fixture.worktreePath, "..", "alias-of-api-1");
    symlinkSync(fixture.worktreePath, alias);
    const lockPath = join(fixture.repoPath, ".git", "spur-workspace.lock");
    writeFileSync(lockPath, `${process.pid}:test`);
    const ownerProbe = vi.spyOn(process, "kill");
    const removal = createGcDeps(fixture.config).removeWorktree(group, [fixture.session]);
    const outcome = expect(removal).resolves.toEqual({
      status: "blocked",
      reason: "changed_during_run",
    });
    try {
      await vi.waitFor(() => expect(ownerProbe).toHaveBeenCalledWith(process.pid, 0));
    } finally {
      ownerProbe.mockRestore();
    }
    writeSession(fixture.config.dataDir, {
      ...fixture.session,
      id: "api-2",
      workspaceId: "api-2",
      status: "running",
      tmuxSession: "api-2",
      worktreePath: alias,
    });
    await rm(lockPath);
    await outcome;

    expect(existsSync(fixture.worktreePath)).toBe(true);
  });

  it("rechecks task holds after waiting for the workspace lock", async () => {
    const fixture = await createFixture();
    const group = planFor(fixture.config).groups[0];
    if (!group) throw new Error("fixture has no GC group");
    const binder = new SessionTaskBinder(() => fixture.config.dataDir, vi.fn());
    onTestFinished(() => binder.closeSessionJournalScan());
    await binder.ready();
    const taskId = binder.bindPlaceholder({ ...fixture.session, id: "api-task" }, {});
    const lockPath = join(fixture.repoPath, ".git", "spur-workspace.lock");
    writeFileSync(lockPath, `${process.pid}:test`);
    const ownerProbe = vi.spyOn(process, "kill");
    const removal = createGcDeps(fixture.config).removeWorktree(group, [fixture.session]);
    const outcome = expect(removal).resolves.toEqual({
      status: "blocked",
      reason: "task_worktree",
      heldByTask: { project: fixture.session.project, taskId },
    });
    try {
      await vi.waitFor(() => expect(ownerProbe).toHaveBeenCalledWith(process.pid, 0));
    } finally {
      ownerProbe.mockRestore();
    }
    binder.bindPlaceholder(fixture.session, {
      taskId,
      worktree: { observed: null, home: fixture.session.id },
    });
    await rm(lockPath);
    await outcome;

    expect(existsSync(fixture.worktreePath)).toBe(true);
  });

  it("reports a task hold that appears under the workspace lock as blocked, not reclaimed", async () => {
    const fixture = await createFixture();
    const plan = planFor(fixture.config);
    const binder = new SessionTaskBinder(() => fixture.config.dataDir, vi.fn());
    onTestFinished(() => binder.closeSessionJournalScan());
    await binder.ready();
    const taskId = binder.bindPlaceholder({ ...fixture.session, id: "api-task" }, {});
    const lockPath = join(fixture.repoPath, ".git", "spur-workspace.lock");
    writeFileSync(lockPath, `${process.pid}:test`);
    const ownerProbe = vi.spyOn(process, "kill");
    const execution = executeSessionGc(plan, depsWithoutGh(fixture.config, NO_OPEN_PRS), {
      dryRun: false,
      sizes: false,
    });
    try {
      await vi.waitFor(() => expect(ownerProbe).toHaveBeenCalledWith(process.pid, 0));
    } finally {
      ownerProbe.mockRestore();
    }
    binder.bindPlaceholder(fixture.session, {
      taskId,
      worktree: { observed: null, home: fixture.session.id },
    });
    await rm(lockPath);
    const report = await execution;

    expect(report.groups[0]).toMatchObject({
      action: "blocked",
      blockReasons: ["task_worktree"],
      heldByTask: { project: "api", taskId },
      removed: false,
      archived: false,
      archiveSessionIds: [],
    });
    expect(report.totals.worktreesRemoved).toBe(0);
    expect(existsSync(fixture.worktreePath)).toBe(true);
    expect(listSessions(fixture.config.dataDir)).toHaveLength(1);
  });

  it("holds the workspace lock a task join binds under until Git has removed the checkout", async () => {
    const fixture = await createFixture();
    let releaseGuard = (): void => {};
    const guardHeld = new Promise<void>((resolve) => (releaseGuard = resolve));
    let guardEntered = (): void => {};
    const entered = new Promise<void>((resolve) => (guardEntered = resolve));
    const removal = removeWorktree(fixture.repoPath, fixture.worktreePath, async () => {
      guardEntered();
      await guardHeld;
    });
    await entered;

    // The join bind: takes the same lock, then rechecks the checkout.
    let binding: "waiting" | "ran" = "waiting";
    let checkoutSeenByJoin: boolean | null = null;
    const join = withWorkspaceGitLock(fixture.repoPath, async () => {
      binding = "ran";
      checkoutSeenByJoin = workspaceExists(fixture.worktreePath);
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(binding).toBe("waiting");

    releaseGuard();
    await removal;
    await join;
    expect(checkoutSeenByJoin).toBe(false);
    expect(existsSync(fixture.worktreePath)).toBe(false);
  });

  it("keeps the workspace lock through the direct-removal fallback", async () => {
    const fixture = await createFixture();
    // Not a registered worktree: `git worktree remove` fails and the fallback deletes it.
    const plain = join(fixture.repoPath, "..", "plain-checkout");
    await mkdir(plain, { recursive: true });
    let calls = 0;
    let fallbackEntered = (): void => {};
    const entered = new Promise<void>((resolve) => (fallbackEntered = resolve));
    let releaseFallback = (): void => {};
    const held = new Promise<void>((resolve) => (releaseFallback = resolve));
    const removal = removeWorktree(fixture.repoPath, plain, async () => {
      calls += 1;
      if (calls === 2) {
        fallbackEntered();
        await held;
      }
    });
    await entered;

    let binding: "waiting" | "ran" = "waiting";
    let checkoutSeenByJoin: boolean | null = null;
    const joined = withWorkspaceGitLock(fixture.repoPath, async () => {
      binding = "ran";
      checkoutSeenByJoin = workspaceExists(plain);
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(binding).toBe("waiting");

    releaseFallback();
    await removal;
    await joined;
    expect(checkoutSeenByJoin).toBe(false);
  });

  it("refuses to delete when the workspace lock cannot be taken", async () => {
    const fixture = await createFixture();
    const notARepo = join(fixture.repoPath, "..", "not-a-repo");
    await mkdir(notARepo, { recursive: true });
    const checkout = join(notARepo, "checkout");
    await mkdir(checkout, { recursive: true });
    await expect(removeWorktree(notARepo, checkout)).rejects.toThrow();
    expect(existsSync(checkout)).toBe(true);
  });

  it("classifies a workspace lock failure before attempting removal", async () => {
    const fixture = await createFixture();
    const [group] = planFor(fixture.config).groups;
    if (!group) throw new Error("fixture has no GC group");
    await mkdir(join(fixture.repoPath, ".git", "spur-workspace.lock"));

    const deps = depsWithoutGh(fixture.config, NO_OPEN_PRS);
    await expect(deps.removeWorktree(group, [fixture.session])).resolves.toMatchObject({
      status: "failed_before_removal",
      error: expect.objectContaining({ code: "EISDIR" }),
    });
    expect(existsSync(fixture.worktreePath)).toBe(true);
  });

  it("removes the worktree through git, prunes the repo, archives the record, and reports freed bytes", async () => {
    const fixture = await createFixture();
    const plan = planFor(fixture.config);

    expect(plan.groups[0]?.action).toBe("reclaim");

    const report = await executeSessionGc(plan, depsWithoutGh(fixture.config, NO_OPEN_PRS), {
      dryRun: false,
      sizes: true,
    });

    expect(report.groups[0]?.removed).toBe(true);
    expect(report.groups[0]?.archived).toBe(true);
    expect(existsSync(fixture.worktreePath)).toBe(false);
    expect(report.totals.freedBytes ?? 0).toBeGreaterThan(0);

    // git-side metadata is consistent: the repo no longer lists the worktree.
    const { stdout } = await execFileAsync("git", ["worktree", "list", "--porcelain"], {
      cwd: fixture.repoPath,
    });
    expect(stdout).not.toContain(fixture.worktreePath);

    // The record left dataDir/sessions and lives under sessions-archive.
    expect(listSessions(fixture.config.dataDir)).toEqual([]);
    expect(existsSync(join(fixture.config.dataDir, "sessions-archive", "api", "api-1.json"))).toBe(
      true,
    );
  });

  it("keeps a worktree and its record when the owner shards conflict", async () => {
    const fixture = await createFixture();
    for (const shard of [
      join(fixture.config.dataDir, "sessions", "api-1"),
      join(fixture.config.dataDir, "sessions-archive", "api", "api-1"),
    ]) {
      await mkdir(shard, { recursive: true });
      await writeFile(join(shard, "events.jsonl"), "retained\n");
    }
    const report = await executeSessionGc(
      planFor(fixture.config),
      depsWithoutGh(fixture.config, NO_OPEN_PRS),
      { dryRun: false, sizes: true },
    );

    expect(report.groups[0]).toMatchObject({
      action: "blocked",
      blockReasons: ["archive_shard_collision"],
      removed: false,
      archived: false,
    });
    expect(existsSync(fixture.worktreePath)).toBe(true);
    expect(listSessions(fixture.config.dataDir).map((session) => session.id)).toEqual(["api-1"]);
    expect(report.totals).toMatchObject({ worktreesRemoved: 0, freedBytes: 0, errors: 1 });
  });

  it("does not charge or run Git removal when the checkout disappears during repository lookup", async () => {
    const fixture = await createFixture();
    const config = { ...fixture.config, projects: {} };
    writeSession(config.dataDir, {
      ...fixture.session,
      id: "api-2",
      workspaceId: "api-2",
      tmuxSession: "api-2",
      worktree: false,
      worktreePath: "",
      updatedAt: "2026-01-02T00:00:00.000Z",
    });
    let resumeLookup = () => {};
    const held = new Promise<void>((resolve) => {
      resumeLookup = resolve;
    });
    const lookup = vi
      .spyOn(workspace, "resolveRepoPathFromWorktree")
      .mockImplementationOnce(async () => {
        await held;
        return fixture.repoPath;
      });
    const deps = depsWithoutGh(config, NO_OPEN_PRS);
    const pruneRepo = vi.spyOn(deps, "pruneRepo");
    const archive = deps.archiveGroup;
    const pending = executeSessionGc(
      planFor(config, 1),
      {
        ...deps,
        archiveGroup: (members) =>
          members.some((member) => member.id === "api-1")
            ? { archivedIds: [], collisionIds: [] }
            : archive(members),
      },
      { dryRun: false, sizes: true },
    );
    try {
      await vi.waitFor(() => expect(lookup).toHaveBeenCalledWith(fixture.worktreePath));
      await rm(fixture.worktreePath, { recursive: true });
    } finally {
      resumeLookup();
      lookup.mockRestore();
    }
    const report = await pending;

    expect(report.groups).toMatchObject([
      { action: "archive", removed: false, archived: false, archiveSessionIds: [] },
      { action: "archive", archived: true, archiveSessionIds: ["api-2"] },
    ]);
    expect(pruneRepo).not.toHaveBeenCalled();
    expect(listSessions(config.dataDir).map((session) => session.id)).toEqual(["api-1"]);
    expect(report.totals).toMatchObject({ worktreesRemoved: 0, freedBytes: 0, errors: 0 });
    const { stdout } = await execFileAsync("git", ["worktree", "list", "--porcelain"], {
      cwd: fixture.repoPath,
    });
    expect(stdout).toContain(fixture.worktreePath);
  });

  it("leaves the action slot available when repository lookup fails before removal", async () => {
    const fixture = await createFixture();
    const config = { ...fixture.config, projects: {} };
    writeSession(config.dataDir, {
      ...fixture.session,
      id: "api-2",
      workspaceId: "api-2",
      tmuxSession: "api-2",
      worktree: false,
      worktreePath: "",
      updatedAt: "2026-01-02T00:00:00.000Z",
    });
    const lookup = vi
      .spyOn(workspace, "resolveRepoPathFromWorktree")
      .mockResolvedValueOnce(undefined);
    try {
      const report = await executeSessionGc(
        planFor(config, 1),
        depsWithoutGh(config, NO_OPEN_PRS),
        { dryRun: false, sizes: false },
      );

      expect(lookup).toHaveBeenCalledWith(fixture.worktreePath);
      expect(report.groups).toMatchObject([
        {
          action: "blocked",
          removed: false,
          archived: false,
          error: expect.stringContaining("Cannot resolve repository root"),
        },
        { action: "archive", archiveSessionIds: ["api-2"] },
      ]);
      expect(existsSync(fixture.worktreePath)).toBe(true);
      expect(report.totals).toMatchObject({ worktreesRemoved: 0, recordsArchived: 1, errors: 1 });
    } finally {
      lookup.mockRestore();
    }
  });

  it.skipIf(process.geteuid?.() === 0)(
    "charges an indeterminate removal that deleted the checkout and failed Git cleanup",
    async () => {
      const fixture = await createFixture();
      const registered = join(fixture.repoPath, ".git", "worktrees");
      const deps = depsWithoutGh(fixture.config, NO_OPEN_PRS);
      const younger = {
        ...fixture.session,
        id: "api-2",
        workspaceId: "api-2",
        tmuxSession: "api-2",
        worktree: false,
        worktreePath: "",
        updatedAt: "2026-01-02T00:00:00.000Z",
      };
      writeSession(fixture.config.dataDir, younger);
      const plan = planFor(fixture.config, 1);
      await chmod(registered, 0o500);
      try {
        const report = await executeSessionGc(plan, deps, { dryRun: false, sizes: true });
        expect(existsSync(fixture.worktreePath)).toBe(false);
        expect(report.groups).toHaveLength(1);
        expect(report.groups[0]).toMatchObject({
          removed: false,
          archived: false,
          archiveSessionIds: [],
          error: expect.stringContaining("Permission denied"),
        });
        expect(report.totals).toMatchObject({ worktreesRemoved: 0, freedBytes: 0, errors: 1 });
        expect(listSessions(fixture.config.dataDir)).toHaveLength(2);
      } finally {
        await chmod(registered, 0o700);
      }
    },
  );

  it("reports a fallback guard collision together with the failed Git attempt", async () => {
    const fixture = await createFixture();
    const deps = depsWithoutGh(fixture.config, NO_OPEN_PRS);
    const remove = vi
      .spyOn(workspace, "removeWorktree")
      .mockImplementationOnce(async (_, __, guard) => {
        await guard?.();
        for (const shard of [
          join(fixture.config.dataDir, "sessions", "api-1"),
          join(fixture.config.dataDir, "sessions-archive", "api", "api-1"),
        ]) {
          await mkdir(shard, { recursive: true });
          await writeFile(join(shard, "events.jsonl"), "retained\n");
        }
        await guard?.({ error: new Error("Git cleanup failed") });
      });
    try {
      const report = await executeSessionGc(planFor(fixture.config, 1), deps, {
        dryRun: false,
        sizes: true,
      });
      expect(remove).toHaveBeenCalledOnce();
      expect(report.groups[0]).toMatchObject({
        action: "blocked",
        blockReasons: ["archive_shard_collision"],
        removed: false,
        archived: false,
        error: expect.stringContaining("Retained records: api-1. Git cleanup failed"),
      });
      expect(report.totals).toMatchObject({ worktreesRemoved: 0, freedBytes: 0, errors: 1 });
      expect(listSessions(fixture.config.dataDir).map((member) => member.id)).toEqual(["api-1"]);
    } finally {
      remove.mockRestore();
    }
  });

  it("dry run leaves the worktree and the record exactly where they were", async () => {
    const fixture = await createFixture();

    const report = await executeSessionGc(
      planFor(fixture.config),
      depsWithoutGh(fixture.config, NO_OPEN_PRS),
      { dryRun: true, sizes: true },
    );

    expect(report.groups[0]?.action).toBe("reclaim");
    expect(report.groups[0]?.removed).toBe(false);
    expect(existsSync(fixture.worktreePath)).toBe(true);
    expect(listSessions(fixture.config.dataDir).map((session) => session.id)).toEqual(["api-1"]);
  });

  it("blocks an uncommitted-work worktree instead of letting git worktree remove --force destroy it", async () => {
    const fixture = await createFixture();
    writeFileSync(join(fixture.worktreePath, "scratch.txt"), "unsaved work\n");

    const report = await executeSessionGc(
      planFor(fixture.config),
      depsWithoutGh(fixture.config, NO_OPEN_PRS),
      { dryRun: false, sizes: false },
    );

    expect(report.groups[0]?.action).toBe("blocked");
    expect(report.groups[0]?.blockReasons).toEqual(["uncommitted_changes"]);
    expect(existsSync(join(fixture.worktreePath, "scratch.txt"))).toBe(true);
    expect(listSessions(fixture.config.dataDir).map((session) => session.id)).toEqual(["api-1"]);
  });

  it("blocks a stale-parked session's worktree — it is an idle in-progress task, not an abandoned one (FIX 5)", async () => {
    const fixture = await createFixture();
    writeSession(fixture.config.dataDir, {
      ...fixture.session,
      status: "stopped",
      stopReason: "stale_timeout",
    });

    const report = await executeSessionGc(
      planFor(fixture.config),
      depsWithoutGh(fixture.config, NO_OPEN_PRS),
      { dryRun: false, sizes: false },
    );

    expect(report.groups[0]?.blockReasons).toEqual(["live_session"]);
    expect(existsSync(fixture.worktreePath)).toBe(true);
    expect(listSessions(fixture.config.dataDir).map((session) => session.id)).toEqual(["api-1"]);
  });

  it("blocks a stale-parked session's record from archival even when its worktree is already gone from disk (GC's second liveness check, GAP C)", async () => {
    // Distinct from the "blocks a stale-parked session's worktree" case
    // above: there the worktree still exists on disk, so the plan classifies
    // action "reclaim" and the FIRST liveness check (guarding removeWorktree)
    // is what fires. Here the worktree is already gone before planning even
    // runs (e.g. a prior GC run removed it but crashed before archiving, or
    // it was deleted out of band) — planSessionGc's own pathExists check
    // then classifies this group "archive" outright, with no
    // protectedSessionIds passed in by this test's planFor helper. The only
    // thing standing between this parked-and-still-resumable record and
    // archiveGroup is executeSessionGc's SECOND liveness check, right before
    // archiving. A mutation dropping that second check would archive it: the
    // session vanishes from the fleet and can never be woken again.
    const fixture = await createFixture();
    writeSession(fixture.config.dataDir, { ...fixture.session, status: "stopped" });
    await rm(fixture.worktreePath, { recursive: true, force: true });

    const plan = planFor(fixture.config);
    expect(plan.groups[0]?.action).toBe("archive");
    // Parked after planning, updatedAt untouched: only the pre-archive
    // liveness recheck can see it.
    writeSession(fixture.config.dataDir, {
      ...fixture.session,
      status: "stopped",
      stopReason: "stale_timeout",
    });

    const report = await executeSessionGc(plan, depsWithoutGh(fixture.config, NO_OPEN_PRS), {
      dryRun: false,
      sizes: false,
    });

    expect(report.groups[0]?.blockReasons).toEqual(["live_session"]);
    expect(report.groups[0]?.archived).toBe(false);
    expect(listSessions(fixture.config.dataDir).map((session) => session.id)).toEqual(["api-1"]);
    expect(existsSync(join(fixture.config.dataDir, "sessions-archive", "api", "api-1.json"))).toBe(
      false,
    );
  });

  it("archives all but the newest record of a dirty shared worktree and leaves the worktree intact", async () => {
    const fixture = await createFixture();
    const sibling = (id: string, updatedAt: string): SessionRecord => ({
      ...fixture.session,
      id,
      workspaceId: "api-1",
      tmuxSession: id,
      updatedAt,
    });
    writeSession(fixture.config.dataDir, sibling("api-2", "2026-01-02T00:00:00.000Z"));
    writeSession(fixture.config.dataDir, sibling("api-3", "2026-01-03T00:00:00.000Z"));
    writeFileSync(join(fixture.worktreePath, "scratch.txt"), "unsaved work\n");

    const report = await executeSessionGc(
      planFor(fixture.config),
      depsWithoutGh(fixture.config, NO_OPEN_PRS),
      { dryRun: false, sizes: false },
    );

    expect(report.groups[0]).toMatchObject({
      action: "partial",
      blockReasons: ["uncommitted_changes"],
      archiveSessionIds: ["api-2"],
      removed: false,
      archived: true,
    });
    expect(
      listSessions(fixture.config.dataDir)
        .map((session) => session.id)
        .sort(),
    ).toEqual(["api-1", "api-3"]);
    expect(existsSync(join(fixture.config.dataDir, "sessions-archive", "api", "api-2.json"))).toBe(
      true,
    );
    expect(existsSync(join(fixture.worktreePath, "scratch.txt"))).toBe(true);
  });

  it("keeps a record for a dirty owned worktree shared with a worktree:false record", async () => {
    const fixture = await createFixture();
    writeSession(fixture.config.dataDir, {
      ...fixture.session,
      id: "api-2",
      workspaceId: "api-2",
      worktree: false,
      tmuxSession: "api-2",
    });
    writeFileSync(join(fixture.worktreePath, "scratch.txt"), "unsaved work\n");

    const plan = planFor(fixture.config);
    expect(plan.groups[0]?.action).toBe("partial");
    const report = await executeSessionGc(plan, depsWithoutGh(fixture.config, NO_OPEN_PRS), {
      dryRun: false,
      sizes: false,
    });

    expect(report.groups[0]).toMatchObject({ action: "partial", removed: false, archived: true });
    expect(listSessions(fixture.config.dataDir)).toHaveLength(1);
    expect(existsSync(join(fixture.worktreePath, "scratch.txt"))).toBe(true);
  });

  it("keeps the worktree:true record across successive sweeps when a newer alias shares a dirty worktree", async () => {
    const fixture = await createFixture();
    writeSession(fixture.config.dataDir, {
      ...fixture.session,
      id: "api-2",
      workspaceId: "api-2",
      worktree: false,
      tmuxSession: "api-2",
      updatedAt: "2026-01-02T00:00:00.000Z",
    });
    writeFileSync(join(fixture.worktreePath, "scratch.txt"), "unsaved work\n");

    for (let sweep = 0; sweep < 2; sweep += 1) {
      await executeSessionGc(planFor(fixture.config), depsWithoutGh(fixture.config, NO_OPEN_PRS), {
        dryRun: false,
        sizes: false,
      });
    }

    expect(listSessions(fixture.config.dataDir).map((session) => session.id)).toEqual(["api-1"]);
    expect(existsSync(join(fixture.worktreePath, "scratch.txt"))).toBe(true);
  });

  it("blocks a worktree holding unpushed commits", async () => {
    const fixture = await createFixture();
    await writeFile(join(fixture.worktreePath, "feature.txt"), "local only\n", "utf8");
    await git(fixture.worktreePath, "add", "feature.txt");
    await git(fixture.worktreePath, "commit", "-m", "local work");

    const report = await executeSessionGc(
      planFor(fixture.config),
      depsWithoutGh(fixture.config, NO_OPEN_PRS),
      { dryRun: false, sizes: false },
    );

    expect(report.groups[0]?.blockReasons).toEqual(["unpushed_commits"]);
    expect(existsSync(fixture.worktreePath)).toBe(true);
  });

  it("blocks a worktree whose branch still has an open PR", async () => {
    const fixture = await createFixture();

    const report = await executeSessionGc(
      planFor(fixture.config),
      depsWithoutGh(fixture.config, {
        checkoutRepo: "acme/api",
        numbers: new Set(),
        branches: new Set(["acme/api#feature/gc-one"]),
      }),
      { dryRun: false, sizes: false },
    );

    expect(report.groups[0]?.blockReasons).toEqual(["open_pr"]);
    expect(existsSync(fixture.worktreePath)).toBe(true);
    expect(listSessions(fixture.config.dataDir).map((session) => session.id)).toEqual(["api-1"]);
  });
});
