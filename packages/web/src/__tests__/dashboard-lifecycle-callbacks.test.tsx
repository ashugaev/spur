import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Dashboard } from "@/components/Dashboard";
import type { DirectTerminal } from "@/components/DirectTerminal";
import type { SpurSessionsResponse, SpurSessionView } from "@/lib/types";

vi.mock("next/font/google", () => ({ JetBrains_Mono: () => ({ variable: "--font-mono" }) }));
vi.mock("@/components/DirectTerminal", () => ({
  DirectTerminal: ({ requestAction, onClose }: React.ComponentProps<typeof DirectTerminal>) => (
    <>
      <button onClick={onClose}>Exit terminal</button>
      {requestAction && (
        <button disabled={requestAction.pending} onClick={requestAction.onOpen}>
          {requestAction.label}
        </button>
      )}
    </>
  ),
}));
vi.mock("@/components/SessionLinkBadge", () => ({
  useSessionLinkPrInfo: () => ({ state: "merged", ciStatus: "success" }),
  SessionLinkBadge: () => null,
}));

function deferred() {
  let resolve!: (value: Response) => void;
  const promise = new Promise<Response>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const source: SpurSessionView = {
  id: "callback-one",
  project: "api",
  agent: "claude",
  prompt: "callback",
  branch: "feature/test",
  worktree: true,
  tmuxSession: "callback-one",
  status: "running",
  state: "waiting",
  createdAt: "2026-01-01",
  updatedAt: "2026-01-01",
  lastActivityAt: "2026-01-01",
  runtimeAlive: true,
  workspaceExists: true,
  worktreePath: "/tmp/callback-one",
  services: [],
  slots: {
    title: "Callback session",
    links: [{ label: "pr", url: "https://github.com/test/repo/pull/1" }],
  },
  lifecycle: { instanceId: "epoch-one", revision: 0, operation: null },
};
function completed(revision = 2): SpurSessionView {
  return {
    ...source,
    status: "completed",
    state: "stopped",
    runtimeAlive: false,
    lifecycle: {
      instanceId: "epoch-one",
      revision,
      operation: {
        operationId: "complete-one",
        action: "complete",
        phase: "succeeded",
        targetIds: [source.id],
        outcomes: [{ sessionId: source.id, phase: "succeeded" }],
      },
    },
  };
}
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const list = (rows: SpurSessionView[], epoch = "epoch-one") =>
  json({
    sessions: rows,
    lifecycleInstanceId: epoch,
    projects: [{ id: "api", name: "API", configured: true, prefix: "api", path: "/tmp/api" }],
    backlog: [],
    daemonAlive: true,
  });
function mount(fetcher: typeof fetch) {
  vi.spyOn(global, "fetch").mockImplementation(fetcher);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <Dashboard />
    </QueryClientProvider>,
  );
  return client;
}
async function poll(client: QueryClient) {
  await act(async () => {
    await client.refetchQueries({ queryKey: ["sessions"] });
  });
}
function shell(url: string) {
  if (url === "/api/tags") return json({ tags: [] });
  if (url.startsWith("/api/runtime/")) return json({ available: false });
  throw new Error(`Unexpected fetch: ${url}`);
}

