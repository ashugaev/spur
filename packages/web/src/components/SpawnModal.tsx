"use client";

import {
  type DragEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { BusyContent } from "@/components/BusyContent";
import { IconCloseButton } from "@/components/IconCloseButton";
import { useShowShortcutHints } from "@/components/ShortcutHints";
import { SpawnComposer } from "@/components/SpawnComposer";
import { SpawnModelMenu } from "@/components/SpawnModelMenu";
import {
  appendSpawnTranscript,
  ChevronDown,
  ownsSpawnVoice,
  SPAWN_ROW_CLASS,
  SpawnOptions,
  type SpawnVoiceField,
} from "@/components/SpawnOptions";
import { SpawnPanel, trapSpawnTab } from "@/components/SpawnPanel";
import { SpawnVoiceRecovery } from "@/components/VoiceInput";
import { ArtifactFileIcon } from "@/components/icons/ArtifactFileIcon";
import { ArtifactOpenExternalIcon } from "@/components/icons/ArtifactOpenExternalIcon";
import { CheckIcon } from "@/components/icons/CheckIcon";
import { CloseIcon } from "@/components/icons/CloseIcon";
import { IconSliders } from "@/components/icons/IconSliders";
import { BranchIcon, SessionHeaderIcon } from "@/components/icons/SessionHeaderIcons";
import { Spinner } from "@/components/icons/Spinner";
import { WarningOutlineIcon } from "@/components/icons/WarningOutlineIcon";
import {
  DANGER_BUTTON_CLASS,
  FOCUS_RING_CLASS,
  ICON_BUTTON_CLASS,
  INPUT_CLASS,
  PRIMARY_BUTTON_CLASS,
} from "@/design/classes";
import type { InputHistoryEntry } from "@/hooks/useInputHistory";
import { PHONE_QUERY, useMediaQuery } from "@/hooks/useMediaQuery";
import { type UseVoiceInput, useVoiceInput } from "@/hooks/useVoiceInput";
import type { AgentName } from "@/lib/agents";
import type { FileAttachment } from "@/lib/file-attachments";
import { extractLinkId } from "@/lib/link-icons";
import type { ReasoningIntent } from "@/lib/reasoning-effort";
import {
  isPrimarySubmitHotkey,
  isVoiceToggleHotkey,
  PRIMARY_SUBMIT_HINT,
  VOICE_TOGGLE_HINT,
} from "@/lib/submit-hotkeys";
import type { CarrySpawnModel, ResolvedSpawnDefaults } from "@/lib/spawn-defaults";
import type { SpawnAuthChoice } from "@/lib/spawn-payload";
import type { WorkspaceMode } from "@/lib/types";
import styles from "./SpawnModal.module.css";

export interface FieldControl<T> {
  value: T;
  onChange: (next: T) => void;
  onBlur?: () => void;
}

// A model FieldControl plus the two inputs ModelSelect needs to resolve a
// concrete preselection instead of a "server decides" sentinel, plus the
// settled/unsettled signal callers gate submit on (see ModelSelect's
// onResolvedChange) instead of inferring it from a null value.
export interface ModelFieldControl extends FieldControl<string | null> {
  // Owned and fetched once by the caller (see ModelSelectProps.spawnDefaults).
  spawnDefaults: ResolvedSpawnDefaults;
  carry: CarrySpawnModel | null;
  lastUsedModel?: string;
  onPick?: (model: string) => void;
  onResolvedChange: (resolved: boolean, error: string | null) => void;
  reasoningIntent: ReasoningIntent;
  onReasoningChange: (next: ReasoningIntent) => void;
}

export interface ToggleControl {
  value: boolean;
  onChange: (next: boolean) => void;
}

export interface StepsControl {
  items: { id: number; value: string }[];
  onUpdate: (id: number, value: string) => void;
  onAdd: () => void;
  onRemove: (id: number) => void;
}

export interface HistoryControl {
  entries: InputHistoryEntry[];
  onSelect: (value: string) => void;
}

interface ProjectControl {
  value: string;
  onChange: (next: string) => void;
  options: { id: string; label: string; detail?: string }[];
  disabled?: boolean;
  loading?: boolean;
  placeholder?: string;
}

export type SpawnModalMode = { auth?: FieldControl<SpawnAuthChoice> & { projectId: string } } & (
  | {
      kind: "spawn";
      project: ProjectControl;
      model: ModelFieldControl;
      sessionMode?: {
        value: string;
        onChange: (next: string) => void;
        options: { value: string; label: string }[];
      };
      branch: FieldControl<string>;
      workspaceMode: FieldControl<WorkspaceMode>;
      planMode: ToggleControl;
      selfDestruct: ToggleControl;
      steps: StepsControl;
      trackerUrl?: string | null;
      trackerLabel?: string;
      takeCanLeave?: boolean;
      onLeaveTake?: () => void;
      onClearDraft?: () => void;
      branchConflict?: boolean;
      branchNotesSlot?: ReactNode;
      branchStatusSlot?: ReactNode;
      conditions?: FieldControl<string>;
      baseBranch?: FieldControl<string>;
    }
  | {
      kind: "respawn";
      model: ModelFieldControl;
      inheritedAuthAccountId?: string | null;
      sourceLabel?: string;
      noteSlot?: ReactNode;
      artifactSlot?: ReactNode;
    }
  | {
      kind: "desk";
      phone?: boolean;
      model: ModelFieldControl;
      sourceLabel?: string;
      branch: FieldControl<string>;
      planMode: ToggleControl;
      steps: StepsControl;
    }
);

export interface SpawnModalProps {
  mode: SpawnModalMode;
  // Chrome
  title: string;
  onClose: () => void;
  canClose: boolean;
  onSubmit: () => void;
  submitting: boolean;
  submitLabel: string;
  submitBusyAriaLabel: string;
  submitDisabled: boolean;
  error?: {
    message: string;
    detail?: ReactNode;
    onDismiss: () => void;
    dismissInk?: "primary";
    /** Retry past the error, e.g. "Create anyway" on a usage-limit refusal. */
    action?: { label: string; onClick: () => void; busy: boolean; disabled?: boolean };
  };
  // Agent
  agent: AgentName;
  onAgentChange: (next: AgentName) => void;
  agentAriaLabel: string;
  // Prompt
  prompt: string;
  onPromptChange: (next: string) => void;
  onPromptClear?: () => void;
  promptRef: RefObject<HTMLTextAreaElement | null>;
  promptPlaceholder: string;
  promptAriaLabel?: string;
  clearLabel: string;
  attachments: FileAttachment[];
  filesPending?: boolean;
  onAddFiles: (files: FileList | File[] | null) => void;
  onRemoveAttachment: (index: number) => void;
  // Footer shared
  voice: UseVoiceInput;
  slashEndpoint: string | null;
  history: HistoryControl;
}

type ComposerPanel = "slash" | "history" | "attachments";
type Panel = ComposerPanel | "project" | "model" | "options" | "shortcuts";
type SubmitIntent = { kind: "submit" } | { kind: "override"; message: string; label: string };

const GHOST_CLASS = `inline-flex min-h-7 min-w-0 items-center gap-1.5 px-1.5 text-[var(--color-text-secondary)] transition-colors hover:bg-[var(--color-hover-overlay)] hover:text-[var(--color-text-primary)] aria-expanded:bg-[var(--color-hover-overlay)] disabled:cursor-not-allowed disabled:opacity-50 max-sm:min-h-11 sm:touch:min-h-10 ${FOCUS_RING_CLASS}`;
const KBD_CLASS = "border border-[var(--color-border-strong)] px-1 text-label leading-4";

function ProjectIcon() {
  return (
    <SessionHeaderIcon>
      <path d="m12 4-9 4 9 4 9-4zM3 12l9 4 9-4M3 16l9 4 9-4" />
    </SessionHeaderIcon>
  );
}

function ProjectPicker({
  project,
  open,
  disabled,
  onOpenChange,
}: {
  project: ProjectControl;
  open: boolean;
  disabled: boolean;
  onOpenChange: (next: boolean) => void;
}) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [query, setQuery] = useState("");
  const selected = project.options.find((option) => option.id === project.value);
  const label =
    selected?.label ??
    project.placeholder ??
    (project.loading ? "Loading projects…" : "Select project");
  const visible = project.options.filter((option) =>
    option.label.toLowerCase().includes(query.trim().toLowerCase()),
  );
  return (
    <>
      <button
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label="Spawn project"
        className={`${GHOST_CLASS} ${styles.headerControl} -ml-1.5 font-bold text-[var(--color-text-primary)]`}
        disabled={disabled || project.disabled || project.options.length === 0}
        onClick={() => {
          setQuery("");
          onOpenChange(!open);
        }}
        ref={triggerRef}
        title={label}
        type="button"
      >
        <ProjectIcon /> <span className="truncate">{label}</span>
        <ChevronDown />
      </button>
      <SpawnPanel
        onClose={() => onOpenChange(false)}
        open={open}
        title="Projects"
        triggerRef={triggerRef}
      >
        <div className="p-2">
          <input
            aria-label="Search projects"
            autoComplete="off"
            className={`${INPUT_CLASS} w-full max-sm:min-h-11 sm:touch:min-h-10`}
            data-spawn-autofocus
            placeholder="Search projects…"
            onChange={(event) => setQuery(event.target.value)}
            value={query}
          />
        </div>
        <div className="max-h-60 overflow-y-auto overscroll-contain pb-1">
          {visible.map((projectOption) => {
            const current = projectOption.id === project.value;
            return (
              <button
                aria-current={current || undefined}
                aria-label={projectOption.label}
                className={`${SPAWN_ROW_CLASS} ${current ? "bg-[var(--color-hover-overlay)] text-[var(--color-text-primary)]" : ""}`}
                key={projectOption.id}
                onClick={() => {
                  project.onChange(projectOption.id);
                  onOpenChange(false);
                }}
                type="button"
              >
                <ProjectIcon />
                <span className="min-w-0 flex-1 truncate">{projectOption.label}</span>
                {projectOption.detail ? (
                  <span className="shrink-0 text-meta text-[var(--color-text-secondary)]">
                    {projectOption.detail}
                  </span>
                ) : null}
                {current ? <CheckIcon className="size-3.5" /> : null}
              </button>
            );
          })}
          {visible.length === 0 ? (
            <p className="px-3 py-2 text-meta text-[var(--color-text-secondary)]">
              No matching projects.
            </p>
          ) : null}
        </div>
      </SpawnPanel>
    </>
  );
}

