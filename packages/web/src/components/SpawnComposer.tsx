"use client";

import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import {
  addPastedFiles,
  FileAttachmentChips,
  FileIcon,
  FilePickerButton,
  PaperclipIcon,
} from "@/components/FileAttachmentControls";
import { CloseIcon } from "@/components/icons/CloseIcon";
import { Spinner } from "@/components/icons/Spinner";
import { HistoryIcon, InputHistoryEntries } from "@/components/InputHistory";
import { LoadingBar } from "@/components/LoadingBar";
import { SpawnPanel } from "@/components/SpawnPanel";
import { useTypedSlashSuggestions } from "@/components/SlashSuggestions";
import { SpawnVoiceControls } from "@/components/VoiceInput";
import { FOCUS_RING_CLASS, ICON_BUTTON_CLASS } from "@/design/classes";
import { PHONE_QUERY, useMediaQuery } from "@/hooks/useMediaQuery";
import type { InputHistoryEntry } from "@/hooks/useInputHistory";
import type { UseVoiceInput } from "@/hooks/useVoiceInput";
import { cn } from "@/lib/cn";
import type { FileAttachment } from "@/lib/file-attachments";
import type { AgentSuggestionEntry } from "@/lib/types";
import styles from "./SpawnComposer.module.css";

export type SpawnComposerPanel = "slash" | "history" | "attachments" | null;

interface SpawnComposerProps {
  prompt: string;
  onPromptChange: (next: string) => void;
  onPromptClear?: () => void;
  promptRef: RefObject<HTMLTextAreaElement | null>;
  promptPlaceholder: string;
  promptAriaLabel?: string;
  clearLabel: string;
  attachments: FileAttachment[];
  onAddFiles: (files: FileList | File[] | null) => void;
  onRemoveAttachment: (index: number) => void;
  filesPending?: boolean;
  slashEndpoint: string | null;
  history: {
    entries: InputHistoryEntry[];
    onSelect: (value: string) => void;
  };
  voice: UseVoiceInput;
  modelMenu: ReactNode;
  optionChips?: ReactNode;
  artifactSlot?: ReactNode;
  variant?: boolean;
  submitButton: ReactNode;
  disabled: boolean;
  submitting?: boolean;
  panel: SpawnComposerPanel;
  onPanelChange: (panel: SpawnComposerPanel) => void;
}

function readSlashToken(textarea: HTMLTextAreaElement) {
  const { value, selectionStart, selectionEnd } = textarea;
  if (selectionStart !== selectionEnd) return null;
  const match = /(?:^|\n)\/([^\s/]*)$/.exec(value.slice(0, selectionStart));
  if (!match) return null;
  const query = match[1];
  return {
    query,
    start: selectionStart - query.length - 1,
    end: selectionStart + (/^[^\s/]*/.exec(value.slice(selectionStart))?.[0].length ?? 0),
  };
}

const TOOL_BUTTON_CLASS = `${ICON_BUTTON_CLASS} size-7 border-transparent text-[var(--color-text-tertiary)] sm:pointer-coarse:size-10 max-sm:size-11`;

const ATTACHMENT_PICKERS = [
  {
    label: "Photo library",
    accept: "image/*",
    path: "M3 5h18v14H3zM3 16l5-5 5 5 3-3 5 5M17.5 9a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0Z",
  },
  {
    label: "Take photo",
    accept: "image/*",
    capture: "environment",
    path: "M3 8h4l2-3h6l2 3h4v11H3zM15.5 13a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0Z",
  },
  { label: "Files", accept: "*/*" },
] as const;

