import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createMcpServer } from "../../src/mcp.js";
import { AGENT_OPERATIONS, DAEMON_OPERATIONS } from "../../src/daemon-contracts.js";
import { McpGateway } from "../../src/mcp-gateway.js";
import { mcpFixture, session } from "./mcp-fixture.js";
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const close of cleanups.splice(0).reverse()) await close();
});
async function setup() {
  const fixture = await mcpFixture();
  vi.stubEnv("SPUR_MCP_TUNNEL_ENV_FILE", join(fixture.root, "absent-tunnel.env"));
  cleanups.push(fixture.close);
  const server = await createMcpServer(fixture.configPath);
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  cleanups.push(() => client.close());
  return {
    fixture,
    client,
    call: (name: string, args: Record<string, unknown> = {}) =>
      client.callTool({ name, arguments: args }),
  };
}
it("registers strict record schemas and forwards typed path/query values through the SDK", async () => {
  const { fixture, client, call } = await setup();
  const tools = (await client.listTools()).tools;
  expect(tools).toHaveLength(17);
  const request = tools.find((tool) => tool.name === "daemon_request");
  expect(request?.inputSchema).toMatchObject({
    type: "object",
    required: ["operationId"],
    additionalProperties: false,
    properties: {
      pathParams: { type: "object", additionalProperties: { type: "string" } },
      query: {
        type: "object",
        additionalProperties: expect.objectContaining({
          anyOf: expect.arrayContaining([{ type: "array", items: { type: "string" } }]),
        }),
      },
    },
  });
  expect(request?.outputSchema).toBeUndefined();
  expect(tools.find((tool) => tool.name === "send_message")?.inputSchema).toMatchObject({
    properties: { attachments: { items: { additionalProperties: false } } },
  });
  expect(
    (
      await call("daemon_request", {
        operationId: "get_session",
        pathParams: { sessionId: session.id },
      })
    ).structuredContent,
  ).toMatchObject({ ok: true, status: 200, body: { id: session.id } });
  const query = { view: "dashboard", limit: 2, includeCompleted: false };
  expect(
    (await call("daemon_request", { operationId: "list_sessions", query })).isError,
  ).toBeUndefined();
  const expectedQuery = new URLSearchParams({
    view: "dashboard",
    limit: "2",
    includeCompleted: "false",
  });
  expect(fixture.calls.at(-1)?.path).toBe(`/sessions?${expectedQuery}`);
  const links = [
    "board-task=https://example.com/task?a=b",
    "board-role=https://example.com/role/reviewer",
  ];
  for (const [name, args] of [
    ["list_sessions", { includeCompleted: true, link: links }],
    ["daemon_request", { operationId: "list_sessions", query: { link: links } }],
  ] as const) {
    expect((await call(name, args)).isError).toBeUndefined();
    const params = new URL(fixture.calls.at(-1)?.path ?? "", "http://localhost").searchParams;
    expect(params.getAll("link")).toEqual(links);
  }
  for (const optional of [{}, { pathParams: {}, query: {} }]) {
    expect(
      (await call("daemon_request", { operationId: "list_projects", ...optional })).isError,
    ).toBeUndefined();
    expect(fixture.calls.at(-1)?.path).toBe("/projects");
  }
});
it("forwards summary paging and keeps legacy list arguments and encoding", async () => {
  const { fixture, call } = await setup();
  const body = { sessions: [{ id: session.id, taskMatches: true }], nextCursor: "fixture-next" };
  fixture.state.override = (path) =>
    new URL(path, "http://localhost").searchParams.get("view") === "summary"
      ? { value: body, headers: { "x-spur-lifecycle-instance-id": "fixture-instance" } }
      : undefined;
  const summary = {
    view: "summary",
    project: ["test", "other"],
    state: ["stopped", "waiting"],
    scope: "all",
    limit: 3,
    cursor: "fixture-cursor",
    search: "fixture task",
    link: ["tracker", "pr"],
  };
  for (const [tool, args, query] of [
    ["list_sessions", summary, summary],
    [
      "daemon_request",
      { operationId: "list_sessions", query: { ...summary, checkHistory: "1" } },
      { ...summary, checkHistory: "1" },
    ],
  ] as const) {
    const output = await call(tool, args);
    expect(output.isError).toBeUndefined();
    expect(output.structuredContent).toMatchObject({
      body,
      headers: { "x-spur-lifecycle-instance-id": "fixture-instance" },
    });
    expect(output.content).toEqual([
      { type: "text", text: JSON.stringify(output.structuredContent) },
    ]);
    const forwarded = new URL(fixture.calls.at(-1)?.path ?? "", "http://localhost");
    expect(forwarded.pathname).toBe("/sessions");
    for (const [key, value] of Object.entries(query)) {
      expect(forwarded.searchParams.getAll(key)).toEqual(
        Array.isArray(value) ? value : [String(value)],
      );
    }
  }
  for (const [args, path] of [
    [{}, "/sessions"],
    [{ view: "full", includeCompleted: false }, "/sessions?view=full&includeCompleted=0"],
    [{ view: "dashboard", includeCompleted: true }, "/sessions?view=dashboard&includeCompleted=1"],
  ] as const) {
    expect((await call("list_sessions", args)).structuredContent).toMatchObject({
      body: fixture.state.sessions,
    });
    expect(fixture.calls.at(-1)?.path).toBe(path);
  }
  const callsBefore = fixture.calls.length;
  expect((await call("list_sessions", { view: "summary", limit: 101 })).isError).toBe(true);
  expect(fixture.calls).toHaveLength(callsBefore);
});

