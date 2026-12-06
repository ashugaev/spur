// Proves the set-based exit net in test/helpers/runtime.ts actually kills
// EVERY socket a run armed, not just the first — the bug the prior design
// had (a single `process.once("exit")` registered once, capturing only the
// first-registered socket by closure; every later context in the same file
// got no net at all). Runs the fixture in its own isolated vitest process
// (same idiom as temp-dir-safety-net.test.ts) because the fixture's own exit
// is the thing under test — there is no in-process position from which a
// single vitest file can observe its own exit-time cleanup.
//
// Mutation check M8: reverting setActiveTmuxSocketName to the single-socket
// capture (re-adding tmuxBootstrapCleanupRegistered + the
// `const socketName = activeTmuxSocketName` closure) leaves the SECOND
// socket alive after this test's fixture exits.
import { execFile, type ChildProcess } from "node:child_process";
import { lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { isTmuxAvailable } from "../helpers/runtime.js";

const execFileAsync = promisify(execFile);
const tmuxOk = await isTmuxAvailable();

type FailureDetails = {
  code: number | string | undefined;
  killed: boolean | undefined;
  signal: string | null | undefined;
  name: string;
  message: string;
  cause: { name: string; message: string } | undefined;
};
type CommandResult =
  | { ok: true; stdout: string | undefined; stderr: string | undefined }
  | {
      ok: false;
      stdout: string | undefined;
      stderr: string | undefined;
      error: unknown;
      details: FailureDetails | undefined;
    };
type EndpointState = "LIVE" | "UNAVAILABLE" | "CLEANUP_COMPLETED" | "UNKNOWN";
type ObservedCommand = {
  child: ChildProcess;
  argv: string[];
  deadline: number;
  signal: AbortSignal | undefined;
  cancellationRequested: boolean;
  errorEvent: Error | undefined;
  settled: boolean;
  settledAt: number | undefined;
  result: CommandResult | undefined;
  completion: Promise<CommandResult>;
};

describe.skipIf(!tmuxOk)("tmux exit net (abnormal-exit safety)", () => {
  it("kills both sockets a run armed once the process exits, not just the first", async () => {
    const startedAt = Date.now();
    const deadline = startedAt + 55_000;
    const uid = process.getuid?.();
    if (uid === undefined) throw new Error("Private tmux sockets require a POSIX uid");
    const vitestBin = join(process.cwd(), "node_modules", ".bin", "vitest");
    const markerDir = mkdtempSync(join(tmpdir(), "spur-tmux-exit-net-marker-"));
    const sockets: [string, string] = [
      `spur-fixture-a-${process.pid}`,
      `spur-fixture-b-${process.pid}`,
    ];
    const socketPaths: [string, string] = [
      join(markerDir, `tmux-${uid}`, sockets[0]),
      join(markerDir, `tmux-${uid}`, sockets[1]),
    ];
    const env = {
      ...process.env,
      TMUX_TMPDIR: markerDir,
      TMUX_EXIT_NET_SOCKET_A: sockets[0],
      TMUX_EXIT_NET_SOCKET_B: sockets[1],
    };
    let teardownStarted = false;
    let normalCompletion = false;
    let fixtureCancellationRequested = false;
    let unknownEver = false;
    let originalSafetySucceeded = false;
    let originalA: ReturnType<typeof endpointRecord> | undefined;
    let originalB: ReturnType<typeof endpointRecord> | undefined;
    let originalFailure: Error | undefined;
    let cleanupFailure: Error | undefined;
    let fixtureRun: ObservedCommand | undefined;
    let probeA: ObservedCommand | undefined;
    let probeB: ObservedCommand | undefined;
    let cleanupA: ObservedCommand | undefined;
    let cleanupB: ObservedCommand | undefined;
    let pendingPoll: Promise<boolean> | undefined;
    let rootIdentity: ReturnType<typeof readRootIdentity> = undefined;

    function readRootIdentity() {
      try {
        const metadata = lstatSync(markerDir);
        if (!metadata.isDirectory() || metadata.isSymbolicLink()) return undefined;
        return {
          literal: markerDir,
          canonical: realpathSync(markerDir),
          device: metadata.dev,
          inode: metadata.ino,
          uid: metadata.uid,
          gid: metadata.gid,
          mode: metadata.mode,
        };
      } catch {
        return undefined;
      }
    }

    function failedResult(error: unknown): CommandResult {
      const stdout = error instanceof Error && "stdout" in error ? error.stdout : undefined;
      const stderr = error instanceof Error && "stderr" in error ? error.stderr : undefined;
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      const killed = error instanceof Error && "killed" in error ? error.killed : undefined;
      const signal = error instanceof Error && "signal" in error ? error.signal : undefined;
      return {
        ok: false,
        stdout: typeof stdout === "string" ? stdout : undefined,
        stderr: typeof stderr === "string" ? stderr : undefined,
        error,
        details:
          error instanceof Error
            ? {
                code: typeof code === "number" || typeof code === "string" ? code : undefined,
                killed: typeof killed === "boolean" ? killed : undefined,
                signal: signal === null || typeof signal === "string" ? signal : undefined,
                name: error.name,
                message: error.message,
                cause:
                  error.cause instanceof Error
                    ? { name: error.cause.name, message: error.cause.message }
                    : undefined,
              }
            : undefined,
      };
    }

    function observe(
      command: ReturnType<typeof execFileAsync>,
      argv: string[],
      commandDeadline: number,
      signal?: AbortSignal,
    ): ObservedCommand {
      let errorEvent: Error | undefined;
      const closed = new Promise<void>((resolve) => {
        command.child.once("close", () => resolve());
        command.child.once("error", (error: Error) => {
          errorEvent = error;
        });
      });
      const result = command.then<CommandResult, CommandResult>(
        (output) =>
          errorEvent === undefined
            ? {
                ok: true,
                stdout: typeof output.stdout === "string" ? output.stdout : undefined,
                stderr: typeof output.stderr === "string" ? output.stderr : undefined,
              }
            : failedResult(errorEvent),
        failedResult,
      );
      const observed: ObservedCommand = {
        child: command.child,
        argv,
        deadline: commandDeadline,
        signal,
        cancellationRequested: false,
        errorEvent: undefined,
        settled: false,
        settledAt: undefined,
        result: undefined,
        completion: Promise.all([result, closed]).then(([outcome]) => {
          observed.settled = true;
          observed.settledAt = Date.now();
          observed.errorEvent = errorEvent;
          observed.result = outcome;
          return outcome;
        }),
      };
      return observed;
    }

    async function settleBy<T>(completion: Promise<T>, until: number): Promise<T | undefined> {
      const remaining = until - Date.now();
      if (remaining <= 0) return undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          completion,
          new Promise<undefined>((resolve) => {
            timer = setTimeout(resolve, remaining, undefined);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }

    function cancel(command: ObservedCommand | undefined, signal: NodeJS.Signals): void {
      if (
        command?.child.pid !== undefined &&
        command.child.exitCode === null &&
        command.child.signalCode === null
      ) {
        if (command === fixtureRun) fixtureCancellationRequested = true;
        command.cancellationRequested = true;
        command.child.kill(signal);
      }
    }

    function probe(socketPath: string, signal: AbortSignal): ObservedCommand {
      signal.throwIfAborted();
      if (teardownStarted || unknownEver)
        throw new Error("Tmux probe refused after teardown or UNKNOWN");
      const remaining = Math.min(1_000, deadline - Date.now());
      if (remaining <= 0) throw new Error("Tmux probe deadline expired");
      const args = ["-N", "-S", socketPath, "has-session"];
      const commandDeadline = Date.now() + remaining;
      return observe(
        execFileAsync("tmux", args, {
          env,
          signal,
          timeout: remaining,
          killSignal: "SIGKILL",
        }),
        ["tmux", ...args],
        commandDeadline,
        signal,
      );
    }

    function classify(
      command: ObservedCommand | undefined,
      socketPath: string,
      success: "LIVE" | "CLEANUP_COMPLETED",
    ): EndpointState {
      if (
        !command ||
        !command.settled ||
        command.settledAt === undefined ||
        command.settledAt > command.deadline ||
        command.cancellationRequested ||
        command.signal?.aborted ||
        command.child.killed ||
        command.errorEvent ||
        command.child.signalCode !== null
      )
        return "UNKNOWN";
      const result = command.result;
      if (!result || result.stdout === undefined || result.stderr === undefined) return "UNKNOWN";
      if (result.ok && command.child.exitCode === 0) return success;
      if (
        !result.ok &&
        result.details &&
        command.child.exitCode === 1 &&
        result.details.code === 1 &&
        result.details.killed === false &&
        result.details.signal === null &&
        result.details.name !== "AbortError" &&
        result.stdout === "" &&
        result.stderr === `no server running on ${socketPath}\n`
      )
        return "UNAVAILABLE";
      return "UNKNOWN";
    }

    function endpointRecord(
      endpoint: "A" | "B",
      socketPath: string,
      command: ObservedCommand | undefined,
      phase: "original" | "fallback",
    ) {
      const result = command?.result;
      const details = result && !result.ok ? result.details : undefined;
      const classification = classify(
        command,
        socketPath,
        phase === "original" ? "LIVE" : "CLEANUP_COMPLETED",
      );
      if (classification === "UNKNOWN") unknownEver = true;
      return {
        phase,
        endpoint,
        path: socketPath,
        classification,
        lifecycle: !command ? "NOT_STARTED" : !command.settled ? "UNSETTLED" : "SETTLED",
        argv: command?.argv ?? null,
        exitCode: command?.child.exitCode ?? null,
        signalCode: command?.child.signalCode ?? null,
        settled: command?.settled ?? false,
        cancellationRequested: command?.cancellationRequested ?? false,
        aborted: command?.signal?.aborted ?? false,
        killed: command?.child.killed ?? false,
        expired: command?.settledAt === undefined || command.settledAt > command.deadline,
        errorEvent: command?.errorEvent
          ? { name: command.errorEvent.name, message: command.errorEvent.message }
          : null,
        stdout: result?.stdout ?? null,
        stderr: result?.stderr ?? null,
        error: details ?? null,
      };
    }

    function recordPair(
      commandA: ObservedCommand | undefined,
      commandB: ObservedCommand | undefined,
    ) {
      originalA = endpointRecord("A", socketPaths[0], commandA, "original");
      originalB = endpointRecord("B", socketPaths[1], commandB, "original");
      process.stdout.write(`TMUX_EXIT_NET_EVIDENCE ${JSON.stringify(originalA)}\n`);
      process.stdout.write(`TMUX_EXIT_NET_EVIDENCE ${JSON.stringify(originalB)}\n`);
    }

    try {
      rootIdentity = readRootIdentity();
      if (
        !rootIdentity ||
        rootIdentity.canonical !== markerDir ||
        rootIdentity.uid !== uid ||
        (rootIdentity.mode & 0o777) !== 0o700
      ) {
        throw new Error("New tmux root identity is not qualified");
      }
      for (const path of socketPaths) {
        if (Buffer.byteLength(path) > 107)
          throw new Error("Private tmux socket path exceeds 107 bytes");
      }
      const runAllowance = startedAt + 40_000 - Date.now();
      if (runAllowance <= 0) throw new Error("Fixture CLI start deadline expired");
      const fixtureArgs = [
        "run",
        "--config",
        "vitest.fixture.config.ts",
        "test/fast/tmux-exit-net.fixture.test.ts",
      ];
      fixtureRun = observe(
        execFileAsync(vitestBin, fixtureArgs, {
          cwd: process.cwd(),
          env,
          timeout: runAllowance,
          killSignal: "SIGTERM",
        }),
        [vitestBin, ...fixtureArgs],
        startedAt + 40_000,
      );
      const result = await settleBy(fixtureRun.completion, startedAt + 40_000);
      if (result === undefined) throw new Error("Fixture CLI did not settle before its deadline");
      if (!result.ok) throw result.error;
      expect(fixtureRun.child.exitCode).toBe(0);
      expect(fixtureRun.child.signalCode).toBeNull();
      if (
        fixtureCancellationRequested ||
        fixtureRun.child.killed ||
        Date.now() >= startedAt + 40_000
      ) {
        throw new Error("Canceled or expired fixture CLI cannot prove normal completion");
      }
      normalCompletion = true;
      process.stdout.write(
        `TMUX_EXIT_NET_CLI ${JSON.stringify({ exitCode: fixtureRun.child.exitCode, signalCode: fixtureRun.child.signalCode, normalCompletion, cancellationRequested: fixtureCancellationRequested, killed: fixtureRun.child.killed, stdout: result.stdout, stderr: result.stderr })}\n`,
      );

      const pollTimeout = Math.min(1_000, startedAt + 45_000 - Date.now());
      if (pollTimeout <= 0) throw new Error("Tmux observation deadline expired");
      await expect
        .poll(
          ({ signal }) => {
            signal.throwIfAborted();
            if (
              teardownStarted ||
              unknownEver ||
              (probeA && !probeA.settled) ||
              (probeB && !probeB.settled)
            ) {
              throw new Error("Previous tmux probe has not settled");
            }
            probeA = undefined;
            probeB = undefined;
            const callback = (async () => {
              try {
                const commandA = probe(socketPaths[0], signal);
                probeA = commandA;
                const commandB = probe(socketPaths[1], signal);
                probeB = commandB;
                await Promise.all([commandA.completion, commandB.completion]);
                recordPair(commandA, commandB);
                signal.throwIfAborted();
                if (unknownEver) throw new Error("Original tmux endpoint observation is UNKNOWN");
                return (
                  originalA?.classification === "UNAVAILABLE" &&
                  originalB?.classification === "UNAVAILABLE"
                );
              } catch (error) {
                unknownEver = true;
                if (
                  !originalA ||
                  !originalB ||
                  (originalA.classification !== "UNKNOWN" && originalB.classification !== "UNKNOWN")
                ) {
                  recordPair(probeA, probeB);
                }
                throw error;
              }
            })();
            pendingPoll = callback;
            void callback.then(
              () => {
                if (pendingPoll === callback) pendingPoll = undefined;
              },
              () => {
                if (pendingPoll === callback) pendingPoll = undefined;
              },
            );
            return callback;
          },
          { timeout: pollTimeout },
        )
        .toBe(true);
      originalSafetySucceeded = true;
    } catch (error) {
      unknownEver = true;
      if (error instanceof Error) originalFailure = error;
      throw error;
    } finally {
      teardownStarted = true;
      let cleanupUnknown = false;
      let fallbackQualified = true;
      if (fixtureRun && !fixtureRun.settled) {
        try {
          cancel(fixtureRun, "SIGTERM");
          const escalation = setTimeout(() => {
            try {
              cancel(fixtureRun, "SIGKILL");
            } catch {
              cleanupUnknown = true;
            }
          }, 500);
          try {
            if ((await settleBy(fixtureRun.completion, startedAt + 45_000)) === undefined)
              cleanupUnknown = true;
          } finally {
            clearTimeout(escalation);
          }
        } catch {
          cleanupUnknown = true;
        }
      }
      for (const command of [probeA, probeB]) {
        if (!command || command.settled) continue;
        try {
          cancel(command, "SIGKILL");
          if ((await settleBy(command.completion, deadline)) === undefined) cleanupUnknown = true;
        } catch {
          cleanupUnknown = true;
        }
      }
      if (pendingPoll) {
        const settled = pendingPoll.then(
          () => true,
          () => true,
        );
        if ((await settleBy(settled, deadline)) !== true) cleanupUnknown = true;
      }
      for (const [index, socketPath] of socketPaths.entries()) {
        const remaining = Math.min(1_000, deadline - Date.now());
        if (remaining <= 0) {
          cleanupUnknown = true;
          break;
        }
        try {
          const args = ["-N", "-S", socketPath, "kill-server"];
          const commandDeadline = Date.now() + remaining;
          const command = observe(
            execFileAsync("tmux", args, {
              env,
              timeout: remaining,
              killSignal: "SIGKILL",
            }),
            ["tmux", ...args],
            commandDeadline,
          );
          if (index === 0) cleanupA = command;
          else cleanupB = command;
          if ((await settleBy(command.completion, deadline)) === undefined) cleanupUnknown = true;
          const outcome = endpointRecord(index === 0 ? "A" : "B", socketPath, command, "fallback");
          process.stdout.write(`TMUX_EXIT_NET_EVIDENCE ${JSON.stringify(outcome)}\n`);
          if (
            outcome.classification !== "CLEANUP_COMPLETED" &&
            outcome.classification !== "UNAVAILABLE"
          )
            fallbackQualified = false;
        } catch {
          cleanupUnknown = true;
          fallbackQualified = false;
          unknownEver = true;
        }
      }
      const clientsSettled = [fixtureRun, probeA, probeB, cleanupA, cleanupB].every(
        (command) => !command || command.settled,
      );
      const currentRoot = readRootIdentity();
      const rootMatches =
        rootIdentity !== undefined &&
        currentRoot !== undefined &&
        rootIdentity.literal === currentRoot.literal &&
        rootIdentity.canonical === currentRoot.canonical &&
        rootIdentity.device === currentRoot.device &&
        rootIdentity.inode === currentRoot.inode &&
        rootIdentity.uid === currentRoot.uid &&
        rootIdentity.gid === currentRoot.gid &&
        rootIdentity.mode === currentRoot.mode;
      if (!rootMatches || cleanupUnknown || !clientsSettled || pendingPoll) unknownEver = true;
      const deletionEligible =
        originalSafetySucceeded &&
        originalA?.classification === "UNAVAILABLE" &&
        originalB?.classification === "UNAVAILABLE" &&
        !unknownEver &&
        fallbackQualified &&
        rootMatches &&
        normalCompletion &&
        clientsSettled &&
        !pendingPoll &&
        !cleanupUnknown;
      process.stdout.write(
        `TMUX_EXIT_NET_CLEANUP ${JSON.stringify({ originalSafetySucceeded, originalA, originalB, unknownEver, fallbackQualified, normalCompletion, clientsSettled, pendingCallback: pendingPoll !== undefined, rootIdentity, currentRoot, rootMatches, deletionEligible })}\n`,
      );
      if (deletionEligible) {
        rmSync(markerDir, { recursive: true, force: true });
        process.stdout.write(
          `TMUX_EXIT_NET_ROOT_REMOVED ${JSON.stringify({ path: markerDir, rootIdentity })}\n`,
        );
      } else {
        const detail = `Tmux cleanup UNKNOWN; retained ${markerDir}; sockets ${sockets.join(", ")}`;
        cleanupFailure = new Error(detail);
        if (originalFailure) originalFailure.message += `\n${detail}`;
      }
    }
    if (cleanupFailure) throw cleanupFailure;
  }, 60_000);
});
