import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProbeResult, ProbeTarget, UnitState } from "../../src/update-health.js";
import { waitForNpmReadiness } from "../../src/update.js";
import { createTempDir } from "../helpers/common.js";

const mandatoryUnits = ["daemon", "web", "mcp"] as const;
const allUnits = [...mandatoryUnits, "tunnel"] as const;
const healthy: ProbeResult = { ok: true };
const active = async (): Promise<UnitState> => "active";
const run = promisify(execFile);

function fixture(probe: (target: ProbeTarget) => Promise<ProbeResult>, unitState = active) {
  return {
    probe,
    unitState,
    readDaemonPort: () => 4310,
    readWebPort: () => 5555,
    readMcpPort: () => 4311,
    sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  };
}

afterEach(() => vi.useRealTimers());

describe("npm startup readiness", () => {
  it("accepts an immediately ready installation without checking an optional tunnel", async () => {
    const probe = vi.fn(async () => healthy);
    await waitForNpmReadiness(mandatoryUnits, () => fixture(probe));
    expect(probe.mock.calls).toHaveLength(3);
  });

  it("waits for active units whose daemon and tunnel are still warming up", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const ready = waitForNpmReadiness(allUnits, () =>
      fixture(async ({ id }) =>
        (id === "daemon" && performance.now() < 202_000) ||
        (id === "tunnel" && performance.now() < 215_000)
          ? { ok: false, reason: "http-error" }
          : healthy,
      ),
    );
    const finished = vi.fn();
    void ready.then(finished);
    await vi.advanceTimersByTimeAsync(214_999);
    expect(finished).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await ready;
    expect(finished).toHaveBeenCalledOnce();
  });

  it("names each unready unit and keeps the reason for an active stale daemon", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const ready = waitForNpmReadiness(
      allUnits,
      () =>
        fixture(
          async ({ id }) =>
            id === "daemon"
              ? { ok: false, reason: "identity-mismatch" }
              : id === "tunnel"
                ? { ok: false, reason: "http-error" }
                : healthy,
          async (unit?: string) => (unit === "spur-mcp-tunnel.service" ? "failed" : "active"),
        ),
      3_000,
    );
    const failed = expect(ready).rejects.toThrow(
      /^required units not ready after 3s:\nspur-daemon.service: ActiveState=active, readiness=identity-mismatch;[^\n]+\nspur-mcp-tunnel.service: ActiveState=failed, readiness=http-error;/,
    );
    await vi.advanceTimersByTimeAsync(3_000);
    await failed;
  });

  it("keeps completed observations from a round with a pending probe", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const ready = waitForNpmReadiness(
      mandatoryUnits,
      () =>
        fixture(
          async ({ id }) => {
            if (performance.now() < 1_000) {
              return id === "mcp" ? { ok: false, reason: "connection-refused" } : healthy;
            }
            if (id === "web") return { ok: false, reason: "http-error" };
            if (id === "daemon") await new Promise<void>((resolve) => setTimeout(resolve, 1_000));
            return healthy;
          },
          async (unit?: string) =>
            unit === "spur-daemon.service" && performance.now() >= 1_000 ? "activating" : "active",
        ),
      1_500,
    );
    const failed = expect(ready).rejects.toThrow(
      /^required units not ready after 1.5s:\nspur-daemon.service: ActiveState=activating, readiness=pending;[^\n]+\nspur-web.service: ActiveState=active, readiness=http-error;[^\n]+$/,
    );
    await vi.advanceTimersByTimeAsync(1_500);
    await failed;
    await vi.advanceTimersByTimeAsync(500);
  });

  it("rejects an overdue ready sample and aborts its queries", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    let probeSignal: AbortSignal | undefined;
    const ready = waitForNpmReadiness(
      ["daemon"],
      (signal) => {
        probeSignal = signal;
        return fixture(async () => {
          await new Promise<void>((resolve) => setTimeout(resolve, 1_200));
          return healthy;
        });
      },
      1_000,
    );
    const failed = expect(ready).rejects.toThrow(
      "spur-daemon.service: ActiveState=active, readiness=pending;",
    );
    await vi.advanceTimersByTimeAsync(1_000);
    await failed;
    expect(probeSignal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
  });

  it("exits at the readiness deadline with HTTP and systemctl work in progress", async () => {
    const home = await createTempDir("spur-npm-readiness-");
    try {
      const xdg = join(home, "config");
      const unitDir = join(xdg, "systemd", "user");
      const bin = join(home, "bin");
      const config = join(home, "spur.yaml");
      mkdirSync(unitDir, { recursive: true });
      mkdirSync(bin);
      writeFileSync(join(unitDir, "spur-daemon.service"), "");
      writeFileSync(config, "{}\n");
      writeFileSync(
        join(bin, "systemctl"),
        `#!/bin/sh
if [ "$1" != "--user" ]; then exit 1; fi
if [ -e "$HOME/first-sample" ]; then
  echo "$$" > "$HOME/systemctl.pid"
  exec /bin/sleep 20
fi
echo active
touch "$HOME/first-sample"
`,
        { mode: 0o755 },
      );
      const source = new URL("../../src/", import.meta.url).href;
      const loader = `
        export function resolve(specifier, context, next) {
          if (specifier.startsWith(".") && specifier.endsWith(".js") &&
              context.parentURL?.startsWith(${JSON.stringify(source)})) {
            return next(specifier.slice(0, -3) + ".ts", context);
          }
          return next(specifier, context);
        }
      `;
      const command = run(
        process.execPath,
        [
          "--experimental-transform-types",
          "--input-type=module",
          "--eval",
          `
          import { register } from "node:module";
          register(${JSON.stringify(`data:text/javascript,${encodeURIComponent(loader)}`)}, import.meta.url);
          const { runNpmReadiness } = await import(${JSON.stringify(`${source}update.ts`)});
          let first = true;
          globalThis.fetch = async () => {
            if (first) {
              first = false;
              return new Response(null, { status: 503 });
            }
            await new Promise(resolve => setTimeout(resolve, 15_000));
            return new Response(null, { status: 200 });
          };
          console.log("starting readiness");
          await runNpmReadiness(process.argv[1], process.argv[2], ["spur-web.service"], 1_800);
          `,
          join(home, "dist", "cli.js"),
          config,
        ],
        {
          env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, XDG_CONFIG_HOME: xdg },
          timeout: 24_000,
          killSignal: "SIGKILL",
        },
      );
      const failure = expect(command).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining(
          "spur-web.service: ActiveState=active, readiness=pending, last probe=http-error;",
        ),
      });
      const stdout = command.child.stdout;
      if (!stdout) throw new Error("Missing readiness process stdout");
      const started = await Promise.race([
        once(stdout, "data").then(() => performance.now()),
        failure.then(() => {
          throw new Error("Readiness process exited before starting");
        }),
      ]);
      await failure;
      expect(performance.now() - started).toBeLessThan(5_000);
      const pid = readFileSync(join(home, "systemctl.pid"), "utf8").trim();
      await vi.waitFor(() => {
        // A killed child may briefly remain as a zombie while init reaps it.
        let state = "";
        try {
          state = readFileSync(`/proc/${pid}/stat`, "utf8");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        expect(state === "" || state.includes(") Z ")).toBe(true);
      });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
