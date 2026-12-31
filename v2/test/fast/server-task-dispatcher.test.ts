import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { startServer } from "../../src/server.js";
import { taskTokenVerifier } from "../../src/task-authority.js";
import { createTempDir, findFreePort } from "../helpers/common.js";

const op = "fixture-project-operator-token-00000001";
const member = "fixture-project-member-token-00000002";

it("writes queue and assignment routes under project authority and preserves the old unprotected task path", async () => {
  const root = await createTempDir("spur-server-task-dispatcher-");
  const dataDir = join(root, "data");
  const repo = join(root, "repo");
  await mkdir(dataDir);
  await mkdir(repo);
  await writeFile(
    join(dataDir, "task-principals.json"),
    JSON.stringify({
      principals: [
        { id: "owner", projects: { api: "project-operator" }, verifier: taskTokenVerifier(op) },
        { id: "human", projects: { api: "member" }, verifier: taskTokenVerifier(member) },
      ],
    }),
    { mode: 0o600 },
  );
  const path = join(root, "spur.yaml");
  const port = await findFreePort();
  await writeFile(
    path,
    `server:
  host: 127.0.0.1
  port: ${port}
dataDir: ${dataDir}
worktreeDir: ${join(root, "worktrees")}
projects:
  api:
    path: ${repo}
  other:
    path: ${repo}
`,
  );
  let daemon = await startServer(path, { info: () => undefined, warn: () => undefined });
  const call = async (method: string, url: string, body?: unknown, token?: string) => {
    const response = await fetch(`http://127.0.0.1:${port}${url}`, {
      method,
      headers: {
        "content-type": "application/json",
        "x-spur-origin": "cli",
        "x-spur-caller-session": "fixture",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const assign = (expectedRevision: number, id: string | null, token?: string) =>
    call(
      "PUT",
      "/tasks/api/1/assignee",
      {
        expectedRevision,
        assignee: id === null ? null : { kind: "member", id },
      },
      token,
    );
  try {
    expect(await call("POST", "/tasks", { project: "api", title: "Protected" })).toMatchObject({
      status: 201,
      body: { task: { id: "1", status: "backlog", assignee: null } },
    });
    expect(
      await call("PUT", "/tasks/api/agents/a", {
        expectedRevision: 0,
        name: "A",
        runtime: "codex",
        prompt: "first",
      }),
    ).toMatchObject({ status: 201 });
    const policy = {
      expectedRevision: 0,
      rules: [{ id: "batch", statuses: ["backlog"], agents: ["a"], trigger: { kind: "create" } }],
    };
    expect(await call("PUT", "/tasks/api/queue/policy", policy)).toMatchObject({ status: 403 });
    expect(await call("PUT", "/tasks/api/queue/policy", policy, member)).toMatchObject({
      status: 403,
    });
    expect(await call("PUT", "/tasks/api/queue/policy", policy, op)).toMatchObject({ status: 200 });
    const preview = await call("POST", "/tasks/api/queue/preview", { expectedRevision: 1 }, op);
    expect(preview.status).toBe(200);
    expect(
      await call(
        "POST",
        "/tasks/api/queue/activate",
        {
          expectedRevision: 1,
          previewId: preview.body.previewId,
        },
        op,
      ),
    ).toMatchObject({ status: 403 });

    expect(await assign(1, "outside", op)).toMatchObject({ status: 400 });
    expect(await assign(1, "human", member)).toMatchObject({ status: 403 });
    expect(await assign(1, "human", op)).toMatchObject({
      status: 200,
      body: {
        task: {
          status: "backlog",
          revision: 2,
          assignedAgent: null,
          assignee: { kind: "member", id: "human" },
        },
      },
    });
    expect(await call("GET", "/tasks/api/assigned-to-me", undefined, member)).toMatchObject({
      status: 200,
      body: { tasks: [{ id: "1", assignee: { kind: "member", id: "human" } }] },
    });
    expect(await call("GET", "/tasks/other/assigned-to-me", undefined, member)).toMatchObject({
      status: 403,
    });
    expect(await call("GET", "/tasks/api/queue")).toMatchObject({
      status: 200,
      body: { rows: [{ taskId: "1", status: "backlog", state: "waiting_for_operator" }] },
    });
    expect(await assign(1, null, op)).toMatchObject({ status: 409 });
    expect(await assign(2, null)).toMatchObject({ status: 403 });
    expect(
      await call("PATCH", "/tasks/api/1", { expectedRevision: 2, assignedAgent: null }),
    ).toMatchObject({ status: 403 });
    expect(
      await call("POST", "/tasks/api/1/status", { expectedRevision: 2, status: "done" }),
    ).toMatchObject({ status: 403 });
    expect(
      await call("POST", "/tasks", { project: "other", title: "Legacy", assignedAgent: "a" }),
    ).toMatchObject({ status: 201 });
    expect(
      await call("PATCH", "/tasks/other/1", { expectedRevision: 1, assignedAgent: null }),
    ).toMatchObject({ status: 200 });
    expect(await assign(2, null, op)).toMatchObject({
      status: 200,
      body: { task: { revision: 3, assignee: null, status: "backlog" } },
    });
    expect(await assign(3, "human", op)).toMatchObject({ status: 200 });

    await daemon.stop();
    await writeFile(join(dataDir, "task-principals.json"), "malformed");
    daemon = await startServer(path, { info: () => undefined, warn: () => undefined });
    expect(
      await call("PATCH", "/tasks/api/1", { expectedRevision: 4, assignedAgent: "a" }),
    ).toMatchObject({ status: 403 });
    expect(await call("GET", "/tasks/api/1")).toMatchObject({
      status: 200,
      body: { task: { revision: 4, assignee: { kind: "member", id: "human" } } },
    });
  } finally {
    await daemon.stop();
  }
}, 40_000);
