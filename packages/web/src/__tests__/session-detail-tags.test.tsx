import {
  act,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState, type ReactElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SessionDetail } from "@/components/SessionDetail";
import type { SpurSessionsResponse, SpurSessionView } from "@/lib/types";

// Mount the real SessionDetail so its actual tag flow — POST to
// /api/sessions/:id/tags, error parsing, error toast on failure, loadSession()
// refresh on success — is exercised end to end. Mirrors session-detail.test.tsx:
// same QueryClientProvider wrapper (needed by useTagCatalog) and fetch mocking.
function TestProviders({ children }: { children: ReactNode }) {
  const [client] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  );
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

function render(ui: ReactElement) {
  return rtlRender(ui, { wrapper: TestProviders });
}

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
}));

vi.mock("@/components/DirectTerminal", () => ({
  DirectTerminal: ({ sessionId }: { sessionId: string }) => <div>{`terminal ${sessionId}`}</div>,
}));

const tagCatalog = [
  { name: "bug", description: "A defect to fix", color: "hsl(0 62% 64%)" },
  { name: "docs", description: "Documentation only", color: "hsl(120 62% 64%)" },
];

function sessionFixture(tags: string[]): SpurSessionView {
  return {
    id: "api-a1",
    lifecycle: { instanceId: "test-instance", revision: 0, operation: null },
    project: "api",
    agent: "claude",
    prompt: "Fix auth",
    branch: "feat/auth",
    worktree: true,
    tmuxSession: "api-a1",
    status: "running",
    state: "working",
    createdAt: "2026-04-02T10:00:00.000Z",
    updatedAt: "2026-04-02T10:00:00.000Z",
    lastActivityAt: "2026-04-02T10:00:00.000Z",
    runtimeAlive: true,
    workspaceExists: true,
    worktreePath: "/tmp/api-a1",
    services: [],
    artifacts: [],
    queuedMessages: { messages: [], awaitingPrompt: false },
    slots: { links: [], tags },
  } as unknown as SpurSessionView;
}

