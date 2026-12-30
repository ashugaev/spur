"use client";

import { type ReactNode, useId, useState } from "react";
import { IconCloseButton } from "@/components/IconCloseButton";
import type { FieldControl, SpawnModalMode, ToggleControl } from "@/components/SpawnModal";
import { SpawnVoiceControls } from "@/components/VoiceInput";
import { CheckIcon } from "@/components/icons/CheckIcon";
import { IconSliders } from "@/components/icons/IconSliders";
import { BranchIcon, SessionHeaderIcon } from "@/components/icons/SessionHeaderIcons";
import { CHECKBOX_CLASS, FOCUS_RING_CLASS, INPUT_CLASS } from "@/design/classes";
import type { UseVoiceInput } from "@/hooks/useVoiceInput";

export type SpawnVoiceField = "conditions" | number;

export const SPAWN_ROW_CLASS = `flex min-h-7 w-full items-center gap-2.5 px-3 py-1.5 text-left text-[var(--color-text-secondary)] hover:bg-[var(--color-hover-overlay)] hover:text-[var(--color-text-primary)] max-sm:min-h-11 max-sm:px-4 sm:touch:min-h-10 ${FOCUS_RING_CLASS}`;

const SECTION_LABEL_CLASS =
  "px-3 pb-1 pt-2 text-label font-bold uppercase tracking-label text-[var(--color-text-secondary)] max-sm:px-4";
const TOGGLE_ROW_CLASS = `${SPAWN_ROW_CLASS} cursor-pointer has-checked:bg-[var(--color-hover-overlay)] has-checked:text-[var(--color-text-primary)] has-disabled:cursor-not-allowed has-disabled:opacity-50`;
const FIELDS_CLASS = "mx-3 my-2 max-sm:mx-4";

export function hasActiveSpawnVoice(voice: UseVoiceInput) {
  return voice.recording || Boolean(voice.voiceBusy);
}

export function ownsSpawnVoice(voice: UseVoiceInput) {
  return hasActiveSpawnVoice(voice) || voice.hasRetainedTake;
}

export function appendSpawnTranscript(value: string, transcript: string) {
  return value && !/\s$/.test(value) ? `${value} ${transcript}` : value + transcript;
}

export function ChevronDown({ up = false }: { up?: boolean }) {
  return (
    <SessionHeaderIcon>
      <path d={up ? "m5 15 7-7 7 7" : "m5 9 7 7 7-7"} />
    </SessionHeaderIcon>
  );
}

function ToggleRow({
  label,
  ariaLabel,
  control,
  disabled,
  icon,
}: {
  label: string;
  ariaLabel?: string;
  control: ToggleControl;
  disabled: boolean;
  icon: ReactNode;
}) {
  return (
    <label className={TOGGLE_ROW_CLASS}>
      {icon}
      <span className="flex-1">{label}</span>
      <input
        aria-label={ariaLabel}
        checked={control.value}
        className={`${CHECKBOX_CLASS} max-sm:size-4`}
        disabled={disabled}
        onChange={(event) => control.onChange(event.target.checked)}
        type="checkbox"
      />
    </label>
  );
}

function AutoCloseIcon() {
  return (
    <SessionHeaderIcon>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </SessionHeaderIcon>
  );
}

function TextField({
  label,
  ariaLabel,
  placeholder,
  control,
  disabled,
  branchFocus,
  conflict,
}: {
  label: string;
  ariaLabel: string;
  placeholder?: string;
  control: FieldControl<string>;
  disabled: boolean;
  branchFocus?: boolean;
  conflict?: boolean;
}) {
  return (
    <label className="flex min-w-0 flex-col gap-1 text-label uppercase tracking-label text-[var(--color-text-secondary)]">
      {label}
      <input
        aria-invalid={conflict || undefined}
        aria-label={ariaLabel}
        className={`${INPUT_CLASS} min-w-0 normal-case tracking-normal max-sm:min-h-11 sm:touch:min-h-10 ${conflict ? "[--color-input-border:var(--color-status-error)]" : ""}`}
        data-spawn-autofocus={branchFocus || undefined}
        data-spawn-branch={label === "Branch" ? "" : undefined}
        disabled={disabled}
        onBlur={control.onBlur}
        onChange={(event) => control.onChange(event.target.value)}
        placeholder={placeholder}
        value={control.value}
      />
    </label>
  );
}

