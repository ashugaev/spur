import { act, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Dashboard } from "@/components/Dashboard";
import { tagCatalogQueryKey } from "@/hooks/useTagCatalog";
import type * as BackendConnectionModule from "@/lib/backend-connection-context";
import type { SpurSessionView } from "@/lib/types";

vi.mock("next/font/google", () => ({
  JetBrains_Mono: () => ({ variable: "--font-jetbrains-mono" }),
}));
vi.mock("@/components/DirectTerminal", () => ({ DirectTerminal: () => <div /> }));
vi.mock("@/components/SessionLinkBadge", () => ({
  useSessionLinkPrInfo: () => ({ state: null }),
  SessionLinkBadge: () => null,
}));

const backend = vi.hoisted(() => ({ phase: "connected" as "connected" | "disconnected" }));
vi.mock("@/lib/backend-connection-context", async (importOriginal) => ({
  ...(await importOriginal<typeof BackendConnectionModule>()),
  useBackendConnection: () => ({ phase: backend.phase, attempts: 0, version: null }),
}));

const BASE_MS = 5_000;
const TAGS = [{ name: "bug", description: "A defect", color: "hsl(0 62% 64%)" }];

function session(id: string, status: SpurSessionView["status"] = "stopped"): SpurSessionView {
  return {
    id,
    lifecycle: { instanceId: "epoch-one", revision: 0, operation: null },
    project: "api",
    agent: "codex",
    prompt: id,
    branch: id,
    worktree: true,
    tmuxSession: id,
    status,
    state: "stopped",
    createdAt: "2026-12-21T00:00:00.000Z",
    updatedAt: "2026-12-21T00:00:00.000Z",
    lastActivityAt: "2026-12-21T00:00:00.000Z",
    runtimeAlive: false,
    workspaceExists: true,
    worktreePath: "/tmp/test",
    slots: { title: id, links: [] },
  };
}

function sessionsPage(sessions: SpurSessionView[], nextCursor: string | null = null) {
  return Response.json({ sessions, nextCursor, lifecycleInstanceId: "epoch-one" });
}

