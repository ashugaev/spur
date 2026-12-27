import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { TodoItemProjection, TodoProjection } from "../../src/types.js";
import { createTempDir } from "../helpers/common.js";
import { fakeAgentScript, waitForCleanTodoLedger } from "../helpers/runtime.js";

const PROMPTS = { claude: "❯", codex: "›", cursor: "Composer 2 Fast" } as const;

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

function killGroup(pgid: number): void {
  try {
    process.kill(-pgid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

describe("fake agent exit-now", () => {
  it.for(["claude", "codex", "cursor"] as const)(
    "%s settles its backgrounded ToDo job before exiting",
    async (agent) => {
      const dir = await createTempDir("fixture-todo-settle-");
      const marker = join(dir, "settled");
      const todoCommand = join(dir, "spur-todo");
      const script = join(dir, agent);
      await writeFile(
        todoCommand,
        `#!/usr/bin/env bash
case "\${1:-}" in
  list) printf '{"items":[]}\\n' ;;
  add) sleep 3; printf '{"items":[{"id":"t1","status":"open"}]}\\n' ;;
  complete) : > "${marker}" ;;
esac
`,
        "utf8",
      );
      await chmod(todoCommand, 0o755);
      await writeFile(script, fakeAgentScript(agent), "utf8");
      await chmod(script, 0o755);
      const home = join(dir, "home");
      const tmp = join(dir, "tmp");
      await mkdir(home, { mode: 0o700 });
      await mkdir(tmp, { mode: 0o700 });

      const child = spawn(script, [], {
        cwd: dir,
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          PATH: process.env.PATH,
          HOME: home,
          TMPDIR: tmp,
          XDG_CONFIG_HOME: join(home, ".config"),
          XDG_CACHE_HOME: join(home, ".cache"),
          XDG_DATA_HOME: join(home, ".local", "share"),
          XDG_STATE_HOME: join(home, ".local", "state"),
          CODEX_HOME: join(home, ".codex"),
          CURSOR_CONFIG_DIR: join(home, ".cursor"),
          SPUR_FAKE_AGENT_LOG_DIR: join(dir, "logs"),
          SPUR_SESSION: "fixture-todo-settle",
          SPUR_TODO_COMMAND: todoCommand,
          SPUR_AGENT_STATE_COMMAND: "true",
        },
      });
      const pgid = child.pid;
      if (pgid === undefined) throw new Error(`Fake ${agent} failed to spawn`);
      let stdout = "";
      let stderr = "";
      let sent = false;
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
        if (!sent && stdout.includes(PROMPTS[agent])) {
          sent = true;
          child.stdin.write("exit-now\n");
        }
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.stdin.on("error", () => {});
      const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const atExit = await new Promise<{ code: number | null; settled: boolean; alive: boolean }>(
          (resolve, reject) => {
            child.once("error", reject);
            child.once("exit", (code) => {
              resolve({ code, settled: existsSync(marker), alive: groupAlive(pgid) });
            });
            timer = setTimeout(
              () => reject(new Error(`Fake ${agent} did not exit within 15s: ${stderr}`)),
              15_000,
            );
          },
        );
        expect(atExit, stderr).toEqual({ code: 0, settled: true, alive: false });
      } finally {
        clearTimeout(timer);
        child.stdin.destroy();
        killGroup(pgid);
        await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 5_000))]);
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});

function item(id: string, status: TodoItemProjection["status"]): TodoItemProjection {
  return {
    id,
    text: "Fixture step",
    status,
    added: { reason: "test", actor: { kind: "human", origin: "cli" }, at: "2026-01-01T00:00:00Z" },
    history: [],
  };
}

function projection(items: TodoItemProjection[]): TodoProjection {
  const count = (status: TodoItemProjection["status"]) =>
    items.filter((entry) => entry.status === status).length;
  const open = count("open");
  const held = count("held");
  return {
    revision: "r1",
    status: open > 0 ? "active" : held > 0 ? "held" : "resolved",
    counts: {
      total: items.length,
      open,
      held,
      completed: count("completed"),
      cancelled: count("cancelled"),
    },
    items,
    finishOverrides: [],
  };
}

describe("waitForCleanTodoLedger", () => {
  const wait = (value: TodoProjection) =>
    waitForCleanTodoLedger({ fetchJson: async () => value }, "s1", { timeoutMs: 600 });

  it("rejects an empty ledger", async () => {
    await expect(wait(projection([]))).rejects.toThrow(/timed out/);
  });

  it("accepts a nonempty resolved ledger", async () => {
    await expect(wait(projection([item("t1", "completed")]))).resolves.toBeUndefined();
  });

  it("rejects open work", async () => {
    await expect(wait(projection([item("t1", "open")]))).rejects.toThrow(/timed out/);
  });
});
