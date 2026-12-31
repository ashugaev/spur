import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readEventLog, resetEventLogCollapse } from "../../src/event-log.js";
import { SessionService } from "../../src/session-service.js";
import * as workspace from "../../src/workspace.js";
import { createTempDir, execFileAsync } from "../helpers/common.js";

const services: SessionService[] = [];
afterEach(() => {
  for (const service of services.splice(0)) service.dispose();
  vi.restoreAllMocks();
  resetEventLogCollapse();
});

interface Fixture {
  dir: string;
  repo: string;
  dataDir: string;
  configPath: string;
  start: () => SessionService;
}

/** A git repo on `branch` holding spur.yaml; project `fixture` has defaultBranch main. */
async function fixture(branch: string): Promise<Fixture> {
  const dir = await createTempDir("spur-service-checkout-");
  const repo = join(dir, "repo");
  mkdirSync(repo);
  const git = (...args: string[]) =>
    execFileAsync(
      "git",
      [
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.com",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      { cwd: repo },
    );
  await git("init", "-b", branch);
  const dataDir = join(dir, "data");
  const configPath = join(repo, "spur.yaml");
  writeFileSync(
    configPath,
    JSON.stringify({
      server: { host: "127.0.0.1", port: 44558 },
      dataDir,
      worktreeDir: join(dir, "worktrees"),
      projects: { fixture: { path: repo, defaultBranch: "main", sources: {} } },
    }),
  );
  await git("add", ".");
  await git("commit", "-m", "init");
  return {
    dir,
    repo,
    dataDir,
    configPath,
    start: () => {
      const service = new SessionService(configPath, undefined, { deferBackgroundLoops: true });
      services.push(service);
      return service;
    },
  };
}

function tick(service: SessionService) {
  return (
    service as unknown as { runProjectCheckoutTick(): Promise<void> }
  ).runProjectCheckoutTick();
}

const driftLines = (dataDir: string) =>
  readEventLog(dataDir).filter((entry) => entry.event === "daemon.project.checkout_drift");

describe("project checkout drift at runtime", () => {
  it("logs one drift line at boot and none after a restart on the same dataDir", async () => {
    const f = await fixture("feature/parked");
    const first = f.start();
    first.startBackgroundLoops();
    await first.settleBackgroundSpawns();
    expect(driftLines(f.dataDir)).toHaveLength(1);
    expect(driftLines(f.dataDir)[0]).toMatchObject({
      projectId: "fixture",
      details: { branch: "feature/parked", defaultBranch: "main" },
    });

    first.dispose();
    const second = f.start();
    second.startBackgroundLoops();
    await second.settleBackgroundSpawns();
    expect(driftLines(f.dataDir)).toHaveLength(1);
  });

  it("logs nothing for a checkout on defaultBranch", async () => {
    const f = await fixture("main");
    const service = f.start();
    service.startBackgroundLoops();
    await service.settleBackgroundSpawns();
    expect(
      readEventLog(f.dataDir).filter((e) => e.event.startsWith("daemon.project.checkout_")),
    ).toEqual([]);
  });
});

describe("config change during worktree creation", () => {
  const worktreeInput = (f: Fixture) => ({
    repoPath: f.repo,
    worktreeBaseDir: join(f.dir, "worktrees"),
    projectId: "fixture",
    sessionId: "fixture-1",
    defaultBranch: "main",
    branch: "feature/one",
    symlinks: [],
  });
  const create = (service: SessionService, f: Fixture) =>
    (
      service as unknown as {
        createProjectWorktree(input: ReturnType<typeof worktreeInput>): Promise<string>;
      }
    ).createProjectWorktree(worktreeInput(f));

  type Change = Parameters<Parameters<SessionService["projectConfigChanges"]["subscribe"]>[0]>[0];
  const listen = (service: SessionService) => {
    const changes: Change[] = [];
    service.projectConfigChanges.subscribe((change) => changes.push(change));
    return changes;
  };
  /** createWorktree stand-in whose fast-forward rewrites spur.yaml with `body()`. */
  const fastForwardWrites = (f: Fixture, body: () => string) =>
    vi.spyOn(workspace, "createWorktree").mockImplementation(async (input) => {
      await input.aroundFastForward?.(async () => writeFileSync(f.configPath, body()));
      return join(f.dir, "worktrees", "fixture", "fixture-1");
    });

  it("emits only from the checkout tick, once per path until acknowledged", async () => {
    const f = await fixture("main");
    const service = f.start();
    const changes = listen(service);
    fastForwardWrites(f, () => "v: 2\n");

    await create(service, f);
    expect(changes).toEqual([]);

    await tick(service);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ projectId: "fixture", configPath: f.configPath });

    await tick(service);
    expect(changes).toHaveLength(1);

    changes[0]!.acknowledge(true);
    await tick(service);
    expect(changes).toHaveLength(1);
  });

  it("emits nothing when no fast-forward changes the file", async () => {
    const f = await fixture("main");
    const service = f.start();
    const changes = listen(service);
    vi.spyOn(workspace, "createWorktree").mockImplementation(async (input) => {
      writeFileSync(f.configPath, "v: manual\n");
      await input.aroundFastForward?.(async () => undefined);
      return "/unused";
    });
    await create(service, f);
    await tick(service);
    expect(changes).toEqual([]);
  });

  it("retries a failed reload once per tick and gives up after 3 attempts, logging once", async () => {
    const f = await fixture("main");
    const service = f.start();
    const changes = listen(service);
    fastForwardWrites(f, () => "v: 2\n");
    await create(service, f);

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await tick(service);
      expect(changes).toHaveLength(attempt);
      changes[attempt - 1]!.acknowledge(false);
    }
    const gaveUp = () =>
      readEventLog(f.dataDir).filter((entry) => entry.message?.includes("giving up"));
    expect(gaveUp()).toHaveLength(1);

    await tick(service);
    await tick(service);
    expect(changes).toHaveLength(3);

    // The same content never queues again; new content starts a fresh budget.
    writeFileSync(f.configPath, "v: manual\n");
    await create(service, f);
    await tick(service);
    expect(changes).toHaveLength(3);
    fastForwardWrites(f, () => "v: 3\n");
    await create(service, f);
    await tick(service);
    expect(changes).toHaveLength(4);
    expect(gaveUp()).toHaveLength(1);
  });

  it("keeps a pending reload when a tick runs before anything subscribes", async () => {
    const f = await fixture("main");
    const service = f.start();
    fastForwardWrites(f, () => "v: 2\n");
    await create(service, f);

    await tick(service);
    await tick(service);
    const changes = listen(service);
    await tick(service);
    expect(changes).toHaveLength(1);
  });

  it("stops retrying after an acknowledged reload", async () => {
    const f = await fixture("main");
    const service = f.start();
    const changes = listen(service);
    fastForwardWrites(f, () => "v: 2\n");
    await create(service, f);
    await tick(service);
    changes[0]!.acknowledge(false);
    await tick(service);
    expect(changes).toHaveLength(2);
    changes[1]!.acknowledge(true);
    await tick(service);
    await tick(service);
    expect(changes).toHaveLength(2);
  });
});

describe("project checkout tick failure", () => {
  const warnings = (dataDir: string) =>
    readEventLog(dataDir).filter(
      (entry) =>
        entry.event === "daemon.registry.warning" &&
        entry.message?.startsWith("Project checkout check failed"),
    );

  it("logs a repeating failure once and again only after it clears", async () => {
    const f = await fixture("main");
    const service = f.start();
    const stateFile = join(f.dataDir, "project-checkout-alerts.json");
    mkdirSync(stateFile, { recursive: true });

    await tick(service);
    // The log's own 60s collapse must not mask a repeat.
    resetEventLogCollapse();
    await tick(service);
    expect(warnings(f.dataDir)).toHaveLength(1);

    rmSync(stateFile, { recursive: true });
    await tick(service);
    mkdirSync(stateFile);
    resetEventLogCollapse();
    await tick(service);
    expect(warnings(f.dataDir)).toHaveLength(2);
  });
});
