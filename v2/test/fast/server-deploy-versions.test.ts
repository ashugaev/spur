import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { __resetReleasesCacheForTest } from "../../src/releases-cache.js";
import { startServer, type StartedServer } from "../../src/server.js";
import { getVersion } from "../../src/version.js";
import { startOnFreePort } from "../helpers/common.js";

interface DeployVersionsResponse {
  current: string;
  available: Array<{ tag: string; publishedAt: string }>;
  autoUpdate: boolean;
  stale?: boolean;
  registryError?: string;
  updateFailure?: { version: string; failureKind: string; initiator: string };
}

function isDeployVersionsResponse(value: unknown): value is DeployVersionsResponse {
  if (typeof value !== "object" || value === null) return false;
  const v = value as { current?: unknown; available?: unknown; autoUpdate?: unknown };
  return (
    typeof v.current === "string" && Array.isArray(v.available) && typeof v.autoUpdate === "boolean"
  );
}

// Boots a daemon on a fresh port, retrying through startOnFreePort when the
// picked port is taken before listen. beforeStart seeds dataDir per attempt.
// configPort and onStartError exist for the stolen-port regression only.
async function startInstance(
  options: {
    autoUpdate?: boolean;
    beforeStart?: (port: number, dataDir: string) => Promise<void>;
    configPort?: (pickedPort: number) => number;
    onStartError?: (error: unknown) => void;
  } = {},
): Promise<{ server: StartedServer; port: number; dataDir: string }> {
  let dataDir = "";
  const { server, port } = await startOnFreePort(
    async (_port, configPath) => {
      try {
        return await startServer(configPath, { info: () => undefined, warn: () => undefined });
      } catch (error) {
        options.onStartError?.(error);
        throw error;
      }
    },
    async (pickedPort) => {
      const port = options.configPort?.(pickedPort) ?? pickedPort;
      const instance = await setupInstance(port, options.autoUpdate);
      dataDir = instance.dataDir;
      await options.beforeStart?.(port, dataDir);
      return instance.configPath;
    },
  );
  return { server, port, dataDir };
}

async function setupInstance(
  port: number,
  autoUpdate?: boolean,
): Promise<{ configPath: string; dataDir: string }> {
  const root = await mkdtemp(join(tmpdir(), "spur-deploy-versions-"));
  const repoDir = join(root, "repo");
  const dataDir = join(root, "data");
  const worktreeDir = join(root, "worktrees");
  await mkdir(repoDir, { recursive: true });
  const configPath = join(root, "spur.yaml");
  await writeFile(
    configPath,
    [
      "server:",
      "  host: 127.0.0.1",
      `  port: ${port}`,
      `dataDir: ${dataDir}`,
      `worktreeDir: ${worktreeDir}`,
      ...(autoUpdate === undefined ? [] : [`autoUpdate: ${autoUpdate}`]),
      "projects:",
      "  demo:",
      `    path: ${repoDir}`,
    ].join("\n"),
    "utf8",
  );
  return { configPath, dataDir };
}

