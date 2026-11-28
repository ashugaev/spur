"use client";

import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { AgentSelect } from "@/components/AgentSelect";
import { AuthAccountSelect } from "@/components/AuthAccountSelect";
import { BusyContent } from "@/components/BusyContent";
import { ModelReasoningField } from "@/components/ModelReasoningField";
import { FileAttachmentTextarea } from "@/components/FileAttachmentTextarea";
import { FormError } from "@/components/FormError";
import { IconCloseButton } from "@/components/IconCloseButton";
import { CloseIcon } from "@/components/icons/CloseIcon";
import { SlidersIcon } from "@/components/icons/SlidersIcon";
import { InputHistoryButton } from "@/components/InputHistory";
import { SlashSuggestions } from "@/components/SlashSuggestions";
import { VoiceStatusHint, voicePlaceholder } from "@/components/VoiceInput";
import {
  CHECKBOX_CLASS,
  FOCUS_RING_CLASS,
  ICON_BUTTON_CLASS,
  INPUT_CLASS,
  PRIMARY_BUTTON_CLASS,
  SECONDARY_BUTTON_CLASS,
} from "@/design/classes";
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

export interface ModelFieldControl extends FieldControl<string | null> {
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
      auth?: FieldControl<string | null>;
      branch: FieldControl<string>;
      workspaceMode: FieldControl<WorkspaceMode>;
      planMode: ToggleControl;
      selfDestruct: ToggleControl;
      steps: StepsControl;
      branchNotesSlot?: ReactNode;
      workspaceNotesSlot?: ReactNode;
      branchInvalid?: boolean;
      branchDescriptionId?: string;
      initialSettingsOpen?: boolean;
      settingsError?: string | null;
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
      model: ModelFieldControl;
      branch: FieldControl<string>;
      planMode: ToggleControl;
      steps: StepsControl;
    };

interface SpawnModalProps {
  mode: SpawnModalMode;
  title: string;
  onClose: () => void;
  canClose: boolean;
  onSubmit: () => void;
  submitting: boolean;
  submitLabel: string;
  submitBusyAriaLabel: string;
  submitDisabled: boolean;
  showCancel: boolean;
  error?: { message: string; onDismiss: () => void };
  agent: AgentName;
  onAgentChange: (next: AgentName) => void;
  agentAriaLabel: string;
  prompt: string;
  onPromptChange: (next: string) => void;
  promptRef: RefObject<HTMLTextAreaElement | null>;
  promptPlaceholder: string;
  promptAriaLabel?: string;
  clearLabel: string;
  attachments: FileAttachment[];
  onAddFiles: (files: FileList | File[] | null) => void;
  onRemoveAttachment: (index: number) => void;
  voice: UseVoiceInput;
  slashEndpoint: string | null;
  history: HistoryControl;
}

function StepsSection({ steps }: { steps: StepsControl }) {
  return (
    <div className="space-y-2">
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
              aria-label={`Remove step ${index + 1}`}
              className={`${ICON_BUTTON_CLASS} h-10 w-10 text-[var(--color-text-secondary)]`}
              onClick={() => steps.onRemove(step.id)}
              title={`Remove step ${index + 1}`}
              type="button"
            >
              <CloseIcon />
            </button>
          </div>
        ))}
      </div>
      <button
        className={`${SECONDARY_BUTTON_CLASS} inline-flex items-center gap-2 px-2.5 py-2`}
        onClick={steps.onAdd}
        type="button"
      >
        <svg
          aria-hidden="true"
          className="h-4 w-4"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          viewBox="0 0 16 16"
        >
          <path d="M8 3v10M3 8h10" />
        </svg>
        Add step
      </button>
    </div>
  );
}

function Toggle({
  control,
  label,
  ariaLabel = label,
}: {
  control: ToggleControl;
  label: string;
  ariaLabel?: string;
}) {
  return (
    <label className="flex min-h-11 cursor-pointer items-center gap-2 py-2 sm:min-h-10 xl:min-h-8">
      <input
        aria-label={ariaLabel}
        checked={control.value}
        className={CHECKBOX_CLASS}
        onChange={(event) => control.onChange(event.target.checked)}
        type="checkbox"
      />
      <span className="font-bold uppercase text-[var(--color-text-primary)]">{label}</span>
    </label>
  );
}

