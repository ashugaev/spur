import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { expect, it, vi } from "vitest";
import { startServer, type StartedServer } from "../../src/server.js";
import { SessionService } from "../../src/session-service.js";
import { TaskStatusError } from "../../src/task-status.js";
import { getDaemonOperation } from "../../src/daemon-contracts.js";
import { startOnFreePort } from "../helpers/common.js";

it("task-status routes validate caller/body and preserve stale-write conflict errors", async () => {
  const root = await mkdtemp(join(tmpdir(), "spur-task-status-route-"));
  const configPath = join(root, "config.yaml");
  try {
    const read = vi
      .spyOn(SessionService.prototype, "readTaskStatus")
      .mockResolvedValue({ revision: 4 });
    try {
      const write = vi
        .spyOn(SessionService.prototype, "writeTaskStatus")
        .mockResolvedValue({ revision: 4, state: "needs_input" });
      try {
        let server: StartedServer | undefined;
        try {
          const started = await startOnFreePort(
            (_port, path) => startServer(path, { info: () => undefined, warn: () => undefined }),
            async (port) => {
              await writeFile(
                configPath,
                `server: {host: 127.0.0.1, port: ${port}}\ndataDir: ${join(root, "data")}\nworktreeDir: ${join(root, "worktrees")}\ntmux: {socketName: ${basename(root)}}\n`,
              );
              return configPath;
            },
          );
          server = started.server;
          const mutation = getDaemonOperation("set_task_status");
          if (!mutation) throw new Error("Missing task-status contract");
          const url = `http://127.0.0.1:${started.port}${mutation.path.replace("{sessionId}", "api-1")}`;
          const body = { state: "needs_input", revision: 4, agentLaunchId: "launch-a" };
          const post = (value: unknown, caller?: string) =>
            fetch(url, {
              method: mutation.method,
              headers: {
                "content-type": "application/json",
                ...(caller ? { "x-spur-caller-session": caller } : {}),
              },
              body: JSON.stringify(value),
            });
          expect(await (await fetch(url)).json()).toEqual({ revision: 4 });
          expect(read).toHaveBeenCalledWith("api-1");
          expect((await post(body)).status).toBe(403);
          expect((await post(body, "other")).status).toBe(403);
          expect((await post({ ...body, revision: -1 }, "api-1")).status).toBe(400);
          for (const invalid of [
            { ...body, state: "done" },
            { ...body, state: "waiting" },
            { ...body, revision: 0.5 },
            { ...body, revision: Number.MAX_SAFE_INTEGER + 1 },
            { ...body, revision: "4" },
            { ...body, agentLaunchId: " " },
            { state: "completed", revision: 4 },
          ])
            expect((await post(invalid, "api-1")).status).toBe(400);
          const missingQuestion = await post(body, "api-1");
          expect(missingQuestion.status).toBe(400);
          expect(await missingQuestion.json()).toMatchObject({
            code: "invalid_task_status",
            error: expect.stringContaining("questions"),
          });
          expect((await post({ ...body, questions: [{ question: " " }] }, "api-1")).status).toBe(
            400,
          );
          expect(write).not.toHaveBeenCalled();
          for (const state of ["completed", "clear"] as const) {
            const request = { ...body, state };
            write.mockResolvedValueOnce(
              state === "clear" ? { revision: 4 } : { revision: 4, state },
            );
            expect((await post(request, "api-1")).status).toBe(200);
            expect(write).toHaveBeenLastCalledWith("api-1", request);
          }
          const questions = [
            {
              question: "Deploy now?",
              options: [{ text: "Yes", value: "deploy" }],
              images: ["shot.png"],
            },
            { question: "Notes?", options: [], images: [] },
          ];
          const question = { ...body, questions };
          const request = { id: "r1", askedAt: "2026-12-08T00:00:00.000Z", questions, answers: [] };
          write.mockResolvedValueOnce({ revision: 4, state: "needs_input", request });
          expect(await (await post(question, "api-1")).json()).toEqual({
            revision: 4,
            state: "needs_input",
            request,
          });
          expect(write).toHaveBeenLastCalledWith("api-1", question);
          for (const invalid of [
            { ...body, question: "Deploy now?" },
            { ...body, state: "completed", questions },
          ])
            expect((await post(invalid, "api-1")).status).toBe(400);
          write.mockRejectedValueOnce(
            new TaskStatusError("Task changed", 409, "stale_task_status"),
          );
          const stale = await post(question, "api-1");
          expect(stale.status).toBe(409);
          expect(await stale.json()).toMatchObject({ code: "stale_task_status" });
        } finally {
          await server?.stop();
        }
      } finally {
        write.mockRestore();
      }
    } finally {
      read.mockRestore();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
