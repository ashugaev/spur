"use client";

import { useEffect, type FormEvent, type ReactNode } from "react";
import { AgentSelect } from "@/components/AgentSelect";
import { BusyContent } from "@/components/BusyContent";
import { VoiceButton, VoiceControls, VoiceStatusHint } from "@/components/VoiceInput";
import { Spinner } from "@/components/icons/Spinner";
import {
  CHECKBOX_CLASS,
  DANGER_BUTTON_CLASS,
  FOCUS_RING_CLASS,
  INPUT_CLASS,
  PRIMARY_BUTTON_CLASS,
  SECONDARY_BUTTON_CLASS,
} from "@/design/classes";
import { useVoiceInput } from "@/hooks/useVoiceInput";
import type {
  AgentDefinitionInput,
  OnDoneRule,
  TaskStatusChoice,
} from "@/lib/agent-definitions-client";
import { AGENT_BRAND_NAMES } from "@/lib/agents";
import { isVoiceToggleHotkey } from "@/lib/submit-hotkeys";

export const AGENT_DEFINITION_TOUCH = "max-[1199px]:min-h-10 max-sm:min-h-11";
const ACTION_HIT_AREA =
  "max-[1199px]:after:absolute max-[1199px]:after:left-1/2 max-[1199px]:after:top-1/2 max-[1199px]:after:size-10 max-[1199px]:after:-translate-x-1/2 max-[1199px]:after:-translate-y-1/2 max-sm:after:size-11";
const ACTION_BOX = `relative inline-flex items-center justify-center gap-1.5 ${ACTION_HIT_AREA}`;
export const AGENT_DEFINITION_ACTION = `${ACTION_BOX} min-h-7`;
const FIELD_CLASS = `${INPUT_CLASS} ${AGENT_DEFINITION_TOUCH} min-h-[34px] w-full min-w-0 py-1.5 disabled:cursor-not-allowed disabled:opacity-50`;
const LABEL_CLASS =
  "text-label font-bold uppercase tracking-caps text-[var(--color-text-secondary)]";
const HINT_CLASS = "text-meta text-[var(--color-text-secondary)]";
const INVALID_CLASS = "aria-invalid:border-[var(--color-status-error)]";

export type AgentDraftValues = Omit<AgentDefinitionInput, "maxCopies" | "model" | "mode"> & {
  id: string;
  model: string;
  mode: string;
  maxCopies: string;
};

type Field = "id" | "name" | "model" | "mode" | "maxCopies" | "prompt" | "onDone";
export type DraftIssue =
  | { field: Exclude<Field, "onDone">; message: string }
  | { field: "onDone"; message: string; rule: number; invalid: keyof OnDoneRule | "both" };

export function validateAgentDraft(
  draft: AgentDraftValues,
  statuses: readonly TaskStatusChoice[],
): DraftIssue | undefined {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(draft.id)) {
    return { field: "id", message: "Enter 1–64 letters, numbers, underscores or hyphens." };
  }
  if (!draft.name.trim() || draft.name.length > 64) {
    return { field: "name", message: "Enter a name with 1–64 characters." };
  }
  if (draft.model.length > 128 || /\s/.test(draft.model)) {
    return { field: "model", message: "Enter up to 128 characters without whitespace." };
  }
  if (draft.mode.length > 64) {
    return { field: "mode", message: "Enter up to 64 characters." };
  }
  const maxCopies = Number(draft.maxCopies);
  if (!Number.isInteger(maxCopies) || maxCopies < 1 || maxCopies > 50) {
    return { field: "maxCopies", message: "Enter a whole number from 1 to 50." };
  }
  if (draft.prompt.length < 1 || draft.prompt.length > 20_000) {
    return { field: "prompt", message: "Enter a prompt with 1–20,000 characters." };
  }
  const known = new Set(statuses.map((status) => status.id));
  const sources = new Set<string>();
  for (const [rule, { from, to }] of draft.onDone.entries()) {
    const knownFrom = known.has(from);
    const knownTo = known.has(to);
    if (!knownFrom || !knownTo) {
      return {
        field: "onDone",
        rule,
        invalid: knownFrom ? "to" : knownTo ? "from" : "both",
        message: "Choose two statuses from this project.",
      };
    }
    if (from === to) {
      return {
        field: "onDone",
        rule,
        invalid: "to",
        message: "Choose a different destination status.",
      };
    }
    if (sources.has(from)) {
      return { field: "onDone", rule, invalid: "from", message: "Use each starting status once." };
    }
    sources.add(from);
  }
}

function FieldError({ issue, field }: { issue?: DraftIssue; field: Field }) {
  if (issue?.field !== field) return null;
  return (
    <p role="alert" id={`agent-error-${field}`} className="text-[var(--color-status-error)]">
      {issue.message}
    </p>
  );
}

