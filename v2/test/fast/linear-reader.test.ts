import { describe, expect, it, vi } from "vitest";
import {
  bindLinearReader,
  linearExternalId,
  parseLinearExternalId,
} from "../../src/backlog/linear.js";

const filter = {
  organizationId: "org",
  teamId: "team",
  trackerProjectId: "project",
  stateIds: ["ready", "open"],
};
const organization = { id: "org" };
const team = { id: "team" };
const project = { id: "project" };
const states = filter.stateIds.map((id) => ({ id, team }));
const owner = { ...team, projects: { nodes: [project] }, states: { nodes: states } };
const membership = { organization, team: owner };
const row = {
  id: "opaque",
  identifier: "DEV-2",
  title: "  title  ",
  url: "https://linear.app/example/issue/DEV-2/title",
  team,
  project,
  state: { id: "ready" },
};

function page(nodes: unknown[], endCursor: string | null = null, hasNextPage = false) {
  return { organization, issues: { nodes, pageInfo: { endCursor, hasNextPage } } };
}

function fixture(...replies: unknown[]) {
  const controller = new AbortController();
  const transport = vi.fn(async (_url: string, _init: RequestInit) => {
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    if (reply instanceof Response) return reply;
    return Response.json({ data: reply });
  });
  const reader = bindLinearReader(filter, "fixture-only", transport);
  return { controller, transport, read: () => reader.read(controller.signal) };
}

const schemaFailure = { ok: false, failure: { reason: "schema", retry: "blocked" } };
const scopeFailure = { ok: false, failure: { reason: "scope", retry: "blocked" } };
const cancelled = { ok: false, failure: { reason: "cancelled", retry: "discard" } };
const quota = { ok: false, failure: { reason: "quota", retry: "bucket" } };

