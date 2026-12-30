import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isInlineQuestion,
  NeedsInputCard,
  NeedsInputDialog,
  needsInputLabel,
} from "@/components/NeedsInputDialog";
import { requestAnswers } from "@/lib/request-answers";
import type { DashboardSession, SessionRequest, SpurSessionArtifact } from "@/lib/types";

vi.mock("@/components/SessionDetail", () => ({
  ArtifactLightbox: ({
    artifact,
    position,
    sizeLabel,
    onNext,
    onClose,
  }: {
    artifact: SpurSessionArtifact;
    position: { index: number; total: number };
    sizeLabel?: string;
    onNext: () => void;
    onClose: () => void;
  }) => (
    <div aria-label={`Artifact preview ${artifact.name}`} role="dialog">
      {position.index} / {position.total} · {sizeLabel ?? `${artifact.size} B`}
      <button type="button" onClick={onNext}>
        Next artifact
      </button>
      <button type="button" onClick={onClose}>
        Close artifact preview
      </button>
    </div>
  ),
}));

const askedAt = new Date(Date.now() - 3 * 60_000).toISOString();

const request = {
  kind: "question" as const,
  id: "q-1",
  askedAt,
  questions: [
    { question: "Ship CLI and daemon in one PR?", options: [], images: [], imageBytes: [] },
    {
      question: "Which header layout should I build?",
      options: [
        { text: "Tabs in pane bar", value: "pane" },
        { text: "Tabs in header", value: "header", description: "Next to the title" },
        { text: "No tabs", value: "none" },
      ],
      images: [],
      imageBytes: [],
    },
    {
      question: "Which sections should the rail show?",
      options: [
        { text: "Task", value: "task" },
        { text: "Pull request", value: "pr" },
        { text: "Outputs", value: "outputs" },
      ],
      images: [],
      imageBytes: [],
      multiSelect: true as const,
    },
  ],
  answers: [{ kind: "text" as const, text: "One PR" }],
  current: 1,
} satisfies SessionRequest;

let generation = 0;
beforeEach(() => {
  generation += 1;
});