function invalidProps(issue: DraftIssue | undefined, field: Field) {
  const invalid = issue?.field === field;
  return {
    "aria-invalid": invalid || undefined,
    "aria-describedby": invalid ? `agent-error-${field}` : undefined,
  };
}

function AgentVoiceField({
  field,
  draftKey,
  value,
  issue,
  onChange,
  onVoice,
  disabled,
}: {
  field: "name" | "prompt";
  draftKey: string;
  value: string;
  issue?: DraftIssue;
  onChange: (value: string) => void;
  onVoice: (text: string) => void;
  disabled: boolean;
}) {
  const voice = useVoiceInput({
    contextKey: `task-agent:${field}:${draftKey}`,
    onTranscribed: onVoice,
  });
  const { discardRetainedTake } = voice;
  // A new draft gets a new context, so its old failed take has no future owner.
  useEffect(() => () => void discardRetainedTake(), [discardRetainedTake]);

  const prompt = field === "prompt";
  const label = prompt ? "Prompt" : "Name";
  const common = {
    ...invalidProps(issue, field),
    id: `agent-${field}`,
    value,
    className: `${FIELD_CLASS} ${INVALID_CLASS} ${voice.canUseVoice ? "pr-14" : ""}`,
    onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      onChange(event.target.value),
  };
  return (
    <div className={prompt ? "space-y-1 sm:col-span-2" : "space-y-1"}>
      <label className={LABEL_CLASS} htmlFor={common.id}>
        {label}
      </label>
      <div
        className="relative"
        role="group"
        aria-label={`${label} input`}
        onKeyDown={(event) => {
          if (!disabled && voice.canUseVoice && isVoiceToggleHotkey(event)) {
            event.preventDefault();
            voice.toggleRecording();
          }
        }}
      >
        {prompt ? (
          <textarea
            {...common}
            aria-describedby={common["aria-describedby"] ?? "agent-prompt-variables"}
            className={`${common.className} min-h-[122px] resize-y align-top max-sm:min-h-[132px]`}
            maxLength={20_000}
            placeholder="Instructions for the agent"
          />
        ) : (
          <input {...common} maxLength={64} placeholder="Code reviewer" />
        )}
        {!voice.hasRetainedTake ? (
          <VoiceButton
            voice={voice}
            className={`absolute right-1 top-1 inline-flex h-7 w-7 items-center justify-center border border-[var(--color-border-default)] bg-[var(--color-bg-elevated)] ${FOCUS_RING_CLASS} ${ACTION_HIT_AREA} max-sm:right-2 max-sm:top-2`}
          />
        ) : null}
      </div>
      {voice.hasRetainedTake ? <VoiceControls voice={voice} groupClassName="flex gap-1" /> : null}
      {voice.voiceError ? (
        <p role="alert" className="text-[var(--color-status-error)]">
          {voice.voiceError}
        </p>
      ) : null}
      <div className={HINT_CLASS}>
        <VoiceStatusHint voice={voice} />
      </div>
      <FieldError issue={issue} field={field} />
      {prompt ? (
        <p id="agent-prompt-variables" className={`${HINT_CLASS} [overflow-wrap:anywhere]`}>
          {"Variables: {{project}}, {{taskId}}, {{taskTitle}}, {{taskStatus}}, {{taskDescription}}"}
        </p>
      ) : null}
    </div>
  );
}

function StatusSelect({
  label,
  value,
  statuses,
  invalid,
  onChange,
}: {
  label: "From" | "To";
  value: string;
  statuses: readonly TaskStatusChoice[];
  invalid: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <label className="min-w-0 space-y-1">
      <span className={LABEL_CLASS}>{label}</span>
      <select
        value={value}
        onChange={(event) => onChange(event.target.value)}
        aria-invalid={invalid || undefined}
        aria-describedby={invalid ? "agent-error-onDone" : undefined}
        className={`${FIELD_CLASS} ${INVALID_CLASS}`}
      >
        <option value="">Choose status</option>
        {value && !statuses.some(({ id }) => value === id) ? (
          <option value={value}>{value} (unavailable)</option>
        ) : null}
        {statuses.map(({ id, name }) => (
          <option key={id} value={id}>
            {name}
          </option>
        ))}
      </select>
    </label>
  );
}

