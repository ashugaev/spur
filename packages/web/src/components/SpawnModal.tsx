"use client";

import type { ReactNode, RefObject } from "react";
import { AgentSelect } from "@/components/AgentSelect";
import { AuthAccountSelect } from "@/components/AuthAccountSelect";
import { BusyContent } from "@/components/BusyContent";
import { ModelReasoningField } from "@/components/ModelReasoningField";
import { FileAttachmentTextarea } from "@/components/FileAttachmentTextarea";
import { IconCloseButton } from "@/components/IconCloseButton";
import { InputHistoryButton } from "@/components/InputHistory";
import { SlashSuggestions } from "@/components/SlashSuggestions";
import { useShowShortcutHints } from "@/components/ShortcutHints";
import { VoiceStatusHint, voicePlaceholder } from "@/components/VoiceInput";
import { DANGER_BUTTON_CLASS, INPUT_CLASS } from "@/design/classes";
import type { InputHistoryEntry } from "@/hooks/useInputHistory";
import type { UseVoiceInput } from "@/hooks/useVoiceInput";
import type { AgentName } from "@/lib/agents";
import type { FileAttachment } from "@/lib/file-attachments";
import { insertTextAtCursor } from "@/lib/textarea";
import {
  isPrimarySubmitHotkey,
  isVoiceToggleHotkey,
  PRIMARY_SUBMIT_HINT,
} from "@/lib/submit-hotkeys";
import type { CarrySpawnModel, ResolvedSpawnDefaults } from "@/lib/spawn-defaults";
import type { WorkspaceMode } from "@/lib/types";
import type { ReasoningIntent } from "@/lib/reasoning-effort";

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
  options: { id: string; label: string }[];
  disabled?: boolean;
  placeholder?: string;
}

export type SpawnModalMode =
  | {
      kind: "spawn";
      project: ProjectControl;
      model: ModelFieldControl;
      sessionMode?: {
        value: string;
        onChange: (next: string) => void;
        options: { value: string; label: string }[];
      };
      /** Managed account for the spawned session; `null` is Auto. */
      auth?: FieldControl<string | null>;
      branch: FieldControl<string>;
      workspaceMode: FieldControl<WorkspaceMode>;
      planMode: ToggleControl;
      selfDestruct: ToggleControl;
      steps: StepsControl;
      branchNotesSlot?: ReactNode;
      selfDestructSlot?: ReactNode;
      baseBranchSlot?: ReactNode;
    }
  | {
      kind: "respawn";
      model: ModelFieldControl;
      noteSlot?: ReactNode;
      artifactSlot?: ReactNode;
    }
  | {
      kind: "desk";
      phone?: boolean;
      model: ModelFieldControl;
      branch: FieldControl<string>;
      planMode: ToggleControl;
      steps: StepsControl;
    };

