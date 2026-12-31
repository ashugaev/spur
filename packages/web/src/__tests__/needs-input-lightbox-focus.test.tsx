import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NeedsInputDialog } from "@/components/NeedsInputDialog";
import type { DashboardSession, SessionRequest } from "@/lib/types";

// The real artifact lightbox, opened from the ask modal it sits on.

const askedAt = new Date(Date.now() - 60_000).toISOString();

const request = {
  kind: "question" as const,
  id: "q-1",
  askedAt,
  questions: [
    {
      question: "Which regions get the flag?",
      options: [
        { text: "EU", value: "eu" },
        { text: "US", value: "us" },
      ],
      images: ["a.png"],
      imageBytes: [458],
      multiSelect: true as const,
    },
  ],
  answers: [],
  current: 0,
} satisfies SessionRequest;

function makeSession(sessionRequest: SessionRequest): DashboardSession {
  return {
    id: "api-a1",
    projectId: "sp",
    projectName: "sp",
    agent: "claude",
    title: "Roll out the flag",
    prompt: "Roll out the flag",
    startupAttachmentIds: [],
    branch: "feature/flag",
    worktree: true,
    tmuxSession: "api-a1",
    status: "running",
    state: "needs_input",
    request: sessionRequest,
    createdAt: askedAt,
    updatedAt: askedAt,
    lastActivityAt: askedAt,
    runtimeAlive: true,
    workspaceExists: true,
    worktreePath: "/tmp/api-a1",
    services: [],
    artifacts: [],
    queuedMessages: { messages: [], awaitingPrompt: false },
    sidecars: [],
    runningSidecars: [],
    links: [],
    hasServiceIssues: false,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("request image lightbox focus", () => {
  it.each([false, true])(
    "keeps the viewer in its page overlay host with fullscreen=%s",
    async (fullscreen) => {
      vi.spyOn(global, "fetch").mockResolvedValue(
        new Response(JSON.stringify({ available: false }), { status: 200 }),
      );
      const host = document.createElement("div");
      host.style.position = "relative";
      host.style.zIndex = "100";
      document.body.appendChild(host);
      const background = document.createElement("div");
      background.style.position = "fixed";
      background.style.zIndex = fullscreen ? "90" : "0";
      document.body.appendChild(background);
      const view = render(
        <NeedsInputDialog
          session={makeSession(request)}
          overlayContainer={host}
          onAnswered={vi.fn()}
          onClose={vi.fn()}
        />,
        { container: host },
      );
      try {
        const thumb = screen.getByRole("button", { name: "Open image 1 of 1" });
        thumb.focus();
        fireEvent.click(thumb);
        const viewer = await screen.findByRole(
          "dialog",
          { name: "Artifact preview a.png" },
          { timeout: 15_000 },
        );
        await waitFor(() => expect(viewer).toHaveFocus());
        expect(viewer.closest("[data-needs-input-lightbox]")?.parentElement).toBe(host);
        expect(host).toContainElement(
          screen.getByRole("dialog", { name: "Questions from claude" }),
        );
        fireEvent.keyDown(viewer, { key: "Escape" });
        expect(
          screen.queryByRole("dialog", { name: "Artifact preview a.png" }),
        ).not.toBeInTheDocument();
        expect(thumb).toHaveFocus();
      } finally {
        view.unmount();
        host.remove();
        background.remove();
      }
    },
    20_000,
  );

  it("takes focus on open, keeps Tab inside, and returns focus to the thumbnail on close", async () => {
    vi.spyOn(global, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ available: false }), { status: 200 }),
    );
    const onClose = vi.fn();
    render(
      <NeedsInputDialog
        session={makeSession(request)}
        onAnswered={vi.fn()}
        onClose={onClose}
        onSent={vi.fn()}
      />,
    );
    const thumb = screen.getByRole("button", { name: "Open image 1 of 1" });
    thumb.focus();
    fireEvent.click(thumb);

    // The lightbox module loads lazily on first open.
    const viewer = await screen.findByRole(
      "dialog",
      { name: "Artifact preview a.png" },
      { timeout: 15_000 },
    );
    expect(viewer).toHaveAttribute("aria-modal", "true");
    // findBy resolves on the commit; the focus effect can run after it.
    await waitFor(() => expect(viewer).toHaveFocus());

    const inside = Array.from(
      viewer.querySelectorAll<HTMLElement>("button:not([disabled]), [href]"),
    );
    const first = inside[0];
    const last = inside.at(-1);
    if (!first || !last) throw new Error("viewer has no controls");

    fireEvent.keyDown(viewer, { key: "Tab", shiftKey: true });
    expect(last).toHaveFocus();
    fireEvent.keyDown(last, { key: "Tab" });
    expect(first).toHaveFocus();
    fireEvent.keyDown(first, { key: "Tab", shiftKey: true });
    expect(last).toHaveFocus();
    expect(screen.getByRole("checkbox", { name: /EU/ })).not.toHaveFocus();

    fireEvent.keyDown(last, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Artifact preview a.png" })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(thumb).toHaveFocus();

    fireEvent.click(thumb);
    fireEvent.click(await screen.findByRole("button", { name: "Close artifact preview" }));
    expect(screen.queryByRole("dialog", { name: "Artifact preview a.png" })).toBeNull();
    expect(thumb).toHaveFocus();
  });

  it("skips controls the phone layout hides: Tab wraps between the visible ends", async () => {
    vi.spyOn(global, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ available: false }), { status: 200 }),
    );
    render(
      <NeedsInputDialog
        session={makeSession(request)}
        onAnswered={vi.fn()}
        onClose={vi.fn()}
        onSent={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Open image 1 of 1" }));
    const viewer = await screen.findByRole(
      "dialog",
      { name: "Artifact preview a.png" },
      { timeout: 15_000 },
    );
    // Below sm the zoom controls are display: none (`hidden sm:flex`); jsdom applies no CSS.
    const zoom = within(viewer).getByRole("button", { name: "Zoom in" });
    const zoomBar = zoom.parentElement;
    if (!zoomBar) throw new Error("zoom controls have no container");
    zoomBar.style.display = "none";

    const visible = Array.from(
      viewer.querySelectorAll<HTMLElement>("button:not([disabled]), [href]"),
    ).filter((element) => !zoomBar.contains(element));
    const first = visible[0];
    const last = visible.at(-1);
    if (!first || !last) throw new Error("viewer has no visible controls");
    expect(viewer.querySelectorAll("button:not([disabled]), [href]").length).toBeGreaterThan(
      visible.length,
    );

    last.focus();
    fireEvent.keyDown(last, { key: "Tab" });
    expect(first).toHaveFocus();
    fireEvent.keyDown(first, { key: "Tab", shiftKey: true });
    expect(last).toHaveFocus();
    expect(zoom).not.toHaveFocus();
  });
});
