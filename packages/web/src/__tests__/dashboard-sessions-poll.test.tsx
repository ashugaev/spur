import { act, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Dashboard } from "@/components/Dashboard";
import { tagCatalogQueryKey } from "@/hooks/useTagCatalog";
import type * as BackendConnectionModule from "@/lib/backend-connection-context";
import type {
  ProjectInfo,
  SpurSessionView,
  SpurSessionsResponse,
  SpurTagDefinition,
} from "@/lib/types";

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
const ROW: SpurSessionView = {
  id: "hidden-one",
  project: "api",
  agent: "claude",
  prompt: "Hidden task",
  branch: "feature/test",
  worktree: true,
  tmuxSession: "hidden-one",
  status: "running",
  state: "working",
  createdAt: "2026-01-01",
  updatedAt: "2026-01-01",
  lastActivityAt: "2026-01-01",
  runtimeAlive: true,
  workspaceExists: true,
  worktreePath: "/tmp/hidden-one",
  lifecycle: { instanceId: "epoch-one", revision: 0, operation: null },
};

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
  let statusCalls: number[];
  let rows: SpurSessionView[];
  let projects: ProjectInfo[];
  let lifecycleInstanceId: string;
  let tagsOk: boolean;
  let tagsCalls: number;
  let tags: SpurTagDefinition[];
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
    statusCalls = [];
    rows = [];
    projects = [];
    lifecycleInstanceId = "epoch-one";
    tagsOk = true;
    tagsCalls = 0;
    tags = TAGS;
    t0 = Date.now();
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url === "/api/sessions" || url === "/api/sessions?view=status") {
        (url === "/api/sessions" ? sessionsCalls : statusCalls).push(Date.now() - t0);
        if (sessionsReadMs > 0) await new Promise((resolve) => setTimeout(resolve, sessionsReadMs));
        if (!sessionsOk) return new Response("{}", { status: 500 });
        return new Response(
          JSON.stringify({
            sessions: rows,
            ...(url === "/api/sessions" ? { projects, backlog: [] } : {}),
            daemonAlive: true,
            lifecycleInstanceId,
          }),
        );
      }
      if (url === "/api/tags") {
        tagsCalls += 1;
        if (!tagsOk) return new Response("{}", { status: 503 });
        return new Response(JSON.stringify({ tags }));
      }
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

  it("renders the Dashboard on the server without a document", () => {
    const client = new QueryClient();
    vi.stubGlobal("window", undefined);
    vi.stubGlobal("document", undefined);
    try {
      expect(renderToString(tree(client))).toContain('aria-label="Loading dashboard"');
      expect(sessionsCalls).toHaveLength(0);
      expect(statusCalls).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("reads only lightweight status while hidden and catches up once on visible", async () => {
    const view = mount();
    await advance(0);
    expect(sessionsCalls).toHaveLength(1);

    act(() => setVisibility("hidden"));
    await advance(60_000);
    expect(sessionsCalls).toHaveLength(1);
    expect(statusCalls.length).toBeGreaterThan(0);
    const hiddenCount = statusCalls.length;
    await advance(29_999);
    expect(statusCalls.length).toBeLessThanOrEqual(hiddenCount + 1);

    await act(async () => {
      setVisibility("visible");
      window.dispatchEvent(new Event("pageshow"));
      window.dispatchEvent(new Event("online"));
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

  it("updates hidden board rows and retains catalogs only within the same daemon instance", async () => {
    rows = [ROW];
    projects = [{ id: "api", name: "API", configured: true, prefix: "api", path: "/tmp/api" }];
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = render(tree(client));
    await advance(0);
    expect(screen.getByText("Hidden task")).toBeInTheDocument();
    const before = client.getQueryData<SpurSessionsResponse>(["sessions"]);
    act(() => setVisibility("hidden"));
    rows = [
      {
        ...ROW,
        state: "needs_input",
        hasUnseenAttention: true,
        slots: { title: "Hidden attention", links: [] },
      },
    ];
    await advance(30_000);
    expect(screen.getByText("Hidden attention")).toBeInTheDocument();
    const after = client.getQueryData<SpurSessionsResponse>(["sessions"]);
    expect(after?.sessions[0]).toMatchObject({ state: "needs_input", hasUnseenAttention: true });
    expect(after?.projects).toBe(before?.projects);
    expect(after?.backlog).toBe(before?.backlog);

    lifecycleInstanceId = "epoch-two";
    rows = [
      {
        ...ROW,
        lifecycle: { instanceId: lifecycleInstanceId, revision: 0, operation: null },
        slots: { title: "Replacement session", links: [] },
      },
    ];
    await advance(30_000);
    expect(screen.getByText("Replacement session")).toBeInTheDocument();
    const replacement = client.getQueryData<SpurSessionsResponse>(["sessions"]);
    expect(replacement?.lifecycleInstanceId).toBe("epoch-two");
    expect(replacement?.projects).toBeUndefined();
    expect(replacement?.backlog).toBeUndefined();
    expect(sessionsCalls).toHaveLength(1);

    projects = [];
    act(() => setVisibility("visible"));
    await advance(0);
    expect(client.getQueryData<SpurSessionsResponse>(["sessions"])).toMatchObject({
      lifecycleInstanceId: "epoch-two",
      projects: [],
      backlog: [],
    });
    expect(sessionsCalls).toHaveLength(2);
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

  it("catches up on visible even while polls are failing", async () => {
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
    expect(sessionsCalls).toHaveLength(afterFailure + 1);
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

  it("defers a hidden backend recovery tag refresh until the board becomes visible", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false } },
    });
    const view = render(tree(client));
    await advance(0);
    expect(client.getQueryData(tagCatalogQueryKey)).toEqual(TAGS);
    expect(tagsCalls).toBe(1);

    act(() => setVisibility("hidden"));
    backend.phase = "disconnected";
    view.rerender(tree(client));
    tags = [{ name: "fresh", description: "Updated catalog", color: "hsl(100 62% 64%)" }];
    backend.phase = "connected";
    view.rerender(tree(client));
    await advance(0);
    expect(tagsCalls).toBe(1);
    expect(client.getQueryData(tagCatalogQueryKey)).toEqual(TAGS);

    await act(async () => {
      setVisibility("visible");
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(tagsCalls).toBe(2);
    expect(client.getQueryData(tagCatalogQueryKey)).toEqual(tags);
    view.unmount();
  });
});
