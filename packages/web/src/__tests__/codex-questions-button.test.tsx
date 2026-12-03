import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CodexQuestionsButton } from "@/components/CodexQuestionsButton";
import type { CodexQuestionFrame } from "@/lib/codex-question-offer";

const frame: CodexQuestionFrame = {
  offer: { count: 1, key: "\x1b[1;2D", label: "shift+←" },
  expanded: false,
};
const state = {
  threadId: "root",
  turnId: "turn",
  questions: [{ itemId: "call", index: 0, prompt: "Color?", options: ["Blue", "Green"] }],
};
const sendKey = vi.fn(() => true);
const readFrame = vi.fn(() => frame);
const focusTerminal = vi.fn();
function button(connected = true, currentFrame = frame, sessionId = "bound/session") {
  return (
    <CodexQuestionsButton
      sessionId={sessionId}
      connected={connected}
      frame={currentFrame}
      readFrame={readFrame}
      sendKey={sendKey}
      focusTerminal={focusTerminal}
    />
  );
}
beforeEach(() => {
  sendKey.mockReset().mockReturnValue(true);
  readFrame.mockReset().mockReturnValue(frame);
  focusTerminal.mockReset();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({ codexQuestions: state }))),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("native Codex questions button", () => {
  it("queries only the bound session and sends one native opening key for a double click", async () => {
    render(button());
    const control = await screen.findByRole("button", { name: "Open 1 Codex question" });
    expect(fetch).toHaveBeenCalledWith(
      "/api/sessions/bound%2Fsession/conversation",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    fireEvent.click(control);
    fireEvent.click(control);
    expect(sendKey).toHaveBeenCalledExactlyOnceWith("\x1b[1;2D");
    expect(control).toBeDisabled();
    expect(focusTerminal).toHaveBeenCalledOnce();
    expect(screen.queryByText(/answered/i)).not.toBeInTheDocument();
  });
  it("requires both structured candidates and a live native offer", async () => {
    const view = render(button(false));
    expect(fetch).not.toHaveBeenCalled();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    view.rerender(button(true, { offer: null, expanded: false }));
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });
  it("hides when the backend lacks native state or the read fails", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response("{}"));
    render(button());
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });
  it("rechecks the rendered offer on click and sends nothing for a stale hint", async () => {
    render(button());
    const control = await screen.findByRole("button");
    readFrame.mockReturnValue({ offer: null, expanded: true });
    fireEvent.click(control);
    expect(sendKey).not.toHaveBeenCalled();
  });
  it("exposes transport failure without claiming acceptance", async () => {
    sendKey.mockReturnValue(false);
    render(button());
    fireEvent.click(await screen.findByRole("button"));
    expect(screen.getByRole("alert")).toHaveTextContent("Terminal disconnected");
    expect(screen.getByRole("button")).toBeEnabled();
  });
  it("never retries a write; a missing native transition reports failure", async () => {
    render(button());
    const control = await screen.findByRole("button");
    vi.useFakeTimers();
    fireEvent.click(control);
    await act(async () => {
      vi.advanceTimersByTime(2100);
    });
    expect(sendKey).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("alert")).toHaveTextContent("Question editor did not open");
  });
  it("hides on the observed native editor transition without claiming an answer", async () => {
    const view = render(button());
    fireEvent.click(await screen.findByRole("button"));
    view.rerender(button(true, { offer: null, expanded: true }));
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
  it("reports a disconnect during opening and never replays the key on reconnect", async () => {
    const view = render(button());
    fireEvent.click(await screen.findByRole("button"));
    view.rerender(button(false));
    expect(screen.getByRole("alert")).toHaveTextContent("Terminal disconnected");
    view.rerender(button(true));
    await screen.findByRole("button");
    expect(sendKey).toHaveBeenCalledTimes(1);
  });
});
