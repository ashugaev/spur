import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { SessionPaneBar, SessionPaneButtons, SessionSheet } from "@/components/SessionContext";
import headerStyles from "@/components/SessionHeader.module.css";
import { ShortcutHints } from "@/components/ShortcutHints";

describe("SessionPaneButtons", () => {
  it("keeps Chat visible without a terminal, widgets or files", () => {
    const onOpen = vi.fn();
    render(
      <SessionPaneButtons canAttach={false} needsInput widgets={0} artifacts={0} onOpen={onOpen} />,
    );
    const chat = screen.getByRole("button", { name: "Chat" });
    expect(screen.getAllByRole("button")).toEqual([chat]);
    expect(chat).toHaveClass("text-[var(--color-status-error)]");
    fireEvent.click(chat);
    expect(onOpen).toHaveBeenCalledWith("chat", chat);
  });

  it("opens each available pane with its own return target, in the original order", () => {
    const onOpen = vi.fn();
    render(
      <SessionPaneButtons
        canAttach
        needsInput={false}
        widgets={1}
        artifacts={250}
        onOpen={onOpen}
      />,
    );
    const buttons = screen.getAllByRole("button");
    const names = ["Terminal", "Chat", "Widgets 1", "Artifacts 250"];
    expect(buttons).toHaveLength(names.length);
    buttons.forEach((button, index) => {
      expect(button).toHaveAccessibleName(names[index]);
      expect(button).toHaveAttribute("aria-haspopup", "dialog");
      fireEvent.click(button);
      expect(onOpen).toHaveBeenLastCalledWith(names[index].split(" ")[0].toLowerCase(), button);
    });
    expect(buttons[1]).not.toHaveClass("text-[var(--color-status-error)]");
  });
});

describe("SessionPaneBar", () => {
  const session = {
    id: "agent-with-a-long-identifier",
    state: "needs_input",
    status: "running",
  } as const;

  it("shows the active agent state in Chat", () => {
    const onBack = vi.fn();
    render(<SessionPaneBar session={session} title="Chat" onBack={onBack} />);
    expect(screen.getByTitle(session.id)).toHaveTextContent("agent-wi…entifier");
    expect(screen.getByText("needs input")).toBeVisible();
    const back = screen.getByRole("button", { name: "Back" });
    expect(back).toHaveClass("size-8", headerStyles.phoneTarget);
    fireEvent.click(back);
    expect(onBack).toHaveBeenCalledOnce();
  });

  it.each(["Task", "Widgets", "Artifacts"] as const)("omits state text in %s", (title) => {
    render(<SessionPaneBar session={session} title={title} onBack={vi.fn()} />);
    expect(screen.queryByText("needs input")).toBeNull();
    if (title === "Task") expect(screen.queryByRole("heading")).toBeNull();
    else expect(screen.getByRole("heading", { name: title })).toBeVisible();
  });
});

describe("SessionSheet", () => {
  it("preserves the session scroll position and restores the page's own overflow", () => {
    const view = (open: boolean) => (
      <main data-session-page style={{ overflowY: "auto" }}>
        {open && (
          <SessionSheet title="Runtime" opener={null} onClose={vi.fn()}>
            Body
          </SessionSheet>
        )}
      </main>
    );
    const { rerender } = render(view(false));
    const page = screen.getByRole("main");
    page.scrollTop = 120;
    rerender(view(true));
    expect(page.style.overflowY).toBe("hidden");
    rerender(view(false));
    expect(page.style.overflowY).toBe("auto");
    expect(page.scrollTop).toBe(120);
  });

  it("locks scrolling, wraps focus in both directions and restores the opener", () => {
    render(<button>Show runtime</button>);
    const opener = screen.getByRole("button");
    opener.focus();
    const onClose = vi.fn();
    const { unmount } = render(
      <ShortcutHints phone>
        <SessionSheet title="Runtime" opener={opener} onClose={onClose}>
          <button>Copy path</button>
          <button hidden>Hidden</button>
        </SessionSheet>
      </ShortcutHints>,
    );
    const sheet = screen.getByRole("dialog", { name: "Runtime" });
    expect(sheet).toHaveAttribute("aria-modal", "true");
    const close = within(sheet).getByRole("button", { name: "Close runtime" });
    expect(close).toHaveClass("size-8", "after:size-11");
    expect(close).toHaveFocus();
    expect(document.documentElement.style.overflow).toBe("hidden");
    fireEvent.keyDown(close, { key: "Tab", shiftKey: true });
    const copy = screen.getByRole("button", { name: "Copy path" });
    expect(copy).toHaveFocus();
    fireEvent.keyDown(copy, { key: "Tab" });
    expect(close).toHaveFocus();
    fireEvent.click(close);
    expect(onClose).toHaveBeenCalledOnce();
    unmount();
    expect(opener).toHaveFocus();
    expect(document.documentElement.style.overflow).toBe("");
  });

  it("leaves nested dismissal to the child and ignores its closing pointer gesture", () => {
    const onClose = vi.fn();
    const sheet = (menu: boolean) => (
      <SessionSheet title="Tags" opener={null} onClose={onClose}>
        <input aria-label="Search tags" />
        {menu ? <div role="menu">Tag options</div> : null}
      </SessionSheet>
    );
    const { rerender } = render(sheet(true));
    const panel = screen.getByRole("dialog", { name: "Tags" });
    expect(panel).toHaveClass("h-[78dvh]");
    const backdrop = panel.parentElement!;
    fireEvent.keyDown(panel, { key: "Escape" });
    fireEvent.pointerDown(backdrop);
    rerender(sheet(false));
    fireEvent.click(backdrop);
    fireEvent.click(panel);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.pointerDown(backdrop);
    fireEvent.click(backdrop);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("suspends dismissal behind a terminal and restores the prior focused control", () => {
    const onClose = vi.fn();
    const sheet = (covered: boolean) => (
      <SessionSheet title="Sidecars" opener={null} onClose={onClose} covered={covered}>
        <button>Terminal</button>
      </SessionSheet>
    );
    const { rerender } = render(sheet(false));
    expect(screen.getByRole("dialog", { name: "Sidecars" })).toHaveClass("min-h-[min(180px,78%)]");
    const terminal = screen.getByRole("button", { name: "Terminal" });
    terminal.focus();
    rerender(sheet(true));
    terminal.blur();
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    rerender(sheet(false));
    expect(terminal).toHaveFocus();
    fireEvent.keyDown(terminal, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
  });
});
