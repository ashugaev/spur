// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DELETE, PUT } from "@/app/api/tasks/[project]/agents/[agentId]/route";
import { GET as readAgents } from "@/app/api/tasks/[project]/agents/route";
import { GET as readStatuses } from "@/app/api/tasks/[project]/statuses/route";
import { spurRequest } from "@/lib/spur-daemon";

vi.mock("@/lib/spur-daemon", () => ({ spurRequest: vi.fn() }));

const upstream = vi.mocked(spurRequest);
const collection = { params: Promise.resolve({ project: "demo" }) };
const item = { params: Promise.resolve({ project: "demo", agentId: "reviewer" }) };
const route = "http://spur.test/api/tasks/demo/agents/reviewer";

beforeEach(() => {
  upstream.mockReset();
});

describe("task agent browser routes", () => {
  it("forwards project reads including an encoded colon", async () => {
    upstream.mockImplementation(async () => Response.json({ project: "demo:sample" }));
    const context = { params: Promise.resolve({ project: "demo%3Asample" }) };
    const request = new Request("http://spur.test/api/tasks/demo%3Asample/agents");
    expect(await (await readAgents(request, context)).json()).toEqual({ project: "demo:sample" });
    expect(upstream).toHaveBeenCalledWith("/tasks/demo%3Asample/agents", {
      method: "GET",
      headers: {},
      signal: request.signal,
    });
    await readStatuses(request, context);
    expect(upstream).toHaveBeenLastCalledWith("/tasks/demo%3Asample/statuses", expect.any(Object));
  });

  it("supports guarded JSON PUT and preserves the daemon status and reason", async () => {
    const body = JSON.stringify({ expectedRevision: 2, name: "Code review" });
    const error = { code: "revision_conflict", revision: 3, error: "Agent is at revision 3" };
    upstream.mockResolvedValueOnce(Response.json(error, { status: 409 }));
    const request = new Request(route, {
      method: "PUT",
      headers: { "content-type": "application/json", "sec-fetch-site": "same-origin" },
      body,
    });
    const response = await PUT(request, item);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual(error);
    expect(upstream).toHaveBeenCalledWith("/tasks/demo/agents/reviewer", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body,
      signal: request.signal,
    });
  });

  it("refuses untrusted writes and invalid segment parameters at the browser boundary", async () => {
    expect(
      (
        await PUT(
          new Request(route, { method: "PUT", headers: { "sec-fetch-site": "cross-site" } }),
          item,
        )
      ).status,
    ).toBe(403);
    expect((await PUT(new Request(route, { method: "PUT", body: "plain" }), item)).status).toBe(
      415,
    );
    const request = new Request(route, {
      method: "DELETE",
      headers: { origin: "https://other.test", host: "spur.test" },
    });
    expect((await DELETE(request, item)).status).toBe(403);
    const invalid = { params: Promise.resolve({ project: "", agentId: "reviewer" }) };
    expect((await DELETE(request, invalid)).status).toBe(404);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("forwards DELETE with its revision parameter and no JSON body", async () => {
    upstream.mockResolvedValueOnce(
      Response.json({ project: "demo", id: "reviewer", deleted: true }),
    );
    const request = new Request(`${route}?expectedRevision=3`, { method: "DELETE" });
    expect((await DELETE(request, item)).status).toBe(200);
    expect(upstream).toHaveBeenCalledWith("/tasks/demo/agents/reviewer?expectedRevision=3", {
      method: "DELETE",
      headers: {},
      signal: request.signal,
    });
  });
});