function FreeTextField({
  label,
  placeholder,
  control,
  disabled,
  field,
  voice,
  activeField,
  voiceBlocked,
  onVoiceToggle,
}: {
  label: string;
  placeholder: string;
  control: FieldControl<string>;
  disabled: boolean;
  field: SpawnVoiceField;
  voice: UseVoiceInput;
  activeField: SpawnVoiceField | null;
  voiceBlocked: boolean;
  onVoiceToggle: (field: SpawnVoiceField) => void;
}) {
  const isOwner = field === activeField;
  const recording = isOwner && voice.recording;
  const preview = isOwner ? [voice.liveText, voice.partialText].filter(Boolean).join(" ") : "";
  const exposedVoice = isOwner ? voice : { ...voice, recording: false, voiceBusy: null };
  return (
    <div className="relative min-w-0 flex-1">
      <textarea
        aria-label={label}
        className={`${INPUT_CLASS} block w-full resize-none [field-sizing:content] max-h-36 ${recording ? "min-h-16 max-sm:min-h-26 sm:touch:min-h-24" : "min-h-12"} ${voice.canUseVoice ? "pr-12 sm:pr-8 sm:touch:pr-12" : ""}`}
        data-spawn-voice-field={field}
        disabled={disabled}
        onChange={(event) => control.onChange(event.target.value)}
        placeholder={placeholder}
        readOnly={Boolean(preview) || (isOwner && hasActiveSpawnVoice(voice))}
        rows={2}
        value={preview ? appendSpawnTranscript(control.value, preview) : control.value}
      />
      <div className={`absolute right-1 ${recording ? "bottom-1.5" : "top-1"}`}>
        <SpawnVoiceControls
          disabled={disabled || voiceBlocked || (!isOwner && ownsSpawnVoice(voice))}
          size="field"
          voice={{ ...exposedVoice, toggleRecording: () => onVoiceToggle(field) }}
        />
      </div>
    </div>
  );
}

