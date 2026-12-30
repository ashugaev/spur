import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useRef, useState, type ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SpawnComposer, type SpawnComposerPanel } from "@/components/SpawnComposer";
import { PHONE_QUERY } from "@/hooks/useMediaQuery";
import type { UseVoiceInput } from "@/hooks/useVoiceInput";
import type { AgentSuggestionsResponse } from "@/lib/types";

const slashCommands: AgentSuggestionsResponse = {
  agent: "claude",
  commands: [
    {
      id: "resume",
      label: "/resume",
      insertText: "/resume",
      detail: "Resume a conversation",
      kind: "command",
      source: "built-in",
    },
    {
      id: "release",
      label: "/release",
      insertText: "/release",
      detail: "Show release notes",
      kind: "command",
      source: "project",
    },
  ],
  skills: [
    {
      id: "test",
      label: "Testing",
      insertText: "/test",
      detail: "Run tests",
      kind: "skill",
      source: "user",
    },
  ],
  agents: [],
};

const voice: UseVoiceInput = {
  canUseVoice: false,
  recording: false,
  voiceBusy: null,
  voiceError: null,
  voiceModalOpen: false,
  voiceDraft: "",
  hasRetainedTake: false,
  retainedTakePlaying: false,
  setVoiceDraft: vi.fn(),
  openDraft: vi.fn(),
  toggleRecording: vi.fn(),
  playRetainedTake: vi.fn(),
  discardRetainedTake: vi.fn(),
  retryRetainedTake: vi.fn(),
  stopAndSend: vi.fn(),
  cancelRecording: vi.fn(),
  confirmDraft: vi.fn(),
  dismissModal: vi.fn(),
  clearVoiceError: vi.fn(),
};

function Harness({
  initial = "",
  ...overrides
}: Partial<ComponentProps<typeof SpawnComposer>> & { initial?: string }) {
  const [prompt, setPrompt] = useState(initial);
  const [panel, setPanel] = useState<SpawnComposerPanel>(null);
  const promptRef = useRef<HTMLTextAreaElement>(null);
  return (
    <SpawnComposer
      attachments={[]}
      clearLabel="Clear task"
      disabled={false}
      history={{
        entries: [{ value: "Previous prompt", savedAt: "2026-12-29T12:00:00Z" }],
        onSelect: setPrompt,
      }}
      modelMenu={<button>Model</button>}
      onAddFiles={vi.fn()}
      onPanelChange={setPanel}
      onPromptChange={setPrompt}
      onRemoveAttachment={vi.fn()}
      panel={panel}
      prompt={prompt}
      promptPlaceholder="Describe the task"
      promptRef={promptRef}
      slashEndpoint="/suggestions"
      submitButton={<button>Spawn</button>}
      voice={voice}
      {...overrides}
    />
  );
}

function task() {
  return screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Task" });
}

