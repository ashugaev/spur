import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getActivityConfig } from "@/components/ActivityDot";
import { SessionHeader } from "@/components/SessionHeader";
import { TagsContext, type TagsContextValue } from "@/components/TagsContext";
import { CheckIcon } from "@/components/icons/CheckIcon";
import { TrashIcon } from "@/components/icons/TrashIcon";
import { WakeControls } from "@/components/WakeControls";
import { SESSION_PHONE_QUERY } from "@/hooks/useMediaQuery";
import { formatClockTime } from "@/lib/format";
import { toDashboardSession, type SpurSessionView } from "@/lib/types";

const timestamp = "2026-12-01T17:05:00.000Z";
const longTitle = "Refactor the agent header across viewport sizes without losing session actions";
const noop = () => {};
const asyncNoop = async () => {};

function sessionFixture(overrides: Partial<SpurSessionView> = {}) {
  return toDashboardSession({
    id: "demo-a1",
    project: "demo",
    agent: "claude",
    branch: "main",
    prompt: "Task prompt",
    lifecycle: { instanceId: "test-instance", revision: 0, operation: null },
    status: "running",
    state: "working",
    worktree: true,
    tmuxSession: "demo-a1",
    workspaceExists: true,
    worktreePath: "/tmp/example",
    runtimeAlive: true,
    createdAt: timestamp,
    updatedAt: timestamp,
    lastActivityAt: timestamp,
    ...overrides,
  });
}

function header(
  session = sessionFixture(),
  actions: Partial<React.ComponentProps<typeof SessionHeader>> = {},
) {
  return (
    <SessionHeader
      activity="working"
      busyAction={null}
      copyIcon={null}
      deskSpawning={false}
      links={[]}
      moreIcon={null}
      onAddAgent={noop}
      onComplete={asyncNoop}
      onCopyBranch={noop}
      onCopyId={noop}
      onHandoff={noop}
      onKill={asyncNoop}
      onLogs={noop}
      onPause={asyncNoop}
      onRename={noop}
      onRespawn={noop}
      onRestart={asyncNoop}
      onSwitchAccount={noop}
      session={session}
      title={longTitle}
      wake={null}
      {...actions}
    />
  );
}

function renderHeader(
  session = sessionFixture(),
  actions: Partial<React.ComponentProps<typeof SessionHeader>> = {},
) {
  return render(header(session, actions));
}

