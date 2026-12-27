import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ConversationView } from "@/components/ConversationView";
import type { TranscriptEntry } from "@/lib/types";

describe("ConversationView", () => {
  it("groups consecutive phone tool calls, retaining their contents and message authors", () => {
    render(
      <ConversationView
        phone
        fillAvailableHeight
        entries={[
          { kind: "tool", name: "Read", inputSummary: "first", timestampMs: 0 },
          { kind: "tool", name: "Read", inputSummary: "second", timestampMs: 420_000 },
          { kind: "message", role: "user", text: "Next" },
          { kind: "message", role: "assistant", text: "Done" },
          { kind: "tool", name: "Search" },
        ]}
        messages={[]}
        durationMs={0}
        isWorking={false}
        agent="claude"
        onAnswer={vi.fn()}
      />,
    );
    expect(screen.getByText("first")).not.toBeVisible();
    expect(screen.getByText("7m")).toBeVisible();
    fireEvent.click(screen.getByText("2 tool calls"));
    expect(screen.getByText("second")).toBeVisible();
    expect(screen.getByText("You")).toBeVisible();
    expect(screen.getByText("claude")).toBeVisible();
    expect(screen.getByText("Search")).toBeVisible();
  });

  it("omits out-of-range phone timestamps without losing messages or valid times", () => {
    render(
      <ConversationView
        phone
        entries={[
          { kind: "tool", name: "Read", timestampMs: 0 },
          { kind: "tool", name: "Write", timestampMs: Number.MAX_VALUE },
          { kind: "message", role: "user", text: "Next", timestampMs: Number.MAX_VALUE },
          {
            kind: "message",
            role: "assistant",
            text: "Done",
            timestampMs: new Date(2026, 0, 1, 9, 15).getTime(),
          },
        ]}
        messages={[]}
        durationMs={0}
        isWorking={false}
        agent="claude"
        onAnswer={vi.fn()}
      />,
    );
    expect(screen.getByText("You")).toHaveTextContent(/^You$/);
    expect(screen.getByText("2 tool calls")).toHaveTextContent(/^2 tool calls$/);
    expect(screen.getByText("Next")).toBeVisible();
    expect(screen.getByText("Done")).toBeVisible();
    expect(screen.getByText("09:15")).toBeVisible();
  });

  it("renders nothing when there are no entries or messages", () => {
    const { container } = render(
      <ConversationView
        entries={[]}
        messages={[]}
        durationMs={0}
        isWorking={false}
        agent="claude"
        onAnswer={vi.fn()}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("renders a message entry as a chat bubble", () => {
    const entries: TranscriptEntry[] = [
      { kind: "message", role: "user", text: "Fix the auth bug", timestampMs: 1 },
      { kind: "message", role: "assistant", text: "On it.", timestampMs: 2 },
    ];
    render(
      <ConversationView
        entries={entries}
        messages={[]}
        durationMs={60_000}
        isWorking={false}
        agent="claude"
        onAnswer={vi.fn()}
      />,
    );

    expect(screen.getByRole("heading", { name: /dialog/i })).toBeInTheDocument();
    expect(screen.getByText("Fix the auth bug")).toBeInTheDocument();
    expect(screen.getByText("On it.")).toBeInTheDocument();
  });

  it("renders a tool entry as a compact secondary row", () => {
    const entries: TranscriptEntry[] = [
      {
        kind: "tool",
        name: "Bash",
        callId: "call-1",
        inputSummary: "git status",
        output: "nothing to commit",
        timestampMs: 1,
      },
    ];
    render(
      <ConversationView
        entries={entries}
        messages={[]}
        durationMs={0}
        isWorking={false}
        agent="claude"
        onAnswer={vi.fn()}
      />,
    );

    expect(screen.getByText("Bash")).toBeInTheDocument();
    expect(screen.getByText("git status")).toBeInTheDocument();
    expect(screen.getByText("nothing to commit")).toBeInTheDocument();
  });

  it("labels tool input and output with in:/out: prefixes", () => {
    const entries: TranscriptEntry[] = [
      {
        kind: "tool",
        name: "Bash",
        callId: "call-1",
        inputSummary: "git status",
        output: "nothing to commit",
        timestampMs: 1,
      },
    ];
    render(
      <ConversationView
        entries={entries}
        messages={[]}
        durationMs={0}
        isWorking={false}
        agent="claude"
        onAnswer={vi.fn()}
      />,
    );

    expect(screen.getByText("in:")).toBeInTheDocument();
    expect(screen.getByText("out:")).toBeInTheDocument();
  });

  it("renders a reasoning entry as a muted row", () => {
    const entries: TranscriptEntry[] = [
      { kind: "reasoning", text: "Considering the best approach", timestampMs: 1 },
    ];
    render(
      <ConversationView
        entries={entries}
        messages={[]}
        durationMs={0}
        isWorking={false}
        agent="claude"
        onAnswer={vi.fn()}
      />,
    );

    expect(screen.getByText("Considering the best approach")).toBeInTheDocument();
  });

  it("renders a claude single-select question as a numbered list when read only (non-claude agent)", () => {
    const entries: TranscriptEntry[] = [
      {
        kind: "question",
        header: "Confirm action",
        prompt: "Delete the branch?",
        options: [
          { label: "Yes", index: 1 },
          { label: "No", index: 2 },
        ],
        timestampMs: 1,
      },
    ];
    render(
      <ConversationView
        entries={entries}
        messages={[]}
        durationMs={0}
        isWorking={false}
        agent="codex"
        onAnswer={vi.fn()}
      />,
    );

    expect(screen.getByText("Confirm action")).toBeInTheDocument();
    expect(screen.getByText("Delete the branch?")).toBeInTheDocument();
    expect(screen.getByText("Yes")).toBeInTheDocument();
    expect(screen.getByText("No")).toBeInTheDocument();
    expect(screen.getByText(/reply from the message box/i)).toBeInTheDocument();
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.getByLabelText("Answer options")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /yes/i })).not.toBeInTheDocument();
  });

  it("renders a question entry without options as header/prompt only", () => {
    const entries: TranscriptEntry[] = [
      {
        kind: "question",
        header: "Approve?",
        prompt: "Type y or n in the terminal",
        timestampMs: 1,
      },
    ];
    render(
      <ConversationView
        entries={entries}
        messages={[]}
        durationMs={0}
        isWorking={false}
        agent="claude"
        onAnswer={vi.fn()}
      />,
    );

    expect(screen.getByText("Approve?")).toBeInTheDocument();
    expect(screen.getByText("Type y or n in the terminal")).toBeInTheDocument();
    expect(screen.queryByRole("list")).not.toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("renders claude single-select options as clickable buttons and submits the chosen index", () => {
    const onAnswer = vi.fn(() => new Promise<void>(() => {}));
    const entries: TranscriptEntry[] = [
      {
        kind: "question",
        header: "Confirm action",
        prompt: "Delete the branch?",
        options: [
          { label: "Yes", index: 1 },
          { label: "No", index: 2 },
        ],
        timestampMs: 1,
      },
    ];
    render(
      <ConversationView
        entries={entries}
        messages={[]}
        durationMs={0}
        isWorking={false}
        agent="claude"
        onAnswer={onAnswer}
      />,
    );

    const yesButton = screen.getByRole("button", { name: /yes/i });
    const noButton = screen.getByRole("button", { name: /no/i });
    fireEvent.click(yesButton);

    expect(onAnswer).toHaveBeenCalledWith(1);
    expect(yesButton).toBeDisabled();
    expect(noButton).toBeDisabled();
    expect(screen.getByRole("status", { name: "Sending answer" })).toBeInTheDocument();
  });

  it("moves a question from pending to answered when onAnswer resolves, keeping buttons disabled", async () => {
    let resolveAnswer: (() => void) | undefined;
    const onAnswer = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveAnswer = resolve;
        }),
    );
    const entries: TranscriptEntry[] = [
      {
        kind: "question",
        header: "Confirm action",
        prompt: "Delete the branch?",
        options: [
          { label: "Yes", index: 1 },
          { label: "No", index: 2 },
        ],
        timestampMs: 1,
      },
    ];
    render(
      <ConversationView
        entries={entries}
        messages={[]}
        durationMs={0}
        isWorking={false}
        agent="claude"
        onAnswer={onAnswer}
      />,
    );

    const yesButton = screen.getByRole("button", { name: /yes/i });
    fireEvent.click(yesButton);
    expect(screen.getByRole("status", { name: "Sending answer" })).toBeInTheDocument();

    resolveAnswer?.();
    await screen.findByText("Answered: Yes");

    expect(screen.getByRole("button", { name: /yes/i })).toBeDisabled();
    expect(screen.getByRole("button", { name: /no/i })).toBeDisabled();
  });

  it("moves a question from pending to error when onAnswer rejects, re-enabling buttons for retry", async () => {
    const onAnswer = vi.fn().mockRejectedValue(new Error("network error"));
    const entries: TranscriptEntry[] = [
      {
        kind: "question",
        header: "Confirm action",
        prompt: "Delete the branch?",
        options: [
          { label: "Yes", index: 1 },
          { label: "No", index: 2 },
        ],
        timestampMs: 1,
      },
    ];
    render(
      <ConversationView
        entries={entries}
        messages={[]}
        durationMs={0}
        isWorking={false}
        agent="claude"
        onAnswer={onAnswer}
      />,
    );

    const yesButton = screen.getByRole("button", { name: /yes/i });
    fireEvent.click(yesButton);
    expect(screen.getByRole("status", { name: "Sending answer" })).toBeInTheDocument();

    await screen.findByText(/couldn't send/i);

    expect(screen.getByRole("button", { name: /yes/i })).not.toBeDisabled();
    expect(screen.getByRole("button", { name: /no/i })).not.toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: /yes/i }));
    expect(onAnswer).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("status", { name: "Sending answer" })).toBeInTheDocument();

    await screen.findByText(/couldn't send/i);
  });

  it("gives answer option buttons a focus-visible affordance and disabled opacity convention", () => {
    const entries: TranscriptEntry[] = [
      {
        kind: "question",
        header: "Confirm action",
        prompt: "Delete the branch?",
        options: [{ label: "Yes", index: 1 }],
        timestampMs: 1,
      },
    ];
    render(
      <ConversationView
        entries={entries}
        messages={[]}
        durationMs={0}
        isWorking={false}
        agent="claude"
        onAnswer={vi.fn()}
      />,
    );

    const yesButton = screen.getByRole("button", { name: /yes/i });
    expect(yesButton.className).toContain("focus-visible:border-[var(--color-accent)]");
    expect(yesButton.className).toContain("focus-visible:text-[var(--color-text-primary)]");
    expect(yesButton.className).toContain("disabled:opacity-50");
  });

  it("keeps the static list for a claude multi-select question", () => {
    const onAnswer = vi.fn();
    const entries: TranscriptEntry[] = [
      {
        kind: "question",
        header: "Pick reviewers",
        prompt: "Select all that apply",
        options: [
          { label: "Alice", index: 1 },
          { label: "Bob", index: 2 },
        ],
        multiSelect: true,
        timestampMs: 1,
      },
    ];
    render(
      <ConversationView
        entries={entries}
        messages={[]}
        durationMs={0}
        isWorking={false}
        agent="claude"
        onAnswer={onAnswer}
      />,
    );

    expect(screen.queryByRole("button", { name: /alice/i })).not.toBeInTheDocument();
    expect(screen.getByText("Alice")).toBeInTheDocument();
    expect(screen.getByText(/reply from the message box/i)).toBeInTheDocument();
  });

  it("falls back to rendering messages as bubbles when entries is empty", () => {
    render(
      <ConversationView
        entries={[]}
        messages={[
          { role: "user", text: "Original prompt", timestampMs: 1 },
          { role: "assistant", text: "First reply", timestampMs: 2 },
        ]}
        durationMs={0}
        isWorking={false}
        agent="claude"
        onAnswer={vi.fn()}
      />,
    );

    expect(screen.getByText("Original prompt")).toBeInTheDocument();
    expect(screen.getByText("First reply")).toBeInTheDocument();
  });

  it("shows the pending assistant indicator when isWorking is true", () => {
    render(
      <ConversationView
        entries={[{ kind: "message", role: "user", text: "Go", timestampMs: 1 }]}
        messages={[]}
        durationMs={0}
        isWorking
        agent="claude"
        onAnswer={vi.fn()}
      />,
    );

    expect(screen.getByLabelText("Assistant is responding")).toHaveTextContent("...");
  });

  it("does not show the pending indicator when isWorking is false", () => {
    render(
      <ConversationView
        entries={[{ kind: "message", role: "user", text: "Go", timestampMs: 1 }]}
        messages={[]}
        durationMs={0}
        isWorking={false}
        agent="claude"
        onAnswer={vi.fn()}
      />,
    );

    expect(screen.queryByLabelText("Assistant is responding")).not.toBeInTheDocument();
  });

  it("still renders the pending row when isWorking is true and there are no entries", () => {
    render(
      <ConversationView
        entries={[]}
        messages={[]}
        durationMs={0}
        isWorking
        agent="claude"
        onAnswer={vi.fn()}
      />,
    );

    expect(screen.getByLabelText("Assistant is responding")).toBeInTheDocument();
  });

  it("renders a message entry without truncating long text", () => {
    const longText = "a".repeat(600);
    const entries: TranscriptEntry[] = [
      { kind: "message", role: "assistant", text: longText, timestampMs: 1 },
    ];
    render(
      <ConversationView
        entries={entries}
        messages={[]}
        durationMs={0}
        isWorking={false}
        agent="claude"
        onAnswer={vi.fn()}
      />,
    );

    expect(screen.getByText(longText)).toBeInTheDocument();
  });

  it("never renders a 'showing last' count hint", () => {
    const entries: TranscriptEntry[] = [
      { kind: "message", role: "user", text: "hi", timestampMs: 1 },
    ];
    render(
      <ConversationView
        entries={entries}
        messages={[]}
        durationMs={0}
        startIndex={200}
        hasMore
        isWorking={false}
        agent="claude"
        onAnswer={vi.fn()}
      />,
    );

    expect(screen.queryByText(/showing last/i)).not.toBeInTheDocument();
  });

  function stubScrollMetrics(
    el: HTMLElement,
    metrics: { scrollTop: number; scrollHeight: number; clientHeight: number },
  ) {
    Object.defineProperty(el, "scrollTop", {
      configurable: true,
      writable: true,
      value: metrics.scrollTop,
    });
    Object.defineProperty(el, "scrollHeight", { configurable: true, value: metrics.scrollHeight });
    Object.defineProperty(el, "clientHeight", { configurable: true, value: metrics.clientHeight });
  }

  it("calls onLoadOlder on scroll-to-top when hasMore is true", () => {
    const onLoadOlder = vi.fn();
    const entries: TranscriptEntry[] = [
      { kind: "message", role: "user", text: "hi", timestampMs: 1 },
    ];
    render(
      <ConversationView
        entries={entries}
        messages={[]}
        durationMs={0}
        startIndex={100}
        hasMore
        isLoadingOlder={false}
        onLoadOlder={onLoadOlder}
        isWorking={false}
        agent="claude"
        onAnswer={vi.fn()}
      />,
    );

    const scrollEl = screen.getByTestId("conversation-scroll");
    stubScrollMetrics(scrollEl, { scrollTop: 0, scrollHeight: 1000, clientHeight: 300 });
    fireEvent.scroll(scrollEl);

    expect(onLoadOlder).toHaveBeenCalledTimes(1);
  });

  it("does not call onLoadOlder on scroll-to-top when hasMore is false", () => {
    const onLoadOlder = vi.fn();
    const entries: TranscriptEntry[] = [
      { kind: "message", role: "user", text: "hi", timestampMs: 1 },
    ];
    render(
      <ConversationView
        entries={entries}
        messages={[]}
        durationMs={0}
        startIndex={0}
        hasMore={false}
        onLoadOlder={onLoadOlder}
        isWorking={false}
        agent="claude"
        onAnswer={vi.fn()}
      />,
    );

    const scrollEl = screen.getByTestId("conversation-scroll");
    stubScrollMetrics(scrollEl, { scrollTop: 0, scrollHeight: 1000, clientHeight: 300 });
    fireEvent.scroll(scrollEl);

    expect(onLoadOlder).not.toHaveBeenCalled();
  });

  it("does not call onLoadOlder on scroll-to-top when isLoadingOlder is already true", () => {
    const onLoadOlder = vi.fn();
    const entries: TranscriptEntry[] = [
      { kind: "message", role: "user", text: "hi", timestampMs: 1 },
    ];
    render(
      <ConversationView
        entries={entries}
        messages={[]}
        durationMs={0}
        startIndex={100}
        hasMore
        isLoadingOlder
        onLoadOlder={onLoadOlder}
        isWorking={false}
        agent="claude"
        onAnswer={vi.fn()}
      />,
    );

    const scrollEl = screen.getByTestId("conversation-scroll");
    stubScrollMetrics(scrollEl, { scrollTop: 0, scrollHeight: 1000, clientHeight: 300 });
    fireEvent.scroll(scrollEl);

    expect(onLoadOlder).not.toHaveBeenCalled();
  });

  it("calls onResumeTail on scroll-to-bottom when hasOlderLoaded is true", () => {
    const onResumeTail = vi.fn();
    const entries: TranscriptEntry[] = [
      { kind: "message", role: "user", text: "hi", timestampMs: 1 },
    ];
    render(
      <ConversationView
        entries={entries}
        messages={[]}
        durationMs={0}
        startIndex={100}
        hasOlderLoaded
        onResumeTail={onResumeTail}
        isWorking={false}
        agent="claude"
        onAnswer={vi.fn()}
      />,
    );

    const scrollEl = screen.getByTestId("conversation-scroll");
    stubScrollMetrics(scrollEl, { scrollTop: 990, scrollHeight: 1000, clientHeight: 300 });
    fireEvent.scroll(scrollEl);

    expect(onResumeTail).toHaveBeenCalledTimes(1);
  });

  it("renders a loading row at the top while isLoadingOlder is true", () => {
    const entries: TranscriptEntry[] = [
      { kind: "message", role: "user", text: "hi", timestampMs: 1 },
    ];
    render(
      <ConversationView
        entries={entries}
        messages={[]}
        durationMs={0}
        isLoadingOlder
        isWorking={false}
        agent="claude"
        onAnswer={vi.fn()}
      />,
    );

    expect(screen.getByLabelText("Loading older messages")).toBeInTheDocument();
  });

  it("keeps a shared entry's row identity stable when an older page is prepended (startIndex 100 -> 0)", () => {
    // Before a load-older: the retained tail alone, absolute index starts at 100.
    const tailOnly: TranscriptEntry[] = [
      { kind: "message", role: "user", text: "shared-entry", timestampMs: 1 },
      { kind: "message", role: "assistant", text: "second-entry", timestampMs: 2 },
    ];
    const { rerender } = render(
      <ConversationView
        entries={tailOnly}
        messages={[]}
        durationMs={0}
        startIndex={100}
        isWorking={false}
        agent="claude"
        onAnswer={vi.fn()}
      />,
    );
    // The stable row wrapper (MessageEntryRow's bubble div), not the inner
    // markdown-rendered <p> — react-markdown recreates its own DOM subtree on
    // every render regardless of key stability, so only the row wrapper's
    // identity is a meaningful signal here.
    const rowBefore = screen.getByText("shared-entry").closest("div.min-w-0");

    // After a load-older: an older page is prepended, absolute index starts at 0.
    // "shared-entry" is now at local index 100, but its absolute key
    // (startIndex + index) is unchanged, so the node must not remount.
    const withOlderPage: TranscriptEntry[] = [
      ...Array.from(
        { length: 100 },
        (_, i): TranscriptEntry => ({
          kind: "message",
          role: "assistant",
          text: `older-${i}`,
          timestampMs: 0,
        }),
      ),
      ...tailOnly,
    ];
    rerender(
      <ConversationView
        entries={withOlderPage}
        messages={[]}
        durationMs={0}
        startIndex={0}
        isWorking={false}
        agent="claude"
        onAnswer={vi.fn()}
      />,
    );
    const rowAfter = screen.getByText("shared-entry").closest("div.min-w-0");

    expect(rowAfter).not.toBeNull();
    expect(rowAfter).toBe(rowBefore);
  });
});

