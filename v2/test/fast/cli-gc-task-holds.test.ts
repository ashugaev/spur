import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as ConfigModule from "../../src/config.js";
import type * as RegistryModule from "../../src/registry.js";
import type * as RuntimeTmuxModule from "../../src/runtime-tmux.js";
import type * as WorkspaceModule from "../../src/workspace.js";
import { writeSession } from "../../src/metadata.js";
import { TaskStore } from "../../src/task-store.js";
import type { GcReport } from "../../src/session-gc.js";
import type { SessionRecord } from "../../src/types.js";

const { writeStdoutMock, ensureInstanceConfigMock, loadConfigMock, buildMergedMock, removeMock } =
  vi.hoisted(() => ({
    writeStdoutMock: vi.fn(),
    ensureInstanceConfigMock: vi.fn(),
    loadConfigMock: vi.fn(),
    buildMergedMock: vi.fn(),
    removeMock: vi.fn(),
  }));

vi.mock("../../src/io.js", () => ({ writeStderr: vi.fn(), writeStdout: writeStdoutMock }));
vi.mock("../../src/config.js", async () => {
  const actual = await vi.importActual<typeof ConfigModule>("../../src/config.js");
  return {
    ...actual,
    ensureInstanceConfig: ensureInstanceConfigMock,
    loadConfig: loadConfigMock,
  };
});
vi.mock("../../src/registry.js", async () => {
  const actual = await vi.importActual<typeof RegistryModule>("../../src/registry.js");
  return {
    ...actual,
    readConfigRegistryFile: () => ({ configPaths: [] }),
    buildMergedConfig: buildMergedMock,
  };
});
vi.mock("../../src/runtime-tmux.js", async () => {
  const actual = await vi.importActual<typeof RuntimeTmuxModule>("../../src/runtime-tmux.js");
  return { ...actual, setTmuxSocketName: vi.fn() };
});
vi.mock("../../src/workspace.js", async () => {
  const actual = await vi.importActual<typeof WorkspaceModule>("../../src/workspace.js");
  return { ...actual, removeWorktree: removeMock, pruneRepoWorktrees: vi.fn() };
});

let tempDir: string;
let dataDir: string;
let checkout: string;

function record(): SessionRecord {
  return {
    id: "api-1",
    project: "api",
    workspaceId: "api-1",
    agent: "claude",
    prompt: "x",
    branch: "api-1",
    worktree: true,
    worktreePath: checkout,
    tmuxSession: "api-1",
    launchCommand: "claude",
    status: "completed",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function bindHome(): void {
  const store = new TaskStore(dataDir);
  try {
    const taskId = store.transaction((tx) => {
      const task = tx.create(
        "api",
        {
          title: "t",
          description: "",
          status: "in_progress",
          priority: "normal",
          source: { kind: "manual" },
          links: [],
          assignedAgent: null,
          dependsOn: [],
          paused: false,
        },
        "2026-01-01T00:00:00.000Z",
      );
      tx.db
        .prepare(
          "INSERT INTO task_bindings (project_id, binding_key, task_id, created_at) VALUES ('api', 'worktree:api-1', ?, ?)",
        )
        .run(task.id, "2026-01-01T00:00:00.000Z");
      return task.id;
    });
    expect(taskId).toBeTruthy();
  } finally {
    store.close();
  }
}

async function runGc(args: string[]): Promise<void> {
  const { createProgram } = await import("../../src/cli.js");
  await createProgram("/tmp/dist/cli.js").parseAsync(["node", "spur", "gc", ...args]);
}

function lastJson(): GcReport {
  const call = writeStdoutMock.mock.calls.at(-1);
  return JSON.parse(String(call?.[0])) as GcReport;
}

describe("spur gc task holds", { timeout: 30_000 }, () => {
  beforeEach(() => {
    vi.resetModules();
    for (const mock of [writeStdoutMock, removeMock]) mock.mockReset();
    removeMock.mockResolvedValue(undefined);
    tempDir = mkdtempSync("/tmp/spur-gc-holds-");
    dataDir = join(tempDir, "data");
    const worktreeDir = join(tempDir, "worktrees");
    checkout = join(worktreeDir, "api", "api-1");
    mkdirSync(checkout, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    writeSession(dataDir, record());
    const config = {
      dataDir,
      worktreeDir,
      tmux: { socketName: "spur-test" },
      projects: { api: { path: join(tempDir, "repo"), symlinks: [] } },
      sessionGc: { olderThanDays: 30, statuses: ["completed", "killed", "stopped"] },
    };
    ensureInstanceConfigMock.mockReturnValue({
      configPath: join(tempDir, "config.yaml"),
      initialized: false,
    });
    loadConfigMock.mockReturnValue(config);
    buildMergedMock.mockReturnValue({ config });
    process.exitCode = undefined;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("keeps the home worktree of a non-final task and reports the task", async () => {
    bindHome();
    await runGc(["--execute", "--json", "--no-sizes"]);
    const group = lastJson().groups[0];
    expect(group?.action).toBe("blocked");
    expect(group?.blockReasons).toEqual(["task_worktree"]);
    expect(group?.heldByTask).toEqual({ project: "api", taskId: "1" });
    expect(removeMock).not.toHaveBeenCalled();
  });

  it("plans without a hold and creates no task store when no task holds exist", async () => {
    await runGc(["--json", "--no-sizes"]);
    const group = lastJson().groups[0];
    // The scratch checkout is not a git repository, so the guard probe blocks the dry run.
    expect(group?.blockReasons).not.toContain("task_worktree");
    expect(group).not.toHaveProperty("heldByTask");
    expect(existsSync(join(dataDir, "tasks.sqlite"))).toBe(false);
  });

  it("fails without removing anything when the task store is unreadable", async () => {
    writeFileSync(join(dataDir, "tasks.sqlite"), "not a database".repeat(400));
    await expect(runGc(["--execute", "--json", "--no-sizes"])).rejects.toThrow();
    expect(removeMock).not.toHaveBeenCalled();
  });
});
