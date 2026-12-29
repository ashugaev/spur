import { fireEvent, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { UseVoiceInput } from "@/hooks/useVoiceInput";
import type * as fileAttachmentsModule from "@/lib/file-attachments";

const filesFromDataTransferMock = vi.fn<(dt: DataTransfer | null) => File[]>(() => []);

vi.mock("@/lib/file-attachments", async (importOriginal) => {
  const actual = await importOriginal<typeof fileAttachmentsModule>();
  return {
    ...actual,
    filesFromDataTransfer: (dt: DataTransfer | null) => filesFromDataTransferMock(dt),
  };
});

import { FileAttachmentTextarea } from "@/components/FileAttachmentTextarea";

function HostedTextarea(props: {
  value: string;
  onChange: (value: string) => void;
  onAddFiles?: (files: FileList | File[] | null) => void;
  voice?: UseVoiceInput;
  adaptiveHeight?: boolean;
}) {
  const ref = useRef<HTMLTextAreaElement | null>(null);
  return (
    <FileAttachmentTextarea
      ariaLabel="composer"
      adaptiveHeight={props.adaptiveHeight}
      attachments={[]}
      onAddFiles={props.onAddFiles ?? vi.fn()}
      onChange={props.onChange}
      onRemoveAttachment={vi.fn()}
      placeholder="Write..."
      textareaRef={ref}
      value={props.value}
      voice={props.voice}
    />
  );
}

function makeVoiceInput(overrides: Partial<UseVoiceInput> = {}): UseVoiceInput {
  return {
    canUseVoice: true,
    clearVoiceError: vi.fn(),
    cancelRecording: vi.fn(),
    confirmDraft: vi.fn(),
    discardRetainedTake: vi.fn(),
    dismissModal: vi.fn(),
    hasRetainedTake: false,
    openDraft: vi.fn(),
    playRetainedTake: vi.fn(),
    recording: false,
    retainedTakePlaying: false,
    retryRetainedTake: vi.fn(),
    setVoiceDraft: vi.fn(),
    stopAndSend: vi.fn(),
    toggleRecording: vi.fn(),
    voiceBusy: null,
    voiceDraft: "",
    voiceError: null,
    voiceModalOpen: false,
    ...overrides,
  };
}

describe("FileAttachmentTextarea", () => {
  it("keeps compact toolbar, attachment and voice actions next to the draft", () => {
    const voice = makeVoiceInput();
    render(
      <FileAttachmentTextarea
        attachments={[]}
        onAddFiles={vi.fn()}
        onChange={vi.fn()}
        onRemoveAttachment={vi.fn()}
        placeholder="Message"
        toolbar={<button type="button">Queue</button>}
        value="Draft"
        voice={voice}
      />,
    );
    expect(screen.getByRole("button", { name: "Queue" })).toBeVisible();
    const clear = screen.getByRole("button", { name: "Clear text" });
    expect(clear).toHaveClass("size-11");
    expect(clear).not.toHaveClass("border");
    expect(clear.firstElementChild).toHaveClass("size-3");
    expect(screen.getByRole("button", { name: "Attach file" })).toBeVisible();
    const tools = screen.getByRole("button", { name: "Attach file" }).parentElement;
    expect(tools).toHaveClass("flex", "justify-between");
    expect(tools).toContainElement(screen.getByRole("button", { name: "Start voice recording" }));
    fireEvent.click(screen.getByRole("button", { name: "Start voice recording" }));
    expect(voice.toggleRecording).toHaveBeenCalledOnce();
    expect(screen.getByRole("textbox")).toHaveValue("Draft");
  });

  it.each([
    { recording: true, label: "Stop voice recording" },
    { recording: false, label: "Play failed voice recording" },
  ])("positions $label inside the compact textarea row", ({ recording, label }) => {
    render(
      <FileAttachmentTextarea
        attachments={[]}
        onAddFiles={vi.fn()}
        onChange={vi.fn()}
        onRemoveAttachment={vi.fn()}
        placeholder="Message"
        toolbar={<button type="button">Queue</button>}
        value="Draft"
        voice={makeVoiceInput({ recording, hasRetainedTake: !recording })}
      />,
    );
    const control = screen.getByRole("button", { name: label });
    expect(control).toHaveClass("h-8", "w-8", "border", "after:-inset-[7px]");
    const overlay = control.parentElement;
    expect(overlay).toHaveClass("absolute", "top-0", recording ? "right-0" : "right-11");
    expect(overlay?.parentElement).toHaveClass("size-11");
    expect(overlay?.parentElement).not.toHaveClass("relative");
    expect(screen.getByRole("textbox")).toHaveClass(recording ? "pr-12" : "pr-44");
  });

  beforeEach(() => {
    filesFromDataTransferMock.mockReset();
  });

  it.each([
    { action: "paste", fire: fireEvent.paste },
    { action: "drop", fire: fireEvent.drop },
  ])("$action with files calls onAddFiles", ({ fire }) => {
    const files = [new File(["x"], "a.png", { type: "image/png" })];
    filesFromDataTransferMock.mockReturnValueOnce(files);
    const onAddFiles = vi.fn();
    render(<HostedTextarea onAddFiles={onAddFiles} onChange={vi.fn()} value="" />);
    fire(screen.getByRole("textbox", { name: "composer" }));
    expect(onAddFiles).toHaveBeenCalledWith(files);
  });

  it("textarea change calls onChange with new value", () => {
    const onChange = vi.fn();
    render(<HostedTextarea onChange={onChange} value="" />);
    fireEvent.change(screen.getByRole("textbox", { name: "composer" }), {
      target: { value: "hello" },
    });
    expect(onChange).toHaveBeenCalledWith("hello");
  });

  it("keeps the default resizable minimum outside adaptive layouts", () => {
    render(<HostedTextarea onChange={vi.fn()} value="" />);
    expect(screen.getByRole("textbox", { name: "composer" })).toHaveClass("resize-y", "min-h-24");
  });

  it("uses a four-line floor and internal scrolling in adaptive layouts", () => {
    render(<HostedTextarea adaptiveHeight onChange={vi.fn()} value="" />);
    const textarea = screen.getByRole("textbox", { name: "composer" });
    expect(textarea).toHaveClass(
      "h-full",
      "min-h-[calc(6em+4rem+2px)]",
      "resize-none",
      "overflow-y-auto",
      "leading-[1.5]",
    );
    expect(textarea.parentElement).toHaveClass("min-h-[calc(6em+4rem+2px)]", "flex-1");
  });

  it("renders clear button when value.length > 0", () => {
    render(<HostedTextarea onChange={vi.fn()} value="text" />);
    expect(screen.getByRole("button", { name: "Clear composer" })).toBeVisible();
  });

  it("hides clear button while recording, shows it when recording stops", () => {
    const { rerender } = render(
      <HostedTextarea
        onChange={vi.fn()}
        value="text"
        voice={makeVoiceInput({ recording: true })}
      />,
    );
    expect(screen.queryByRole("button", { name: "Clear composer" })).not.toBeInTheDocument();

    rerender(
      <HostedTextarea
        onChange={vi.fn()}
        value="text"
        voice={makeVoiceInput({ recording: false })}
      />,
    );
    expect(screen.getByRole("button", { name: "Clear composer" })).toBeVisible();
  });

  it("clear button calls onChange('') and focuses textarea", () => {
    const onChange = vi.fn();
    render(<HostedTextarea onChange={onChange} value="text" />);
    fireEvent.click(screen.getByRole("button", { name: "Clear composer" }));
    expect(onChange).toHaveBeenCalledWith("");
    expect(screen.getByRole("textbox", { name: "composer" })).toHaveFocus();
  });

  it("shows retained voice controls instead of the mic button", () => {
    render(
      <HostedTextarea
        onChange={vi.fn()}
        value=""
        voice={makeVoiceInput({ hasRetainedTake: true })}
      />,
    );

    expect(screen.getByRole("button", { name: "Play failed voice recording" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Retry failed voice recording" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Discard failed voice recording" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Start voice recording" })).not.toBeInTheDocument();
  });

  it("keeps text and cancels recording from the mic slot", () => {
    const cancelRecording = vi.fn();
    render(
      <HostedTextarea
        onChange={vi.fn()}
        value="existing text"
        voice={makeVoiceInput({ cancelRecording, recording: true })}
      />,
    );

    expect(screen.getByRole("textbox", { name: "composer" })).toHaveValue("existing text");
    expect(screen.getByRole("button", { name: "Stop voice recording" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Cancel voice recording" }));
    expect(cancelRecording).toHaveBeenCalledOnce();
    expect(screen.getByRole("textbox", { name: "composer" })).toHaveValue("existing text");
  });
});