describe("ConversationView visibility", () => {
  const tail: TranscriptEntry[] = [
    { kind: "message", role: "assistant", text: "tail", timestampMs: 1 },
  ];

  it("defers a pending prepend anchor until nonzero revealed layout", () => {
    const onLoadOlder = vi.fn();
    const props = {
      entries: tail,
      messages: [],
      durationMs: 0,
      startIndex: 100,
      hasMore: true,
      hasOlderLoaded: true,
      isWorking: false,
      agent: "claude",
      onAnswer: vi.fn(),
      onLoadOlder,
    };
    const view = render(<ConversationView {...props} />);
    const scroll = screen.getByTestId("conversation-scroll");
    let height = 1000;
    Object.defineProperty(scroll, "scrollHeight", { configurable: true, get: () => height });
    scroll.scrollTop = 20;
    fireEvent.scroll(scroll);
    expect(onLoadOlder).toHaveBeenCalledOnce();
    height = 0;
    const entries: TranscriptEntry[] = [
      { kind: "message", role: "user", text: "older", timestampMs: 0 },
      ...tail,
    ];
    view.rerender(
      <ConversationView {...props} entries={entries} startIndex={99} visible={false} />,
    );
    expect(scroll.scrollTop).toBe(20);
    height = 1800;
    view.rerender(<ConversationView {...props} entries={entries} startIndex={99} visible />);
    expect(scroll.scrollTop).toBe(820);
    expect(onLoadOlder).toHaveBeenCalledOnce();
  });

  it("does not consume a hidden live-tail update before reveal", () => {
    const props = {
      entries: tail,
      messages: [],
      durationMs: 0,
      isWorking: true,
      agent: "claude",
      onAnswer: vi.fn(),
    };
    const view = render(<ConversationView {...props} visible={false} />);
    const scroll = screen.getByTestId("conversation-scroll");
    const scrollTo = vi.fn();
    scroll.scrollTo = scrollTo;
    Object.defineProperty(scroll, "scrollHeight", { value: 800 });
    const entries: TranscriptEntry[] = [
      ...tail,
      { kind: "message", role: "assistant", text: "new tail", timestampMs: 2 },
    ];
    view.rerender(<ConversationView {...props} entries={entries} visible={false} />);
    expect(scrollTo).not.toHaveBeenCalled();
    view.rerender(<ConversationView {...props} entries={entries} visible />);
    expect(scrollTo).toHaveBeenCalledExactlyOnceWith({ top: 800, behavior: "smooth" });
  });
});

