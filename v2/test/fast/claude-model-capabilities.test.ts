import { EventEmitter } from "node:events";
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import type * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));
vi.mock(import("node:child_process"), async (importOriginal) => ({
  ...(await importOriginal()),
  spawn: spawnMock,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof fsPromises>();
  return { ...actual, readFile: vi.fn(actual.readFile), realpath: vi.fn(actual.realpath) };
});
import {
  discoverClaudeModelCapabilities,
  parseClaudeModelCapabilities,
} from "../../src/agents/claude.js";

function nativeChild() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(() => {
      queueMicrotask(() => child.emit("close", null, "SIGKILL"));
      return true;
    }),
  });
  return child;
}

const supportedModel = {
  value: "sonnet",
  resolvedModel: "resolved-sonnet",
  displayName: "Sonnet",
  supportsEffort: true,
  supportedEffortLevels: ["high", "max"],
};
const rows = [supportedModel, { value: "haiku", displayName: "Haiku" }];

function sendCapabilities(child: ReturnType<typeof nativeChild>, models: typeof rows = rows) {
  child.stdout.write(
    JSON.stringify({
      type: "control_response",
      response: { subtype: "success", request_id: "spur-model-caps", response: { models } },
    }) + "\n",
  );
}

let fixtureDir: string;
let executable: string;

beforeEach(async () => {
  spawnMock.mockReset();
  fixtureDir = await mkdtemp(join(tmpdir(), "spur-claude-binary-test-"));
  executable = join(fixtureDir, "claude");
  await writeFile(executable, "#!/bin/sh\n", { mode: 0o700 });
  vi.stubEnv("SPUR_CLAUDE_BIN", executable);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
  await rm(fixtureDir, { recursive: true, force: true });
});

