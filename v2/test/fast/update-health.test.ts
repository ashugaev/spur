import { existsSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTempDir } from "../helpers/common.js";
import {
  writeInstalledInstance,
  installedInstanceReceiptPath,
} from "../../src/installed-instance.js";
import {
  makeTargets,
  parseWebUnitOptions,
  probe,
  probeInfoWith,
  probeDaemonIdentity,
  probeWith,
  resolveDaemonPort,
  resolveDaemonPortReadOnly,
  resolveWebPort,
  resolveMcpPort,
  unitMainPidWith,
  unitStateWith,
  type FetchLike,
  type JsonFetchLike,
} from "../../src/update-health.js";

const tempDirs: string[] = [];
const initialSpurConfig = process.env["SPUR_CONFIG"];

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  if (initialSpurConfig === undefined) {
    delete process.env["SPUR_CONFIG"];
  } else {
    process.env["SPUR_CONFIG"] = initialSpurConfig;
  }
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

it("resolves selected transport ports with daemon secrets absent and preserves invalid field cause", async () => {
  const dir = await createTempDir("spur-update-secret-config-");
  tempDirs.push(dir);
  const path = join(dir, "instance.yaml");
  writeFileSync(
    path,
    `server:\n  port: 43218\nmcp:\n  port: 43220\nprojects:\n  test:\n    path: ${dir}\n    sources:\n      telegram:\n        type: telegram\n        token: \${TELEGRAM_BOT_TOKEN}\n        allowedUsers: [123]\n`,
  );
  vi.stubEnv("TELEGRAM_BOT_TOKEN", undefined);
  process.env["SPUR_CONFIG"] = path;
  expect(resolveDaemonPortReadOnly()).toBe(43218);
  expect(resolveMcpPort()).toBe(43220);
  writeFileSync(path, "mcp:\n  port: wrong\n");
  expect(() => resolveDaemonPortReadOnly()).toThrow("mcp.port");
  expect(() => resolveMcpPort()).toThrow("mcp.port");
  vi.stubEnv("HOME", dir);
  delete process.env["SPUR_CONFIG"];
  writeInstalledInstance(path, dir);
  writeFileSync(installedInstanceReceiptPath(dir), '{"configPath":"relative.yaml"}', {
    mode: 0o600,
  });
  expect(() => resolveDaemonPortReadOnly()).toThrow("absolute");
  expect(() => resolveMcpPort()).toThrow("absolute");
});

describe("probeDaemonIdentity", () => {
  it.each([
    { version: "1.2.0", pid: 42, expectedPid: 42, ok: true },
    { version: "1.1.0", pid: 42, expectedPid: 42, ok: false },
    { version: "1.2.0", pid: 99, expectedPid: 42, ok: false },
    { version: "1.2.0", pid: undefined, expectedPid: 42, ok: false },
    { version: "1.2.0", pid: 42, expectedPid: undefined, ok: false },
    { version: "1.2.0", pid: 0, expectedPid: 0, ok: false },
  ])(
    "checks version=$version pid=$pid MainPID=$expectedPid",
    async ({ version, pid, expectedPid, ok }) => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(new Response(JSON.stringify({ version, pid }))),
      );
      expect(
        await probeDaemonIdentity(makeTargets({ daemon: 12345, web: 12346 }).daemon, {
          version: "1.2.0",
          pid: expectedPid,
        }),
      ).toEqual(ok ? { ok: true } : { ok: false, reason: "identity-mismatch" });
    },
  );
});

// Regression guard for the doctor read-only invariant: `spur doctor` must
// never bootstrap `~/.spur/config.yaml` (or any pinned instance config) on a
// host that has never run any Spur command before. This file never imports
// `host-install.ts`, so it cannot catch a regression there — the real guard
// for that invariant is the runtime test "doctor --json without --scaffold
// never creates spur.yaml or the global/pinned instance config on a
// never-initialized host" in `cli-lifecycle.runtime.test.ts`. This describe
// block only pins `resolveDaemonPortReadOnly`/`resolveDaemonPort`'s own
// bootstrap-vs-no-bootstrap behavior in isolation.
describe("resolveDaemonPortReadOnly vs resolveDaemonPort (read-only invariant)", () => {
  it("resolveDaemonPortReadOnly refuses a missing pinned config without creating or retargeting it", async () => {
    const dir = await createTempDir("spur-daemon-port-readonly-");
    tempDirs.push(dir);
    const configPath = join(dir, "does-not-exist.yaml");
    process.env["SPUR_CONFIG"] = configPath;

    expect(() => resolveDaemonPortReadOnly()).toThrow("configuration is missing");
    expect(existsSync(configPath)).toBe(false);
  });

  it("resolveDaemonPort does not bootstrap-create a pinned instance config that does not exist", async () => {
    const dir = await createTempDir("spur-daemon-port-write-");
    tempDirs.push(dir);
    const configPath = join(dir, "does-not-exist.yaml");
    process.env["SPUR_CONFIG"] = configPath;

    expect(() => resolveDaemonPort()).toThrow("configuration is missing");
    expect(existsSync(configPath)).toBe(false);
  });
});

