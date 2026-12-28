import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/components/DirectTerminal", () => ({
  DirectTerminal: ({
    onClose,
    title,
    model,
    hideHeader,
    phone,
    requestAction,
    showConnectionStatusInToolbar,
    sessionId,
  }: {
    onClose: () => void;
    title?: string;
    model?: string;
    hideHeader?: boolean;
    phone?: boolean;
    requestAction?: { label: string; onOpen: () => void; pending?: boolean };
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
      {requestAction ? (
        <button type="button" onClick={requestAction.onOpen} disabled={requestAction.pending}>
          {requestAction.label}
        </button>
      ) : null}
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
  it("opens only actionable questions in the main terminal and suspends it under the dialog", () => {
    const onOpenRequest = vi.fn();
    const session: DashboardSession = { ...makeSession(), state: "needs_input" };
    const props = { session, onClose: vi.fn(), onOpenRequest };
    const { rerender } = render(<TerminalModal {...props} />);
    expect(screen.queryByRole("button", { name: /Answer/ })).toBeNull();
    const summary = { ...session, requestNeedsDetail: true };
    rerender(<TerminalModal {...props} session={summary} requestPending />);
    expect(screen.getByRole("button", { name: /Answer/ })).toBeDisabled();
    const menu: DashboardSession = {
      ...session,
      request: { kind: "menu", id: "q", question: "Choose", options: [{ text: "Go", index: 0 }] },
    };
    rerender(<TerminalModal {...props} session={menu} />);
    fireEvent.click(screen.getByRole("button", { name: "Answer agent question" }));
    expect(onOpenRequest).toHaveBeenCalledExactlyOnceWith(menu);
    const panel = screen.getByRole("dialog");
    rerender(<TerminalModal {...props} session={menu} requestOpen />);
    expect(panel).toHaveAttribute("inert");
    expect(panel).toHaveAttribute("aria-hidden", "true");
    rerender(<TerminalModal {...props} session={menu} tmuxSessionOverride="sidecar" />);
    expect(screen.queryByRole("button", { name: /Answer/ })).toBeNull();
    rerender(
      <TerminalModal
        {...props}
        session={{
          ...session,
          request: {
            kind: "consent",
            id: "approval",
            askedAt: "",
            summary: "Review",
            surfaces: [],
            manifestArtifact: "",
            images: [],
            imageBytes: [],
          },
        }}
      />,
    );
    expect(screen.queryByRole("button", { name: /Answer|consent/ })).toBeNull();
  });

  it("uses the phone Back bar and restores the dashboard trigger", () => {
    matchPhone();
    const onClose = vi.fn();
    const trigger = document.createElement("button");
    document.body.append(trigger);
    trigger.focus();
    const { unmount } = render(<TerminalModal session={makeSession()} onClose={onClose} />);
    expect(screen.getByTestId("direct-terminal")).toHaveAttribute("data-session", "tmux-1");
    expect(screen.getByTestId("direct-terminal")).toHaveAttribute("data-title", "My session");
    expect(screen.getByText("Connection status")).toBeVisible();
    expect(screen.queryByRole("button", { name: "close" })).toBeNull();
    expect(screen.getByRole("dialog")).toHaveClass(
      "pt-[var(--safe-top)]",
      "pr-[var(--safe-right)]",
      "pl-[var(--safe-left)]",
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