describe("ConversationView spur-action summary", () => {
  // Pinned to the daemon-built envelope fixture (v2/src/store-actions.ts).
  const prompt = readFileSync(
    resolve(__dirname, "../../../../v2/test/fixtures/spur-action-envelope.txt"),
    "utf8",
  ).trimEnd();

  function renderMessages(entries: TranscriptEntry[]) {
    return render(
      <ConversationView
        entries={entries}
        messages={[]}
        durationMs={0}
        isWorking={false}
        agent="claude"
        onAnswer={vi.fn()}
      />,
    );
  }

  it("renders a user action envelope as a one-line summary with a closed raw prompt", () => {
    renderMessages([{ kind: "message", role: "user", text: prompt, timestampMs: 1 }]);
    const summary = document.querySelector("[data-spur-action-summary]") as HTMLElement;
    expect(summary.textContent).toBe("Page action Pick film · films");
    const details = document.querySelector("details") as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(screen.getByText("Raw prompt")).toBeInTheDocument();
    expect(details.querySelector("pre")?.textContent).toBe(prompt);
    // Labels sit on the user bubble: the tertiary token fails contrast there in dark mode.
    const labels = [summary, details.querySelector("summary") as HTMLElement];
    expect(labels.map((node) => node.outerHTML).join("")).not.toContain("--color-text-tertiary");
    expect(details.querySelector("summary")?.className).toContain("--color-text-secondary");
  });

  it("renders a malformed envelope as markdown, as before", () => {
    const broken = prompt.replace("[/spur-action]", "[/spur-action] ");
    renderMessages([{ kind: "message", role: "user", text: broken, timestampMs: 1 }]);
    expect(document.querySelector("[data-spur-action-summary]")).toBeNull();
    expect(document.querySelector("details")).toBeNull();
    expect(screen.getByText(/spur-action v1/)).toBeInTheDocument();
  });

  it("never summarizes an assistant message", () => {
    renderMessages([{ kind: "message", role: "assistant", text: prompt, timestampMs: 1 }]);
    expect(document.querySelector("[data-spur-action-summary]")).toBeNull();
  });
});