export function AgentDefinitionEditor({
  draftKey,
  values,
  existing,
  issue,
  locked,
  reviewing,
  pending,
  deleting,
  statuses,
  statusState,
  notice,
  onChange,
  onVoice,
  onRetryStatuses,
  onBack,
  onDelete,
  onSave,
}: {
  draftKey: string;
  values: AgentDraftValues;
  existing: boolean;
  issue?: DraftIssue;
  locked: boolean;
  reviewing: boolean;
  pending: boolean;
  deleting: boolean;
  statuses: readonly TaskStatusChoice[];
  statusState: "ready" | "loading" | "error";
  notice: ReactNode;
  onChange: (values: AgentDraftValues) => void;
  onVoice: (field: "name" | "prompt", text: string) => void;
  onRetryStatuses: () => void;
  onBack: () => void;
  onDelete: () => void;
  onSave: (event: FormEvent<HTMLFormElement>) => void;
}) {
  const statusNameCounts = new Map<string, number>();
  for (const { name } of statuses) {
    statusNameCounts.set(name, (statusNameCounts.get(name) ?? 0) + 1);
  }
  const statusOptions = statuses.map(({ id, name }) => ({
    id,
    name: (statusNameCounts.get(name) ?? 0) > 1 ? `${name} (${id})` : name,
  }));
  const ruleIssue = issue?.field === "onDone" ? issue : undefined;
  const statusesLoading = statusState === "loading";

  function update<K extends keyof AgentDraftValues>(field: K, value: AgentDraftValues[K]) {
    onChange({ ...values, [field]: value });
  }
  function updateRule(index: number, field: keyof OnDoneRule, value: string) {
    update(
      "onDone",
      values.onDone.map((rule, current) =>
        current === index ? { ...rule, [field]: value } : rule,
      ),
    );
  }

  return (
    <section
      aria-label="Definition editor"
      className="min-w-0 border border-[var(--color-border-default)] bg-[var(--color-bg-surface)]"
    >
      <div className="flex min-h-11 items-center justify-between gap-2 border-b border-[var(--color-border-default)] px-2.5 py-2 sm:px-4">
        <h2 className="font-bold uppercase">
          {reviewing ? "Latest definition" : existing ? "Edit definition" : "New definition"}
        </h2>
        <button
          type="button"
          className={`${SECONDARY_BUTTON_CLASS} ${AGENT_DEFINITION_ACTION} min-[1200px]:hidden`}
          onClick={onBack}
          disabled={pending}
        >
          <span aria-hidden="true">←</span>Definitions
        </button>
      </div>
      <form aria-busy={pending} noValidate onSubmit={onSave}>
        {notice}
        <fieldset disabled={locked} className="min-w-0 px-2.5 pt-3.5 sm:px-4">
          <div className="grid grid-cols-1 gap-x-4 gap-y-2.5 sm:grid-cols-2">
            <label className="min-w-0 space-y-1">
              <span className={LABEL_CLASS}>Definition ID</span>
              <input
                {...invalidProps(issue, "id")}
                className={`${FIELD_CLASS} ${INVALID_CLASS} read-only:bg-[var(--color-bg-elevated)]`}
                value={values.id}
                maxLength={64}
                placeholder="code-reviewer"
                readOnly={existing}
                onChange={(event) => update("id", event.target.value)}
              />
              <FieldError issue={issue} field="id" />
            </label>
            <AgentVoiceField
              field="name"
              draftKey={draftKey}
              issue={issue}
              value={values.name}
              onChange={(value) => update("name", value)}
              onVoice={(text) => onVoice("name", text)}
              disabled={locked}
            />
            <label className="min-w-0 space-y-1">
              <span className={LABEL_CLASS}>Runtime</span>
              <AgentSelect
                ariaLabel="Runtime"
                value={values.runtime}
                onChange={(value) => update("runtime", value)}
                className={FIELD_CLASS}
                formatLabel={(runtime) => AGENT_BRAND_NAMES[runtime]}
              />
            </label>
            <label className="min-w-0 space-y-1">
              <span className={LABEL_CLASS}>Model (optional)</span>
              <input
                {...invalidProps(issue, "model")}
                className={`${FIELD_CLASS} ${INVALID_CLASS}`}
                value={values.model}
                maxLength={128}
                placeholder="Use default"
                onChange={(event) => update("model", event.target.value)}
              />
              <FieldError issue={issue} field="model" />
            </label>
            <label className="min-w-0 space-y-1">
              <span className={LABEL_CLASS}>Mode (optional)</span>
              <input
                {...invalidProps(issue, "mode")}
                className={`${FIELD_CLASS} ${INVALID_CLASS}`}
                value={values.mode}
                maxLength={64}
                placeholder="Use default"
                onChange={(event) => update("mode", event.target.value)}
              />
              <FieldError issue={issue} field="mode" />
            </label>
            <div className="flex min-w-0 flex-wrap items-end gap-x-4">
              <label className="w-28 space-y-1">
                <span className={LABEL_CLASS}>Max copies</span>
                <input
                  {...invalidProps(issue, "maxCopies")}
                  className={`${FIELD_CLASS} ${INVALID_CLASS}`}
                  type="number"
                  min={1}
                  max={50}
                  value={values.maxCopies}
                  onChange={(event) => update("maxCopies", event.target.value)}
                />
              </label>
              <label className={`flex min-h-[34px] items-center gap-1.5 ${AGENT_DEFINITION_TOUCH}`}>
                <input
                  type="checkbox"
                  className={CHECKBOX_CLASS}
                  checked={values.readOnly}
                  onChange={(event) => update("readOnly", event.target.checked)}
                />
                <span className={LABEL_CLASS}>Read-only</span>
              </label>
              <FieldError issue={issue} field="maxCopies" />
            </div>
            <AgentVoiceField
              field="prompt"
              draftKey={draftKey}
              issue={issue}
              value={values.prompt}
              onChange={(value) => update("prompt", value)}
              onVoice={(text) => onVoice("prompt", text)}
              disabled={locked}
            />
          </div>
        </fieldset>
        <fieldset
          disabled={locked}
          className="mx-2.5 mt-4 min-w-0 space-y-2 border-t border-[var(--color-border-default)] pb-3 pt-2 sm:mx-4"
        >
          <legend className="pr-2 text-label font-bold uppercase tracking-caps">On done</legend>
          <p className={HINT_CLASS}>
            Move the task on completion if its status still matches the starting status.
          </p>
          {statusesLoading ? (
            <span aria-busy="true" aria-label="Loading project statuses" role="status">
              <Spinner className="h-3 w-3" strokeWidth={1.5} />
            </span>
          ) : null}
          {statusState === "error" ? (
            <div className="flex flex-wrap items-center gap-2">
              <p role="alert" className="text-[var(--color-status-error)]">
                Could not load project statuses.
              </p>
              <button
                type="button"
                className={`${SECONDARY_BUTTON_CLASS} ${AGENT_DEFINITION_ACTION}`}
                onClick={onRetryStatuses}
              >
                Retry statuses
              </button>
            </div>
          ) : null}
          {values.onDone.map((rule, index) => (
            <div
              key={index}
              className="grid min-w-0 grid-cols-2 items-end gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]"
            >
              <StatusSelect
                label="From"
                value={rule.from}
                statuses={statusOptions}
                invalid={ruleIssue?.rule === index && ruleIssue.invalid !== "to"}
                onChange={(value) => updateRule(index, "from", value)}
              />
              <StatusSelect
                label="To"
                value={rule.to}
                statuses={statusOptions}
                invalid={ruleIssue?.rule === index && ruleIssue.invalid !== "from"}
                onChange={(value) => updateRule(index, "to", value)}
              />
              <button
                type="button"
                aria-label={`Remove completion rule ${index + 1}`}
                className={`${SECONDARY_BUTTON_CLASS} ${ACTION_BOX} min-h-[34px] justify-self-end max-sm:col-start-2`}
                onClick={() =>
                  update(
                    "onDone",
                    values.onDone.filter((_, i) => i !== index),
                  )
                }
              >
                Remove
              </button>
            </div>
          ))}
          <FieldError issue={issue} field="onDone" />
          {!reviewing ? (
            <button
              type="button"
              className={`${SECONDARY_BUTTON_CLASS} ${AGENT_DEFINITION_ACTION}`}
              disabled={statusState !== "ready" || values.onDone.length >= 50}
              onClick={() => update("onDone", [...values.onDone, { from: "", to: "" }])}
            >
              <span aria-hidden="true">+</span>Add rule
            </button>
          ) : null}
        </fieldset>
        {!reviewing ? (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--color-border-default)] px-2.5 py-2.5 sm:px-4">
            {existing ? (
              <button
                type="button"
                aria-label={deleting ? "Deleting definition" : undefined}
                className={`${DANGER_BUTTON_CLASS} ${AGENT_DEFINITION_ACTION}`}
                disabled={locked}
                onClick={onDelete}
              >
                <BusyContent busy={deleting}>Delete</BusyContent>
              </button>
            ) : null}
            <div className="ml-auto flex flex-wrap gap-2">
              <button
                type="button"
                className={`${SECONDARY_BUTTON_CLASS} ${AGENT_DEFINITION_ACTION}`}
                disabled={pending}
                onClick={onBack}
              >
                Cancel
              </button>
              <button
                type="submit"
                aria-label={pending && !deleting ? "Saving definition" : undefined}
                className={`${PRIMARY_BUTTON_CLASS} ${AGENT_DEFINITION_ACTION}`}
                disabled={locked || (statusState !== "ready" && values.onDone.length > 0)}
              >
                <BusyContent busy={pending && !deleting}>Save definition</BusyContent>
              </button>
            </div>
          </div>
        ) : null}
      </form>
    </section>
  );
}
