import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { linearExternalId } from "../../src/backlog/linear.js";
import { startServer } from "../../src/server.js";
import { createTempDir, findFreePort } from "../helpers/common.js";

const roots: string[] = [];
const stops: (() => Promise<void>)[] = [];
const realFetch = globalThis.fetch;
afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(stops.splice(0).map((stop) => stop()));
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const externalId = linearExternalId("org", "issue-1");
const issueUrl = "https://linear.app/example/issue/DEV-1/fix-it";

function stubLinear(status = 200) {
  const linear = vi.fn(async (init: RequestInit) => {
    if (status !== 200) return new Response("denied", { status });
    const { query, variables } = JSON.parse(String(init.body)) as {
      query: string;
      variables: { team: string; project: string; states: string[] };
    };
    const team = { id: variables.team };
    const organization = { id: "org" };
    if (query.includes("query Scope")) {
      return Response.json({
        data: {
          organization,
          team: {
            ...team,
            projects: { nodes: [{ id: variables.project }] },
            states: { nodes: variables.states.map((id) => ({ id, team })) },
          },
        },
      });
    }
    return Response.json({
      data: {
        organization,
        issues: {
          nodes: [
            {
              id: "issue-1",
              identifier: "DEV-1",
              title: "Fix it",
              url: issueUrl,
              team,
              project: { id: variables.project },
              state: { id: variables.states[0] },
            },
          ],
          pageInfo: { endCursor: null, hasNextPage: false },
        },
      },
    });
  });
  vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) =>
    String(input) === "https://api.linear.app/graphql"
      ? linear(init ?? {})
      : realFetch(input, init),
  );
  return linear;
}

async function boot() {
  const root = await createTempDir("spur-server-linear-");
  roots.push(root);
  const dataDir = join(root, "data");
  const repoDir = join(root, "repo");
  await mkdir(dataDir, { recursive: true });
  await mkdir(repoDir, { recursive: true });
  const port = await findFreePort();
  const configPath = join(root, "spur.yaml");
  await writeFile(
    configPath,
    [
      "server:",
      "  host: 127.0.0.1",
      `  port: ${port}`,
      `dataDir: ${dataDir}`,
      `worktreeDir: ${join(root, "worktrees")}`,
      "projects:",
      "  api:",
      `    path: ${repoDir}`,
      "    linearBacklog:",
      "      token: fixture-only",
      "      organizationId: org",
      "      teamId: team",
      "      trackerProjectId: tracker",
      "      stateIds: [ready]",
      "  web:",
      `    path: ${repoDir}`,
    ].join("\n"),
    "utf8",
  );
  const server = await startServer(configPath, { info: () => undefined, warn: () => undefined });
  stops.push(() => server.stop());
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await realFetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  return { call, dataDir };
}

const taskFiles = async (dataDir: string) =>
  (await readdir(dataDir)).filter((name) => name.startsWith("tasks.sqlite"));

it("lists, takes, replays and conflicts through the daemon routes without starting a session", async () => {
  const linear = stubLinear();
  const { call } = await boot();

  expect(await call("GET", "/backlog/linear?project=api")).toMatchObject({
    status: 200,
    body: {
      items: [{ externalId, key: "DEV-1", title: "Fix it", url: issueUrl }],
      truncated: false,
    },
  });
  const taken = await call("POST", "/backlog/linear/bindings", {
    project: "api",
    externalId,
    action: "take",
  });
  expect(taken).toMatchObject({
    status: 201,
    body: {
      binding: { provider: "linear", project: "api", taskId: "1", action: "take" },
      task: { source: { kind: "linear", externalId, url: issueUrl }, status: "backlog" },
      replayed: false,
    },
  });
  const calls = linear.mock.calls.length;
  expect(
    await call("POST", "/backlog/linear/bindings", { project: "api", externalId, action: "take" }),
  ).toMatchObject({ status: 200, body: { replayed: true, binding: { taskId: "1" } } });
  expect(linear.mock.calls.length).toBe(calls);
  expect(
    await call("POST", "/backlog/linear/bindings", {
      project: "api",
      externalId,
      action: "link",
      taskId: "1",
    }),
  ).toMatchObject({ status: 409, body: { code: "binding_conflict" } });
  expect(await call("GET", "/tasks?project=api")).toMatchObject({
    status: 200,
    body: { tasks: [{ id: "1" }] },
  });
  expect(await call("GET", "/sessions")).toEqual({ status: 200, body: [] });
});

it("maps Linear failures and bad requests to status codes", async () => {
  stubLinear(401);
  const { call } = await boot();
  expect(await call("GET", "/backlog/linear?project=api")).toMatchObject({
    status: 503,
    body: { code: "linear_unavailable", reason: "auth" },
  });
  expect(await call("GET", "/backlog/linear")).toMatchObject({
    status: 400,
    body: { code: "missing_project" },
  });
  expect(
    await call("POST", "/backlog/linear/bindings", { project: "api", externalId: "x" }),
  ).toMatchObject({ status: 400, body: { code: "invalid_task" } });
});

it("answers 404 linear_not_configured for a project without linearBacklog and creates no store", async () => {
  const linear = stubLinear();
  const { call, dataDir } = await boot();
  expect(await call("GET", "/backlog/linear?project=web")).toMatchObject({
    status: 404,
    body: { code: "linear_not_configured" },
  });
  expect(
    await call("POST", "/backlog/linear/bindings", { project: "web", externalId, action: "take" }),
  ).toMatchObject({ status: 404, body: { code: "linear_not_configured" } });
  expect(await taskFiles(dataDir)).toEqual([]);
  expect(linear).not.toHaveBeenCalled();
});
