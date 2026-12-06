import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getActivityConfig } from "@/components/ActivityDot";
import { SessionHeader } from "@/components/SessionHeader";
import { WakeControls } from "@/components/WakeControls";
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

function renderHeader(
  session = sessionFixture(),
  actions: Partial<React.ComponentProps<typeof SessionHeader>> = {},
) {
  return render(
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
    />,
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("session header", () => {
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

    fireEvent.click(screen.getByRole("button", { name: "More session actions" }));
    expect(screen.getByRole("menuitem", { name: "Handoff to another agent" })).toBeDisabled();
    expect(screen.getByRole("menuitem", { name: "Logs" })).toBeEnabled();
  });

  it("scopes shortcuts to menu focus, supports arrow navigation and restores focus on Escape", () => {
    vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue({
      length: 1,
    } as DOMRectList);
    const onRename = vi.fn();
    const onKill = vi.fn(asyncNoop);
    renderHeader(undefined, { onRename, onKill });
    const trigger = screen.getByRole("button", { name: "More session actions" });
    fireEvent.keyDown(trigger, { key: "K", shiftKey: true });
    expect(onKill).not.toHaveBeenCalled();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const rename = screen.getByRole("menuitem", { name: "Rename" });
    expect(rename).toHaveFocus();
    fireEvent.keyDown(rename, { key: "ArrowDown" });
    const handoff = screen.getByRole("menuitem", { name: "Handoff to another agent" });
    expect(handoff).toHaveFocus();
    fireEvent.keyDown(handoff, { key: "Escape" });
    expect(trigger).toHaveFocus();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    fireEvent.keyDown(screen.getByRole("menuitem", { name: "Rename" }), { key: "r" });
    expect(onRename).toHaveBeenCalledOnce();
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
    expect(within(desk).getByRole("link", { name: "claude demo-a1" })).toHaveAttribute(
      "aria-current",
      "page",
    );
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
    expect(screen.getByRole("link", { name: "claude demo-a1" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(screen.getByRole("banner")).toHaveTextContent("closed");
    fireEvent.click(screen.getByRole("button", { name: "More session actions" }));
    expect(screen.getByRole("menuitem", { name: "Edit & Respawn" })).toBeEnabled();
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
    act(() => screen.getByRole("link", { name: "claude demo-a1" }).focus());
    expect(request?.signal?.aborted).toBe(true);
    await act(async () => resolveResponse(new Response(JSON.stringify({ prompt: "Old preview" }))));
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });
});