function AdvancedFields({
  mode,
  agent,
}: {
  mode: Exclude<SpawnModalMode, { kind: "respawn" }>;
  agent: AgentName;
}) {
  return (
    <div className="space-y-3" data-spawn-modal-controls>
      {mode.kind === "spawn" && (mode.sessionMode || mode.auth) ? (
        <div className="hidden space-y-2 has-[select]:block">
          <div className="text-label font-bold uppercase tracking-label text-[var(--color-text-secondary)]">
            Session
          </div>
          <div className="grid min-w-0 grid-cols-2 gap-2 [&>label:only-child]:col-span-2">
            {mode.sessionMode ? (
              <label className="flex min-w-0 flex-col gap-1 text-label text-[var(--color-text-secondary)]">
                <span className="font-bold uppercase">Mode</span>
                <select
                  aria-label="Spawn session mode"
                  className={`min-w-0 w-full ${INPUT_CLASS}`}
                  onChange={(event) => mode.sessionMode?.onChange(event.target.value)}
                  value={mode.sessionMode.value}
                >
                  {mode.sessionMode.options.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            {mode.auth ? (
              <AuthAccountSelect
                agent={agent}
                onChange={mode.auth.onChange}
                value={mode.auth.value}
              />
            ) : null}
          </div>
        </div>
      ) : null}
      <div className="text-label font-bold uppercase tracking-label text-[var(--color-text-secondary)]">
        Workspace
      </div>
      <div
        className={`grid min-w-0 gap-2 ${mode.kind === "spawn" ? "grid-cols-2" : "grid-cols-1"}`}
      >
        <div className="min-w-0 space-y-2">
          <label className="flex min-w-0 flex-col gap-1 text-label text-[var(--color-text-secondary)]">
            <span className="font-bold uppercase">Branch</span>
            <input
              aria-label="branch name"
              aria-invalid={mode.kind === "spawn" ? mode.branchInvalid || undefined : undefined}
              aria-describedby={mode.kind === "spawn" ? mode.branchDescriptionId : undefined}
              className={`w-full min-w-0 ${INPUT_CLASS}`}
              onBlur={mode.branch.onBlur}
              onChange={(event) => mode.branch.onChange(event.target.value)}
              placeholder="Branch name"
              value={mode.branch.value}
            />
          </label>
          {mode.kind === "spawn" ? mode.branchNotesSlot : null}
        </div>
        {mode.kind === "spawn" ? (
          <div className="min-w-0 space-y-2">
            <label className="flex min-w-0 flex-col gap-1 text-label text-[var(--color-text-secondary)]">
              <span className="font-bold uppercase">Workspace</span>
              <select
                aria-label="workspace mode"
                className={`w-full ${INPUT_CLASS}`}
                onChange={(event) =>
                  mode.workspaceMode.onChange(event.target.value as WorkspaceMode)
                }
                value={mode.workspaceMode.value}
              >
                <option value="worktree">Worktree</option>
                <option value="shared">Shared</option>
              </select>
            </label>
            {mode.workspaceNotesSlot}
          </div>
        ) : null}
      </div>
      {mode.kind === "spawn" ? mode.baseBranchSlot : null}
      <div className="flex flex-wrap gap-x-6">
        <Toggle control={mode.planMode} label="Plan" />
        {mode.kind === "spawn" ? (
          <Toggle control={mode.selfDestruct} label="Auto-close" ariaLabel="Auto-close session" />
        ) : null}
      </div>
      {mode.kind === "spawn" ? mode.selfDestructSlot : null}
      <StepsSection steps={mode.steps} />
    </div>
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
  const settingsId = useId();
  const [settingsOpen, setSettingsOpen] = useState(() =>
    mode.kind === "spawn"
      ? Boolean(mode.initialSettingsOpen || mode.planMode.value || mode.steps.items.length)
      : mode.kind === "desk" && (mode.planMode.value || mode.steps.items.length > 0),
  );
  const settingsError = mode.kind === "spawn" ? mode.settingsError : null;
  const previousError = useRef<string | null | undefined>(null);
  useEffect(() => {
    if (settingsError && settingsError !== previousError.current) setSettingsOpen(true);
    previousError.current = settingsError;
  }, [settingsError]);
  const summary =
    mode.kind === "spawn"
      ? [
          mode.workspaceMode.value === "worktree" ? "Worktree" : "Shared",
          mode.sessionMode?.options.find((option) => option.value === mode.sessionMode?.value)
            ?.label,
          mode.selfDestruct.value ? "Auto-close" : null,
        ]
          .filter(Boolean)
          .join(" · ")
      : mode.kind === "desk"
        ? mode.branch.value
        : "";
  const modelLabel =
    mode.kind === "respawn" ? "Respawn" : mode.kind === "desk" ? "Desk spawn" : "Spawn";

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
        className="flex h-[100dvh] max-h-[100dvh] w-screen flex-col overflow-hidden bg-[var(--color-bg-base)] pb-[max(1rem,var(--safe-bottom))] pl-[max(1rem,var(--safe-left))] pr-[max(1rem,var(--safe-right))] pt-[max(1rem,var(--safe-top))] shadow-modal sm:h-auto sm:max-h-[calc(100dvh-4rem)] sm:w-full sm:max-w-[37.5rem] sm:border sm:border-[var(--color-border-default)] sm:p-5 [&_button]:min-h-11 [&_button]:min-w-11 [&_select]:min-h-11 [&_input:not([type=checkbox])]:min-h-11 sm:[&_button]:min-h-10 sm:[&_button]:min-w-10 sm:[&_select]:min-h-10 sm:[&_input:not([type=checkbox])]:min-h-10 xl:[&_button]:min-h-8 xl:[&_button]:min-w-8 xl:[&_select]:min-h-8 xl:[&_input:not([type=checkbox])]:min-h-8"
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
          className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-y-auto"
          data-spawn-modal-body
        >
          <div className="flex shrink-0 gap-2">
            {mode.kind === "spawn" ? (
              <select
                aria-label="Spawn project"
                className={`min-w-0 flex-1 ${INPUT_CLASS}`}
                disabled={mode.project.options.length === 0}
                onChange={(event) => mode.project.onChange(event.target.value)}
                value={mode.project.value}
              >
                {mode.project.options.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.label}
                  </option>
                ))}
              </select>
            ) : null}
            <AgentSelect ariaLabel={agentAriaLabel} onChange={onAgentChange} value={agent} />
          </div>
          {mode.kind === "spawn" && mode.project.options.length === 0 ? (
            <p className="text-[var(--color-text-secondary)]">No projects configured yet.</p>
          ) : null}
          {mode.kind === "respawn" ? mode.noteSlot : null}
          <FileAttachmentTextarea
            adaptiveHeight
            ariaLabel={promptAriaLabel}
            attachments={attachments}
            clearLabel={clearLabel}
            onAddFiles={onAddFiles}
            onChange={onPromptChange}
            onRemoveAttachment={onRemoveAttachment}
            placeholder={voicePlaceholder(promptPlaceholder, voice)}
            textareaRef={promptRef}
            value={prompt}
            voice={voice}
            toolbar={
              <>
                <SlashSuggestions
                  endpoint={slashEndpoint}
                  onSelect={(entry) =>
                    insertTextAtCursor(promptRef.current, entry.insertText, onPromptChange)
                  }
                />
                <InputHistoryButton entries={history.entries} onSelect={history.onSelect} />
              </>
            }
          />
          <div className="flex shrink-0 flex-wrap gap-2" data-spawn-modal-model>
            <ModelReasoningField
              submitting={submitting}
              agent={agent}
              ariaLabel={`${modelLabel} model`}
              carry={mode.model.carry}
              onChange={mode.model.onChange}
              onValidityChange={mode.model.onResolvedChange}
              lifecycle={mode.kind === "respawn"}
              reasoningLabel={`${modelLabel} reasoning`}
              reasoningIntent={mode.model.reasoningIntent}
              onReasoningChange={mode.model.onReasoningChange}
              projectReasoningEffort={mode.model.spawnDefaults.reasoningEffort}
              spawnDefaults={mode.model.spawnDefaults}
              value={mode.model.value}
            />
          </div>
          <div className="shrink-0 space-y-3" data-spawn-modal-extras>
            {voice.voiceError ? <FormError>{voice.voiceError}</FormError> : null}
            {mode.kind === "respawn" ? mode.artifactSlot : null}
          </div>
          {mode.kind !== "respawn" ? (
            <div className="shrink-0 border-t border-[var(--color-border-default)]">
              <button
                aria-controls={settingsId}
                aria-expanded={settingsOpen}
                className={`flex w-full items-center gap-2 py-3 text-left text-[var(--color-text-secondary)] ${FOCUS_RING_CLASS}`}
                onClick={() => setSettingsOpen((open) => !open)}
                type="button"
              >
                <SlidersIcon />
                <span className="font-bold uppercase tracking-label">Settings</span>
                <span className="ml-auto min-w-0 truncate text-label">{summary}</span>
                <svg
                  aria-hidden="true"
                  className={`h-3 w-3 shrink-0 ${settingsOpen ? "rotate-180" : ""}`}
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  viewBox="0 0 16 16"
                >
                  <path d="m4 6 4 4 4-4" />
                </svg>
              </button>
              <div hidden={!settingsOpen} id={settingsId}>
                <AdvancedFields mode={mode} agent={agent} />
              </div>
            </div>
          ) : null}
        </div>
        {error ? (
          <div className="mt-3 shrink-0">
            <FormError
              actions={<IconCloseButton label="Dismiss spawn error" onClick={error.onDismiss} />}
            >
              {error.message}
            </FormError>
          </div>
        ) : null}
        <div className="mt-3 flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-[var(--color-border-default)] pt-3 sm:flex-nowrap">
          <span className="min-w-0 text-label text-[var(--color-text-secondary)]">
            <VoiceStatusHint voice={voice} />
          </span>
          <div className="flex w-full items-center gap-2 sm:w-auto">
            {showCancel ? (
              <button
                className={`${SECONDARY_BUTTON_CLASS} px-3 py-2`}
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
              className={`${PRIMARY_BUTTON_CLASS} inline-flex min-w-32 flex-1 items-center justify-center gap-2 px-4 py-2 sm:flex-none`}
              disabled={submitDisabled}
              onClick={onSubmit}
              type="button"
            >
              <BusyContent busy={submitting}>
                <span>{submitLabel}</span>
                <span
                  aria-hidden="true"
                  className="hidden whitespace-nowrap font-mono text-label font-medium normal-case tracking-normal sm:inline"
                >
                  {PRIMARY_SUBMIT_HINT}
                </span>
              </BusyContent>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