describe("Dashboard lifecycle callback ownership", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    window.history.replaceState(null, "", "/");
  });

  const compact: SpurSessionView = { ...source, state: "needs_input", requestNeedsDetail: true };
  const question: SpurSessionView = {
    ...source,
    state: "needs_input",
    request: {
      kind: "question",
      id: "dashboard-question",
      askedAt: source.createdAt,
      questions: [{ question: "Deploy today?", images: [], options: [] }],
      current: 0,
      answers: [],
    },
  };
  const terminal = () => screen.findByRole("dialog", { name: `Terminal ${source.id}` });
  const launch = async () =>
    within(await terminal()).getByRole("button", { name: "Answer agent question" });

  it.each(["close", "switch", "restart"] as const)(
    "discards delayed question hydration on terminal %s",
    async (action) => {
      window.history.replaceState(null, "", `/?terminal=${source.id}`);
      const detail = deferred();
      let row = compact;
      let reads = 0;
      const client = mount(async (input) => {
        const url = String(input);
        if (url === "/api/sessions") return list([row], row.lifecycle.instanceId);
        if (url.endsWith("/opened")) return json(row);
        if (url === "/api/sessions/other")
          return json({ ...source, id: "other", tmuxSession: "other" });
        if (url === `/api/sessions/${source.id}`) {
          reads++;
          return detail.promise;
        }
        return shell(url);
      });
      const button = await launch();
      fireEvent.click(button);
      expect(button).toBeDisabled();
      fireEvent.click(button);
      expect(reads).toBe(1);
      if (action === "restart") {
        row = { ...compact, lifecycle: { ...compact.lifecycle, instanceId: "epoch-two" } };
        await poll(client);
        await waitFor(() => expect(button).not.toBeInTheDocument());
      } else if (action === "switch") {
        window.history.pushState(null, "", "/?terminal=other");
        fireEvent.popState(window);
        await screen.findByRole("dialog", { name: "Terminal other" });
      } else {
        fireEvent.click(screen.getByRole("button", { name: "Exit terminal" }));
      }
      await act(async () => detail.resolve(json(question)));
      expect(screen.queryByText("Deploy today?")).not.toBeInTheDocument();
      expect(screen.queryByText(/Question changed/)).not.toBeInTheDocument();
    },
  );

  it("recovers from a failed compact read and closes the question on Back", async () => {
    window.history.replaceState(null, "", `/?terminal=${source.id}`);
    let reads = 0;
    mount(async (input) => {
      const url = String(input);
      if (url === "/api/sessions") return list([compact]);
      if (url.endsWith("/opened")) return json(compact);
      if (url === `/api/sessions/${source.id}`)
        return ++reads === 1 ? json({ error: "Read failed" }, 503) : json(question);
      return shell(url);
    });
    fireEvent.click(await launch());
    await screen.findByText("Read failed");
    fireEvent.click(await launch());
    await screen.findByText("Deploy today?");
    window.history.replaceState(null, "", "/");
    fireEvent.popState(window);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("keeps clipped consent on the explicit Dashboard row route", async () => {
    window.history.replaceState(null, "", `/?terminal=${source.id}`);
    const consent: SpurSessionView = {
      ...source,
      state: "needs_input",
      request: {
        kind: "consent",
        id: "dashboard-consent",
        summary: "Change CLI",
        surfaces: ["CLI"],
        manifestArtifact: "interface.json",
        askedAt: source.createdAt,
        images: [],
      },
    };
    mount(async (input) => {
      const url = String(input);
      if (url === "/api/sessions") return list([compact]);
      if (url.endsWith("/opened")) return json(compact);
      if (url === `/api/sessions/${source.id}`) return json(consent);
      return shell(url);
    });
    fireEvent.click(await launch());
    await screen.findByText("Review interface consent from the Dashboard session row.");
    expect(screen.queryByText("Change CLI")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Exit terminal" }));
    fireEvent.click(await screen.findByRole("button", { name: "Review interface consent" }));
    await screen.findByText("Change CLI");
  });

  it("refreshes a filtered-out deep link after one answer and fences stale polls", async () => {
    window.history.replaceState(null, "", `/?terminal=${source.id}`);
    let reads = 0;
    let posts = 0;
    let lists = 0;
    mount(async (input) => {
      const url = String(input);
      if (url === "/api/sessions") {
        lists++;
        return list([]);
      }
      if (url.endsWith("/opened")) return json(question);
      if (url.endsWith("/answer")) {
        posts++;
        return json({ ok: true });
      }
      if (url === `/api/sessions/${source.id}`) {
        reads++;
        return json(question);
      }
      return shell(url);
    });
    const panel = await terminal();
    fireEvent.click(await launch());
    const dialog = within(await screen.findByRole("dialog", { name: "Questions from claude" }));
    expect(panel).toHaveAttribute("inert");
    expect(posts).toBe(0);
    const before = { reads, lists };
    fireEvent.change(dialog.getByRole("textbox"), { target: { value: "Yes" } });
    fireEvent.click(dialog.getByRole("button", { name: "Send answer" }));
    await waitFor(() => {
      expect(reads).toBeGreaterThan(before.reads);
      expect(lists).toBeGreaterThan(before.lists);
    });
    expect(posts).toBe(1);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(await terminal()).toBe(panel);
    expect(panel).not.toHaveAttribute("inert");
    expect(within(panel).queryByRole("button", { name: /Answer/ })).not.toBeInTheDocument();
    expect(window.location.search).toBe(`?terminal=${source.id}`);
  });

  it.each(["newer receipt", "new epoch", "equal revision current state"])(
    "rejects delayed opened data after %s and preserves the accepted row",
    async (change) => {
      window.history.replaceState(null, "", `/?terminal=${source.id}`);
      const opened = deferred();
      let rows = [source];
      let epoch = "epoch-one";
      let entered = false;
      let dispatched = "";
      const client = mount(async (input, init) => {
        const url = String(input);
        if (url === "/api/sessions") return list(rows, epoch);
        if (url.endsWith("/opened")) {
          entered = true;
          return opened.promise;
        }
        if (url.endsWith("/complete")) {
          dispatched = (JSON.parse(String(init?.body)) as { operationId: string }).operationId;
          return json(
            {
              code: "open_pr_action_required",
              sessionId: source.id,
              pr: { number: 1, title: "PR", url: "https://github.com/test/repo/pull/1" },
            },
            409,
          );
        }
        return shell(url);
      });
      await waitFor(() => expect(entered).toBe(true));
      const current =
        change === "new epoch"
          ? { ...completed(), lifecycle: { instanceId: "epoch-two", revision: 0, operation: null } }
          : change === "equal revision current state"
            ? {
                ...source,
                status: "completed" as const,
                state: "stopped" as const,
                runtimeAlive: false,
              }
            : completed();
      epoch = current.lifecycle.instanceId;
      rows = [current];
      await poll(client);
      await act(async () => {
        opened.resolve(json({ ...source, lastOpenedAt: "2026-01-02" }));
      });
      expect(client.getQueryData<SpurSessionsResponse>(["sessions"])?.sessions[0]).toEqual(current);
      expect(
        screen.queryByRole("button", { name: `Close session ${source.id}` }),
      ).not.toBeInTheDocument();
      if (change === "newer receipt") {
        rows = [{ ...current, status: "running", state: "waiting", runtimeAlive: true }];
        await poll(client);
        fireEvent.click(await screen.findByRole("button", { name: `Close session ${source.id}` }));
        await screen.findByRole("dialog", { name: "Open Pull Request" });
        expect(dispatched).toMatch(/^[0-9a-f-]{36}$/);
      }
    },
  );

  it("accepts current opened metadata without changing the lifecycle floor", async () => {
    window.history.replaceState(null, "", `/?terminal=${source.id}`);
    const opened = { ...source, lastOpenedAt: "2026-01-02" };
    const client = mount(async (input) => {
      const url = String(input);
      if (url === "/api/sessions") return list([source]);
      if (url.endsWith("/opened")) return json(opened);
      return shell(url);
    });
    await waitFor(() =>
      expect(client.getQueryData<SpurSessionsResponse>(["sessions"])?.sessions[0]).toEqual(opened),
    );
  });

  it("does not replace a current completed row with a delayed spawn response", async () => {
    const spawn = deferred();
    let rows: SpurSessionView[] = [];
    let entered = false;
    const client = mount(async (input) => {
      const url = String(input);
      if (url === "/api/sessions") return list(rows);
      if (url.startsWith("/api/models")) return json({ models: [{ id: "auto", label: "Auto" }] });
      if (url.startsWith("/api/projects/api/spawn-defaults"))
        return json({ model: "auto", worktree: false });
      if (url === "/api/projects/api/preflight-batches")
        return json({ preflightBatchId: "batch-one" });
      if (url === "/api/preflight") return json({ branch: null });
      if (url === "/api/spawn") {
        entered = true;
        return spawn.promise;
      }
      return shell(url);
    });
    fireEvent.click(await screen.findByRole("button", { name: "Spawn Session" }));
    const dialog = screen.getByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Prompt..."), {
      target: { value: "Spawn callback" },
    });
    const submit = dialog.querySelector('button[class*="min-w-32"]');
    if (!(submit instanceof HTMLButtonElement)) throw new Error("Spawn submit missing");
    await waitFor(() => expect(submit).toBeEnabled());
    fireEvent.click(submit);
    await waitFor(() => expect(entered).toBe(true));
    rows = [completed()];
    await poll(client);
    await act(async () => {
      spawn.resolve(json(source, 201));
    });
    expect(client.getQueryData<SpurSessionsResponse>(["sessions"])?.sessions[0]).toEqual(rows[0]);
    expect(
      screen.queryByRole("button", { name: `Close session ${source.id}` }),
    ).not.toBeInTheDocument();
  });

  it.each([
    ["open_pr_action_required", "new owner"],
    ["github_pr_check_unavailable", "new owner"],
    ["open_pr_action_required", "new epoch"],
    ["github_pr_check_unavailable", "new epoch"],
  ])("suppresses obsolete %s dialog after reconciliation accepts %s", async (code, change) => {
    const read = deferred();
    let holdNext = false;
    let entered = false;
    const client = mount(async (input) => {
      const url = String(input);
      if (url === "/api/sessions") {
        if (holdNext) {
          holdNext = false;
          entered = true;
          return read.promise;
        }
        return list([source]);
      }
      if (url.endsWith("/complete")) {
        holdNext = true;
        return json(
          code === "open_pr_action_required"
            ? {
                code,
                sessionId: source.id,
                pr: { number: 1, title: "PR", url: "https://github.com/test/repo/pull/1" },
              }
            : { code, sessionId: source.id, rateLimited: true, pr: null },
          409,
        );
      }
      return shell(url);
    });
    fireEvent.click(await screen.findByRole("button", { name: `Close session ${source.id}` }));
    await waitFor(() => expect(entered).toBe(true));
    const next = {
      ...completed(3),
      status: "running" as const,
      lifecycle: {
        ...completed(3).lifecycle,
        operation: {
          ...completed(3).lifecycle.operation!,
          operationId: "new-owner",
          phase: "pending" as const,
          outcomes: [],
        },
      },
    };
    if (change === "new epoch") next.lifecycle.instanceId = "epoch-two";
    await act(async () => {
      read.resolve(list([next], next.lifecycle.instanceId));
    });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(client.getQueryData<SpurSessionsResponse>(["sessions"])?.sessions[0]).toEqual(next);
  });
});