describe("resolveWebPort", () => {
  it("defaults to 5555 when no PORT environment line is present", () => {
    expect(resolveWebPort("[Service]\nExecStart=/usr/bin/node server.js\n")).toBe(5555);
  });

  it("reads a single Environment=PORT line", () => {
    expect(resolveWebPort("[Service]\nEnvironment=PORT=5000\n")).toBe(5000);
  });

  it("lets the last Environment=PORT line win", () => {
    const contents = [
      "[Service]",
      "Environment=PORT=5000",
      "ExecStart=/usr/bin/node server.js",
      "Environment=PORT=6200",
    ].join("\n");
    expect(resolveWebPort(contents)).toBe(6200);
  });
});

describe("parseWebUnitOptions", () => {
  it("returns the default loopback:5555 config for a bare unit", () => {
    expect(parseWebUnitOptions("[Service]\nExecStart=/usr/bin/node server.js\n")).toEqual({
      webPort: 5555,
      exposeWeb: false,
      tailscale: false,
    });
  });

  it("derives a custom port and external exposure from the live unit", () => {
    const contents = [
      "[Service]",
      "Environment=PORT=6200",
      "Environment=WEB_HOST=0.0.0.0",
      "ExecStart=/usr/bin/node server.js",
    ].join("\n");
    expect(parseWebUnitOptions(contents)).toEqual({
      webPort: 6200,
      exposeWeb: true,
      tailscale: false,
    });
  });

  it("does not flag loopback WEB_HOST as exposed", () => {
    const contents = "[Service]\nEnvironment=PORT=6200\nEnvironment=WEB_HOST=127.0.0.1\n";
    expect(parseWebUnitOptions(contents)).toEqual({
      webPort: 6200,
      exposeWeb: false,
      tailscale: false,
    });
  });

  it("flags a comma-separated WEB_HOST as a live Tailscale bind", () => {
    const contents =
      "[Service]\nEnvironment=PORT=6200\nEnvironment=WEB_HOST=127.0.0.1,100.64.0.1\n";
    expect(parseWebUnitOptions(contents)).toEqual({
      webPort: 6200,
      exposeWeb: false,
      tailscale: true,
    });
  });

  it("recognizes a legacy pre-#573 HOSTNAME=0.0.0.0 exposure so update does not downgrade it", () => {
    const contents = [
      "[Service]",
      "Environment=PORT=6200",
      "Environment=HOSTNAME=0.0.0.0",
      "ExecStart=/usr/bin/node server.js",
    ].join("\n");
    expect(parseWebUnitOptions(contents)).toEqual({
      webPort: 6200,
      exposeWeb: true,
      tailscale: false,
    });
  });
});

describe("makeTargets", () => {
  it("builds daemon and web probe URLs from the resolved ports", () => {
    const targets = makeTargets({ daemon: 4310, web: 6200 });
    expect(targets.daemon.url).toBe("http://127.0.0.1:4310/info");
    expect(targets.web.url).toBe("http://127.0.0.1:6200/");
  });

  it("honors a non-default daemon port so a custom server.port host is probed correctly", () => {
    const targets = makeTargets({ daemon: 5310, web: 4311 });
    expect(targets.daemon.url).toBe("http://127.0.0.1:5310/info");
  });
});

describe("installer web readiness", () => {
  it.each([204, 302])(
    "rejects HTTP %s from the configured root without retrying",
    async (status) => {
      const fetch = vi.fn().mockResolvedValue(new Response(null, { status }));
      vi.stubGlobal("fetch", fetch);
      const target = makeTargets({ daemon: 4310, web: 6200 }).web;
      expect(await probe(target, true)).toEqual({ ok: false, reason: "http-error" });
      expect(fetch).toHaveBeenCalledExactlyOnceWith(
        "http://127.0.0.1:6200/",
        expect.objectContaining({ redirect: "manual" }),
      );
    },
  );

  it("accepts direct HTTP 200 and leaves routine probes on the default HTTP policy", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetch);
    const target = makeTargets({ daemon: 4310, web: 6200 }).web;
    expect(await probe(target, true)).toEqual({ ok: true });
    expect(await probe(target)).toEqual({ ok: true });
    expect(fetch).toHaveBeenLastCalledWith(target.url, { signal: expect.any(AbortSignal) });
  });
});