function OptionChip({
  label,
  onRemove,
  disabled,
}: {
  label: string;
  onRemove: () => void;
  disabled: boolean;
}) {
  return (
    <button
      aria-label={`Remove ${label}`}
      className={`${FOCUS_RING_CLASS} inline-flex min-h-6 shrink-0 items-center disabled:opacity-50 max-sm:min-h-11 max-sm:min-w-11 sm:touch:min-h-10 sm:touch:min-w-10`}
      disabled={disabled}
      onClick={onRemove}
      type="button"
    >
      <span className="inline-flex h-6 items-center gap-1.5 border border-[var(--color-border-strong)] px-2 text-label font-bold uppercase tracking-label text-[var(--color-text-primary)] hover:bg-[var(--color-hover-overlay)]">
        {label}
        <CloseIcon className="size-2.5" />
      </span>
    </button>
  );
}

function TakeChip({
  url,
  label,
  onLeave,
  disabled,
}: {
  url: string;
  label?: string;
  onLeave?: () => void;
  disabled: boolean;
}) {
  const trackerId = extractLinkId({ label: "tracker", url });
  return (
    <div className="flex px-3 pb-2">
      <span className="inline-flex items-center border border-[var(--color-border-strong)] text-label font-bold uppercase tracking-label">
        <a
          className={`${FOCUS_RING_CLASS} inline-flex min-h-6 items-center gap-1.5 px-2 hover:bg-[var(--color-hover-overlay)] max-sm:min-h-11 sm:touch:min-h-10`}
          href={url}
          rel="noreferrer"
          target="_blank"
        >
          {label ?? (trackerId === "task" ? "Tracker task" : trackerId)}{" "}
          <ArtifactOpenExternalIcon className="size-3" />
        </a>
        {onLeave ? (
          <IconCloseButton
            label="Leave Take"
            sizeClass="size-6 border-transparent max-sm:size-11 sm:touch:size-10"
            disabled={disabled}
            onClick={onLeave}
          />
        ) : null}
      </span>
    </div>
  );
}