describe("GET /deploy/versions", () => {
  let fetchSpy: Mock<typeof fetch>;
  let originalFetch: typeof fetch;

  beforeEach(() => {
    __resetReleasesCacheForTest();
    originalFetch = globalThis.fetch;
    fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("returns current version and sorted available releases", async () => {
    const registryDoc = {
      versions: { "0.1.0": {}, "0.2.0": {}, "1.0.0-beta.1": {} },
      time: {
        "0.1.0": "2026-01-01T00:00:00.000Z",
        "0.2.0": "2026-02-01T00:00:00.000Z",
        "1.0.0-beta.1": "2026-03-01T00:00:00.000Z",
      },
    };
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify(registryDoc), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const { server, port } = await startInstance();

    try {
      // Use the real network fetch to talk to the local daemon by temporarily
      // restoring it. The daemon's own /deploy/versions call already happened
      // in-process and was mocked above.
      const realFetch = originalFetch.bind(globalThis);
      const response = await realFetch(`http://127.0.0.1:${port}/deploy/versions`);
      expect(response.status).toBe(200);
      const body: unknown = await response.json();
      expect(isDeployVersionsResponse(body)).toBe(true);
      if (!isDeployVersionsResponse(body)) throw new Error("unreachable");
      expect(typeof body.current).toBe("string");
      expect(body.available.map((entry) => entry.tag)).toEqual(["0.2.0", "0.1.0"]);
      expect(body.autoUpdate).toBe(false);
    } finally {
      await server.stop();
    }
  });

  it("carries autoUpdate: true when the config sets the key", async () => {
    const registryDoc = {
      versions: { "0.1.0": {} },
      time: { "0.1.0": "2026-01-01T00:00:00.000Z" },
    };
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify(registryDoc), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const { server, port } = await startInstance({ autoUpdate: true });

    try {
      const realFetch = originalFetch.bind(globalThis);
      const response = await realFetch(`http://127.0.0.1:${port}/deploy/versions`);
      expect(response.status).toBe(200);
      const body: unknown = await response.json();
      expect(isDeployVersionsResponse(body)).toBe(true);
      if (!isDeployVersionsResponse(body)) throw new Error("unreachable");
      expect(body.autoUpdate).toBe(true);
    } finally {
      await server.stop();
    }
  });

  it("returns 200 with empty available and registryError on registry failure", async () => {
    fetchSpy.mockRejectedValueOnce(new Error("network down"));

    const { server, port } = await startInstance();

    try {
      const realFetch = originalFetch.bind(globalThis);
      const response = await realFetch(`http://127.0.0.1:${port}/deploy/versions`);
      expect(response.status).toBe(200);
      const body: unknown = await response.json();
      expect(isDeployVersionsResponse(body)).toBe(true);
      if (!isDeployVersionsResponse(body)) throw new Error("unreachable");
      expect(body.available).toEqual([]);
      expect(body.registryError).toBe("network down");
    } finally {
      await server.stop();
    }
  });

  it("boots on a fresh port when the picked port is taken before listen", async () => {
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ versions: {}, time: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    // An owned listener holds an OS-assigned port for the whole test, and the
    // first attempt's config binds it: the CI case of a port taken before listen.
    const squatter: Server = createServer();
    await new Promise<void>((resolve, reject) => {
      squatter.once("error", reject);
      squatter.listen(0, "127.0.0.1", () => {
        squatter.off("error", reject);
        resolve();
      });
    });
    const address = squatter.address();
    if (!address || typeof address === "string") throw new Error("squatter has no port");
    const squattedPort = address.port;
    const configPorts: number[] = [];
    const startErrors: unknown[] = [];
    try {
      const { server, port } = await startInstance({
        configPort: (pickedPort) => {
          const configPort = configPorts.length === 0 ? squattedPort : pickedPort;
          configPorts.push(configPort);
          return configPort;
        },
        onStartError: (error) => startErrors.push(error),
      });
      try {
        expect(configPorts[0]).toBe(squattedPort);
        expect(startErrors[0]).toMatchObject({ code: "EADDRINUSE" });
        expect(configPorts.length).toBe(startErrors.length + 1);
        expect(port).toBe(configPorts.at(-1));
        expect(port).not.toBe(squattedPort);
        const realFetch = originalFetch.bind(globalThis);
        const response = await realFetch(`http://127.0.0.1:${port}/deploy/versions`);
        expect(response.status).toBe(200);
        const body: unknown = await response.json();
        expect(isDeployVersionsResponse(body)).toBe(true);
      } finally {
        await server.stop();
      }
    } finally {
      if (squatter.listening) {
        await new Promise<void>((resolve) => squatter.close(() => resolve()));
      }
    }
  });

  describe("updateFailure", () => {
    // Terminal records differ only in the two fields the notice is derived
    // from, so one seeded record per row is the whole input.
    const TERMINAL = {
      version: "0.67.2",
      pid: 4242,
      startedAt: "2026-08-24T15:17:00Z",
      finishedAt: "2026-08-24T15:17:02Z",
      exitCode: 1,
      initiator: "auto",
    } as const;

    async function readVersions(record: unknown): Promise<DeployVersionsResponse> {
      fetchSpy.mockResolvedValueOnce(
        new Response(JSON.stringify({ versions: {}, time: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
      const { server, port } = await startInstance({
        beforeStart: async (_port, dataDir) => {
          await mkdir(dataDir, { recursive: true });
          if (record !== null) {
            await writeFile(
              join(dataDir, "deploy-switch.json"),
              `${JSON.stringify(record)}\n`,
              "utf8",
            );
          }
        },
      });
      try {
        const realFetch = originalFetch.bind(globalThis);
        const response = await realFetch(`http://127.0.0.1:${port}/deploy/versions`);
        expect(response.status).toBe(200);
        const body: unknown = await response.json();
        if (!isDeployVersionsResponse(body)) throw new Error("unexpected versions payload");
        return body;
      } finally {
        await server.stop();
      }
    }

    it("names the version and kind for a rolled-back record", async () => {
      const body = await readVersions({ ...TERMINAL, phase: "failed", failureKind: "rolled_back" });

      expect(body.updateFailure).toEqual({
        version: "0.67.2",
        failureKind: "rolled_back",
        initiator: "auto",
      });
    });

    it("names the version and kind for an unhealthy install that was not rolled back", async () => {
      const body = await readVersions({
        ...TERMINAL,
        phase: "failed",
        failureKind: "install_unhealthy",
      });

      expect(body.updateFailure).toEqual({
        version: "0.67.2",
        failureKind: "install_unhealthy",
        initiator: "auto",
      });
    });

    it("carries the initiator, so the UI can tell a disarm from a manual rollback", async () => {
      const body = await readVersions({
        ...TERMINAL,
        initiator: "manual",
        phase: "failed",
        failureKind: "rolled_back",
      });

      expect(body.updateFailure).toEqual({
        version: "0.67.2",
        failureKind: "rolled_back",
        initiator: "manual",
      });
    });

    it("stays absent for a failure the tick will retry, a success, and no record at all", async () => {
      const retryable = await readVersions({
        ...TERMINAL,
        phase: "failed",
        failureKind: "install_failed",
      });
      const noKind = await readVersions({ ...TERMINAL, phase: "failed" });
      const succeeded = await readVersions({ ...TERMINAL, phase: "succeeded", exitCode: 0 });
      const absent = await readVersions(null);

      expect(retryable.updateFailure).toBeUndefined();
      expect(noKind.updateFailure).toBeUndefined();
      expect(succeeded.updateFailure).toBeUndefined();
      expect(absent.updateFailure).toBeUndefined();
    });

    it("names the version and kind for an interrupted, unattributed run", async () => {
      const body = await readVersions({
        ...TERMINAL,
        phase: "failed",
        failureKind: "interrupted_unknown",
      });

      expect(body.updateFailure).toEqual({
        version: "0.67.2",
        failureKind: "interrupted_unknown",
        initiator: "auto",
      });
    });

    it("raises restart_skipped for a succeeded install newer than the running version", async () => {
      const body = await readVersions({
        ...TERMINAL,
        phase: "succeeded",
        exitCode: 0,
        outcome: "restart_skipped",
      });

      expect(body.updateFailure).toEqual({
        version: "0.67.2",
        failureKind: "restart_skipped",
        initiator: "auto",
      });
    });

    it("stays absent for restart_skipped once the running version matches", async () => {
      const body = await readVersions({
        ...TERMINAL,
        version: getVersion(),
        phase: "succeeded",
        exitCode: 0,
        outcome: "restart_skipped",
      });

      expect(body.updateFailure).toBeUndefined();
    });

    it("stays absent while a switch is running, and the GET writes nothing", async () => {
      fetchSpy.mockResolvedValueOnce(
        new Response(JSON.stringify({ versions: {}, time: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
      // A dead process identity: `reconcileDeploySwitchState` would rewrite
      // this to `failed` on read, so an unchanged file proves the route reads
      // and never reconciles.
      const running = {
        phase: "running",
        version: "0.67.2",
        pid: 4242,
        processStartTime: "1",
        startedAt: "2026-08-24T15:17:00Z",
        initiator: "auto",
      };
      const onDisk = `${JSON.stringify(running)}\n`;
      const { server, port, dataDir } = await startInstance({
        beforeStart: async (_port, dir) => {
          await mkdir(dir, { recursive: true });
          await writeFile(join(dir, "deploy-switch.json"), onDisk, "utf8");
        },
      });
      const statePath = join(dataDir, "deploy-switch.json");
      try {
        const realFetch = originalFetch.bind(globalThis);
        const response = await realFetch(`http://127.0.0.1:${port}/deploy/versions`);
        const body: unknown = await response.json();
        if (!isDeployVersionsResponse(body)) throw new Error("unexpected versions payload");
        expect(body.updateFailure).toBeUndefined();
        expect(await readFile(statePath, "utf8")).toBe(onDisk);
      } finally {
        await server.stop();
      }
    });
  });
});
