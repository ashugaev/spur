import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { PromptDetails, SessionTask } from "@/components/SessionTask";
import { toDashboardSession, type SpurSessionView } from "@/lib/types";

const timestamp = "2026-12-01T17:05:00.000Z";
const raw =
  "Task handoff from session prior-a1 (codex).\n\nAdditional handoff notes:\nVerify mobile.\n";
const todo = { projection: null, error: null, resolved: 0 };

function session(overrides: Partial<SpurSessionView> = {}) {
  return toDashboardSession({
    id: "demo-a1",
    project: "demo",
    agent: "claude",
    branch: "main",
    prompt: raw,
    originalTaskPrompt: "Update mobile",
    selfDestruct: { enabled: true, conditions: "review passes" },
    queuedMessages: {
      messages: ["Other"],
      awaitingPrompt: false,
      pipelineMessages: ["Review", "Publish"],
    },
    slots: { links: [{ label: "tracker", url: "https://example.org/browse/APP-123" }] },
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

describe("SessionTask", () => {
  it("opens from progress, prompt and available metadata using the shared ToDo projection", () => {
    const open = vi.fn();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    render(
      <SessionTask
        session={session()}
        onCopy={vi.fn()}
        onOpen={open}
        todo={{
          error: null,
          resolved: 1,
          projection: {
            revision: "event-2",
            status: "held",
            counts: { total: 2, open: 0, held: 1, completed: 1, cancelled: 0 },
            finishOverrides: [],
            items: [
              {
                id: "one",
                text: "Need approval",
                status: "held",
                history: [],
                added: {
                  actor: { kind: "system", source: "spawn" },
                  at: timestamp,
                  reason: "Review",
                },
              },
            ],
          },
        }}
      />,
    );
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.getByRole("heading", { name: "Task" }).parentElement).toHaveTextContent(/^Task$/);
    expect(screen.getByText("1/2")).toBeVisible();
    expect(screen.getByText("Update mobile")).toHaveClass(
      "whitespace-pre-wrap",
      "[overflow-wrap:anywhere]",
    );
    expect(screen.getByText("2 queued after this turn")).toBeVisible();
    for (const label of ["Need approval", "Update mobile", "Handoff", "Auto-close", "Steps"]) {
      const trigger = screen.getByText(label).closest("button");
      expect(trigger).toHaveClass("min-h-11");
      fireEvent.click(screen.getByText(label));
      expect(open).toHaveBeenLastCalledWith(trigger);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("omits an empty phone task while preserving standalone errors and attachments", () => {
    const empty = session({
      prompt: "",
      originalTaskPrompt: "",
      queuedMessages: { messages: [], awaitingPrompt: false, pipelineMessages: [" ", ""] },
      selfDestruct: undefined,
      slots: undefined,
    });
    const { container, rerender } = render(
      <SessionTask
        session={empty}
        onCopy={vi.fn()}
        onOpen={vi.fn()}
        todo={{
          ...todo,
          projection: {
            revision: "empty",
            status: "resolved",
            counts: { total: 0, open: 0, held: 0, completed: 0, cancelled: 0 },
            items: [],
            finishOverrides: [],
          },
        }}
      />,
    );
    expect(container).toBeEmptyDOMElement();
    const open = vi.fn();
    rerender(
      <SessionTask
        session={empty}
        onCopy={vi.fn()}
        onOpen={open}
        todo={{ ...todo, error: "Offline" }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /ToDo unavailable/ }));
    expect(screen.queryByRole("heading")).toBeNull();
    expect(open).toHaveBeenCalledOnce();
    const attachment = {
      id: "file",
      name: "task.md",
      size: 1,
      mimeType: "text/plain",
      kind: "text",
      origin: "intentional",
      createdAt: timestamp,
      updatedAt: timestamp,
    } as const;
    rerender(
      <SessionTask
        session={{ ...empty, artifacts: [attachment], startupAttachmentIds: ["file"] }}
        onCopy={vi.fn()}
        onOpen={open}
        todo={todo}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Attachments 1/ }));
    expect(open).toHaveBeenCalledTimes(2);
  });

  it("copies original sections and reveals raw text only when requested", () => {
    const onCopy = vi.fn();
    const file = {
      id: "in/a b.md",
      name: "a b.md",
      size: 1,
      mimeType: "text/plain",
      kind: "text",
      origin: "intentional",
      createdAt: timestamp,
      updatedAt: timestamp,
    } as const;
    render(
      <SessionTask
        session={session({
          startupAttachmentIds: [file.id, "missing"],
          artifacts: [file, { ...file, id: "other", name: "other.md" }],
        })}
        todo={todo}
        onCopy={onCopy}
      />,
    );
    const tracker = screen.getByRole("link", { name: "Tracker APP-123" });
    expect(tracker).toHaveAttribute("href", "https://example.org/browse/APP-123");
    expect(tracker).toHaveClass("min-h-11");
    expect(screen.getByRole("link", { name: "a b.md" })).toHaveAttribute(
      "href",
      "/api/sessions/demo-a1/artifacts/in/a%20b.md",
    );
    expect(screen.queryByText("other.md")).toBeNull();
    expect(screen.queryByText("Other")).toBeNull();
    expect(screen.queryByText(/Task handoff from/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Raw prompt" }));
    expect(screen.getByText(/Task handoff from/)).toBeVisible();
    for (const label of ["task", "handoff", "auto-close conditions", "steps", "raw prompt"]) {
      fireEvent.click(screen.getByRole("button", { name: `Copy ${label}` }));
    }
    expect(onCopy.mock.calls).toEqual([
      ["Task", "Update mobile"],
      ["Handoff", "From codex · prior-a1\n\nVerify mobile."],
      ["Auto-close conditions", "Close this session when review passes."],
      ["Steps", "Review\nPublish"],
      ["Raw prompt", raw],
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Raw prompt" }));
    expect(screen.queryByText(/Task handoff from/)).toBeNull();
  });

  it("omits unavailable sections, wraps long tasks and keeps ToDo errors readable", () => {
    const longTask = "x".repeat(1500);
    const partial = session({
      prompt: "",
      originalTaskPrompt: longTask,
      selfDestruct: undefined,
      slots: { links: [{ label: "other", url: "https://example.org/APP-123" }] },
      queuedMessages: undefined,
      createdAt: "",
    });
    render(
      <SessionTask
        session={partial}
        todo={{ ...todo, error: "Network failure" }}
        onCopy={vi.fn()}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("Network failure");
    expect(screen.getByText(longTask)).toHaveClass("[overflow-wrap:anywhere]");
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.queryByText(/Handoff|Steps|Auto-close|Raw prompt|Invalid Date/)).toBeNull();
  });

  it("keeps desktop details collapsed with the parsed task only and hides empty details", () => {
    const onCopy = vi.fn();
    const { rerender } = render(<PromptDetails session={session()} onCopy={onCopy} />);
    fireEvent.click(screen.getByText("Task & Handoff"));
    fireEvent.click(screen.getByTitle("Copy handoff"));
    expect(onCopy).toHaveBeenCalledWith("Handoff", "From codex · prior-a1\n\nVerify mobile.");
    expect(screen.queryByText(/Steps|Raw prompt/)).toBeNull();
    rerender(
      <PromptDetails
        session={session({ prompt: "", originalTaskPrompt: "", selfDestruct: undefined })}
        onCopy={onCopy}
      />,
    );
    expect(screen.queryByText("Task & Handoff")).toBeNull();
  });
});