it("rejects invalid SDK arguments before daemon access and retains gateway error messages", async () => {
  const { fixture, call } = await setup();
  for (const args of [
    {},
    { operationId: 1 },
    { operationId: "get_session", pathParams: { sessionId: 1 } },
    { operationId: "list_sessions", query: { view: {} } },
    { operationId: "list_sessions", query: { view: null } },
    { operationId: "list_sessions", query: { limit: Infinity } },
    { operationId: "list_projects", extra: true },
  ]) {
    const before = fixture.calls.length;
    const result = await call("daemon_request", args);
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      expect.objectContaining({ type: "text", text: expect.stringContaining("Invalid arguments") }),
    ]);
    expect(fixture.calls).toHaveLength(before);
  }
  for (const [args, message] of [
    [{ operationId: "unknown" }, "Unknown daemon operation; use describe_operations"],
    [
      {
        operationId: "issue_auth_lease",
        body: { provider: "codex", leaseId: `lease_${"0".repeat(32)}`, ownerDir: "/tmp" },
      },
      "Unknown daemon operation; use describe_operations",
    ],
    [{ operationId: "get_session", pathParams: { sessionId: ".." } }, "Invalid path segment"],
    [
      { operationId: "list_projects", body: null, bodyHandle: "upload" },
      "Use body or bodyHandle, not both",
    ],
  ] as const) {
    const before = fixture.calls.length;
    expect((await call("daemon_request", args)).structuredContent).toMatchObject({
      ok: false,
      message,
    });
    expect(fixture.calls).toHaveLength(before);
  }
});
it("exposes all projects, raw conversation and complete operator requests without inherited identity", async () => {
  const { fixture, call, client } = await setup();
  expect((await client.listTools()).tools).toHaveLength(17);
  const projects = (await call("list_projects")).structuredContent;
  expect(projects).toMatchObject({ ok: true, status: 200, body: fixture.state.projects });
  expect((await call("get_session", { sessionId: "loose-one" })).isError).toBeUndefined();
  await call("get_conversation", { sessionId: session.id });
  expect(fixture.calls.at(-1)?.path).toBe(`/sessions/${session.id}/conversation`);
  const body = {
    project: "test",
    prompt: "task",
    agent: "codex",
    authAccountId: "saved-work-account",
    model: "auto",
    reasoningEffort: "high",
    mode: "manager",
    branch: "feature/test",
    steps: ["true"],
    planMode: true,
    restrictWrites: false,
    overrides: { worktree: true },
    bootstrap: true,
  };
  await call("spawn_session", body);
  expect(fixture.calls.at(-1)).toMatchObject({ path: "/sessions/background", body });
  await call("spawn_session", { ...body, background: false });
  expect(fixture.calls.at(-1)).toMatchObject({ path: "/sessions", body });
  await call("send_message", {
    sessionId: session.id,
    message: "followup",
    queue: true,
    interrupt: false,
    attachments: [{ name: "x", data: "eA==", extra: true }],
  });
  expect(fixture.calls.at(-1)?.body).toEqual({
    message: "followup",
    queue: true,
    interrupt: false,
    attachments: [{ name: "x", data: "eA==" }],
  });
  for (const request of fixture.calls) {
    expect(request.headers["x-spur-origin"]).toBe("mcp");
    expect(request.headers["x-spur-caller-session"]).toBeUndefined();
  }
});
it("routes task-status catalog operations without synthesizing an agent caller from process or body", async () => {
  const { fixture, call } = await setup();
  vi.stubEnv("SPUR_SESSION", session.id);
  vi.stubEnv("SPUR_AGENT_LAUNCH_ID", "current-launch-id");
  const path = `/sessions/${session.id}/task-status`;
  fixture.state.override = (actualPath, method) =>
    actualPath !== path
      ? undefined
      : method === "GET"
        ? { status: 200, value: { revision: 4, state: "completed" } }
        : { status: 403, value: { code: "task_status_forbidden", error: "Agent caller required" } };
  expect(
    (
      await call("daemon_request", {
        operationId: "get_task_status",
        pathParams: { sessionId: session.id },
      })
    ).structuredContent,
  ).toMatchObject({ ok: true, status: 200, body: { revision: 4, state: "completed" } });
  expect(fixture.calls.at(-1)).toMatchObject({ path, method: "GET" });
  const body = {
    state: "needs_input",
    revision: 4,
    agentLaunchId: "current-launch-id",
    callerSessionId: session.id,
  };
  expect(
    (
      await call("daemon_request", {
        operationId: "set_task_status",
        pathParams: { sessionId: session.id },
        body,
      })
    ).structuredContent,
  ).toMatchObject({ ok: false, status: 403, body: { code: "task_status_forbidden" } });
  const sent = fixture.calls.at(-1);
  expect(sent).toMatchObject({ path, method: "POST", body });
  expect(sent?.headers["x-spur-origin"]).toBe("mcp");
  expect(sent?.headers["x-spur-caller-session"]).toBeUndefined();
  const before = fixture.calls.length;
  expect(
    (
      await call("daemon_request", {
        operationId: "set_task_status",
        pathParams: { sessionId: session.id },
        body,
        callerSessionId: session.id,
      })
    ).isError,
  ).toBe(true);
  expect(fixture.calls).toHaveLength(before);
});

