import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as RuntimeTmuxModule from "../../src/runtime-tmux.js";

const postJsonMock = vi.fn();
const getJsonMock = vi.fn();
const listProjectsMock = vi.fn();
const writeStdoutMock = vi.fn();

vi.mock("../../src/client.js", () => ({
  connectProjectConfig: vi.fn(),
  disconnectProjectConfig: vi.fn(),
  getJson: getJsonMock,
  listProjects: listProjectsMock,
  patchJson: vi.fn(),
  postJson: postJsonMock,
  postPreflight: vi.fn(),
  restartDaemonIfRunning: vi.fn(),
  stopDaemonIfRunning: vi.fn(),
}));

vi.mock("../../src/config.js", () => ({
  defaultVoiceModelPath: vi.fn(),
  createProjectConfigScaffold: vi.fn(),
  ensureInstanceConfig: vi.fn(() => ({
    configPath: "/tmp/spur.yaml",
    initialized: false,
  })),
  findProjectConfigPath: vi.fn(),
  loadConfig: vi.fn(() => ({
    tmux: { socketName: "spur-test" },
  })),
  loadProjectConfig: vi.fn(),
  writeProjectConfigScaffold: vi.fn(),
}));

vi.mock("../../src/io.js", () => ({
  writeStderr: vi.fn(),
  writeStdout: writeStdoutMock,
}));

vi.mock("../../src/runtime-tmux.js", async (importOriginal) => ({
  TmuxProbeUnknownError: (await importOriginal<typeof RuntimeTmuxModule>()).TmuxProbeUnknownError,
  setTmuxSocketName: vi.fn(),
  sidecarTmuxSession: vi.fn((id: string, name: string) => `${id}--${name}`),
  withTmuxSocketArgs: vi.fn((args: string[]) => args),
}));

async function parseCli(args: string[]): Promise<void> {
  const { createProgram } = await import("../../src/cli.js");
  await createProgram("/tmp/dist/cli.js").parseAsync(["node", "spur", ...args]);
}

describe("usage limit override CLI", () => {
  beforeEach(() => {
    vi.resetModules();
    postJsonMock.mockReset().mockResolvedValue({ id: "api-1", agent: "claude", status: "running" });
    getJsonMock.mockReset().mockResolvedValue({ accounts: [], pools: {} });
    listProjectsMock.mockReset().mockResolvedValue([{ id: "api" }]);
    writeStdoutMock.mockReset();
  });

  it.each([
    [["spawn", "api", "ship it"], "/sessions"],
    [["send", "api-1", "go"], "/sessions/api-1/send"],
    [["restore", "api-1"], "/sessions/api-1/restore"],
    [["reopen", "api-1"], "/sessions/api-1/reopen"],
    [["respawn", "api-1"], "/sessions/api-1/respawn"],
  ])("%j --force-quota posts forceQuota true to %s", async (args, path) => {
    await parseCli([...args, "--force-quota", "--json"]);
    expect(postJsonMock).toHaveBeenCalledWith(
      "/tmp/dist/cli.js",
      path,
      expect.objectContaining({ forceQuota: true }),
      "/tmp/spur.yaml",
    );
    postJsonMock.mockClear();
    await parseCli([...args, "--json"]);
    expect(postJsonMock.mock.calls[0]?.[2]).not.toHaveProperty("forceQuota");
  });

  it("spawn --force posts the same quota override", async () => {
    await parseCli(["spawn", "api", "ship it", "--force", "--json"]);
    expect(postJsonMock.mock.calls[0]?.[2]).toMatchObject({ forceQuota: true });
  });

  it("keeps respawn --force separate from the quota override", async () => {
    await parseCli(["respawn", "api-1", "--force", "--json"]);
    const payload = postJsonMock.mock.calls[0]?.[2];
    expect(payload).toMatchObject({ forceKillSource: true });
    expect(payload).not.toHaveProperty("forceQuota");
  });

  it("keeps restore --force separate from --force-quota", async () => {
    await parseCli(["restore", "api-1", "--force", "--json"]);
    expect(postJsonMock.mock.calls[0]?.[2]).toEqual({ force: true });
  });

  it("auth clear-limit posts the clear-limit route", async () => {
    postJsonMock.mockResolvedValue({ accountId: "work", cleared: true });
    await parseCli(["auth", "clear-limit", "work"]);
    expect(postJsonMock).toHaveBeenCalledExactlyOnceWith(
      "/tmp/dist/cli.js",
      "/auth-accounts/work/clear-limit",
      {},
      "/tmp/spur.yaml",
    );
    expect(writeStdoutMock).toHaveBeenCalledWith("Cleared usage limit of work");
  });

  it("prints limited HH:MM for a limited account with quota left", async () => {
    const until = new Date(2026, 10, 16, 14, 38).toISOString();
    const base = { provider: "claude", status: "ready", limited: true, cooldownUntil: until };
    const quota = (leftPercent: number) => ({
      leftPercent,
      resetsAt: new Date(2026, 10, 16, 19, 41).toISOString(),
      windows: [],
      fetchedAt: until,
    });
    getJsonMock.mockResolvedValue({
      accounts: [
        { ...base, id: "a", displayName: "a@x.com", quota: quota(100) },
        { ...base, id: "b", displayName: "b@x.com", quota: quota(0) },
      ],
    });
    await parseCli(["auth", "accounts"]);
    expect(writeStdoutMock.mock.calls.map((call) => call[0])).toEqual([
      "a\tclaude\ta@x.com\tready\tlimited 14:38",
      "b\tclaude\tb@x.com\tready\t0% 19:41",
    ]);
  });
});