function makeSession(sessionRequest: SessionRequest | undefined): DashboardSession {
  return {
    lifecycle: { instanceId: `dialog-test-${generation}`, revision: 0, operation: null },
    id: "api-a1",
    projectId: "sp",
    projectName: "sp",
    agent: "claude",
    title: "Unify needs_input",
    prompt: "Unify needs_input",
    startupAttachmentIds: [],
    branch: "feature/needs-input-flow",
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

/** 409 with the daemon's request_superseded body: question reasons, or consent reject reasons. */
function superseded(reason: string) {
  return { status: 409, body: { code: "request_superseded", reason, error: "x" } };
}

/** The answered-elsewhere header: neutral, no attention tone, no counter. */
function expectElsewhereStrip(dialog: HTMLElement) {
  const strip = within(dialog).getByTestId("ask-strip");
  expect(strip).toHaveTextContent("Answered elsewhere");
  expect(strip).not.toHaveTextContent("Your turn");
  expect(strip).not.toHaveClass("bg-[var(--color-status-attention-bg)]");
  expect(within(dialog).getByTestId("ask-counter")).toBeEmptyDOMElement();
}

/** Answer route mock; each call waits for release() when gated. */
function mockAnswers(statuses: (number | { status: number; body: unknown })[], gated = false) {
  const bodies: unknown[] = [];
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.spyOn(global, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : (input as Request).url;
    if (url === "/api/sessions/api-a1/answer") {
      bodies.push(JSON.parse(String(init?.body)));
      if (gated) await gate;
      const entry = statuses[bodies.length - 1] ?? 200;
      const { status, body } =
        typeof entry === "number"
          ? { status: entry, body: entry === 200 ? { ok: true } : { error: "x" } }
          : entry;
      // 0: the web server itself is unreachable, fetch rejects.
      if (status === 0) throw new TypeError("Failed to fetch");
      return new Response(JSON.stringify(body), { status });
    }
    return new Response(JSON.stringify({ available: false }), { status: 200 });
  });
  return { bodies, release };
}

function renderDialog(sessionRequest: SessionRequest = request) {
  const onClose = vi.fn();
  const onAnswered = vi.fn();
  const onSent = vi.fn();
  const view = render(
    <NeedsInputDialog
      session={makeSession(sessionRequest)}
      onAnswered={onAnswered}
      onClose={onClose}
      onSent={onSent}
    />,
  );
  return { ...view, onClose, onAnswered, onSent, dialog: screen.getByRole("dialog") };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("needsInputLabel", () => {
  it("counts open questions", () => {
    expect(needsInputLabel(request)).toBe("Answer 2 agent questions");
    expect(needsInputLabel(undefined)).toBe("Needs input in terminal");
  });
});

describe("inline phone questions", () => {
  const single = { ...request, questions: [request.questions[1]], answers: [], current: 0 };

  it("exposes one focus target for simple questions and keeps complex flows in the dialog", () => {
    const inlineQuestionRef: { current: HTMLElement | null } = { current: null };
    const question = single.questions[0];
    expect(isInlineQuestion(single)).toBe(true);
    expect(isInlineQuestion(request)).toBe(false);
    expect(isInlineQuestion(undefined)).toBe(false);
    expect(isInlineQuestion({ ...single, questions: [{ ...question, multiSelect: true }] })).toBe(
      false,
    );
    expect(isInlineQuestion({ ...single, questions: [{ ...question, images: ["file"] }] })).toBe(
      false,
    );
    render(
      <NeedsInputCard
        inline
        inlineQuestionRef={inlineQuestionRef}
        session={makeSession(single)}
        onAnswered={vi.fn()}
      />,
    );
    inlineQuestionRef.current?.focus();
    expect(screen.getByRole("region", { name: "Agent questions" })).toHaveFocus();
  });

  it("keeps voice input but omits the desktop shortcut from the inline placeholder", async () => {
    vi.spyOn(global, "fetch").mockResolvedValueOnce(Response.json({ available: true }));
    render(<NeedsInputCard inline session={makeSession(single)} onAnswered={vi.fn()} />);
    expect(await screen.findByRole("button", { name: "Start voice recording" })).toBeEnabled();
    expect(screen.getByRole("textbox")).toHaveAttribute("placeholder", "Other answer");
  });

  it("leaves focus and global keys alone, submits one answer and fences stale polls", async () => {
    const { bodies, release } = mockAnswers([200], true);
    const onSent = vi.fn();
    const onAnswered = vi.fn();
    const session = makeSession(single);
    const { rerender } = render(
      <NeedsInputCard inline session={session} onAnswered={onAnswered} onSent={onSent} />,
    );
    const option = screen.getByRole("button", { name: /Tabs in header/ });
    expect(document.body).toHaveFocus();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    fireEvent.keyDown(window, { key: "2" });
    expect(bodies).toHaveLength(0);
    fireEvent.click(option);
    fireEvent.click(option);
    expect(option).toHaveAttribute("aria-busy", "true");
    expect(screen.getByRole("textbox")).toBeDisabled();
    expect(bodies).toEqual([{ requestId: single.id, questionIndex: 0, value: "header" }]);
    release();
    await waitFor(() => expect(onSent).toHaveBeenCalledWith(1));
    expect(onAnswered).toHaveBeenCalledOnce();
    rerender(<NeedsInputCard inline session={makeSession(single)} onAnswered={onAnswered} />);
    expect(screen.queryByRole("region")).not.toBeInTheDocument();
  });

  it("shows one footer spinner when returning to a pending answer without its local row state", async () => {
    const { release } = mockAnswers([200], true);
    const session = makeSession(single);
    const onSent = vi.fn();
    const card = <NeedsInputCard inline session={session} onAnswered={vi.fn()} onSent={onSent} />;
    const { unmount } = render(card);
    fireEvent.click(screen.getByRole("button", { name: /Tabs in header/ }));
    unmount();
    render(card);
    const status = screen.getByRole("status", { name: "Sending answer" });
    expect(status.querySelector(".voice-spinner")).toBeVisible();
    expect(screen.getByRole("region").querySelectorAll(".voice-spinner")).toHaveLength(1);
    release();
    await waitFor(() => expect(onSent).toHaveBeenCalledOnce());
  });

  it("keeps a pending answer visible when widening and narrowing until confirmation", async () => {
    const { bodies, release } = mockAnswers([200], true);
    const session = makeSession(single);
    const onSent = vi.fn();
    const onAnswered = vi.fn();
    const onRevealDelivery = vi.fn();
    const card = (inline: boolean) => (
      <NeedsInputCard
        inline={inline}
        onRevealDelivery={onRevealDelivery}
        session={requestAnswers.project(session)}
        onAnswered={onAnswered}
        onSent={onSent}
        onOpen={vi.fn()}
      />
    );
    const { rerender } = render(card(true));
    fireEvent.click(screen.getByRole("button", { name: /Tabs in header/ }));
    rerender(card(false));
    expect(screen.getByRole("status", { name: "Sending answer" })).toHaveTextContent(/^$/);
    const option = screen.getByRole("button", { name: /Tabs in header/ });
    expect(option.querySelector(".voice-spinner")).toBeVisible();
    expect(screen.getByRole("region").querySelectorAll(".voice-spinner")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Answer" })).toBeNull();
    expect(onSent).not.toHaveBeenCalled();
    rerender(card(true));
    expect(onRevealDelivery).toHaveBeenCalledTimes(2);
    rerender(card(true));
    expect(onRevealDelivery).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("status", { name: "Sending answer" })).toBeVisible();
    expect(screen.getByRole("button", { name: /Tabs in header/ })).toBeDisabled();
    release();
    await waitFor(() => expect(onSent).toHaveBeenCalledWith(1));
    expect(onAnswered).toHaveBeenCalledOnce();
    expect(screen.queryByRole("status")).toBeNull();
    expect(bodies).toHaveLength(1);
  });

  it("keeps unknown delivery on widening, defers to the dialog and frees a replacement request", async () => {
    const { bodies } = mockAnswers([0]);
    const session = makeSession(single);
    const onAnswered = vi.fn();
    const onRevealDelivery = vi.fn();
    const card = (current: DashboardSession, inline: boolean, dialogOpen = false) => (
      <>
        <NeedsInputCard
          inline={inline}
          dialogOpen={dialogOpen}
          onRevealDelivery={onRevealDelivery}
          session={current}
          onAnswered={onAnswered}
          onOpen={vi.fn()}
        />
        {dialogOpen ? (
          <NeedsInputDialog session={current} onAnswered={onAnswered} onClose={vi.fn()} />
        ) : null}
      </>
    );
    const { rerender } = render(card(session, true));
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "keep this draft" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await screen.findByText(/Delivery unconfirmed/);
    const projected = requestAnswers.project(session);
    rerender(card(projected, false));
    expect(onRevealDelivery).toHaveBeenCalledOnce();
    expect(screen.getByRole("alert")).toHaveTextContent("Delivery unconfirmed");
    expect(screen.getByRole("textbox")).toHaveValue("keep this draft");
    expect(screen.getByRole("button", { name: "Retry" })).toBeDisabled();
    rerender(card(projected, false, true));
    expect(screen.getByRole("dialog")).toContainElement(screen.getByRole("alert"));
    rerender(card(projected, true));
    expect(screen.getByRole("textbox")).toHaveValue("keep this draft");
    expect(screen.getByRole("textbox")).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent("Delivery unconfirmed");
    const replacement = makeSession({ ...single, id: "replacement" });
    rerender(card(replacement, false));
    expect(onRevealDelivery).toHaveBeenCalledTimes(2);
    rerender(card(replacement, true));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("textbox")).toBeEnabled();
    expect(screen.getByRole("textbox")).toHaveValue("");
    expect(bodies).toHaveLength(1);
    expect(onAnswered).not.toHaveBeenCalled();
  });

  it("keeps a late refusal and draft on desktop until an explicit retry succeeds", async () => {
    const { bodies, release } = mockAnswers([400, 200], true);
    const session = makeSession(single);
    const onSent = vi.fn();
    const onRevealDelivery = vi.fn();
    const card = (inline: boolean) => (
      <NeedsInputCard
        inline={inline}
        onRevealDelivery={onRevealDelivery}
        session={requestAnswers.project(session)}
        onAnswered={vi.fn()}
        onSent={onSent}
        onOpen={vi.fn()}
      />
    );
    const { rerender } = render(card(true));
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "typed answer" } });
    fireEvent.keyDown(input, { key: "Enter" });
    rerender(card(false));
    expect(screen.getByRole("button", { name: "Send answer" })).toHaveAttribute(
      "aria-busy",
      "true",
    );
    expect(screen.getByRole("status", { name: "Sending answer" })).toHaveClass("sr-only");
    const send = screen.getByRole("button", { name: "Send answer" });
    expect(send.querySelector(".voice-spinner")).toBeVisible();
    expect(screen.getByRole("region").querySelectorAll(".voice-spinner")).toHaveLength(1);
    release();
    expect(await screen.findByRole("alert")).toHaveTextContent("Not sent");
    rerender(card(true));
    expect(onRevealDelivery).toHaveBeenCalledTimes(2);
    rerender(card(false));
    expect(onRevealDelivery).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("textbox")).toBe(input);
    expect(input).toHaveValue("typed answer");
    expect(bodies).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(onSent).toHaveBeenCalledWith(1));
    expect(bodies).toHaveLength(2);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("retains rejected text for retry and keeps unknown delivery locked across a remount", async () => {
    const { bodies } = mockAnswers([400, 0]);
    const session = makeSession(single);
    const onAnswered = vi.fn();
    const { unmount } = render(<NeedsInputCard inline session={session} onAnswered={onAnswered} />);
    const input = screen.getByRole("textbox", { name: "Other answer" });
    fireEvent.change(input, { target: { value: "Custom answer" } });
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
    expect(input).toHaveValue("Custom answer");
    await screen.findByText(/Delivery unconfirmed/);
    expect(screen.getByRole("button", { name: "Retry" })).toBeDisabled();
    unmount();
    render(
      <NeedsInputCard inline session={requestAnswers.project(session)} onAnswered={onAnswered} />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("Delivery unconfirmed");
    expect(screen.getByRole("textbox")).toBeDisabled();
    expect(bodies).toHaveLength(2);
    expect(onAnswered).not.toHaveBeenCalled();
  });

  it("resets the draft on a new request or session generation", () => {
    mockAnswers([]);
    const card = (session: DashboardSession) => (
      <NeedsInputCard inline session={session} onAnswered={vi.fn()} />
    );
    const { rerender } = render(card(makeSession(single)));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "unsent" } });
    const next = { ...single, id: "q-2" };
    rerender(card(makeSession(next)));
    expect(screen.getByRole("textbox")).toHaveValue("");
    expect(screen.getByTestId("unsent-draft")).toHaveTextContent("unsent");
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "another draft" } });
    const restarted = makeSession(next);
    restarted.lifecycle = { instanceId: "restarted", operation: null, revision: 0 };
    rerender(card(restarted));
    expect(screen.getByRole("textbox")).toHaveValue("");
    expect(screen.queryByTestId("unsent-draft")).not.toBeInTheDocument();
  });

  it("keeps a 409 draft readable across refresh without restoring the consumed controls", async () => {
    const { bodies } = mockAnswers([superseded("retired")]);
    const onAnswered = vi.fn();
    const card = (session: DashboardSession) => (
      <NeedsInputCard inline session={session} onAnswered={onAnswered} />
    );
    const { rerender } = render(card(makeSession(single)));
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "my answer" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(onAnswered).toHaveBeenCalledOnce());
    expect(screen.getByTestId("unsent-draft")).toHaveTextContent("my answer");
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    rerender(card({ ...makeSession(undefined), state: "working" }));
    expect(screen.getByTestId("unsent-draft")).toHaveTextContent("my answer");
    rerender(card(makeSession(single)));
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss draft" }));
    expect(screen.queryByTestId("unsent-draft")).not.toBeInTheDocument();
    expect(bodies).toHaveLength(1);
  });

  it("restores the same phone draft after resize and keeps it readable on external retirement", () => {
    const { bodies } = mockAnswers([]);
    const card = (session: DashboardSession, inline = true) => (
      <NeedsInputCard inline={inline} session={session} onAnswered={vi.fn()} onOpen={vi.fn()} />
    );
    const { rerender } = render(card(makeSession(single)));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "my draft" } });
    rerender(card(makeSession(single), false));
    expect(screen.getByTestId("unsent-draft")).toHaveTextContent("my draft");
    rerender(card(makeSession(single)));
    expect(screen.getByRole("textbox")).toHaveValue("my draft");
    expect(screen.queryByTestId("unsent-draft")).not.toBeInTheDocument();
    rerender(card({ ...makeSession(undefined), state: "working" }));
    expect(screen.getByTestId("unsent-draft")).toHaveTextContent("my draft");
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(bodies).toHaveLength(0);
  });

  it("keeps multiple questions, multiple selections and images in the dialog", () => {
    const onOpen = vi.fn();
    for (const entry of [
      request,
      { ...single, questions: [request.questions[2]] },
      { ...single, questions: [{ ...single.questions[0], images: ["first.png"] }] },
    ]) {
      const { unmount } = render(
        <NeedsInputCard inline session={makeSession(entry)} onAnswered={vi.fn()} onOpen={onOpen} />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Answer" }));
      expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
      unmount();
    }
    expect(onOpen).toHaveBeenCalledTimes(3);
  });
});