describe("bound Linear reader", () => {
  it("checks ownership once, binds filters, restarts at page one and ignores display renames", async () => {
    const renamed = { ...row, identifier: "NEW-7", url: "https://linear.app/org/issue/NEW-7" };
    const other = { ...row, id: "second", identifier: "DEV-1" };
    const { read, transport } = fixture(
      membership,
      page([row], "opaque /+=", true),
      page([row, other], "next", true),
      page([renamed]),
      page([]),
    );
    const first = await read();
    const externalId = "linear:v1:" + Buffer.from('["org","opaque"]').toString("base64url");
    expect(first).toEqual({
      ok: true,
      items: [
        { externalId, key: "DEV-2", title: "title", url: row.url },
        {
          externalId: "linear:v1:" + Buffer.from('["org","second"]').toString("base64url"),
          key: "DEV-1",
          title: "title",
          url: row.url,
        },
      ],
      truncated: true,
    });
    expect(transport).toHaveBeenCalledTimes(3);
    expect(await read()).toEqual({
      ok: true,
      items: [{ externalId, key: "NEW-7", title: "title", url: renamed.url }],
      truncated: false,
    });
    expect(await read()).toEqual({ ok: true, items: [], truncated: false });
    expect(transport).toHaveBeenCalledTimes(5);
    for (const [index, [url, init]] of transport.mock.calls.entries()) {
      expect(url).toBe("https://api.linear.app/graphql");
      expect(init).toMatchObject({
        method: "POST",
        redirect: "error",
        headers: { Authorization: "fixture-only", "Content-Type": "application/json" },
      });
      expect(init.body).not.toMatch(/mutation|fixture-only/i);
      const variables = { team: "team", project: "project", states: ["ready", "open"] };
      if (index === 0) {
        expect(init.body).toContain("query Scope");
        expect(init.body).toContain(JSON.stringify({ ...variables, count: 2 }));
      } else {
        expect(init.body).toContain("issues(first: 50, after: $after");
        expect(init.body).toContain("team: {id: {eq: $team}}");
        expect(init.body).toContain("project: {id: {eq: $project}}");
        expect(init.body).toContain("state: {id: {in: $states}}");
        expect(init.body).toContain(
          JSON.stringify({ ...variables, after: index === 2 ? "opaque /+=" : null }),
        );
      }
    }
  });

  it("caps a full scan at 100 rows", async () => {
    const rows = Array.from({ length: 100 }, (_, i) => ({ ...row, id: String(i) }));
    const { read } = fixture(membership, page(rows.slice(0, 50), "a", true), page(rows.slice(50)));
    const result = await read();
    expect(result).toMatchObject({ ok: true, truncated: false });
    if (result.ok) expect(result.items).toHaveLength(100);
  });

  it.each([
    { organizationId: "" },
    { teamId: " " },
    { trackerProjectId: "" },
    { stateIds: [] },
    { stateIds: ["ready", "ready"] },
    { stateIds: [""] },
  ])("rejects invalid configuration before transport %j", async (change) => {
    const transport = vi.fn();
    const reader = bindLinearReader({ ...filter, ...change }, "fixture-only", transport);
    expect(await reader.read(new AbortController().signal)).toEqual({
      ok: false,
      failure: { reason: "configuration", retry: "blocked" },
    });
    expect(transport).not.toHaveBeenCalled();
  });

  it.each([
    { organization: { id: "wrong" } },
    { team: { ...owner, id: "wrong" } },
    { team: { ...owner, projects: { nodes: [] } } },
    { team: { ...owner, projects: { nodes: [{ id: "wrong" }] } } },
    { team: { ...owner, states: { nodes: states.slice(1) } } },
    { team: { ...owner, states: { nodes: [states[0], states[0]] } } },
    { team: { ...owner, states: { nodes: states.map((s) => ({ ...s, team: project })) } } },
  ])("fails closed on inaccessible filters %j", async (change) => {
    const { read, transport } = fixture({ ...membership, ...change }, page([]));
    expect(await read()).toEqual(scopeFailure);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it.each([
    { ...page([]), organization: { id: "wrong" } },
    page([{ ...row, team: project }]),
    page([{ ...row, project: team }]),
    page([{ ...row, state: { id: "closed" } }]),
  ])("checks page scope %j", async (data) => {
    expect(await fixture(membership, data).read()).toEqual(scopeFailure);
  });

  it.each([
    page([row], null, true),
    page([row], "cursor", true),
    page([], "new", true),
    page([]),
    page([{ ...row, title: "conflict" }]),
    page([{ ...row, state: { id: "open" } }]),
    page([{ ...row, id: "" }]),
    page([{ ...row, project: null }]),
    page(Array(51).fill(row)),
    new Response("{"),
    Response.json({ data: page([row]), errors: [{ message: "private text" }] }),
  ])("discards the entire scan on invalid page two %#", async (data) => {
    expect(await fixture(membership, page([row], "cursor", true), data).read()).toEqual(
      schemaFailure,
    );
  });

  it.each([
    "http://linear.app/org/issue/X",
    "https://linear.app.evil.example/org/issue/X",
    "https://user@linear.app/org/issue/X",
    "https://linear.app/org/issue/X?secret=private",
    "https://linear.app/settings",
    "invalid",
  ])("rejects unsafe links %s", async (url) => {
    expect(await fixture(membership, page([{ ...row, url }])).read()).toEqual(schemaFailure);
  });

  it.each([
    [new Error("private text"), "transport", "binding"],
    [new DOMException("private text", "TimeoutError"), "timeout", "binding"],
    [new Response("private text", { status: 503 }), "unavailable", "binding"],
    [new Response("private text", { status: 401 }), "auth", "blocked"],
    [new Response("private text", { status: 403 }), "auth", "blocked"],
  ] as const)("returns sanitized failures %#", async (response, reason, retry) => {
    expect(await fixture(membership, page([row], "next", true), response).read()).toEqual({
      ok: false,
      failure: { reason, retry },
    });
  });

  it.each([200, 400])("detects HTTP %i GraphQL throttling without data", async (status) => {
    const errors = [{ message: "private", extensions: { code: "RATELIMITED" } }];
    expect(await fixture(Response.json({ errors }, { status })).read()).toEqual(quota);
  });

  it("excludes healthy global buckets from the endpoint throttle window", async () => {
    const reset = String(Date.now() + 3_600_000);
    const headers = {
      "Retry-After": "10",
      "X-RateLimit-Requests-Remaining": "12",
      "X-RateLimit-Requests-Reset": reset,
      "X-RateLimit-Complexity-Remaining": "800",
      "X-RateLimit-Complexity-Reset": reset,
      "X-RateLimit-Endpoint-Requests-Remaining": "0",
      "X-RateLimit-Endpoint-Requests-Reset": String(Date.now() + 5_000),
    };
    const { read } = fixture(new Response(null, { status: 429, headers }));
    expect(await read()).toEqual({
      ok: false,
      failure: { ...quota.failure, retryAfterMs: 10_000 },
    });
  });

  it("keeps the latest valid quota deadline even after cancellation", async () => {
    const { controller, read, transport } = fixture();
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    try {
      transport.mockImplementationOnce(async () => {
        controller.abort();
        return new Response(null, {
          status: 429,
          headers: {
            "Retry-After": "15",
            "X-RateLimit-Requests-Remaining": "0",
            "X-RateLimit-Requests-Reset": "1800000020000",
            "X-RateLimit-Complexity-Reset": "invalid",
          },
        });
      });
      expect(await read()).toEqual({
        ok: false,
        failure: { ...quota.failure, retryAfterMs: 20000 },
      });
    } finally {
      clock.mockRestore();
    }
  });

  it.each([429, 503])("releases HTTP %i streams without awaiting cleanup", async (status) => {
    const cancel = vi.fn(() => {
      if (status === 503) throw new Error("private cleanup failure");
      return new Promise<void>(() => {});
    });
    const response = new Response(new ReadableStream({ cancel }), { status });
    const { read } = fixture(membership, response);
    expect(await read()).toEqual(
      status === 429 ? quota : { ok: false, failure: { reason: "unavailable", retry: "binding" } },
    );
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("honors the request deadline through a pending body read", async () => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    const { read, transport, controller } = fixture();
    const observed = vi.fn();
    try {
      transport.mockImplementationOnce(async (_, { signal }) => {
        const body = new ReadableStream(
          {
            start(stream) {
              signal?.addEventListener("abort", () => {
                observed();
                stream.error(new Error("body interrupted"));
              });
            },
            pull() {
              deadline.abort();
            },
          },
          { highWaterMark: 0 },
        );
        return new Response(body);
      });
      expect(await read()).toEqual({ ok: false, failure: { reason: "timeout", retry: "binding" } });
      expect(timeout).toHaveBeenCalledWith(30_000);
      expect(observed).toHaveBeenCalledOnce();
      expect(controller.signal.aborted).toBe(false);
    } finally {
      timeout.mockRestore();
    }
  });

  it.each([
    { stage: "scope", before: [], data: null },
    { stage: "invalid page", before: [membership], data: null },
    { stage: "wrong scope", before: [membership], data: page([{ ...row, team: project }]) },
    { stage: "final page", before: [membership, page([row], "a", true)], data: page([row]) },
  ])("discards $stage cancelled before reader resumption", async ({ before, data }) => {
    const response = new Response();
    const { controller, read } = fixture(...before, response);
    vi.spyOn(response, "json").mockImplementation(() => {
      // Let the request continuation run first, then abort before read resumes.
      queueMicrotask(() => queueMicrotask(() => controller.abort()));
      return Promise.resolve({ data });
    });
    expect(await read()).toEqual(cancelled);
  });

  it("drops page one when cancelled on page two", async () => {
    const { controller, read, transport } = fixture();
    transport
      .mockResolvedValueOnce(Response.json({ data: membership }))
      .mockResolvedValueOnce(Response.json({ data: page([row], "a", true) }))
      .mockImplementationOnce(async () => {
        controller.abort();
        return Response.json({ data: page([row]) });
      });
    expect(await read()).toEqual(cancelled);
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it("discards cancelled reads before and during transport", async () => {
    const { controller, read, transport } = fixture();
    transport.mockImplementationOnce(async () => {
      controller.abort();
      return Response.json({ data: membership });
    });
    expect(await read()).toEqual(cancelled);
    expect(transport.mock.calls[0]?.[1].signal?.aborted).toBe(true);
    expect(await read()).toEqual(cancelled);
    expect(transport).toHaveBeenCalledTimes(1);
  });
});

describe("Linear external id", () => {
  const encode = (value: unknown) =>
    "linear:v1:" + Buffer.from(JSON.stringify(value)).toString("base64url");

  it("round-trips organization and issue ids", () => {
    const value = linearExternalId("org", "issue-1");
    expect(parseLinearExternalId(value)).toEqual({ organizationId: "org", issueId: "issue-1" });
  });

  it("rejects malformed values", () => {
    const canonical = linearExternalId("org", "issue-1");
    for (const value of [
      "",
      canonical.replace("linear:v1:", "linear:v2:"),
      canonical.slice("linear:v1:".length),
      canonical + "=",
      "linear:v1:!!!",
      "linear:v1:" + Buffer.from("not json").toString("base64url"),
      encode(["org"]),
      encode(["org", "issue", "extra"]),
      encode(["org", 1]),
      encode(["org", "bad id"]),
      encode(["", "issue"]),
      encode({ 0: "org", 1: "issue" }),
      "linear:v1:" + Buffer.from('["org", "issue"]').toString("base64url"),
    ]) {
      expect(parseLinearExternalId(value)).toBeNull();
    }
  });
});
