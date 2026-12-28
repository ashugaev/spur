import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionTodo as TodoView, useSessionTodo } from "@/components/SessionTodo.js";
import type { SpurTodoProjection } from "@/lib/types.js";

function SessionTodo({ sessionId, phone }: { sessionId: string; phone?: boolean }) {
  return <TodoView sessionId={sessionId} phone={phone} todo={useSessionTodo(sessionId)} />;
}

const projection: SpurTodoProjection = {
  revision: "event-2",
  status: "held",
  counts: { total: 1, open: 0, held: 1, completed: 0, cancelled: 0 },
  items: [
    {
      id: "item-12345678",
      text: "Choose the public command",
      status: "held",
      added: {
        reason: "Required by the task",
        actor: { kind: "system", source: "spawn" },
        at: "2026-08-20T10:00:00.000Z",
      },
      latestTransition: {
        type: "held",
        reason: "Need product input",
        blocker: { kind: "human", requiredAction: "Choose command name" },
        actor: { kind: "agent", agent: "codex", sessionId: "api-1" },
        at: "2026-08-20T10:01:00.000Z",
      },
      history: [
        {
          eventId: "event-1",
          type: "item_added",
          reason: "Required by the task",
          actor: { kind: "system", source: "spawn" },
          at: "2026-08-20T10:00:00.000Z",
        },
        {
          eventId: "event-2",
          type: "item_held",
          reason: "Need product input",
          blocker: { kind: "human", requiredAction: "Choose command name" },
          actor: { kind: "agent", agent: "codex", sessionId: "api-1" },
          at: "2026-08-20T10:01:00.000Z",
        },
      ],
    },
  ],
  finishOverrides: [],
};

function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  document.dispatchEvent(new Event("visibilitychange"));
}

