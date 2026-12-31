import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it } from "vitest";
import { taskTokenVerifier } from "../../src/task-authority.js";
import type { TaskQueueView } from "../../src/task-dispatcher.js";
import { TaskStore, TaskStoreBusyError } from "../../src/task-store.js";
import type { TaskView } from "../../src/tasks.js";
import type { SessionView } from "../../src/types.js";
import { findFreePort, pollUntil } from "../helpers/common.js";
import {
  createRuntimeTestContext,
  fakeAgentScript,
  syncTmuxEnvironment,
} from "../helpers/runtime.js";

const project = "api";
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;

class FixtureHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function retryContention<T>(
  operation: () => T,
  isBusy: (error: unknown) => boolean,
): Promise<T> {
  const deadline = Date.now() + 1_000;
  for (;;) {
    try {
      return operation();
    } catch (error) {
      if (!isBusy(error) || Date.now() >= deadline) throw error;
      await delay(25);
    }
  }
}

function isReadContention(error: unknown): boolean {
  if (!(error instanceof Error) || !("errcode" in error) || typeof error.errcode !== "number")
    return false;
  // SQLite extended codes share their low byte with the primary code.
  const code = error.errcode & 0xff;
  return code === SQLITE_BUSY || code === SQLITE_LOCKED;
}