describe("SessionDetail tag flow", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
    window.history.replaceState(null, "", "/sessions/api-a1");
  });

  it.each(["rejected", "accepted"] as const)(
    "keeps the phone sheet, tag count and list cache in sync through a stale poll and %s change",
    async (outcome) => {
      const matchMedia = window.matchMedia.bind(window);
      vi.spyOn(window, "matchMedia").mockImplementation((query) => {
        const media = matchMedia(query);
        if (query === "(width < 744px)") Object.defineProperty(media, "matches", { value: true });
        return media;
      });
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const key = ["sessions", "api"];
      client.setQueryData<SpurSessionsResponse>(key, {
        lifecycleInstanceId: "test-instance",
        sessions: [sessionFixture([])],
      });
      const cached = () => client.getQueryData<SpurSessionsResponse>(key)?.sessions[0].slots?.tags;
      const first = Promise.withResolvers<Response>();
      const second = Promise.withResolvers<Response>();
      const third = Promise.withResolvers<Response>();
      let current = sessionFixture([]);
      const posts: string[] = [];
      vi.spyOn(global, "fetch").mockImplementation(async (input, init) => {
        const url = String(input);
        if (url === "/api/sessions/api-a1") return Response.json(current);
        if (url === "/api/tags") return Response.json({ tags: tagCatalog });
        if (url === "/api/sessions/api-a1/tags" && init?.method === "POST") {
          const index = posts.push(String(init.body)) - 1;
          const write = [first, second, third][index];
          if (!write) throw new Error(`Unexpected tag write ${posts[index]}`);
          return write.promise;
        }
        if (url.endsWith("/conversation")) return new Response(null, { status: 404 });
        return Response.json({ available: false });
      });
      rtlRender(
        <QueryClientProvider client={client}>
          <SessionDetail sessionId="api-a1" />
        </QueryClientProvider>,
      );
      fireEvent.click(await screen.findByRole("button", { name: "Task actions" }));
      expect(screen.queryByLabelText("Tags · 0")).not.toBeInTheDocument();
      fireEvent.click(await screen.findByRole("menuitem", { name: "Add tag" }));
      const bug = await screen.findByRole("checkbox", { name: "bug" });
      const docs = screen.getByRole("checkbox", { name: "docs" });
      const sheet = screen.getByRole("dialog", { name: "Tags" });
      fireEvent.click(bug);
      expect(bug).toBeChecked();
      expect(bug).toBeEnabled();
      expect(screen.getByLabelText("Tags · 1")).toBeInTheDocument();
      expect(cached()).toEqual(["bug"]);
      fireEvent.click(docs);
      expect(docs).toBeChecked();
      expect(screen.getByText("2 selected")).toBeInTheDocument();
      fireEvent.keyDown(bug, { key: "Enter" });
      expect(bug).not.toBeChecked();
      expect(docs).toBeChecked();
      expect(screen.getByLabelText("Tags · 1")).toBeInTheDocument();
      expect(cached()).toEqual(["docs"]);
      expect(within(sheet).getAllByRole("checkbox")).toEqual([bug, docs]);
      expect(posts).toEqual([JSON.stringify({ add: ["bug"] })]);

      current = { ...current, slots: { title: "Poll arrived", links: [], tags: [] } };
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60000);
      fireEvent(document, new Event("visibilitychange"));
      await screen.findByText("Poll arrived");
      clock.mockRestore();
      expect(bug).not.toBeChecked();
      expect(docs).toBeChecked();
      expect(cached()).toEqual(["docs"]);

      const accepted = outcome === "accepted";
      current = sessionFixture(accepted ? ["bug", "server"] : ["server"]);
      await act(async () =>
        first.resolve(
          accepted
            ? Response.json(current)
            : Response.json({ error: "Tag rejected" }, { status: 409 }),
        ),
      );
      expect(posts).toEqual([JSON.stringify({ add: ["bug"] }), JSON.stringify({ add: ["docs"] })]);
      expect(cached()).toEqual(accepted ? ["server", "docs"] : ["docs"]);
      current = sessionFixture(accepted ? ["bug", "server", "docs"] : ["server", "docs"]);
      await act(async () => second.resolve(Response.json(current)));
      if (accepted) {
        expect(posts[2]).toBe(JSON.stringify({ remove: ["bug"] }));
        current = sessionFixture(["server", "docs"]);
        await act(async () => third.resolve(Response.json(current)));
      } else {
        expect(posts).toHaveLength(2);
        expect(screen.getByText(/Tag rejected/)).toBeInTheDocument();
      }
      expect(bug).not.toBeChecked();
      expect(docs).toBeChecked();
      expect(cached()).toEqual(["server", "docs"]);
    },
  );

  it("renders full-name chips from session.tags", async () => {
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url === "/api/sessions/api-a1") {
        return new Response(JSON.stringify(sessionFixture(["bug"])), { status: 200 });
      }
      if (url === "/api/sessions/api-a1/conversation")
        return new Response("not found", { status: 404 });
      if (url === "/api/runtime/voice") {
        return new Response(JSON.stringify({ available: false, modelPath: "" }), { status: 200 });
      }
      if (url === "/api/tags")
        return new Response(JSON.stringify({ tags: tagCatalog }), { status: 200 });
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<SessionDetail sessionId="api-a1" />);

    const name = await screen.findByText("bug");
    expect(name.closest("span[style]")?.getAttribute("style")).toContain("color-mix(in srgb");
  });

  it("POSTs the added tag and refreshes the session on success", async () => {
    let applied: string[] = [];
    let postBody: unknown = null;
    const fetchMock = vi.spyOn(global, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url === "/api/sessions/api-a1") {
        return new Response(JSON.stringify(sessionFixture(applied)), { status: 200 });
      }
      if (url === "/api/sessions/api-a1/conversation")
        return new Response("not found", { status: 404 });
      if (url === "/api/runtime/voice") {
        return new Response(JSON.stringify({ available: false, modelPath: "" }), { status: 200 });
      }
      if (url === "/api/tags")
        return new Response(JSON.stringify({ tags: tagCatalog }), { status: 200 });
      if (url === "/api/sessions/api-a1/tags" && init?.method === "POST") {
        postBody = JSON.parse(String(init.body));
        applied = ["bug"];
        return Response.json(sessionFixture(applied));
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<SessionDetail sessionId="api-a1" />);

    fireEvent.click(await screen.findByLabelText("Manage tags"));
    fireEvent.click(await screen.findByText("A defect to fix"));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/sessions/api-a1/tags",
        expect.objectContaining({ method: "POST" }),
      );
    });
    expect(postBody).toEqual({ add: ["bug"], remove: [] });

    // loadSession() refresh after the successful POST surfaces the new chip.
    expect(await screen.findByText("bug")).toBeInTheDocument();
  });

  it.each([409, 502])("handles a %i tag response safely", async (status) => {
    const fetchMock = vi.spyOn(global, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (url === "/api/sessions/api-a1") {
        return new Response(JSON.stringify(sessionFixture([])), { status: 200 });
      }
      if (url === "/api/sessions/api-a1/conversation")
        return new Response("not found", { status: 404 });
      if (url === "/api/runtime/voice") {
        return new Response(JSON.stringify({ available: false, modelPath: "" }), { status: 200 });
      }
      if (url === "/api/tags")
        return new Response(JSON.stringify({ tags: tagCatalog }), { status: 200 });
      if (url === "/api/sessions/api-a1/tags" && init?.method === "POST") {
        return new Response(JSON.stringify({ error: "Tag update failed" }), {
          status,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(<SessionDetail sessionId="api-a1" />);

    fireEvent.click(await screen.findByLabelText("Manage tags"));
    fireEvent.click(await screen.findByText("A defect to fix"));

    if (status === 409) {
      expect(await screen.findByText(/Tag update failed.*try again/)).toBeInTheDocument();
      expect(screen.queryByText("bug")).not.toBeInTheDocument();
      expect(screen.getByLabelText("Manage tags")).toBeEnabled();
    } else {
      expect(await screen.findByText(/Tag update failed.*Refresh/)).toBeInTheDocument();
      await waitFor(() => {
        const detailReads = fetchMock.mock.calls.filter(([url]) => url === "/api/sessions/api-a1");
        expect(detailReads.length).toBeGreaterThanOrEqual(3);
      });
      expect(screen.getByText("bug")).toBeInTheDocument();
      expect(screen.getByLabelText("Manage tags")).toBeDisabled();
    }
  });
});
