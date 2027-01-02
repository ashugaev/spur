import type * as childProcessModule from "node:child_process";
import type * as fsModule from "node:fs";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NPM_PIN_SANITIZE_ENV_KEYS } from "../../src/npm-prefix.js";
import { CURSOR_RESUME_READY_MARKER } from "../../src/agents/cursor.js";
import { createTempDir } from "../helpers/common.js";
import { createRestoreOperation } from "../../src/session-lifecycle.js";

type ExecFileAsync = (
  file: string,
  args: string[],
  options?: { timeout?: number; maxBuffer?: number; signal?: AbortSignal },
) => Promise<{ stdout: string; stderr: string }>;

const execFileAsyncMock = vi.fn<ExecFileAsync>();
// createTmuxSession writes its launch script for real; keep it out of any
// session dir.
const LAUNCH_SCRIPT_DIR = mkdtempSync(join(tmpdir(), "spur-launch-script-test-"));
// The mocked tmux never runs the pane, so the launcher's env file (a copy of
// the runner's process.env, ambient tokens included) is never consumed. Point
// TMPDIR at a per-file dir so those files can be swept and removed.
const TEST_TMP_DIR = mkdtempSync(join(tmpdir(), "spur-runtime-tmux-test-"));
const PANE_ENV_FILE = /^\.spur-pane-env\.[0-9a-f-]{36}$/;

function paneEnvFiles(dir: string): string[] {
  return readdirSync(dir).filter((name) => PANE_ENV_FILE.test(name));
}

// Per-test launch dirs are mkdtemp'd under TEST_TMP_DIR, so sweep one level
// of subdirs as well.
function removePaneEnvFiles(): void {
  const dirs = [LAUNCH_SCRIPT_DIR, TEST_TMP_DIR];
  for (const entry of readdirSync(TEST_TMP_DIR, { withFileTypes: true })) {
    if (entry.isDirectory()) dirs.push(join(TEST_TMP_DIR, entry.name));
  }
  for (const dir of dirs) {
    for (const name of paneEnvFiles(dir)) rmSync(join(dir, name), { force: true });
  }
}
const execFileMock: ((...args: unknown[]) => void) & {
  [promisify.custom]: typeof execFileAsyncMock;
} = Object.assign(vi.fn(), {
  [promisify.custom]: execFileAsyncMock,
});
class FakeSpawnChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdinChunks: string[] = [];
  readonly killedSignals: string[] = [];
  pid: number | undefined = 1234;
  private didClose = false;

  constructor(
    private readonly options: {
      autoClose?: boolean;
      code?: number | null;
      signal?: NodeJS.Signals | null;
      beforeClose?: () => void;
      closeOnKill?: boolean;
      ignoreTerm?: boolean;
    } = {},
  ) {
    super();
    this.stdin.on("data", (chunk: Buffer) => {
      this.stdinChunks.push(chunk.toString("utf8"));
    });
    this.stdin.on("finish", () => {
      if (this.options.autoClose !== false) {
        queueMicrotask(() => this.close());
      }
    });
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killedSignals.push(String(signal));
    if (this.options.closeOnKill && !(this.options.ignoreTerm && signal === "SIGTERM")) {
      queueMicrotask(() => this.close());
    }
    return true;
  }

  close(): void {
    if (this.didClose) {
      this.emit("close", this.options.code ?? 0, this.options.signal ?? null);
      return;
    }
    this.didClose = true;
    this.options.beforeClose?.();
    this.emit("close", this.options.code ?? 0, this.options.signal ?? null);
  }
}

const spawnCalls: Array<{
  file: string;
  args: string[];
  options: unknown;
  child: FakeSpawnChild;
}> = [];
const spawnQueue: FakeSpawnChild[] = [];
const spawnMock = vi.fn((file: string, args: string[], options: unknown) => {
  const child = spawnQueue.shift() ?? new FakeSpawnChild();
  spawnCalls.push({ file, args, options, child });
  return child;
});
const sleepMock = vi.fn().mockResolvedValue(undefined);

vi.doMock("node:child_process", () => ({
  execFile: execFileMock,
  spawn: spawnMock,
}));

vi.doMock("node:timers/promises", () => ({
  setTimeout: sleepMock,
}));

const expectedConfigPath = fileURLToPath(new URL("../../tmux.conf", import.meta.url));