it("bounds stalled systemctl state and PID queries", async () => {
  const bin = await createTempDir("spur-update-systemctl-");
  tempDirs.push(bin);
  writeFileSync(join(bin, "systemctl"), "#!/bin/sh\nexec /bin/sleep 20\n", { mode: 0o755 });
  vi.stubEnv("PATH", bin);
  const scope = {
    kind: "user" as const,
    unitDir: bin,
    ctl: ["systemctl", "--user"],
    restartCmd: "systemctl --user restart",
  };
  const started = performance.now();
  await expect(
    Promise.all([
      unitStateWith(scope, "spur-daemon.service"),
      unitMainPidWith(scope, "spur-daemon.service"),
    ]),
  ).resolves.toEqual(["unknown", undefined]);
  expect(performance.now() - started).toBeLessThan(5_000);
});

describe("probeWith", () => {
  const target = { id: "daemon" as const, url: "http://127.0.0.1:4310/info" };

  it("maps a 2xx response to ok", async () => {
    const fetchLike: FetchLike = async () => ({ ok: true });
    expect(await probeWith(fetchLike, target)).toEqual({ ok: true });
  });

  it("maps a non-2xx response to http-error", async () => {
    const fetchLike: FetchLike = async () => ({ ok: false });
    expect(await probeWith(fetchLike, target)).toEqual({ ok: false, reason: "http-error" });
  });

  it("maps a thrown ECONNREFUSED to connection-refused", async () => {
    const fetchLike: FetchLike = () => {
      const error = new TypeError("fetch failed");
      (error as { cause?: unknown }).cause = { code: "ECONNREFUSED" };
      return Promise.reject(error);
    };
    expect(await probeWith(fetchLike, target)).toEqual({
      ok: false,
      reason: "connection-refused",
    });
  });

  it("maps an abort/timeout to timeout", async () => {
    const fetchLike: FetchLike = () => {
      const error = new Error("The operation was aborted");
      error.name = "TimeoutError";
      return Promise.reject(error);
    };
    expect(await probeWith(fetchLike, target)).toEqual({ ok: false, reason: "timeout" });
  });

  it("maps an arbitrary/unknown transport error to the neutral unknown bucket", async () => {
    const fetchLike: FetchLike = () => Promise.reject(new Error("socket hang up"));
    expect(await probeWith(fetchLike, target)).toEqual({ ok: false, reason: "unknown" });
  });
});

describe("probeInfoWith", () => {
  const target = { id: "daemon" as const, url: "http://127.0.0.1:4310/info" };

  it("returns the version from a well-formed JSON body", async () => {
    const fetchLike: JsonFetchLike = async () => ({
      ok: true,
      json: async () => ({ version: "1.2.3" }),
    });
    expect(await probeInfoWith(fetchLike, target)).toEqual({ ok: true, version: "1.2.3" });
  });

  it("reports http-error for a non-2xx response", async () => {
    const fetchLike: JsonFetchLike = async () => ({
      ok: false,
      json: async () => ({ version: "1.2.3" }),
    });
    expect(await probeInfoWith(fetchLike, target)).toEqual({ ok: false, reason: "http-error" });
  });

  it("reports the neutral unknown reason when the body is missing a string version field", async () => {
    const fetchLike: JsonFetchLike = async () => ({ ok: true, json: async () => ({}) });
    expect(await probeInfoWith(fetchLike, target)).toEqual({ ok: false, reason: "unknown" });
  });

  it("reports the neutral unknown reason when the body fails to parse as JSON", async () => {
    const fetchLike: JsonFetchLike = async () => ({
      ok: true,
      json: () => Promise.reject(new SyntaxError("Unexpected token")),
    });
    expect(await probeInfoWith(fetchLike, target)).toEqual({ ok: false, reason: "unknown" });
  });

  it("reports timeout on a timeout/abort", async () => {
    const fetchLike: JsonFetchLike = () => {
      const error = new Error("The operation was aborted");
      error.name = "TimeoutError";
      return Promise.reject(error);
    };
    expect(await probeInfoWith(fetchLike, target)).toEqual({ ok: false, reason: "timeout" });
  });
});
