import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sessionTags } from "@/lib/session-tags";
import { toDashboardSession, type SpurSessionView } from "@/lib/types";

function view(id: string, tags: string[] = [], instanceId = "first"): SpurSessionView {
  return {
    id,
    lifecycle: { instanceId, revision: 0, operation: null },
    workspaceId: id.startsWith("desk-") ? "desk" : id,
    project: "test",
    agent: "codex",
    prompt: id,
    branch: "main",
    worktree: true,
    tmuxSession: id,
    status: "running",
    state: "working",
    createdAt: "2026-12-28T00:00:00.000Z",
    updatedAt: "2026-12-28T00:00:00.000Z",
    lastActivityAt: "2026-12-28T00:00:00.000Z",
    runtimeAlive: true,
    workspaceExists: true,
    worktreePath: "/tmp/test",
    slots: { title: id, links: [], tags },
  };
}

describe("shared session tags", () => {
  afterEach(() => vi.restoreAllMocks());

  it("projects workspace siblings, fences equal revision polls, and leaves unrelated and frozen rows alone", async () => {
    const client = new QueryClient();
    const controller = sessionTags(client);
    const first = view("desk-first");
    const sibling = view("desk-sibling");
    const frozen: SpurSessionView = { ...view("desk-closed", ["frozen"]), status: "completed" };
    const unrelated = view("unrelated");
    const keys = [["sessions"], ["sessions", "closed", "test"], ["dashboard-project-facets"]];
    for (const key of keys)
      client.setQueryData(key, {
        revision: "history",
        sessions: [first, sibling, frozen, unrelated],
      });
    controller.observe("first", [first, sibling, frozen, unrelated], controller.beginRead());

    const post = Promise.withResolvers<Response>();
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      if (url === "/api/sessions/desk-first/tags") return post.promise;
      if (url === "/api/sessions/unrelated/tags")
        return Response.json(view("unrelated", ["separate"]));
      throw new Error(`Unexpected fetch: ${String(url)}`);
    });
    const editing = controller.apply(toDashboardSession(first), { add: ["bug"] });
    expect(sessionTags(client).project(toDashboardSession(sibling)).tags).toEqual(["bug"]);
    expect(controller.isPending(toDashboardSession(sibling))).toBe(true);
    expect(controller.isPending(toDashboardSession(frozen))).toBe(true);
    await controller.apply(toDashboardSession(sibling), { add: ["duplicate"] });
    await controller.apply(toDashboardSession(frozen), { add: ["duplicate"] });
    await controller.apply(toDashboardSession(unrelated), { add: ["separate"] });
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const key of keys) {
      const cache = client.getQueryData<{ revision: string; sessions: SpurSessionView[] }>(key);
      expect(cache?.revision).toBe("history");
      expect(cache?.sessions.map((row) => row.slots?.tags)).toEqual([
        ["bug"],
        ["bug"],
        ["frozen"],
        ["separate"],
      ]);
    }

    const late = controller.beginRead();
    post.resolve(Response.json(view("desk-first", ["bug", "server"])));
    await editing;
    const stale = { ...sibling, slots: { title: "Concurrent title", links: [], tags: [] } };
    controller.observe("first", [stale], late, true);
    expect(controller.projectSnapshot(stale).slots).toEqual({
      title: "Concurrent title",
      links: [],
      tags: ["bug", "server"],
    });
    expect(controller.isPending(toDashboardSession(first))).toBe(false);
  });

  it("rolls back to the latest known tags and routes the error to the page mounted after submission", async () => {
    const client = new QueryClient();
    const controller = sessionTags(client);
    const source = view("desk-first", ["first"]);
    controller.observe("first", [source], controller.beginRead());
    const oldPage = vi.fn();
    const newPage = vi.fn();
    const unsubscribe = controller.subscribeToErrors(oldPage);
    const post = Promise.withResolvers<Response>();
    vi.spyOn(globalThis, "fetch").mockReturnValue(post.promise);
    const editing = controller.apply(toDashboardSession(source), { remove: ["first"] });
    unsubscribe();
    const sibling = view("desk-sibling", ["first", "external"]);
    sessionTags(client).observe("first", [sibling], controller.beginRead(), true);
    post.resolve(Response.json({ error: "Tag rejected" }, { status: 409 }));
    await editing;
    controller.subscribeToErrors(newPage);
    expect(oldPage).not.toHaveBeenCalled();
    expect(newPage).toHaveBeenCalledWith(expect.stringContaining("Tag rejected"));
    expect(controller.project(toDashboardSession(source)).tags).toEqual(["first", "external"]);
  });

  it("refreshes other clients' tags on a changed dashboard read without unlocking", async () => {
    const controller = sessionTags(new QueryClient());
    const source = view("desk-first");
    controller.observe("first", [source], controller.beginRead());
    const report = vi.fn();
    controller.subscribeToErrors(report);
    const sibling = view("desk-sibling", ["external"]);
    const verify = Promise.withResolvers<Response>();
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(Response.json(source))
      .mockReturnValueOnce(verify.promise);
    await controller.apply(toDashboardSession(source), { add: ["bug"] });
    expect(controller.isPending(toDashboardSession(source))).toBe(true);
    expect(report).toHaveBeenCalledWith("Tag change unconfirmed. Refresh to check the tags.");
    controller.observe("first", [source], controller.beginRead());
    expect(fetch).toHaveBeenCalledTimes(2);

    controller.observe("first", [source, sibling], controller.beginRead());
    controller.observe("first", [source, sibling], controller.beginRead());
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "/api/sessions/desk-first/tags",
      "/api/sessions/desk-first",
      "/api/sessions/desk-sibling",
    ]);
    expect(controller.project(toDashboardSession(source)).tags).toEqual(["bug"]);
    verify.resolve(Response.json(sibling));
    await vi.waitFor(() => {
      expect(controller.project(toDashboardSession(source)).tags).toEqual(["external", "bug"]);
    });

    controller.observe("first", [source, sibling], controller.beginRead());
    await controller.apply(toDashboardSession(sibling), { remove: ["external"] });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(controller.isPending(toDashboardSession(source))).toBe(true);
  });

  it.each(["503", "superseded", "changed"])("rechecks the summary after %s", async (caseName) => {
    const controller = sessionTags(new QueryClient());
    const source = view("desk-first");
    const sibling = view("desk-sibling", ["external"]);
    const nextTags = caseName === "changed" ? ["updated"] : ["external"];
    const nextSummary = view(sibling.id, nextTags);
    const pending = Promise.withResolvers<Response>();
    controller.observe("first", [source], controller.beginRead());
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(Response.json(source))
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(Response.json(nextSummary));

    await controller.apply(toDashboardSession(source), { add: ["bug"] });
    controller.observe("first", [sibling], controller.beginRead());
    controller.observe("first", [sibling], controller.beginRead());
    expect(fetch).toHaveBeenCalledTimes(3);
    if (caseName === "superseded") {
      controller.observe("first", [view("desk-first", ["newer"])], controller.beginRead(), true);
    } else if (caseName === "changed") {
      controller.observe("first", [nextSummary], controller.beginRead());
    }
    pending.resolve(
      caseName === "503" ? new Response(null, { status: 503 }) : Response.json(sibling),
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(fetch).toHaveBeenCalledTimes(3);

    controller.observe("first", [nextSummary], controller.beginRead());
    await vi.waitFor(() => {
      expect(controller.project(toDashboardSession(source)).tags).toEqual([...nextTags, "bug"]);
    });
    controller.observe("first", [nextSummary], controller.beginRead());
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "/api/sessions/desk-first/tags",
      "/api/sessions/desk-first",
      "/api/sessions/desk-sibling",
      "/api/sessions/desk-sibling",
    ]);
    expect(controller.isPending(toDashboardSession(source))).toBe(true);
  });

  it("holds an inverse edit through partial and matching reads after an unconfirmed write", async () => {
    const controller = sessionTags(new QueryClient());
    const source = view("desk-first", ["retired"]);
    controller.observe("first", [source], controller.beginRead());
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ error: "Connection closed" }, { status: 502 }))
      .mockResolvedValueOnce(Response.json(source));

    await controller.apply(toDashboardSession(source), { add: ["bug"], remove: ["retired"] });
    expect(controller.isPending(toDashboardSession(source))).toBe(true);
    await controller.apply(toDashboardSession(source), { remove: ["bug"] });
    expect(fetch).toHaveBeenCalledTimes(2);

    const partial = view(source.id, ["bug", "retired"]);
    controller.observe("first", [partial], controller.beginRead(), true);
    expect(controller.isPending(toDashboardSession(source))).toBe(true);
    expect(controller.project(toDashboardSession(source)).tags).toEqual(["bug"]);

    const visible = view(source.id, ["external", "bug"]);
    controller.observe("first", [visible], controller.beginRead(), true);
    expect(controller.isPending(toDashboardSession(source))).toBe(true);
    expect(controller.project(toDashboardSession(source)).tags).toEqual(["external", "bug"]);
    await controller.apply(toDashboardSession(source), { remove: ["bug"] });
    expect(fetch).toHaveBeenCalledTimes(2);

    const restarted = view(source.id, ["external", "bug"], "second");
    controller.observe("second", [restarted], controller.beginRead(), true);
    expect(controller.isPending(toDashboardSession(restarted))).toBe(false);
  });

  it("reports unconfirmed delivery and drops unsent toggles even after a matching read", async () => {
    const controller = sessionTags(new QueryClient());
    const source = view("desk-first");
    controller.observe("first", [source], controller.beginRead());
    const report = vi.fn();
    controller.subscribeToErrors(report);
    const post = Promise.withResolvers<Response>();
    const sibling = view("desk-sibling", ["bug", "external"]);
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockReturnValueOnce(post.promise)
      .mockResolvedValueOnce(Response.json(view(source.id, sibling.slots?.tags)));
    const editing = controller.apply(toDashboardSession(source), { add: ["bug"] });
    expect(controller.isToggleBlocked(toDashboardSession(source))).toBe(false);
    await controller.apply(toDashboardSession(source), { toggle: "bug" });
    await controller.apply(toDashboardSession(source), { toggle: "docs" });
    expect(controller.project(toDashboardSession(sibling)).tags).toEqual(["docs"]);
    expect(fetch).toHaveBeenCalledTimes(1);
    controller.observe("first", [sibling], controller.beginRead(), true);
    post.resolve(Response.json({ error: "Connection closed" }, { status: 502 }));
    await editing;

    expect(report).toHaveBeenCalledWith(
      "Connection closed. Queued changes were not sent. Refresh to check the tags and try again.",
    );
    expect(controller.project(toDashboardSession(sibling)).tags).toEqual(["bug", "external"]);
    expect(controller.isPending(toDashboardSession(sibling))).toBe(true);
    expect(controller.isToggleBlocked(toDashboardSession(source))).toBe(true);
    await controller.apply(toDashboardSession(source), { toggle: "bug" });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("keeps a newer observed tag set when the successful receipt arrives late", async () => {
    const controller = sessionTags(new QueryClient());
    const source = view("desk-first");
    controller.observe("first", [source], controller.beginRead());
    const post = Promise.withResolvers<Response>();
    vi.spyOn(globalThis, "fetch").mockReturnValueOnce(post.promise);
    const editing = controller.apply(toDashboardSession(source), { add: ["bug"] });

    const observed = view("desk-sibling", ["bug", "external"]);
    controller.observe("first", [observed], controller.beginRead(), true);
    post.resolve(Response.json(view(source.id, ["bug"])));
    await editing;

    expect(controller.isPending(toDashboardSession(source))).toBe(false);
    expect(controller.project(toDashboardSession(source)).tags).toEqual(["bug", "external"]);
  });

  it("ignores an old receipt and queued toggles after restart with the same session ID", async () => {
    const controller = sessionTags(new QueryClient());
    const old = view("desk-first");
    controller.observe("first", [old], controller.beginRead());
    const report = vi.fn();
    controller.subscribeToErrors(report);
    const post = Promise.withResolvers<Response>();
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockReturnValueOnce(post.promise)
      .mockResolvedValueOnce(Response.json(view(old.id, ["new", "accepted"], "second")));
    const editing = controller.apply(toDashboardSession(old), { add: ["old"] });
    await controller.apply(toDashboardSession(old), { toggle: "queued" });
    expect(controller.project(toDashboardSession(old)).tags).toEqual(["old", "queued"]);
    await controller.apply(toDashboardSession(old), { toggle: "old" });
    const restarted = view(old.id, ["new"], "second");
    controller.observe("second", [restarted], controller.beginRead());
    await controller.apply(toDashboardSession(restarted), { add: ["accepted"] });
    post.resolve(Response.json(view(old.id, ["old"])));
    await editing;
    controller.observe("first", [old], controller.beginRead(), true);
    expect(controller.project(toDashboardSession(restarted)).tags).toEqual(["new", "accepted"]);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(report).toHaveBeenCalledExactlyOnceWith(
      "Spur restarted while saving tags. Unsent changes: add “queued”, remove “old”. Check the tags and apply these changes again.",
    );
  });

  it("sends a queued inverse edit when the closed caller's receipt returns frozen tags", async () => {
    const controller = sessionTags(new QueryClient());
    const closed = { ...view("desk-first"), status: "completed" as const };
    const target = toDashboardSession(closed);
    controller.observe("first", [closed, view("desk-sibling")], controller.beginRead());
    const first = Promise.withResolvers<Response>();
    let workspaceTags: string[] = [];
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      const { add = [], remove = [] } = JSON.parse(String(init?.body)) as {
        add?: string[];
        remove?: string[];
      };
      workspaceTags = [...new Set([...workspaceTags, ...add])].filter(
        (tag) => !remove.includes(tag),
      );
      return add.length ? first.promise : Response.json(closed);
    });

    const editing = controller.apply(target, { toggle: "bug" });
    await controller.apply(target, { toggle: "bug" });
    expect(workspaceTags).toEqual(["bug"]);
    first.resolve(Response.json(closed));
    await editing;

    expect(fetch.mock.calls.map(([, init]) => init?.body)).toEqual([
      '{"add":["bug"]}',
      '{"remove":["bug"]}',
    ]);
    expect(workspaceTags).toEqual([]);
    expect(controller.project(target).tags).toEqual([]);
  });

  it("keeps an accepted workspace tag visible while a second closed-caller write is pending", async () => {
    const client = new QueryClient();
    const controller = sessionTags(client);
    const closed = { ...view("desk-first", ["frozen"]), status: "completed" as const };
    const target = toDashboardSession(closed);
    client.setQueryData(["sessions"], { sessions: [closed] });
    controller.observe("first", [closed], controller.beginRead());
    const first = Promise.withResolvers<Response>();
    const second = Promise.withResolvers<Response>();
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockResolvedValueOnce(Response.json(closed));
    const editing = controller.apply(target, { toggle: "bug" });
    await controller.apply(target, { toggle: "docs" });

    first.resolve(Response.json(closed));
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    controller.observe("first", [closed], controller.beginRead(), true);
    const betweenReceipts = controller.project(target).tags;
    await controller.apply(target, { toggle: "bug" });
    second.resolve(Response.json(closed));
    await editing;

    expect(betweenReceipts).toEqual(["frozen", "bug", "docs"]);
    expect(fetch.mock.calls.map(([, init]) => init?.body)).toEqual([
      '{"add":["bug"]}',
      '{"add":["docs"]}',
      '{"remove":["bug"]}',
    ]);
    expect(controller.project(target).tags).toEqual(["frozen"]);
    expect(client.getQueryData(["sessions"])).toEqual({ sessions: [closed] });
  });

  it.each(["detail", "receipt", "workspace move", "stale detail", "stale summary"])(
    "fences queued toggles on a confirmed caller ownership change from %s",
    async (observation) => {
      const controller = sessionTags(new QueryClient());
      const source = view("desk-first", ["existing"]);
      const sibling = view("desk-sibling", ["existing"]);
      const closed = { ...view(source.id, ["frozen"]), status: "completed" as const };
      const target = toDashboardSession(source);
      const report = vi.fn();
      controller.subscribeToErrors(report);
      controller.observe("first", [source, sibling], controller.beginRead());
      const staleRead = controller.beginRead();
      const first = Promise.withResolvers<Response>();
      const fetch = vi
        .spyOn(globalThis, "fetch")
        .mockReturnValueOnce(first.promise)
        .mockResolvedValueOnce(Response.json(view(source.id, ["existing", "bug", "docs"])));

      const editing = controller.apply(target, { toggle: "bug" });
      await controller.apply(target, { toggle: "docs" });
      expect(controller.project(toDashboardSession(sibling)).tags).toEqual([
        "existing",
        "bug",
        "docs",
      ]);

      if (observation === "detail") {
        controller.observe("first", [closed], controller.beginRead(), true);
        controller.observe("first", [source], controller.beginRead(), true);
        expect(controller.isToggleBlocked(target)).toBe(true);
        expect(controller.project(toDashboardSession(sibling)).tags).toEqual(["existing", "bug"]);
      } else if (observation === "workspace move") {
        const moved = { ...source, workspaceId: "another-desk" };
        controller.observe("first", [moved], controller.beginRead(), true);
      } else if (observation === "stale detail") {
        controller.observe("first", [closed], staleRead, true);
      } else if (observation === "stale summary") {
        controller.observe("first", [closed], controller.beginRead());
      }
      first.resolve(
        Response.json(observation === "receipt" ? closed : view(source.id, ["existing", "bug"])),
      );
      await editing;

      const interrupted =
        observation === "detail" || observation === "receipt" || observation === "workspace move";
      expect(fetch).toHaveBeenCalledTimes(interrupted ? 1 : 2);
      expect(controller.isPending(target)).toBe(false);
      expect(controller.project(toDashboardSession(sibling)).tags).toEqual(
        interrupted ? ["existing", "bug"] : ["existing", "bug", "docs"],
      );
      if (interrupted) {
        expect(report).toHaveBeenCalledWith(
          "The session changed while saving tags. Queued changes were not sent. Reopen Tags to try again.",
        );
      } else {
        expect(report).not.toHaveBeenCalled();
      }
    },
  );

  it("keeps frozen tag history when an accepted receipt returns a reopened caller", async () => {
    const controller = sessionTags(new QueryClient());
    const closed = { ...view("desk-first", ["frozen"]), status: "completed" as const };
    const target = toDashboardSession(closed);
    controller.observe("first", [closed], controller.beginRead());
    const first = Promise.withResolvers<Response>();
    const fetch = vi.spyOn(globalThis, "fetch").mockReturnValueOnce(first.promise);

    const editing = controller.apply(target, { toggle: "bug" });
    await controller.apply(target, { toggle: "docs" });
    first.resolve(Response.json(view(closed.id, ["existing", "bug"])));
    await editing;

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(controller.project(target).tags).toEqual(["frozen"]);
  });

  it("checks a differing warm list without hiding a real subsequent edit", async () => {
    const controller = sessionTags(new QueryClient());
    const source = view("desk-first");
    controller.observe("first", [source], controller.beginRead());
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json(view(source.id, ["first edit"])))
      .mockResolvedValueOnce(Response.json(view(source.id, ["external edit"])));
    await controller.apply(toDashboardSession(source), { add: ["first edit"] });
    controller.observe("first", [source], controller.beginRead());
    expect(controller.project(toDashboardSession(source)).tags).toEqual(["first edit"]);
    expect(fetch.mock.calls[1]?.[0]).toBe(`/api/sessions/${source.id}`);
    await vi.waitFor(() =>
      expect(controller.project(toDashboardSession(source)).tags).toEqual(["external edit"]),
    );
  });
});