it("continues a scheduled task on its task home and carries T3 knowledge across workers", async () => {
  const port = await findFreePort();
  const context = await createRuntimeTestContext(port);
  const operator = "fixture-task-dispatch-operator-key-000001";
  const prefix = `rt-dispatch-${port}`;
  const root = `http://127.0.0.1:${port}`;
  const executable = context.env.SPUR_CLAUDE_BIN;
  if (!executable) throw new Error("Isolated fake-agent launcher unavailable");
  const agent = fakeAgentScript("claude");
  const bodyStart = agent.indexOf("\n") + 1;
  await writeFile(
    executable,
    `${agent.slice(0, bodyStart)}
if [ -n "$SPUR_TASK" ] && [ -n "$SPUR_SESSION" ] && [ -n "$SPUR_AGENT_LAUNCH_ID" ]; then
  node --input-type=module -e '
    const { writeFile } = await import("node:fs/promises");
    const task = process.env.SPUR_TASK;
    const tasks = ${JSON.stringify(root)} + "/tasks/api/";
    const url = tasks + task + "/knowledge";
    const response = await fetch(url);
    const observation = response.ok ? await response.json() : null;
    let assignment;
    let wrongTask;
    if (observation?.revision === 0) {
      const result = await fetch(url, {method:"PUT",headers:{"content-type":"application/json"},
        body:JSON.stringify({expectedRevision:0,content:"A saved the next step"})});
      if (!result.ok) throw new Error("A failed to save task knowledge");
    } else if (observation?.content) {
      const assign = (id) => fetch(tasks + id + "/assignee", {
        method:"PUT", headers:{"content-type":"application/json",
          authorization:"Bearer " + process.env.SPUR_TASK_ACCESS_TOKEN},
        body:JSON.stringify({expectedRevision:1,assignee:{kind:"member",id:"operator"}}),
      });
      assignment = (await assign(task)).status;
      wrongTask = (await assign("2")).status;
    }
    await writeFile(process.env.SPUR_FAKE_AGENT_LOG_DIR + "/" + process.env.SPUR_SESSION + ".task.json",
      JSON.stringify({task, grant:Boolean(process.env.SPUR_TASK_ACCESS_TOKEN), observation, assignment, wrongTask}));
  ' &
fi
${agent.slice(bodyStart)}
`,
    { mode: 0o700 },
  );
  try {
    await syncTmuxEnvironment({
      HOME: context.env.HOME,
      PATH: context.env.PATH,
      SPUR_FAKE_AGENT_LOG_DIR: context.agentLogDir,
      SPUR_FAKE_GH_STATE_FILE: context.ghStateFile,
    });
    await mkdir(context.dataDir, { recursive: true });
    await writeFile(
      join(context.dataDir, "task-principals.json"),
      JSON.stringify({
        principals: [
          {
            id: "operator",
            verifier: taskTokenVerifier(operator),
            projects: { api: "project-operator" },
          },
        ],
      }),
      { mode: 0o600 },
    );
    const config = await context.writeConfig(
      "task-dispatcher.yaml",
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
    sessionPrefix: ${prefix}
`,
    );
    let { child } = await context.startDaemon(config);
    const api = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
      const response = await fetch(root + path, {
        method,
        headers: { authorization: `Bearer ${operator}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (!response.ok) {
        const details: unknown = await response.json().catch(() => null);
        const code =
          details &&
          typeof details === "object" &&
          "code" in details &&
          typeof details.code === "string" &&
          /^[a-z0-9_]{1,64}$/.test(details.code)
            ? ` (${details.code})`
            : "";
        throw new FixtureHttpError(
          response.status,
          `${method} ${path} returned ${response.status}${code}`,
        );
      }
      return (await response.json()) as T;
    };
    const waitForRunningWorker = (id: string, label: string) => {
      let published = false;
      return pollUntil(
        async () => {
          try {
            const view = await api<SessionView>("GET", `/sessions/${id}`);
            published = true;
            return view;
          } catch (error) {
            if (!published && error instanceof FixtureHttpError && error.status === 404)
              return null;
            throw error;
          }
        },
        { label, timeoutMs: 30_000, accept: (view) => view?.status === "running" },
      );
    };
    const queue = () => api<TaskQueueView>("GET", "/tasks/api/queue");
    const observe = async (
      id: string,
    ): Promise<{ task: string; grant: boolean; observation: unknown } | null> => {
      const file = join(context.agentLogDir, `${id}.task.json`);
      try {
        return JSON.parse(await readFile(file, "utf8")) as {
          task: string;
          grant: boolean;
          observation: unknown;
        };
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
        throw error;
      }
    };
    const readOwned = (after?: string): string | undefined => {
      const db = new DatabaseSync(join(context.dataDir, "tasks.sqlite"), { readOnly: true });
      try {
        const value = db
          .prepare(
            `SELECT session_id AS id FROM task_queue_attempts
            WHERE state = 'owned' AND project_id = ? AND session_id != ?`,
          )
          .get(project, after ?? "")?.id;
        return typeof value === "string" ? value : undefined;
      } finally {
        db.close();
      }
    };
    const selectOwned = (after?: string) =>
      retryContention(() => readOwned(after), isReadContention);
    const writeClock = (origin: number) => {
      const store = new TaskStore(context.dataDir);
      try {
        store.transaction((tx) => {
          tx.db
            .prepare(
              `UPDATE task_queue_projects SET activation = json_set(activation, '$.activatedAt', ?)
            WHERE project_id = ?`,
            )
            .run(origin, project);
          tx.db
            .prepare(
              `UPDATE task_queue_slots SET due_at = ?
            WHERE project_id = ? AND phase = 'live'`,
            )
            .run(origin, project);
        });
      } finally {
        store.close();
      }
    };
    const crossInterval = () => {
      // Advance the persisted clock phase without relaxing the production 60-second minimum.
      const origin = Date.now() - 60_000;
      return retryContention(
        () => writeClock(origin),
        (error) => error instanceof TaskStoreBusyError,
      );
    };
    try {
      for (const id of ["a", "b"])
        await api("PUT", `/tasks/api/agents/${id}`, {
          expectedRevision: 0,
          name: id,
          runtime: "claude",
          prompt: "Read task context, then work.",
        });
      const { task } = await api<{ task: TaskView }>("POST", "/tasks", {
        project,
        title: "Same task next interval",
      });
      const taskPath = `/tasks/api/${task.id}`;
      const other = await fetch(root + "/tasks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ project, title: "Unenrolled other task" }),
      });
      expect(other.status).toBe(201);
      await api("PUT", "/tasks/api/queue/policy", {
        expectedRevision: 0,
        rules: [
          {
            id: "hourly",
            statuses: ["backlog"],
            agents: ["a", "b"],
            trigger: { kind: "interval", intervalSeconds: 60 },
          },
        ],
      });
      const { previewId } = await api<{ previewId: string }>("POST", "/tasks/api/queue/preview", {
        expectedRevision: 1,
      });
      expect(await selectOwned()).toBeUndefined();
      await api("POST", "/tasks/api/queue/activate", {
        expectedRevision: 1,
        previewId,
        trustedControlPlaneAttested: true,
      });
      await crossInterval();
      const a = await pollUntil(() => selectOwned(), {
        label: "worker A",
        timeoutMs: 20_000,
        accept: Boolean,
      });
      if (!a) throw new Error("Missing dispatcher session");
      const firstView = await waitForRunningWorker(a, "worker A running");
      if (!firstView) throw new Error("Missing published worker A");
      const first = await pollUntil(() => observe(a), {
        label: "worker A grant",
        timeoutMs: 15_000,
        accept: Boolean,
      });
      expect(first).toMatchObject({ task: task.id, grant: true });
      expect(await readdir(join(context.dataDir, "task-grant-launch"))).toEqual([]);
      await crossInterval();
      await pollUntil(queue, {
        label: "overlap slot",
        timeoutMs: 15_000,
        accept: (view) => view.occurrences.some(({ state }) => state === "overlap"),
      });
      expect(await selectOwned(a)).toBeUndefined();
      expect(await api("GET", taskPath + "/knowledge")).toMatchObject({
        content: "A saved the next step",
      });
      await context.execCli(["--config", config, "complete", a]);
      await pollUntil(() => selectOwned(), {
        label: "A released",
        timeoutMs: 20_000,
        accept: (id) => id === undefined,
      });
      await context.stopDaemon(child);
      ({ child } = await context.startDaemon(config));
      await crossInterval();
      const b = await pollUntil(() => selectOwned(a), {
        label: "worker B",
        timeoutMs: 20_000,
        accept: Boolean,
      });
      if (!b) throw new Error("Missing second dispatcher session");
      const secondView = await waitForRunningWorker(b, "worker B running");
      if (!secondView) throw new Error("Missing published worker B");
      expect(secondView.taskId).toBe(task.id);
      expect(secondView.worktreePath).toBe(firstView.worktreePath);
      expect(
        await pollUntil(() => observe(b), {
          label: "worker B read",
          timeoutMs: 15_000,
          accept: Boolean,
        }),
      ).toMatchObject({
        task: task.id,
        grant: true,
        observation: { content: "A saved the next step" },
        assignment: 200,
        wrongTask: 403,
      });
      expect((await queue()).rows[0]).toMatchObject({
        taskId: task.id,
        status: "backlog",
        assignee: { kind: "member", id: "operator" },
        state: "waiting_for_operator",
      });
      await context.execCli(["--config", config, "complete", b]);
    } finally {
      await context.stopDaemon(child);
    }
  } finally {
    await context.cleanup();
  }
});