function SpawnAlert({
  error,
  disabled,
  onAction,
}: {
  error: NonNullable<SpawnModalProps["error"]>;
  disabled: boolean;
  onAction: (intent: SubmitIntent) => void;
}) {
  const { action } = error;
  return (
    <div
      className="flex shrink-0 flex-wrap items-center gap-2 border border-[var(--color-status-error-border)] bg-[var(--color-status-error-bg)] px-2.5 py-1.5 text-meta text-[var(--color-status-error)]"
      role="alert"
    >
      <WarningOutlineIcon className="size-3.5 shrink-0" />
      <div className="min-w-0 flex-1 break-words">
        <p className={error.detail ? "font-bold" : undefined}>{error.message}</p>
        {error.detail ? (
          <div className="text-[var(--color-text-secondary)]">{error.detail}</div>
        ) : null}
      </div>
      {action ? (
        <button
          aria-busy={action.busy || undefined}
          aria-label={action.busy ? action.label : undefined}
          className={`${DANGER_BUTTON_CLASS} shrink-0 max-sm:min-h-11 sm:touch:min-h-10`}
          disabled={disabled || action.disabled || action.busy}
          onClick={() =>
            onAction({ kind: "override", message: error.message, label: action.label })
          }
          type="button"
        >
          <BusyContent busy={action.busy}>{action.label}</BusyContent>
        </button>
      ) : null}
      <IconCloseButton
        disabled={disabled}
        idleTextClass={
          error.dismissInk === "primary" ? "text-[var(--color-text-primary)]" : undefined
        }
        label="Dismiss spawn error"
        onClick={error.onDismiss}
        sizeClass="size-6 max-sm:size-11"
      />
    </div>
  );
}