describe("NeedsInputDialog questions", () => {
  it("opens modal on the first unanswered question with waiting time, counter and focus on option 1", () => {
    const { dialog } = renderDialog();
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog).toHaveAccessibleName("Questions from claude");
    expect(within(dialog).getByText("Your turn")).toBeInTheDocument();
    expect(within(dialog).getByText("waiting 3m")).toBeInTheDocument();
    expect(within(dialog).getByText("2 of 3")).toHaveAttribute("aria-live", "polite");
    expect(within(dialog).getByText("Which header layout should I build?")).toBeInTheDocument();
    expect(within(dialog).getByText("Next to the title")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: /Tabs in pane bar/ })).toHaveFocus();
  });

  it("number key picks, posts the question index, shows the spinner row and advances", async () => {
    const { bodies, release } = mockAnswers([200], true);
    const { dialog, onAnswered, onClose } = renderDialog();

    fireEvent.keyDown(window, { key: "2" });
    const picked = within(dialog).getByRole("button", { name: /Tabs in header/ });
    await waitFor(() => expect(picked).toHaveAttribute("aria-busy", "true"));
    expect(within(dialog).getByRole("button", { name: /No tabs/ })).toBeDisabled();
    expect(bodies).toEqual([{ requestId: "q-1", questionIndex: 1, value: "header" }]);

    release();
    expect(await within(dialog).findByText("3 of 3")).toBeInTheDocument();
    expect(onAnswered).toHaveBeenCalledOnce();
    expect(onClose).not.toHaveBeenCalled();
    // findBy resolves on the commit; the focus effect can run after it.
    await waitFor(() =>
      expect(within(dialog).getByRole("checkbox", { name: /Task/ })).toHaveFocus(),
    );
  });

  it("409-index waits for the authoritative answer instead of displaying the rejected choice", async () => {
    mockAnswers([superseded("index")]);
    const opened = { ...request, id: "q-index-canonical-answer" };
    const { dialog, rerender, onClose, onAnswered } = renderDialog(opened);
    fireEvent.click(within(dialog).getByRole("button", { name: /Tabs in header/ }));
    await waitFor(() => expect(onAnswered).toHaveBeenCalledOnce());
    expect(within(dialog).getByText("2 of 3")).toBeInTheDocument();
    expect(
      within(dialog).queryByText("Which sections should the rail show?"),
    ).not.toBeInTheDocument();
    rerender(
      <NeedsInputDialog
        session={makeSession({
          ...opened,
          answers: [...opened.answers, { kind: "option", value: "none" }],
          current: 2,
        })}
        onClose={onClose}
        onAnswered={onAnswered}
      />,
    );
    expect(await within(dialog).findByText("3 of 3")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Back" }));
    expect(within(dialog).getByText("No tabs", { exact: true })).toBeInTheDocument();
    expect(within(dialog).queryByText("Tabs in header", { exact: true })).not.toBeInTheDocument();
  });

  it("failed send keeps the choice and Retry resends without a toast", async () => {
    const { bodies } = mockAnswers([400, 200]);
    const { dialog } = renderDialog();

    fireEvent.click(within(dialog).getByRole("button", { name: /No tabs/ }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Not sent. The agent did not accept the answer.",
    );
    expect(within(dialog).getByText("2 of 3")).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole("button", { name: "Retry" }));
    expect(await within(dialog).findByText("3 of 3")).toBeInTheDocument();
    expect(bodies).toEqual([
      { requestId: "q-1", questionIndex: 1, value: "none" },
      { requestId: "q-1", questionIndex: 1, value: "none" },
    ]);
  });

  it.each([
    [500, "Delivery unconfirmed."],
    [400, "Not sent. The agent did not accept the answer."],
    [502, "Delivery unconfirmed."],
    [0, "Delivery unconfirmed."],
  ])("failed send with status %i says %s on a row of its own on a phone", async (status, text) => {
    mockAnswers([status]);
    const { dialog } = renderDialog();

    fireEvent.click(within(dialog).getByRole("button", { name: /No tabs/ }));
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent(text);
    expect(alert).toHaveClass("max-sm:order-first", "max-sm:basis-full");
    expect(within(dialog).getByRole("button", { name: "Back" })).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Retry" })).toBeInTheDocument();
    if (status === 400) expect(within(dialog).getByRole("button", { name: "Retry" })).toBeEnabled();
    else {
      expect(within(dialog).getByRole("button", { name: "Retry" })).toBeDisabled();
      expect(within(dialog).getByRole("textbox", { name: "Other answer" })).toBeDisabled();
    }
  });

  it("Other answer posts the text shape for the current question", async () => {
    const { bodies } = mockAnswers([200]);
    const { dialog } = renderDialog();

    const other = within(dialog).getByRole("textbox", { name: "Other answer" });
    fireEvent.change(other, { target: { value: "Tabs in the rail" } });
    fireEvent.keyDown(other, { key: "Enter" });

    await waitFor(() =>
      expect(bodies).toEqual([{ requestId: "q-1", questionIndex: 1, text: "Tabs in the rail" }]),
    );
  });

  it("multi-select sends values on explicit confirm and closes after the last answer", async () => {
    const { bodies } = mockAnswers([]);
    const { dialog, onSent, onClose } = renderDialog({
      ...request,
      answers: [...request.answers, { kind: "option", value: "pane" }],
      current: 2,
    });

    const send = within(dialog).getByRole("button", { name: /Send \(0\)/ });
    expect(send).toBeDisabled();
    fireEvent.keyDown(window, { key: "3" });
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /Task/ }));
    expect(within(dialog).getByRole("checkbox", { name: /Outputs/ })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(bodies).toEqual([]);

    fireEvent.click(within(dialog).getByRole("button", { name: /Send \(2\)/ }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(bodies).toEqual([{ requestId: "q-1", questionIndex: 2, values: ["task", "outputs"] }]);
    expect(onSent).toHaveBeenCalledWith(3);
    expect(within(dialog).queryByRole("list", { name: "Answers" })).not.toBeInTheDocument();
  });

  it("does not close again when the last answer succeeds after Escape", async () => {
    const { release } = mockAnswers([200], true);
    const view = renderDialog({ ...request, questions: request.questions.slice(0, 2) });
    fireEvent.click(within(view.dialog).getByRole("button", { name: /No tabs/ }));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(view.onClose).toHaveBeenCalledOnce();
    view.unmount();
    renderDialog({ ...request, id: "next-request" });

    release();
    await waitFor(() => expect(view.onSent).toHaveBeenCalledWith(2));
    expect(view.onClose).toHaveBeenCalledOnce();
  });

  it("binds a draft to its question: a 409 text stays unsent when another source answers", async () => {
    const { bodies } = mockAnswers([superseded("index")]);
    const view = renderDialog();
    const other = within(view.dialog).getByRole("textbox", { name: "Other answer" });
    fireEvent.change(other, { target: { value: "Tabs in the rail" } });
    fireEvent.keyDown(other, { key: "Enter" });
    // A moved question is no failure: refresh, no stale Retry.
    await waitFor(() => expect(view.onAnswered).toHaveBeenCalledOnce());
    expect(within(view.dialog).queryByRole("alert")).not.toBeInTheDocument();
    expect(within(view.dialog).queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();

    view.rerender(
      <NeedsInputDialog
        session={makeSession({
          ...request,
          answers: [...request.answers, { kind: "option", value: "pane" }],
          current: 2,
        })}
        onAnswered={view.onAnswered}
        onClose={view.onClose}
        onSent={view.onSent}
      />,
    );

    expect(await within(view.dialog).findByText("3 of 3")).toBeInTheDocument();
    expect(within(view.dialog).getByRole("status")).toHaveTextContent(
      "Question 2 was answered elsewhere",
    );
    expect(within(view.dialog).getByTestId("unsent-draft")).toHaveTextContent(
      "Your unsent text: Tabs in the rail",
    );
    const next = within(view.dialog).getByRole("textbox", { name: "Other answer" });
    expect(next).toHaveValue("");
    fireEvent.keyDown(next, { key: "Enter" });
    expect(bodies).toEqual([{ requestId: "q-1", questionIndex: 1, text: "Tabs in the rail" }]);
  });

  it("clears only the submitted draft when Retry succeeds after Back", async () => {
    const { bodies } = mockAnswers([400, 200]);
    const view = renderDialog({ ...request, answers: [], current: 0 });
    const dialog = within(view.dialog);
    const refresh = (live: SessionRequest | undefined) =>
      view.rerender(
        <NeedsInputDialog
          session={makeSession(live)}
          onAnswered={view.onAnswered}
          onClose={view.onClose}
          onSent={view.onSent}
        />,
      );
    fireEvent.change(dialog.getByRole("textbox"), { target: { value: "Separate PRs" } });
    refresh(request);
    expect(dialog.getByTestId("unsent-draft")).toHaveTextContent("Separate PRs");
    fireEvent.change(dialog.getByRole("textbox"), { target: { value: "Tabs in the rail" } });
    fireEvent.click(dialog.getByRole("button", { name: "Send answer" }));
    await dialog.findByRole("alert");
    fireEvent.click(dialog.getByRole("button", { name: "Back" }));
    fireEvent.click(dialog.getByRole("button", { name: "Retry" }));
    expect(await dialog.findByText("3 of 3")).toBeInTheDocument();
    const answer = { requestId: request.id, questionIndex: 1, text: "Tabs in the rail" };
    expect(bodies).toEqual([answer, answer]);
    refresh(undefined);
    expect(await dialog.findByTestId("unsent-draft")).toHaveTextContent("Separate PRs");
  });

  it.each([
    [
      "shared",
      [
        { text: "EU", value: "eu" },
        { text: "US", value: "us" },
      ],
    ],
    [
      "disjoint",
      [
        { text: "APAC", value: "apac" },
        { text: "LATAM", value: "latam" },
      ],
    ],
  ])(
    "binds multi-select picks to their question: another source's answer never carries them (%s values)",
    async (_label, nextOptions) => {
      const { bodies } = mockAnswers([]);
      const regions = {
        kind: "question" as const,
        id: "q-2",
        askedAt,
        questions: [
          {
            question: "Which regions go first?",
            options: [
              { text: "EU", value: "eu" },
              { text: "US", value: "us" },
            ],
            images: [],
            imageBytes: [],
            multiSelect: true as const,
          },
          {
            question: "Which regions go next?",
            options: nextOptions,
            images: [],
            imageBytes: [],
            multiSelect: true as const,
          },
        ],
        answers: [],
        current: 0,
      } satisfies SessionRequest;
      const view = renderDialog(regions);
      fireEvent.click(within(view.dialog).getByRole("checkbox", { name: /EU/ }));
      expect(within(view.dialog).getByRole("button", { name: /Next \(1\)/ })).toBeEnabled();

      view.rerender(
        <NeedsInputDialog
          session={makeSession({
            ...regions,
            answers: [{ kind: "options", values: ["us"] }],
            current: 1,
          })}
          onAnswered={view.onAnswered}
          onClose={view.onClose}
          onSent={view.onSent}
        />,
      );

      expect(await within(view.dialog).findByText("Which regions go next?")).toBeInTheDocument();
      for (const box of within(view.dialog).getAllByRole("checkbox")) {
        expect(box).toHaveAttribute("aria-checked", "false");
      }
      expect(within(view.dialog).getByRole("button", { name: /Send \(0\)/ })).toBeDisabled();
      expect(bodies).toEqual([]);
    },
  );

  it("a request answered elsewhere turns a click's 409 into Answered elsewhere with Close", async () => {
    const { bodies } = mockAnswers([superseded("request")]);
    const { dialog, onAnswered, onClose } = renderDialog();

    fireEvent.click(within(dialog).getByRole("button", { name: /No tabs/ }));

    expect(await within(dialog).findByRole("status")).toHaveTextContent(
      "Answered elsewhere. Nothing was sent from here.",
    );
    expectElsewhereStrip(dialog);
    expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    expect(
      within(dialog).queryByRole("button", { name: /Tabs in header/ }),
    ).not.toBeInTheDocument();
    expect(onAnswered).toHaveBeenCalledOnce();
    const close = within(dialog).getByRole("button", { name: "Close" });
    await waitFor(() => expect(close).toHaveFocus());
    fireEvent.click(close);
    expect(onClose).toHaveBeenCalledOnce();
    expect(bodies).toHaveLength(1);
  });

  it("own last answer in flight is not read as answered elsewhere when the live request goes", async () => {
    const { release } = mockAnswers([200], true);
    const view = renderDialog({
      ...request,
      answers: [...request.answers, { kind: "option", value: "pane" }],
      current: 2,
    });
    fireEvent.click(within(view.dialog).getByRole("checkbox", { name: /Task/ }));
    fireEvent.click(within(view.dialog).getByRole("button", { name: /Send \(1\)/ }));

    view.rerender(
      <NeedsInputDialog
        session={makeSession(undefined)}
        onAnswered={view.onAnswered}
        onClose={view.onClose}
        onSent={view.onSent}
      />,
    );
    expect(within(view.dialog).queryByText(/Answered elsewhere/)).not.toBeInTheDocument();
    expect(view.onClose).not.toHaveBeenCalled();

    release();
    await waitFor(() => expect(view.onClose).toHaveBeenCalledOnce());
  });

  it("notices the request retired in the live session without a click and keeps the draft unsent", async () => {
    const { bodies } = mockAnswers([]);
    const view = renderDialog();
    const other = within(view.dialog).getByRole("textbox", { name: "Other answer" });
    fireEvent.change(other, { target: { value: "Tabs in the rail" } });

    view.rerender(
      <NeedsInputDialog
        session={makeSession(undefined)}
        onAnswered={view.onAnswered}
        onClose={view.onClose}
        onSent={view.onSent}
      />,
    );

    expect(await within(view.dialog).findByRole("status")).toHaveTextContent(
      "Answered elsewhere. Nothing was sent from here.",
    );
    expectElsewhereStrip(view.dialog);
    expect(within(view.dialog).getByTestId("unsent-draft")).toHaveTextContent(
      "Your unsent text: Tabs in the rail",
    );
    expect(
      within(view.dialog).queryByRole("textbox", { name: "Other answer" }),
    ).not.toBeInTheDocument();
    expect(within(view.dialog).getByRole("button", { name: "Close" })).toBeInTheDocument();
    expect(bodies).toEqual([]);
  });

  it("failed multi-select send marks every checked row and keeps them checked", async () => {
    mockAnswers([400]);
    const { dialog } = renderDialog({
      ...request,
      answers: [...request.answers, { kind: "option", value: "pane" }],
      current: 2,
    });

    fireEvent.click(within(dialog).getByRole("checkbox", { name: /Task/ }));
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /Outputs/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: /Send \(2\)/ }));

    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Not sent.");
    for (const name of [/Task/, /Outputs/]) {
      const row = within(dialog).getByRole("checkbox", { name });
      expect(row).toHaveAttribute("aria-checked", "true");
      expect(row).toHaveClass("text-[var(--color-status-error)]");
    }
    expect(within(dialog).getByRole("checkbox", { name: /Pull request/ })).not.toHaveClass(
      "text-[var(--color-status-error)]",
    );
    expect(within(dialog).getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  it("multi-select refusal retains original Retry and explicitly sends the corrected selection", async () => {
    const { bodies } = mockAnswers([400, 400, 200]);
    const { dialog, onClose } = renderDialog({
      ...request,
      id: "q-corrected-multi-selection",
      answers: [...request.answers, { kind: "option", value: "pane" }],
      current: 2,
    });
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /Task/ }));
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /Outputs/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: /Send \(2\)/ }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Not sent.");
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /Outputs/ }));
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /Pull request/ }));
    expect(within(dialog).getByRole("button", { name: /Send \(2\)/ })).toBeEnabled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(bodies).toHaveLength(2));
    await waitFor(() =>
      expect(within(dialog).getByRole("button", { name: /Send \(2\)/ })).toBeEnabled(),
    );
    expect(within(dialog).getByRole("checkbox", { name: /Outputs/ })).toHaveAttribute(
      "aria-checked",
      "false",
    );
    expect(within(dialog).getByRole("checkbox", { name: /Pull request/ })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: /Send \(2\)/ }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(bodies).toEqual([
      { requestId: "q-corrected-multi-selection", questionIndex: 2, values: ["task", "outputs"] },
      { requestId: "q-corrected-multi-selection", questionIndex: 2, values: ["task", "outputs"] },
      { requestId: "q-corrected-multi-selection", questionIndex: 2, values: ["task", "pr"] },
    ]);
  });

  it("unknown multi-select delivery exposes no corrected-selection resend", async () => {
    const { bodies } = mockAnswers([502]);
    const { dialog } = renderDialog({
      ...request,
      id: "q-unknown-multi-selection",
      answers: [...request.answers, { kind: "option", value: "pane" }],
      current: 2,
    });
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /Task/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: /Send \(1\)/ }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Delivery unconfirmed.");
    expect(within(dialog).getByRole("checkbox", { name: /Pull request/ })).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: "Retry" })).toBeDisabled();
    expect(within(dialog).queryByRole("button", { name: /Send \(/ })).not.toBeInTheDocument();
    expect(bodies).toHaveLength(1);
  });

  it("definite refusal preserves the editable draft and sends corrected text", async () => {
    const { bodies } = mockAnswers([400, 200]);
    const { dialog } = renderDialog({ ...request, id: "q-definite-refusal-edit" });
    const other = within(dialog).getByRole("textbox", { name: "Other answer" });
    fireEvent.change(other, { target: { value: "Original draft" } });
    fireEvent.keyDown(other, { key: "Enter" });

    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Not sent.");
    const restored = within(dialog).getByRole("textbox", { name: "Other answer" });
    expect(restored).toBe(other);
    expect(restored).toHaveValue("Original draft");
    expect(restored).toBeEnabled();
    expect(within(dialog).getByRole("button", { name: /No tabs/ })).toBeEnabled();
    fireEvent.change(restored, { target: { value: "Corrected draft" } });
    fireEvent.keyDown(restored, { key: "Enter" });
    expect(await within(dialog).findByText("3 of 3")).toBeInTheDocument();
    expect(bodies).toEqual([
      { requestId: "q-definite-refusal-edit", questionIndex: 1, text: "Original draft" },
      { requestId: "q-definite-refusal-edit", questionIndex: 1, text: "Corrected draft" },
    ]);
  });

  it("failed text send marks the text row and keeps the text", async () => {
    mockAnswers([400]);
    const { dialog } = renderDialog();

    const other = within(dialog).getByRole("textbox", { name: "Other answer" });
    fireEvent.change(other, { target: { value: "Tabs in the rail" } });
    fireEvent.keyDown(other, { key: "Enter" });

    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Not sent.");
    expect(other).toHaveValue("Tabs in the rail");
    expect(other).toHaveAttribute("aria-invalid", "true");
    expect(within(dialog).getByTestId("text-answer-error")).toBeInTheDocument();
  });

  it("Back shows an answered question read-only", () => {
    const { dialog } = renderDialog();
    fireEvent.click(within(dialog).getByRole("button", { name: "Back" }));

    expect(within(dialog).getByText("1 of 3")).toBeInTheDocument();
    expect(within(dialog).getByText("One PR")).toBeInTheDocument();
    expect(within(dialog).getByText("Answered earlier")).toBeInTheDocument();
    expect(within(dialog).queryByRole("textbox")).not.toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Next" }));
    expect(within(dialog).getByText("2 of 3")).toBeInTheDocument();
  });

  it("Escape closes; Tab stays inside the modal", () => {
    const { dialog, onClose } = renderDialog();
    const buttons = within(dialog).getAllByRole("button");
    buttons[buttons.length - 1]!.focus();
    fireEvent.keyDown(window, { key: "Tab" });
    expect(dialog.contains(document.activeElement)).toBe(true);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it.each([
    [2345, "2345 B"],
    [null, "missing"],
  ])(
    "request image lightbox sits above the modal, shows the daemon size %s and closes alone",
    async (bytes, label) => {
      const fetchSpy = vi
        .spyOn(global, "fetch")
        .mockResolvedValue(new Response(JSON.stringify({ available: false }), { status: 200 }));
      const { onClose } = renderDialog({
        ...request,
        questions: [
          { question: "Which one?", options: [], images: ["a.png"], imageBytes: [bytes] },
        ],
        answers: [],
        current: 0,
      });
      fireEvent.click(screen.getByRole("button", { name: "Open image 1 of 1" }));
      const preview = await screen.findByRole("dialog", { name: "Artifact preview a.png" });
      expect(preview.closest("[data-needs-input-lightbox]")).toHaveClass("relative", "z-[70]");
      expect(preview).toHaveTextContent(label);
      expect(fetchSpy).not.toHaveBeenCalledWith(
        "/api/sessions/api-a1/artifacts/a.png",
        expect.objectContaining({ method: "HEAD" }),
      );

      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.queryByRole("dialog", { name: "Artifact preview a.png" })).toBeNull();
      expect(onClose).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole("button", { name: "Open image 1 of 1" }));
      fireEvent.click(await screen.findByRole("button", { name: "Close artifact preview" }));
      expect(screen.queryByRole("dialog", { name: "Artifact preview a.png" })).toBeNull();
      expect(onClose).not.toHaveBeenCalled();
    },
  );

  it("request images open the lightbox across the question images", async () => {
    renderDialog({
      ...request,
      questions: [
        { question: "Which one?", options: [], images: ["a.png", "b.png"], imageBytes: [1, 2] },
      ],
      answers: [],
      current: 0,
    });
    const thumbs = screen.getAllByRole("button", { name: /^Open image/ });
    expect(thumbs[0]?.querySelector("img")).toHaveAttribute(
      "src",
      "/api/sessions/api-a1/artifacts/a.png",
    );
    fireEvent.click(thumbs[0]!);
    expect(await screen.findByRole("dialog", { name: "Artifact preview a.png" })).toHaveTextContent(
      "1 / 2",
    );
    fireEvent.click(screen.getByRole("button", { name: "Next artifact" }));
    expect(await screen.findByRole("dialog", { name: "Artifact preview b.png" })).toHaveTextContent(
      "2 / 2",
    );
  });

  it("one image per option renders image options", () => {
    renderDialog({
      ...request,
      questions: [
        {
          question: "Which layout?",
          options: [
            { text: "Pane", value: "pane" },
            { text: "Header", value: "header" },
          ],
          images: ["pane.png", "header.png"],
          imageBytes: [1, 2],
        },
      ],
      answers: [],
      current: 0,
    });
    expect(screen.getByRole("button", { name: "Open image: Header" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Open image 1/ })).not.toBeInTheDocument();
  });

  it("Claude menu posts menuId and optionIndex", async () => {
    const { bodies } = mockAnswers([]);
    const { dialog } = renderDialog({
      kind: "menu",
      id: "toolu_1",
      question: "Which timezone?",
      options: [
        { text: "UTC", index: 0 },
        { text: "Account", index: 1 },
      ],
    });
    expect(within(dialog).queryByRole("textbox")).not.toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: /Account/ }));
    await waitFor(() => expect(bodies).toEqual([{ menuId: "toolu_1", optionIndex: 1 }]));
  });
});