function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  // Real visibilitychange bubbles to window, where React Query's focusManager listens.
  document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe("Dashboard sessions poll", () => {
  let sessionsOk: boolean;
  let sessionsReadMs: number;
  let sessionsCalls: number[];
  let tagsOk: boolean;
  let tagsCalls: number;
  let t0: number;

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.useFakeTimers();
    localStorage.clear();
    window.history.replaceState(null, "", "/");
    setVisibility("visible");
    backend.phase = "connected";
    sessionsOk = true;
    sessionsReadMs = 0;
    sessionsCalls = [];
    tagsOk = true;
    tagsCalls = 0;
    t0 = Date.now();
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url === "/api/sessions") {
        sessionsCalls.push(Date.now() - t0);
        if (sessionsReadMs > 0) await new Promise((resolve) => setTimeout(resolve, sessionsReadMs));
        if (!sessionsOk) return new Response("{}", { status: 500 });
        return new Response(
          JSON.stringify({
            sessions: [],
            projects: [],
            backlog: [],
            daemonAlive: true,
            lifecycleInstanceId: "epoch-one",
          }),
        );
      }
      if (url === "/api/tags") {
        tagsCalls += 1;
        if (!tagsOk) return new Response("{}", { status: 503 });
        return new Response(JSON.stringify({ tags: TAGS }));
      }
      if (url === "/api/projects") return new Response("[]");
      if (url.startsWith("/api/runtime/")) return new Response('{"available":false}');
      return new Response("{}");
    });
  });

  afterEach(() => {
    setVisibility("visible");
    vi.useRealTimers();
  });

  function tree(client: QueryClient) {
    return (
      <QueryClientProvider client={client}>
        <Dashboard />
      </QueryClientProvider>
    );
  }

  function mount() {
    // Mirrors the app defaults (providers.tsx): staleTime 5s, retry once.
    const client = new QueryClient({
      defaultOptions: { queries: { staleTime: 5_000, retry: 1, retryDelay: 10 } },
    });
    return render(
      <QueryClientProvider client={client}>
        <Dashboard />
      </QueryClientProvider>,
    );
  }

  it("paints the first active page while the next page is pending", async () => {
    const fetch = vi.mocked(globalThis.fetch);
    const fallback = fetch.getMockImplementation()!;
    let finishTail!: (response: Response) => void;
    const tail = new Promise<Response>((resolve) => {
      finishTail = resolve;
    });
    fetch.mockImplementation((input, init) => {
      if (input === "/api/sessions")
        return Promise.resolve(sessionsPage([session("first-row")], "tail"));
      if (input === "/api/sessions?cursor=tail") return tail;
      return fallback(input, init);
    });

    const view = mount();
    await advance(40);
    expect(screen.getByRole("link", { name: "first-row" })).toBeVisible();
    expect(screen.queryByRole("link", { name: "later-row" })).toBeNull();
    finishTail(sessionsPage([session("later-row")]));
    await advance(40);
    expect(screen.getByRole("link", { name: "first-row" })).toBeVisible();
    expect(screen.getByRole("link", { name: "later-row" })).toBeVisible();
    view.unmount();
  });

  it("shows incomplete search results after a continuation fails and clears them on retry", async () => {
    const fetch = vi.mocked(globalThis.fetch);
    const fallback = fetch.getMockImplementation()!;
    let tailOk = false;
    fetch.mockImplementation((input, init) => {
      if (typeof input === "string" && input.startsWith("/api/sessions")) {
        if (!input.includes("cursor="))
          return Promise.resolve(sessionsPage([session("first-row")], "tail"));
        return Promise.resolve(
          tailOk ? sessionsPage([session("later-row")]) : new Response("{}", { status: 502 }),
        );
      }
      return fallback(input, init);
    });

    const view = mount();
    await advance(40);
    expect(screen.getByRole("link", { name: "first-row" })).toBeVisible();
    fireEvent.change(screen.getByLabelText("Filter sessions"), { target: { value: "later-row" } });
    await advance(220);
    await advance(80);
    expect(screen.getByText("Session list incomplete. Retrying automatically.")).toBeVisible();
    expect(screen.queryByRole("status", { name: "Loading dashboard" })).not.toBeInTheDocument();
    expect(screen.queryByText(/No sessions match/)).not.toBeInTheDocument();

    tailOk = true;
    await advance(2 * BASE_MS + 100);
    expect(screen.getByRole("link", { name: "later-row" })).toBeVisible();
    expect(screen.queryByText("Session list incomplete. Retrying automatically.")).toBeNull();
    view.unmount();
  });

  it("loads the Closed pages on entry and only polls active sessions during the visit", async () => {
    const fetch = vi.mocked(globalThis.fetch);
    const fallback = fetch.getMockImplementation()!;
    const historyRequests: string[] = [];
    let historyRevision = "before";
    fetch.mockImplementation((input, init) => {
      if (typeof input === "string" && input.includes("scope=all")) {
        historyRequests.push(input);
        return Promise.resolve(
          input.includes("cursor=")
            ? sessionsPage([
                session(
                  historyRevision === "before" ? "older-closed" : "external-closed",
                  "completed",
                ),
              ])
            : Response.json({
                sessions: [session("recent-closed", "completed")],
                nextCursor: "older",
                lifecycleInstanceId: "epoch-one",
                historyRevision,
              }),
        );
      }
      if (typeof input === "string" && input.includes("checkHistory=1")) {
        sessionsCalls.push(Date.now() - t0);
        return Promise.resolve(
          Response.json({
            sessions: [],
            nextCursor: null,
            lifecycleInstanceId: "epoch-one",
            historyRevision,
          }),
        );
      }
      return fallback(input, init);
    });

    const view = mount();
    await advance(40);
    fireEvent.click(screen.getByRole("button", { name: "Filters", exact: true }));
    expect(screen.getByRole("button", { name: "Closed" })).toBeVisible();
    const beforeClosed = sessionsCalls.length;
    fireEvent.click(screen.getByRole("button", { name: "Closed" }));
    await advance(40);
    expect(historyRequests).toHaveLength(2);
    expect(sessionsCalls).toHaveLength(beforeClosed);
    expect(screen.getByRole("button", { name: /^Closed: 2$/ })).toBeVisible();
    expect(screen.getByRole("link", { name: "older-closed" })).toBeVisible();
    const activeCalls = sessionsCalls.length;
    await advance(3 * BASE_MS + 100);
    expect(sessionsCalls.length).toBeGreaterThan(activeCalls);
    expect(historyRequests).toHaveLength(2);
    expect(screen.getByRole("link", { name: "older-closed" })).toBeVisible();

    historyRevision = "after";
    await advance(BASE_MS + 100);
    expect(historyRequests).toHaveLength(4);
    expect(screen.getByRole("link", { name: "external-closed" })).toBeVisible();
    await advance(2 * BASE_MS + 100);
    expect(historyRequests).toHaveLength(4);

    fireEvent.click(screen.getByRole("button", { name: /^Closed:/ }));
    await advance(40);
    fireEvent.click(screen.getByRole("button", { name: "Closed" }));
    await advance(40);
    expect(historyRequests).toHaveLength(6);
    view.unmount();
  });

  it("keeps the Closed count unknown until the first successful history read", async () => {
    const fetch = vi.mocked(globalThis.fetch);
    const fallback = fetch.getMockImplementation()!;
    let historyOk = false;
    fetch.mockImplementation((input, init) => {
      if (typeof input === "string" && input.includes("scope=all"))
        return Promise.resolve(historyOk ? sessionsPage([]) : new Response("{}", { status: 502 }));
      return fallback(input, init);
    });

    const view = mount();
    await advance(40);
    fireEvent.click(screen.getByRole("button", { name: "Filters", exact: true }));
    fireEvent.click(screen.getByRole("button", { name: "Closed", exact: true }));
    await advance(40);
    expect(screen.getByRole("button", { name: "Closed", exact: true })).toBeVisible();
    expect(screen.getByText("Could not load sessions. Retrying automatically.")).toBeVisible();

    historyOk = true;
    await advance(2 * BASE_MS + 100);
    expect(screen.getByRole("button", { name: "Closed: 0" })).toBeVisible();
    view.unmount();
  });

  it("keeps the Closed count unknown if replacement history fails after a restart", async () => {
    const fetch = vi.mocked(globalThis.fetch);
    const fallback = fetch.getMockImplementation()!;
    let restarted = false;
    let failReplacement!: () => void;
    const replacementReady = new Promise<void>((resolve) => {
      failReplacement = resolve;
    });
    fetch.mockImplementation((input, init) => {
      if (typeof input === "string" && input.includes("scope=all"))
        return restarted
          ? replacementReady.then(() => new Response("{}", { status: 502 }))
          : Promise.resolve(sessionsPage([session("old-closed", "completed")]));
      if (restarted && typeof input === "string" && input.includes("checkHistory=1"))
        return Promise.resolve(
          Response.json({ sessions: [], nextCursor: null, lifecycleInstanceId: "epoch-two" }),
        );
      return fallback(input, init);
    });

    const view = mount();
    await advance(40);
    fireEvent.click(screen.getByRole("button", { name: "Filters", exact: true }));
    fireEvent.click(screen.getByRole("button", { name: "Closed", exact: true }));
    await advance(40);
    expect(screen.getByRole("button", { name: "Closed: 1" })).toBeVisible();

    restarted = true;
    await advance(BASE_MS + 40);
    expect(screen.getByRole("button", { name: "Closed", exact: true })).toBeVisible();
    expect(screen.queryByRole("link", { name: "old-closed" })).not.toBeInTheDocument();
    expect(screen.getByRole("status", { name: "Loading dashboard" })).toBeVisible();
    expect(screen.queryByText(/No sessions match/)).not.toBeInTheDocument();

    failReplacement();
    await advance(60);
    expect(screen.getByText("Session list incomplete. Retrying automatically.")).toBeVisible();
    view.unmount();
  });

  it("surfaces project and backlog failures while scoped sessions stay visible", async () => {
    window.history.replaceState(null, "", "/?project=api");
    const fetch = vi.mocked(globalThis.fetch);
    const fallback = fetch.getMockImplementation()!;
    fetch.mockImplementation((input, init) => {
      if (input === "/api/projects" || input === "/api/backlog?project=api")
        return Promise.resolve(Response.json({ error: "catalog unavailable" }, { status: 503 }));
      if (input === "/api/sessions?limit=100&project=api")
        return Promise.resolve(sessionsPage([session("still-visible")]));
      return fallback(input, init);
    });
    const view = mount();
    await advance(200);
    expect(screen.getByRole("link", { name: "still-visible" })).toBeVisible();
    expect(screen.getByText("Failed to load Spur projects. Retrying automatically.")).toBeVisible();
    expect(screen.getByText("Failed to load Spur backlog. Retrying automatically.")).toBeVisible();
    view.unmount();
  });

  it("suppresses cached backlog for current tracker links without trusting clipped prompts", async () => {
    window.history.replaceState(null, "", "/?project=api");
    localStorage.setItem("spur:backlog-expanded", "1");
    const fetch = vi.mocked(globalThis.fetch);
    const fallback = fetch.getMockImplementation()!;
    const url = "https://jira.example.com/browse/WEB-1";
    let assigned = false;
    let backlogUnavailable = false;
    let backlogReads = 0;
    fetch.mockImplementation((input, init) => {
      if (input === "/api/backlog?project=api") {
        backlogReads++;
        if (backlogUnavailable) return Promise.resolve(new Response("{}", { status: 503 }));
        return Promise.resolve(
          Response.json([
            {
              provider: "jira",
              projectId: "api",
              backlogId: "test",
              externalId: "1",
              key: "WEB-1",
              title: "Available task",
              url,
              position: 0,
            },
          ]),
        );
      }
      if (input === "/api/sessions?limit=100&project=api")
        return Promise.resolve(
          sessionsPage([
            {
              ...session("working-on-web-10", "running"),
              state: "working",
              runtimeAlive: true,
              prompt: `Full prompt names ${url}…`,
              slots: { links: assigned ? [{ label: "tracker", url }] : [] },
            },
          ]),
        );
      return fallback(input, init);
    });
    const view = mount();
    await advance(50);
    expect(screen.getByText("Available task")).toBeInTheDocument();
    const initialBacklogReads = backlogReads;
    assigned = true;
    backlogUnavailable = true;
    await advance(BASE_MS + 100);
    expect(backlogReads).toBe(initialBacklogReads);
    expect(screen.queryByText("Available task")).not.toBeInTheDocument();
    await advance(2 * BASE_MS + 100);
    expect(backlogReads).toBeGreaterThan(initialBacklogReads);
    expect(screen.queryByText("Available task")).not.toBeInTheDocument();
    view.unmount();
  });

  it.each([false, true])("holds Take for a new prompt-only owner (search: %s)", async (search) => {
    window.history.replaceState(null, "", "/?project=api");
    localStorage.setItem("spur:backlog-expanded", "1");
    const fetch = vi.mocked(globalThis.fetch);
    const fallback = fetch.getMockImplementation()!;
    const task = {
      provider: "jira",
      projectId: "api",
      backlogId: "test",
      externalId: "1",
      key: "WEB-1",
      title: "Prompt-only task",
      url: "https://jira.example.com/browse/WEB-1",
      position: 0,
    };
    const other = {
      ...task,
      externalId: "2",
      key: "WEB-2",
      title: "Unassigned task",
      url: "https://jira.example.com/browse/WEB-2",
    };
    const owner = {
      ...session("external-owner", "running"),
      state: "working" as const,
      prompt: "A clipped summary with no tracker URL…",
      runtimeAlive: true,
    };
    let assigned = false;
    let holdingPages = true;
    let recovered = false;
    let backlogReads = 0;
    let finishPages!: (response: Response) => void;
    const continuation = new Promise<Response>((resolve) => {
      finishPages = resolve;
    });
    let failRefresh!: (response: Response) => void;
    const refresh = new Promise<Response>((resolve) => {
      failRefresh = resolve;
    });
    fetch.mockImplementation((input, init) => {
      if (input === "/api/sessions?limit=100&project=api")
        return Promise.resolve(
          sessionsPage(assigned ? [owner] : [], assigned && holdingPages ? "tail" : null),
        );
      if (input === "/api/sessions?limit=100&project=api&cursor=tail") return continuation;
      if (input === "/api/sessions?limit=100&project=api&search=api")
        return holdingPages ? continuation : Promise.resolve(sessionsPage([owner]));
      if (input === "/api/backlog?project=api") {
        backlogReads++;
        if (!assigned) return Promise.resolve(Response.json([task]));
        if (recovered) return Promise.resolve(Response.json([other]));
        return refresh.then((response) => response.clone());
      }
      return fallback(input, init);
    });

    const view = mount();
    await advance(50);
    expect(screen.getByRole("button", { name: "Take task" })).toBeEnabled();
    const initialBacklogReads = backlogReads;

    assigned = true;
    await advance(BASE_MS + 100);
    expect(screen.queryByRole("link", { name: "external-owner" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Take task" })).toBeDisabled();
    expect(backlogReads).toBe(initialBacklogReads);

    if (search) {
      fireEvent.change(screen.getByLabelText("Filter sessions"), { target: { value: "api" } });
      await advance(220);
      await advance(40);
      expect(screen.getByRole("button", { name: "Take task" })).toBeDisabled();
      expect(backlogReads).toBe(initialBacklogReads);
    }
    holdingPages = false;
    finishPages(sessionsPage(search ? [owner] : []));
    await advance(40);
    expect(screen.getByRole("link", { name: "external-owner" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Take task" })).toBeDisabled();
    expect(backlogReads).toBe(initialBacklogReads + 1);
    await advance(BASE_MS);
    expect(backlogReads).toBe(initialBacklogReads + 1);

    failRefresh(new Response("{}", { status: 503 }));
    await advance(40);
    expect(screen.getByText("Failed to load Spur backlog. Retrying automatically.")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Take task" })).not.toBeInTheDocument();
    recovered = true;
    await advance(15_100);
    expect(screen.queryByText("Prompt-only task")).not.toBeInTheDocument();
    expect(screen.getByText("Unassigned task")).toBeVisible();
    expect(screen.getByRole("button", { name: "Take task" })).toBeEnabled();
    view.unmount();
  });

  it("revalidates the backlog after the daemon changes with no observed owners", async () => {
    window.history.replaceState(null, "", "/?project=api");
    localStorage.setItem("spur:backlog-expanded", "1");
    const fetch = vi.mocked(globalThis.fetch);
    const fallback = fetch.getMockImplementation()!;
    let instanceId = "epoch-one";
    let finishRefresh!: (response: Response) => void;
    const refresh = new Promise<Response>((resolve) => {
      finishRefresh = resolve;
    });
    fetch.mockImplementation((input, init) => {
      if (input === "/api/sessions?limit=100&project=api")
        return Promise.resolve(
          Response.json({ sessions: [], nextCursor: null, lifecycleInstanceId: instanceId }),
        );
      if (input === "/api/backlog?project=api")
        return instanceId === "epoch-two"
          ? refresh
          : Promise.resolve(
              Response.json([
                {
                  provider: "jira",
                  projectId: "api",
                  backlogId: "test",
                  externalId: "1",
                  key: "WEB-1",
                  title: "Old daemon task",
                  url: "https://jira.example.com/browse/WEB-1",
                  position: 0,
                },
              ]),
            );
      return fallback(input, init);
    });

    const view = mount();
    await advance(50);
    expect(screen.getByRole("button", { name: "Take task" })).toBeEnabled();
    instanceId = "epoch-two";
    await advance(BASE_MS + 100);
    expect(screen.getByRole("button", { name: "Take task" })).toBeDisabled();
    finishRefresh(Response.json([]));
    await advance(40);
    expect(screen.queryByText("Old daemon task")).not.toBeInTheDocument();
    view.unmount();
  });

  it("sends no sessions request while hidden and one immediately on visible", async () => {
    const view = mount();
    await advance(0);
    expect(sessionsCalls).toHaveLength(1);

    act(() => setVisibility("hidden"));
    await advance(60_000);
    expect(sessionsCalls).toHaveLength(1);

    await act(async () => {
      setVisibility("visible");
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(sessionsCalls).toHaveLength(2);
    view.unmount();
  });

  it("backs off 2x, 4x, 8x across failed polls and returns to base after a success", async () => {
    sessionsOk = false;
    const view = mount();
    // Each failed poll makes two requests (retry: 1) but counts as one failure.
    await advance(120_000);
    const starts = sessionsCalls.filter((_, index) => index % 2 === 0);
    const gaps = starts.slice(1, 5).map((start, index) => start - (starts[index] ?? 0));
    const expected = [2, 4, 8, 8].map((factor) => factor * BASE_MS);
    gaps.forEach((gap, index) => {
      expect(gap).toBeGreaterThanOrEqual(expected[index] ?? 0);
      expect(gap).toBeLessThan((expected[index] ?? 0) + 100);
    });
    expect(gaps).toHaveLength(4);

    sessionsOk = true;
    await advance(8 * BASE_MS + 100);
    const lastAt = sessionsCalls.at(-1) ?? 0;
    const count = sessionsCalls.length;
    // After a success the next poll is one base interval later, not 8x.
    await advance(lastAt + BASE_MS - (Date.now() - t0) - 1);
    expect(sessionsCalls).toHaveLength(count);
    await advance(1);
    expect(sessionsCalls).toHaveLength(count + 1);
    view.unmount();
  });

  it("spaces the next poll by a slow read's duration", async () => {
    sessionsReadMs = 20_000;
    const view = mount();
    await advance(0);
    expect(sessionsCalls).toHaveLength(1);
    // The read settles at 20s; the next one starts 20s later (read time > 5s base).
    await advance(39_999);
    expect(sessionsCalls).toHaveLength(1);
    await advance(1);
    expect(sessionsCalls).toHaveLength(2);
    view.unmount();
  });

  it("does not refetch on focus while polls are failing", async () => {
    sessionsOk = false;
    const view = mount();
    await advance(100);
    const afterFailure = sessionsCalls.length;
    expect(afterFailure).toBe(2);

    act(() => setVisibility("hidden"));
    await advance(1_000);
    await act(async () => {
      setVisibility("visible");
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(sessionsCalls).toHaveLength(afterFailure);
    view.unmount();
  });

  it("refetches at once on backend reconnect and returns to the base delay", async () => {
    sessionsOk = false;
    const client = new QueryClient({
      defaultOptions: { queries: { staleTime: 5_000, retry: 1, retryDelay: 10 } },
    });
    const view = render(tree(client));
    // Fail until the delay has backed off to 8x.
    await advance(100_000);
    const failedCalls = sessionsCalls.length;

    backend.phase = "disconnected";
    view.rerender(tree(client));
    await advance(1);
    expect(sessionsCalls).toHaveLength(failedCalls);

    sessionsOk = true;
    backend.phase = "connected";
    view.rerender(tree(client));
    await advance(0);
    expect(sessionsCalls).toHaveLength(failedCalls + 1);

    const reconnectAt = sessionsCalls.at(-1) ?? 0;
    await advance(reconnectAt + BASE_MS - (Date.now() - t0) - 1);
    expect(sessionsCalls).toHaveLength(failedCalls + 1);
    await advance(1);
    expect(sessionsCalls).toHaveLength(failedCalls + 2);
    view.unmount();
  });

  it("refetches a failed tag catalog at once on backend reconnect", async () => {
    tagsOk = false;
    const client = new QueryClient({
      defaultOptions: { queries: { staleTime: 5_000, retry: 1, retryDelay: 10 } },
    });
    const view = render(tree(client));
    await advance(100);
    expect(client.getQueryData(tagCatalogQueryKey)).toBeUndefined();

    backend.phase = "disconnected";
    view.rerender(tree(client));
    await advance(1);

    tagsOk = true;
    backend.phase = "connected";
    view.rerender(tree(client));
    await advance(0);
    expect(client.getQueryData(tagCatalogQueryKey)).toEqual(TAGS);
    view.unmount();
  });

  it("retries a failed tag catalog every 15s and stops once it loads", async () => {
    tagsOk = false;
    const view = mount();
    await advance(100);
    // retry: 1 — two requests per failed load.
    expect(tagsCalls).toBe(2);
    await advance(14_800);
    expect(tagsCalls).toBe(2);
    await advance(300);
    expect(tagsCalls).toBe(4);

    tagsOk = true;
    await advance(15_000);
    expect(tagsCalls).toBe(5);
    await advance(120_000);
    expect(tagsCalls).toBe(5);
    view.unmount();
  });
});