interface SpawnModalProps {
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
  showCancel: boolean;
  error?: {
    message: string;
    onDismiss: () => void;
    dismissInk?: "primary";
    /** Retry past the error, e.g. "Create anyway" on a usage-limit refusal. */
    action?: { label: string; onClick: () => void; busy: boolean };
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
  onAddFiles: (files: FileList | File[] | null) => void;
  onRemoveAttachment: (index: number) => void;
  // Footer shared
  voice: UseVoiceInput;
  slashEndpoint: string | null;
  history: HistoryControl;
}

function StepsSection({ steps }: { steps: StepsControl }) {
  return (
    <div>
      <div className="max-h-48 space-y-2 overflow-y-auto">
        {steps.items.map((step, index) => (
          <div className="flex gap-2" key={step.id}>
            <input
              aria-label={`step ${index + 1}`}
              className={`min-w-0 flex-1 ${INPUT_CLASS}`}
              onChange={(event) => steps.onUpdate(step.id, event.target.value)}
              placeholder={`Step ${index + 1}`}
              value={step.value}
            />
            <button
              className="border border-[var(--color-border-default)] bg-[var(--color-bg-surface)] px-2.5 py-2 text-[var(--color-text-tertiary)] transition hover:text-[var(--color-text-primary)]"
              onClick={() => steps.onRemove(step.id)}
              type="button"
            >
              ✕
            </button>
          </div>
        ))}
      </div>
      <button
        className="mt-2 border border-[var(--color-border-default)] bg-[var(--color-bg-surface)] px-2.5 py-2 font-bold uppercase text-[var(--color-text-secondary)] transition hover:text-[var(--color-text-primary)]"
        onClick={steps.onAdd}
        type="button"
      >
        + Step
      </button>
    </div>
  );
}

function ModeFields({
  mode,
  agent,
  onAgentChange,
  agentAriaLabel,
  submitting,
}: {
  mode: SpawnModalMode;
  agent: AgentName;
  onAgentChange: (next: AgentName) => void;
  agentAriaLabel: string;
  submitting: boolean;
}) {
  if (mode.kind === "spawn") {
    return (
      <>
        <div className="flex flex-wrap gap-2">
          <select
            aria-label="Spawn project"
            className={`flex-1 ${INPUT_CLASS}`}
            disabled={mode.project.disabled || mode.project.options.length === 0}
            onChange={(event) => mode.project.onChange(event.target.value)}
            value={mode.project.value}
          >
            {mode.project.placeholder ? (
              <option disabled value="">
                {mode.project.placeholder}
              </option>
            ) : null}
            {mode.project.options.map((project) => (
              <option key={project.id} value={project.id}>
                {project.label}
              </option>
            ))}
          </select>
          <AgentSelect ariaLabel={agentAriaLabel} onChange={onAgentChange} value={agent} />
          <div className="contents">
            <ModelReasoningField
              submitting={submitting}
              agent={agent}
              ariaLabel="Spawn model"
              carry={mode.model.carry}
              onChange={mode.model.onChange}
              onValidityChange={mode.model.onResolvedChange}
              reasoningLabel="Spawn reasoning"
              reasoningIntent={mode.model.reasoningIntent}
              onReasoningChange={mode.model.onReasoningChange}
              projectReasoningEffort={mode.model.spawnDefaults.reasoningEffort}
              spawnDefaults={mode.model.spawnDefaults}
              value={mode.model.value}
            />
          </div>
          {mode.sessionMode ? (
            <select
              aria-label="Spawn session mode"
              className={`min-w-24 flex-1 ${INPUT_CLASS}`}
              onChange={(event) => mode.sessionMode?.onChange(event.target.value)}
              value={mode.sessionMode.value}
            >
              {mode.sessionMode.options.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          ) : null}
          {mode.auth ? (
            <AuthAccountSelect
              agent={agent}
              onChange={mode.auth.onChange}
              value={mode.auth.value}
            />
          ) : null}
        </div>
        {mode.project.options.length === 0 ? (
          <p className="text-[var(--color-text-tertiary)]">No projects configured yet.</p>
        ) : null}
        <div className="flex flex-wrap gap-2">
          <input
            aria-label="branch name"
            className={`min-w-40 flex-1 ${INPUT_CLASS}`}
            onBlur={mode.branch.onBlur}
            onChange={(event) => mode.branch.onChange(event.target.value)}
            placeholder="Branch name"
            value={mode.branch.value}
          />
          <select
            aria-label="workspace mode"
            className={INPUT_CLASS}
            onChange={(event) => mode.workspaceMode.onChange(event.target.value as WorkspaceMode)}
            value={mode.workspaceMode.value}
          >
            <option value="worktree">Worktree</option>
            <option value="shared">Shared</option>
          </select>
          <label className="flex items-center gap-1.5 border border-[var(--color-border-default)] bg-[var(--color-bg-surface)] px-2.5 py-2 cursor-pointer">
            <input
              aria-label="Plan"
              checked={mode.planMode.value}
              className="accent-[var(--color-accent)]"
              onChange={(event) => mode.planMode.onChange(event.target.checked)}
              type="checkbox"
            />
            <span className="font-bold uppercase text-[var(--color-text-primary)]">Plan</span>
          </label>
          <label className="flex items-center gap-1.5 border border-[var(--color-border-default)] bg-[var(--color-bg-surface)] px-2.5 py-2 cursor-pointer">
            <input
              aria-label="Auto-close session"
              checked={mode.selfDestruct.value}
              className="accent-[var(--color-accent)]"
              onChange={(event) => mode.selfDestruct.onChange(event.target.checked)}
              type="checkbox"
            />
            <span className="font-bold uppercase text-[var(--color-text-primary)]">
              Auto-close session
            </span>
          </label>
        </div>
        {mode.branchNotesSlot}
        {mode.selfDestructSlot}
        {mode.baseBranchSlot}
        <StepsSection steps={mode.steps} />
      </>
    );
  }

  if (mode.kind === "respawn") {
    return (
      <div className="flex flex-wrap gap-2">
        <AgentSelect ariaLabel={agentAriaLabel} onChange={onAgentChange} value={agent} />
        <div className="contents">
          <ModelReasoningField
            submitting={submitting}
            agent={agent}
            ariaLabel="Respawn model"
            carry={mode.model.carry}
            onChange={mode.model.onChange}
            onValidityChange={mode.model.onResolvedChange}
            lifecycle
            reasoningLabel="Respawn reasoning"
            reasoningIntent={mode.model.reasoningIntent}
            onReasoningChange={mode.model.onReasoningChange}
            projectReasoningEffort={mode.model.spawnDefaults.reasoningEffort}
            spawnDefaults={mode.model.spawnDefaults}
            value={mode.model.value}
          />
        </div>
      </div>
    );
  }

  return (
    <>
      <div className="flex flex-wrap gap-2">
        <AgentSelect ariaLabel={agentAriaLabel} onChange={onAgentChange} value={agent} />
        <div className="contents">
          <ModelReasoningField
            submitting={submitting}
            agent={agent}
            ariaLabel={mode.phone ? "Agent model" : "Desk spawn model"}
            carry={mode.model.carry}
            onChange={mode.model.onChange}
            onValidityChange={mode.model.onResolvedChange}
            reasoningLabel={mode.phone ? "Agent reasoning" : "Desk spawn reasoning"}
            reasoningIntent={mode.model.reasoningIntent}
            onReasoningChange={mode.model.onReasoningChange}
            projectReasoningEffort={mode.model.spawnDefaults.reasoningEffort}
            spawnDefaults={mode.model.spawnDefaults}
            value={mode.model.value}
          />
        </div>
      </div>
      <div className="flex gap-2">
        <input
          aria-label="branch name"
          className={`min-w-0 flex-1 ${INPUT_CLASS}`}
          onChange={(event) => mode.branch.onChange(event.target.value)}
          placeholder="Branch name"
          value={mode.branch.value}
        />
        <label className="flex cursor-pointer items-center gap-1.5 border border-[var(--color-border-default)] bg-[var(--color-bg-surface)] px-2.5 py-2">
          <input
            checked={mode.planMode.value}
            className="accent-[var(--color-accent)]"
            onChange={(event) => mode.planMode.onChange(event.target.checked)}
            type="checkbox"
          />
          <span className="font-bold uppercase text-[var(--color-text-primary)]">Plan</span>
        </label>
      </div>
      <StepsSection steps={mode.steps} />
    </>
  );
}

export function SpawnModal({
  mode,
  title,
  onClose,
  canClose,
  onSubmit,
  submitting,
  submitLabel,
  submitBusyAriaLabel,
  submitDisabled,
  showCancel,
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
  onAddFiles,
  onRemoveAttachment,
  voice,
  slashEndpoint,
  history,
}: SpawnModalProps) {
  const showShortcutHints = useShowShortcutHints();
  const noteSlot = mode.kind === "respawn" ? mode.noteSlot : undefined;
  const artifactSlot = mode.kind === "respawn" ? mode.artifactSlot : undefined;
  const phone = mode.kind === "desk" && mode.phone;

  return (
    <div
      aria-labelledby="spawn-modal-title"
      aria-modal="true"
      className="fixed inset-0 z-[60] flex items-center justify-center bg-[var(--color-modal-backdrop)]"
      role="dialog"
      onClick={(event) => {
        if (event.target === event.currentTarget && canClose) onClose();
      }}
    >
      <div
        className={`flex h-[100dvh] max-h-[100dvh] w-screen flex-col overflow-hidden bg-[var(--color-bg-base)] pb-[max(1rem,var(--safe-bottom))] pl-[max(1rem,var(--safe-left))] pr-[max(1rem,var(--safe-right))] pt-[max(1rem,var(--safe-top))] shadow-modal ${phone ? "" : "sm:h-[calc(100dvh-2rem)] sm:max-h-[44rem] sm:w-full sm:max-w-lg sm:border sm:border-[var(--color-border-default)] sm:p-5"}`}
        onKeyDown={(event) => {
          if (isVoiceToggleHotkey(event)) {
            event.preventDefault();
            voice.toggleRecording();
            return;
          }
          if (isPrimarySubmitHotkey(event) && !submitDisabled) {
            event.preventDefault();
            onSubmit();
          }
        }}
      >
        <div className="mb-4 flex shrink-0 items-center justify-between">
          <h2
            className="text-title font-bold uppercase tracking-label text-[var(--color-text-primary)]"
            id="spawn-modal-title"
          >
            {title}
          </h2>
          <IconCloseButton label="Close" onClick={onClose} disabled={!canClose} />
        </div>
        <div
          className="grid min-h-0 flex-1 grid-rows-[minmax(0,auto)_minmax(calc(6em+4rem+2px),1fr)_minmax(0,auto)] gap-3 overflow-hidden"
          data-spawn-modal-body
        >
          <div className="min-h-0 overflow-y-auto overscroll-y-auto" data-spawn-modal-controls>
            <div className="space-y-3">
              {noteSlot}
              <ModeFields
                agent={agent}
                agentAriaLabel={agentAriaLabel}
                mode={mode}
                onAgentChange={onAgentChange}
                submitting={submitting}
              />
            </div>
          </div>
          <FileAttachmentTextarea
            adaptiveHeight
            ariaLabel={promptAriaLabel}
            attachments={attachments}
            clearLabel={clearLabel}
            onAddFiles={onAddFiles}
            onChange={onPromptChange}
            onClear={onPromptClear}
            onRemoveAttachment={onRemoveAttachment}
            placeholder={voicePlaceholder(promptPlaceholder, voice, showShortcutHints)}
            textareaRef={promptRef}
            value={prompt}
            voice={voice}
          />
          <div
            className="min-h-0 space-y-3 overflow-y-auto overscroll-y-auto"
            data-spawn-modal-extras
          >
            {voice.voiceError ? (
              <div className="border border-[var(--color-status-error-border)] bg-[var(--color-status-error-bg)] px-2.5 py-1.5 text-[var(--color-status-error)]">
                {voice.voiceError}
              </div>
            ) : null}
            {artifactSlot}
          </div>
        </div>
        {error ? (
          <div
            className="mt-3 flex shrink-0 items-center gap-2 border border-[var(--color-status-error-border)] bg-[var(--color-status-error-bg)] px-2.5 py-1.5 text-[var(--color-status-error)]"
            role="alert"
          >
            <span className="min-w-0 flex-1 break-words">{error.message}</span>
            {error.action ? (
              <button
                aria-busy={error.action.busy || undefined}
                aria-label={error.action.busy ? error.action.label : undefined}
                className={`${DANGER_BUTTON_CLASS} shrink-0`}
                disabled={submitting}
                onClick={error.action.onClick}
                type="button"
              >
                <BusyContent busy={error.action.busy}>{error.action.label}</BusyContent>
              </button>
            ) : null}
            <IconCloseButton
              disabled={submitting}
              idleTextClass={
                error.dismissInk === "primary" ? "text-[var(--color-text-primary)]" : undefined
              }
              label="Dismiss spawn error"
              onClick={error.onDismiss}
            />
          </div>
        ) : null}
        <div className="mt-3 flex shrink-0 items-center justify-between">
          <span className="text-label text-[var(--color-text-tertiary)]">
            <VoiceStatusHint voice={voice} />
          </span>
          <div className="flex items-center gap-2">
            <SlashSuggestions
              endpoint={slashEndpoint}
              onSelect={(entry) =>
                insertTextAtCursor(promptRef.current, entry.insertText, onPromptChange)
              }
            />
            <InputHistoryButton entries={history.entries} onSelect={history.onSelect} />
            {showCancel ? (
              <button
                className="border border-[var(--color-border-strong)] px-3 py-1.5 font-bold uppercase text-[var(--color-text-primary)] transition hover:bg-[var(--color-hover-overlay)] disabled:cursor-not-allowed disabled:opacity-50"
                disabled={!canClose}
                onClick={onClose}
                type="button"
              >
                Cancel
              </button>
            ) : null}
            <button
              aria-busy={submitting || undefined}
              aria-label={submitting ? submitBusyAriaLabel : undefined}
              className="inline-flex min-w-32 items-center justify-center gap-2 bg-[var(--color-accent)] px-4 py-2 font-bold uppercase text-[var(--color-text-inverse)] transition hover:bg-[var(--color-accent-hover)] disabled:cursor-not-allowed disabled:opacity-50"
              disabled={submitDisabled}
              onClick={onSubmit}
              type="button"
            >
              <BusyContent busy={submitting}>
                <span>{submitLabel}</span>
                {showShortcutHints ? (
                  <span
                    aria-hidden="true"
                    className="whitespace-nowrap font-mono text-label font-medium normal-case tracking-normal"
                  >
                    {PRIMARY_SUBMIT_HINT}
                  </span>
                ) : null}
              </BusyContent>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