function SessionModeOptions({
  control,
  disabled,
}: {
  control: NonNullable<Extract<SpawnModalMode, { kind: "spawn" }>["sessionMode"]>;
  disabled: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const optionsId = useId();
  const selected = control.options.find((option) => option.value === control.value);
  return (
    <div
      onKeyDown={(event) => {
        if (event.key === "Escape" && expanded) {
          event.preventDefault();
          setExpanded(false);
          document.getElementById(`${optionsId}-trigger`)?.focus();
        }
      }}
    >
      <button
        aria-controls={optionsId}
        aria-expanded={expanded}
        className={SPAWN_ROW_CLASS}
        disabled={disabled}
        id={`${optionsId}-trigger`}
        onClick={() => setExpanded(!expanded)}
        type="button"
      >
        <IconSliders /> Mode <span className="ml-auto truncate">{selected?.label}</span>
        <ChevronDown up={expanded} />
      </button>
      {expanded ? (
        <fieldset
          aria-label="Spawn session mode"
          className="ml-4 border-l border-[var(--color-border-default)]"
          id={optionsId}
        >
          {control.options.map((option) => (
            <label className={TOGGLE_ROW_CLASS} key={option.value}>
              {option.label}
              <input
                checked={option.value === control.value}
                className="ml-auto accent-[var(--color-accent)]"
                disabled={disabled}
                name={optionsId}
                onChange={() => control.onChange(option.value)}
                type="radio"
              />
            </label>
          ))}
        </fieldset>
      ) : null}
    </div>
  );
}

export function SpawnOptions({
  mode,
  disabled,
  hasPrompt,
  branchFocus,
  voice,
  activeField,
  voiceBlocked,
  onVoiceToggle,
}: {
  mode: Exclude<SpawnModalMode, { kind: "respawn" }>;
  disabled: boolean;
  hasPrompt: boolean;
  branchFocus: boolean;
  voice: UseVoiceInput;
  activeField: SpawnVoiceField | null;
  voiceBlocked: boolean;
  onVoiceToggle: (field: SpawnVoiceField) => void;
}) {
  const workspaceGroup = useId();
  const spawn = mode.kind === "spawn" ? mode : null;
  const worktree = spawn?.workspaceMode.value === "worktree";
  const isTypedOptions = !mode.planMode.value && hasPrompt;
  const lockVoiceField = ownsSpawnVoice(voice);
  const freeText = { voice, activeField, voiceBlocked, onVoiceToggle };

  return (
    <div className="py-1">
      <ToggleRow
        ariaLabel="Plan"
        control={mode.planMode}
        disabled={disabled || (typeof activeField === "number" && lockVoiceField)}
        icon={
          <SessionHeaderIcon>
            <path d="M6 4h12v16H6zM9 8h6m-6 4h6m-6 4h4" />
          </SessionHeaderIcon>
        }
        label="Plan first"
      />
      {spawn ? (
        <>
          <ToggleRow
            ariaLabel="Auto-close session"
            control={spawn.selfDestruct}
            disabled={disabled || (activeField === "conditions" && lockVoiceField)}
            icon={<AutoCloseIcon />}
            label="Auto-close"
          />
          {spawn.selfDestruct.value && spawn.conditions ? (
            <div className={FIELDS_CLASS}>
              <FreeTextField
                {...freeText}
                control={spawn.conditions}
                disabled={disabled}
                field="conditions"
                label="Auto-close conditions"
                placeholder="Leave empty to close when task objectives are done"
              />
            </div>
          ) : null}
          <div className="my-1 border-t border-[var(--color-border-subtle)]" />
          <fieldset aria-label="Workspace mode">
            <legend className={SECTION_LABEL_CLASS}>Workspace</legend>
            {(["worktree", "shared"] as const).map((workspace) => {
              const selected = workspace === spawn.workspaceMode.value;
              return (
                <label
                  className={`${SPAWN_ROW_CLASS} relative cursor-pointer focus-within:outline-[var(--color-accent)] ${selected ? "bg-[var(--color-hover-overlay)] text-[var(--color-text-primary)]" : ""}`}
                  key={workspace}
                >
                  <input
                    aria-label={workspace === "worktree" ? "Worktree" : "Shared"}
                    checked={selected}
                    className="peer sr-only"
                    disabled={disabled}
                    name={workspaceGroup}
                    onChange={() => spawn.workspaceMode.onChange(workspace)}
                    onClick={selected ? () => spawn.workspaceMode.onChange(workspace) : undefined}
                    type="radio"
                  />
                  {workspace === "worktree" ? (
                    <BranchIcon />
                  ) : (
                    <SessionHeaderIcon>
                      <path d="M3 6h6l2 3h10v10H3z" />
                    </SessionHeaderIcon>
                  )}
                  <span className="flex-1 peer-focus-visible:underline">
                    {workspace === "worktree" ? "Worktree" : "Shared"}
                  </span>
                  {selected ? <CheckIcon className="size-3.5" /> : null}
                </label>
              );
            })}
          </fieldset>
          {!worktree ? (
            <p className="mx-3 my-1 text-meta text-[var(--color-status-attention)]">
              Edits land in the live project checkout.
            </p>
          ) : null}
        </>
      ) : null}
      <div
        className={`${FIELDS_CLASS} grid gap-2 ${worktree && spawn?.baseBranch ? "grid-cols-2" : ""}`}
      >
        <TextField
          ariaLabel="branch name"
          branchFocus={branchFocus}
          conflict={spawn?.branchConflict}
          control={mode.branch}
          disabled={disabled}
          label="Branch"
          placeholder="Auto branch"
        />
        {worktree && spawn?.baseBranch ? (
          <TextField
            ariaLabel="Base branch"
            control={spawn.baseBranch}
            disabled={disabled}
            label="From"
            placeholder="Base branch"
          />
        ) : null}
        {spawn?.branchNotesSlot ? (
          <div className="col-span-full text-meta">{spawn.branchNotesSlot}</div>
        ) : null}
      </div>
      {spawn?.sessionMode ? (
        <SessionModeOptions control={spawn.sessionMode} disabled={disabled} />
      ) : null}
      <div className="my-1 border-t border-[var(--color-border-subtle)]" />
      <div className={SECTION_LABEL_CLASS}>Follow-up prompts</div>
      <div className={FIELDS_CLASS}>
        {!isTypedOptions ? (
          <p className="mb-2 text-meta text-[var(--color-text-secondary)]">
            {mode.planMode.value ? "Unavailable with Plan first." : "Add a task to use follow-ups."}
          </p>
        ) : null}
        <div className="max-h-48 space-y-1.5 overflow-y-auto overscroll-contain">
          {mode.steps.items.map((step, index) => (
            <div className="flex items-start gap-1.5" key={step.id}>
              <FreeTextField
                {...freeText}
                control={{
                  value: step.value,
                  onChange: (next) => mode.steps.onUpdate(step.id, next),
                }}
                disabled={disabled || !isTypedOptions}
                field={step.id}
                label={`Step ${index + 1}`}
                placeholder={`Follow-up ${index + 1}`}
              />
              <IconCloseButton
                disabled={
                  disabled || !isTypedOptions || (activeField === step.id && lockVoiceField)
                }
                label={`Remove step ${index + 1}`}
                onClick={() => mode.steps.onRemove(step.id)}
                sizeClass="size-8 max-sm:size-11"
              />
            </div>
          ))}
        </div>
        <button
          className={`${FOCUS_RING_CLASS} mt-1 inline-flex min-h-7 items-center gap-1.5 text-[var(--color-text-secondary)] enabled:hover:text-[var(--color-text-primary)] disabled:opacity-50 max-sm:min-h-11 sm:touch:min-h-10`}
          disabled={disabled || !isTypedOptions}
          onClick={mode.steps.onAdd}
          type="button"
        >
          <SessionHeaderIcon>
            <path d="M12 5v14M5 12h14" />
          </SessionHeaderIcon>{" "}
          Add follow-up
        </button>
      </div>
    </div>
  );
}