describe("Claude initialize model capabilities", () => {
  it("accepts native unsupported rows without optional effort metadata", () => {
    expect(parseClaudeModelCapabilities(rows)).toEqual([
      rows[0],
      { value: "haiku", displayName: "Haiku", supportsEffort: false, supportedEffortLevels: [] },
    ]);
  });
  it("treats an older catalog without any effort metadata as unavailable", () => {
    expect(() =>
      parseClaudeModelCapabilities([{ value: "sonnet", displayName: "Sonnet" }]),
    ).toThrow("capabilities unavailable");
  });
  it("rejects a present malformed effort flag", () => {
    expect(() =>
      parseClaudeModelCapabilities([
        ...rows,
        { value: "custom", displayName: "Custom", supportsEffort: "false" },
      ]),
    ).toThrow("Malformed");
  });
  it("discovers without a user turn, deduplicates and cleans its child/cwd before resolving", async () => {
    const child = nativeChild();
    let input = "";
    child.stdin.on("data", (chunk: Buffer) => {
      input += chunk.toString();
    });
    spawnMock.mockReturnValue(child);
    const first = discoverClaudeModelCapabilities();
    const second = discoverClaudeModelCapabilities();
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
    const [, args, options] = spawnMock.mock.calls[0] as [
      string,
      string[],
      { cwd: string; env: Record<string, string> },
    ];
    expect(args).toEqual([
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--no-session-persistence",
      "--setting-sources",
      "",
      "--settings",
      '{"disableAllHooks":true}',
      "--strict-mcp-config",
      "--mcp-config",
      '{"mcpServers":{}}',
      "--tools",
      "",
    ]);
    expect(options.env["DISABLE_AUTO_UPDATE"]).toBe("1");
    expect(JSON.parse(input)).toEqual({
      type: "control_request",
      request_id: "spur-model-caps",
      request: { subtype: "initialize", hooks: {} },
    });
    child.stdout.write(
      JSON.stringify({
        type: "control_response",
        response: { subtype: "success", request_id: "other", response: {} },
      }) + "\n",
    );
    const response =
      JSON.stringify({
        type: "control_response",
        response: { subtype: "success", request_id: "spur-model-caps", response: { models: rows } },
      }) + "\n";
    child.stdout.write(response.slice(0, 17));
    child.stdout.write(response.slice(17));
    const [models, concurrent] = await Promise.all([first, second]);
    expect(models).toMatchObject({
      fresh: true,
      models: [rows[0], { ...rows[1], supportsEffort: false, supportedEffortLevels: [] }],
    });
    expect(concurrent).toEqual(models);
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
    await expect(access(options.cwd)).rejects.toThrow();
    expect(await discoverClaudeModelCapabilities()).toEqual(models);
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it("does not poison future discovery after malformed data", async () => {
    const child = nativeChild();
    spawnMock.mockReturnValue(child);
    const request = discoverClaudeModelCapabilities();
    const rejection = expect(request).rejects.toThrow("Malformed");
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
    child.stdout.write("{broken}\n");
    await rejection;
    const retryChild = nativeChild();
    spawnMock.mockReturnValue(retryChild);
    const retry = discoverClaudeModelCapabilities();
    const retryRejection = expect(retry).rejects.toThrow("unavailable");
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2));
    retryChild.emit("close", 1);
    await retryRejection;
  });

  it("bounds hung initialization and removes its temporary cwd", async () => {
    vi.useFakeTimers();
    const child = nativeChild();
    spawnMock.mockReturnValue(child);
    await expect(discoverClaudeModelCapabilities({ waitForProbe: false })).resolves.toBeUndefined();
    const request = discoverClaudeModelCapabilities();
    const rejection = expect(request).rejects.toThrow("timed out");
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(child.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(15_000);
    await rejection;
    const [, , options] = spawnMock.mock.calls[0] as [string, string[], { cwd: string }];
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
    await expect(access(options.cwd)).rejects.toThrow();
  }, 8_000);

  it("enforces the persisted catalog on the first effort resolution after restart", async () => {
    const dataDir = join(fixtureDir, "data");
    const child = nativeChild();
    spawnMock.mockReturnValueOnce(child);
    const initial = discoverClaudeModelCapabilities({ dataDir });
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
    sendCapabilities(child);
    await initial;

    vi.resetModules();
    const { resolveAgentReasoningEffort } = await import("../../src/agents/models.js");
    await expect(
      resolveAgentReasoningEffort("claude", "sonnet", "ultra", { dataDir }),
    ).rejects.toThrow('claude reasoningEffort "ultra" is not available for model "sonnet"');
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it("bounds identity and disk hydration together without waiting for the child", async () => {
    const dataDir = join(fixtureDir, "data");
    const target = await realpath(executable);
    const child = nativeChild();
    spawnMock.mockReturnValueOnce(child);
    let notifyRead: (() => void) | undefined;
    const diskReadStarted = new Promise<void>((resolve) => {
      notifyRead = resolve;
    });
    vi.useFakeTimers();
    vi.mocked(realpath).mockImplementationOnce(
      () => new Promise((resolve) => setTimeout(() => resolve(target), 60)),
    );
    vi.mocked(readFile).mockImplementationOnce(() => {
      notifyRead?.();
      return new Promise((_, reject) => {
        setTimeout(() => reject(new Error("cache unavailable")), 50);
      });
    });

    const launch = discoverClaudeModelCapabilities({ dataDir, waitForProbe: false });
    const settled = vi.fn();
    void launch.then(settled);
    await vi.advanceTimersByTimeAsync(60);
    await diskReadStarted;
    await vi.advanceTimersByTimeAsync(39);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(launch).resolves.toBeUndefined();
    expect(spawnMock).not.toHaveBeenCalled();

    const catalog = discoverClaudeModelCapabilities({ dataDir });
    const rejected = expect(catalog).rejects.toThrow("capabilities unavailable");
    await vi.advanceTimersByTimeAsync(10);
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
    await expect(
      discoverClaudeModelCapabilities({ dataDir, waitForProbe: false }),
    ).resolves.toBeUndefined();
    child.emit("close", 1);
    await rejected;
  });

  it("serves persisted stale capabilities during and after a failed refresh", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "spur-claude-cache-test-"));
    try {
      const firstChild = nativeChild();
      spawnMock.mockReturnValue(firstChild);
      const initial = discoverClaudeModelCapabilities({ dataDir });
      await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
      sendCapabilities(firstChild);
      const lastGood = await initial;
      expect(lastGood).toMatchObject({ fresh: true, models: [rows[0], expect.anything()] });

      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6 * 60_000);
      vi.resetModules();
      const { discoverClaudeModelCapabilities: discoverAfterRestart } =
        await import("../../src/agents/claude.js");
      const refresh = nativeChild();
      spawnMock.mockReturnValueOnce(refresh);
      const stale = { ...lastGood, fresh: false };
      await expect(discoverAfterRestart({ dataDir, waitForProbe: false })).resolves.toEqual(stale);
      await expect(discoverAfterRestart({ dataDir })).resolves.toEqual(stale);
      await expect(discoverAfterRestart({ dataDir, waitForProbe: false })).resolves.toEqual(stale);
      await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2));
      const [, , options] = spawnMock.mock.calls[1] as [string, string[], { cwd: string }];
      refresh.stdout.write("{broken}\n");
      await vi.waitFor(async () => {
        await expect(access(options.cwd)).rejects.toThrow();
      });
      vi.resetModules();
      const { discoverClaudeModelCapabilities: discoverAfterFailure } =
        await import("../../src/agents/claude.js");
      const retry = nativeChild();
      spawnMock.mockReturnValueOnce(retry);
      await expect(discoverAfterFailure({ dataDir })).resolves.toEqual(stale);
      await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(3));
      retry.emit("close", 1);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it.each(["warm", "restart"])(
    "rejects old capabilities after same-path %s replacement",
    async (mode) => {
      const dataDir = join(fixtureDir, "data");
      const firstChild = nativeChild();
      spawnMock.mockReturnValueOnce(firstChild);
      const initial = discoverClaudeModelCapabilities({ dataDir });
      await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
      sendCapabilities(firstChild);
      await expect(initial).resolves.toMatchObject({
        fresh: true,
        models: [rows[0], expect.anything()],
      });

      const replacement = join(fixtureDir, "replacement");
      await writeFile(replacement, "#!/bin/sh\n", { mode: 0o700 });
      await rename(replacement, executable);
      let discover = discoverClaudeModelCapabilities;
      if (mode === "restart") {
        vi.resetModules();
        ({ discoverClaudeModelCapabilities: discover } =
          await import("../../src/agents/claude.js"));
      }
      const secondChild = nativeChild();
      spawnMock.mockReturnValueOnce(secondChild);
      await expect(discover({ dataDir, waitForProbe: false })).resolves.toBeUndefined();
      const newCatalog = discover({ dataDir });
      await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2));
      expect(spawnMock.mock.calls[1]?.[0]).toBe(executable);
      const replacementModel = { ...supportedModel, supportedEffortLevels: ["low"] };
      sendCapabilities(secondChild, [replacementModel]);
      await expect(newCatalog).resolves.toMatchObject({ fresh: true, models: [replacementModel] });
    },
  );

  it("bounds warm identity lookup without awaiting a probe", async () => {
    const child = nativeChild();
    spawnMock.mockReturnValueOnce(child);
    const initial = discoverClaudeModelCapabilities();
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
    sendCapabilities(child);
    const lastGood = await initial;
    const target = await realpath(executable);

    vi.useFakeTimers();
    vi.mocked(realpath).mockImplementationOnce(
      () => new Promise((resolve) => setTimeout(() => resolve(target), 101)),
    );
    const launch = discoverClaudeModelCapabilities({ waitForProbe: false });
    await vi.advanceTimersByTimeAsync(100);
    await expect(launch).resolves.toBeUndefined();
    expect(spawnMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(discoverClaudeModelCapabilities()).resolves.toEqual(lastGood);
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it("invalidates an in-flight result when a higher priority executable appears", async () => {
    const dataDir = join(fixtureDir, "data");
    const firstPriority = join(fixtureDir, "first");
    await mkdir(firstPriority);
    vi.stubEnv("SPUR_CLAUDE_BIN", "claude");
    vi.stubEnv("PATH", [firstPriority, fixtureDir].join(delimiter));
    const child = nativeChild();
    spawnMock.mockReturnValueOnce(child);
    const initial = discoverClaudeModelCapabilities({ dataDir });
    const rejection = expect(initial).rejects.toThrow("executable changed");
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
    expect(spawnMock.mock.calls[0]?.[0]).toBe(executable);
    const preferred = join(firstPriority, "claude");
    await writeFile(preferred, "#!/bin/sh\n", { mode: 0o700 });
    sendCapabilities(child);
    await rejection;

    const preferredChild = nativeChild();
    spawnMock.mockReturnValueOnce(preferredChild);
    const newCatalog = discoverClaudeModelCapabilities({ dataDir });
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2));
    expect(spawnMock.mock.calls[1]?.[0]).toBe(preferred);
    sendCapabilities(preferredChild);
    await expect(newCatalog).resolves.toMatchObject({ fresh: true });
  });

  it.each(["", "."])(
    "searches a clean probe cwd for PATH entry %j and verifies the launch workspace",
    async (first) => {
      vi.stubEnv("SPUR_CLAUDE_BIN", "claude");
      vi.stubEnv("PATH", [first, fixtureDir].join(delimiter));
      vi.mocked(realpath).mockClear();
      const workspacePath = join(fixtureDir, "workspace");
      await mkdir(workspacePath);

      const child = nativeChild();
      spawnMock.mockReturnValueOnce(child);
      const discovery = discoverClaudeModelCapabilities();
      await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
      const [command, , { cwd }] = spawnMock.mock.calls[0] as [string, string[], { cwd: string }];
      const relativeCandidate = first === "." ? `${cwd}/./claude` : `${cwd}/claude`;
      expect(realpath).toHaveBeenCalledWith(relativeCandidate);
      expect(command).toBe(executable);
      sendCapabilities(child);
      const catalog = await discovery;
      expect(catalog).toMatchObject({ fresh: true, models: [supportedModel, expect.anything()] });
      expect(
        vi.mocked(realpath).mock.calls.filter(([path]) => path === relativeCandidate),
      ).toHaveLength(2);
      await expect(access(cwd)).rejects.toThrow();

      await expect(
        discoverClaudeModelCapabilities({ waitForProbe: false }),
      ).resolves.toBeUndefined();
      const launchOptions = { waitForProbe: false, workspacePath };
      const workspaceClaude = join(workspacePath, "claude");
      await writeFile(workspaceClaude, "#!/bin/sh\n", { mode: 0o600 });
      await expect(discoverClaudeModelCapabilities(launchOptions)).resolves.toEqual(catalog);
      await chmod(workspaceClaude, 0o700);
      await expect(discoverClaudeModelCapabilities(launchOptions)).resolves.toBeUndefined();
      expect(spawnMock).toHaveBeenCalledTimes(1);
    },
  );

  it("stops before spawning when a relative PATH entry escapes to an executable", async () => {
    const installed = join(fixtureDir, "installed");
    await mkdir(installed);
    await writeFile(join(installed, "claude"), "#!/bin/sh\n", { mode: 0o700 });
    vi.stubEnv("TMPDIR", fixtureDir);
    vi.stubEnv("SPUR_CLAUDE_BIN", "claude");
    vi.stubEnv("PATH", ["..", installed].join(delimiter));
    vi.mocked(realpath).mockClear();

    await expect(discoverClaudeModelCapabilities()).rejects.toThrow("executable unavailable");
    expect(vi.mocked(realpath).mock.calls[0]?.[0]).toMatch(
      /\/spur-claude-models-[^/]+\/\.\.\/claude$/,
    );
    expect(spawnMock).not.toHaveBeenCalled();
    expect((await readdir(fixtureDir)).sort()).toEqual(["claude", "installed"]);
  });

  it("rechecks relative shadowing in the original probe cwd before publishing", async () => {
    vi.stubEnv("SPUR_CLAUDE_BIN", "claude");
    vi.stubEnv("PATH", [".", fixtureDir].join(delimiter));
    const child = nativeChild();
    spawnMock.mockReturnValueOnce(child);
    const discovery = discoverClaudeModelCapabilities();
    const rejection = expect(discovery).rejects.toThrow("executable changed");
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
    const [, , { cwd }] = spawnMock.mock.calls[0] as [string, string[], { cwd: string }];
    await writeFile(join(cwd, "claude"), "#!/bin/sh\n", { mode: 0o700 });
    sendCapabilities(child);
    await rejection;
    await expect(access(cwd)).rejects.toThrow();
  });

  it("declines a later PATH candidate when an earlier lookup has an I/O failure", async () => {
    const firstPriority = join(fixtureDir, "first");
    vi.stubEnv("SPUR_CLAUDE_BIN", "claude");
    vi.stubEnv("PATH", [firstPriority, fixtureDir].join(delimiter));
    vi.mocked(realpath).mockRejectedValueOnce(
      Object.assign(new Error("I/O error"), { code: "EIO" }),
    );
    await expect(discoverClaudeModelCapabilities()).rejects.toThrow("executable unavailable");
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("preserves filesystem traversal for a PATH directory containing a symlink", async () => {
    const actual = join(fixtureDir, "actual");
    const subdirectory = join(actual, "subdirectory");
    await mkdir(subdirectory, { recursive: true });
    await writeFile(join(actual, "claude"), "#!/bin/sh\n", { mode: 0o700 });
    const link = join(fixtureDir, "link");
    await symlink(subdirectory, link);
    vi.stubEnv("SPUR_CLAUDE_BIN", "claude");
    vi.stubEnv("PATH", `${link}/..`);

    const child = nativeChild();
    spawnMock.mockReturnValueOnce(child);
    const discovery = discoverClaudeModelCapabilities();
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
    expect(spawnMock.mock.calls[0]?.[0]).toBe(`${link}/../claude`);
    sendCapabilities(child);
    await expect(discovery).resolves.toMatchObject({ fresh: true });
  });

  it.each([
    null,
    {},
    [{ value: "bad", displayName: "Bad", supportsEffort: true }],
    [{ value: "bad", displayName: "Bad", supportsEffort: true, supportedEffortLevels: [null] }],
  ])("rejects malformed capability payload %j", (value) => {
    expect(() => parseClaudeModelCapabilities(value)).toThrow();
  });
});
