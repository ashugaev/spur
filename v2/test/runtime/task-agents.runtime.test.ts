import { expect, it } from "vitest";
import type { TaskRunResult } from "../../src/task-agents.js";
import type { TaskJournalEntry } from "../../src/task-store.js";
import type { TaskView } from "../../src/tasks.js";
import { findFreePort, pollUntil } from "../helpers/common.js";
import { createRuntimeTestContext, syncTmuxEnvironment } from "../helpers/runtime.js";

it("runs a task agent definition and applies ON DONE when its session completes", async () => {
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
      "task-agents.yaml",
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
    sessionPrefix: rt-agent-${port}
`,
    );
    const { child } = await context.startDaemon(configPath);
    try {
      const cli = (...args: string[]) => context.execCli(["--config", configPath, ...args]);
      const json = async <T>(...args: string[]): Promise<T> =>
        JSON.parse((await cli(...args, "--json")).stdout) as T;
      const project = ["--project", "api"];
      await cli(
        "task",
        "agents",
        "set",
        "dev",
        ...project,
        "--runtime",
        "claude",
        "--prompt",
        "Work on task {{taskId}}: {{taskTitle}}",
        "--on-done",
        "in_progress=review",
      );
      const { task } = await json<{ task: TaskView }>(
        "task",
        "create",
        ...project,
        "--title",
        "Agent run fixture",
      );
      await cli("task", "status", task.id, "in_progress", ...project);

      const started = await json<TaskRunResult>(
        "task",
        "run",
        task.id,
        ...project,
        "--agent",
        "dev",
      );
      expect(started.run).toMatchObject({
        taskId: task.id,
        agentId: "dev",
        fromStatus: "in_progress",
        onDoneTo: "review",
      });
      expect(started.session.taskId).toBe(task.id);
      await expect(cli("task", "run", task.id, ...project, "--agent", "dev")).rejects.toThrow(
        /live copies/,
      );

      await cli("complete", started.session.id);
      const moved = await pollUntil(
        () => json<{ task: TaskView }>("task", "show", task.id, ...project),
        {
          label: "task moved by ON DONE",
          timeoutMs: 15_000,
          accept: ({ task: current }) => current.status === "review",
        },
      );
      expect(moved.task.status).toBe("review");
      const journal = await json<{ entries: TaskJournalEntry[] }>(
        "task",
        "journal",
        ...project,
        "--task",
        task.id,
      );
      expect(
        journal.entries.filter(
          (entry) => entry.kind === "status_changed" && entry.sessionId === started.session.id,
        ),
      ).toEqual([
        expect.objectContaining({
          details: expect.objectContaining({ from: "in_progress", to: "review", cause: "on_done" }),
        }),
      ]);
    } finally {
      await context.stopDaemon(child);
    }
  } finally {
    await context.cleanup();
  }
});