it("preserves daemon status/message and never follows redirects or replays mutations", async () => {
  const { fixture, call } = await setup();
  for (const status of [400, 403, 404, 409, 500, 302]) {
    fixture.state.override = (path) =>
      path === "/sessions/background"
        ? { status, value: { error: `daemon ${status}` } }
        : undefined;
    const before = fixture.calls.length;
    expect(
      (await call("spawn_session", { project: "test", prompt: "x" })).structuredContent,
    ).toMatchObject({ ok: false, status, body: { error: `daemon ${status}` } });
    expect(fixture.calls.slice(before).filter((request) => request.method === "POST")).toHaveLength(
      1,
    );
  }
});
it("forwards accepted queued spawn identity and durable receipt without treating it as launched", async () => {
  const { fixture, call } = await setup();
  const accepted = {
    id: "test-queued",
    status: "spawning",
    spawnReceipt: { version: 1, acceptedAt: "2026-10-19T09:00:00.000Z" },
    spawnIntent: { version: 1, phase: "queued" },
  };
  fixture.state.override = (path) =>
    path === "/sessions" || path === "/sessions/background"
      ? { status: 201, value: accepted }
      : undefined;
  for (const background of [true, false]) {
    const before = fixture.calls.length;
    const result = await call("spawn_session", { project: "test", prompt: "queued", background });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ ok: true, status: 201, body: accepted });
    expect(fixture.calls.slice(before).filter((request) => request.method === "POST")).toHaveLength(
      1,
    );
  }
});
it("discovers and invokes scoped Cron editor operations with nullable overrides and preserved errors", async () => {
  const { fixture, call } = await setup();
  const query = { project: "project space", source: "nightly/name", trigger: "audit&review" };
  const path = `/projects/cron/edit?${new URLSearchParams(query)}`;
  for (const operationId of ["get_cron_job_draft", "save_cron_job_draft"]) {
    const description = await call("describe_operations", { operationId });
    expect(description.structuredContent).toMatchObject({
      total: 1,
      operations: [
        {
          operationId,
          path: "/projects/cron/edit",
          query: [
            { name: "project", required: true },
            { name: "source", required: true },
            { name: "trigger", required: false },
          ],
        },
      ],
    });
  }
  const blocks = [{ prompt: "Inspect task", agent: null, model: null, reasoningEffort: null }];
  const draft = {
    projectId: query.project,
    sourceId: query.source,
    triggerId: query.trigger,
    ownerPath: "spur.yaml",
    revision: "a".repeat(64),
    schedule: "0 4 * * *",
    sourceTriggerIds: [query.trigger],
    blocks,
  };
  fixture.state.override = (url, method) =>
    url === path
      ? {
          status: 200,
          value: method === "PATCH" ? { ...draft, saved: true, activation: "applied" } : draft,
        }
      : undefined;
  expect(
    (await call("daemon_request", { operationId: "get_cron_job_draft", query })).structuredContent,
  ).toMatchObject({ ok: true, status: 200, body: draft });
  expect(fixture.calls.at(-1)).toMatchObject({ method: "GET", path, body: undefined });
  const body = { revision: draft.revision, schedule: draft.schedule, blocks };
  expect(
    (await call("daemon_request", { operationId: "save_cron_job_draft", query, body }))
      .structuredContent,
  ).toMatchObject({ ok: true, status: 200, body: { saved: true, activation: "applied", blocks } });
  expect(fixture.calls.at(-1)).toMatchObject({ method: "PATCH", path, body });
  for (const status of [409, 422]) {
    const error = {
      error: "Config cannot be saved",
      code: status === 409 ? "config_changed" : "invalid_schedule",
      field: "schedule",
    };
    fixture.state.override = (url) => (url === path ? { status, value: error } : undefined);
    const before = fixture.calls.filter((request) => request.method === "PATCH").length;
    expect(
      (await call("daemon_request", { operationId: "save_cron_job_draft", query, body }))
        .structuredContent,
    ).toMatchObject({ ok: false, status, body: error });
    expect(fixture.calls.filter((request) => request.method === "PATCH")).toHaveLength(before + 1);
  }
});
it("discovers and forwards Page source bind/detach through the existing SDK gateway", async () => {
  const { fixture, call } = await setup();
  expect(
    (await call("describe_operations", { operationId: "update_page_source" })).structuredContent,
  ).toMatchObject({
    total: 1,
    operations: [
      {
        operationId: "update_page_source",
        method: "PATCH",
        path: "/pages/{pageId}/source",
        body: { fields: [{ name: "path", type: "string|null", required: true }] },
      },
    ],
  });
  const pageId = "page space/segment";
  const path = `/pages/${encodeURIComponent(pageId)}/source`;
  for (const body of [{ path: "/path/to/site" }, { path: null }]) {
    const summary = {
      id: "films",
      url: "/p/films/",
      ...(body.path === null ? {} : { source: body, sync: { state: "error" } }),
    };
    fixture.state.override = (url) => (url === path ? { status: 200, value: summary } : undefined);
    expect(
      (
        await call("daemon_request", {
          operationId: "update_page_source",
          pathParams: { pageId },
          body,
        })
      ).structuredContent,
    ).toMatchObject({ ok: true, status: 200, body: summary });
    expect(fixture.calls.at(-1)).toMatchObject({ method: "PATCH", path, body });
  }
  for (const pathParams of [{}, { pageId: "" }, { pageId: ".." }, { pageId: "bad\n" }]) {
    const before = fixture.calls.length;
    expect(
      (
        await call("daemon_request", {
          operationId: "update_page_source",
          pathParams,
          body: { path: null },
        })
      ).structuredContent,
    ).toMatchObject({ ok: false });
    expect(fixture.calls).toHaveLength(before);
  }
  for (const status of [400, 404]) {
    const error = { error: status === 400 ? "Invalid source path" : "Page not found" };
    fixture.state.override = (url) => (url === path ? { status, value: error } : undefined);
    const body = { path: status === 400 ? 3 : null };
    expect(
      (
        await call("daemon_request", {
          operationId: "update_page_source",
          pathParams: { pageId },
          body,
        })
      ).structuredContent,
    ).toMatchObject({ ok: false, status, body: error });
    expect(fixture.calls.at(-1)).toMatchObject({ method: "PATCH", path, body });
  }
});
it("forwards every catalog example to a fixed method/template preserving fields", async () => {
  const fixture = await mcpFixture();
  cleanups.push(fixture.close);
  const gateway = await McpGateway.create(fixture.configPath);
  cleanups.push(() => gateway.close());
  fixture.state.override = (path) =>
    path === "/info" ? undefined : { status: 200, value: { id: session.id } };
  for (const operation of DAEMON_OPERATIONS) {
    for (const example of operation.examples) {
      // Write receipts additionally inspect the existing conversation baseline.
      fixture.state.override = (path) =>
        path === "/info"
          ? undefined
          : path.includes("/conversation")
            ? { value: { totalEntries: 0, messages: [] } }
            : { status: 200, value: { id: session.id } };
      await gateway.dispatch(
        { operationId: operation.operationId, ...example },
        AbortSignal.timeout(5000),
      );
      const request = fixture.calls.at(-1);
      if (!request) throw new Error("Missing daemon request");
      let path = operation.path;
      for (const name of operation.pathParams) {
        const value = example.pathParams?.[name];
        if (!value) throw new Error("Missing example path parameter");
        path = path.replace(
          `{${name}}`,
          operation.catchAllPathParams?.includes(name)
            ? value.split("/").map(encodeURIComponent).join("/")
            : encodeURIComponent(value),
        );
      }
      const query = new URLSearchParams(example.query);
      if (query.size) path += `?${query}`;
      expect(request).toMatchObject({ method: operation.method, path });
      expect(request.body).toEqual(example.body);
    }
  }
});
it("rejects unknown operation/path traversal/wrong-instance before mutation and survives daemon outage", async () => {
  const { fixture, call } = await setup();
  for (const args of [
    { operationId: "https://evil.test" },
    { operationId: "get_session", pathParams: { sessionId: ".." } },
    { operationId: "get_session", pathParams: { sessionId: "x", extra: "y" } },
  ])
    expect((await call("daemon_request", args)).isError).toBe(true);
  fixture.state.info.configPath = "/absent";
  expect((await call("spawn_session", { project: "test" })).isError).toBe(true);
  expect(fixture.calls.filter((request) => request.method === "POST")).toHaveLength(0);
  fixture.state.info.configPath = fixture.configPath;
  expect((await call("list_projects")).isError).toBeUndefined();
});
it("returns uncertain transport writes once and preserves large mutation response handles", async () => {
  const fixture = await mcpFixture();
  cleanups.push(fixture.close);
  const gateway = await McpGateway.create(fixture.configPath);
  cleanups.push(() => gateway.close());
  const controller = new AbortController();
  fixture.state.override = (_path, method) => {
    if (method !== "POST") return undefined;
    controller.abort(new Error("Caller cancelled after mutation receipt"));
    return { hold: true };
  };
  const uncertain = await gateway.dispatch(
    { operationId: "spawn_background_session", body: { project: "test", prompt: "x" } },
    controller.signal,
  );
  expect(uncertain).toMatchObject({ ok: false, transportError: true, uncertainWrite: true });
  expect(fixture.calls.filter((call) => call.method === "POST")).toHaveLength(1);
  fixture.state.override = (_path, method) =>
    method === "POST"
      ? { value: { ...session, diagnostic: "x".repeat(9 * 1024 * 1024) } }
      : undefined;
  const large = await gateway.dispatch(
    { operationId: "spawn_background_session", body: { project: "test", prompt: "x" } },
    AbortSignal.timeout(5000),
  );
  expect(large).toMatchObject({
    ok: true,
    status: 200,
    responseId: expect.any(String),
    totalBytes: expect.any(Number),
  });
  expect(fixture.calls.filter((call) => call.method === "POST")).toHaveLength(2);
});
it("keeps all catalog descriptions and status identities within the serialized MCP budget", async () => {
  const { fixture, call } = await setup();
  for (const operation of AGENT_OPERATIONS) {
    const description = await call("describe_operations", { operationId: operation.operationId });
    expect(description.isError).toBeUndefined();
    expect(Buffer.byteLength(JSON.stringify(description))).toBeLessThanOrEqual(131072);
  }
  expect((await call("describe_operations", { operationId: "issue_auth_lease" })).isError).toBe(
    true,
  );
  for (let offset = 0; offset < AGENT_OPERATIONS.length; offset += 50) {
    const description = await call("describe_operations", { offset, limit: 50 });
    expect(description.isError).toBeUndefined();
    expect(Buffer.byteLength(JSON.stringify(description))).toBeLessThanOrEqual(131072);
  }
  fixture.state.override = (path) =>
    path === "/info"
      ? {
          value: {
            ...fixture.state.info,
            tags: [{ name: "large", description: "\0".repeat(32768) }],
          },
        }
      : undefined;
  const status = await call("mcp_status");
  expect(status.isError).toBeUndefined();
  expect(Buffer.byteLength(JSON.stringify(status))).toBeLessThanOrEqual(131072);
  expect(status.structuredContent).toMatchObject({ daemon: { configPath: fixture.configPath } });
  expect(JSON.stringify(status)).not.toContain("tags");
});
