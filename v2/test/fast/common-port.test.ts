import { readFile, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupTrackedTempDirs, createTempDir, startOnFreePort } from "../helpers/common.js";

afterEach(cleanupTrackedTempDirs);

async function listen(server: Server, port: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
}

function portOf(server: Server): number {
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing listener port");
  return address.port;
}

async function close(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

describe("startOnFreePort", () => {
  it("rebuilds config after a real bind collision and returns the bound port", async () => {
    const root = await createTempDir("spur-port-retry-");
    const configPath = join(root, "port");
    const blocker = createServer();
    const listeners: Server[] = [];
    const failures: unknown[] = [];
    const configuredPorts: number[] = [];
    try {
      await listen(blocker, 0);
      const blockedPort = portOf(blocker);
      const buildConfig = vi.fn(async (candidate: number) => {
        const port = configuredPorts.length === 0 ? blockedPort : candidate;
        configuredPorts.push(port);
        await writeFile(configPath, String(port), "utf8");
        return configPath;
      });
      const start = vi.fn(async (_port: number, path: string) => {
        const server = createServer();
        listeners.push(server);
        try {
          await listen(server, Number(await readFile(path, "utf8")));
        } catch (error) {
          failures.push(error);
          throw error;
        }
        return server;
      });

      const { server, port } = await startOnFreePort(start, buildConfig);

      const attempts = start.mock.calls.length;
      expect(attempts).toBeGreaterThanOrEqual(2);
      expect(attempts).toBeLessThanOrEqual(3);
      expect(failures).toHaveLength(attempts - 1);
      for (const failure of failures) expect(failure).toMatchObject({ code: "EADDRINUSE" });
      expect(buildConfig).toHaveBeenCalledTimes(attempts);
      expect(configuredPorts).toHaveLength(attempts);
      expect(configuredPorts[0]).toBe(blockedPort);
      expect(configuredPorts.at(-1)).toBe(port);
      expect(port).not.toBe(blockedPort);
      expect(Number(await readFile(configPath, "utf8"))).toBe(port);
      expect(portOf(server)).toBe(port);
    } finally {
      await Promise.all([...listeners, blocker].map(close));
    }
  });

  it("propagates unrelated startup errors without retrying", async () => {
    const error = new Error("startup failed");
    const start = vi.fn(async () => {
      throw error;
    });
    const buildConfig = vi.fn(async () => "unused-config");

    await expect(startOnFreePort(start, buildConfig)).rejects.toBe(error);
    expect(start).toHaveBeenCalledOnce();
    expect(buildConfig).toHaveBeenCalledOnce();
  });
});
