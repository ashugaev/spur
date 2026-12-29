"use client";

import { FOCUS_RING_CLASS, INPUT_CLASS } from "@/design/classes";
import { filesFromDataTransfer, type FileAttachment } from "@/lib/file-attachments";
import { CloseIcon } from "@/components/icons/CloseIcon";
import { VoiceControls } from "@/components/VoiceInput";
import type { UseVoiceInput } from "@/hooks/useVoiceInput";
import {
  FileAttachmentPreviewStrip,
  FilePickerButton,
  COMPOSER_TOOL_BUTTON_CLASS,
} from "@/components/FileAttachmentControls";

export function FileAttachmentTextarea({
  value,
  onChange,
  onClear,
  placeholder,
  attachments,
  onAddFiles,
  onRemoveAttachment,
  onKeyDown,
  voice,
  minHeightClass = "min-h-24",
  ariaLabel,
  clearLabel,
  textareaRef,
  adaptiveHeight = false,
  toolbar,
}: {
  value: string;
  onChange: (value: string) => void;
  onClear?: () => void;
  placeholder: string;
  attachments: FileAttachment[];
  onAddFiles: (files: FileList | File[] | null) => void;
  onRemoveAttachment: (index: number) => void;
  onKeyDown?: React.KeyboardEventHandler<HTMLTextAreaElement>;
  voice?: UseVoiceInput;
  minHeightClass?: string;
  ariaLabel?: string;
  clearLabel?: string;
  textareaRef?: React.RefObject<HTMLTextAreaElement | null>;
  adaptiveHeight?: boolean;
  /** Place these actions alongside attachment and voice controls in a compact composer. */
  toolbar?: React.ReactNode;
}) {
  const hasVoice = Boolean(voice?.canUseVoice);
  const effectiveClearLabel = clearLabel ?? (ariaLabel ? `Clear ${ariaLabel}` : "Clear text");
  // In the compact composer the three failed-take actions sit beside Clear,
  // inside the textarea row even when attachment previews are present.
  const compactTextPadding = voice?.hasRetainedTake && !voice.recording ? "pr-44" : "pr-12";

  return (
    <div
      className={`relative ${toolbar ? "border border-[var(--color-input-border)] bg-[var(--color-input-bg)] focus-within:border-[var(--color-accent)]" : adaptiveHeight ? "min-h-[calc(6em+4rem+2px)] flex-1" : ""}`}
    >
      <textarea
        aria-label={ariaLabel}
        className={
          toolbar
            ? `block h-14 min-h-11 w-full resize-y bg-transparent py-2 pl-3 ${compactTextPadding} outline-none`
            : `w-full ${adaptiveHeight ? "h-full min-h-[calc(6em+4rem+2px)] resize-none overflow-y-auto leading-[1.5]" : `resize-y ${minHeightClass}`} ${INPUT_CLASS} pb-14 ${hasVoice ? "pr-[6rem]" : "pr-[3.25rem]"}`
        }
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={onKeyDown}
        onPaste={(event) => {
          const files = filesFromDataTransfer(event.clipboardData);
          if (files.length > 0) {
            event.preventDefault();
            onAddFiles(files);
          }
        }}
        onDrop={(event) => {
          event.preventDefault();
          onAddFiles(filesFromDataTransfer(event.dataTransfer));
        }}
        onDragOver={(event) => event.preventDefault()}
        placeholder={placeholder}
        ref={textareaRef}
        value={value}
      />
      {(value.length > 0 || onClear) && !voice?.recording ? (
        <button
          aria-label={effectiveClearLabel}
          className={
            toolbar
              ? `${FOCUS_RING_CLASS} absolute right-0 top-0 inline-flex size-11 items-center justify-center text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)]`
              : `${COMPOSER_TOOL_BUTTON_CLASS} absolute right-2 top-2`
          }
          onClick={() => {
            if (onClear) onClear();
            else onChange("");
            textareaRef?.current?.focus();
          }}
          title={effectiveClearLabel}
          type="button"
        >
          <CloseIcon className={toolbar ? "size-3" : undefined} />
        </button>
      ) : null}

      <div
        className={
          toolbar
            ? "grid grid-cols-[1fr_auto] items-center border-t border-[var(--color-border-subtle)] p-0.5"
            : "pointer-events-none absolute inset-x-2 bottom-2 flex items-end justify-between gap-2"
        }
      >
        <div
          className={
            toolbar
              ? "col-span-2 flex min-w-0 gap-1.5 overflow-x-auto empty:hidden"
              : "pointer-events-auto flex min-w-0 max-w-[calc(100%-6rem)] gap-1.5 overflow-x-auto"
          }
        >
          <FileAttachmentPreviewStrip
            attachments={attachments}
            onRemoveAttachment={onRemoveAttachment}
          />
        </div>

        <div
          className={
            toolbar
              ? "flex items-center justify-between"
              : "pointer-events-auto flex items-center gap-1.5"
          }
        >
          <FilePickerButton
            className={
              toolbar
                ? `${FOCUS_RING_CLASS} inline-flex size-11 items-center justify-center`
                : undefined
            }
            onAddFiles={onAddFiles}
          />
          {voice ? (
            <VoiceControls
              className={
                toolbar
                  ? `${COMPOSER_TOOL_BUTTON_CLASS} ${FOCUS_RING_CLASS} relative after:absolute after:-inset-[7px]`
                  : COMPOSER_TOOL_BUTTON_CLASS
              }
              groupClassName={
                toolbar
                  ? "absolute right-11 top-0 z-10 flex h-11 items-center gap-3 px-1.5"
                  : "absolute bottom-0 right-0 z-10 flex flex-col items-center gap-1.5"
              }
              recordingActionGroupClassName={
                toolbar
                  ? "absolute right-0 top-0 z-10 grid size-11 place-items-center"
                  : "absolute bottom-9 right-0 z-10 flex flex-col items-center gap-1.5"
              }
              showRecordingCancel
              slotClassName={
                toolbar
                  ? "inline-flex size-11 shrink-0 items-center justify-center"
                  : "relative inline-flex h-8 w-8 items-end justify-end"
              }
              voice={voice}
            />
          ) : null}
        </div>
        {toolbar}
      </div>
    </div>
  );
}
