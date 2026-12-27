import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { SessionView, TodoProjection, WorkSnapshotRead } from "../../src/types.js";
import { findFreePort, pollUntil } from "../helpers/common.js";
import { CLI_PATH, createRuntimeTestContext, syncTmuxEnvironment } from "../helpers/runtime.js";

it("shares task data across isolated CLI sessions and retains their desk artifacts", async () => {
  const port = await findFreePort();
  const context = await createRuntimeTestContext(port);
  try {
    await syncTmuxEnvironment({
      HOME: context.env.HOME,
      PATH: context.env.PATH,
      SPUR_FAKE_AGENT_LOG_DIR: context.agentLogDir,
      SPUR_FAKE_GH_STATE_FILE: context.ghStateFile,
    });
    const configPath = await context.writeConfig(
      "task-data.yaml",
      `server:
  host: 127.0.0.1
  port: ${port}
dataDir: ${context.dataDir}
worktreeDir: ${context.worktreeDir}
defaultAgent: claude
projects:
  api:
    path: ${context.repoDir}
    defaultBranch: main
    sessionPrefix: rt-task-${port}
`,
    );
    const { child, info } = await context.startDaemon(configPath);
    try {
      expect(info.pid).toBe(child.pid);
      const argv = (await readFile(`/proc/${child.pid}/cmdline`, "utf8")).split("\0");
      expect(argv).toEqual(expect.arrayContaining([CLI_PATH, configPath]));
      const cli = (...args: string[]) => context.execCli(["--config", configPath, ...args]);
      const json = async <T>(...args: string[]): Promise<T> =>
        JSON.parse((await cli(...args, "--json")).stdout) as T;
      const first = await json<SessionView>("spawn", "api", "--shared", "fixture session one");
      if (!first.taskId) throw new Error("fixture session has no task");
      const task = ["--project", "api", "--task", first.taskId];
      const second = await json<SessionView>(
        "spawn",
        "api",
        "--shared",
        ...task.slice(2),
        "fixture session two",
      );
      expect(second.taskId).toBe(first.taskId);
      expect(second.id).not.toBe(first.id);

      const file = join(context.rootDir, "snapshot.md");
      await writeFile(file, "fixture snapshot\n");
      await cli("snapshot", "write", first.id, "--file", file);
      expect(await json<WorkSnapshotRead>("snapshot", "show", second.id)).toMatchObject({
        sessionId: first.id,
        taskId: first.taskId,
        content: "fixture snapshot\n",
      });
      await cli(
        "todo",
        "add",
        "--session",
        first.id,
        "--text",
        "first only",
        "--reason",
        "fixture",
      );
      const own = await json<TodoProjection>("todo", "list", "--session", second.id);
      expect(own.items.map((item) => item.text)).not.toContain("first only");
      await access(join(context.dataDir, "tasks", "api", first.taskId, "todo.jsonl"));
      await cli(
        "memory",
        "set",
        "fixture",
        "shared value",
        "--scope",
        "task",
        "--session",
        first.id,
      );
      expect(
        (await cli("memory", "get", "fixture", "--scope", "task", "--session", second.id)).stdout,
      ).toContain("shared value");
      await cli("task", "note", "fixture note", ...task);
      await cli("task", "knowledge", "set", "--file", file, ...task);
      expect((await cli("task", "knowledge", "get", ...task)).stdout).toBe("fixture snapshot\n");
      expect(await json("task", "done", ...task)).toMatchObject({ task: { status: "done" } });

      for (const session of [first, second]) {
        const dir = join(context.dataDir, "session-artifacts", session.id);
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, "fixture.txt"), session.id);
        await cli("complete", session.id);
        expect(await readFile(join(dir, "fixture.txt"), "utf8")).toBe(session.id);
      }
      const journal = await pollUntil(
        () => json<{ entries: { kind: string }[] }>("task", "journal", ...task),
        {
          label: "task journal with departures",
          timeoutMs: 10_000,
          accept: ({ entries }) =>
            entries.filter(({ kind }) => kind === "session_left").length === 2,
        },
      );
      expect(journal.entries.map(({ kind }) => kind)).toEqual([
        "session_joined",
        "session_joined",
        "note",
        "status_changed",
        "session_left",
        "session_left",
      ]);
    } finally {
      await context.stopDaemon(child);
    }
  } finally {
    await context.cleanup();
  }
});