function matchPhone() {
  const matchMedia = window.matchMedia.bind(window);
  vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
    ...matchMedia(query),
    matches: query === SESSION_PHONE_QUERY,
  }));
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("session header", () => {
  it("keeps the tag sheet and a focus target as the first tag appears and disappears", () => {
    matchPhone();
    const value: TagsContextValue = {
      catalog: [{ name: "bug", description: "Bug", color: "#ff0000" }],
      isPending: () => false,
      isToggleBlocked: () => false,
      applyTags: vi.fn(),
    };
    const view = (tags: string[], context = value) => (
      <TagsContext.Provider value={context}>
        {header(sessionFixture({ slots: { links: [], tags } }))}
      </TagsContext.Provider>
    );
    const { rerender } = render(view([]));
    const task = screen.getByRole("button", { name: "Task actions" });
    expect(screen.queryByRole("navigation", { name: "Task" })).toBeNull();
    fireEvent.click(task);
    fireEvent.click(screen.getByRole("menuitem", { name: "Add tag" }));
    rerender(view(["bug"]));
    fireEvent.click(screen.getByRole("button", { name: "Close tags" }));
    expect(task).toHaveFocus();
    rerender(view(["bug"], { ...value, catalog: [] }));
    fireEvent.click(screen.getByRole("button", { name: "Tags · 1" }));
    rerender(view([]));
    expect(screen.queryByRole("navigation", { name: "Task" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Close tags" }));
    expect(task).toHaveFocus();
  });

  it("omits empty phone tags and the add action without a catalog", () => {
    matchPhone();
    renderHeader();
    expect(screen.queryByRole("button", { name: /Tags/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Task actions" }));
    expect(screen.queryByRole("menuitem", { name: "Add tag" })).toBeNull();
  });

  it("measures the clamped phone label inside the full-height rename button", () => {
    matchPhone();
    renderHeader();
    const rename = screen.getByRole("button", { name: `Rename: ${longTitle}` });
    const label = within(rename).getByText(longTitle);
    expect(label).toHaveClass("line-clamp-2");
    Object.defineProperties(label, { scrollHeight: { value: 60 }, clientHeight: { value: 32 } });
    fireEvent.focus(rename);
    expect(screen.getByRole("tooltip")).toHaveTextContent(longTitle);
  });

  it("keeps phone task actions separate from the active agent actions", () => {
    matchPhone();
    const onAddAgent = vi.fn();
    const onCloseTask = vi.fn(async () => true);
    const onComplete = vi.fn(asyncNoop);
    renderHeader(undefined, { onAddAgent, onCloseTask, onComplete, terminalEligible: true });
    expect(screen.queryByRole("button", { name: "Terminal" })).not.toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "Desk" })).not.toBeInTheDocument();
    const agents = screen.getByRole("navigation", { name: "Agents" });
    const taskActions = screen.getByRole("button", { name: "Task actions" });
    fireEvent.click(taskActions);
    const taskMenu = screen.getByRole("menu", { name: "Task actions" });
    expect(within(taskMenu).queryByText("Logs")).not.toBeInTheDocument();
    fireEvent.click(within(taskMenu).getByRole("menuitem", { name: "Add agent" }));
    expect(onAddAgent).toHaveBeenCalledOnce();
    fireEvent.click(taskActions);
    const closeTask = screen.getByRole("menuitem", { name: "Close task" });
    expect(closeTask.querySelector("rect")).toBeInTheDocument();
    fireEvent.click(closeTask);
    expect(onCloseTask).toHaveBeenCalledOnce();
    expect(onComplete).not.toHaveBeenCalled();
    fireEvent.click(within(agents).getByRole("button", { name: "Agent actions" }));
    expect(screen.queryByRole("menuitem", { name: "Close task" })).not.toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Logs" })).toBeInTheDocument();
    const trash = render(<TrashIcon />).container.querySelector("path");
    expect(screen.getByRole("menuitem", { name: "Kill" }).querySelector("path")).toEqual(trash);
  });

  it("reveals the selected phone tab on entry without overriding manual scroll on poll", () => {
    matchPhone();
    const members: NonNullable<SpurSessionView["deskGroupMembers"]> = [
      { id: "demo-b2", agent: "cursor", status: "running", state: "error", runtimeAlive: true },
      { id: "demo-c3", agent: "codex", status: "running", state: "waiting", runtimeAlive: true },
      {
        id: "demo-d4",
        agent: "opencode",
        status: "completed",
        state: "stopped",
        runtimeAlive: false,
      },
      { id: "demo-e5", agent: "opencode", status: "killed", state: "killed", runtimeAlive: false },
      { id: "demo-a1", agent: "claude", status: "running", state: "working", runtimeAlive: true },
    ];
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      const rect = (left: number, right: number) =>
        ({
          left,
          right,
          width: right - left,
          height: 32,
          top: 0,
          bottom: 32,
          x: left,
          y: 0,
          toJSON: () => ({}),
        }) as DOMRect;
      return this.getAttribute("aria-current") === "page" ? rect(250, 350) : rect(0, 300);
    });
    const { rerender } = renderHeader(sessionFixture({ deskGroupMembers: members }));
    const agents = screen.getByRole("navigation", { name: "Agents" });
    expect(agents.scrollLeft).toBe(50);
    expect(within(agents).getAllByRole("link")).toHaveLength(2);
    agents.scrollLeft = 12;
    rerender(
      header(sessionFixture({ deskGroupMembers: members.map((member) => ({ ...member })) })),
    );
    expect(agents.scrollLeft).toBe(12);
    fireEvent.click(screen.getByRole("button", { name: "Task actions" }));
    const showClosed = screen.getByRole("menuitem", { name: "Show closed · 1" });
    expect(showClosed.querySelector("svg circle")).toBeInTheDocument();
    fireEvent.click(showClosed);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(within(agents).getByRole("link", { name: /demo-d4/ })).toBeInTheDocument();
    expect(within(agents).queryByRole("link", { name: /demo-e5/ })).not.toBeInTheDocument();
  });

  it.each([
    ["working", "working"],
    ["starting", "working"],
    ["waiting", "attention"],
    ["rate_limited", "attention"],
    ["completed", "ready"],
    ["needs_input", "error"],
    ["error", "error"],
    ["budget_limited", "error"],
    ["closed", "inactive"],
    ["stopped", "inactive"],
    ["killed", "inactive"],
    [null, "inactive"],
  ])("uses the shared activity tone for %s", (activity, tone) => {
    expect(getActivityConfig(activity).tone).toBe(tone);
  });

  it("reveals a clipped title on hover and keyboard focus and retains rename", () => {
    const onRename = vi.fn();
    renderHeader(undefined, { onRename });
    const heading = screen.getByRole("heading", { level: 1, name: longTitle });
    const rename = within(heading).getByRole("button", { name: `Rename: ${longTitle}` });
    Object.defineProperties(rename, {
      scrollWidth: { value: 500 },
      clientWidth: { value: 150 },
    });
    fireEvent.mouseEnter(rename);
    expect(screen.getByRole("tooltip")).toHaveTextContent(longTitle);
    fireEvent.mouseLeave(heading);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    fireEvent.focus(rename);
    expect(screen.getByRole("tooltip")).toHaveTextContent(longTitle);
    fireEvent.keyDown(rename, { key: "Escape" });
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    fireEvent.click(rename);
    expect(onRename).toHaveBeenCalledOnce();
  });

  it("shows a full clipped title but suppresses rename during lifecycle work", () => {
    const onRename = vi.fn();
    renderHeader(sessionFixture({ lifecyclePending: "restore" }), { onRename });
    const rename = screen.getByRole("button", { name: `Rename: ${longTitle}` });
    Object.defineProperties(rename, {
      scrollHeight: { value: 160 },
      clientHeight: { value: 44 },
    });
    fireEvent.focus(rename);
    expect(screen.getByRole("tooltip")).toHaveTextContent(longTitle);
    expect(rename).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(rename);
    expect(onRename).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Agent actions" }));
    expect(screen.getByRole("menuitem", { name: "Handoff to another agent" })).toBeDisabled();
    expect(screen.getByRole("menuitem", { name: "Logs" })).toBeEnabled();
  });

  it("scopes shortcuts to menu focus, supports arrow navigation and restores focus on Escape", () => {
    vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue({
      length: 1,
    } as DOMRectList);
    const onKill = vi.fn(asyncNoop);
    renderHeader(undefined, { onKill });
    const trigger = screen.getByRole("button", { name: "Agent actions" });
    fireEvent.keyDown(trigger, { key: "K", shiftKey: true });
    expect(onKill).not.toHaveBeenCalled();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const handoff = screen.getByRole("menuitem", { name: "Handoff to another agent" });
    expect(handoff).toHaveFocus();
    fireEvent.keyDown(handoff, { key: "ArrowDown" });
    const restart = screen.getByRole("menuitem", { name: "Restart session" });
    expect(restart).toHaveFocus();
    fireEvent.keyDown(restart, { key: "Escape" });
    expect(trigger).toHaveFocus();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    fireEvent.keyDown(screen.getByRole("menuitem", { name: "Handoff to another agent" }), {
      key: "K",
      shiftKey: true,
    });
    expect(onKill).toHaveBeenCalledOnce();
  });

  it("ensures the selected member survives narrow width and retains every overflow link", () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.tagName === "NAV" ? 180 : 0;
    });
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.hasAttribute("data-desk-menu")) return 24;
      return this.hasAttribute("data-desk-tab") ? 85 : 0;
    });
    renderHeader(
      sessionFixture({
        deskGroupMembers: [
          { id: "demo-b2", agent: "cursor", status: "running", state: "error", runtimeAlive: true },
          {
            id: "demo-a1",
            agent: "claude",
            status: "running",
            state: "working",
            runtimeAlive: true,
          },
          {
            id: "demo-c3",
            agent: "codex",
            status: "running",
            state: "waiting",
            runtimeAlive: true,
          },
          {
            id: "demo-d4",
            agent: "opencode",
            status: "completed",
            state: "stopped",
            runtimeAlive: false,
          },
          {
            id: "demo-e5",
            agent: "opencode",
            status: "killed",
            state: "killed",
            runtimeAlive: false,
          },
        ],
      }),
    );
    const desk = screen.getByRole("navigation", { name: "Desk" });
    expect(
      within(desk).getByLabelText("claude demo-a1").closest('[aria-current="page"]'),
    ).toHaveAttribute("aria-current", "page");
    fireEvent.click(within(desk).getByRole("button", { name: "Desk actions" }));
    expect(within(desk).getByRole("menuitem", { name: /cursor · demo-b2/i })).toHaveAttribute(
      "href",
      "/sessions/demo-b2",
    );
    expect(within(desk).getByRole("menuitem", { name: /codex · demo-c3/i })).toHaveAttribute(
      "href",
      "/sessions/demo-c3",
    );
    fireEvent.click(within(desk).getByRole("menuitem", { name: "Show closed · 1" }));
    expect(within(desk).getByRole("menuitem", { name: /demo-d4/ })).toBeInTheDocument();
    expect(within(desk).queryByRole("menuitem", { name: /demo-e5/ })).not.toBeInTheDocument();
  });

  it("synthesizes a selected desk tab for a killed session without a projection", () => {
    renderHeader(sessionFixture({ status: "killed", state: "killed", runtimeAlive: false }), {
      activity: "closed",
    });
    expect(
      screen.getByLabelText("claude demo-a1").closest('[aria-current="page"]'),
    ).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("banner")).toHaveTextContent("closed");
    expect(screen.getByRole("button", { name: "Edit and respawn" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Agent actions" }));
    expect(screen.queryByRole("menuitem", { name: "Kill" })).not.toBeInTheDocument();
  });

  it("reads a focused neighbour after 400ms and opens its full source without navigating", async () => {
    vi.useFakeTimers();
    const prompt = `First line\n${"one more line\n".repeat(40)}Full source tail`;
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(JSON.stringify({ prompt })));
    renderHeader(
      sessionFixture({
        deskGroupMembers: [
          { id: "demo-b2", agent: "cursor", status: "running", state: "error", runtimeAlive: true },
        ],
      }),
    );
    const link = screen.getByRole("link", { name: "cursor demo-b2" });
    act(() => link.focus());
    await act(async () => vi.advanceTimersByTimeAsync(399));
    expect(fetch).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(fetch).toHaveBeenCalledWith(
      "/api/sessions/demo-b2",
      expect.objectContaining({ cache: "no-store" }),
    );
    expect(screen.getByRole("tooltip")).not.toHaveTextContent("Full source tail");
    const open = screen.getByRole("button", { name: "Show full prompt" });
    act(() => open.focus());
    fireEvent.click(open);
    const fullPrompt = screen.getByLabelText("Full prompt for cursor demo-b2");
    expect(fullPrompt.textContent).toBe(prompt);
    expect(fullPrompt).toHaveFocus();
    fireEvent.keyDown(fullPrompt, { key: "Escape" });
    expect(link).toHaveFocus();
    expect(screen.queryByLabelText("Full prompt for cursor demo-b2")).not.toBeInTheDocument();
  });

  it("shows the first configured wake with a count and keeps all controls in order", () => {
    vi.setSystemTime(new Date("2026-12-01T10:05:00.000Z"));
    const session = sessionFixture({
      intervalWake: { nextDueAt: timestamp, intervalMs: 3600000, message: "Interval message" },
      dailyWake: {
        nextDueAt: "2026-12-01T15:05:00.000Z",
        dailyAt: ["15:05"],
        message: "Daily message",
      },
      scheduledWake: { dueAt: "2026-12-01T12:05:00.000Z", message: "Scheduled message" },
    });
    renderHeader(session, {
      wake: (
        <WakeControls
          inputFieldEdges
          session={session}
          onRefresh={asyncNoop}
          onSessionUpdated={noop}
          showErrorToast={() => 0}
          showSuccessToast={() => 0}
        />
      ),
    });
    const wake = screen.getByRole("button", { name: "3 wakes configured" });
    expect(wake).toHaveTextContent(`${formatClockTime(timestamp)} · in 7h +2`);
    fireEvent.click(wake);
    const dialog = screen.getByRole("dialog", { name: "Wake controls" });
    expect(
      within(dialog)
        .getAllByRole("textbox")
        .map((textbox) => (textbox as HTMLTextAreaElement).value),
    ).toEqual(["Interval message", "Daily message", "Scheduled message"]);
  });

  it("ignores a neighbour prompt that resolves after focus moves away", async () => {
    vi.useFakeTimers();
    let resolveResponse: (response: Response) => void = () => {};
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveResponse = resolve;
        }),
    );
    renderHeader(
      sessionFixture({
        deskGroupMembers: [
          { id: "demo-b2", agent: "cursor", status: "running", state: "error", runtimeAlive: true },
        ],
      }),
    );
    const link = screen.getByRole("link", { name: "cursor demo-b2" });
    act(() => link.focus());
    await act(async () => vi.advanceTimersByTimeAsync(400));
    const request = fetch.mock.calls[0][1];
    act(() => screen.getByRole("button", { name: "Agent actions" }).focus());
    expect(request?.signal?.aborted).toBe(true);
    await act(async () => resolveResponse(new Response(JSON.stringify({ prompt: "Old preview" }))));
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  it("keeps one title, a dashboard link and only the state action in the strip", () => {
    const onPause = vi.fn(asyncNoop);
    renderHeader(undefined, { terminalEligible: true, onPause });
    expect(screen.getByRole("link", { name: "Back to dashboard" })).toHaveAttribute("href", "/");
    const strip = screen.getByRole("status").closest<HTMLElement>("[data-session-strip]")!;
    expect(strip).not.toHaveTextContent(longTitle);
    expect(within(strip).queryByRole("button", { name: "Terminal" })).toBeNull();
    const pause = within(strip).getByRole("button", { name: "Pause" });
    fireEvent.click(pause);
    expect(onPause).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Agent actions" }));
    expect(screen.queryByRole("menuitem", { name: "Pause" })).not.toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Rename" })).not.toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Restart session" })).toBeEnabled();
  });

  it("keeps pending recovery visible and disabled through lifecycle projection", () => {
    renderHeader(sessionFixture({ lifecyclePending: "restore", runtimeAlive: false }), {
      busyAction: "restore",
      onRestore: asyncNoop,
    });
    expect(screen.getByRole("button", { name: "Restoring session" })).toBeDisabled();
  });

  it.each([
    [false, "completed"],
    [false, "working"],
    [true, "working"],
  ] as const)(
    "retains Close dispatch and menu ownership for phone=%s, state=%s",
    async (phone, state) => {
      const matchMedia = window.matchMedia.bind(window);
      vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
        ...matchMedia(query),
        matches: phone && query === SESSION_PHONE_QUERY,
      }));
      const onComplete = vi.fn(asyncNoop);
      renderHeader(sessionFixture({ state }), { activity: state, onComplete });
      const inStrip = state === "completed";
      const trigger = screen.getByRole("button", {
        name: "Agent actions",
      });
      if (!inStrip) fireEvent.click(trigger);
      const close = screen.getByRole(inStrip ? "button" : "menuitem", { name: /close session/i });
      expect(close).toHaveAccessibleName(phone ? "Close session" : "Close Session");
      if (phone) {
        expect(close.querySelector("path")).toEqual(
          render(<CheckIcon />).container.querySelector("path"),
        );
      }
      expect(close).toBeEnabled();
      await act(async () => {
        fireEvent.click(close);
      });
      expect(onComplete).toHaveBeenCalledOnce();
      if (inStrip) {
        fireEvent.click(trigger);
        expect(screen.queryByRole("menuitem", { name: /close session/i })).not.toBeInTheDocument();
      } else {
        expect(screen.queryByRole("menu")).not.toBeInTheDocument();
      }
    },
  );

  it.each([null, "reopen"] as const)(
    "orders respawn before reopen without changing callbacks or busy gates: %s",
    (busyAction) => {
      const onReopen = vi.fn(asyncNoop);
      const onRespawn = vi.fn();
      renderHeader(sessionFixture({ status: "completed", state: "closed", runtimeAlive: false }), {
        activity: "closed",
        busyAction,
        onReopen,
        onRespawn,
      });
      const strip = screen.getByRole("status").closest<HTMLElement>("[data-session-strip]")!;
      const secondary = within(strip).getByRole("button", { name: "Edit and respawn" });
      const primary = within(strip).getByRole("button", {
        name: busyAction ? "Reopening session" : "Reopen",
      });
      expect(
        secondary.compareDocumentPosition(primary) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      if (busyAction) {
        expect(secondary).toBeDisabled();
        expect(primary).toBeDisabled();
      } else {
        fireEvent.click(secondary);
        fireEvent.click(primary);
        expect(onRespawn).toHaveBeenCalledOnce();
        expect(onReopen).toHaveBeenCalledOnce();
      }
      fireEvent.click(screen.getByRole("button", { name: "Agent actions" }));
      const menu = screen.getByRole("menu", { name: "Agent actions" });
      expect(
        within(menu).queryByRole("menuitem", { name: /respawn|reopen/i }),
      ).not.toBeInTheDocument();
    },
  );

  it("anchors Agent actions to the selected tab with clamp/flip while Desk keeps trigger-end positioning", () => {
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    let selected: HTMLElement | null = null;
    let agent: HTMLElement | null = null;
    let desk: HTMLElement | null = null;
    let anchor = new DOMRect(100, 180, 200, 32);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this === selected) return anchor;
      if (this === agent) return new DOMRect(260, 180, 20, 20);
      if (this === desk) return new DOMRect(400, 180, 20, 20);
      return this.getAttribute("role") === "menu"
        ? new DOMRect(0, 0, 200, 120)
        : originalRect.call(this);
    });
    renderHeader();
    agent = screen.getByRole("button", { name: "Agent actions" });
    selected = agent.closest<HTMLElement>('[aria-current="page"]')!;
    fireEvent.click(agent);
    const menu = screen.getByRole("menu", { name: "Agent actions" });
    expect(menu.style.left).toBe("100px");
    expect(menu.style.top).toBe("220px");
    anchor = new DOMRect(-20, window.innerHeight - 16, 200, 32);
    fireEvent.resize(window);
    expect(menu.style.left).toBe("8px");
    expect(menu.style.top).toBe(`${window.innerHeight - 144}px`);
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(agent).toHaveFocus();
    desk = screen.getByRole("button", { name: "Desk actions" });
    fireEvent.click(desk);
    const deskMenu = screen.getByRole("menu", { name: "Desk actions" });
    expect(deskMenu.style.left).toBe("220px");
    expect(deskMenu.style.top).toBe("208px");
    fireEvent.keyDown(deskMenu, { key: "Escape" });
    expect(desk).toHaveFocus();
  });
});
