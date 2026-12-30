"use client";

import { useId } from "react";
import { Skeleton } from "@/components/Skeleton";
import { INPUT_CLASS } from "@/design/classes";
import type { ProviderReasoningEffort } from "@/lib/types";
import type { ReasoningIntent } from "@/lib/reasoning-effort";

export function ReasoningSelect({
  label,
  intent,
  levels,
  loading,
  error,
  needsModel,
  lifecycle,
  projectEffort,
  onChange,
  submitting = false,
  variant = "select",
}: {
  label: string;
  intent: ReasoningIntent;
  levels: ProviderReasoningEffort[] | undefined;
  loading: boolean;
  error: string | null;
  needsModel: boolean;
  lifecycle: boolean;
  projectEffort?: ProviderReasoningEffort | null;
  onChange: (intent: ReasoningIntent) => void;
  submitting?: boolean;
  variant?: "select" | "strip";
}) {
  const group = useId();
  if (loading)
    return (
      <div
        className={
          variant === "select" ? `w-full sm:w-auto ${INPUT_CLASS}` : "flex min-h-7 items-center"
        }
      >
        <Skeleton className="h-3 w-16" label="Resolving reasoning" />
      </div>
    );
  const unavailable = error !== null || (!needsModel && levels === undefined);
  const unsupported = !unavailable && levels?.length === 0;
  const disabled = unavailable || unsupported || needsModel;
  const value = intent.kind === "explicit" || intent.kind === "carried" ? intent.level : "default";
  const title = unavailable
    ? "Unavailable"
    : needsModel
      ? "Pick a model"
      : unsupported
        ? "Not supported"
        : `Default (${projectEffort ? `project: ${projectEffort[0].toUpperCase() + projectEffort.slice(1)}` : "agent"})`;
  const choose = (value: string) => {
    const level = levels?.find((entry) => entry === value);
    onChange(level ? { kind: "explicit", level } : { kind: lifecycle ? "clear" : "default-new" });
  };
  if (variant === "strip") {
    if (disabled) {
      return (
        <span className="flex min-h-7 items-center text-meta text-[var(--color-text-secondary)]">
          {needsModel
            ? "Pick a model first"
            : unavailable
              ? (error ?? "Reasoning capabilities unavailable")
              : "No reasoning levels"}
        </span>
      );
    }
    return (
      <fieldset
        aria-label={label}
        className="m-0 flex flex-wrap border border-[var(--color-border-strong)]"
        disabled={submitting}
        role="radiogroup"
      >
        {["default", ...(levels ?? [])].map((level) => (
          <label
            className="relative flex-1 border-l border-[var(--color-border-strong)] first:border-l-0"
            key={level}
          >
            <input
              checked={value === level}
              className="peer sr-only"
              name={group}
              onChange={() => choose(level)}
              type="radio"
              value={level}
            />
            <span
              className="flex min-h-11 items-center justify-center px-2 text-label font-bold uppercase text-[var(--color-text-secondary)] transition hover:bg-[var(--color-hover-overlay)] peer-checked:bg-[var(--color-accent)] peer-checked:text-[var(--color-text-inverse)] peer-focus-visible:outline-1 peer-focus-visible:outline-[var(--color-accent)] peer-disabled:opacity-50 sm:min-h-6.5 sm:pointer-coarse:min-h-10"
              title={level === "default" ? title : undefined}
            >
              {level === "default"
                ? "Default"
                : level === "medium"
                  ? "Med"
                  : level === "xhigh"
                    ? "XHigh"
                    : level}
            </span>
          </label>
        ))}
      </fieldset>
    );
  }

  return (
    <div className="flex w-full min-w-32 flex-col gap-1 sm:w-auto">
      <select
        aria-label={label}
        className={INPUT_CLASS}
        disabled={disabled || submitting}
        value={disabled ? "default" : value}
        onChange={(event) => choose(event.target.value)}
      >
        <option value="default">Reasoning · {title}</option>
        {!disabled &&
          levels?.map((level) => (
            <option key={level} value={level}>
              Reasoning · {level[0].toUpperCase() + level.slice(1)}
              {intent.kind === "carried" && intent.level === level ? " · current" : ""}
            </option>
          ))}
      </select>
      {disabled ? (
        <span
          className={`text-label uppercase tracking-label ${unavailable ? "text-[var(--color-status-error)]" : "text-[var(--color-text-tertiary)]"}`}
        >
          {unavailable
            ? (error ?? "Reasoning capabilities unavailable")
            : needsModel
              ? "OpenCode needs a model for reasoning levels"
              : "This model has no reasoning levels"}
        </span>
      ) : null}
    </div>
  );
}