describe("SpawnComposer", () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: true, json: async () => slashCommands }),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("shows the clear action only when there is prompt text to clear", () => {
    const onPromptClear = vi.fn();
    render(<Harness onPromptClear={onPromptClear} />);
    expect(screen.queryByRole("button", { name: "Clear task" })).toBeNull();

    fireEvent.change(task(), { target: { value: "A task" } });
    fireEvent.click(screen.getByRole("button", { name: "Clear task" }));
    expect(onPromptClear).toHaveBeenCalledOnce();
  });

  it("filters typed slash commands, wraps keyboard selection, and replaces only the token", async () => {
    render(<Harness />);
    const textarea = task();
    textarea.focus();
    fireEvent.change(textarea, {
      target: { value: "Keep this\n/re details", selectionStart: 13, selectionEnd: 13 },
    });

    const loading = within(screen.getByRole("listbox")).getByRole("status", {
      name: "Loading suggestions",
    });
    expect(loading).toBeEmptyDOMElement();
    const resume = await screen.findByRole("option", { name: /\/resume/ });
    expect(loading).not.toBeInTheDocument();
    const release = screen.getByRole("option", { name: /\/release/ });
    expect(screen.getAllByRole("option")).toHaveLength(2);
    expect(textarea).toHaveAttribute("aria-activedescendant", resume.id);

    fireEvent.keyDown(textarea, { key: "ArrowUp" });
    expect(textarea).toHaveAttribute("aria-activedescendant", release.id);
    fireEvent.keyDown(textarea, { key: "ArrowDown" });
    expect(resume).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(textarea, { key: "End" });
    expect(release).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(textarea, { key: "Home" });
    expect(resume).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(textarea, { key: "Tab" });

    expect(textarea).toHaveValue("Keep this\n/resume details");
    expect(screen.queryByRole("listbox")).toBeNull();
    await waitFor(() => expect(textarea.selectionStart).toBe(17));
    expect(textarea).toHaveFocus();
  });

  it("reserves modified Enter for submit and consumes the first Escape", async () => {
    const onKeyDown = vi.fn();
    render(
      <div onKeyDown={onKeyDown}>
        <Harness />
      </div>,
    );
    const textarea = task();
    fireEvent.change(textarea, { target: { value: "/release" } });
    await screen.findByRole("option", { name: /\/release/ });

    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });
    expect(onKeyDown).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(onKeyDown).toHaveBeenCalledTimes(1);
    expect(textarea).toHaveValue("/release");
    expect(screen.queryByRole("listbox")).toBeNull();
    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(onKeyDown).toHaveBeenCalledTimes(2);
  });

  it("keeps the active command while favoriting and inserts when clicked", async () => {
    render(<Harness />);
    const textarea = task();
    fireEvent.change(textarea, { target: { value: "/" } });
    const release = await screen.findByRole("option", { name: /\/release/ });
    fireEvent.keyDown(textarea, { key: "ArrowDown" });
    fireEvent.keyDown(textarea, { key: "f", altKey: true });
    expect(window.localStorage.getItem("spur:slash-suggestion-favorites")).toBe(
      '["command:project:release"]',
    );
    expect(textarea).toHaveAttribute("aria-activedescendant", release.id);
    fireEvent.click(screen.getByRole("option", { name: /\/release/ }));
    expect(textarea).toHaveValue("/release ");
  });

  it("shows file chips without previews and sends pasted files through the attachment callback", () => {
    const file = new File(["1234"], "capture.png", { type: "image/png" });
    const onAddFiles = vi.fn();
    const onRemoveAttachment = vi.fn();
    render(
      <Harness
        attachments={[{ file, preview: "data:image/png;base64,MTIzNA==" }]}
        filesPending
        onAddFiles={onAddFiles}
        onRemoveAttachment={onRemoveAttachment}
      />,
    );
    expect(screen.getByText("capture.png")).toBeVisible();
    expect(screen.getByText("4 B")).toBeVisible();
    expect(screen.getByRole("status", { name: "Reading attachments" })).toBeVisible();
    expect(screen.queryByRole("img")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Remove capture.png" }));
    expect(onRemoveAttachment).toHaveBeenCalledWith(0);
    fireEvent.paste(task(), { clipboardData: { files: [file] } });
    expect(onAddFiles).toHaveBeenCalledWith([file]);
  });

  it("offers distinct native picker paths in the phone attachment sheet", () => {
    vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
      matches: query === PHONE_QUERY,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    const pickedInputs: HTMLInputElement[] = [];
    vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(function (
      this: HTMLInputElement,
    ) {
      pickedInputs.push(this);
    });
    const onAddFiles = vi.fn();
    render(<Harness onAddFiles={onAddFiles} />);
    fireEvent.click(screen.getByRole("button", { name: "Attach file" }));
    const sheet = within(screen.getByRole("dialog", { name: "Attach" }));
    fireEvent.click(sheet.getByRole("button", { name: "Photo library" }));
    fireEvent.click(sheet.getByRole("button", { name: "Take photo" }));
    fireEvent.click(sheet.getByRole("button", { name: "Files" }));
    expect(
      pickedInputs.map((input) => [input.accept, input.getAttribute("capture"), input.multiple]),
    ).toEqual([
      ["image/*", null, true],
      ["image/*", "environment", false],
      ["*/*", null, true],
    ]);
    const files = [new File(["notes"], "report.txt", { type: "text/plain" })];
    fireEvent.change(pickedInputs[2], { target: { files } });
    expect(onAddFiles).toHaveBeenCalledWith(files);
    expect(screen.queryByRole("dialog", { name: "Attach" })).toBeNull();
  });

  it("replaces the prompt with history and restores focus to the textarea", () => {
    render(<Harness initial="Unsent prompt" />);
    fireEvent.click(screen.getByRole("button", { name: "History" }));
    fireEvent.click(
      within(screen.getByRole("dialog", { name: "History" })).getByRole("button", {
        name: /Previous prompt/,
      }),
    );
    expect(task()).toHaveValue("Previous prompt");
    expect(task()).toHaveFocus();
    expect(screen.queryByRole("dialog", { name: "History" })).toBeNull();
  });

  it("keeps Tab and Shift+Tab inside the empty desktop History panel", () => {
    render(
      <>
        <button>Dashboard filter</button>
        <Harness history={{ entries: [], onSelect: vi.fn() }} />
      </>,
    );
    fireEvent.click(screen.getByRole("button", { name: "History" }));
    const historyPanel = screen.getByRole("dialog", { name: "History" });
    expect(within(historyPanel).getByText("No history.")).toBeVisible();
    expect(historyPanel).toHaveFocus();

    expect(fireEvent.keyDown(historyPanel, { key: "Tab" })).toBe(false);
    expect(fireEvent.keyDown(historyPanel, { key: "Tab", shiftKey: true })).toBe(false);
    expect(historyPanel).toHaveFocus();
  });

  it("previews temporary dictation without writing it into the prompt", () => {
    const { rerender } = render(
      <Harness
        initial="Existing task"
        voice={{
          ...voice,
          canUseVoice: true,
          recording: true,
          liveText: "First words",
          partialText: "still speaking",
        }}
      />,
    );
    expect(task()).toHaveValue("Existing task\nFirst words still speaking");
    expect(task()).toHaveAttribute("readonly");
    fireEvent.click(screen.getByRole("button", { name: "Discard this dictation" }));
    expect(voice.cancelRecording).toHaveBeenCalledOnce();
    rerender(<Harness initial="Existing task" />);
    expect(task()).toHaveValue("Existing task");
    expect(task()).not.toHaveAttribute("readonly");
  });
});