export function SpawnComposer({
  prompt,
  onPromptChange,
  onPromptClear,
  promptRef,
  promptPlaceholder,
  promptAriaLabel = "Task",
  clearLabel,
  attachments,
  onAddFiles,
  onRemoveAttachment,
  filesPending = false,
  slashEndpoint,
  history,
  voice,
  modelMenu,
  optionChips,
  artifactSlot,
  variant,
  submitButton,
  disabled,
  submitting,
  panel,
  onPanelChange,
}: SpawnComposerProps) {
  const phone = useMediaQuery(PHONE_QUERY);
  const composerRef = useRef<HTMLDivElement>(null);
  const attachmentButton = useRef<HTMLButtonElement>(null);
  const historyButton = useRef<HTMLButtonElement>(null);
  const [slashQuery, setSlashQuery] = useState("");
  const slashOpen = panel === "slash" && !!slashEndpoint && !disabled && !voice.recording;

  useLayoutEffect(() => {
    const composer = composerRef.current;
    if (!slashOpen || phone || !composer) return;
    const viewport = window.visualViewport;
    const positionMenu = () => {
      const { top, bottom } = composer.getBoundingClientRect();
      const viewportTop = viewport?.offsetTop ?? 0;
      const roomAbove = top - viewportTop;
      const roomBelow = viewportTop + (viewport?.height ?? window.innerHeight) - bottom;
      // Leave space for the section label, a row and keyboard help before flipping.
      const showAbove = roomBelow < 84 && roomAbove > roomBelow;
      composer.toggleAttribute("data-slash-above", showAbove);
      const room = showAbove ? roomAbove : roomBelow;
      composer.style.setProperty("--spawn-slash-room", `${Math.max(0, room - 14)}px`);
    };
    positionMenu();
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(positionMenu);
    resize?.observe(composer);
    window.addEventListener("resize", positionMenu);
    window.addEventListener("scroll", positionMenu, true);
    viewport?.addEventListener("resize", positionMenu);
    viewport?.addEventListener("scroll", positionMenu);
    return () => {
      resize?.disconnect();
      window.removeEventListener("resize", positionMenu);
      window.removeEventListener("scroll", positionMenu, true);
      viewport?.removeEventListener("resize", positionMenu);
      viewport?.removeEventListener("scroll", positionMenu);
    };
  }, [phone, slashOpen]);

  const updateSlash = (textarea: HTMLTextAreaElement) => {
    const token = slashEndpoint ? readSlashToken(textarea) : null;
    if (token) {
      setSlashQuery(token.query);
      if (panel !== "slash") onPanelChange("slash");
    } else if (panel === "slash") {
      onPanelChange(null);
    }
  };

  const insertSuggestion = (entry: AgentSuggestionEntry) => {
    const textarea = promptRef.current;
    const token = textarea && readSlashToken(textarea);
    if (!textarea || !token) return;
    const suffix = textarea.value.slice(token.end);
    const insertion =
      /\s$/.test(entry.insertText) || /^\s/.test(suffix)
        ? entry.insertText
        : `${entry.insertText} `;
    onPromptChange(`${textarea.value.slice(0, token.start)}${insertion}${suffix}`);
    onPanelChange(null);
    queueMicrotask(() => {
      textarea.focus();
      const cursor = token.start + insertion.length;
      textarea.setSelectionRange(cursor, cursor);
    });
  };

  const slash = useTypedSlashSuggestions({
    endpoint: slashEndpoint,
    open: slashOpen,
    query: slashQuery,
    onSelect: insertSuggestion,
    onClose: () => onPanelChange(null),
  });

  const selectHistory = (value: string) => {
    history.onSelect(value);
    onPanelChange(null);
    promptRef.current?.focus();
  };

  const addFromPicker = (files: FileList | File[] | null) => {
    if (!files?.length) return;
    onAddFiles(files);
    onPanelChange(null);
  };

  const voiceActive = voice.recording || !!voice.voiceBusy;
  const showClear = !voiceActive && prompt.length > 0;
  const dictation = [voice.liveText, voice.partialText].filter(Boolean).join(" ");
  const displayPrompt = dictation ? `${prompt}${prompt.trim() ? "\n" : ""}${dictation}` : prompt;
  useLayoutEffect(() => {
    const textarea = promptRef.current;
    if (dictation && textarea) textarea.scrollTop = textarea.scrollHeight;
  }, [dictation, promptRef]);

  const chips = optionChips ? <div className={styles.optionChips}>{optionChips}</div> : null;

  return (
    <div className="relative flex min-h-0 flex-col max-sm:flex-1" ref={composerRef}>
      {slash.list ? (
        <div className={styles.slashWrapper}>
          <div
            className={`flex min-h-0 flex-col border border-[var(--color-border-strong)] bg-[var(--color-bg-base)] p-1 shadow-overlay ${styles.slashMenu}`}
          >
            {slash.list}
          </div>
        </div>
      ) : null}
      <div
        className="relative flex min-h-0 flex-col border border-[var(--color-input-border)] bg-[var(--color-input-bg)] focus-within:border-[var(--color-accent)] max-sm:flex-1"
        data-spawn-composer
      >
        <div className="relative min-h-0 max-sm:flex-1">
          <textarea
            aria-activedescendant={slash.activeId}
            aria-autocomplete={slashEndpoint ? "list" : undefined}
            aria-controls={slashOpen ? slash.listId : undefined}
            aria-label={promptAriaLabel}
            className={cn(
              styles.prompt,
              "block w-full resize-none overflow-y-auto bg-transparent text-[var(--color-text-primary)] outline-none placeholder:text-[var(--color-text-tertiary)]",
              variant && styles.variantPrompt,
              showClear && styles.clearance,
            )}
            disabled={disabled}
            onBlur={() => {
              if (slashOpen) onPanelChange(null);
            }}
            onChange={(event) => {
              onPromptChange(event.currentTarget.value);
              updateSlash(event.currentTarget);
            }}
            onKeyDown={slash.onKeyDown}
            onPaste={(event) => addPastedFiles(event, onAddFiles)}
            onSelect={(event) => {
              if (slashOpen) updateSlash(event.currentTarget);
            }}
            placeholder={promptPlaceholder}
            readOnly={voiceActive}
            ref={promptRef}
            value={displayPrompt}
          />
          {showClear ? (
            <button
              aria-label={clearLabel}
              className={`${TOOL_BUTTON_CLASS} absolute right-1 top-1`}
              disabled={disabled}
              onClick={() => {
                if (onPromptClear) onPromptClear();
                else onPromptChange("");
                if (panel === "slash") onPanelChange(null);
                promptRef.current?.focus();
              }}
              title={clearLabel}
              type="button"
            >
              <CloseIcon />
            </button>
          ) : null}
        </div>
        <div className={styles.attachments}>
          {attachments.length > 0 || filesPending ? (
            <div
              className={`flex max-h-28 shrink-0 flex-wrap items-center gap-1 overflow-y-auto px-3 pb-2 ${styles.uploads}`}
            >
              <FileAttachmentChips
                attachments={attachments}
                disabled={disabled}
                onRemoveAttachment={onRemoveAttachment}
              />
              {filesPending ? (
                <span
                  aria-label="Reading attachments"
                  className="inline-flex size-6 items-center justify-center text-[var(--color-text-secondary)]"
                  role="status"
                >
                  <Spinner className="size-3.5" />
                </span>
              ) : null}
            </div>
          ) : null}
          {artifactSlot}
        </div>
        {phone ? chips : null}
        <div
          className={`flex shrink-0 items-center border-t border-[var(--color-border-subtle)] ${styles.toolbar}`}
        >
          {phone ? (
            <button
              aria-expanded={panel === "attachments"}
              aria-haspopup="dialog"
              aria-label="Attach file"
              className={TOOL_BUTTON_CLASS}
              disabled={disabled}
              onClick={() => onPanelChange(panel === "attachments" ? null : "attachments")}
              ref={attachmentButton}
              type="button"
            >
              <PaperclipIcon />
            </button>
          ) : (
            <FilePickerButton
              className={TOOL_BUTTON_CLASS}
              disabled={disabled}
              onAddFiles={addFromPicker}
            >
              <PaperclipIcon />
            </FilePickerButton>
          )}
          {phone ? (
            <SpawnPanel
              onClose={() => onPanelChange(null)}
              open={panel === "attachments" && !disabled}
              title="Attach"
              triggerRef={attachmentButton}
            >
              <div className="flex flex-col py-1">
                {ATTACHMENT_PICKERS.map(({ label, ...picker }) => (
                  <FilePickerButton
                    accept={picker.accept}
                    capture={"capture" in picker ? picker.capture : undefined}
                    className={`${FOCUS_RING_CLASS} flex min-h-12 items-center gap-3 pl-10 pr-4 text-left text-[var(--color-text-secondary)] hover:bg-[var(--color-hover-overlay)]`}
                    key={label}
                    label={label}
                    onAddFiles={addFromPicker}
                  >
                    {"path" in picker ? (
                      <svg
                        aria-hidden="true"
                        className="size-4.5 shrink-0"
                        fill="none"
                        stroke="currentColor"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth="1.5"
                        viewBox="0 0 24 24"
                      >
                        <path d={picker.path} />
                      </svg>
                    ) : (
                      <FileIcon className="size-4.5 shrink-0" />
                    )}
                    {label}
                  </FilePickerButton>
                ))}
                <p className="mt-1 border-t border-[var(--color-border-subtle)] px-4 pb-1 pt-2 text-meta text-[var(--color-text-tertiary)]">
                  Or paste a screenshot into the prompt
                </p>
              </div>
            </SpawnPanel>
          ) : null}
          {modelMenu}
          {phone ? null : chips}
          <div className="min-w-0 flex-1" />
          <button
            aria-expanded={panel === "history"}
            aria-haspopup="dialog"
            aria-label="History"
            className={TOOL_BUTTON_CLASS}
            disabled={disabled}
            onClick={() => onPanelChange(panel === "history" ? null : "history")}
            ref={historyButton}
            title="History"
            type="button"
          >
            <HistoryIcon />
          </button>
          <SpawnPanel
            horizontalAnchorRef={composerRef}
            onClose={() => onPanelChange(null)}
            open={panel === "history" && !disabled}
            side="above"
            title={phone ? "Prompt history" : "History"}
            triggerRef={historyButton}
            widthClass={styles.history}
          >
            <InputHistoryEntries compact entries={history.entries} onSelect={selectHistory} />
          </SpawnPanel>
          <SpawnVoiceControls disabled={disabled} voice={voice} />
          {submitButton}
        </div>
        {submitting ? (
          <LoadingBar className="absolute inset-x-0 bottom-0" label="Spawning" />
        ) : null}
      </div>
    </div>
  );
}