afterEach(() => {
  setVisibility("visible");
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("SessionTodo", () => {
  function renderPhoneLedger() {
    const items: SpurTodoProjection["items"] = Array.from({ length: 550 }, (_, index) => ({
      ...projection.items[0],
      id: `item-${index}`,
      text: `Phone task ${index}`,
      status: index < 498 ? "open" : "completed",
      latestTransition: undefined,
    }));
    items.push(
      {
        ...projection.items[0],
        id: "external",
        text: "External hold",
        latestTransition: undefined,
      },
      projection.items[0],
    );
    const ledger = {
      ...projection,
      items,
      counts: { total: 552, held: 2, open: 498, completed: 52, cancelled: 0 },
    };
    render(
      <TodoView sessionId="api-1" phone todo={{ projection: ledger, resolved: 52, error: null }} />,
    );
  }

  it("prioritizes human holds and pages six initial phone items by fifty", () => {
    renderPhoneLedger();
    const active = screen.getByRole("list", { name: "Spur ToDo items" });
    expect(active.children).toHaveLength(6);
    expect(active.children[0]).toHaveTextContent("Human action: Choose command name");
    expect(active.children[1]).toHaveTextContent("External hold");
    expect(within(active).getByText("Need product input")).toBeVisible();
    fireEvent.click(screen.getByText(/50 more · 494 left/));
    expect(active.children).toHaveLength(56);
  });

  it("pages phone history independently and exposes audit details without a second poll", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    renderPhoneLedger();
    expect(screen.queryByText("Phone task 498")).toBeNull();
    fireEvent.click(screen.getByText(/52 done/));
    const history = screen.getByRole("list", { name: "Resolved Spur ToDo items" });
    expect(history.children).toHaveLength(50);
    fireEvent.click(screen.getByText(/2 more/));
    expect(history.children).toHaveLength(52);
    fireEvent.click(within(history).getByText("Phone task 549"));
    expect(within(history).getByText("item-549")).toBeVisible();
    expect(screen.getAllByText("Choose the public command")).toHaveLength(1);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("sends no todo fetch while the tab is hidden and one on visible", async () => {
    vi.useFakeTimers();
    setVisibility("hidden");
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response(JSON.stringify(projection), { status: 200 }));
    render(<SessionTodo sessionId="api-1" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(fetchSpy).toHaveBeenCalledTimes(0);
    await act(async () => {
      setVisibility("visible");
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("shows compact human action and expands immutable audit detail", async () => {
    const fullId = "12345678-1234-1234-1234-123456789012";
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({ ...projection, items: [{ ...projection.items[0], id: fullId }] }),
        { status: 200 },
      ),
    );
    render(<SessionTodo sessionId="api-1" />);

    expect(screen.getByLabelText("Loading ToDo")).toBeInTheDocument();
    expect(await screen.findByText("Human action: Choose command name")).toBeInTheDocument();
    const toggle = screen.getByRole("button", { name: /Choose the public command/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(within(toggle).getByText(fullId, { exact: true })).toBeInTheDocument();
    expect(toggle).toHaveAttribute("aria-controls", `todo-audit-${fullId}`);
    expect(screen.getAllByText("Need product input").length).toBeGreaterThan(0);
    expect(
      screen.queryByRole("button", { name: /delete|complete|cancel|resume/i }),
    ).not.toBeInTheDocument();
  });

  it.each([true, false])("omits the entire empty ledger (phone=%s)", async (phone) => {
    const empty: SpurTodoProjection = {
      revision: "event-0",
      status: "resolved",
      counts: { total: 0, open: 0, held: 0, completed: 0, cancelled: 0 },
      items: [],
      finishOverrides: [],
    };
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify(empty), { status: 200 }),
    );
    const { container } = render(<SessionTodo sessionId="api-1" phone={phone} />);
    expect(screen.getByLabelText("Loading ToDo")).toBeInTheDocument();
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  it("keeps the last good projection when polling fails", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify(projection), { status: 200 }))
      .mockRejectedValue(new Error("transport failed"));
    render(<SessionTodo sessionId="api-1" />);
    expect(await screen.findByText("Choose the public command")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText("Choose the public command")).toBeInTheDocument());
  });

  it("shows transport and corrupt-payload failures", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new Error("transport failed"));
    const { unmount } = render(<SessionTodo sessionId="api-1" />);
    expect(await screen.findByRole("alert")).toHaveTextContent("transport failed");
    unmount();

    vi.mocked(globalThis.fetch).mockResolvedValueOnce(
      new Response(JSON.stringify({ status: "resolved", items: [] }), { status: 200 }),
    );
    render(<SessionTodo sessionId="api-2" />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Invalid ToDo response");
  });

  it("summarizes current work, discloses resolved items, and resets disclosure on session change", async () => {
    const active: SpurTodoProjection = {
      ...projection,
      counts: { total: 2, open: 1, held: 0, completed: 1, cancelled: 0 },
      status: "active",
      items: [
        { ...projection.items[0]!, id: "current", status: "open", text: "Current work" },
        { ...projection.items[0]!, id: "done", status: "completed", text: "Finished work" },
      ],
    };
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async () => new Response(JSON.stringify(active), { status: 200 }),
    );
    const { rerender } = render(<SessionTodo sessionId="api-1" />);
    expect(await screen.findByText("Current work")).toBeInTheDocument();
    expect(screen.queryByText("Finished work")).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("All tasks & history", { selector: "summary" }));
    expect(await screen.findByText("Finished work")).toBeInTheDocument();
    expect(screen.getAllByText("Current work")).toHaveLength(1);
    rerender(<SessionTodo sessionId="api-2" />);
    expect(await screen.findByText("Current work")).toBeInTheDocument();
    expect(screen.queryByText("Finished work")).not.toBeInTheDocument();
    expect(screen.getByText("All tasks & history").closest("details")).not.toHaveAttribute("open");
  });

  it("keeps held reasons and required action visible once while all tasks are open", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify(projection), { status: 200 }),
    );
    render(<SessionTodo sessionId="api-1" />);
    expect(await screen.findByText("Need product input")).toBeInTheDocument();
    expect(screen.getByText("Human action: Choose command name")).toBeInTheDocument();
    fireEvent.click(screen.getByText("All tasks & history", { selector: "summary" }));
    await screen.findByRole("list", { name: "All Spur ToDo items" });
    expect(screen.getAllByText("Choose the public command")).toHaveLength(1);
    expect(screen.getByText("Need product input")).toBeInTheDocument();
    const toggle = screen.getByRole("button", { name: /Choose the public command/ });
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(within(toggle).getByText("item-12345678")).toBeInTheDocument();
    expect(within(toggle).getAllByText("Need product input")).toHaveLength(1);
    expect(within(toggle).getAllByText("Human action: Choose command name")).toHaveLength(1);
    const heldItem = toggle.closest("li")!;
    expect(screen.getAllByText("Choose the public command")).toHaveLength(1);
    const audit = heldItem.querySelector(`#${toggle.getAttribute("aria-controls")}`)!;
    expect(within(audit as HTMLElement).getByText("Need product input")).toBeInTheDocument();
    expect(
      within(audit as HTMLElement).getByText("Human action: Choose command name"),
    ).toBeInTheDocument();
  });

  it("hides zero unfinished indicators for resolved work", async () => {
    const resolved: SpurTodoProjection = {
      ...projection,
      revision: "event-3",
      status: "resolved",
      counts: { total: 1, open: 0, held: 0, completed: 1, cancelled: 0 },
      items: [
        {
          ...projection.items[0]!,
          status: "completed",
          latestTransition: {
            type: "completed",
            reason: "Shipped",
            actor: { kind: "agent", agent: "codex", sessionId: "api-1" },
            at: "2026-08-20T10:02:00.000Z",
          },
        },
      ],
    };
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify(resolved), { status: 200 }),
    );
    render(<SessionTodo sessionId="api-1" />);

    expect(await screen.findByText("1 resolved")).toBeInTheDocument();
    expect(screen.queryByText("0 open")).not.toBeInTheDocument();
    expect(screen.queryByText("0 held")).not.toBeInTheDocument();
  });

  it("renders completion override audit history without changing item state", async () => {
    const overridden: SpurTodoProjection = {
      ...projection,
      status: "active",
      counts: { total: 1, open: 1, held: 0, completed: 0, cancelled: 0 },
      items: [{ ...projection.items[0]!, status: "open", latestTransition: undefined }],
      finishOverrides: [
        {
          eventId: "override-1",
          type: "finish_override_recorded",
          reason: "Operator accepted risk",
          unfinishedItemIds: [projection.items[0]!.id],
          actor: { kind: "human", origin: "ui" },
          at: "2026-08-20T10:03:00.000Z",
        },
      ],
    };
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify(overridden), { status: 200 }),
    );
    render(<SessionTodo sessionId="api-1" />);
    fireEvent.click(await screen.findByRole("button", { name: /Choose the public command/ }));

    expect(screen.getByText(/Completion override/)).toBeInTheDocument();
    expect(screen.getByText("Operator accepted risk")).toBeInTheDocument();
    expect(screen.getByLabelText("open")).toBeInTheDocument();
  });

  it("hard-wraps held text and full reasons before expanding audit", async () => {
    const longToken = "supercalifragilisticexpialidocious".repeat(8);
    const overflowing: SpurTodoProjection = {
      ...projection,
      items: [
        {
          ...projection.items[0]!,
          text: longToken,
          latestTransition: {
            type: "held",
            reason: longToken,
            blocker: { kind: "human", requiredAction: "Choose command name" },
            actor: { kind: "agent", agent: "codex", sessionId: "api-1" },
            at: "2026-08-20T10:01:00.000Z",
          },
          history: [
            {
              eventId: "event-1",
              type: "item_held",
              reason: longToken,
              actor: { kind: "system", source: "spawn" },
              at: "2026-08-20T10:00:00.000Z",
            },
          ],
        },
      ],
    };
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify(overflowing), { status: 200 }),
    );
    render(<SessionTodo sessionId="api-1" />);

    const collapsedItemText = (await screen.findAllByText(longToken, { selector: "span" }))[0]!;
    expect(collapsedItemText).toHaveClass("min-w-0");
    expect(collapsedItemText).not.toHaveClass("truncate");
    expect(collapsedItemText).toHaveClass("[overflow-wrap:anywhere]");
    expect(collapsedItemText).toHaveClass("whitespace-pre-wrap");

    fireEvent.click(screen.getByRole("button", { name: new RegExp(longToken) }));
    const expandedItemText = screen.getAllByText(longToken, { selector: "span" })[0]!;
    expect(expandedItemText).toHaveClass("min-w-0");
    expect(expandedItemText).toHaveClass("[overflow-wrap:anywhere]");
    expect(expandedItemText).toHaveClass("whitespace-pre-wrap");
    expect(expandedItemText).not.toHaveClass("truncate");

    const reason = screen.getAllByText(longToken, { selector: "div" })[0] as HTMLElement;
    expect(reason).toHaveClass("[overflow-wrap:anywhere]");
    expect(reason).toHaveClass("whitespace-pre-wrap");
  });

  describe("handoff provenance", () => {
    const system = { kind: "system", source: "handoff" } as const;
    const at = "2026-11-01T10:00:00.000Z";

    function item(
      id: string,
      status: "open" | "cancelled",
      extra: Partial<SpurTodoProjection["items"][number]>,
    ): SpurTodoProjection["items"][number] {
      return {
        id,
        text: `Text ${id}`,
        status,
        added: { reason: "Ship the retry fix before release", actor: system, at },
        history: [],
        ...extra,
      };
    }

    async function renderItems(items: SpurTodoProjection["items"]) {
      const body: SpurTodoProjection = {
        revision: "r",
        status: "active",
        counts: {
          total: items.length,
          open: 1,
          held: 0,
          completed: 0,
          cancelled: items.length - 1,
        },
        items,
        finishOverrides: [],
      };
      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(JSON.stringify(body), { status: 200 }),
      );
      render(<SessionTodo sessionId="api-2" />);
      await screen.findByText("Text inherited");
      fireEvent.click(screen.getByText("All tasks & history", { selector: "summary" }));
      await screen.findByRole("list", { name: "All Spur ToDo items" });
    }

    it("shows the source session on an inherited item", async () => {
      await renderItems([
        item("inherited", "open", { handoffFrom: { sessionId: "api-1", itemId: "old-1" } }),
      ]);
      expect(
        screen.getByText("From api-1 · Ship the retry fix before release"),
      ).toBeInTheDocument();
    });

    it("shows the latest transition reason after the source once the inherited item has one", async () => {
      await renderItems([
        item("inherited", "open", {
          handoffFrom: { sessionId: "api-1", itemId: "old-1" },
          latestTransition: { type: "cancelled", reason: "Not needed", actor: system, at },
        }),
      ]);
      expect(screen.getByText("From api-1 · Not needed")).toBeInTheDocument();
    });

    it("labels a handed-off source item instead of cancelled", async () => {
      await renderItems([
        item("inherited", "open", {}),
        item("moved", "cancelled", {
          handoffTo: { sessionId: "api-2", itemId: "new-1" },
          latestTransition: { type: "cancelled", reason: "handed off to api-2", actor: system, at },
        }),
      ]);
      const glyph = screen.getByLabelText("handed off");
      expect(glyph).toHaveTextContent("→");
      expect(screen.getByText("handed off to api-2")).toBeInTheDocument();
    });

    it("renders a rolled-back inherited copy as plain cancelled", async () => {
      await renderItems([
        item("inherited", "open", {}),
        item("rolled", "cancelled", {
          handoffFrom: { sessionId: "api-1", itemId: "old-1" },
          latestTransition: {
            type: "cancelled",
            reason: "handoff to api-3 failed; item stays open in api-1",
            actor: system,
            at,
          },
        }),
      ]);
      expect(screen.getByLabelText("cancelled")).toHaveTextContent("×");
      expect(screen.queryByLabelText("handed off")).not.toBeInTheDocument();
    });
  });
});
