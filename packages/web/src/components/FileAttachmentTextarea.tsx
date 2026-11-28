"use client";

import { INPUT_CLASS } from "@/design/classes";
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
  toolbar?: React.ReactNode;
}) {
  const hasVoice = Boolean(voice?.canUseVoice);
  const adaptiveMinimum = toolbar ? "min-h-[calc(6em+7.5rem+2px)]" : "min-h-[calc(6em+4rem+2px)]";
  const effectiveClearLabel = clearLabel ?? (ariaLabel ? `Clear ${ariaLabel}` : "Clear text");

  return (
    <div
      className={`relative ${adaptiveHeight ? `${adaptiveMinimum} flex-1 shrink-0 ${toolbar ? "sm:h-[15.25rem] sm:flex-none" : ""}` : ""}`}
    >
      <textarea
        aria-label={ariaLabel}
        className={`w-full ${adaptiveHeight ? `h-full ${adaptiveMinimum} resize-none overflow-y-auto leading-[1.5]` : `resize-y ${minHeightClass}`} ${INPUT_CLASS} ${toolbar ? "pb-28" : "pb-14"} ${hasVoice ? "pr-[6rem]" : "pr-[3.25rem]"}`}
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
      {value.length > 0 && !voice?.recording ? (
        <button
          aria-label={effectiveClearLabel}
          className={`${COMPOSER_TOOL_BUTTON_CLASS} absolute right-2 top-2`}
          onClick={() => {
            onChange("");
            textareaRef?.current?.focus();
          }}
          title={effectiveClearLabel}
          type="button"
        >
          <CloseIcon />
        </button>
      ) : null}

      <div
        className={`pointer-events-none absolute inset-x-2 ${toolbar ? "bottom-12" : "bottom-2"} flex items-end justify-between gap-2`}
      >
        <div
          className={`pointer-events-auto flex min-w-0 ${toolbar ? "w-full" : "max-w-[calc(100%-6rem)]"} gap-1.5 overflow-x-auto`}
        >
          <FileAttachmentPreviewStrip
            attachments={attachments}
            onRemoveAttachment={onRemoveAttachment}
          />
        </div>

        {!toolbar ? (
          <div className={`pointer-events-auto flex items-center gap-1.5 ${voice ? "pr-10" : ""}`}>
            <FilePickerButton onAddFiles={onAddFiles} />
          </div>
        ) : null}
      </div>
      {toolbar ? (
        <div className="absolute inset-x-2 bottom-2 flex items-end justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <FilePickerButton onAddFiles={onAddFiles} />
            {toolbar}
          </div>
        </div>
      ) : null}
      {voice ? (
        <div className="absolute bottom-2 right-2">
          <VoiceControls
            className={COMPOSER_TOOL_BUTTON_CLASS}
            groupClassName={
              toolbar
                ? "flex items-center gap-1.5"
                : "absolute bottom-0 right-0 z-10 flex flex-col items-center gap-1.5"
            }
            recordingActionGroupClassName={
              toolbar
                ? "flex items-center"
                : "absolute bottom-9 right-0 z-10 flex flex-col items-center gap-1.5"
            }
            showRecordingCancel
            slotClassName={
              toolbar
                ? "relative inline-flex items-end gap-1.5"
                : "relative inline-flex h-8 w-8 items-end justify-end"
            }
            voice={voice}
          />
        </div>
      ) : null}
    </div>
  );
}
