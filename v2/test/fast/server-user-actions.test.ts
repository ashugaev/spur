import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeSession } from "../../src/metadata.js";
import { startServer } from "../../src/server.js";
import type { SessionRecord } from "../../src/types.js";
import { readUserActionLog } from "../../src/user-action-log.js";
import { startOnFreePort } from "../helpers/common.js";

const roots: string[] = [];

async function bootServer(): Promise<{
  port: number;
  dataDir: string;
  stop: () => Promise<void>;
}> {
  const root = await mkdtemp(join(tmpdir(), "spur-user-actions-server-"));
  roots.push(root);
  const repoDir = join(root, "repo");
  const dataDir = join(root, "data");
  const worktreeDir = join(root, "worktrees");
  await mkdir(repoDir, { recursive: true });
  const configPath = join(root, "spur.yaml");
  const session: SessionRecord = {
    id: "demo-1",
    project: "demo",
    workspaceId: "demo-1",
    agent: "claude",
    prompt: "ship it",
    branch: "demo-1",
    worktree: true,
    worktreePath: join(worktreeDir, "demo", "demo-1"),
    tmuxSession: "demo-1",
    launchCommand: "claude --dangerously-skip-permissions",
    status: "running",
    createdAt: "2026-04-15T00:00:00.000Z",
    updatedAt: "2026-04-15T00:00:00.000Z",
  };
  writeSession(dataDir, session);
  const { server, port } = await startOnFreePort(
    (_port, path) => startServer(path, { info: () => undefined, warn: () => undefined }),
    async (port) => {
      await writeFile(
        configPath,
        [
          "server:",
          "  host: 127.0.0.1",
          `  port: ${port}`,
          `tmux: {socketName: ${basename(root)}}`,
          `dataDir: ${dataDir}`,
          `worktreeDir: ${worktreeDir}`,
          "projects:",
          "  demo:",
          `    path: ${repoDir}`,
        ].join("\n"),
        "utf8",
      );
      return configPath;
    },
  );
  return { port, dataDir, stop: () => server.stop() };
}

afterEach(async () => {
  const { rm } = await import("node:fs/promises");
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("user-action logging (server)", () => {
  it("logs exactly one record for a successful mutating request with the request origin", async () => {
    const { port, dataDir, stop } = await bootServer();
    try {
      const response = await fetch(
        `http://127.0.0.1:${port}/sessions/demo-1/session-memory/decision.api`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-spur-origin": "ui" },
          body: JSON.stringify({ body: "Use HTTP API" }),
        },
      );
      expect(response.status).toBe(200);
    } finally {
      await stop();
    }

    const records = readUserActionLog(dataDir);
    expect(records).toHaveLength(1);
    const [entry] = records;
    expect(entry).toMatchObject({
      action: "session.memory_set",
      sessionId: "demo-1",
      origin: "ui",
      outcome: { ok: true },
    });
    expect(typeof entry?.latencyMs).toBe("number");
  });

  it("does not log read-only GET requests", async () => {
    const { port, dataDir, stop } = await bootServer();
    try {
      const response = await fetch(`http://127.0.0.1:${port}/sessions?view=dashboard`);
      expect(response.status).toBe(200);
    } finally {
      await stop();
    }
    expect(readUserActionLog(dataDir)).toHaveLength(0);
  });

  it("does not log store document writes", async () => {
    const { port, dataDir, stop } = await bootServer();
    await mkdir(join(dataDir, "pages", "films"), { recursive: true });
    try {
      const base = `http://127.0.0.1:${port}/stores/page%3Afilms`;
      const init = { headers: { "content-type": "application/json", "x-spur-origin": "ui" } };
      const add = await fetch(`${base}/docs/notes`, {
        ...init,
        method: "POST",
        body: JSON.stringify({ data: { text: "hi" } }),
      });
      expect(add.status).toBe(201);
      const query = await fetch(`${base}/query/notes`, { ...init, method: "POST", body: "{}" });
      expect(query.status).toBe(200);
    } finally {
      await stop();
    }
    expect(readUserActionLog(dataDir)).toHaveLength(0);
  });

  it("logs an unrecognized mutating route as action unknown", async () => {
    const { port, dataDir, stop } = await bootServer();
    try {
      const response = await fetch(`http://127.0.0.1:${port}/nope`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-spur-origin": "cli" },
        body: JSON.stringify({}),
      });
      expect(response.status).toBe(404);
    } finally {
      await stop();
    }
    const records = readUserActionLog(dataDir);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      action: "unknown",
      origin: "cli",
      outcome: { status: 404, ok: false },
    });
    expect(records[0]?.sessionId).toBeUndefined();
  });

  it("bounds GET /user-actions to the requested limit", async () => {
    const { port, stop } = await bootServer();
    try {
      for (let i = 0; i < 3; i += 1) {
        const response = await fetch(`http://127.0.0.1:${port}/nope`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({}),
        });
        expect(response.status).toBe(404);
      }

      const limited = await fetch(`http://127.0.0.1:${port}/user-actions?limit=2`);
      expect(limited.status).toBe(200);
      const body: unknown = await limited.json();
      expect(Array.isArray(body)).toBe(true);
      expect((body as unknown[]).length).toBe(2);
    } finally {
      await stop();
    }
  });

  it("does not log a handoff request carrying a caller session", async () => {
    const { port, dataDir, stop } = await bootServer();
    const url = `http://127.0.0.1:${port}/sessions/demo-1/handoff`;
    try {
      const agent = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-spur-origin": "cli",
          "x-spur-caller-session": "demo-1",
        },
        body: JSON.stringify({ agent: "codex" }),
      });
      expect(agent.ok).toBe(false);
      expect(readUserActionLog(dataDir)).toHaveLength(0);
      const human = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-spur-origin": "cli" },
        body: JSON.stringify({ agent: "codex" }),
      });
      expect(human.status).toBeGreaterThanOrEqual(400);
    } finally {
      await stop();
    }
    expect(readUserActionLog(dataDir)).toMatchObject([
      { action: "session.handoff", actor: "user" },
    ]);
  });
});
