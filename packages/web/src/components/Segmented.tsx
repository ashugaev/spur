"use client";

import { useRef, type ReactNode } from "react";
import { SESSION_VIEW_TAB_CLASS } from "@/design/classes";

export type SegmentedSize = "menu" | "sheet" | "panel" | "session";

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  icon?: ReactNode;
  count?: number;
}

const EDGE_CLASS: Record<SegmentedSize, string> = {
  menu: "grid grid-cols-3 border border-[var(--color-border-strong)]",
  sheet: "grid grid-cols-3 border border-[var(--color-border-strong)]",
  panel: "flex border border-[var(--color-border-default)]",
  session: "flex",
};

const CELL_CLASS: Record<SegmentedSize, string> = {
  menu: "py-[3px] text-label",
  sheet: "py-2.5 text-meta",
  panel: "px-2 py-0.5",
  session: SESSION_VIEW_TAB_CLASS,
};

const DIVIDER_CLASS: Record<SegmentedSize, string> = {
  menu: "border-l border-[var(--color-border-strong)]",
  sheet: "border-l border-[var(--color-border-strong)]",
  panel: "border-l border-[var(--color-border-default)]",
  session: "",
};

const OFF_CLASS: Record<SegmentedSize, string> = {
  menu: "text-[var(--color-text-tertiary)]",
  sheet: "text-[var(--color-text-tertiary)]",
  panel: "text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)]",
  session: "text-[var(--color-text-primary)] hover:bg-[var(--color-hover-overlay)]",
};

const SESSION_SELECTED_CLASS =
  "border-[var(--color-border-strong)] border-b-2 border-b-[var(--color-accent)] bg-[var(--color-bg-base)] text-[var(--color-accent)]";

const ON_CLASS =
  "bg-[var(--color-accent)] text-[var(--color-text-inverse)] focus-visible:outline-[var(--color-text-inverse)]";

const NEXT_KEYS = new Set(["ArrowRight", "ArrowDown"]);
const PREVIOUS_KEYS = new Set(["ArrowLeft", "ArrowUp"]);

/** Id of a tab cell; its tabpanel names itself with it. */
export function segmentedTabId(idPrefix: string, value: string): string {
  return `${idPrefix}-tab-${value}`;
}

/** Id of the tabpanel a tab set controls. */
export function segmentedPanelId(idPrefix: string, value?: string): string {
  return `${idPrefix}-panel${value ? `-${value}` : ""}`;
}

/**
 * Three-way switch: radios (a setting) or tabs (a view). One tab stop on the
 * selected cell; arrows, Home and End move and select (WAI-ARIA radio group and
 * automatic-activation tabs).
 */
export function Segmented<T extends string>({
  label,
  role,
  options,
  value,
  onChange,
  size,
  idPrefix,
  separatePanels = false,
  className = "",
}: {
  label: string;
  role: "radio" | "tab";
  options: readonly SegmentedOption<T>[];
  value: T;
  onChange: (value: T) => void;
  size: SegmentedSize;
  /** Tabs only: ids for aria-controls and the tabpanel's aria-labelledby. */
  idPrefix?: string;
  separatePanels?: boolean;
  className?: string;
}) {
  const cells = useRef<(HTMLButtonElement | null)[]>([]);
  const select = (index: number) => {
    const option = options[(index + options.length) % options.length];
    if (!option) return;
    onChange(option.value);
    cells.current[options.indexOf(option)]?.focus();
  };
  const current = options.findIndex((option) => option.value === value);

  return (
    <div
      aria-label={label}
      className={`${EDGE_CLASS[size]} ${className}`}
      role={role === "radio" ? "radiogroup" : "tablist"}
      onKeyDown={(event) => {
        if (NEXT_KEYS.has(event.key)) select(current + 1);
        else if (PREVIOUS_KEYS.has(event.key)) select(current - 1);
        else if (event.key === "Home") select(0);
        else if (event.key === "End") select(options.length - 1);
        else return;
        event.preventDefault();
      }}
    >
      {options.map((option, index) => {
        const on = option.value === value;
        return (
          <button
            key={option.value}
            ref={(element) => {
              cells.current[index] = element;
            }}
            aria-checked={role === "radio" ? on : undefined}
            aria-controls={
              role === "tab" && idPrefix
                ? segmentedPanelId(idPrefix, separatePanels ? option.value : undefined)
                : undefined
            }
            aria-selected={role === "tab" ? on : undefined}
            id={role === "tab" && idPrefix ? segmentedTabId(idPrefix, option.value) : undefined}
            tabIndex={on || (current === -1 && index === 0) ? 0 : -1}
            className={`${CELL_CLASS[size]} font-bold uppercase tracking-meta outline-hidden transition-colors focus-visible:outline-1 focus-visible:outline-solid focus-visible:-outline-offset-2 ${
              index > 0 ? DIVIDER_CLASS[size] : ""
            } ${on ? (size === "session" ? SESSION_SELECTED_CLASS : ON_CLASS) : `${OFF_CLASS[size]} focus-visible:outline-[var(--color-accent)]`}`}
            data-on={on || undefined}
            role={role}
            type="button"
            onClick={() => onChange(option.value)}
          >
            {option.icon ? (
              <span className="hidden sm:inline-flex" aria-hidden="true">
                {option.icon}
              </span>
            ) : null}
            {option.label}
            {option.count !== undefined ? (
              <span
                className={`hidden font-normal sm:inline ${size === "session" ? "text-[var(--color-text-secondary)]" : "text-[var(--color-text-tertiary)]"}`}
              >
                {option.count}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
