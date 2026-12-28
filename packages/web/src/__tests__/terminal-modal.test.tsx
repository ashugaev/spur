import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/components/DirectTerminal", () => ({
  DirectTerminal: ({
    onClose,
    title,
    model,
    hideHeader,
    phone,
    showConnectionStatusInToolbar,
    sessionId,
  }: {
    onClose: () => void;
    title?: string;
    model?: string;
    hideHeader?: boolean;
    phone?: boolean;
    showConnectionStatusInToolbar?: boolean;
    sessionId: string;
  }) => (
    <div
      data-testid="direct-terminal"
      data-model={model}
      data-title={title}
      data-session={sessionId}
    >
      {showConnectionStatusInToolbar ? <span>Connection status</span> : null}
      {hideHeader ? null : (
        <button onClick={onClose} type="button">
          {phone ? "Back" : "close"}
        </button>
      )}
    </div>
  ),
}));

import { TerminalModal } from "@/components/TerminalModal";
import { SESSION_PHONE_QUERY } from "@/hooks/useMediaQuery";
import type { DashboardSession } from "@/lib/types";

function makeSession(): DashboardSession {
  return {
    id: "sess-1",
    projectId: "proj",
    projectName: "Project",
    agent: "claude",
    title: "My session",
    prompt: "",
    startupAttachmentIds: [],
    branch: null,
    worktree: false,
    tmuxSession: "tmux-1",
    status: "running",
    state: "working",
    createdAt: "",
    updatedAt: "",
    lastActivityAt: "",
    runtimeAlive: true,
    workspaceExists: true,
    worktreePath: "",
    services: [],
    artifacts: [],
    queuedMessages: { messages: [], awaitingPrompt: false },
    sidecars: [],
    links: [],
    hasServiceIssues: false,
    deskKey: "",
  } as DashboardSession;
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
});

describe("TerminalModal", () => {
  it.each(["dashboard", "agent"])("shares the phone Back bar and status from %s", (source) => {
    matchPhone();
    const onClose = vi.fn();
    const trigger = document.createElement("button");
    document.body.append(trigger);
    if (source === "dashboard") trigger.focus();
    const { unmount } = render(
      <TerminalModal
        opener={source === "agent" ? trigger : undefined}
        session={makeSession()}
        onClose={onClose}
      />,
    );
    expect(screen.getByTestId("direct-terminal")).toHaveAttribute("data-session", "tmux-1");
    expect(screen.getByTestId("direct-terminal")).toHaveAttribute("data-title", "My session");
    expect(screen.getByText("Connection status")).toBeVisible();
    expect(screen.queryByRole("button", { name: "close" })).toBeNull();
    expect(screen.getByRole("dialog")).toHaveClass(
      "pt-[var(--safe-top)]",
      "pb-[var(--safe-bottom)]",
    );
    expect(document.documentElement.style.overflow).toBe("hidden");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(onClose).toHaveBeenCalledOnce();
    unmount();
    expect(trigger).toHaveFocus();
    trigger.remove();
    expect(document.documentElement.style.overflow).toBe("");
  });

  it("uses the project on phones when the title would fall back to the session id", () => {
    matchPhone();
    render(<TerminalModal session={{ ...makeSession(), title: null }} onClose={vi.fn()} />);
    expect(screen.getByTestId("direct-terminal")).toHaveAttribute("data-title", "Project");
    expect(screen.getByRole("button", { name: "Back" })).toHaveFocus();
    expect(screen.queryByText("sess-1")).toBeNull();
  });

  it("retains the sidecar target and default header", () => {
    matchPhone();
    render(
      <TerminalModal
        session={makeSession()}
        tmuxSessionOverride="sidecar-web"
        titleSuffix="web"
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByTestId("direct-terminal")).toHaveAttribute("data-session", "sidecar-web");
    expect(screen.getByRole("button", { name: "close" })).toBeVisible();
    expect(screen.queryByText("Connection status")).toBeNull();
  });

  it("renders the mocked DirectTerminal", () => {
    render(<TerminalModal session={makeSession()} onClose={() => undefined} />);
    expect(screen.getByTestId("direct-terminal")).toBeInTheDocument();
  });

  it("renders a dialog with the session id in its aria label", () => {
    render(<TerminalModal session={makeSession()} onClose={() => undefined} />);
    expect(screen.getByRole("dialog")).toHaveAttribute("aria-label", "Terminal sess-1");
  });

  it("invokes onClose when the close action fires", () => {
    const onClose = vi.fn();
    render(<TerminalModal session={makeSession()} onClose={onClose} />);
    fireEvent.click(screen.getByRole("button", { name: "close" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("passes the session model through to DirectTerminal", () => {
    const session = { ...makeSession(), model: "claude-model-id" };
    render(<TerminalModal session={session} onClose={() => undefined} />);
    expect(screen.getByTestId("direct-terminal")).toHaveAttribute("data-model", "claude-model-id");
  });

  it("omits the model attribute when the session has no model", () => {
    render(<TerminalModal session={makeSession()} onClose={() => undefined} />);
    expect(screen.getByTestId("direct-terminal")).not.toHaveAttribute("data-model");
  });

  it("insets the fullscreen overlay top by the display safe area", () => {
    render(<TerminalModal session={makeSession()} onClose={() => undefined} />);
    const overlay = screen.getByRole("dialog");
    expect(overlay.className).toContain("pt-[max(0.5rem,var(--safe-top))]");
    expect(overlay.className).not.toMatch(/(^|\s)p-2(\s|$)/);
  });
});
