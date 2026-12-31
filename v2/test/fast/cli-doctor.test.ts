import { mkdirSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as AgentProcessesModule from "../../src/agent-processes.js";
import type * as ConfigModule from "../../src/config.js";
import type * as MetadataModule from "../../src/metadata.js";
import type * as WorkspaceModule from "../../src/workspace.js";

const {
  loadInstanceConfigReadOnlyMock,
  collectHostInstallChecksMock,
  writeStdoutMock,
  findProjectConfigPathInDirectoryMock,
  loadProjectConfigMock,
  listSessionsMock,
  checkProjectWorkspaceMock,
} = vi.hoisted(() => ({
  loadInstanceConfigReadOnlyMock: vi.fn(),
  collectHostInstallChecksMock: vi.fn(),
  writeStdoutMock: vi.fn(),
  findProjectConfigPathInDirectoryMock: vi.fn<(dir: string) => string | undefined>(),
  loadProjectConfigMock: vi.fn(),
  listSessionsMock: vi.fn(),
  checkProjectWorkspaceMock: vi.fn(),
}));

vi.mock("../../src/config.js", async () => {
  const actual = await vi.importActual<typeof ConfigModule>("../../src/config.js");
  loadProjectConfigMock.mockImplementation(actual.loadProjectConfig);
  return {
    ...actual,
    loadInstanceConfigReadOnly: loadInstanceConfigReadOnlyMock,
    loadProjectConfig: loadProjectConfigMock,
    findProjectConfigPathInDirectory: findProjectConfigPathInDirectoryMock,
    createProjectConfigScaffold: vi.fn(),
    writeProjectConfigScaffold: vi.fn(),
  };
});

vi.mock("../../src/agent-processes.js", async () => {
  const actual = await vi.importActual<typeof AgentProcessesModule>("../../src/agent-processes.js");
  return {
    ...actual,
    checkAgentProcessOwnership: vi.fn(async () => ({
      id: "agent-process-ownership",
      ok: true,
      severity: "warn",
      detail: "mocked",
    })),
  };
});

vi.mock("../../src/host-install.js", () => ({
  checkGitHubPollDisabled: vi.fn(() => ({
    id: "github-poll-disabled",
    ok: true,
    severity: "warn",
    detail: "mocked",
  })),
  collectHostInstallChecks: collectHostInstallChecksMock,
  hasErrorSeverity: vi.fn(() => false),
  renderHostInstallChecks: vi.fn(() => ""),
  runNpmInit: vi.fn(),
}));

vi.mock("../../src/workspace.js", async () => {
  const actual = await vi.importActual<typeof WorkspaceModule>("../../src/workspace.js");
  checkProjectWorkspaceMock.mockImplementation(actual.checkProjectWorkspace);
  return {
    ...actual,
    checkProjectWorkspace: checkProjectWorkspaceMock,
    resolveDoctorRepoRoot: vi.fn(async (cwd: string) => cwd),
  };
});

vi.mock("../../src/metadata.js", async () => {
  const actual = await vi.importActual<typeof MetadataModule>("../../src/metadata.js");
  listSessionsMock.mockImplementation(actual.listSessions);
  return { ...actual, listSessions: listSessionsMock };
});

vi.mock("../../src/io.js", () => ({
  writeStderr: vi.fn(),
  writeStdout: writeStdoutMock,
}));

async function parseDoctor(args: string[], globalArgs: string[] = []): Promise<void> {
  const { createProgram } = await import("../../src/cli.js");
  await createProgram("/tmp/dist/cli.js").parseAsync([
    "node",
    "spur",
    ...globalArgs,
    "doctor",
    ...args,
  ]);
}

describe("spur doctor CLI --config forwarding", () => {
  beforeEach(() => {
    vi.resetModules();
    loadInstanceConfigReadOnlyMock.mockReset();
    collectHostInstallChecksMock.mockReset();
    writeStdoutMock.mockReset();
    findProjectConfigPathInDirectoryMock.mockReset();
    findProjectConfigPathInDirectoryMock.mockReturnValue(undefined);
    collectHostInstallChecksMock.mockResolvedValue([]);
    loadInstanceConfigReadOnlyMock.mockReturnValue({ status: "absent" });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("forwards --config path to loadInstanceConfigReadOnly", async () => {
    const selectedPath = "/nonexistent/custom-spur.yaml";
    let capturedInput: string | undefined;
    loadInstanceConfigReadOnlyMock.mockImplementation((input?: string) => {
      capturedInput = input;
      return { status: "absent" };
    });
    await parseDoctor([], ["--config", selectedPath]);
    expect(capturedInput).toBe(selectedPath);
  }, 15_000);

  it("uses absent selected config without falling back to default", async () => {
    const selectedPath = "/nonexistent/custom-spur.yaml";
    loadInstanceConfigReadOnlyMock.mockImplementation((input?: string) => {
      if (input === selectedPath) return { status: "absent" };
      return {
        status: "ok",
        config: {
          dataDir: "/should-not-be-used/.spur",
          worktreeDir: "/should-not-be-used/.spur/worktrees",
          tmux: { socketName: "spur-test" },
          projects: {},
        },
      };
    });
    await parseDoctor([], ["--config", selectedPath]);
    expect(loadInstanceConfigReadOnlyMock).toHaveBeenCalledWith(selectedPath);
    expect(loadInstanceConfigReadOnlyMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    [path.join(process.cwd(), "spur.yml"), "`spur connect ./spur.yml`"],
    [path.join(process.cwd(), "sub", "spur.yaml"), "`spur connect ./sub/spur.yaml`"],
    [path.resolve(process.cwd(), "..", "other", "spur.yaml"), "`spur connect ../other/spur.yaml`"],
  ])("prints positional connect hint naming the found path %s", async (found, hint) => {
    findProjectConfigPathInDirectoryMock.mockReturnValue(found);
    await parseDoctor([]);
    const output = writeStdoutMock.mock.calls.map((call) => String(call[0])).join("");
    expect(output).toContain(hint);
    expect(output).not.toContain("connect --config");
  });
});

describe("spur doctor project checkout input", () => {
  const projectConfigPath = path.join(process.cwd(), "spur.yaml");
  const projectPath = path.join(tmpdir(), `spur-doctor-checkout-${process.pid}`, "api");

  beforeEach(() => {
    vi.resetModules();
    loadInstanceConfigReadOnlyMock.mockReset();
    collectHostInstallChecksMock.mockReset();
    writeStdoutMock.mockReset();
    checkProjectWorkspaceMock.mockClear();
    listSessionsMock.mockClear();
    findProjectConfigPathInDirectoryMock.mockReset();
    findProjectConfigPathInDirectoryMock.mockReturnValue(projectConfigPath);
    collectHostInstallChecksMock.mockResolvedValue([]);
    checkProjectWorkspaceMock.mockResolvedValue([]);
    loadProjectConfigMock.mockReturnValueOnce({
      projects: { api: { path: projectPath, defaultBranch: "main", worktree: true } },
    });
  });

  it("forwards the shared session ids found under the selected instance dataDir", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "spur-doctor-"));
    const configPath = path.join(dir, "spur.yaml");
    await writeFile(configPath, `dataDir: ${dir}/data\nworktreeDir: ${dir}/wt\n`);
    loadInstanceConfigReadOnlyMock.mockReturnValue({
      status: "ok",
      config: { dataDir: `${dir}/data`, configPath },
    });
    mkdirSync(projectPath, { recursive: true });
    listSessionsMock.mockReturnValue([
      {
        id: "api-1",
        project: "api",
        status: "working",
        worktree: false,
        worktreePath: projectPath,
      },
      {
        id: "api-2",
        project: "api",
        status: "working",
        worktree: true,
        worktreePath: `${dir}/wt/api/api-2`,
      },
    ]);
    await parseDoctor([]);
    expect(listSessionsMock).toHaveBeenCalledWith(`${dir}/data`);
    expect(checkProjectWorkspaceMock).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: "api", sharedSessionIds: ["api-1"] }),
    );
  }, 15_000);

  it("forwards an empty list without reading sessions when the instance config is absent", async () => {
    loadInstanceConfigReadOnlyMock.mockReturnValue({ status: "absent" });
    await parseDoctor([]);
    expect(listSessionsMock).not.toHaveBeenCalled();
    expect(checkProjectWorkspaceMock).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: "api", sharedSessionIds: [] }),
    );
  }, 15_000);
});