describe("runtime-tmux", () => {
  it("does not submit restore input after cancellation during its settle delay", async () => {
    const { sendMessageToTmux } = await import("../../src/runtime-tmux.js");
    const controller = new AbortController();
    const operation = createRestoreOperation(controller.signal);
    const children = Array.from({ length: 3 }, () => new FakeSpawnChild({ autoClose: false }));
    spawnQueue.push(...children);
    let settle!: () => void;
    sleepMock.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          settle = resolve;
        }),
    );
    try {
      const send = sendMessageToTmux("restore-test", "context", { agent: "claude", operation });
      for (const [index, child] of children.entries()) {
        await vi.waitFor(() => expect(spawnCalls).toHaveLength(index + 1));
        child.close();
      }
      await vi.waitFor(() => expect(settle).toBeTypeOf("function"));
      controller.abort();
      await expect(send).rejects.toThrow("cancelled");
      settle();
      await Promise.resolve();
      expect(spawnCalls).toHaveLength(3);
      expect(spawnCalls.some(({ args }) => args.includes("Enter"))).toBe(false);
    } finally {
      operation.dispose();
    }
  });

  it("does not fall back from systemd after a restore is cancelled", async () => {
    process.env["SPUR_TMUX_SYSTEMD_SCOPE"] = "auto";
    const { createTmuxCommandSession } = await import("../../src/runtime-tmux.js");
    const controller = new AbortController();
    const operation = createRestoreOperation(controller.signal);
    const child = new FakeSpawnChild({
      autoClose: false,
      code: 1,
      beforeClose: () => controller.abort(),
    });
    spawnQueue.push(child);
    const kill = vi.spyOn(process, "kill").mockImplementation(() => {
      throw new Error("mock group");
    });
    try {
      const launch = createTmuxCommandSession({
        sessionName: "restore-test",
        cwd: TEST_TMP_DIR,
        launchCommand: "sleep 60",
        operation,
      });
      child.stderr.write("Failed to connect to bus");
      child.close();
      await expect(launch).rejects.toThrow("cancelled");
      expect(spawnCalls).toHaveLength(1);
      expect(execFileAsyncMock).not.toHaveBeenCalled();
    } finally {
      operation.dispose();
      kill.mockRestore();
    }
  });

  it("abandons restore readiness without sending late trust input", async () => {
    const { waitForTmuxReady } = await import("../../src/runtime-tmux.js");
    const controller = new AbortController();
    const operation = createRestoreOperation(controller.signal);
    let finish!: (value: { stdout: string; stderr: string }) => void;
    execFileAsyncMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    try {
      const ready = waitForTmuxReady("restore-test", ["not-yet-ready"], 120_000, {
        agent: "cursor",
        operation,
      });
      controller.abort();
      await expect(ready).rejects.toThrow("cancelled");
      finish({ stdout: "Do you trust the authors of the files in this folder?", stderr: "" });
      await Promise.resolve();
      expect(execFileAsyncMock.mock.calls.some(([, args]) => args.includes("send-keys"))).toBe(
        false,
      );
    } finally {
      operation.dispose();
    }
  });

  it("kills and observes a restore launch that ignores TERM at its deadline", async () => {
    process.env["SPUR_TMUX_SYSTEMD_SCOPE"] = "direct";
    const { createTmuxCommandSession } = await import("../../src/runtime-tmux.js");
    vi.useFakeTimers();
    const operation = createRestoreOperation();
    const child = new FakeSpawnChild({ autoClose: false, closeOnKill: true, ignoreTerm: true });
    spawnQueue.push(child);
    const kill = vi.spyOn(process, "kill").mockImplementation(() => {
      throw new Error("no process group in mock");
    });
    try {
      const launch = createTmuxCommandSession({
        sessionName: "restore-test",
        cwd: TEST_TMP_DIR,
        launchCommand: "sleep 60",
        operation,
      });
      const rejected = expect(launch).rejects.toMatchObject({ statusCode: 504 });
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      expect(child.killedSignals).toEqual(["SIGTERM"]);
      await vi.advanceTimersByTimeAsync(1_000);
      await rejected;
      expect(child.killedSignals).toEqual(["SIGTERM", "SIGKILL"]);
      expect(spawnCalls).toHaveLength(1);
    } finally {
      operation.dispose();
      kill.mockRestore();
      vi.useRealTimers();
    }
  });
  it.each(["direct", "required"])(
    "cancels and reaps a never-completing restore launch in %s scope",
    async (scope) => {
      process.env["SPUR_TMUX_SYSTEMD_SCOPE"] = scope === "required" ? "1" : scope;
      const { createTmuxSidecarSession } = await import("../../src/runtime-tmux.js");
      const controller = new AbortController();
      const operation = createRestoreOperation(controller.signal);
      const child = new FakeSpawnChild({ autoClose: false, closeOnKill: true });
      spawnQueue.push(child);
      const kill = vi.spyOn(process, "kill").mockImplementation(() => {
        throw new Error("no process group in mock");
      });
      const created = vi.fn();
      try {
        const launch = createTmuxSidecarSession({
          sessionId: "restore-test",
          sidecarName: "mcp",
          cwd: TEST_TMP_DIR,
          command: "sleep 60",
          operation,
          onCreated: created,
        });
        expect(spawnCalls.at(-1)?.file).toBe(scope === "direct" ? "tmux" : "systemd-run");
        controller.abort();
        await expect(launch).rejects.toThrow("cancelled");
        expect(child.killedSignals).toEqual(["SIGTERM"]);
        expect(created).not.toHaveBeenCalled();
        expect(spawnCalls).toHaveLength(1);
        expect(execFileAsyncMock).not.toHaveBeenCalled();
      } finally {
        operation.dispose();
        kill.mockRestore();
      }
    },
  );

  it("prevents restore set-option and respawn after cancellation in onCreated", async () => {
    process.env["SPUR_TMUX_SYSTEMD_SCOPE"] = "direct";
    const { createTmuxCommandSession } = await import("../../src/runtime-tmux.js");
    const controller = new AbortController();
    const operation = createRestoreOperation(controller.signal);
    const child = new FakeSpawnChild({ autoClose: false });
    spawnQueue.push(child);
    try {
      const launch = createTmuxCommandSession({
        sessionName: "restore-test",
        cwd: TEST_TMP_DIR,
        launchCommand: "sleep 60",
        operation,
        onCreated: () => controller.abort(),
      });
      child.close();
      await expect(launch).rejects.toThrow("cancelled");
      expect(spawnCalls).toHaveLength(1);
      expect(execFileAsyncMock).not.toHaveBeenCalled();
    } finally {
      operation.dispose();
    }
  });
  const originalSkipCodexSubmitAck = process.env["SPUR_SKIP_CODEX_SUBMIT_ACK"];
  const originalSystemdScope = process.env["SPUR_TMUX_SYSTEMD_SCOPE"];

  const originalTmpdir = process.env["TMPDIR"];

  beforeAll(() => {
    process.env["TMPDIR"] = TEST_TMP_DIR;
  });

  afterAll(() => {
    if (originalTmpdir === undefined) delete process.env["TMPDIR"];
    else process.env["TMPDIR"] = originalTmpdir;
    rmSync(TEST_TMP_DIR, { recursive: true, force: true });
    rmSync(LAUNCH_SCRIPT_DIR, { recursive: true, force: true });
  });

  beforeEach(() => {
    delete process.env["SPUR_SKIP_CODEX_SUBMIT_ACK"];
  });

  afterEach(() => {
    removePaneEnvFiles();
    execFileAsyncMock.mockReset();
    spawnMock.mockClear();
    spawnCalls.length = 0;
    spawnQueue.length = 0;
    sleepMock.mockReset().mockResolvedValue(undefined);
    if (originalSkipCodexSubmitAck === undefined) {
      delete process.env["SPUR_SKIP_CODEX_SUBMIT_ACK"];
    } else {
      process.env["SPUR_SKIP_CODEX_SUBMIT_ACK"] = originalSkipCodexSubmitAck;
    }
    if (originalSystemdScope === undefined) {
      delete process.env["SPUR_TMUX_SYSTEMD_SCOPE"];
    } else {
      process.env["SPUR_TMUX_SYSTEMD_SCOPE"] = originalSystemdScope;
    }
    vi.resetModules();
  });

  it("does not confirm tree shutdown when the fresh fleet probe fails", async () => {
    execFileAsyncMock.mockImplementation(async (file, args) => {
      if (file === "tmux" && args.includes("list-panes")) {
        return { stdout: "", stderr: "" };
      }
      if (file === "tmux" && args.includes("kill-session")) {
        return { stdout: "", stderr: "" };
      }
      if (file === "tmux" && args.includes("list-windows")) {
        throw new Error("fleet probe failed");
      }
      throw new Error(`unexpected exec: ${file} ${args.join(" ")}`);
    });

    const { killTmuxSessionTree } = await import("../../src/runtime-tmux.js");

    await expect(killTmuxSessionTree("api-1--dev")).resolves.toBe(false);
  });

  // AC1: read probes (capture-pane) carry a deadline signal, writes
  // (send-keys) keep the execFile timeout — capture-pane and send-keys cover
  // the swallowed-error path and the propagating path respectively.
  it("AC1: forks capture-pane with a deadline signal, not a timeout", async () => {
    execFileAsyncMock.mockResolvedValue({ stdout: "pane text", stderr: "" });

    const { captureTmuxPane } = await import("../../src/runtime-tmux.js");

    await captureTmuxPane("api-1");

    const call = execFileAsyncMock.mock.calls.find(
      ([file, args]) => file === "tmux" && args[0] === "capture-pane",
    );
    expect(call?.[2]?.signal).toBeInstanceOf(AbortSignal);
    expect(call?.[2]).not.toHaveProperty("timeout");
  });

  it("AC1: forks send-keys with a 5s timeout", async () => {
    execFileAsyncMock.mockResolvedValue({ stdout: "", stderr: "" });

    const { sendMessageToTmux } = await import("../../src/runtime-tmux.js");

    await sendMessageToTmux("api-1", "follow up");

    for (const [file, args, options] of execFileAsyncMock.mock.calls) {
      if (file === "tmux" && args[0] === "send-keys") {
        expect(options).toEqual({ timeout: 5_000 });
      }
    }
  });

  it("preserves prompt styling in the same capture as the visible cursor", async () => {
    const line = "› \u001b[2mAsk Codex to do anything\u001b[0m";
    execFileAsyncMock.mockResolvedValue({ stdout: `2 0 1 0\n${line}\n`, stderr: "" });
    const { captureTmuxPaneWithCursor } = await import("../../src/runtime-tmux.js");
    await expect(captureTmuxPaneWithCursor("api-1", { styled: true })).resolves.toEqual({
      x: 2,
      y: 0,
      lines: [line],
    });
    expect(execFileAsyncMock.mock.calls[0]?.[1]).toContain("-e");
  });

  it.each(["5 1 1 0", "5 1 0 0", "5 1 1 1", "unreadable"])(
    "captures only a visible ordinary pane cursor (%s)",
    async (position) => {
      execFileAsyncMock.mockResolvedValue({ stdout: `${position}\n\n  ┃\n`, stderr: "" });
      const { captureTmuxPaneWithCursor } = await import("../../src/runtime-tmux.js");
      await expect(captureTmuxPaneWithCursor("api-1")).resolves.toEqual(
        position === "5 1 1 0" ? { x: 5, y: 1, lines: ["", "  ┃"] } : null,
      );
      expect(execFileAsyncMock).toHaveBeenCalledExactlyOnceWith(
        "tmux",
        [
          "display-message",
          "-t",
          "=api-1:",
          "-p",
          "#{cursor_x} #{cursor_y} #{cursor_flag} #{pane_in_mode}",
          ";",
          "capture-pane",
          "-t",
          "=api-1:",
          "-p",
        ],
        { signal: expect.any(AbortSignal) },
      );
    },
  );

  // AC2: a capture-pane killed by its own timeout must never surface as a
  // thrown error out of captureTmuxPane — the sweep continues to the next
  // session on null ("could not look"), kept distinct from "" so no caller
  // reads a failed fork as an observation of a blank pane.
  it("AC2: captureTmuxPane resolves null when capture-pane is killed by its own timeout", async () => {
    execFileAsyncMock.mockImplementation(async (file, args) => {
      if (file === "tmux" && args[0] === "capture-pane") {
        throw Object.assign(new Error("tmux timed out"), { killed: true, signal: "SIGTERM" });
      }
      return { stdout: "", stderr: "" };
    });

    const { captureTmuxPane, captureTmuxPaneOrEmpty } = await import("../../src/runtime-tmux.js");

    await expect(captureTmuxPane("api-1")).resolves.toBeNull();
    // Display-only callers keep the old collapsed value.
    await expect(captureTmuxPaneOrEmpty("api-2")).resolves.toBe("");
  });

  it("starts tmux sessions with the Spur-specific config", async () => {
    execFileAsyncMock.mockImplementation(async (_file, args) => ({
      stdout: args.includes("new-session") ? "" : "ok",
      stderr: "",
    }));

    const { createTmuxSession } = await import("../../src/runtime-tmux.js");

    await createTmuxSession({
      sessionName: "api-1",
      cwd: "/tmp/worktree",
      launchCommand: "codex --dangerously-bypass-approvals-and-sandbox",
      launchScriptDir: LAUNCH_SCRIPT_DIR,
    });

    const firstCall = execFileAsyncMock.mock.calls[0];
    if (!firstCall) {
      throw new Error("Expected createTmuxSession to invoke tmux");
    }
    const [file, args] = firstCall;
    expect(file).toBe("tmux");
    expect(args.slice(0, 8)).toEqual([
      "-f",
      expectedConfigPath,
      "new-session",
      "-d",
      "-s",
      "api-1",
      "-c",
      "/tmp/worktree",
    ]);
    // The pane's login+interactive shell sources the owner-only launch
    // script, then stays as that shell; nothing is typed, and the launch
    // never rides the tmux command line.
    const scriptPath = join(LAUNCH_SCRIPT_DIR, "agent-launch.sh");
    const [envFileName] = paneEnvFiles(LAUNCH_SCRIPT_DIR);
    const envFile = join(LAUNCH_SCRIPT_DIR, envFileName ?? "missing");
    expect(args.at(-1)).toBe(
      `exec sh '${envFile}' "$SHELL" -lic '. '\\''${scriptPath}'\\''; exec "$SHELL" -l'`,
    );
    expect(readFileSync(scriptPath, "utf8")).toBe(
      "codex --dangerously-bypass-approvals-and-sandbox\n",
    );
    expect(statSync(scriptPath).mode & 0o777).toBe(0o600);
    expect(execFileAsyncMock.mock.calls.some(([, callArgs]) => callArgs[0] === "send-keys")).toBe(
      false,
    );
    expect(sleepMock).not.toHaveBeenCalled();
  });

  it("stamps only explicit launch identity and its initial pane PID in the creation queue", async () => {
    process.env["SPUR_TMUX_SYSTEMD_SCOPE"] = "direct";
    execFileAsyncMock.mockResolvedValue({ stdout: "", stderr: "" });
    const { createTmuxSession } = await import("../../src/runtime-tmux.js");
    await createTmuxSession({
      sessionName: "bound",
      cwd: "/tmp/worktree",
      launchCommand: "sleep 30",
      launchScriptDir: LAUNCH_SCRIPT_DIR,
      env: { SPUR_AGENT_LAUNCH_ID: "owned-launch", PRIVATE_TOKEN: "private-fixture-value" },
    });
    const args = execFileAsyncMock.mock.calls[0]?.[1];
    expect(args).not.toContain("-e");
    expect(args?.slice(-15)).toEqual([
      ";",
      "set-option",
      "-p",
      "-t",
      "=bound:",
      "@spur_launch_id",
      "owned-launch",
      ";",
      "set-option",
      "-p",
      "-t",
      "=bound:",
      "-F",
      "@spur_launch_pid",
      "#{pane_pid}",
    ]);
    expect(args?.filter((arg) => arg === "new-session")).toHaveLength(1);
    expect(args?.join(" ")).not.toContain("private-fixture-value");
    expect(execFileAsyncMock).toHaveBeenCalledTimes(1);
  });

  it("does not derive creation metadata from an inherited ancestor launch identity", async () => {
    const previous = process.env["SPUR_AGENT_LAUNCH_ID"];
    process.env["SPUR_AGENT_LAUNCH_ID"] = "ancestor-launch";
    process.env["SPUR_TMUX_SYSTEMD_SCOPE"] = "direct";
    execFileAsyncMock.mockResolvedValue({ stdout: "", stderr: "" });
    try {
      const { createTmuxSession } = await import("../../src/runtime-tmux.js");
      await createTmuxSession({
        sessionName: "plain",
        cwd: "/tmp/worktree",
        launchCommand: "sleep 30",
        launchScriptDir: LAUNCH_SCRIPT_DIR,
      });
      expect(execFileAsyncMock.mock.calls[0]?.[1]).not.toContain("@spur_launch_id");
      expect(execFileAsyncMock.mock.calls[0]?.[1]).not.toContain("@spur_launch_pid");
      expect(execFileAsyncMock.mock.calls[0]?.[1].join(" ")).not.toContain("ancestor-launch");
    } finally {
      if (previous === undefined) delete process.env["SPUR_AGENT_LAUNCH_ID"];
      else process.env["SPUR_AGENT_LAUNCH_ID"] = previous;
    }
  });

  it("rejects a failed duplicate creation without retagging its existing pane", async () => {
    process.env["SPUR_TMUX_SYSTEMD_SCOPE"] = "direct";
    execFileAsyncMock.mockRejectedValueOnce(new Error("duplicate session"));
    const { createTmuxSession, readTmuxLaunchBinding } = await import("../../src/runtime-tmux.js");
    await expect(
      createTmuxSession({
        sessionName: "bound",
        cwd: "/tmp/worktree",
        launchCommand: "sleep 30",
        launchScriptDir: LAUNCH_SCRIPT_DIR,
        env: { SPUR_AGENT_LAUNCH_ID: "unissued-launch" },
      }),
    ).rejects.toThrow("duplicate session");
    expect(execFileAsyncMock).toHaveBeenCalledTimes(1);
    execFileAsyncMock.mockResolvedValue({
      stdout: "bound|$4|%4|400|replacement-launch|400|0",
      stderr: "",
    });
    await expect(readTmuxLaunchBinding("bound", "unissued-launch")).resolves.toBeNull();
  });

  describe("creation-bound launch reads and removal", () => {
    const binding = {
      sessionName: "bound",
      sessionId: "$7",
      paneId: "%9",
      panePid: 4242,
      creationPid: 4242,
      agentLaunchId: "owned-launch",
      dead: false,
    } as const;
    it.each(["bound|$7|%9|4242|owned-launch|4242|0", "bound|$7|%9|4242|owned-launch|4242|1"])(
      "reads a complete original creation marker: %s",
      async (output) => {
        execFileAsyncMock.mockResolvedValue({ stdout: output, stderr: "" });
        const { readTmuxLaunchBinding } = await import("../../src/runtime-tmux.js");
        await expect(readTmuxLaunchBinding("bound", "owned-launch")).resolves.toEqual({
          ...binding,
          dead: output.endsWith("1"),
        });
        expect(execFileAsyncMock.mock.calls[0]?.[1]).toContain(
          "#{session_name}|#{session_id}|#{pane_id}|#{pane_pid}|#{@spur_launch_id}|#{@spur_launch_pid}|#{pane_dead}",
        );
        expect(execFileAsyncMock.mock.calls[0]?.[2]?.signal).toBeInstanceOf(AbortSignal);
      },
    );
    it.each([
      "",
      "bound|$7|%9|4242||4242|0",
      "bound|bad|%9|4242|owned-launch|4242|0",
      "bound|$7|bad|4242|owned-launch|4242|0",
      "bound|$7|%9|4243|owned-launch|4242|0",
      "bound|$7|%9|4242|owned-launch||0",
      "bound|$7|%9|4242|replacement-launch|4242|0",
      "bound|$7|%9|0|owned-launch|0|1",
      "bound|$7|%9|4242|owned-launch|4242|unknown",
    ])("refuses a missing, replaced or respawned creation marker: %s", async (output) => {
      execFileAsyncMock.mockResolvedValue({ stdout: output, stderr: "" });
      const { readTmuxLaunchBinding } = await import("../../src/runtime-tmux.js");
      await expect(readTmuxLaunchBinding("bound", "owned-launch")).resolves.toBeNull();
    });
    it.each([
      ["GUARDED", true],
      ["GUARDED\nSESSION:$1\nSESSION:$2", true],
      ["GUARDED\nSESSION:$7", false],
      ["REFUSED", false],
      ["", false],
      ["SESSION:$1", false],
      ["GUARDED\nSESSION:$7;", false],
      ["GUARDED\nSESSION:unknown", false],
      ["GUARDED\nREFUSED", false],
      ["REFUSED\nGUARDED", false],
    ] as const)("accepts only positive readable removal inventory %s", async (output, removed) => {
      execFileAsyncMock.mockResolvedValue({ stdout: output, stderr: "" });
      const { killBoundTmuxLaunch } = await import("../../src/runtime-tmux.js");
      await expect(killBoundTmuxLaunch(binding)).resolves.toBe(removed);
      const args = execFileAsyncMock.mock.calls[0]?.[1];
      expect(args?.slice(0, 4)).toEqual(["if-shell", "-F", "-t", "%9"]);
      for (const value of [
        "session_id",
        "pane_id",
        "@spur_launch_id",
        "@spur_launch_pid",
        "pane_pid",
        "pane_dead",
      ])
        expect(args?.[4]).toContain(`#{${value}}`);
      expect(args?.[4]).toContain("#{==:#{session_windows},1}");
      expect(args?.[4]).toContain("#{==:#{window_panes},1}");
      expect(args?.[4]).toContain("#{==:#{window_linked_sessions},1}");
      expect(args?.[5]).toBe(
        "display-message -p GUARDED ; kill-session -t '$7' ; list-sessions -F 'SESSION:#{session_id}'",
      );
      expect(args?.[5]).toContain("kill-session -t '$7'");
      expect(args?.[5]).not.toContain("bound");
      expect(execFileAsyncMock.mock.calls[0]?.[2]?.signal).toBeInstanceOf(AbortSignal);
    });
    it("fails closed on kill rejection, timeout and unreadable observation", async () => {
      execFileAsyncMock.mockRejectedValue(new Error("tmux mutation rejected"));
      const { killBoundTmuxLaunch, readTmuxLaunchBinding } =
        await import("../../src/runtime-tmux.js");
      await expect(killBoundTmuxLaunch(binding)).resolves.toBe(false);
      await expect(readTmuxLaunchBinding("bound", "owned-launch")).resolves.toBeNull();
    });
    it("refuses a matched kill error even when its partial stdout contains the guard marker", async () => {
      execFileAsyncMock.mockRejectedValue(
        Object.assign(new Error("can't find session: $missing"), {
          code: 1,
          stdout: "GUARDED\n",
          stderr: "can't find session: $missing\n",
        }),
      );
      const { killBoundTmuxLaunch } = await import("../../src/runtime-tmux.js");
      await expect(killBoundTmuxLaunch(binding)).resolves.toBe(false);
    });
    it("refuses oversized guard and session inventory output", async () => {
      execFileAsyncMock.mockResolvedValue({
        stdout: `GUARDED\n${"SESSION:$1\n".repeat(7_000)}`,
        stderr: "",
      });
      const { killBoundTmuxLaunch } = await import("../../src/runtime-tmux.js");
      await expect(killBoundTmuxLaunch(binding)).resolves.toBe(false);
    });
    it("requires the observed dead flag even if a new live pane reuses its numeric PID", async () => {
      execFileAsyncMock.mockResolvedValue({ stdout: "REFUSED", stderr: "" });
      const { killBoundTmuxLaunch } = await import("../../src/runtime-tmux.js");
      await expect(killBoundTmuxLaunch({ ...binding, dead: true })).resolves.toBe(false);
      expect(execFileAsyncMock.mock.calls[0]?.[1][4]).toContain("#{==:#{pane_dead},1}");
    });
  });

  // `new-session` carries no timeout while the `set-option`/`respawn-pane`
  // after it do, so a slow tmux can create the session and still reject the
  // call. `onCreated` is the caller's only way to tell that apart from a
  // launch that created nothing — the ownership question a cleanup path must
  // answer before it kills by tmux name.
  it("fires onCreated as soon as new-session lands, before the steps that can still throw", async () => {
    const order: string[] = [];
    execFileAsyncMock.mockImplementation(async (_file, args) => {
      const subcommand = args.find((arg) =>
        ["new-session", "set-option", "respawn-pane"].includes(arg),
      );
      order.push(subcommand ?? args.join(" "));
      if (subcommand === "respawn-pane") {
        throw new Error("tmux respawn-pane timed out");
      }
      return { stdout: "", stderr: "" };
    });

    const { createTmuxCommandSession } = await import("../../src/runtime-tmux.js");

    await expect(
      createTmuxCommandSession({
        sessionName: "api-1--dev",
        cwd: "/tmp/worktree",
        launchCommand: "pnpm dev",
        onCreated: () => order.push("onCreated"),
      }),
    ).rejects.toThrow("tmux respawn-pane timed out");

    expect(order).toEqual(["new-session", "onCreated", "set-option", "respawn-pane"]);
  });

  it("never fires onCreated when new-session itself fails", async () => {
    let created = 0;
    execFileAsyncMock.mockImplementation(async () => {
      throw new Error("duplicate session: api-1--dev");
    });

    const { createTmuxCommandSession } = await import("../../src/runtime-tmux.js");

    await expect(
      createTmuxCommandSession({
        sessionName: "api-1--dev",
        cwd: "/tmp/worktree",
        launchCommand: "pnpm dev",
        onCreated: () => {
          created += 1;
        },
      }),
    ).rejects.toThrow("duplicate session");

    expect(created).toBe(0);
  });

  it("keeps a launch past tmux's command-length limit off the tmux command line", async () => {
    execFileAsyncMock.mockImplementation(async (_file, args) => ({
      stdout: args.includes("new-session") ? "" : "ok",
      stderr: "",
    }));
    const { createTmuxSession } = await import("../../src/runtime-tmux.js");
    const launchScriptDir = mkdtempSync(join(tmpdir(), "spur-launch-long-"));
    const prompt = "x".repeat(18_000);
    const launchCommand = `opencode --auto --prompt '${prompt}'`;

    await createTmuxSession({
      sessionName: "api-1",
      cwd: "/tmp/worktree",
      launchCommand,
      launchScriptDir,
    });

    const newSession = execFileAsyncMock.mock.calls.find(([, args]) =>
      args.includes("new-session"),
    );
    expect(newSession?.[1]?.at(-1)?.length ?? Infinity).toBeLessThan(1_024);
    expect(newSession?.[1]?.at(-1)).not.toContain(prompt);
    expect(readFileSync(join(launchScriptDir, "agent-launch.sh"), "utf8")).toBe(
      `${launchCommand}\n`,
    );
  });

  it("replaces an existing launch script with a fresh owner-only inode, never rewriting it in place", async () => {
    execFileAsyncMock.mockImplementation(async (_file, args) => ({
      stdout: args.includes("new-session") ? "" : "ok",
      stderr: "",
    }));
    const { createTmuxSession } = await import("../../src/runtime-tmux.js");
    const launchScriptDir = mkdtempSync(join(tmpdir(), "spur-launch-replace-"));
    const scriptPath = join(launchScriptDir, "agent-launch.sh");
    writeFileSync(scriptPath, "old launch\n", { mode: 0o644 });
    chmodSync(scriptPath, 0o644);
    // A second name on the old inode: an in-place rewrite would change it.
    const oldInodeLink = join(launchScriptDir, "old-inode");
    linkSync(scriptPath, oldInodeLink);
    const oldInode = statSync(scriptPath).ino;

    await createTmuxSession({
      sessionName: "api-1",
      cwd: "/tmp/worktree",
      launchCommand: "claude --resume abc",
      launchScriptDir,
    });

    expect(readFileSync(scriptPath, "utf8")).toBe("claude --resume abc\n");
    expect(statSync(scriptPath).ino).not.toBe(oldInode);
    expect(statSync(scriptPath).mode & 0o777).toBe(0o600);
    expect(readFileSync(oldInodeLink, "utf8")).toBe("old launch\n");
    expect(statSync(oldInodeLink).mode & 0o777).toBe(0o644);
    const names = readdirSync(launchScriptDir).sort();
    expect(names.filter((name) => !PANE_ENV_FILE.test(name))).toEqual([
      "agent-launch.sh",
      "old-inode",
    ]);
    expect(names.filter((name) => PANE_ENV_FILE.test(name))).toHaveLength(1);
  });

  it("runs the launch script's quotes, $, backticks, and newlines exactly as written", async () => {
    execFileAsyncMock.mockImplementation(async (_file, args) => ({
      stdout: args.includes("new-session") ? "" : "ok",
      stderr: "",
    }));
    const { createTmuxSession } = await import("../../src/runtime-tmux.js");
    const home = mkdtempSync(join(tmpdir(), "spur-launch-home-"));
    const out = join(home, "out.txt");
    const launchCommand = `printf '%s\\n' "it's" '$HOME' '\`echo nope\`' 'line one\nline two' > ${out}`;
    const originalHome = process.env["HOME"];
    process.env["HOME"] = home;
    try {
      // The launcher exports HOME/PATH from the daemon env, so both are pinned
      // here to keep the login shell off the operator's rc files.
      await createTmuxSession({
        sessionName: "api-1",
        cwd: "/tmp/worktree",
        launchCommand,
        launchScriptDir: home,
        env: { HOME: home, PATH: process.env["PATH"] ?? "" },
      });
    } finally {
      if (originalHome === undefined) delete process.env["HOME"];
      else process.env["HOME"] = originalHome;
    }
    const paneCommand = String(
      execFileAsyncMock.mock.calls.find(([, args]) => args.includes("new-session"))?.[1]?.at(-1),
    );
    const { execFileSync } = await vi.importActual<typeof childProcessModule>("node:child_process");
    // As tmux runs it: default-shell -c <pane command>, with an rc-free HOME.
    execFileSync("sh", ["-c", paneCommand], {
      env: { SHELL: "/bin/bash", HOME: home, PATH: process.env["PATH"] ?? "" },
      stdio: ["ignore", "ignore", "ignore"],
    });
    expect(readFileSync(out, "utf8")).toBe("it's\n$HOME\n`echo nope`\nline one\nline two\n");
  });

  // Regression (status-verifier shp-a4bc, spur-9813): the spur daemon is
  // often itself a subprocess of a Claude Code session (e.g. an isolated
  // dev daemon a Spur agent spins up as a test sidecar). If that session's
  // CLAUDECODE/CLAUDE_CODE_SESSION_ID/CLAUDE_CODE_CHILD_SESSION env vars leak
  // into a brand-new tmux pane, the `claude` process launched there treats
  // itself as a *child* of that unrelated ancestor session — Claude Code
  // then writes neither a `<new-session-id>.jsonl` transcript at the
  // expected path nor a `~/.claude/sessions/<pid>.json` status file for it,
  // leaving Spur with no signal at all and stuck reporting `working` forever.
  it("never inherits the daemon's own Claude Code identity env vars into a new session", async () => {
    const originalClaudecode = process.env["CLAUDECODE"];
    const originalSessionId = process.env["CLAUDE_CODE_SESSION_ID"];
    const originalChildSession = process.env["CLAUDE_CODE_CHILD_SESSION"];
    process.env["CLAUDECODE"] = "1";
    process.env["CLAUDE_CODE_SESSION_ID"] = "stale-ancestor-session-id";
    process.env["CLAUDE_CODE_CHILD_SESSION"] = "1";
    try {
      execFileAsyncMock.mockImplementation(async (_file, args) => ({
        stdout: args.includes("new-session") ? "" : "ok",
        stderr: "",
      }));

      const { createTmuxSession } = await import("../../src/runtime-tmux.js");

      await createTmuxSession({
        sessionName: "api-1",
        cwd: "/tmp/worktree",
        launchCommand: "claude --dangerously-skip-permissions",
        launchScriptDir: LAUNCH_SCRIPT_DIR,
      });

      const firstCall = execFileAsyncMock.mock.calls[0];
      if (!firstCall) {
        throw new Error("Expected createTmuxSession to invoke tmux");
      }
      const [, args] = firstCall;
      expect(args.join("\n").includes("stale-ancestor-session-id")).toBe(false);
      const [envFileName] = paneEnvFiles(LAUNCH_SCRIPT_DIR);
      const envFile = readFileSync(join(LAUNCH_SCRIPT_DIR, envFileName ?? "missing"), "utf8");
      expect(envFile.includes("CLAUDECODE")).toBe(false);
      expect(envFile.includes("CLAUDE_CODE_SESSION_ID")).toBe(false);
      expect(envFile.includes("CLAUDE_CODE_CHILD_SESSION")).toBe(false);
      expect(envFile.includes("stale-ancestor-session-id")).toBe(false);
    } finally {
      if (originalClaudecode === undefined) delete process.env["CLAUDECODE"];
      else process.env["CLAUDECODE"] = originalClaudecode;
      if (originalSessionId === undefined) delete process.env["CLAUDE_CODE_SESSION_ID"];
      else process.env["CLAUDE_CODE_SESSION_ID"] = originalSessionId;
      if (originalChildSession === undefined) delete process.env["CLAUDE_CODE_CHILD_SESSION"];
      else process.env["CLAUDE_CODE_CHILD_SESSION"] = originalChildSession;
    }
  });

  // The daemon's whole env, including per-call agent env that can hold API
  // keys, reaches the pane through an owner-only env file the pane's launcher
  // reads and deletes. tmux and systemd-run argv are readable by every local
  // user, so no env value may ride them.
  describe("pane env file", () => {
    async function withProcessEnv(
      vars: Record<string, string>,
      run: () => Promise<void>,
    ): Promise<void> {
      const saved = Object.keys(vars).map((key) => [key, process.env[key]] as const);
      Object.assign(process.env, vars);
      try {
        await run();
      } finally {
        for (const [key, value] of saved) {
          if (value === undefined) Reflect.deleteProperty(process.env, key);
          else process.env[key] = value;
        }
      }
    }

    function respawnCommand(): string {
      return String(
        execFileAsyncMock.mock.calls.find(([, args]) => args[0] === "respawn-pane")?.[1]?.at(-1),
      );
    }

    function newSessionCommand(): string {
      return String(
        execFileAsyncMock.mock.calls.find(([, args]) => args.includes("new-session"))?.[1]?.at(-1),
      );
    }

    // Runs a pane command as tmux does (default-shell -c), with an rc-free HOME.
    async function runPaneCommand(paneCommand: string, home: string): Promise<void> {
      const { execFileSync } =
        await vi.importActual<typeof childProcessModule>("node:child_process");
      execFileSync("sh", ["-c", paneCommand], {
        env: { SHELL: "/bin/bash", HOME: home, PATH: process.env["PATH"] ?? "" },
        stdio: ["ignore", "ignore", "ignore"],
      });
    }

    it.each(["direct", "auto"])(
      "keeps agent pane env values off tmux and systemd-run argv (%s scope)",
      async (scope) => {
        process.env["SPUR_TMUX_SYSTEMD_SCOPE"] = scope;
        execFileAsyncMock.mockResolvedValue({ stdout: "", stderr: "" });
        const inherited = `inherited-${randomUUID()}`;
        const perCall = `percall-${randomUUID()}`;
        const launchScriptDir = mkdtempSync(join(tmpdir(), "spur-launch-env-"));
        const { createTmuxSession } = await import("../../src/runtime-tmux.js");

        await withProcessEnv({ SPUR_TEST_PANE_SECRET: inherited }, () =>
          createTmuxSession({
            sessionName: "api-1",
            cwd: "/tmp/worktree",
            launchCommand: "claude",
            launchScriptDir,
            env: {
              SPUR_TEST_PERCALL_SECRET: perCall,
              NPM_CONFIG_GLOBALCONFIG: "/pin/npmrc",
              npm_config_globalconfig: "/pin/npmrc",
            },
          }),
        );

        expect(execFileAsyncMock.mock.calls).toHaveLength(1);
        expect(execFileAsyncMock.mock.calls[0]?.[0]).toBe(
          scope === "auto" ? "systemd-run" : "tmux",
        );
        for (const [, args] of execFileAsyncMock.mock.calls) {
          const argv = args.join("\0");
          expect(argv.includes(inherited)).toBe(false);
          expect(argv.includes(perCall)).toBe(false);
          expect(args.includes("-e")).toBe(false);
        }
        const files = paneEnvFiles(launchScriptDir);
        expect(files).toHaveLength(1);
        const envFile = join(launchScriptDir, files[0] ?? "missing");
        expect(statSync(envFile).mode & 0o777).toBe(0o600);
        const content = readFileSync(envFile, "utf8");
        expect(content.includes(`command export SPUR_TEST_PANE_SECRET='${inherited}'`)).toBe(true);
        expect(content.includes(`command export SPUR_TEST_PERCALL_SECRET='${perCall}'`)).toBe(true);
        // The npm pin stays in agent panes: exported, never `env -u`-stripped.
        expect(content.includes("command export NPM_CONFIG_GLOBALCONFIG='/pin/npmrc'")).toBe(true);
        expect(content.includes("command export npm_config_globalconfig='/pin/npmrc'")).toBe(true);
        expect(newSessionCommand()).not.toContain("env -u");
      },
    );

    it("keeps command pane env values off every tmux argv and writes them to a 0600 env file", async () => {
      execFileAsyncMock.mockResolvedValue({ stdout: "", stderr: "" });
      const inherited = `inherited-${randomUUID()}`;
      const perCall = `percall-${randomUUID()}`;
      const { createTmuxCommandSession } = await import("../../src/runtime-tmux.js");

      await withProcessEnv({ SPUR_TEST_PANE_SECRET: inherited }, () =>
        createTmuxCommandSession({
          sessionName: "api-1--dev",
          cwd: "/tmp/worktree",
          launchCommand: "pnpm dev",
          env: { SPUR_TEST_PERCALL_SECRET: perCall },
        }),
      );

      expect(execFileAsyncMock.mock.calls).toHaveLength(3);
      for (const [, args] of execFileAsyncMock.mock.calls) {
        const argv = args.join("\0");
        expect(argv.includes(inherited)).toBe(false);
        expect(argv.includes(perCall)).toBe(false);
        expect(args.includes("-e")).toBe(false);
      }
      const files = paneEnvFiles(TEST_TMP_DIR);
      expect(files).toHaveLength(1);
      const envFile = join(TEST_TMP_DIR, files[0] ?? "missing");
      expect(statSync(envFile).mode & 0o777).toBe(0o600);
      const content = readFileSync(envFile, "utf8");
      expect(content.includes(`command export SPUR_TEST_PANE_SECRET='${inherited}'`)).toBe(true);
      expect(content.includes(`command export SPUR_TEST_PERCALL_SECRET='${perCall}'`)).toBe(true);
      expect(respawnCommand().startsWith(`exec sh '${envFile}' env -u `)).toBe(true);
    });

    it("exports DISABLE_AUTO_UPDATE=true in the agent pane env unless the per-call env sets it", async () => {
      execFileAsyncMock.mockResolvedValue({ stdout: "", stderr: "" });
      const { createTmuxSession } = await import("../../src/runtime-tmux.js");
      const defaultDir = mkdtempSync(join(tmpdir(), "spur-launch-omz-default-"));
      const overrideDir = mkdtempSync(join(tmpdir(), "spur-launch-omz-override-"));
      const readEnvFile = (dir: string): string =>
        readFileSync(join(dir, paneEnvFiles(dir)[0] ?? "missing"), "utf8");
      const saved = process.env["DISABLE_AUTO_UPDATE"];
      Reflect.deleteProperty(process.env, "DISABLE_AUTO_UPDATE");
      try {
        await createTmuxSession({
          sessionName: "api-1",
          cwd: "/tmp/worktree",
          launchCommand: "claude",
          launchScriptDir: defaultDir,
        });
        await createTmuxSession({
          sessionName: "api-2",
          cwd: "/tmp/worktree",
          launchCommand: "claude",
          launchScriptDir: overrideDir,
          env: { DISABLE_AUTO_UPDATE: "false" },
        });
      } finally {
        if (saved !== undefined) process.env["DISABLE_AUTO_UPDATE"] = saved;
      }

      expect(readEnvFile(defaultDir)).toContain("command export DISABLE_AUTO_UPDATE='true'");
      const overridden = readEnvFile(overrideDir);
      expect(overridden).toContain("command export DISABLE_AUTO_UPDATE='false'");
      expect(overridden).not.toContain("DISABLE_AUTO_UPDATE='true'");
    });

    it("does not add DISABLE_AUTO_UPDATE to command pane env", async () => {
      execFileAsyncMock.mockResolvedValue({ stdout: "", stderr: "" });
      const { createTmuxCommandSession } = await import("../../src/runtime-tmux.js");
      const saved = process.env["DISABLE_AUTO_UPDATE"];
      Reflect.deleteProperty(process.env, "DISABLE_AUTO_UPDATE");
      try {
        await createTmuxCommandSession({
          sessionName: "api-1--dev",
          cwd: "/tmp/worktree",
          launchCommand: "pnpm dev",
        });
      } finally {
        if (saved !== undefined) process.env["DISABLE_AUTO_UPDATE"] = saved;
      }

      const files = paneEnvFiles(TEST_TMP_DIR);
      expect(files).toHaveLength(1);
      expect(readFileSync(join(TEST_TMP_DIR, files[0] ?? "missing"), "utf8")).not.toContain(
        "DISABLE_AUTO_UPDATE",
      );
    });

    it("delivers the agent pane env exactly, keeps tmux's SHELL, and drops identity, tmux-managed, and invalid keys", async () => {
      execFileAsyncMock.mockResolvedValue({ stdout: "", stderr: "" });
      const home = mkdtempSync(join(tmpdir(), "spur-launch-home-"));
      const out = join(home, "out.txt");
      const secret = "it's $HOME `echo nope`\nline two";
      const launchCommand = `printf '%s|%s|%s|%s' "$SPUR_TEST_PANE_SECRET" "$SHELL" "\${CLAUDECODE-unset}" "\${TERM-unset}" > ${out}`;
      const { createTmuxSession } = await import("../../src/runtime-tmux.js");

      await withProcessEnv(
        {
          HOME: home,
          SHELL: "/bin/sentinel-shell",
          TERM: "sentinel-term",
          CLAUDECODE: "1",
          PWD: "/sentinel-pwd",
        },
        () =>
          createTmuxSession({
            sessionName: "api-1",
            cwd: "/tmp/worktree",
            launchCommand,
            launchScriptDir: home,
            env: {
              SPUR_TEST_PANE_SECRET: secret,
              HOME: home,
              PATH: process.env["PATH"] ?? "",
              "BAD%KEY": "x",
            },
          }),
      );

      const [envFileName] = paneEnvFiles(home);
      const envFile = join(home, envFileName ?? "missing");
      const content = readFileSync(envFile, "utf8");
      expect(content.includes("export PWD=")).toBe(false);
      expect(content.includes("BAD%KEY")).toBe(false);

      await runPaneCommand(newSessionCommand(), home);

      // An interactive bash picks its own TERM when none is set, so only the
      // sentinel's absence is pinned for it.
      const launched = readFileSync(out, "utf8");
      expect(launched.startsWith(`${secret}|/bin/bash|unset|`)).toBe(true);
      expect(launched.includes("sentinel-term")).toBe(false);
      expect(existsSync(envFile)).toBe(false);
    });

    it("delivers the command pane env and unsets every npm pin key, then removes the file", async () => {
      execFileAsyncMock.mockResolvedValue({ stdout: "", stderr: "" });
      const home = mkdtempSync(join(tmpdir(), "spur-command-home-"));
      const out = join(home, "out.txt");
      const secret = "it's $HOME `echo nope`\nline two";
      const pin = Object.fromEntries(NPM_PIN_SANITIZE_ENV_KEYS.map((key) => [key, "/pin"]));
      const checks = NPM_PIN_SANITIZE_ENV_KEYS.map(
        (key) => `printf '%s ' "\${${key}-unset}" >> ${out}`,
      ).join("; ");
      const launchCommand = `printf '%s|' "$SPUR_TEST_PANE_SECRET" > ${out}; ${checks}`;
      const { createTmuxCommandSession } = await import("../../src/runtime-tmux.js");

      await withProcessEnv({ HOME: home }, () =>
        createTmuxCommandSession({
          sessionName: "api-1--dev",
          cwd: "/tmp/worktree",
          launchCommand,
          env: {
            ...pin,
            SPUR_TEST_PANE_SECRET: secret,
            HOME: home,
            PATH: process.env["PATH"] ?? "",
          },
        }),
      );
      const [envFileName] = paneEnvFiles(TEST_TMP_DIR);
      const envFile = join(TEST_TMP_DIR, envFileName ?? "missing");

      await runPaneCommand(respawnCommand(), home);

      expect(readFileSync(out, "utf8")).toBe(
        `${secret}|${NPM_PIN_SANITIZE_ENV_KEYS.map(() => "unset ").join("")}`,
      );
      expect(existsSync(envFile)).toBe(false);
    });

    // A readonly name (PPID, SHELLOPTS) turns a bare `export` into a fatal
    // error under a POSIX-mode sh (bash as /bin/sh); `command export` must
    // leave the launcher running.
    it("keeps the launcher running under bash --posix when the env carries readonly names", async () => {
      execFileAsyncMock.mockResolvedValue({ stdout: "", stderr: "" });
      const home = mkdtempSync(join(tmpdir(), "spur-launch-posix-"));
      const out = join(home, "out.txt");
      const secret = "it's $HOME";
      const { createTmuxSession } = await import("../../src/runtime-tmux.js");

      await createTmuxSession({
        sessionName: "api-1",
        cwd: "/tmp/worktree",
        launchCommand: "true",
        launchScriptDir: home,
        env: { PPID: "1", SHELLOPTS: "x", SPUR_TEST_PANE_SECRET: secret },
      });
      const [envFileName] = paneEnvFiles(home);
      const { execFileSync } =
        await vi.importActual<typeof childProcessModule>("node:child_process");
      execFileSync(
        "bash",
        [
          "--posix",
          join(home, envFileName ?? "missing"),
          "sh",
          "-c",
          `printf '%s' "$SPUR_TEST_PANE_SECRET" > ${out}`,
        ],
        { env: { HOME: home, PATH: process.env["PATH"] ?? "" }, stdio: "ignore" },
      );

      expect(readFileSync(out, "utf8")).toBe(secret);
    });

    it("rejects a NUL env value before any tmux call or env file, without echoing the value", async () => {
      execFileAsyncMock.mockResolvedValue({ stdout: "", stderr: "" });
      const launchScriptDir = mkdtempSync(join(tmpdir(), "spur-launch-nul-"));
      const env = { NUL_VAR: "nul-secret\0tail" };
      const { createTmuxSession, createTmuxCommandSession } =
        await import("../../src/runtime-tmux.js");

      const failures = await Promise.all([
        createTmuxSession({
          sessionName: "api-1",
          cwd: "/tmp/worktree",
          launchCommand: "claude",
          launchScriptDir,
          env,
        }).catch((error: unknown) => error),
        createTmuxCommandSession({
          sessionName: "api-1--dev",
          cwd: "/tmp/worktree",
          launchCommand: "pnpm dev",
          env,
        }).catch((error: unknown) => error),
      ]);

      for (const failure of failures) {
        expect(failure).toBeInstanceOf(Error);
        expect((failure as Error).message).toContain("NUL_VAR");
        expect((failure as Error).message.includes("nul-secret")).toBe(false);
      }
      expect(execFileAsyncMock).not.toHaveBeenCalled();
      expect(paneEnvFiles(launchScriptDir)).toEqual([]);
      expect(paneEnvFiles(TEST_TMP_DIR)).toEqual([]);
    });

    it("leaves no env file behind when tmux rejects the agent pane's new-session", async () => {
      execFileAsyncMock.mockRejectedValue(new Error("tmux boom"));
      const launchScriptDir = mkdtempSync(join(tmpdir(), "spur-launch-reject-"));
      const { createTmuxSession } = await import("../../src/runtime-tmux.js");

      await expect(
        createTmuxSession({
          sessionName: "api-1",
          cwd: "/tmp/worktree",
          launchCommand: "claude",
          launchScriptDir,
        }),
      ).rejects.toThrow("tmux boom");

      expect(paneEnvFiles(launchScriptDir)).toEqual([]);
    });

    it.each(["new-session", "set-option", "respawn-pane"])(
      "leaves no env file behind when the command pane's %s rejects",
      async (failing) => {
        execFileAsyncMock.mockImplementation(async (_file, args) => {
          if (args.includes(failing)) throw new Error("tmux boom");
          return { stdout: "", stderr: "" };
        });
        const { createTmuxCommandSession } = await import("../../src/runtime-tmux.js");

        await expect(
          createTmuxCommandSession({
            sessionName: "api-1--dev",
            cwd: "/tmp/worktree",
            launchCommand: "pnpm dev",
          }),
        ).rejects.toThrow("tmux boom");

        expect(paneEnvFiles(TEST_TMP_DIR)).toEqual([]);
      },
    );

    it("writes no command pane env file when onCreated throws, and never respawns", async () => {
      execFileAsyncMock.mockResolvedValue({ stdout: "", stderr: "" });
      const { createTmuxCommandSession } = await import("../../src/runtime-tmux.js");

      await expect(
        createTmuxCommandSession({
          sessionName: "api-1--dev",
          cwd: "/tmp/worktree",
          launchCommand: "pnpm dev",
          onCreated: () => {
            throw new Error("onCreated boom");
          },
        }),
      ).rejects.toThrow("onCreated boom");

      expect(paneEnvFiles(TEST_TMP_DIR)).toEqual([]);
      expect(execFileAsyncMock.mock.calls.some(([, args]) => args[0] === "respawn-pane")).toBe(
        false,
      );
    });
  });

  describe("agent launch input-attempt boundary", () => {
    it.each(["direct", "1", "auto"])(
      "observes fully prepared files immediately before %s dispatch",
      async (scope) => {
        process.env["SPUR_TMUX_SYSTEMD_SCOPE"] = scope;
        const dir = mkdtempSync(join(TEST_TMP_DIR, "boundary-"));
        const order: string[] = [];
        const { createTmuxSession } = await import("../../src/runtime-tmux.js");
        execFileAsyncMock.mockImplementation(async (_file, args) => {
          expect(order).toEqual(["before"]);
          expect(args).toContain("new-session");
          order.push("dispatch");
          return { stdout: "", stderr: "" };
        });
        const input = {
          sessionName: "boundary",
          cwd: TEST_TMP_DIR,
          launchCommand: "echo prepared",
          launchScriptDir: dir,
          beforeLaunch: () => {
            expect(execFileAsyncMock).not.toHaveBeenCalled();
            expect(readFileSync(join(dir, "agent-launch.sh"), "utf8")).toBe("echo prepared\n");
            expect(paneEnvFiles(dir)).toHaveLength(1);
            order.push("before");
          },
        };
        await createTmuxSession(input);
        expect(order).toEqual(["before", "dispatch"]);
        expect(execFileAsyncMock).toHaveBeenCalledTimes(1);
      },
    );

    it.each(["script", "env"])(
      "does not observe or dispatch failed %s preparation",
      async (step) => {
        const { createTmuxSession } = await import("../../src/runtime-tmux.js");
        const dir = join(TEST_TMP_DIR, `boundary-fail-${step}`);
        if (step === "script") writeFileSync(dir, "owned regular file");
        const beforeLaunch = vi.fn();
        const input = {
          sessionName: "boundary",
          cwd: TEST_TMP_DIR,
          launchCommand: "echo prepared",
          launchScriptDir: dir,
          ...(step === "env" ? { env: { INVALID: "nul\0value" } } : {}),
          beforeLaunch,
        };
        await expect(createTmuxSession(input)).rejects.toThrow();
        expect(beforeLaunch).not.toHaveBeenCalled();
        expect(execFileAsyncMock).not.toHaveBeenCalled();
        expect(spawnCalls).toHaveLength(0);
      },
    );

    it.each(["write", "chmod"] as const)(
      "cleans a partial env file after original %s preparation failure",
      async (step) => {
        const dir = mkdtempSync(join(TEST_TMP_DIR, "boundary-env-fault-"));
        const failure = new Error(`owned env-file ${step} failure`);
        const beforeLaunch = vi.fn();
        let envFile: string | undefined;
        vi.doMock("node:fs", async (importOriginal) => {
          const actual = await importOriginal<typeof fsModule>();
          const isEnvFile = (file: Parameters<typeof writeFileSync>[0]): file is string =>
            typeof file === "string" && file.startsWith(join(dir, ".spur-pane-env."));
          const fail = (file: string): never => {
            envFile = file;
            expect(actual.readFileSync(join(dir, "agent-launch.sh"), "utf8")).toBe(
              "echo prepared\n",
            );
            expect(actual.statSync(join(dir, "agent-launch.sh")).isFile()).toBe(true);
            expect(actual.statSync(file).size).toBeGreaterThan(0);
            throw failure;
          };
          return {
            ...actual,
            writeFileSync: ((file, data, options) => {
              if (step === "write" && isEnvFile(file)) {
                actual.writeFileSync(file, "partial owned env file\n", options);
                fail(file);
              }
              actual.writeFileSync(file, data, options);
            }) satisfies typeof actual.writeFileSync,
            chmodSync: ((file, mode) => {
              if (step === "chmod" && isEnvFile(file)) fail(file);
              actual.chmodSync(file, mode);
            }) satisfies typeof actual.chmodSync,
          };
        });
        try {
          vi.resetModules();
          const { createTmuxSession } = await import("../../src/runtime-tmux.js");
          await expect(
            createTmuxSession({
              sessionName: "boundary",
              cwd: TEST_TMP_DIR,
              launchCommand: "echo prepared",
              launchScriptDir: dir,
              beforeLaunch,
            }),
          ).rejects.toBe(failure);
          expect(envFile).toBeDefined();
          expect(envFile && existsSync(envFile)).toBe(false);
          expect(paneEnvFiles(dir)).toEqual([]);
          expect(readFileSync(join(dir, "agent-launch.sh"), "utf8")).toBe("echo prepared\n");
          expect(beforeLaunch).not.toHaveBeenCalled();
          expect(execFileAsyncMock).not.toHaveBeenCalled();
          expect(spawnCalls).toHaveLength(0);
        } finally {
          vi.doUnmock("node:fs");
          vi.resetModules();
        }
      },
    );

    it.each([false, true])(
      "authorizes each auto fallback dispatch; revoked=%s",
      async (revoked) => {
        process.env["SPUR_TMUX_SYSTEMD_SCOPE"] = "auto";
        const { createTmuxSession } = await import("../../src/runtime-tmux.js");
        const order: string[] = [];
        const refusal = new Error("claim revoked");
        const beforeLaunch = vi.fn(() => {
          order.push("before");
          if (revoked && beforeLaunch.mock.calls.length === 2) throw refusal;
        });
        execFileAsyncMock.mockImplementation(async (file) => {
          order.push(file);
          if (file === "systemd-run")
            throw Object.assign(new Error("spawn systemd-run ENOENT"), { code: "ENOENT" });
          return { stdout: "", stderr: "" };
        });
        const input = {
          sessionName: "boundary",
          cwd: TEST_TMP_DIR,
          launchCommand: "echo prepared",
          launchScriptDir: mkdtempSync(join(TEST_TMP_DIR, "boundary-auto-")),
          beforeLaunch,
        };
        if (revoked) await expect(createTmuxSession(input)).rejects.toBe(refusal);
        else await createTmuxSession(input);
        expect(order).toEqual(
          revoked
            ? ["before", "systemd-run", "before"]
            : ["before", "systemd-run", "before", "tmux"],
        );
        expect(beforeLaunch).toHaveBeenCalledTimes(2);
      },
    );

    it("does not classify first-hook refusal as unavailable systemd", async () => {
      process.env["SPUR_TMUX_SYSTEMD_SCOPE"] = "auto";
      const { createTmuxSession } = await import("../../src/runtime-tmux.js");
      const refusal = new Error("Failed to connect to bus");
      const input = {
        sessionName: "boundary",
        cwd: TEST_TMP_DIR,
        launchCommand: "echo prepared",
        launchScriptDir: mkdtempSync(join(TEST_TMP_DIR, "boundary-refused-")),
        beforeLaunch: () => {
          throw refusal;
        },
      };
      await expect(createTmuxSession(input)).rejects.toBe(refusal);
      expect(execFileAsyncMock).not.toHaveBeenCalled();
    });

    it("rechecks cancellation after preparation before observing a dispatch", async () => {
      const { createTmuxSession } = await import("../../src/runtime-tmux.js");
      const controller = new AbortController();
      const operation = createRestoreOperation(controller.signal);
      const dir = mkdtempSync(join(TEST_TMP_DIR, "boundary-cancel-"));
      const beforeLaunch = vi.fn();
      try {
        await expect(
          createTmuxSession({
            sessionName: "boundary",
            cwd: TEST_TMP_DIR,
            launchCommand: "echo prepared",
            launchScriptDir: dir,
            env: {
              get CANCEL_DURING_PREPARATION() {
                controller.abort();
                return "prepared";
              },
            },
            operation,
            beforeLaunch,
          }),
        ).rejects.toThrow("cancelled");
        expect(readFileSync(join(dir, "agent-launch.sh"), "utf8")).toBe("echo prepared\n");
        expect(paneEnvFiles(dir)).toEqual([]);
        expect(beforeLaunch).not.toHaveBeenCalled();
        expect(execFileAsyncMock).not.toHaveBeenCalled();
        expect(spawnCalls).toHaveLength(0);
      } finally {
        operation.dispose();
      }
    });

    it("preserves callback refusal when env-file cleanup also fails", async () => {
      const { createTmuxSession } = await import("../../src/runtime-tmux.js");
      const dir = mkdtempSync(join(TEST_TMP_DIR, "boundary-cleanup-"));
      const refusal = new Error("original claim refusal");
      let envFile: string | undefined;
      const input = {
        sessionName: "boundary",
        cwd: TEST_TMP_DIR,
        launchCommand: "echo prepared",
        launchScriptDir: dir,
        beforeLaunch: () => {
          envFile = join(dir, paneEnvFiles(dir)[0] ?? "missing-env");
          rmSync(envFile);
          mkdirSync(envFile);
          throw refusal;
        },
      };
      try {
        await expect(createTmuxSession(input)).rejects.toBe(refusal);
        expect(execFileAsyncMock).not.toHaveBeenCalled();
      } finally {
        if (envFile) rmSync(envFile, { recursive: true, force: true });
      }
    });
  });

  it("starts tmux sessions through a user systemd scope when auto is enabled", async () => {
    process.env["SPUR_TMUX_SYSTEMD_SCOPE"] = "auto";
    execFileAsyncMock.mockImplementation(async (_file, args) => ({
      stdout: args.includes("new-session") ? "" : "ok",
      stderr: "",
    }));

    const { createTmuxSession } = await import("../../src/runtime-tmux.js");

    await createTmuxSession({
      sessionName: "api-1",
      cwd: "/tmp/worktree",
      launchCommand: "claude --dangerously-skip-permissions",
      launchScriptDir: LAUNCH_SCRIPT_DIR,
    });

    const firstCall = execFileAsyncMock.mock.calls[0];
    if (!firstCall) {
      throw new Error("Expected createTmuxSession to invoke systemd-run");
    }
    expect(firstCall[0]).toBe("systemd-run");
    expect(firstCall[1].slice(0, 6)).toEqual([
      "--user",
      "--scope",
      "--quiet",
      "--collect",
      "tmux",
      "-f",
    ]);
    expect(firstCall[1]).toContain("new-session");
    // The launch rides the new-session command itself: nothing is typed.
    expect(firstCall[1].at(-1)).toContain(join(LAUNCH_SCRIPT_DIR, "agent-launch.sh"));
    expect(execFileAsyncMock.mock.calls).toHaveLength(1);
  });

  it("falls back to direct tmux when auto systemd scope is unavailable", async () => {
    process.env["SPUR_TMUX_SYSTEMD_SCOPE"] = "auto";
    execFileAsyncMock.mockImplementation(async (file, args) => {
      if (file === "systemd-run") {
        throw Object.assign(new Error("spawn systemd-run ENOENT"), { code: "ENOENT" });
      }
      return {
        stdout: args.includes("new-session") ? "" : "ok",
        stderr: "",
      };
    });

    const { createTmuxSession } = await import("../../src/runtime-tmux.js");

    await createTmuxSession({
      sessionName: "api-1",
      cwd: "/tmp/worktree",
      launchCommand: "claude --dangerously-skip-permissions",
      launchScriptDir: LAUNCH_SCRIPT_DIR,
    });

    expect(execFileAsyncMock.mock.calls[0]?.[0]).toBe("systemd-run");
    const fallbackCall = execFileAsyncMock.mock.calls.find(
      ([file, args]) => file === "tmux" && args.includes("new-session"),
    );
    expect(fallbackCall).toBeDefined();
  });

  it("warns once (not per call) when auto systemd scope falls back, and still falls back every time", async () => {
    process.env["SPUR_TMUX_SYSTEMD_SCOPE"] = "auto";
    execFileAsyncMock.mockImplementation(async (file, args) => {
      if (file === "systemd-run") {
        throw Object.assign(new Error("Failed to connect to bus"), { code: 1 });
      }
      return {
        stdout: args.includes("new-session") ? "" : "ok",
        stderr: "",
      };
    });
    const stderrWriteSpy = vi.spyOn(process.stderr, "write").mockReturnValue(true);

    const { createTmuxSession } = await import("../../src/runtime-tmux.js");

    const session = {
      sessionName: "api-1",
      cwd: "/tmp/worktree",
      launchCommand: "claude --dangerously-skip-permissions",
      launchScriptDir: LAUNCH_SCRIPT_DIR,
      agent: "claude" as const,
    };
    await createTmuxSession(session);
    await createTmuxSession({ ...session, sessionName: "api-2" });

    const killModeWarnings = stderrWriteSpy.mock.calls.filter(([chunk]) =>
      /KillMode=process/.test(String(chunk)),
    );
    expect(killModeWarnings).toHaveLength(1);
    const tmuxFallbackCalls = execFileAsyncMock.mock.calls.filter(
      ([file, args]) => file === "tmux" && args.includes("new-session"),
    );
    expect(tmuxFallbackCalls).toHaveLength(2);

    stderrWriteSpy.mockRestore();
  });

  it("fails when required systemd scope is unavailable", async () => {
    process.env["SPUR_TMUX_SYSTEMD_SCOPE"] = "1";
    execFileAsyncMock.mockImplementation(async (file) => {
      if (file === "systemd-run") {
        throw Object.assign(new Error("Failed to connect to bus"), { code: 1 });
      }
      return { stdout: "", stderr: "" };
    });

    const { createTmuxSession } = await import("../../src/runtime-tmux.js");

    await expect(
      createTmuxSession({
        sessionName: "api-1",
        cwd: "/tmp/worktree",
        launchCommand: "claude --dangerously-skip-permissions",
        launchScriptDir: LAUNCH_SCRIPT_DIR,
      }),
    ).rejects.toThrow("Failed to connect to bus");
    expect(execFileAsyncMock.mock.calls).toHaveLength(1);
    expect(execFileAsyncMock.mock.calls[0]?.[0]).toBe("systemd-run");
  });

  it("starts command sessions through a user systemd scope when auto is enabled", async () => {
    process.env["SPUR_TMUX_SYSTEMD_SCOPE"] = "auto";
    execFileAsyncMock.mockResolvedValue({ stdout: "", stderr: "" });

    const { createTmuxCommandSession } = await import("../../src/runtime-tmux.js");

    await createTmuxCommandSession({
      sessionName: "api-1--dev",
      cwd: "/tmp/worktree",
      launchCommand: "pnpm dev",
    });

    expect(execFileAsyncMock.mock.calls[0]?.[0]).toBe("systemd-run");
    expect(execFileAsyncMock.mock.calls[0]?.[1]).toContain("new-session");
  });

  it("disables the tmux status bar in the Spur config", async () => {
    const { readFileSync } = await import("node:fs");
    const config = readFileSync(expectedConfigPath, "utf-8");
    expect(config).toMatch(/^set -g status off$/m);
  });

  it("sends sensitive single-line payloads through tmux load-buffer stdin only", async () => {
    const sentinel = "ap1_secret_handle";
    execFileAsyncMock.mockResolvedValue({ stdout: "", stderr: "" });

    const { sendSensitiveMessageToTmux } = await import("../../src/runtime-tmux.js");

    await sendSensitiveMessageToTmux("api-1", sentinel, { agent: "claude" });

    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]?.file).toBe("tmux");
    expect(spawnCalls[0]?.args.slice(0, 2)).toEqual(["load-buffer", "-b"]);
    expect(spawnCalls[0]?.args.at(-1)).toBe("-");
    expect(spawnCalls[0]?.args).not.toContain(sentinel);
    expect(JSON.stringify(spawnCalls[0]?.options)).not.toContain(sentinel);
    expect(spawnCalls[0]?.child.stdinChunks.join("")).toBe(sentinel);
    for (const [, args] of execFileAsyncMock.mock.calls) {
      expect(args).not.toContain(sentinel);
    }
    const pasteCall = execFileAsyncMock.mock.calls.find(([, args]) => args[0] === "paste-buffer");
    expect(pasteCall?.[1]).toContain("-d");
    expect(pasteCall?.[1]).not.toContain("-p");
    expect(execFileAsyncMock.mock.calls.at(-1)?.[1]).toContain("Enter");
  });

  it("keeps sensitive multiline and long payloads out of send-keys, argv, and temp files", async () => {
    const { readdirSync } = await import("node:fs");
    const originalTmpdir = process.env["TMPDIR"];
    const parent = await createTempDir("spur-sensitive-tmux-test-");
    process.env["TMPDIR"] = parent;
    const sentinel = `ap1_secret_handle\n${"x".repeat(250)}`;
    execFileAsyncMock.mockResolvedValue({ stdout: "", stderr: "" });

    try {
      const { sendSensitiveMessageToTmux } = await import("../../src/runtime-tmux.js");

      await sendSensitiveMessageToTmux("api-1", sentinel, { agent: "claude" });

      expect(spawnCalls).toHaveLength(1);
      expect(spawnCalls[0]?.child.stdinChunks.join("")).toBe(sentinel);
      expect(execFileAsyncMock.mock.calls.some(([, args]) => args.includes("-l"))).toBe(false);
      expect(execFileAsyncMock.mock.calls.some(([, args]) => args.includes("load-buffer"))).toBe(
        false,
      );
      expect(readdirSync(parent)).toEqual([]);
    } finally {
      if (originalTmpdir === undefined) {
        delete process.env["TMPDIR"];
      } else {
        process.env["TMPDIR"] = originalTmpdir;
      }
    }
  });

  it.each([
    { agent: "codex" as const, bracketed: true, waits: false },
    { agent: "opencode" as const, bracketed: true, waits: false },
    { agent: "claude" as const, bracketed: false, waits: true },
    { agent: "cursor" as const, bracketed: false, waits: true },
  ])("uses the sensitive send mode for $agent", async ({ agent, bracketed, waits }) => {
    const sentinel = `ap1_${agent}_secret`;
    execFileAsyncMock.mockResolvedValue({ stdout: "", stderr: "" });

    const { sendSensitiveMessageToTmux } = await import("../../src/runtime-tmux.js");

    await sendSensitiveMessageToTmux("api-1", sentinel, { agent });

    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]?.child.stdinChunks.join("")).toBe(sentinel);
    expect(spawnCalls[0]?.args).not.toContain(sentinel);
    const pasteCall = execFileAsyncMock.mock.calls.find(([, args]) => args[0] === "paste-buffer");
    expect(pasteCall?.[1].includes("-p")).toBe(bracketed);
    if (waits) {
      expect(sleepMock).toHaveBeenCalledWith(300);
    } else {
      expect(sleepMock).not.toHaveBeenCalledWith(300);
    }
  });

  it("scrubs and deletes the named buffer after a sensitive paste failure", async () => {
    const sentinel = "ap1_paste_failure_secret";
    const buffers = new Set<string>();
    execFileAsyncMock.mockImplementation(async (_file, args) => {
      if (args[0] === "paste-buffer") {
        throw Object.assign(new Error("paste failed " + sentinel), { code: "PASTE_FAILED" });
      }
      if (args[0] === "delete-buffer") {
        buffers.delete(String(args.at(-1)));
        return { stdout: "", stderr: "" };
      }
      if (args[0] === "list-buffers") {
        return { stdout: [...buffers].join("\n"), stderr: "" };
      }
      return { stdout: "", stderr: "" };
    });
    spawnQueue.push(
      new FakeSpawnChild({
        beforeClose: () => {
          const bufferName = spawnCalls[0]?.args[2];
          if (bufferName) buffers.add(bufferName);
        },
      }),
      new FakeSpawnChild({
        beforeClose: () => {
          const bufferName = spawnCalls[1]?.args[2];
          if (bufferName) buffers.add(bufferName);
        },
      }),
    );

    const { sendSensitiveMessageToTmux } = await import("../../src/runtime-tmux.js");

    await expect(
      sendSensitiveMessageToTmux("api-1", sentinel, { agent: "claude" }),
    ).rejects.toMatchObject({
      name: "SensitiveTmuxTransportError",
      code: "PASTE_FAILED",
      operation: "paste-buffer",
    });
    expect(spawnCalls).toHaveLength(2);
    expect(spawnCalls[0]?.child.stdinChunks.join("")).toBe(sentinel);
    expect(spawnCalls[1]?.child.stdinChunks.join("")).toBe("");
    expect(JSON.stringify(execFileAsyncMock.mock.calls)).not.toContain(sentinel);
    expect(JSON.stringify(spawnCalls.map(({ args }) => args))).not.toContain(sentinel);
    expect(buffers.size).toBe(0);
    // T8: the list-buffers read carries a deadline signal; the delete write keeps its timeout.
    const listBuffersCall = execFileAsyncMock.mock.calls.find(
      ([, args]) => args[0] === "list-buffers",
    );
    expect(listBuffersCall?.[2]?.signal).toBeInstanceOf(AbortSignal);
    expect(listBuffersCall?.[2]).not.toHaveProperty("timeout");
    const deleteBufferCall = execFileAsyncMock.mock.calls.find(
      ([, args]) => args[0] === "delete-buffer",
    );
    expect(deleteBufferCall?.[2]).toEqual({ timeout: 5_000 });
  });

  it("does not treat a vanished target session as server-wide buffer absence", async () => {
    const buffers = new Set<string>();
    execFileAsyncMock.mockImplementation(async (_file, args) => {
      if (args[0] === "paste-buffer") {
        throw Object.assign(new Error("paste failed"), { code: "PASTE_FAILED" });
      }
      if (args[0] === "delete-buffer") {
        throw Object.assign(new Error("delete failed"), { code: "DELETE_FAILED" });
      }
      if (args[0] === "list-buffers") {
        throw new Error("buffer listing failed");
      }
      return { stdout: "", stderr: "" };
    });
    for (let index = 0; index < 4; index += 1) {
      spawnQueue.push(
        new FakeSpawnChild({
          beforeClose: () => {
            const bufferName = spawnCalls[0]?.args[2];
            if (bufferName) buffers.add(bufferName);
          },
        }),
      );
    }
    const { sendSensitiveMessageToTmux } = await import("../../src/runtime-tmux.js");

    await expect(
      sendSensitiveMessageToTmux("vanished-target", "secret", { agent: "claude" }),
    ).rejects.toMatchObject({
      name: "SensitiveTmuxCleanupError",
      cleanupCode: "DELETE_FAILED",
    });
    expect(buffers.size).toBe(1);
    expect(
      execFileAsyncMock.mock.calls.filter(([, args]) => args[0] === "list-buffers"),
    ).toHaveLength(3);
  });

  it("waits for sensitive load close before cleanup and escalates TERM then KILL", async () => {
    const sentinel = "ap1_withheld_close_secret";
    const buffers = new Set<string>();
    const waits: Array<() => void> = [];
    sleepMock.mockImplementation(() => new Promise<void>((resolve) => waits.push(resolve)));
    execFileAsyncMock.mockImplementation(async (_file, args) => {
      if (args[0] === "delete-buffer") {
        buffers.delete(String(args.at(-1)));
        return { stdout: "", stderr: "" };
      }
      if (args[0] === "list-buffers") {
        return { stdout: [...buffers].join("\n"), stderr: "" };
      }
      return { stdout: "", stderr: "" };
    });
    const originalLoad = new FakeSpawnChild({
      autoClose: false,
      beforeClose: () => {
        const bufferName = spawnCalls[0]?.args[2];
        if (bufferName) buffers.add(bufferName);
      },
    });
    spawnQueue.push(originalLoad);

    const { sendSensitiveMessageToTmux } = await import("../../src/runtime-tmux.js");

    let settled = false;
    const sent = sendSensitiveMessageToTmux("api-1", sentinel, { agent: "claude" }).finally(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(spawnCalls).toHaveLength(1));
    originalLoad.stdin.emit(
      "error",
      Object.assign(new Error("boom " + sentinel), { code: "EPIPE" }),
    );
    await Promise.resolve();
    expect(execFileAsyncMock.mock.calls.some(([, args]) => args[0] === "paste-buffer")).toBe(false);
    expect(execFileAsyncMock.mock.calls.some(([, args]) => args[0] === "delete-buffer")).toBe(
      false,
    );
    waits.shift()?.();
    await vi.waitFor(() => expect(originalLoad.killedSignals).toEqual(["SIGTERM"]));
    expect(originalLoad.killedSignals).toEqual(["SIGTERM"]);
    waits.shift()?.();
    await vi.waitFor(() => expect(originalLoad.killedSignals).toEqual(["SIGTERM", "SIGKILL"]));
    expect(originalLoad.killedSignals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(execFileAsyncMock.mock.calls.some(([, args]) => args[0] === "paste-buffer")).toBe(false);
    expect(execFileAsyncMock.mock.calls.some(([, args]) => args[0] === "delete-buffer")).toBe(
      false,
    );
    expect(settled).toBe(false);
    originalLoad.close();
    await expect(sent).rejects.toMatchObject({
      name: "SensitiveTmuxTransportError",
      code: "EPIPE",
      operation: "load-buffer",
    });
    expect(spawnCalls[1]?.child.stdinChunks.join("")).toBe("");
    expect(buffers.size).toBe(0);
    originalLoad.emit("error", new Error("late " + sentinel));
    originalLoad.close();
    expect(spawnCalls).toHaveLength(2);
  });

  const sensitiveSocketName = "fixture socket";
  const namedSocket = join(
    realpathSync(TEST_TMP_DIR),
    `tmux-${process.getuid?.()}`,
    sensitiveSocketName,
  );
  const inheritedSocket = join(TEST_TMP_DIR, "inherited socket");

  it.each([
    {
      scenario: "absent server",
      stderr: `error connecting to ${namedSocket} (No such file or directory)\n`,
      definite: true,
    },
    {
      scenario: "no server running",
      stderr: `no server running on ${namedSocket}\n`,
      definite: true,
    },
    {
      scenario: "inherited socket",
      stderr: `no server running on ${inheritedSocket}\n`,
      inherited: true,
      definite: true,
    },
    {
      scenario: "inherited diagnostic with explicit socket name",
      stderr: `no server running on ${inheritedSocket}\n`,
      definite: false,
    },
    {
      scenario: "extra text after the selected socket",
      stderr: `no server running on ${namedSocket} extra text\n`,
      definite: false,
    },
    {
      scenario: "extra absence line",
      stderr: `no server running on ${namedSocket}\n\n`,
      definite: false,
    },
    {
      scenario: "killed absence",
      stderr: `error connecting to ${namedSocket} (No such file or directory)\n`,
      killed: true,
      definite: false,
    },
    { scenario: "absent session", stderr: "can't find session: api-1\n", definite: true },
    { scenario: "other session", stderr: "can't find session: other\n", definite: false },
    {
      scenario: "extra output",
      stderr: "can't find session: api-1\nother error\n",
      definite: false,
    },
    { scenario: "timeout", stderr: "can't find session: api-1\n", killed: true, definite: false },
    {
      scenario: "missing Enter binary",
      spawn: { code: "ENOENT", syscall: "spawn tmux", path: "tmux", stdout: "", stderr: "" },
      definite: true,
    },
    { scenario: "bare ENOENT", spawn: { code: "ENOENT" }, definite: false },
    {
      scenario: "different spawn target",
      spawn: { code: "ENOENT", syscall: "spawn tmux", path: "other", stdout: "", stderr: "" },
      definite: false,
    },
    {
      scenario: "non-spawn ENOENT",
      spawn: { code: "ENOENT", syscall: "open", path: "tmux", stdout: "", stderr: "" },
      definite: false,
    },
    {
      scenario: "ENOENT with client output",
      spawn: { code: "ENOENT", syscall: "spawn tmux", path: "tmux", stdout: "output", stderr: "" },
      definite: false,
    },
    { scenario: "unstructured", definite: false },
  ])(
    "classifies the sensitive Enter result for $scenario without retry or text leak",
    async ({ stderr, killed, spawn, inherited, definite }) => {
      const sentinel = "ap1_submit_failure_secret";
      execFileAsyncMock.mockImplementation(async (_file, args) => {
        if (args.at(-1) === "Enter") {
          if (spawn) throw Object.assign(new Error(sentinel), spawn);
          if (stderr === undefined) throw new Error("can't find session: api-1");
          throw Object.assign(new Error(sentinel), {
            code: 1,
            killed: killed ?? false,
            signal: killed ? "SIGTERM" : null,
            stdout: "",
            stderr,
          });
        }
        return { stdout: "", stderr: "" };
      });
      const { sendSensitiveMessageToTmux, setTmuxSocketName } =
        await import("../../src/runtime-tmux.js");
      setTmuxSocketName(inherited ? undefined : sensitiveSocketName);
      vi.stubEnv("TMUX_TMPDIR", TEST_TMP_DIR);
      vi.stubEnv("TMUX", `${inheritedSocket},1,0`);

      const failure = sendSensitiveMessageToTmux("api-1", sentinel, { agent: "claude" }).finally(
        () => vi.unstubAllEnvs(),
      );
      await expect(failure).rejects.toMatchObject({
        name: "SensitiveTmuxTransportError",
        operation: definite ? "submit-key-rejected" : "submit-key",
      });
      await expect(failure).rejects.not.toHaveProperty("cause");
      await expect(failure).rejects.not.toThrow(sentinel);
      const commands = execFileAsyncMock.mock.calls.map(([, args]) => args);
      expect(commands.filter((args) => args.at(-1) === "Enter")).toHaveLength(1);
      expect(commands).not.toEqual(expect.arrayContaining([expect.arrayContaining([sentinel])]));
    },
  );

  it("waits for sensitive load close before paste on success", async () => {
    const sentinel = "ap1_success_wait_secret";
    const originalLoad = new FakeSpawnChild({ autoClose: false });
    spawnQueue.push(originalLoad);
    execFileAsyncMock.mockResolvedValue({ stdout: "", stderr: "" });

    const { sendSensitiveMessageToTmux } = await import("../../src/runtime-tmux.js");

    const sent = sendSensitiveMessageToTmux("api-1", sentinel, { agent: "codex" });
    await vi.waitFor(() => expect(spawnCalls).toHaveLength(1));
    expect(execFileAsyncMock.mock.calls.some(([, args]) => args[0] === "paste-buffer")).toBe(false);
    originalLoad.close();
    await expect(sent).resolves.toBeUndefined();
    const pasteCall = execFileAsyncMock.mock.calls.find(([, args]) => args[0] === "paste-buffer");
    expect(pasteCall?.[1]).toContain("-p");
    expect(execFileAsyncMock.mock.calls.at(-1)?.[1]).toContain("Enter");
  });

  it("keeps the default submit delay for non-codex sends", async () => {
    execFileAsyncMock.mockResolvedValue({ stdout: "", stderr: "" });

    const { sendMessageToTmux } = await import("../../src/runtime-tmux.js");

    await sendMessageToTmux("api-1", "follow up");

    expect(sleepMock).toHaveBeenCalledWith(300);
    expect(execFileAsyncMock.mock.calls.map(([, args]) => args.slice(-1)[0])).toEqual([
      "cancel",
      "C-u",
      "follow up",
      "Enter",
    ]);
  });

  it.each(["load-buffer", "paste-buffer", "Enter"] as const)(
    "wraps the first buffered message bytes and cleans up after %s fails",
    async (failedCommand) => {
      const message = "First answer\nSecond answer";
      let tempPath: string | undefined;
      let buffer: string | undefined;
      execFileAsyncMock.mockImplementation(async (_file, args) => {
        if (args[0] === "load-buffer") {
          buffer = args[2];
          tempPath = args[3];
          if (!tempPath) throw new Error("Missing load-buffer path");
          expect(readFileSync(tempPath, "utf8")).toBe(message);
        }
        const command = args.at(-1) === "Enter" ? "Enter" : args[0];
        if (command === failedCommand) throw new Error(`${failedCommand} failed`);
        return { stdout: "", stderr: "" };
      });
      const writeMessageInput = vi.fn(async (write: () => Promise<void>) => {
        expect(execFileAsyncMock.mock.calls.at(-1)?.[1][0]).toBe("load-buffer");
        await write();
      });
      const { sendMessageToTmux } = await import("../../src/runtime-tmux.js");

      await expect(sendMessageToTmux("api-1", message, { writeMessageInput })).rejects.toThrow(
        `${failedCommand} failed`,
      );
      const commands = execFileAsyncMock.mock.calls.map(([, args]) => args);
      const attempts = failedCommand === "load-buffer" ? 0 : 1;
      expect(writeMessageInput).toHaveBeenCalledTimes(attempts);
      expect(commands.filter((args) => args[0] === "paste-buffer")).toHaveLength(attempts);
      const enterIndex = commands.findIndex((args) => args.includes("Enter"));
      const cleanupIndex = commands.findIndex((args) => args[0] === "delete-buffer");
      expect(commands[cleanupIndex]).toEqual(["delete-buffer", "-b", buffer]);
      if (failedCommand === "Enter") expect(enterIndex).toBeGreaterThan(cleanupIndex);
      else expect(enterIndex).toBe(-1);
      if (!tempPath) throw new Error("No temporary buffer was created");
      expect(existsSync(tempPath)).toBe(false);
    },
  );

  it("wraps short literal bytes after C-u and before Enter", async () => {
    execFileAsyncMock.mockResolvedValue({ stdout: "", stderr: "" });
    const writeMessageInput = vi.fn(async (write: () => Promise<void>) => {
      expect(execFileAsyncMock.mock.calls.at(-1)?.[1].at(-1)).toBe("C-u");
      await write();
      expect(execFileAsyncMock.mock.calls.at(-1)?.[1].slice(-2)).toEqual(["-l", "answer"]);
    });
    const { sendMessageToTmux } = await import("../../src/runtime-tmux.js");

    await sendMessageToTmux("api-1", "answer", { writeMessageInput });

    expect(writeMessageInput).toHaveBeenCalledOnce();
    expect(execFileAsyncMock.mock.calls.at(-1)?.[1].at(-1)).toBe("Enter");
  });

  it("uses the default send path for cursor sends", async () => {
    execFileAsyncMock.mockResolvedValue({ stdout: "", stderr: "" });

    const { sendMessageToTmux } = await import("../../src/runtime-tmux.js");

    await sendMessageToTmux("api-1", "follow up", { agent: "cursor" });

    expect(sleepMock).toHaveBeenCalledWith(300);
    expect(execFileAsyncMock.mock.calls.map(([, args]) => args.slice(-1)[0])).toEqual([
      "cancel",
      "C-u",
      "follow up",
      "Enter",
    ]);
  });

  it("exits copy-mode before issuing edit keys for codex bracketed-paste sends", async () => {
    execFileAsyncMock.mockResolvedValue({ stdout: "", stderr: "" });

    const { sendMessageToTmux } = await import("../../src/runtime-tmux.js");

    await sendMessageToTmux("api-1", "follow up", { agent: "codex" });

    const cancelIndex = execFileAsyncMock.mock.calls.findIndex(
      ([, args]) => args[0] === "send-keys" && args.includes("-X") && args.includes("cancel"),
    );
    const cuIndex = execFileAsyncMock.mock.calls.findIndex(([, args]) => args.includes("C-u"));
    const pasteIndex = execFileAsyncMock.mock.calls.findIndex(
      ([, args]) => args[0] === "paste-buffer",
    );
    expect(cancelIndex).toBeGreaterThanOrEqual(0);
    expect(cuIndex).toBeGreaterThan(cancelIndex);
    expect(pasteIndex).toBeGreaterThan(cuIndex);
  });

  it("swallows tmux not-in-mode cancellation and continues the send path", async () => {
    execFileAsyncMock.mockImplementation(async (_file, args) => {
      if (args[0] === "send-keys" && args.includes("-X") && args.includes("cancel")) {
        throw new Error("not in a mode");
      }
      return { stdout: "", stderr: "" };
    });

    const { sendMessageToTmux } = await import("../../src/runtime-tmux.js");

    await sendMessageToTmux("api-1", "follow up");

    expect(execFileAsyncMock.mock.calls.some(([, args]) => args.includes("C-u"))).toBe(true);
    expect(execFileAsyncMock.mock.calls.some(([, args]) => args.includes("Enter"))).toBe(true);
  });

  it("uses bracketed paste plus a real Enter for codex sends", async () => {
    execFileAsyncMock.mockResolvedValue({ stdout: "", stderr: "" });

    const { sendMessageToTmux } = await import("../../src/runtime-tmux.js");

    await sendMessageToTmux("api-1", "follow up", { agent: "codex" });

    const pasteCall = execFileAsyncMock.mock.calls.find(([, args]) => args[0] === "paste-buffer");
    expect(pasteCall?.[1]).toContain("-p");
    expect(pasteCall?.[1]).toContain("-d");
    const pasteIndex = execFileAsyncMock.mock.calls.findIndex(
      ([, args]) => args[0] === "paste-buffer",
    );
    const enterIndex = execFileAsyncMock.mock.calls.findIndex(([, args]) => args.includes("Enter"));
    expect(enterIndex).toBeGreaterThan(pasteIndex);
    expect(sleepMock).not.toHaveBeenCalled();
  });

  it.each(["claude", "cursor", undefined] as const)(
    "pastes a multiline %s send as one bracketed paste, then one Enter",
    async (agent) => {
      execFileAsyncMock.mockResolvedValue({ stdout: "", stderr: "" });

      const { sendMessageToTmux } = await import("../../src/runtime-tmux.js");

      await sendMessageToTmux(
        "api-1",
        "Answer to your question: Pick?\na",
        agent ? { agent } : undefined,
      );

      expect(execFileAsyncMock.mock.calls.some(([, args]) => args.includes("-l"))).toBe(false);
      const pasteCall = execFileAsyncMock.mock.calls.find(([, args]) => args[0] === "paste-buffer");
      expect(pasteCall?.[1]).toContain("-p");
      expect(
        execFileAsyncMock.mock.calls.filter(([, args]) => args.includes("Enter")),
      ).toHaveLength(1);
    },
  );

  it("pastes a multiline sensitive claude send as one bracketed paste", async () => {
    execFileAsyncMock.mockResolvedValue({ stdout: "", stderr: "" });

    const { sendSensitiveMessageToTmux } = await import("../../src/runtime-tmux.js");

    await sendSensitiveMessageToTmux("api-1", "Telegram message\nline two", { agent: "claude" });

    const pasteCall = execFileAsyncMock.mock.calls.find(([, args]) => args[0] === "paste-buffer");
    expect(pasteCall?.[1]).toContain("-p");
  });

  it("keeps multiline codex payloads inside bracketed paste before submit", async () => {
    execFileAsyncMock.mockResolvedValue({ stdout: "", stderr: "" });

    const { sendMessageToTmux } = await import("../../src/runtime-tmux.js");

    await sendMessageToTmux("api-1", "line one\nline two", { agent: "codex" });

    expect(execFileAsyncMock.mock.calls.some(([, args]) => args.includes("-l"))).toBe(false);
    const pasteIndex = execFileAsyncMock.mock.calls.findIndex(
      ([, args]) => args[0] === "paste-buffer",
    );
    const enterIndex = execFileAsyncMock.mock.calls.findIndex(([, args]) => args.includes("Enter"));
    expect(pasteIndex).toBeGreaterThan(-1);
    expect(enterIndex).toBeGreaterThan(pasteIndex);
  });

  describe("sendMessageToTmux placement verification (#1000)", () => {
    const STEP_TEXT =
      "[Spur step 2/2: review]\nCheck the change.\nTask:\nFinal line marker: zebra-quartz-omega-7NN end of task text here.";
    // codex counts payload characters, claude counts payload newlines.
    const CODEX_PLACEHOLDER = `[Pasted Content ${STEP_TEXT.length} chars]`;
    const CLAUDE_PLACEHOLDER = "[Pasted text #1 +3 lines]";
    const PICKER_SCREEN = [
      "  Select Model and Effort",
      "",
      "› 1. GPT-6.2-Sol (current)  Frontier model",
      "  2. GPT-6.2-Mini           Fast model",
      "",
      "  Press enter to confirm or esc to go back",
    ].join("\n");
    const IDLE_CODEX_SCREEN = [
      "› Ask Codex to do anything",
      "",
      "  GPT-6.2-Sol medium",
      "  ← for agents · ? for shortcuts",
    ].join("\n");

    function mockPaneScreens(screens: { before: string; after: string }): void {
      let pasted = false;
      execFileAsyncMock.mockImplementation(async (_file, args) => {
        if (args[0] === "paste-buffer") pasted = true;
        if (args[0] === "capture-pane") {
          return { stdout: pasted ? screens.after : screens.before, stderr: "" };
        }
        return { stdout: "", stderr: "" };
      });
    }

    function tmuxCommands(): string[] {
      return execFileAsyncMock.mock.calls.map(([, args]) => args[0] ?? "");
    }

    it("does not press Enter and throws an unchanged PasteNotInComposerError when a verified codex paste is swallowed (#1000)", async () => {
      mockPaneScreens({ before: PICKER_SCREEN, after: PICKER_SCREEN });

      const { sendMessageToTmux } = await import("../../src/runtime-tmux.js");

      await expect(
        sendMessageToTmux("api-1", STEP_TEXT, { agent: "codex", verifyPlacement: true }),
      ).rejects.toMatchObject({
        name: "PasteNotInComposerError",
        sessionName: "api-1",
        signalAtMiss: false,
      });

      const calls = execFileAsyncMock.mock.calls.map(([, args]) => args);
      expect(calls.some((args) => args.includes("Enter"))).toBe(false);
      expect(calls.some((args) => args.includes("Escape"))).toBe(false);
      expect(tmuxCommands().filter((command) => command === "capture-pane")).toHaveLength(11);
      expect(tmuxCommands().lastIndexOf("paste-buffer")).toBeLessThan(
        tmuxCommands().lastIndexOf("capture-pane"),
      );
    });

    function enterCount(): number {
      return execFileAsyncMock.mock.calls.filter(([, args]) => args.includes("Enter")).length;
    }

    function captureCount(): number {
      return tmuxCommands().filter((command) => command === "capture-pane").length;
    }

    it("presses Enter once when the verified codex composer shows the wrapped message tail (#1000)", async () => {
      mockPaneScreens({
        before: IDLE_CODEX_SCREEN,
        after: [
          "› [Spur step 2/2: review]",
          "  Check the change.",
          "  Task:",
          "  Final line marker: zebra-quartz-omega-",
          "  7NN end of task text here.",
          "",
          "  GPT-6.2-Sol medium",
          "  ← for agents · ? for shortcuts",
        ].join("\n"),
      });

      const { sendMessageToTmux } = await import("../../src/runtime-tmux.js");
      await sendMessageToTmux("api-1", STEP_TEXT, { agent: "codex", verifyPlacement: true });

      expect(enterCount()).toBe(1);
      expect(captureCount()).toBe(2);
      expect(tmuxCommands().at(-1)).toBe("send-keys");
      expect(execFileAsyncMock.mock.calls.at(-1)?.[1]).toContain("Enter");
    });

    it("accepts the codex Pasted Content placeholder as a landed paste (#1000)", async () => {
      mockPaneScreens({
        before: IDLE_CODEX_SCREEN,
        after: [`› ${CODEX_PLACEHOLDER}`, "", "  GPT-6.2-Sol medium"].join("\n"),
      });

      const { sendMessageToTmux } = await import("../../src/runtime-tmux.js");
      await sendMessageToTmux("api-1", STEP_TEXT, { agent: "codex", verifyPlacement: true });

      expect(enterCount()).toBe(1);
      expect(captureCount()).toBe(2);
    });

    it("accepts the claude Pasted text placeholder after the default paste settle (#1000)", async () => {
      mockPaneScreens({
        before: ["────────", "❯", "────────", "  ⏵⏵ auto mode on (shift+tab to cycle)"].join("\n"),
        after: [
          "────────",
          `❯ ${CLAUDE_PLACEHOLDER}`,
          "────────",
          "  ⏵⏵ auto mode on (shift+tab to cycle)",
          "  paste again to expand",
        ].join("\n"),
      });

      const { sendMessageToTmux } = await import("../../src/runtime-tmux.js");
      await sendMessageToTmux("api-1", STEP_TEXT, { agent: "claude", verifyPlacement: true });

      expect(sleepMock).toHaveBeenCalledWith(300);
      expect(enterCount()).toBe(1);
    });

    it("rejects a message tail that sits above the bottom eight non-empty pane rows (#1000)", async () => {
      const dialogRows = Array.from({ length: 9 }, (_, index) => `  ${index + 1}. option ${index}`);
      mockPaneScreens({
        before: dialogRows.join("\n"),
        after: ["  end of task text here.", ...dialogRows].join("\n"),
      });

      const { sendMessageToTmux } = await import("../../src/runtime-tmux.js");

      await expect(
        sendMessageToTmux("api-1", STEP_TEXT, { agent: "codex", verifyPlacement: true }),
      ).rejects.toMatchObject({ name: "PasteNotInComposerError", signalAtMiss: false });
      expect(enterCount()).toBe(0);
    });

    it("falls back to a blind Enter when the placement capture fails (#1000)", async () => {
      let captures = 0;
      execFileAsyncMock.mockImplementation(async (_file, args) => {
        if (args[0] === "capture-pane") {
          captures += 1;
          if (captures > 1) throw new Error("capture failed");
          return { stdout: IDLE_CODEX_SCREEN, stderr: "" };
        }
        return { stdout: "", stderr: "" };
      });

      const { sendMessageToTmux } = await import("../../src/runtime-tmux.js");
      await expect(
        sendMessageToTmux("api-1", STEP_TEXT, { agent: "codex", verifyPlacement: true }),
      ).resolves.toBeUndefined();

      expect(captures).toBe(2);
      expect(enterCount()).toBe(1);
    });

    it("issues no capture-pane for codex and claude sends without verifyPlacement (#1000)", async () => {
      execFileAsyncMock.mockResolvedValue({ stdout: "", stderr: "" });

      const { sendMessageToTmux } = await import("../../src/runtime-tmux.js");
      await sendMessageToTmux("api-1", STEP_TEXT, { agent: "codex" });
      await sendMessageToTmux("api-1", STEP_TEXT, { agent: "claude" });

      expect(captureCount()).toBe(0);
      expect(enterCount()).toBe(2);
    });

    it("skips placement verification for agents without a paste placement contract (#1000)", async () => {
      execFileAsyncMock.mockResolvedValue({ stdout: "", stderr: "" });

      const { sendMessageToTmux } = await import("../../src/runtime-tmux.js");
      await sendMessageToTmux("api-1", STEP_TEXT, { agent: "cursor", verifyPlacement: true });
      await sendMessageToTmux("api-1", STEP_TEXT, { agent: "opencode", verifyPlacement: true });

      expect(captureCount()).toBe(0);
      expect(enterCount()).toBe(2);
    });

    it("rejects as unchanged when a prior step echo above a short dialog already shows the tail (#1000)", async () => {
      const screen = [
        "● Final line marker: zebra-quartz-omega-7NN end of task text here.",
        "",
        "  Select model",
        "  1. option",
        "  Esc to cancel",
      ].join("\n");
      mockPaneScreens({ before: screen, after: screen });

      const { sendMessageToTmux } = await import("../../src/runtime-tmux.js");

      await expect(
        sendMessageToTmux("api-1", STEP_TEXT, { agent: "claude", verifyPlacement: true }),
      ).rejects.toMatchObject({ name: "PasteNotInComposerError", signalAtMiss: true });
      expect(enterCount()).toBe(0);
    });

    it("presses Enter as today when the bottom rows change without the tail or placeholder (#1000)", async () => {
      mockPaneScreens({
        before: IDLE_CODEX_SCREEN,
        after: ["› something else entirely", "", "  GPT-6.2-Sol medium"].join("\n"),
      });

      const { sendMessageToTmux } = await import("../../src/runtime-tmux.js");
      await expect(
        sendMessageToTmux("api-1", STEP_TEXT, { agent: "codex", verifyPlacement: true }),
      ).resolves.toBeUndefined();

      expect(captureCount()).toBe(11);
      expect(enterCount()).toBe(1);
    });

    it("captures the before screen after C-u and before paste-buffer (#1000)", async () => {
      mockPaneScreens({
        before: IDLE_CODEX_SCREEN,
        after: [`› ${CODEX_PLACEHOLDER}`, "", "  GPT-6.2-Sol medium"].join("\n"),
      });

      const { sendMessageToTmux } = await import("../../src/runtime-tmux.js");
      await sendMessageToTmux("api-1", STEP_TEXT, { agent: "codex", verifyPlacement: true });

      const steps = execFileAsyncMock.mock.calls
        .map(([, args]) => (args[0] === "send-keys" ? (args.at(-1) ?? "") : (args[0] ?? "")))
        .filter((step) => step !== "delete-buffer");
      expect(steps).toEqual([
        "cancel",
        "C-u",
        "capture-pane",
        "load-buffer",
        "paste-buffer",
        "capture-pane",
        "Enter",
      ]);
    });

    it("sends unverified when the before capture fails (#1000)", async () => {
      execFileAsyncMock.mockImplementation(async (_file, args) => {
        if (args[0] === "capture-pane") throw new Error("capture failed");
        return { stdout: "", stderr: "" };
      });

      const { sendMessageToTmux } = await import("../../src/runtime-tmux.js");
      await sendMessageToTmux("api-1", STEP_TEXT, { agent: "codex", verifyPlacement: true });

      expect(captureCount()).toBe(1);
      expect(enterCount()).toBe(1);
    });

    it("returns unchanged when the fresh tail matches the miss fingerprint (#1000)", async () => {
      const { inspectMissedPaste, paneTailFingerprint } = await import("../../src/runtime-tmux.js");
      execFileAsyncMock.mockResolvedValue({ stdout: PICKER_SCREEN, stderr: "" });

      await expect(
        inspectMissedPaste("api-1", "codex", STEP_TEXT, paneTailFingerprint(PICKER_SCREEN), false),
      ).resolves.toMatchObject({
        state: "unchanged",
        fingerprint: paneTailFingerprint(PICKER_SCREEN),
      });
    });

    it("returns landed when the fresh tail differs and shows the message tail (#1000)", async () => {
      const { inspectMissedPaste, paneTailFingerprint } = await import("../../src/runtime-tmux.js");
      execFileAsyncMock.mockResolvedValue({
        stdout: "› Final line marker: zebra-quartz-omega-7NN end of task text here.\n  footer",
        stderr: "",
      });

      await expect(
        inspectMissedPaste("api-1", "codex", STEP_TEXT, paneTailFingerprint(PICKER_SCREEN), false),
      ).resolves.toMatchObject({ state: "landed" });
    });

    it.each([
      ["claude", "❯", CLAUDE_PLACEHOLDER],
      ["codex", "›", CODEX_PLACEHOLDER],
      ["claude", "❯", "[Pasted text #7 +99 lines]"],
      ["codex", "›", "[Pasted Content 12 chars]"],
    ] as const)(
      "returns collapsed, never landed, for a %s placeholder alone after the miss: %s %s (#1000)",
      async (agent, prompt, placeholder) => {
        const { inspectMissedPaste, paneTailFingerprint } =
          await import("../../src/runtime-tmux.js");
        const screen = `${prompt} ${placeholder}\n  footer`;
        execFileAsyncMock.mockResolvedValue({ stdout: screen, stderr: "" });

        await expect(
          inspectMissedPaste("api-1", agent, STEP_TEXT, paneTailFingerprint(PICKER_SCREEN), false),
        ).resolves.toEqual({ state: "collapsed", fingerprint: paneTailFingerprint(screen) });
      },
    );

    it("returns changed for a different tail without signal and null for a failed capture (#1000)", async () => {
      const { inspectMissedPaste, paneTailFingerprint } = await import("../../src/runtime-tmux.js");
      const fingerprint = paneTailFingerprint(PICKER_SCREEN);

      execFileAsyncMock.mockResolvedValue({ stdout: IDLE_CODEX_SCREEN, stderr: "" });
      await expect(
        inspectMissedPaste("api-1", "codex", STEP_TEXT, fingerprint, false),
      ).resolves.toMatchObject({ state: "changed" });

      execFileAsyncMock.mockRejectedValue(new Error("capture failed"));
      await expect(
        inspectMissedPaste("api-1", "codex", STEP_TEXT, fingerprint, false),
      ).resolves.toBeNull();
    });

    it("returns changed when the signal was already visible at the miss and the dialog redrew (#1000)", async () => {
      const { inspectMissedPaste, paneTailFingerprint } = await import("../../src/runtime-tmux.js");
      const echo = "● Final line marker: zebra-quartz-omega-7NN end of task text here.";
      const atMiss = [echo, "", "  Select model", "  1. option", "  Esc to cancel"].join("\n");
      const redrawn = [echo, "", "  Select model", "  2. option", "  Esc to cancel"].join("\n");
      execFileAsyncMock.mockResolvedValue({ stdout: redrawn, stderr: "" });

      await expect(
        inspectMissedPaste("api-1", "claude", STEP_TEXT, paneTailFingerprint(atMiss), true),
      ).resolves.toMatchObject({ state: "changed" });
    });

    it("exposes the after-paste tail fingerprint on a swallowed paste (#1000)", async () => {
      mockPaneScreens({ before: PICKER_SCREEN, after: PICKER_SCREEN });

      const { sendMessageToTmux, paneTailFingerprint } = await import("../../src/runtime-tmux.js");
      const error = await sendMessageToTmux("api-1", STEP_TEXT, {
        agent: "codex",
        verifyPlacement: true,
      }).catch((caught: unknown) => caught);

      expect(error).toMatchObject({ fingerprint: paneTailFingerprint(PICKER_SCREEN) });
    });

    it("fingerprints only the bottom eight non-empty rows of the visible screen (#1000)", async () => {
      const { paneTailFingerprint } = await import("../../src/runtime-tmux.js");
      const bottom = Array.from({ length: 8 }, (_, index) => `row ${index}`);

      expect(paneTailFingerprint(["top a", "", ...bottom].join("\n"))).toBe(
        paneTailFingerprint(["top b", ...bottom].join("\n")),
      );
      expect(paneTailFingerprint(["x", ...bottom.slice(1), "row 8"].join("\n"))).not.toBe(
        paneTailFingerprint(bottom.join("\n")),
      );
    });
  });

  it("pastes a long message when TMPDIR points at a deleted directory", async () => {
    const { readFileSync } = await import("node:fs");

    const originalTmpdir = process.env["TMPDIR"];
    const parent = await createTempDir("spur-tmux-test-");
    process.env["TMPDIR"] = join(parent, "gone");

    let capturedBufferFile: string | undefined;
    let capturedContent: string | undefined;
    execFileAsyncMock.mockImplementation(async (file, args) => {
      if (file === "tmux" && args[0] === "load-buffer") {
        capturedBufferFile = args[args.length - 1];
        capturedContent = readFileSync(capturedBufferFile ?? "", "utf-8");
      }
      return { stdout: "", stderr: "" };
    });

    try {
      const { sendMessageToTmux } = await import("../../src/runtime-tmux.js");
      const longMessage = "x".repeat(250);

      await expect(sendMessageToTmux("api-1", longMessage)).resolves.toBeUndefined();

      expect(capturedBufferFile).toBeDefined();
      expect(capturedContent).toBe(longMessage);
    } finally {
      if (originalTmpdir === undefined) {
        delete process.env["TMPDIR"];
      } else {
        process.env["TMPDIR"] = originalTmpdir;
      }
    }
  });

  it("wraps sidecar launch commands without `exec` and sets remain-on-exit before launch", async () => {
    execFileAsyncMock.mockResolvedValue({ stdout: "", stderr: "" });

    const { createTmuxCommandSession } = await import("../../src/runtime-tmux.js");

    await createTmuxCommandSession({
      sessionName: "api-1--dev",
      cwd: "/tmp/worktree",
      launchCommand: "cd front && yarn start",
    });

    const calls = execFileAsyncMock.mock.calls;

    const newSession = calls.find(([, args]) => args.includes("new-session"));
    if (!newSession) throw new Error("expected new-session call");
    const [, newSessionArgs] = newSession;
    // new-session must NOT carry the user shell-command — otherwise a crash on
    // the first line tears the session down before remain-on-exit lands.
    expect(newSessionArgs.some((a) => typeof a === "string" && a.includes("sh -lc"))).toBe(false);
    expect(newSessionArgs.some((a) => typeof a === "string" && a.includes("yarn start"))).toBe(
      false,
    );

    const remainOnExitIndex = calls.findIndex(
      ([, args]) => args[0] === "set-option" && args.includes("remain-on-exit"),
    );
    const respawnIndex = calls.findIndex(([, args]) => args[0] === "respawn-pane");
    const newSessionIndex = calls.findIndex(([, args]) => args.includes("new-session"));

    expect(remainOnExitIndex).toBeGreaterThan(newSessionIndex);
    expect(respawnIndex).toBeGreaterThan(remainOnExitIndex);

    // `remain-on-exit` is a pane option — requires `-p`.
    const remainOnExitArgs = calls[remainOnExitIndex]?.[1] ?? [];
    expect(remainOnExitArgs).toContain("-p");

    const respawnArgs = calls[respawnIndex]?.[1] ?? [];
    const respawnCommand = respawnArgs.at(-1);
    // The sanitize wrap strips every env name either of nvm's own
    // incompatibility guards reacts to before the pane ever sources
    // `~/.nvm/nvm.sh` — see nvm-guard-sanitize.test.ts for the repro.
    expect(String(respawnCommand)).toMatch(
      new RegExp(
        `^exec sh '${TEST_TMP_DIR}/\\.spur-pane-env\\.[0-9a-f-]{36}' env -u NPM_CONFIG_PREFIX -u npm_config_prefix -u NPM_CONFIG_GLOBALCONFIG -u npm_config_globalconfig -u PREFIX sh -lc 'cd front && yarn start'$`,
      ),
    );
    // Regression: `exec cd ...` in dash fails with "exec: cd: not found".
    expect(respawnCommand).not.toContain("exec cd");
    expect(respawnCommand).not.toMatch(/sh -lc '?exec /);
    expect(respawnArgs).toContain("-k");
  });

  it("never sanitizes the npm prefix/globalconfig env names out of the createTmuxSession launch payload", async () => {
    execFileAsyncMock.mockImplementation(async (_file, args) => ({
      stdout: args.includes("new-session") ? "" : "ok",
      stderr: "",
    }));

    const { createTmuxSession } = await import("../../src/runtime-tmux.js");

    await createTmuxSession({
      sessionName: "api-1",
      cwd: "/tmp/worktree",
      launchCommand: "claude --dangerously-skip-permissions",
      launchScriptDir: LAUNCH_SCRIPT_DIR,
    });

    // Only the launch payload itself (the launch script the pane command
    // sources) must be unwrapped — unlike the pane env file, which
    // legitimately carries the session's own env (including the pin) and is
    // exempt from this assertion.
    const newSession = execFileAsyncMock.mock.calls.find(([, args]) =>
      args.includes("new-session"),
    );
    expect(newSession?.[1]?.at(-1)).toContain(join(LAUNCH_SCRIPT_DIR, "agent-launch.sh"));

    const sanitizedNames = [
      "NPM_CONFIG_PREFIX",
      "npm_config_prefix",
      "NPM_CONFIG_GLOBALCONFIG",
      "npm_config_globalconfig",
      "PREFIX",
    ];
    const payload = readFileSync(join(LAUNCH_SCRIPT_DIR, "agent-launch.sh"), "utf8");
    expect(payload).toBe("claude --dangerously-skip-permissions\n");
    for (const name of sanitizedNames) {
      expect(payload).not.toContain(name);
    }
  });

  it("sends C-c then settles for a codex interrupt", async () => {
    execFileAsyncMock.mockResolvedValue({ stdout: "", stderr: "" });

    const { sendInterruptKeysToTmux } = await import("../../src/runtime-tmux.js");

    await expect(sendInterruptKeysToTmux("api-1", "codex")).resolves.toBe(true);

    expect(execFileAsyncMock.mock.calls.map(([, args]) => args.slice(-1)[0])).toEqual([
      "cancel",
      "C-c",
    ]);
    expect(sleepMock).toHaveBeenCalledWith(500);
  });

  it("sends C-c for a claude interrupt", async () => {
    execFileAsyncMock.mockResolvedValue({ stdout: "", stderr: "" });

    const { sendInterruptKeysToTmux } = await import("../../src/runtime-tmux.js");

    await expect(sendInterruptKeysToTmux("api-1", "claude")).resolves.toBe(true);

    expect(execFileAsyncMock.mock.calls.map(([, args]) => args.slice(-1)[0])).toEqual([
      "cancel",
      "C-c",
    ]);
  });

  // opencode binds ctrl+c to app_exit: C-c here kills the agent and the
  // message that follows lands in the pane's shell.
  it("interrupts opencode with a double Escape, never C-c", async () => {
    execFileAsyncMock.mockResolvedValue({ stdout: "", stderr: "" });

    const { sendInterruptKeysToTmux } = await import("../../src/runtime-tmux.js");

    await expect(sendInterruptKeysToTmux("api-1", "opencode")).resolves.toBe(true);

    expect(execFileAsyncMock.mock.calls.map(([, args]) => args.slice(-1)[0])).toEqual([
      "cancel",
      "Escape",
      "Escape",
    ]);
    expect(sleepMock.mock.calls.map(([ms]) => ms)).toEqual([200, 500]);
  });

  it("sends no interrupt key for cursor", async () => {
    execFileAsyncMock.mockResolvedValue({ stdout: "", stderr: "" });

    const { sendInterruptKeysToTmux } = await import("../../src/runtime-tmux.js");

    await expect(sendInterruptKeysToTmux("api-1", "cursor")).resolves.toBe(false);

    expect(execFileAsyncMock).not.toHaveBeenCalled();
    expect(sleepMock).not.toHaveBeenCalled();
  });

  it("exits copy-mode before stamping and delivering the interrupt key", async () => {
    let copyMode = true;
    let interrupted = false;
    const writes: string[] = [];
    execFileAsyncMock.mockImplementation(async (_file, args) => {
      if (args.includes("-X") && args.includes("cancel")) {
        copyMode = false;
        writes.push("cancel");
      } else if (args.includes("C-c")) {
        interrupted = !copyMode;
        writes.push("C-c");
      }
      return { stdout: "", stderr: "" };
    });
    const { sendInterruptKeysToTmux } = await import("../../src/runtime-tmux.js");
    await expect(
      sendInterruptKeysToTmux("api-1", "claude", () => writes.push("stamp")),
    ).resolves.toBe(true);
    expect(interrupted).toBe(true);
    expect(writes).toEqual(["cancel", "stamp", "C-c"]);
  });

  it("does not stamp or send interrupt keys when copy-mode cancellation fails", async () => {
    execFileAsyncMock.mockRejectedValue(new Error("connection lost"));
    const stamp = vi.fn();
    const { sendInterruptKeysToTmux } = await import("../../src/runtime-tmux.js");
    await expect(sendInterruptKeysToTmux("api-1", "claude", stamp)).rejects.toThrow(
      "connection lost",
    );
    expect(stamp).not.toHaveBeenCalled();
    expect(execFileAsyncMock.mock.calls.map(([, args]) => args.slice(-1)[0])).toEqual(["cancel"]);
  });

  it("types a cursor message without any interrupt key", async () => {
    execFileAsyncMock.mockResolvedValue({ stdout: "", stderr: "" });

    const { sendMessageToTmux } = await import("../../src/runtime-tmux.js");

    await sendMessageToTmux("api-1", "follow up", { agent: "cursor" });

    expect(execFileAsyncMock.mock.calls.map(([, args]) => args.slice(-1)[0])).toEqual([
      "cancel",
      "C-u",
      "follow up",
      "Enter",
    ]);
  });

  it.each([false, true])("checks Cursor trust in readOnly=%s mode", async (readOnly) => {
    let captureCount = 0;
    execFileAsyncMock.mockImplementation(async (_file, args) => {
      if (args[0] === "capture-pane") {
        captureCount += 1;
        return {
          stdout:
            captureCount === 1
              ? "Cursor Agent can execute code and access files.\nWorkspace Trust Required\nDo you trust the contents of this directory?"
              : "Cursor Agent\nComposer 2 Fast",
          stderr: "",
        };
      }
      return { stdout: "", stderr: "" };
    });

    const { waitForTmuxReady } = await import("../../src/runtime-tmux.js");

    await waitForTmuxReady("api-1", ["Cursor Agent", "Composer"], 5_000, {
      agent: "cursor",
      readOnly,
    });

    expect(
      execFileAsyncMock.mock.calls.some(
        ([, args]) => args[0] === "send-keys" && args.includes("Enter"),
      ),
    ).toBe(!readOnly);
    expect(sleepMock).toHaveBeenCalledWith(1_000);
  });

  it("settles after cursor's input box first appears, with no trust prompt", async () => {
    execFileAsyncMock.mockImplementation(async (_file, args) => {
      if (args[0] === "capture-pane") {
        return { stdout: "Cursor Agent\n→ Plan, search, build anything", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    });

    const { waitForTmuxReady } = await import("../../src/runtime-tmux.js");

    await waitForTmuxReady("api-1", ["Cursor Agent", "Composer"], 5_000, { agent: "cursor" });

    expect(sleepMock).toHaveBeenCalledWith(1_000);
    expect(execFileAsyncMock.mock.calls.some(([, args]) => args[0] === "send-keys")).toBe(false);
  });

  it("resolves on a banner-less cursor resumed pane via the readyMarkers path", async () => {
    const resumedPane = "some replayed history line\nanother replayed line\n→ Add a follow-up";
    execFileAsyncMock.mockImplementation(async (_file, args) => {
      if (args[0] === "capture-pane") {
        return { stdout: resumedPane, stderr: "" };
      }
      return { stdout: "", stderr: "" };
    });

    const { waitForTmuxReady } = await import("../../src/runtime-tmux.js");

    await expect(
      waitForTmuxReady("api-1", [CURSOR_RESUME_READY_MARKER], 5_000, { agent: "cursor" }),
    ).resolves.toBeUndefined();
  });

  it("reports failed readiness capture as unknown without sending trust confirmation", async () => {
    execFileAsyncMock.mockRejectedValue(new Error("capture access denied"));
    const { waitForTmuxReady, TmuxProbeUnknownError } = await import("../../src/runtime-tmux.js");
    await expect(
      waitForTmuxReady("api-1", ["ready"], 5_000, { agent: "cursor" }),
    ).rejects.toBeInstanceOf(TmuxProbeUnknownError);
    expect(execFileAsyncMock.mock.calls.some(([, args]) => args[0] === "send-keys")).toBe(false);
  });

  it("keeps a successful empty readiness capture distinct from failed capture", async () => {
    let now = 0;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    execFileAsyncMock.mockImplementation(async () => {
      now += 10_000;
      return { stdout: "", stderr: "" };
    });
    try {
      const { waitForTmuxReady, PromptReadyTimeoutError } =
        await import("../../src/runtime-tmux.js");
      await expect(waitForTmuxReady("api-1", ["ready"], 5_000)).rejects.toBeInstanceOf(
        PromptReadyTimeoutError,
      );
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("throws PromptReadyTimeoutError when the pane never reaches the prompt", async () => {
    let now = 0;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    execFileAsyncMock.mockImplementation(async (_file, args) => {
      if (args[0] === "capture-pane") {
        now += 10_000;
        return { stdout: "Starting...", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    });

    try {
      const { waitForTmuxReady, PromptReadyTimeoutError } =
        await import("../../src/runtime-tmux.js");

      await expect(
        waitForTmuxReady("api-1", ["Cursor Agent", "Composer"], 5_000, { agent: "cursor" }),
      ).rejects.toSatisfy((err: unknown) => {
        return (
          err instanceof PromptReadyTimeoutError &&
          err.message.startsWith(
            `Timed out waiting for tmux session "api-1" to reach the agent prompt`,
          ) &&
          err.elapsedMs > 0
        );
      });
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("waits past the previous 30-second cutoff for a slow agent prompt by default", async () => {
    let now = 0;
    let captureCount = 0;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    execFileAsyncMock.mockImplementation(async (_file, args) => {
      if (args[0] === "capture-pane") {
        captureCount += 1;
        now += 10_000;
        return {
          stdout: captureCount === 5 ? "Claude Code\n❯" : "Starting Claude Code...",
          stderr: "",
        };
      }
      return { stdout: "", stderr: "" };
    });

    try {
      const { waitForTmuxReady } = await import("../../src/runtime-tmux.js");

      await waitForTmuxReady("api-1", ["Claude Code", "❯"]);

      expect(captureCount).toBe(5);
      expect(sleepMock.mock.calls.slice(0, 4)).toEqual([[728], [1_228], [2_228], [2_228]]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  describe("claude readiness", () => {
    const paneFixture = (name: string): string =>
      readFileSync(join(__dirname, "../fixtures/claude-startup-panes", name), "utf8");
    const REPL = "Claude Code\n❯ ";

    // Default clock: each capture costs 1s and sleeps are free. With
    // `realSleeps`, captures are free and each sleep advances the clock by its
    // duration; `onTick` sees the clock after every sleep.
    function claudeHarness(
      panes: (captureCount: number, now: number) => string,
      onCapture?: (captureCount: number) => void,
      clock?: { captureMs?: number; realSleeps?: boolean; onTick?: (now: number) => void },
    ) {
      let now = 0;
      let captures = 0;
      const captureTimes: number[] = [];
      const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
      if (clock?.realSleeps) {
        sleepMock.mockImplementation(async (ms: number) => {
          now += ms;
          clock.onTick?.(now);
        });
      }
      execFileAsyncMock.mockImplementation(async (_file, args) => {
        if (args[0] === "capture-pane") {
          captures += 1;
          now += clock?.captureMs ?? (clock?.realSleeps ? 0 : 1_000);
          captureTimes.push(now);
          onCapture?.(captures);
          return { stdout: panes(captures, now), stderr: "" };
        }
        if (args[0] === "list-panes") {
          // pid far above pid_max: ancestry unreadable, so id match alone counts.
          return { stdout: "api-1 1 1 0 2000000000 /dev/pts/1", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      });
      return {
        captures: () => captures,
        captureTimes: () => captureTimes,
        elapsed: () => now,
        restore: () => nowSpy.mockRestore(),
      };
    }

    function tmuxCalls(name: string): number {
      return execFileAsyncMock.mock.calls.filter(([, args]) => args[0] === name).length;
    }

    function inputCalls(): number {
      return execFileAsyncMock.mock.calls.filter(([, args]) =>
        ["send-keys", "paste-buffer", "load-buffer"].includes(args[0] ?? ""),
      ).length;
    }

    function makeSessionsDir(): string {
      return mkdtempSync(join(TEST_TMP_DIR, "claude-reg-"));
    }

    function writeRegistration(dir: string): void {
      writeFileSync(
        join(dir, "42.json"),
        JSON.stringify({ pid: 42, sessionId: "sid-1", kind: "interactive", status: "idle" }),
      );
    }

    it("waits for the session registration while the ready markers are already visible", async () => {
      const dir = makeSessionsDir();
      const h = claudeHarness(
        () => REPL,
        (n) => {
          if (n === 3) writeRegistration(dir);
        },
      );
      try {
        const { waitForTmuxReady } = await import("../../src/runtime-tmux.js");
        await waitForTmuxReady("api-1", ["Claude Code", "❯"], 60_000, {
          agent: "claude",
          claudeRegistration: { sessionsDir: dir, sessionId: "sid-1" },
        });
        expect(h.captures()).toBe(3);
        expect(inputCalls()).toBe(0);
      } finally {
        h.restore();
      }
    });

    it("reads the pane pid once across registration-absent polls", async () => {
      const dir = makeSessionsDir();
      const h = claudeHarness(
        () => REPL,
        (n) => {
          if (n === 6) writeRegistration(dir);
        },
      );
      try {
        const { waitForTmuxReady } = await import("../../src/runtime-tmux.js");
        await waitForTmuxReady("api-1", ["Claude Code", "❯"], 60_000, {
          agent: "claude",
          claudeRegistration: { sessionsDir: dir, sessionId: "sid-1" },
        });
        expect(h.captures()).toBe(6);
        expect(tmuxCalls("list-panes")).toBe(1);
      } finally {
        h.restore();
      }
    });

    it("times out with a PromptReadyTimeoutError naming the sessions dir when registration never appears", async () => {
      const dir = makeSessionsDir();
      const h = claudeHarness(() => REPL);
      try {
        const { waitForTmuxReady, PromptReadyTimeoutError } =
          await import("../../src/runtime-tmux.js");
        await expect(
          waitForTmuxReady("api-1", ["Claude Code", "❯"], 5_000, {
            agent: "claude",
            claudeRegistration: { sessionsDir: dir, sessionId: "sid-1" },
          }),
        ).rejects.toSatisfy(
          (err: unknown) =>
            err instanceof PromptReadyTimeoutError &&
            err.message.includes(`registration not seen in ${dir} for session sid-1`),
        );
      } finally {
        h.restore();
      }
    });

    it("resolves on markers alone when the plan has no registration target", async () => {
      const h = claudeHarness(() => REPL);
      try {
        const { waitForTmuxReady } = await import("../../src/runtime-tmux.js");
        await waitForTmuxReady("api-1", ["Claude Code", "❯"], 5_000, { agent: "claude" });
        expect(h.captures()).toBe(1);
        expect(tmuxCalls("list-panes")).toBe(0);
      } finally {
        h.restore();
      }
    });

    it.each([
      ["workspace-trust.txt", "workspace trust dialog"],
      ["bypass-warning.txt", "bypass permissions warning"],
      ["api-key-prompt.txt", "custom API key prompt"],
      ["resume-summary-prompt.txt", "resume summary prompt"],
    ])("refuses to proceed past %s and types nothing", async (name, screen) => {
      const dir = makeSessionsDir();
      writeRegistration(dir);
      const h = claudeHarness(() => paneFixture(name));
      try {
        const { waitForTmuxReady, ClaudeStartupDialogError, PromptReadyTimeoutError } =
          await import("../../src/runtime-tmux.js");
        await expect(
          waitForTmuxReady("api-1", ["❯"], 120_000, {
            agent: "claude",
            claudeRegistration: { sessionsDir: dir, sessionId: "sid-1" },
          }),
        ).rejects.toSatisfy(
          (err: unknown) =>
            err instanceof ClaudeStartupDialogError &&
            !(err instanceof PromptReadyTimeoutError) &&
            err.screen === screen &&
            err.message.includes(screen),
        );
        // Captures 1s apart: the third spans 2s of dialog, past the 1.5s refusal.
        expect(h.captures()).toBe(3);
        expect(inputCalls()).toBe(0);
      } finally {
        h.restore();
      }
    });

    it("names the dialog when the timeout is shorter than the refusal delay", async () => {
      const h = claudeHarness(() => paneFixture("workspace-trust.txt"));
      try {
        const { waitForTmuxReady, ClaudeStartupDialogError } =
          await import("../../src/runtime-tmux.js");
        await expect(
          waitForTmuxReady("api-1", ["❯"], 1_000, { agent: "claude" }),
        ).rejects.toBeInstanceOf(ClaudeStartupDialogError);
        expect(h.captures()).toBe(1);
      } finally {
        h.restore();
      }
    });

    it("resolves when a dialog is answered before the refusal delay", async () => {
      const dir = makeSessionsDir();
      writeRegistration(dir);
      // Two dialog captures 1s apart stay under the 1.5s refusal.
      const h = claudeHarness((n) => (n <= 2 ? paneFixture("workspace-trust.txt") : REPL));
      try {
        const { waitForTmuxReady } = await import("../../src/runtime-tmux.js");
        await waitForTmuxReady("api-1", ["Claude Code", "❯"], 120_000, {
          agent: "claude",
          claudeRegistration: { sessionsDir: dir, sessionId: "sid-1" },
        });
        expect(h.captures()).toBe(3);
        expect(inputCalls()).toBe(0);
      } finally {
        h.restore();
      }
    });

    describe("ready marker drift", () => {
      const DRIFTED = "Claude Next\n> ";
      const markerWarning = (spy: ReturnType<typeof vi.spyOn>): boolean =>
        spy.mock.calls.some(([text]: unknown[]) => String(text).includes("ready markers"));

      it("proceeds on registration alone after the grace and warns", async () => {
        const dir = makeSessionsDir();
        writeRegistration(dir);
        const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
        const h = claudeHarness(() => DRIFTED);
        try {
          const { waitForTmuxReady } = await import("../../src/runtime-tmux.js");
          await waitForTmuxReady("api-1", ["Claude Code", "❯"], 120_000, {
            agent: "claude",
            claudeRegistration: { sessionsDir: dir, sessionId: "sid-1" },
          });
          expect(h.elapsed()).toBeGreaterThanOrEqual(30_000);
          expect(h.elapsed()).toBeLessThan(35_000);
          expect(markerWarning(stderrSpy)).toBe(true);
          expect(inputCalls()).toBe(0);
        } finally {
          h.restore();
          stderrSpy.mockRestore();
        }
      });

      it("never bypasses the markers while a dialog footer is visible", async () => {
        const dir = makeSessionsDir();
        writeRegistration(dir);
        const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
        // Dialog shows at capture 30: the grace would lapse at 31, the dialog
        // refusal lands at 32.
        const h = claudeHarness((n) => (n <= 29 ? DRIFTED : paneFixture("bypass-warning.txt")));
        try {
          const { waitForTmuxReady, ClaudeStartupDialogError } =
            await import("../../src/runtime-tmux.js");
          await expect(
            waitForTmuxReady("api-1", ["Claude Code", "❯"], 120_000, {
              agent: "claude",
              claudeRegistration: { sessionsDir: dir, sessionId: "sid-1" },
            }),
          ).rejects.toBeInstanceOf(ClaudeStartupDialogError);
          expect(markerWarning(stderrSpy)).toBe(false);
          expect(inputCalls()).toBe(0);
        } finally {
          h.restore();
          stderrSpy.mockRestore();
        }
      });

      it("restarts the grace when a dialog interrupts it", async () => {
        const dir = makeSessionsDir();
        writeRegistration(dir);
        const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
        const h = claudeHarness((n) =>
          n >= 6 && n <= 7 ? paneFixture("workspace-trust.txt") : DRIFTED,
        );
        try {
          const { waitForTmuxReady } = await import("../../src/runtime-tmux.js");
          await waitForTmuxReady("api-1", ["Claude Code", "❯"], 120_000, {
            agent: "claude",
            claudeRegistration: { sessionsDir: dir, sessionId: "sid-1" },
          });
          // Grace restarts at capture 8, so it lapses at capture 38.
          expect(h.captures()).toBe(38);
          expect(markerWarning(stderrSpy)).toBe(true);
        } finally {
          h.restore();
          stderrSpy.mockRestore();
        }
      });

      it("keeps the timeout when the plan has no registration target", async () => {
        const h = claudeHarness(() => DRIFTED);
        try {
          const { waitForTmuxReady, PromptReadyTimeoutError } =
            await import("../../src/runtime-tmux.js");
          await expect(
            waitForTmuxReady("api-1", ["Claude Code", "❯"], 30_000, { agent: "claude" }),
          ).rejects.toBeInstanceOf(PromptReadyTimeoutError);
          expect(tmuxCalls("list-panes")).toBe(0);
        } finally {
          h.restore();
        }
      });

      it("keeps the timeout when Claude never registers", async () => {
        const dir = makeSessionsDir();
        const h = claudeHarness(() => DRIFTED);
        try {
          const { waitForTmuxReady, PromptReadyTimeoutError } =
            await import("../../src/runtime-tmux.js");
          await expect(
            waitForTmuxReady("api-1", ["Claude Code", "❯"], 30_000, {
              agent: "claude",
              claudeRegistration: { sessionsDir: dir, sessionId: "sid-1" },
            }),
          ).rejects.toBeInstanceOf(PromptReadyTimeoutError);
        } finally {
          h.restore();
        }
      });

      it("resolves at once when markers and registration are both present", async () => {
        const dir = makeSessionsDir();
        writeRegistration(dir);
        const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
        const h = claudeHarness(() => REPL);
        try {
          const { waitForTmuxReady } = await import("../../src/runtime-tmux.js");
          await waitForTmuxReady("api-1", ["Claude Code", "❯"], 120_000, {
            agent: "claude",
            claudeRegistration: { sessionsDir: dir, sessionId: "sid-1" },
          });
          expect(h.captures()).toBe(1);
          expect(markerWarning(stderrSpy)).toBe(false);
        } finally {
          h.restore();
          stderrSpy.mockRestore();
        }
      });
    });

    it("ignores a dismissed dialog left in scrollback above a ready REPL", async () => {
      const dir = makeSessionsDir();
      writeRegistration(dir);
      const h = claudeHarness(() => paneFixture("trust-scrollback-then-repl.txt"));
      try {
        const { waitForTmuxReady } = await import("../../src/runtime-tmux.js");
        await waitForTmuxReady("api-1", ["Claude Code", "❯"], 5_000, {
          agent: "claude",
          claudeRegistration: { sessionsDir: dir, sessionId: "sid-1" },
        });
        expect(h.captures()).toBe(1);
      } finally {
        h.restore();
      }
    });

    describe("poll cadence", () => {
      const claudeOptions = (dir: string) => ({
        agent: "claude" as const,
        claudeRegistration: { sessionsDir: dir, sessionId: "sid-1" },
      });

      function registerAt(dir: string, atMs: number): (now: number) => void {
        let written = false;
        return (now) => {
          if (!written && now >= atMs) {
            written = true;
            writeRegistration(dir);
          }
        };
      }

      it("captures right after a registration that lands between captures", async () => {
        const dir = makeSessionsDir();
        // Captures run at 6324 and 8552 here; registration lands just after the first.
        const registeredAt = 6_400;
        const h = claudeHarness(() => REPL, undefined, {
          realSleeps: true,
          onTick: registerAt(dir, registeredAt),
        });
        try {
          const { waitForTmuxReady } = await import("../../src/runtime-tmux.js");
          await waitForTmuxReady("api-1", ["Claude Code", "❯"], 60_000, claudeOptions(dir));
          const readyAt = h.captureTimes().at(-1) ?? 0;
          expect(readyAt).toBeGreaterThanOrEqual(registeredAt);
          expect(readyAt - registeredAt).toBeLessThanOrEqual(300);
          expect(inputCalls()).toBe(0);
        } finally {
          h.restore();
        }
      });

      it("keeps the pre-registration capture cadence while reading the registration in between", async () => {
        const dir = makeSessionsDir();
        const h = claudeHarness(() => REPL, undefined, {
          realSleeps: true,
          onTick: registerAt(dir, 10_000),
        });
        try {
          const { waitForTmuxReady } = await import("../../src/runtime-tmux.js");
          await waitForTmuxReady("api-1", ["Claude Code", "❯"], 60_000, claudeOptions(dir));
          // 500ms + 228ms jitter for "api-1", backing off after 5s.
          expect(h.captureTimes().filter((t) => t < 10_000)).toEqual([
            0, 728, 1_456, 2_184, 2_912, 3_640, 4_368, 5_096, 6_324, 8_552,
          ]);
          expect(tmuxCalls("list-panes")).toBe(1);
        } finally {
          h.restore();
        }
      });

      it("captures every 250ms once registered until the markers show", async () => {
        const dir = makeSessionsDir();
        writeRegistration(dir);
        const h = claudeHarness(
          (_n, now) => (now >= 1_000 ? REPL : "Claude Code\nloading"),
          undefined,
          {
            realSleeps: true,
          },
        );
        try {
          const { waitForTmuxReady } = await import("../../src/runtime-tmux.js");
          await waitForTmuxReady("api-1", ["Claude Code", "❯"], 60_000, claudeOptions(dir));
          expect(h.captureTimes()).toEqual([0, 250, 500, 750, 1_000]);
        } finally {
          h.restore();
        }
      });

      it("returns to the backoff cadence 3s after registration when the markers drift", async () => {
        const dir = makeSessionsDir();
        writeRegistration(dir);
        const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
        const h = claudeHarness(() => "Claude Next\n> ", undefined, { realSleeps: true });
        try {
          const { waitForTmuxReady } = await import("../../src/runtime-tmux.js");
          await waitForTmuxReady("api-1", ["Claude Code", "❯"], 60_000, claudeOptions(dir));
          const times = h.captureTimes();
          const gaps = times.slice(1).map((t, i) => t - (times[i] ?? 0));
          // 250ms captures through 3s, then 500ms + 228ms jitter backing off to 2s.
          expect(times.filter((t) => t <= 3_000)).toEqual(
            Array.from({ length: 13 }, (_, i) => i * 250),
          );
          expect(gaps.slice(12, 16)).toEqual([728, 728, 728, 1_228]);
          expect(gaps.at(-1)).toBe(2_228);
          expect(times.length).toBeLessThan(30);
        } finally {
          h.restore();
          stderrSpy.mockRestore();
        }
      });

      it("refuses a dialog about 1.5s after first sight even once captures backed off", async () => {
        let firstDialogAt: number | null = null;
        const h = claudeHarness(
          (_n, now) => {
            if (now < 6_000) return "Starting Claude Code...";
            firstDialogAt ??= now;
            return paneFixture("workspace-trust.txt");
          },
          undefined,
          { realSleeps: true },
        );
        try {
          const { waitForTmuxReady, ClaudeStartupDialogError } =
            await import("../../src/runtime-tmux.js");
          await expect(
            waitForTmuxReady("api-1", ["Claude Code", "❯"], 120_000, { agent: "claude" }),
          ).rejects.toBeInstanceOf(ClaudeStartupDialogError);
          // First sight at 6324, past the 5s backoff point (next gap would be 2228).
          expect(firstDialogAt).toBe(6_324);
          const refusedAfterMs = (h.captureTimes().at(-1) ?? 0) - 6_324;
          expect(refusedAfterMs).toBeGreaterThanOrEqual(1_500);
          expect(refusedAfterMs).toBeLessThanOrEqual(1_750);
          expect(inputCalls()).toBe(0);
        } finally {
          h.restore();
        }
      });

      it("proceeds past a dialog seen on one capture only", async () => {
        const dir = makeSessionsDir();
        writeRegistration(dir);
        const h = claudeHarness(
          (n) => (n === 1 ? paneFixture("workspace-trust.txt") : REPL),
          undefined,
          {
            captureMs: 2_000,
          },
        );
        try {
          const { waitForTmuxReady } = await import("../../src/runtime-tmux.js");
          await waitForTmuxReady("api-1", ["Claude Code", "❯"], 60_000, claudeOptions(dir));
          expect(h.captures()).toBe(2);
          expect(inputCalls()).toBe(0);
        } finally {
          h.restore();
        }
      });

      it("refuses a dialog seen on two captures 1.5s apart", async () => {
        const dir = makeSessionsDir();
        writeRegistration(dir);
        const h = claudeHarness(() => paneFixture("workspace-trust.txt"), undefined, {
          captureMs: 1_600,
        });
        try {
          const { waitForTmuxReady, ClaudeStartupDialogError } =
            await import("../../src/runtime-tmux.js");
          await expect(
            waitForTmuxReady("api-1", ["Claude Code", "❯"], 120_000, claudeOptions(dir)),
          ).rejects.toBeInstanceOf(ClaudeStartupDialogError);
          expect(h.captures()).toBe(2);
          expect(inputCalls()).toBe(0);
        } finally {
          h.restore();
        }
      });
    });
  });

  it("sends a bare digit keystroke to select a menu option within the first nine", async () => {
    execFileAsyncMock.mockResolvedValue({ stdout: "", stderr: "" });

    const { sendMenuSelectionKeys } = await import("../../src/runtime-tmux.js");

    await sendMenuSelectionKeys("api-1", 1);

    expect(execFileAsyncMock.mock.calls).toHaveLength(1);
    const [file, args] = execFileAsyncMock.mock.calls[0] ?? [];
    expect(file).toBe("tmux");
    expect(args).toEqual(["send-keys", "-t", "=api-1:", "2"]);
  });

  it("navigates with Down then Enter for menu options past the ninth", async () => {
    execFileAsyncMock.mockResolvedValue({ stdout: "", stderr: "" });

    const { sendMenuSelectionKeys } = await import("../../src/runtime-tmux.js");

    await sendMenuSelectionKeys("api-1", 10);

    const keys = execFileAsyncMock.mock.calls.map(([, args]) => args.slice(-1)[0]);
    expect(keys).toEqual([...Array(10).fill("Down"), "Enter"]);
  });

  it("never issues a copy-mode cancel, C-u, or literal flag for menu selection", async () => {
    execFileAsyncMock.mockResolvedValue({ stdout: "", stderr: "" });

    const { sendMenuSelectionKeys } = await import("../../src/runtime-tmux.js");

    await sendMenuSelectionKeys("api-1", 10);

    expect(execFileAsyncMock.mock.calls.some(([, args]) => args.includes("-X"))).toBe(false);
    expect(execFileAsyncMock.mock.calls.some(([, args]) => args.includes("C-u"))).toBe(false);
    expect(execFileAsyncMock.mock.calls.some(([, args]) => args.includes("-l"))).toBe(false);
  });

  it("getTmuxPanePid fresh forks a second list-panes instead of reusing the cached fleet snapshot", async () => {
    execFileAsyncMock.mockImplementation(async (_file, args) => {
      if (args[0] === "list-panes") {
        return { stdout: "api-1 1 1 0 4242 /dev/pts/1", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    });

    const { getTmuxPanePid } = await import("../../src/runtime-tmux.js");

    const first = await getTmuxPanePid("api-1");
    const second = await getTmuxPanePid("api-1", { fresh: true });

    expect(first).toBe(4242);
    expect(second).toBe(4242);
    const listPanesCalls = execFileAsyncMock.mock.calls.filter(
      ([, args]) => args[0] === "list-panes",
    );
    expect(listPanesCalls).toHaveLength(2);
  });

  it("reads pane_dead_status from the fleet snapshot", async () => {
    const listPanes = async (line: string) => {
      vi.resetModules();
      execFileAsyncMock.mockImplementation(async (_file, args) =>
        args[0] === "list-panes" ? { stdout: line, stderr: "" } : { stdout: "", stderr: "" },
      );
      return import("../../src/runtime-tmux.js");
    };

    let tmux = await listPanes("api-1 1 1 1 4242 /dev/pts/1 3");
    expect(await tmux.tmuxPaneDeadStatus("api-1")).toBe(3);
    tmux = await listPanes("api-1 1 1 1 4242 /dev/pts/1");
    expect(await tmux.tmuxPaneDeadStatus("api-1")).toBeNull();
    tmux = await listPanes("api-1 1 1 0 4242 /dev/pts/1");
    expect(await tmux.tmuxPaneDeadStatus("api-1")).toBeNull();
    tmux = await listPanes("api-1 1 1 0 4242 /dev/pts/1 3");
    expect((await tmux.getTmuxPanePresence("api-1")).diagnostic).toContain("malformed");
    tmux = await listPanes("api-1 1 1 1 4242 /dev/pts/1 x");
    expect((await tmux.getTmuxPanePresence("api-1")).diagnostic).toContain("malformed");
    tmux = await listPanes("api-1 1 1 1 4242 /dev/pts/1 3 4");
    expect((await tmux.getTmuxPanePresence("api-1")).diagnostic).toContain("malformed");
  });

  it("lookupTmuxPanePid separates a failed list-panes from a session that has no pane", async () => {
    // getTmuxPanePid collapses both into null. A caller reasoning about a
    // pane's ABSENCE (the duplicate-agent guard) would then treat every
    // session as pane-less whenever tmux is unreadable, and report each
    // session's own live agent as unowned.
    execFileAsyncMock.mockImplementation(async (_file, args) => {
      if (args[0] === "list-panes") {
        throw new Error("no server running on /tmp/tmux-1000/spur");
      }
      return { stdout: "", stderr: "" };
    });

    const { lookupTmuxPanePid } = await import("../../src/runtime-tmux.js");

    expect(await lookupTmuxPanePid("api-1")).toEqual({ status: "unavailable" });

    execFileAsyncMock.mockImplementation(async (_file, args) => {
      if (args[0] === "list-panes") {
        return { stdout: "other-1 1 1 0 4242 /dev/pts/1", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    });

    // tmux answered; this session simply is not in the fleet. That is a real
    // answer, not a failure.
    expect(await lookupTmuxPanePid("api-1", { fresh: true })).toEqual({
      status: "ok",
      panePid: null,
      paneDead: false,
    });
    expect(await lookupTmuxPanePid("other-1", { fresh: true })).toEqual({
      status: "ok",
      panePid: 4242,
      paneDead: false,
    });
  });

  it("ownership lookup retains cached active metadata until a fresh active or all-live read", async () => {
    let output = "api-1 1 1 0 100 /dev/pts/1";
    execFileAsyncMock.mockImplementation(async () => ({ stdout: output, stderr: "" }));
    const { lookupTmuxPanePid, lookupTmuxSessionPanePids } =
      await import("../../src/runtime-tmux.js");
    expect(await lookupTmuxPanePid("api-1")).toEqual({
      status: "ok",
      panePid: 100,
      paneDead: false,
    });
    output = "api-1 1 1 1 200 /dev/pts/2\napi-1 0 0 0 300 /dev/pts/3";
    expect(await lookupTmuxPanePid("api-1")).toEqual({
      status: "ok",
      panePid: 100,
      paneDead: false,
    });
    expect(await lookupTmuxPanePid("api-1", { fresh: true })).toEqual({
      status: "ok",
      panePid: 200,
      paneDead: true,
    });
    output = "api-1 1 1 0 400 /dev/pts/4";
    expect(await lookupTmuxSessionPanePids("api-1", { fresh: true })).toEqual({
      status: "ok",
      panePids: [400],
    });
    expect(await lookupTmuxPanePid("api-1")).toEqual({
      status: "ok",
      panePid: 400,
      paneDead: false,
    });
  });

  it("R1 lookupTmuxSessionPanePids leaves dead panes out, per pane row, so a recycled pid never roots capture", async () => {
    execFileAsyncMock.mockImplementation(async (_file, args) => {
      if (args[0] === "list-panes") {
        return {
          stdout:
            "api-1 1 1 1 4242 /dev/pts/1\napi-1 0 0 0 4244 /dev/pts/3\nlive-1 1 1 0 4243 /dev/pts/2",
          stderr: "",
        };
      }
      return { stdout: "", stderr: "" };
    });

    const { lookupTmuxSessionPanePids } = await import("../../src/runtime-tmux.js");

    expect(await lookupTmuxSessionPanePids("api-1", { fresh: true })).toEqual({
      status: "ok",
      panePids: [4244],
    });
    expect(await lookupTmuxSessionPanePids("live-1", { fresh: true })).toEqual({
      status: "ok",
      panePids: [4243],
    });
  });

  it("lookupTmuxSessionPanePids returns every pane pid of the session, not only the active pane", async () => {
    execFileAsyncMock.mockImplementation(async (_file, args) => {
      if (args[0] === "list-panes") {
        return {
          stdout: [
            "api-1 0 0 0 4242 /dev/pts/1",
            "api-1 1 1 0 4343 /dev/pts/2",
            "other-1 1 1 0 5000 /dev/pts/3",
          ].join("\n"),
          stderr: "",
        };
      }
      return { stdout: "", stderr: "" };
    });

    const { lookupTmuxSessionPanePids } = await import("../../src/runtime-tmux.js");

    expect(await lookupTmuxSessionPanePids("api-1")).toEqual({
      status: "ok",
      panePids: [4242, 4343],
    });
    expect(await lookupTmuxSessionPanePids("absent-1")).toEqual({ status: "ok", panePids: [] });
  });

  it("lookupTmuxSessionPanePids reports unavailable when the tmux probe fails", async () => {
    execFileAsyncMock.mockImplementation(async (_file, args) => {
      if (args[0] === "list-panes") {
        throw new Error("no server running on /tmp/tmux-1000/spur");
      }
      return { stdout: "", stderr: "" };
    });

    const { lookupTmuxSessionPanePids } = await import("../../src/runtime-tmux.js");

    expect(await lookupTmuxSessionPanePids("api-1")).toEqual({ status: "unavailable" });
  });

  it("passes an explicit maxBuffer above the 1 MiB execFile default to the ps snapshot", async () => {
    execFileAsyncMock.mockImplementation(async (file, args) => {
      if (file === "tmux" && args.includes("list-windows")) {
        return { stdout: "api-1 1700000000", stderr: "" };
      }
      if (file === "tmux" && args.includes("list-panes") && args.includes("-a")) {
        return { stdout: "api-1 1 1 0 1234 /dev/pts/0", stderr: "" };
      }
      if (file === "ps") {
        return { stdout: "1234 1 1234 1234 pts/0 512 agent", stderr: "" };
      }
      throw new Error(`unexpected exec: ${file} ${args.join(" ")}`);
    });

    const { isProcessRunningInTmux } = await import("../../src/runtime-tmux.js");
    await isProcessRunningInTmux("api-1", ["node"]);

    const psCall = execFileAsyncMock.mock.calls.find(([file]) => file === "ps");
    if (!psCall) {
      throw new Error("Expected a ps invocation");
    }
    const [, , options] = psCall;
    expect(options?.maxBuffer).toBeGreaterThan(1024 * 1024);
    expect(options?.signal).toBeInstanceOf(AbortSignal);
    expect(options).not.toHaveProperty("timeout");
  });

  it("reads a wrapper-launched agent as alive once the canonical binary name is a matcher (issue #800)", async () => {
    execFileAsyncMock.mockImplementation(async (file, args) => {
      if (file === "tmux" && args.includes("list-panes") && args.includes("-a")) {
        return { stdout: "intelas-c007 1 1 0 2300788 /dev/pts/8", stderr: "" };
      }
      if (file === "ps") {
        return {
          stdout: [
            "2300788 1 2300788 2301303 pts/8 4200 -zsh",
            "2301303 2300788 2301303 2301303 pts/8 512000 /home/vershinin/.local/bin/codex --enable hooks --model gpt-5.6-sol",
            "2302772 2300788 2301303 2301303 pts/8 128000 /home/vershinin/.local/share/codex/versions/0.147.0/codex-code-mode-host",
          ].join("\n"),
          stderr: "",
        };
      }
      throw new Error(`unexpected exec: ${file} ${args.join(" ")}`);
    });

    const { isProcessRunningInTmux } = await import("../../src/runtime-tmux.js");
    const { agentProcessMatchers } = await import("../../src/agents/index.js");

    // Today's bug: only the wrapper's own basename as a matcher, and `exec`
    // erased it from ps.
    expect(await isProcessRunningInTmux("intelas-c007", ["codex-spur-wrapper.sh"])).toBe(false);

    // The fix, exercised end to end: agentProcessMatchers (not a hand-written
    // array) derives the wrapper basename plus the canonical "codex" name from
    // the issue's real launchCommand shape, and that real output is what makes
    // isProcessRunningInTmux see the wrapper as alive. Deleting the canonical
    // name from defaultProcessMatchers must turn this assertion false.
    const wrapperLaunchCommand =
      "CODEX_HOME='/home/vershinin/.spur/session-tools/intelas-c007/codex-home' " +
      "/home/vershinin/.local/bin/codex-spur-wrapper.sh --enable hooks --model gpt-5.6-sol";
    expect(agentProcessMatchers("codex", wrapperLaunchCommand)).toEqual([
      "codex-spur-wrapper.sh",
      "codex",
    ]);
    expect(
      await isProcessRunningInTmux(
        "intelas-c007",
        agentProcessMatchers("codex", wrapperLaunchCommand),
      ),
    ).toBe(true);
  });

  it("reads a pane dead when its codex wrapper died and the orphaned native binary sits in the background", async () => {
    execFileAsyncMock.mockImplementation(async (file, args) => {
      if (file === "tmux" && args.includes("list-panes") && args.includes("-a")) {
        return { stdout: "lqcx-a1 1 1 0 2300788 /dev/pts/8", stderr: "" };
      }
      if (file === "ps") {
        return {
          stdout: [
            // `kill -9` on the `node .../codex` wrapper: zsh took the tty's
            // foreground back (tpgid == zsh's pgid) ...
            "2300788 1 2300788 2300788 pts/8 4200 -zsh",
            // ... while the native binary, reparented, kept the dead job's
            // pgid and still names "codex" on the same tty.
            "2301310 1 2301303 2300788 pts/8 512000 /home/alek/.local/lib/node_modules/@openai/codex/vendor/x86_64-unknown-linux-musl/codex/codex --enable hooks",
          ].join("\n"),
          stderr: "",
        };
      }
      throw new Error(`unexpected exec: ${file} ${args.join(" ")}`);
    });

    const { isProcessRunningInTmux } = await import("../../src/runtime-tmux.js");

    expect(await isProcessRunningInTmux("lqcx-a1", ["codex"], { fresh: true })).toBe(false);
  });

  it("reads a pane dead in the window before the shell takes the tty back from a dead codex wrapper", async () => {
    execFileAsyncMock.mockImplementation(async (file, args) => {
      if (file === "tmux" && args.includes("list-panes") && args.includes("-a")) {
        return { stdout: "lqcx-a1 1 1 0 2300788 /dev/pts/8", stderr: "" };
      }
      if (file === "ps") {
        return {
          stdout: [
            // The wrapper (pgid 2301303) is gone, but zsh has not reclaimed
            // the terminal yet: the tty's foreground group is still the job's.
            "2300788 1 2300788 2301303 pts/8 4200 -zsh",
            // The orphaned native binary keeps that pgid, so it passes the
            // foreground check, but it was reparented to init.
            "2301310 1 2301303 2301303 pts/8 512000 /home/alek/.local/lib/node_modules/@openai/codex/vendor/x86_64-unknown-linux-musl/codex/codex --enable hooks",
          ].join("\n"),
          stderr: "",
        };
      }
      throw new Error(`unexpected exec: ${file} ${args.join(" ")}`);
    });

    const { isProcessRunningInTmux } = await import("../../src/runtime-tmux.js");

    expect(await isProcessRunningInTmux("lqcx-a1", ["codex"], { fresh: true })).toBe(false);
  });

  it("reads an agent reparented to a subreaper outside the pane as dead", async () => {
    execFileAsyncMock.mockImplementation(async (file, args) => {
      if (file === "tmux" && args.includes("list-panes") && args.includes("-a")) {
        return { stdout: "lqcx-a1 1 1 0 2300788 /dev/pts/8", stderr: "" };
      }
      if (file === "ps") {
        return {
          stdout: [
            "2300788 1 2300788 2301303 pts/8 4200 -zsh",
            // A user-level subreaper (systemd --user) adopted the orphan.
            "1500 1 1500 -1 ? 9000 /usr/lib/systemd/systemd --user",
            "2301310 1500 2301303 2301303 pts/8 512000 /home/alek/.local/lib/node_modules/@openai/codex/vendor/x86_64-unknown-linux-musl/codex/codex --enable hooks",
          ].join("\n"),
          stderr: "",
        };
      }
      throw new Error(`unexpected exec: ${file} ${args.join(" ")}`);
    });

    const { isProcessRunningInTmux } = await import("../../src/runtime-tmux.js");

    expect(await isProcessRunningInTmux("lqcx-a1", ["codex"], { fresh: true })).toBe(false);
  });

  it.each([false, true])(
    "reports an owned agent outside the foreground group as unknown (paneChildFallback=%s)",
    async (paneChildFallback) => {
      execFileAsyncMock.mockImplementation(async (file, args) => {
        if (file === "tmux" && args.includes("list-panes") && args.includes("-a")) {
          return { stdout: "s 1 1 0 100 /dev/pts/1", stderr: "" };
        }
        if (file === "ps") {
          return {
            stdout: [
              "100 1 100 102 pts/1 4200 -zsh",
              "101 100 101 102 pts/1 90000 /opt/codex",
              "102 101 102 102 pts/1 2048 sleep 30",
            ].join("\n"),
            stderr: "",
          };
        }
        throw new Error(`unexpected exec: ${file} ${args.join(" ")}`);
      });

      const { isProcessRunningInTmux, probeTmuxProcessMatch } =
        await import("../../src/runtime-tmux.js");
      const diagnostic = "Agent process is outside the pane's foreground process group.";

      await expect(probeTmuxProcessMatch("s", ["codex"], { paneChildFallback })).resolves.toEqual({
        alive: false,
        matchedByName: false,
        unresponsive: false,
        diagnostic,
      });
      await expect(
        isProcessRunningInTmux("s", ["codex"], { paneChildFallback }),
      ).rejects.toMatchObject({ name: "TmuxProbeUnknownError", message: diagnostic });
    },
  );

  it("keeps a foreground named agent on another tty alive despite an earlier background match", async () => {
    execFileAsyncMock.mockImplementation(async (file, args) => {
      if (file === "tmux" && args.includes("list-panes") && args.includes("-a")) {
        return {
          stdout: ["s 1 1 0 100 /dev/pts/1", "s 0 0 0 200 /dev/pts/2"].join("\n"),
          stderr: "",
        };
      }
      if (file === "ps") {
        return {
          stdout: [
            "100 1 100 102 pts/1 4200 -zsh",
            "101 100 101 102 pts/1 90000 /opt/codex",
            "102 101 102 102 pts/1 2048 sleep 30",
            "200 1 200 201 pts/2 4200 -zsh",
            "201 200 201 201 pts/2 90000 /opt/codex",
          ].join("\n"),
          stderr: "",
        };
      }
      throw new Error(`unexpected exec: ${file} ${args.join(" ")}`);
    });

    const { probeTmuxProcessMatch } = await import("../../src/runtime-tmux.js");

    await expect(probeTmuxProcessMatch("s", ["codex"])).resolves.toEqual({
      alive: true,
      matchedByName: true,
      unresponsive: false,
    });
  });

  it("keeps reading a foreground codex alive", async () => {
    execFileAsyncMock.mockImplementation(async (file, args) => {
      if (file === "tmux" && args.includes("list-panes") && args.includes("-a")) {
        return { stdout: "lqcx-a1 1 1 0 2300788 /dev/pts/8", stderr: "" };
      }
      if (file === "ps") {
        return {
          stdout: [
            "2300788 1 2300788 2301303 pts/8 4200 -zsh",
            "2301303 2300788 2301303 2301303 pts/8 90000 node /home/alek/.local/bin/codex --enable hooks",
            "2301310 2301303 2301303 2301303 pts/8 512000 /home/alek/.local/lib/node_modules/@openai/codex/vendor/x86_64-unknown-linux-musl/codex/codex --enable hooks",
          ].join("\n"),
          stderr: "",
        };
      }
      throw new Error(`unexpected exec: ${file} ${args.join(" ")}`);
    });

    const { isProcessRunningInTmux } = await import("../../src/runtime-tmux.js");

    expect(await isProcessRunningInTmux("lqcx-a1", ["codex"], { fresh: true })).toBe(true);
  });

  it("does not let codex-code-mode-host alone satisfy the canonical codex matcher", async () => {
    execFileAsyncMock.mockImplementation(async (file, args) => {
      if (file === "tmux" && args.includes("list-panes") && args.includes("-a")) {
        return { stdout: "intelas-c007 1 1 0 2300788 /dev/pts/8", stderr: "" };
      }
      if (file === "ps") {
        return {
          stdout: [
            // codex exited, so the tty's foreground job reverted to the pane
            // shell itself: tpgid == the shell's own pgid.
            "2300788 1 2300788 2300788 pts/8 4200 -zsh",
            // Reparented to init (ppid 1) with its own leftover pgid, neither
            // of which is the pane shell's foreground pgid — the pane-child
            // fallback's fgPgid check must not resurrect it either.
            "2302772 1 2302772 2302772 pts/8 128000 /home/vershinin/.local/share/codex/versions/0.147.0/codex-code-mode-host",
          ].join("\n"),
          stderr: "",
        };
      }
      throw new Error(`unexpected exec: ${file} ${args.join(" ")}`);
    });

    const { isProcessRunningInTmux } = await import("../../src/runtime-tmux.js");

    expect(await isProcessRunningInTmux("intelas-c007", ["codex"])).toBe(false);
    expect(
      await isProcessRunningInTmux("intelas-c007", ["codex"], { paneChildFallback: true }),
    ).toBe(false);
  });

  it("reads a wrapper-exec'd codex as alive through the pane-child fallback (issue #806)", async () => {
    execFileAsyncMock.mockImplementation(async (file, args) => {
      if (file === "tmux" && args.includes("list-panes") && args.includes("-a")) {
        return { stdout: "intelas-c007 1 1 0 2300788 /dev/pts/8", stderr: "" };
      }
      if (file === "ps") {
        return {
          stdout: [
            // The wrapper-exec'd codex is the tty's foreground job: the
            // shell's own tpgid is the codex process's pgid, not the shell's.
            "2300788 1 2300788 2301303 pts/8 4200 -zsh",
            "2301303 2300788 2301303 2301303 pts/8 512000 /opt/codex-0.147.0 --model x",
          ].join("\n"),
          stderr: "",
        };
      }
      throw new Error(`unexpected exec: ${file} ${args.join(" ")}`);
    });

    const { isProcessRunningInTmux } = await import("../../src/runtime-tmux.js");

    // Name matchers alone miss the wrapper-exec'd binary.
    expect(await isProcessRunningInTmux("intelas-c007", ["codex"])).toBe(false);
    expect(
      await isProcessRunningInTmux("intelas-c007", ["codex"], { paneChildFallback: true }),
    ).toBe(true);
  });

  it("reads a wrapper-exec'd claude version binary as alive through the pane-child fallback", async () => {
    execFileAsyncMock.mockImplementation(async (file, args) => {
      if (file === "tmux" && args.includes("list-panes") && args.includes("-a")) {
        return { stdout: "intelas-c007 1 1 0 2300788 /dev/pts/8", stderr: "" };
      }
      if (file === "ps") {
        return {
          stdout: [
            "2300788 1 2300788 2301303 pts/8 4200 -zsh",
            "2301303 2300788 2301303 2301303 pts/8 512000 /home/u/.claude/versions/2.1.251 --resume",
          ].join("\n"),
          stderr: "",
        };
      }
      throw new Error(`unexpected exec: ${file} ${args.join(" ")}`);
    });

    const { isProcessRunningInTmux } = await import("../../src/runtime-tmux.js");

    expect(await isProcessRunningInTmux("intelas-c007", ["claude"])).toBe(false);
    expect(
      await isProcessRunningInTmux("intelas-c007", ["claude"], { paneChildFallback: true }),
    ).toBe(true);
  });

  it("keeps the pane-child fallback dead when the pane holds no child process", async () => {
    execFileAsyncMock.mockImplementation(async (file, args) => {
      if (file === "tmux" && args.includes("list-panes") && args.includes("-a")) {
        return { stdout: "intelas-c007 1 1 0 2300788 /dev/pts/8", stderr: "" };
      }
      if (file === "ps") {
        return { stdout: "2300788 1 2300788 2300788 pts/8 4200 -zsh", stderr: "" };
      }
      throw new Error(`unexpected exec: ${file} ${args.join(" ")}`);
    });

    const { isProcessRunningInTmux } = await import("../../src/runtime-tmux.js");

    expect(
      await isProcessRunningInTmux("intelas-c007", ["codex"], { paneChildFallback: true }),
    ).toBe(false);
  });

  it("never counts one pane pid as another pane's child", async () => {
    execFileAsyncMock.mockImplementation(async (file, args) => {
      if (file === "tmux" && args.includes("list-panes") && args.includes("-a")) {
        return {
          stdout: [
            "intelas-c007 1 1 0 2300788 /dev/pts/8",
            "intelas-c007 0 0 0 2300900 /dev/pts/9",
          ].join("\n"),
          stderr: "",
        };
      }
      if (file === "ps") {
        // 2300900's ppid IS a pane pid (2300788), but 2300900 is ITSELF also
        // a pane pid, so it must not be counted as a pane-shell child.
        return {
          stdout: [
            "2300788 1 2300788 2300788 pts/8 4200 -zsh",
            "2300900 2300788 2300900 2300900 pts/9 4200 -zsh",
          ].join("\n"),
          stderr: "",
        };
      }
      throw new Error(`unexpected exec: ${file} ${args.join(" ")}`);
    });

    const { isProcessRunningInTmux } = await import("../../src/runtime-tmux.js");

    expect(
      await isProcessRunningInTmux("intelas-c007", ["codex"], { paneChildFallback: true }),
    ).toBe(false);
  });

  it("never counts a foreign-tty row whose ppid happens to match a pane pid", async () => {
    execFileAsyncMock.mockImplementation(async (file, args) => {
      if (file === "tmux" && args.includes("list-panes") && args.includes("-a")) {
        return { stdout: "intelas-c007 1 1 0 2300788 /dev/pts/8", stderr: "" };
      }
      if (file === "ps") {
        // 9999's ppid IS a pane pid (2300788), but it sits on pts/99, a tty
        // this session's pane snapshot never reported — a different
        // session's pane, or a stale/reused pid — so it must not count as
        // this session's pane-shell child even though the ppid matches.
        return {
          stdout: [
            "2300788 1 2300788 2300788 pts/8 4200 -zsh",
            "9999 2300788 2300788 2300788 pts/99 128000 rogue-child",
          ].join("\n"),
          stderr: "",
        };
      }
      throw new Error(`unexpected exec: ${file} ${args.join(" ")}`);
    });

    const { isProcessRunningInTmux } = await import("../../src/runtime-tmux.js");

    expect(
      await isProcessRunningInTmux("intelas-c007", ["codex"], { paneChildFallback: true }),
    ).toBe(false);
  });

  it("reads DEAD when a persistent shell helper outlives the agent (issue #857 P1 repro)", async () => {
    execFileAsyncMock.mockImplementation(async (file, args) => {
      if (file === "tmux" && args.includes("list-panes") && args.includes("-a")) {
        return { stdout: "intelas-c007 1 1 0 100 /dev/pts/1", stderr: "" };
      }
      if (file === "ps") {
        return {
          stdout: [
            // The agent exited; the tty's foreground job reverted to the
            // pane shell itself.
            "100 1 100 100 pts/1 4200 -zsh",
            // A persistent shell helper (gitstatusd, a `sleep 300 &` job)
            // started before the agent exited and was never reaped: same
            // tty, direct child of the pane shell, but NOT the tty's
            // foreground process group. The old "any direct child" rule read
            // this ALIVE forever; the fgPgid rule must read it DEAD.
            "101 100 101 100 pts/1 2048 gitstatusd",
          ].join("\n"),
          stderr: "",
        };
      }
      throw new Error(`unexpected exec: ${file} ${args.join(" ")}`);
    });

    const { isProcessRunningInTmux } = await import("../../src/runtime-tmux.js");

    expect(
      await isProcessRunningInTmux("intelas-c007", ["codex"], { paneChildFallback: true }),
    ).toBe(false);
  });

  it("fails CLOSED when the pane pid's own ps row is unreadable, so a helper-only pane is not read alive", async () => {
    execFileAsyncMock.mockImplementation(async (file, args) => {
      if (file === "tmux" && args.includes("list-panes") && args.includes("-a")) {
        return { stdout: "intelas-c007 1 1 0 100 /dev/pts/1", stderr: "" };
      }
      if (file === "ps") {
        return {
          stdout: [
            // The pane pid's own row is absent from this ps snapshot, so
            // fgPgid is unresolvable for this tty: this row never reaches
            // `panePids.has(row.pid)` in the fgPgidByTty pass.
            "101 100 101 100 pts/1 2048 codex-wrapper-child",
          ].join("\n"),
          stderr: "",
        };
      }
      throw new Error(`unexpected exec: ${file} ${args.join(" ")}`);
    });

    const { isProcessRunningInTmux } = await import("../../src/runtime-tmux.js");

    expect(
      await isProcessRunningInTmux("intelas-c007", ["codex"], { paneChildFallback: true }),
    ).toBe(false);
  });

  it("fails closed on ONE tty's unresolvable foreground group without blinding a different tty's live agent in the same session", async () => {
    execFileAsyncMock.mockImplementation(async (file, args) => {
      if (file === "tmux" && args.includes("list-panes") && args.includes("-a")) {
        return {
          stdout: ["s 1 1 0 100 /dev/pts/1", "s 0 0 0 200 /dev/pts/2"].join("\n"),
          stderr: "",
        };
      }
      if (file === "ps") {
        return {
          stdout: [
            // pane A (pts/1): the pane pid's own row is absent from this ps
            // snapshot, so fgPgid is unresolvable for pts/1 — a helper child
            // alone must not read alive here.
            "101 100 101 100 pts/1 2048 codex-wrapper-child",
            // pane B (pts/2): the pane pid's own row is intact and the
            // wrapper-exec'd agent IS pts/2's foreground job.
            "200 1 200 201 pts/2 4200 -zsh",
            "201 200 201 201 pts/2 512000 /opt/codex-0.147.0 --model x",
          ].join("\n"),
          stderr: "",
        };
      }
      throw new Error(`unexpected exec: ${file} ${args.join(" ")}`);
    });

    const { isProcessRunningInTmux } = await import("../../src/runtime-tmux.js");

    expect(await isProcessRunningInTmux("s", ["codex"], { paneChildFallback: true })).toBe(true);
  });

  it("reports an unparseable process group as unknown instead of matching a -1 foreground group", async () => {
    execFileAsyncMock.mockImplementation(async (file, args) => {
      if (file === "tmux" && args.includes("list-panes") && args.includes("-a")) {
        return { stdout: "intelas-c007 1 1 0 100 /dev/pts/1", stderr: "" };
      }
      if (file === "ps") {
        return {
          stdout: [
            // The pane pid's own row parses fine but its tpgid is the
            // literal no-controlling-terminal marker (-1), not merely
            // absent.
            "100 1 100 -1 pts/1 4200 -zsh",
            // Reject this child's unparseable pgid instead of normalizing
            // it to -1 and matching the pane's foreground group.
            "101 100 abc 100 pts/1 2048 codex-wrapper-child",
          ].join("\n"),
          stderr: "",
        };
      }
      throw new Error(`unexpected exec: ${file} ${args.join(" ")}`);
    });

    const { isProcessRunningInTmux, isHistoricalPsProbeDiagnostic, probeTmuxProcessMatch } =
      await import("../../src/runtime-tmux.js");
    const diagnostic =
      "ps failed: malformed process table output (line 2/2, 7 columns, shape N N T N T N, 75 bytes, no trailing newline)";

    // Pass 1 must miss this row too, or the test would prove nothing about
    // pass 2: "codex-wrapper-child" never satisfies the "codex" matcher
    // (no `/` or whitespace boundary after "codex").
    await expect(isProcessRunningInTmux("intelas-c007", ["codex"])).rejects.toMatchObject({
      name: "TmuxProbeUnknownError",
      message: diagnostic,
    });
    await expect(
      isProcessRunningInTmux("intelas-c007", ["codex"], { paneChildFallback: true }),
    ).rejects.toMatchObject({ name: "TmuxProbeUnknownError", message: diagnostic });
    await expect(probeTmuxProcessMatch("intelas-c007", ["codex"])).resolves.toEqual({
      alive: false,
      matchedByName: false,
      unresponsive: false,
      diagnostic,
    });
    expect(isHistoricalPsProbeDiagnostic(diagnostic)).toBe(false);
  });

  it("qualifies only the two complete historical ps diagnostics", async () => {
    const { isHistoricalPsProbeDiagnostic, probeTmuxProcessMatch } =
      await import("../../src/runtime-tmux.js");
    const failed = "ps failed: Command failed: ps -eo pid,ppid,pgid,tpgid,tty,rss,args\n";
    execFileAsyncMock.mockImplementation(async (file, args) => {
      if (file === "ps") throw new Error(`Command failed: ${file} ${args.join(" ")}\n`);
      return { stdout: "s 1 1 0 100 /dev/pts/1", stderr: "" };
    });
    expect((await probeTmuxProcessMatch("s", ["codex"])).diagnostic).toBe(failed);
    expect(isHistoricalPsProbeDiagnostic(failed)).toBe(true);
    expect(isHistoricalPsProbeDiagnostic("ps failed: malformed process table output")).toBe(true);
    for (const diagnostic of [
      failed.trimEnd(),
      failed + "\n",
      failed + "stderr",
      " " + failed,
      failed.replace(" -eo ", " -e "),
      failed.replace("rss,args", "args,rss"),
      failed.replace("ps -eo", "other -eo"),
      "ps failed: permission denied",
      "ps failed: malformed process table output extra",
      "Resource readout " + failed,
    ])
      expect(isHistoricalPsProbeDiagnostic(diagnostic)).toBe(false);
  });

  function installPsTable(stdout: string): void {
    execFileAsyncMock.mockImplementation(async (file, args) => {
      if (file === "tmux" && args.includes("list-panes") && args.includes("-a")) {
        return { stdout: "intelas-c007 1 1 0 100 /dev/pts/1", stderr: "" };
      }
      if (file === "ps") {
        return { stdout, stderr: "" };
      }
      throw new Error(`unexpected exec: ${file} ${args.join(" ")}`);
    });
  }

  it("T4: a truncated final ps line fails the whole snapshot with a redacted shape diagnostic", async () => {
    const table =
      "100 1 100 100 pts/1 4200 -zsh\n101 100 100 100 pts/1 2048 codex SECRET-ARG\n4123 1 41";
    installPsTable(table);
    const { isProcessRunningInTmux } = await import("../../src/runtime-tmux.js");

    const error = await isProcessRunningInTmux("intelas-c007", ["codex"]).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(table.length).toBe(83);
    expect(message).toBe(
      "ps failed: malformed process table output (line 3/3, 3 columns, shape N N N, 83 bytes, no trailing newline)",
    );
    expect(message).not.toContain("SECRET-ARG");
    expect(message).not.toContain("codex");
  });

  it("T5: a non-numeric id column fails the whole snapshot with shape only", async () => {
    installPsTable("100 1 100 100 pts/1 4200 -zsh\n101 100 abc 100 pts/1 2048 SECRET-ARG\n");
    const { isProcessRunningInTmux } = await import("../../src/runtime-tmux.js");

    const error = await isProcessRunningInTmux("intelas-c007", ["codex"]).catch((e: unknown) => e);

    const message = (error as Error).message;
    expect(message).toContain("line 2/3, 7 columns, shape N N T N T N");
    expect(message).toContain(", trailing newline)");
    expect(message).not.toContain("abc");
    expect(message).not.toContain("SECRET-ARG");
  });

  it("T6: real procps row shapes parse without a diagnostic", async () => {
    installPsTable(
      [
        "100 1 100 100 pts/1 4200 -zsh",
        "102 100 100 100 pts/1 0 [codex] <defunct>",
        "103 100 100 100 pts/1 1540 ?",
        "104 100 100 100 pts/1 1544  ",
        "2 0 0 -1 ? 0 [kthreadd]",
      ].join("\n"),
    );
    const { probeTmuxProcessMatch } = await import("../../src/runtime-tmux.js");

    await expect(probeTmuxProcessMatch("intelas-c007", ["codex"])).resolves.toEqual({
      alive: false,
      matchedByName: false,
      unresponsive: false,
    });
  });

  it.each([
    ["empty stdout", ""],
    ["header-only", "    PID    PPID    PGID   TPGID TT          RSS COMMAND\n"],
  ])("T7: %s fails closed as unknown, never as an empty healthy table", async (_label, stdout) => {
    installPsTable(stdout);
    const { isProcessRunningInTmux, probeTmuxProcessMatch } =
      await import("../../src/runtime-tmux.js");

    await expect(isProcessRunningInTmux("intelas-c007", ["codex"])).rejects.toMatchObject({
      name: "TmuxProbeUnknownError",
      message: expect.stringContaining("malformed process table output (no data rows"),
    });
    await expect(probeTmuxProcessMatch("intelas-c007", ["codex"])).resolves.toMatchObject({
      alive: false,
      diagnostic: expect.stringContaining("ps failed: malformed process table output"),
    });
  });
});