export function SpawnModal(props: SpawnModalProps) {
  const {
    mode,
    title,
    onClose,
    canClose,
    onSubmit,
    submitting,
    submitLabel,
    submitBusyAriaLabel,
    submitDisabled,
    error,
    agent,
    onAgentChange,
    agentAriaLabel,
    prompt,
    onPromptChange,
    onPromptClear,
    promptRef,
    promptPlaceholder,
    promptAriaLabel,
    clearLabel,
    attachments,
    filesPending,
    onAddFiles,
    onRemoveAttachment,
    voice,
    slashEndpoint,
    history,
  } = props;
  const showShortcutHints = useShowShortcutHints();
  const phone = useMediaQuery(PHONE_QUERY);
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const shellRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const optionsRef = useRef<HTMLButtonElement>(null);
  const shortcutsRef = useRef<HTMLButtonElement>(null);
  const [panel, setPanel] = useState<Panel | null>(null);
  const [focusBranch, setFocusBranch] = useState(false);
  const [reasoningAttention, setReasoningAttention] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);
  const [activeField, setActiveField] = useState<SpawnVoiceField | null>(null);
  const fieldOwnerRef = useRef<SpawnVoiceField | null>(null);
  const currentMode = useRef(mode);
  const [finishing, setFinishing] = useState(false);
  const [ready, setReady] = useState<SubmitIntent | null>(null);
  const submittingRef = useRef(false);
  const mountedRef = useRef(false);
  const spawn = mode.kind === "spawn" ? mode : null;
  const sourceLabel = mode.kind === "spawn" ? undefined : mode.sourceLabel;
  const options = mode.kind === "respawn" ? null : mode;
  const noProjects = Boolean(spawn && !spawn.project.loading && spawn.project.options.length === 0);
  const showComposer = !noProjects || Boolean(spawn?.onLeaveTake);
  const locked = submitting || finishing;
  const closeLocked = locked || !canClose;

  useLayoutEffect(() => {
    currentMode.current = mode;
  }, [mode]);

  const optionVoice = useVoiceInput({
    contextKey: "spawn-option:free-text",
    inline: true,
    onTranscribed(text) {
      const current = currentMode.current;
      const field = fieldOwnerRef.current;
      if (field === "conditions" && current.kind === "spawn" && current.conditions) {
        current.conditions.onChange(appendSpawnTranscript(current.conditions.value, text));
      }
      if (typeof field === "number" && current.kind !== "respawn") {
        const step = current.steps.items.find(({ id }) => id === field);
        if (step) current.steps.onUpdate(field, appendSpawnTranscript(step.value, text));
      }
    },
  });
  const promptVoiceOwned = ownsSpawnVoice(voice);
  const optionVoiceOwned = ownsSpawnVoice(optionVoice);

  function toggleOptionVoice(field: SpawnVoiceField) {
    if (submitLocked() || promptVoiceOwned || (optionVoiceOwned && fieldOwnerRef.current !== field))
      return;
    fieldOwnerRef.current = field;
    setActiveField(field);
    optionVoice.toggleRecording();
  }

  function togglePromptVoice() {
    if (!submitLocked() && !optionVoiceOwned) voice.toggleRecording();
  }

  function submitLocked() {
    return submittingRef.current || submitting;
  }

  const blocked = submitting || filesPending || spawn?.branchConflict || noProjects;
  function canSubmit(intent: SubmitIntent) {
    if (blocked) return false;
    if (intent.kind === "submit") return !submitDisabled;
    return (
      error?.message === intent.message &&
      error.action?.label === intent.label &&
      !error.action.disabled &&
      !error.action.busy
    );
  }

  async function requestSubmit(intent: SubmitIntent) {
    if (submitLocked() || !canSubmit(intent)) return;
    submittingRef.current = true;
    const currentVoice = optionVoiceOwned ? optionVoice : promptVoiceOwned ? voice : null;
    if (currentVoice) {
      setFinishing(true);
      const completed = await currentVoice.finishRecording?.().catch(() => false);
      if (!mountedRef.current) return;
      if (!completed) {
        submittingRef.current = false;
        setFinishing(false);
        return;
      }
    }
    setReady(intent);
  }

  // The caller's transcript update and its derived submit gates must commit first.
  useEffect(() => {
    if (!ready) return;
    const submit = canSubmit(ready)
      ? ready.kind === "submit"
        ? onSubmit
        : error?.action?.onClick
      : undefined;
    setReady(null);
    setFinishing(false);
    try {
      submit?.();
    } finally {
      submittingRef.current = false;
    }
  });

  function closeModal() {
    if (closeLocked || submittingRef.current) return;
    voice.cancelRecording();
    optionVoice.cancelRecording();
    onClose();
  }

  useLayoutEffect(() => {
    mountedRef.current = true;
    const restore = document.activeElement;
    if (window.matchMedia?.(PHONE_QUERY).matches) closeRef.current?.focus({ preventScroll: true });
    else (promptRef.current ?? closeRef.current)?.focus({ preventScroll: true });
    const shell = shellRef.current;
    return () => {
      mountedRef.current = false;
      const active = document.activeElement;
      if ((active === document.body || shell?.contains(active)) && restore instanceof HTMLElement)
        restore.focus({ preventScroll: true });
    };
  }, [promptRef]);

  useLayoutEffect(() => {
    const viewport = window.visualViewport;
    const element = dialogRef.current;
    if (!phone || !viewport || !element) return;
    const apply = () => {
      element.style.setProperty("--spawn-viewport-height", `${viewport.height}px`);
      element.style.setProperty("--spawn-viewport-top", `${viewport.offsetTop}px`);
    };
    apply();
    viewport.addEventListener("resize", apply);
    viewport.addEventListener("scroll", apply);
    return () => {
      viewport.removeEventListener("resize", apply);
      viewport.removeEventListener("scroll", apply);
      element.style.removeProperty("--spawn-viewport-height");
      element.style.removeProperty("--spawn-viewport-top");
    };
  }, [phone]);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing) return;
      if (event.key === "Escape") {
        event.preventDefault();
        if (panel) setPanel(null);
        else closeModal();
      } else if ((!panel || panel === "slash") && shellRef.current) {
        trapSpawnTab(event, shellRef.current);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  useEffect(() => {
    if (locked) {
      setPanel(null);
      setDragging(false);
      dragDepth.current = 0;
    }
  }, [locked]);

  useEffect(() => {
    if (phone && panel === "options" && focusBranch) {
      shellRef.current?.querySelector<HTMLElement>("[data-spawn-branch]")?.focus();
    }
  }, [phone, panel, focusBranch]);

  function openOptions(branch = false) {
    if (locked) return;
    if (panel === "options") {
      if (!branch) setPanel(null);
      else shellRef.current?.querySelector<HTMLElement>("[data-spawn-branch]")?.focus();
      return;
    }
    setFocusBranch(branch);
    setPanel("options");
  }

  function isFileDrag(event: DragEvent) {
    return Array.from(event.dataTransfer.types ?? []).includes("Files");
  }

  const chipCount =
    Number(Boolean(options?.planMode.value)) + Number(Boolean(spawn?.selfDestruct.value));
  const followUpCount =
    options && !options.planMode.value && prompt.trim()
      ? options.steps.items.filter((step) => step.value.trim()).length
      : 0;
  const optionCount = chipCount + followUpCount;
  function clearRestoredDraft() {
    if (submitLocked() || optionVoice.hasRetainedTake) return;
    voice.cancelRecording();
    optionVoice.cancelRecording();
    setPanel(null);
    spawn?.onClearDraft?.();
    (promptRef.current ?? closeRef.current)?.focus({ preventScroll: true });
  }
  const retainedVoice = optionVoice.hasRetainedTake
    ? optionVoice
    : voice.hasRetainedTake
      ? voice
      : null;
  const voiceFailure =
    retainedVoice ?? (voice.voiceError ? voice : optionVoice.voiceError ? optionVoice : null);
  const retryingVoice = voiceFailure?.voiceBusy && !voiceFailure.voiceError;
  const composerPanel =
    panel === "slash" || panel === "history" || panel === "attachments" ? panel : null;

  return (
    <div
      aria-labelledby={titleId}
      aria-modal="true"
      className={`${styles.viewport} fixed inset-x-0 z-[60] flex items-center justify-center bg-[var(--color-modal-backdrop)]`}
      data-spawn-modal
      onClick={(event) => {
        if (event.target !== event.currentTarget) return;
        if (panel) setPanel(null);
        else closeModal();
      }}
      ref={dialogRef}
      role="dialog"
    >
      <div
        className={`${styles.surface} relative flex min-h-0 flex-col gap-1.5 border border-[var(--color-border-default)] bg-[var(--color-bg-base)] p-3 shadow-modal max-sm:border-0`}
        data-spawn-mode={mode.kind}
        data-spawn-surface
        onDragEnterCapture={(event) => {
          if (!isFileDrag(event)) return;
          event.preventDefault();
          if (!locked && showComposer && !phone) {
            dragDepth.current += 1;
            setDragging(true);
          }
        }}
        onDragLeaveCapture={() => {
          dragDepth.current = Math.max(0, dragDepth.current - 1);
          if (dragDepth.current === 0) setDragging(false);
        }}
        onDragOverCapture={(event) => {
          if (isFileDrag(event)) event.preventDefault();
        }}
        onDropCapture={(event) => {
          const files = event.dataTransfer.files;
          if (!isFileDrag(event) && !files?.length) return;
          event.preventDefault();
          event.stopPropagation();
          dragDepth.current = 0;
          setDragging(false);
          if (!submitLocked() && showComposer) onAddFiles(files);
        }}
        onKeyDown={(event) => {
          if (event.defaultPrevented || event.repeat || event.nativeEvent.isComposing) return;
          if (isVoiceToggleHotkey(event)) {
            event.preventDefault();
            const target = event.target instanceof HTMLElement ? event.target : null;
            const field = target?.dataset.spawnVoiceField;
            if (field !== undefined)
              toggleOptionVoice(field === "conditions" ? field : Number(field));
            else if (!panel || panel === "slash") togglePromptVoice();
          }
          if (isPrimarySubmitHotkey(event)) {
            event.preventDefault();
            void requestSubmit({ kind: "submit" });
          }
        }}
        ref={shellRef}
      >
        <header className="flex min-h-6.5 shrink-0 items-center gap-2 max-sm:min-h-8">
          <h2
            className={spawn ? "sr-only" : "text-label font-bold uppercase tracking-label"}
            id={titleId}
          >
            {title}
          </h2>
          {spawn ? (
            <ProjectPicker
              disabled={locked}
              onOpenChange={(open) =>
                setPanel((current) => (open ? "project" : current === "project" ? null : current))
              }
              open={panel === "project"}
              project={spawn.project}
            />
          ) : sourceLabel ? (
            <span
              className="flex min-w-0 items-center gap-1.5 text-meta text-[var(--color-text-secondary)]"
              title={sourceLabel}
            >
              <BranchIcon />
              <span className="truncate">{sourceLabel}</span>
            </span>
          ) : null}
          {showShortcutHints ? (
            <button
              aria-label="Close"
              className={`${GHOST_CLASS} ${styles.headerControl} ml-auto shrink-0`}
              disabled={closeLocked}
              onClick={closeModal}
              ref={closeRef}
              title="Close (Esc)"
              type="button"
            >
              <kbd aria-hidden="true" className={KBD_CLASS}>
                esc
              </kbd>
            </button>
          ) : (
            <span className="ml-auto flex">
              <IconCloseButton
                disabled={closeLocked}
                label="Close"
                onClick={closeModal}
                ref={closeRef}
              />
            </span>
          )}
        </header>
        {!showComposer ? (
          <p className="px-0.5 py-2 text-[var(--color-text-secondary)]">
            No projects configured yet.
          </p>
        ) : (
          <SpawnComposer
            artifactSlot={
              mode.kind === "respawn" ? (
                mode.artifactSlot
              ) : spawn?.trackerUrl ? (
                <TakeChip
                  disabled={locked}
                  label={spawn.trackerLabel}
                  onLeave={spawn.takeCanLeave ? spawn.onLeaveTake : undefined}
                  url={spawn.trackerUrl}
                />
              ) : undefined
            }
            attachments={attachments}
            clearLabel={clearLabel}
            disabled={locked}
            filesPending={filesPending}
            history={history}
            modelMenu={
              <SpawnModelMenu
                agent={agent}
                agentAriaLabel={agentAriaLabel}
                mode={mode}
                onAgentChange={onAgentChange}
                onReasoningAttentionChange={setReasoningAttention}
                onOpenChange={(open) =>
                  setPanel((current) => (open ? "model" : current === "model" ? null : current))
                }
                open={panel === "model"}
                submitting={locked}
              />
            }
            onAddFiles={onAddFiles}
            onPanelChange={(next) =>
              setPanel(
                (current) =>
                  next ??
                  (["slash", "history", "attachments"].includes(current ?? "") ? null : current),
              )
            }
            onPromptChange={onPromptChange}
            onPromptClear={onPromptClear}
            onRemoveAttachment={onRemoveAttachment}
            optionChips={
              chipCount > 0 ? (
                <>
                  {options?.planMode.value ? (
                    <OptionChip
                      disabled={locked || (typeof activeField === "number" && optionVoiceOwned)}
                      label="Plan"
                      onRemove={() => options.planMode.onChange(false)}
                    />
                  ) : null}
                  {spawn?.selfDestruct.value ? (
                    <OptionChip
                      disabled={locked || (activeField === "conditions" && optionVoiceOwned)}
                      label="Auto-close"
                      onRemove={() => spawn.selfDestruct.onChange(false)}
                    />
                  ) : null}
                </>
              ) : undefined
            }
            panel={composerPanel}
            prompt={prompt}
            promptAriaLabel={promptAriaLabel}
            promptPlaceholder={promptPlaceholder}
            promptRef={promptRef}
            slashEndpoint={slashEndpoint}
            submitButton={
              <button
                aria-busy={locked || undefined}
                aria-label={locked ? submitBusyAriaLabel : submitLabel}
                className={`${PRIMARY_BUTTON_CLASS} inline-flex h-7 shrink-0 items-center justify-center px-2.5 max-sm:h-8 touch:relative after:absolute touch:after:inset-y-[-7px] touch:after:inset-x-0`}
                disabled={locked || !canSubmit({ kind: "submit" })}
                onClick={() => void requestSubmit({ kind: "submit" })}
                type="button"
              >
                <BusyContent busy={locked} spinnerClassName="size-3.5">
                  {submitLabel}
                  {showShortcutHints ? (
                    <kbd
                      aria-hidden="true"
                      className="text-label font-medium normal-case tracking-normal"
                    >
                      {PRIMARY_SUBMIT_HINT}
                    </kbd>
                  ) : null}
                </BusyContent>
              </button>
            }
            submitting={locked}
            variant={mode.kind !== "spawn"}
            voice={{
              ...voice,
              canUseVoice: voice.canUseVoice && !optionVoiceOwned,
              toggleRecording: togglePromptVoice,
            }}
          />
        )}
        {reasoningAttention && showComposer ? (
          <p
            className="flex shrink-0 items-center gap-2 text-meta text-[var(--color-text-secondary)]"
            role="status"
          >
            <span
              aria-hidden="true"
              className="size-1.25 shrink-0 rounded-dot bg-[var(--color-status-attention)]"
            />
            {reasoningAttention}
          </p>
        ) : null}
        {voiceFailure && (retainedVoice || (!spawn?.branchConflict && !error)) ? (
          <div
            className="flex shrink-0 flex-wrap items-center gap-2 border border-[var(--color-status-error-border)] bg-[var(--color-status-error-bg)] px-2.5 py-1.5 text-meta text-[var(--color-status-error)]"
            role="alert"
          >
            {retryingVoice ? (
              <span aria-label="Transcribing recording…" className="min-w-0 flex-1" role="status">
                <Spinner className="size-3.5" />
              </span>
            ) : (
              <>
                <WarningOutlineIcon className="size-3.5 shrink-0" />
                <span className="min-w-0 flex-1 break-words">
                  {voiceFailure.voiceError ?? "Recording needs attention."}
                </span>
              </>
            )}
            <SpawnVoiceRecovery disabled={locked} voice={voiceFailure} />
            {!retainedVoice && !voiceFailure.voiceBlocked ? (
              <IconCloseButton
                disabled={locked}
                label="Dismiss voice error"
                onClick={voiceFailure.clearVoiceError}
                sizeClass="size-6 max-sm:size-11"
              />
            ) : null}
          </div>
        ) : spawn?.branchConflict ? (
          <div
            className="flex shrink-0 items-center gap-2 border border-[var(--color-status-error-border)] bg-[var(--color-status-error-bg)] px-2.5 py-1.5 text-meta text-[var(--color-status-error)]"
            role="alert"
          >
            <WarningOutlineIcon className="size-3.5 shrink-0" />
            <span className="min-w-0 flex-1">Branch already checked out in another worktree.</span>
            <button
              className={`${DANGER_BUTTON_CLASS} shrink-0 max-sm:min-h-11 sm:touch:min-h-10`}
              disabled={locked}
              onClick={() => openOptions(true)}
              type="button"
            >
              Rename
            </button>
          </div>
        ) : error ? (
          <SpawnAlert
            disabled={locked || Boolean(filesPending)}
            error={error}
            onAction={(intent) => void requestSubmit(intent)}
          />
        ) : null}
        {mode.kind === "respawn" ? mode.noteSlot : null}
        {options && showComposer ? (
          <div className="flex min-w-0 shrink-0 flex-wrap items-center gap-x-0.5 text-meta text-[var(--color-text-secondary)]">
            <button
              className={`${GHOST_CLASS} -ml-1.5 max-sm:flex-1`}
              disabled={locked}
              onClick={() => openOptions(true)}
              title={options.branch.value || "Auto branch"}
              type="button"
            >
              <BranchIcon />
              <span
                className={`truncate ${spawn?.branchConflict ? "text-[var(--color-status-error)]" : ""}`}
              >
                {options.branch.value || "Auto branch"}
              </span>
              {spawn?.branchConflict ? (
                <WarningOutlineIcon className="size-3 shrink-0 text-[var(--color-status-error)]" />
              ) : null}
            </button>
            <span aria-hidden="true" className="max-sm:hidden">
              ·
            </span>
            {spawn ? (
              <button
                className={`${GHOST_CLASS} max-sm:hidden`}
                disabled={locked}
                onClick={() => openOptions()}
                type="button"
              >
                <span className="truncate">
                  {spawn.workspaceMode.value === "worktree"
                    ? `Worktree${spawn.baseBranch?.value ? ` from ${spawn.baseBranch.value}` : ""}`
                    : "Shared"}
                </span>
              </button>
            ) : (
              <span className="px-1.5 max-sm:hidden">Same checkout</span>
            )}
            <span aria-hidden="true" className="max-sm:hidden">
              ·
            </span>
            <button
              aria-expanded={panel === "options"}
              aria-haspopup="dialog"
              aria-label="Options"
              className={GHOST_CLASS}
              disabled={locked}
              onClick={() => openOptions()}
              ref={optionsRef}
              type="button"
            >
              <IconSliders />
              <span>Options</span>
              {optionCount > 0 ? <span>{optionCount}</span> : null}
            </button>
            <SpawnPanel
              onClose={() => setPanel(null)}
              open={panel === "options"}
              side="above"
              title="Spawn options"
              triggerRef={optionsRef}
              widthClass="w-90"
            >
              <SpawnOptions
                activeField={activeField}
                branchFocus={focusBranch}
                disabled={locked}
                hasPrompt={Boolean(prompt.trim())}
                mode={options}
                onVoiceToggle={toggleOptionVoice}
                voice={optionVoice}
                voiceBlocked={promptVoiceOwned}
              />
            </SpawnPanel>
            {showShortcutHints ? (
              <>
                <button
                  aria-expanded={panel === "shortcuts"}
                  aria-haspopup="dialog"
                  aria-label="Keyboard shortcuts"
                  className={`${ICON_BUTTON_CLASS} ml-auto size-7 border-transparent text-[var(--color-text-secondary)] sm:touch:size-10`}
                  onClick={() => setPanel(panel === "shortcuts" ? null : "shortcuts")}
                  ref={shortcutsRef}
                  type="button"
                >
                  <SessionHeaderIcon>
                    <rect height="12" width="19" x="2.5" y="6" />
                    <path d="M6 10h1m2.5 0h1m2.5 0h1m2.5 0h1M6 14h1m2 0h6m2 0h1" />
                  </SessionHeaderIcon>
                </button>
                <SpawnPanel
                  onClose={() => setPanel(null)}
                  open={panel === "shortcuts"}
                  side="above"
                  title="Keyboard shortcuts"
                  triggerRef={shortcutsRef}
                  widthClass={styles.keyboardPanel}
                >
                  <dl className="space-y-2 p-3">
                    <div className="flex items-center justify-between gap-2">
                      <dt>{submitLabel}</dt>
                      <dd>
                        <kbd className={KBD_CLASS}>{PRIMARY_SUBMIT_HINT}</kbd>
                      </dd>
                    </div>
                    {voice.canUseVoice ? (
                      <div className="flex items-center justify-between gap-2">
                        <dt>Dictate</dt>
                        <dd>
                          <kbd className={KBD_CLASS}>{VOICE_TOGGLE_HINT}</kbd>
                        </dd>
                      </div>
                    ) : null}
                    <div className="flex items-center justify-between gap-2">
                      <dt>Close</dt>
                      <dd>
                        <kbd className={KBD_CLASS}>esc</kbd>
                      </dd>
                    </div>
                  </dl>
                </SpawnPanel>
              </>
            ) : null}
          </div>
        ) : null}
        {spawn?.branchStatusSlot}
        {spawn?.onClearDraft ? (
          <div className="flex shrink-0 items-center gap-1.5 px-0.5 text-meta text-[var(--color-text-secondary)]">
            Draft restored{" "}
            <button
              className={GHOST_CLASS}
              disabled={locked || optionVoice.hasRetainedTake}
              onClick={clearRestoredDraft}
              type="button"
            >
              Clear draft
            </button>
          </div>
        ) : null}
        {dragging ? (
          <div
            className="pointer-events-none absolute inset-0 z-50 grid place-content-center gap-1.5 border border-dashed border-[var(--color-accent)] bg-[var(--color-bg-elevated)] text-center text-[var(--color-text-primary)]"
            role="status"
          >
            <ArtifactFileIcon className="mx-auto size-5" /> Drop files here
          </div>
        ) : null}
      </div>
    </div>
  );
}