describe("NeedsInputDialog consent", () => {
  const consent = {
    kind: "consent" as const,
    id: "c-1",
    askedAt,
    summary: "Adds --project to spur spawn",
    surfaces: ["cli: spur spawn --project"],
    manifestArtifact: "interface-manifest.md",
    images: [],
    imageBytes: [],
  } satisfies SessionRequest;

  it.each([
    ["Approve", "approved"],
    ["Reject", "rejected"],
  ] as const)("%s posts the decision and closes", async (label, decision) => {
    const { bodies } = mockAnswers([]);
    const { dialog, onClose } = renderDialog(consent);

    expect(dialog).toHaveAccessibleName("Interface consent from claude");
    expect(within(dialog).getByText("Consent")).toBeInTheDocument();
    expect(within(dialog).getByText(consent.summary)).toBeInTheDocument();
    expect(within(dialog).getByRole("list", { name: "Surfaces" })).toHaveTextContent(
      "cli: spur spawn --project",
    );
    expect(within(dialog).getByRole("link", { name: "Open full manifest" })).toHaveAttribute(
      "href",
      "/api/sessions/api-a1/artifacts/interface-manifest.md",
    );
    fireEvent.click(within(dialog).getByRole("button", { name: label }));

    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(bodies).toEqual([{ challenge: "c-1", decision }]);
  });

  it.each([
    [400, "Not sent. The agent did not accept the answer."],
    [503, "Delivery unconfirmed."],
    [502, "Delivery unconfirmed."],
    [0, "Delivery unconfirmed."],
  ])("failed decision with status %i says %s and stays open", async (status, text) => {
    mockAnswers([status]);
    const { dialog, onClose } = renderDialog(consent);

    fireEvent.click(within(dialog).getByRole("button", { name: "Approve" }));
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent(text);
    expect(alert).toHaveClass("max-sm:order-first", "max-sm:basis-full");
    expect(onClose).not.toHaveBeenCalled();
    if (status !== 400) {
      expect(within(dialog).getByRole("button", { name: "Approve" })).toBeDisabled();
      expect(within(dialog).getByRole("button", { name: "Reject" })).toBeDisabled();
    }
  });

  it.each(["superseded", "decided", "retired"])(
    "a decision refused as %s shows Answered elsewhere with Close, no Approve",
    async (reason) => {
      mockAnswers([superseded(reason)]);
      const { dialog, onClose } = renderDialog(consent);

      fireEvent.click(within(dialog).getByRole("button", { name: "Approve" }));

      const status = await within(dialog).findByRole("status");
      expect(status).toHaveTextContent("Answered elsewhere. Nothing was sent from here.");
      // Phone: the text takes its own row, Close below it.
      expect(status).toHaveClass("max-sm:basis-full");
      expectElsewhereStrip(dialog);
      expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument();
      expect(within(dialog).queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
      fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
      expect(onClose).toHaveBeenCalledOnce();
    },
  );

  it.each(["policy-changed", "task-changed", "expired"])(
    "a decision refused as %s keeps the consent open with the refusal and refreshes it",
    async (reason) => {
      mockAnswers([superseded(reason)]);
      const { dialog, onAnswered, onClose } = renderDialog(consent);

      fireEvent.click(within(dialog).getByRole("button", { name: "Approve" }));

      expect(await within(dialog).findByRole("alert")).toHaveTextContent(
        "Not sent. The agent did not accept the answer.",
      );
      expect(within(dialog).queryByText(/Answered elsewhere/)).not.toBeInTheDocument();
      expect(within(dialog).getByRole("button", { name: "Approve" })).toBeEnabled();
      expect(onAnswered).toHaveBeenCalledOnce();
      expect(onClose).not.toHaveBeenCalled();
    },
  );

  it("closes a consent the live session no longer carries", async () => {
    mockAnswers([]);
    const view = renderDialog(consent);

    view.rerender(
      <NeedsInputDialog
        session={makeSession(undefined)}
        onAnswered={view.onAnswered}
        onClose={view.onClose}
        onSent={view.onSent}
      />,
    );

    expect(await within(view.dialog).findByRole("status")).toHaveTextContent(
      "Answered elsewhere. Nothing was sent from here.",
    );
    expectElsewhereStrip(view.dialog);
    expect(within(view.dialog).queryByRole("button", { name: "Reject" })).not.toBeInTheDocument();
  });
});
