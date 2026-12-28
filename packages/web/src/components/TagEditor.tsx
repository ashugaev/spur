"use client";

import { useMemo, useRef, useState, type KeyboardEvent } from "react";
import { SessionSheet } from "@/components/SessionContext";
import { useTags, type TagsContextValue } from "@/components/TagsContext";
import { SessionHeaderIcon } from "@/components/icons/SessionHeaderIcons";
import { useAnchoredMenu } from "@/hooks/useAnchoredMenu";
import { CHECKBOX_CLASS, FOCUS_RING_CLASS } from "@/design/classes";
import { CHIP_CLASS, tagChipStyle } from "@/design/tag";
import type { SessionTagTarget } from "@/lib/session-tags";
import { cn } from "@/lib/cn";
import styles from "./SessionHeader.module.css";

export type TagEditorVariant = "dots" | "header" | "sheet";

interface TagSheetControls {
  opener: HTMLElement | null;
  onOpen: (opener: HTMLElement) => void;
  onClose: () => void;
}

type TagEditorProps = { session: SessionTagTarget; disabled?: boolean } & (
  | { variant: "sheet"; sheet: TagSheetControls }
  | { variant: "dots" | "header"; sheet?: never }
);

type EditorControls = Pick<TagsContextValue, "catalog" | "catalogStatus" | "reloadCatalog"> & {
  applied: string[];
  pending: boolean;
  disabled?: boolean;
  toggle: (name: string) => void;
};

// Show at most this many dots before collapsing the rest into a "+N" indicator
// so a heavily tagged session never widens the dashboard row.
const MAX_DOTS = 4;
const MAX_PHONE_TAGS = 3;

export function TagPlusIcon({ className = "h-2.5 w-2.5" }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeWidth="2"
      viewBox="0 0 24 24"
    >
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

function MobileTagEditor({ applied, catalog, catalogStatus, reloadCatalog, pending, disabled, toggle, sheet }: EditorControls & { sheet: TagSheetControls }) {
  const { opener, onOpen, onClose } = sheet;
  const [filter, setFilter] = useState("");
  const listRef = useRef<HTMLDivElement>(null);
  const needle = filter.trim().toLowerCase();
  const byName = new Map(catalog.map((tag) => [tag.name, tag]));
  const swatchColor = (name: string) => byName.get(name)?.color ?? "var(--color-text-tertiary)";
  const visible = [
    ...applied.map(
      (name) => byName.get(name) ?? { name, description: "", color: swatchColor(name) },
    ),
    ...catalog.filter((tag) => !applied.includes(tag.name)),
  ].filter((tag) =>
    [tag.name, tag.description].some((value) => value.toLowerCase().includes(needle)),
  );

  function onFilterKey(event: KeyboardEvent) {
    const lastTag = applied.at(-1);
    if (event.key === "Backspace" && !filter && lastTag) {
      event.preventDefault();
      toggle(lastTag);
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const entries = Array.from(
      listRef.current?.querySelectorAll<HTMLInputElement>("input:enabled") ?? [],
    );
    if (entries.length === 0) return;
    event.preventDefault();
    const focused = entries.indexOf(document.activeElement as HTMLInputElement);
    const next =
      event.key === "ArrowDown" ? focused + 1 : focused < 0 ? entries.length - 1 : focused - 1;
    entries[(next + entries.length) % entries.length]?.focus();
  }

  return (
    <>
      {applied.length > 0 ? <button
        aria-expanded={Boolean(opener)}
        aria-haspopup="dialog"
        aria-label={`Tags · ${applied.length}`}
        className={cn(styles.tagTrigger, "uppercase tracking-label", FOCUS_RING_CLASS)}
        disabled={disabled}
        onClick={(event) => onOpen(event.currentTarget)}
        type="button"
      >
        {applied.slice(0, MAX_PHONE_TAGS).map((name) => (
          <span
            aria-hidden="true"
            className="size-2"
            key={name}
            style={{ background: swatchColor(name) }}
          />
        ))}
        <span>{applied.length}</span>
      </button> : null}
      {opener ? (
        <SessionSheet title="Tags" opener={opener} onClose={() => {
          setFilter("");
          onClose();
        }}>
          {applied.length > 0 ? (
            <div
              aria-label="Selected tags"
              className="mb-2 flex min-w-0 items-center gap-1"
              role="group"
            >
              {applied.slice(0, MAX_PHONE_TAGS).map((name) => (
                <span
                  className={cn(CHIP_CLASS, "min-w-0 max-w-28 shrink")}
                  key={name}
                  style={{ ...tagChipStyle(swatchColor(name)), color: "var(--color-text-primary)" }}
                  title={name}
                >
                  <span className="truncate">{name}</span>
                </span>
              ))}
              {applied.length > MAX_PHONE_TAGS ? (
                <span
                  className={cn(CHIP_CLASS, "shrink-0")}
                  title={applied.slice(MAX_PHONE_TAGS).join(", ")}
                >
                  +{applied.length - MAX_PHONE_TAGS}
                </span>
              ) : null}
            </div>
          ) : null}
          <label className={styles.tagFilter}>
            <span aria-hidden="true" className="shrink-0 text-[var(--color-text-secondary)]">
              <SessionHeaderIcon>
                <circle cx="11" cy="11" r="7" />
                <path d="m20 20-4-4" />
              </SessionHeaderIcon>
            </span>
            <input
              aria-label="Filter tags"
              className={cn("min-w-0 flex-1 self-stretch bg-transparent", FOCUS_RING_CLASS)}
              onChange={(event) => setFilter(event.target.value)}
              onKeyDown={onFilterKey}
              placeholder="Filter tags"
              type="search"
              value={filter}
            />
            <span className="shrink-0 text-meta text-[var(--color-text-secondary)]">
              {applied.length} selected
            </span>
          </label>
          {catalogStatus === "error" ? (
            <div className="mb-2 flex items-center gap-2" role="alert">
              <span>Could not load tags.</span>
              {reloadCatalog ? (
                <button
                  className={cn("min-h-11", FOCUS_RING_CLASS)}
                  onClick={reloadCatalog}
                  type="button"
                >
                  Retry
                </button>
              ) : null}
            </div>
          ) : null}
          {catalogStatus === "pending" ? <p role="status">Loading tags</p> : null}
          <div
            aria-busy={pending || undefined}
            className="mt-1 max-h-[260px] overflow-y-auto overscroll-contain"
            onKeyDown={onFilterKey}
            ref={listRef}
          >
            {visible.map((tag) => {
              const selected = applied.includes(tag.name);
              return (
                <label
                  className="flex min-h-11 cursor-pointer items-center gap-2 px-2 hover:bg-[var(--color-hover-overlay)]"
                  key={tag.name}
                >
                  <input
                    aria-label={tag.name}
                    checked={selected}
                    className={CHECKBOX_CLASS}
                    disabled={pending || disabled}
                    onChange={() => toggle(tag.name)}
                    onKeyDown={(event) => {
                      if (event.key !== "Enter") return;
                      event.preventDefault();
                      toggle(tag.name);
                    }}
                    type="checkbox"
                  />
                  <span
                    aria-hidden="true"
                    className="size-2 shrink-0"
                    style={{ background: tag.color }}
                  />
                  <span className="max-w-[48%] shrink-0 truncate text-[var(--color-text-primary)]">
                    {tag.name}
                  </span>
                  <span
                    className="min-w-0 truncate text-meta text-[var(--color-text-secondary)]"
                    title={tag.description}
                  >
                    {tag.description}
                  </span>
                </label>
              );
            })}
            {visible.length === 0 && catalogStatus !== "pending" && catalogStatus !== "error" ? (
              <p className="text-[var(--color-text-secondary)]">
                {catalog.length === 0 ? "No tags" : "No matching tags"}
              </p>
            ) : null}
          </div>
          <div className="flex flex-wrap gap-x-3 gap-y-1 border-t border-[var(--color-border-default)] px-2 py-1.5 text-label text-[var(--color-text-secondary)]">
            <span>↑↓ Move</span>
            <span>Enter toggle</span>
            <span title="When the filter is empty">⌫ Remove last</span>
            <span>Esc close</span>
          </div>
        </SessionSheet>
      ) : null}
    </>
  );
}

export function TagEditor({ session, variant, disabled, sheet }: TagEditorProps) {
  const { applyTags, isPending, ...catalogState } = useTags();
  const applied = session.tags ?? [];
  const controls = {
    ...catalogState,
    applied,
    pending: isPending(session),
    disabled,
    toggle: (name: string) => {
      if (disabled || isPending(session)) return;
      const selected = applied.includes(name);
      const add = selected ? [] : [name];
      const remove = selected ? [name] : [];
      if (variant !== "sheet") applyTags(session, { add, remove });
      else applyTags(session, selected ? { remove } : { add });
    },
  };
  return variant === "sheet"
    ? <MobileTagEditor {...controls} sheet={sheet} />
    : <PopoverTagEditor {...controls} variant={variant} />;
}

function PopoverTagEditor({ applied, catalog, variant, disabled, pending, toggle }: EditorControls & { variant: "dots" | "header" }) {
  const [open, setOpen] = useState(false);

  const colorByName = useMemo(
    () => new Map(catalog.map((tag) => [tag.name, tag.color] as const)),
    [catalog],
  );
  const available = useMemo(
    () => catalog.filter((tag) => !applied.includes(tag.name)),
    [catalog, applied],
  );

  const { containerRef, buttonRef, menuRef, menuStyle } = useAnchoredMenu({
    open,
    onClose: () => setOpen(false),
    contentDeps: [applied.length, available.length],
  });

  function change(name: string) {
    setOpen(false);
    toggle(name);
  }

  function colorFor(name: string): string {
    return colorByName.get(name) ?? "var(--color-text-tertiary)";
  }

  const readableForeground = variant === "dots" ? undefined : "var(--color-text-primary)";
  function chipStyle(name: string) {
    const color = colorFor(name);
    return { ...tagChipStyle(color), color: readableForeground ?? color };
  }

  const visibleDots = applied.slice(0, MAX_DOTS);
  const overflow = applied.length - visibleDots.length;

  const popover = open ? (
    <div
      aria-label="Tag options"
      className="fixed z-30 w-56 border border-[var(--color-border-default)] bg-[var(--color-bg-elevated)] py-1 shadow-overlay"
      ref={menuRef}
      role="menu"
      style={menuStyle}
    >
      {applied.length > 0 ? (
        <div className="border-b border-[var(--color-border-subtle)] px-2 py-1.5">
          <div className="flex flex-wrap gap-1">
            {applied.map((name) => (
              <span className={CHIP_CLASS} key={name} style={chipStyle(name)}>
                {name}
                <button
                  aria-label={`Remove tag ${name}`}
                  className="ml-1 shrink-0 leading-none"
                  disabled={pending || disabled}
                  onClick={() => change(name)}
                  type="button"
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        </div>
      ) : null}

      {available.length > 0 ? (
        available.map((tag) => (
          <button
            className="block w-full px-2 py-1.5 text-left transition hover:bg-[var(--color-hover-overlay)]"
            disabled={pending || disabled}
            key={tag.name}
            onClick={() => change(tag.name)}
            role="menuitem"
            type="button"
          >
            <span
              className="text-label uppercase tracking-meta"
              style={{ color: readableForeground ?? tag.color }}
            >
              {tag.name}
            </span>
            <span className="mt-0.5 block text-label leading-snug text-[var(--color-text-tertiary)]">
              {tag.description}
            </span>
          </button>
        ))
      ) : applied.length === 0 ? (
        <div className="px-2 py-1.5 text-label uppercase tracking-label text-[var(--color-text-tertiary)]">
          No tags
        </div>
      ) : null}
    </div>
  ) : null;

  if (variant === "header") {
    const visibleChips = applied.slice(0, 3);
    const chipClass =
      "inline-flex h-5 items-center border border-[var(--color-border-subtle)] px-1.5 text-label uppercase tracking-meta text-[var(--color-text-tertiary)]";
    return (
      <div className="relative inline-flex items-center gap-1" ref={containerRef}>
        {visibleChips.map((name, index) => (
          <span
            className={cn(CHIP_CLASS, "max-w-32 shrink-0", index > 0 && styles.extraTag)}
            key={name}
            style={chipStyle(name)}
            title={name}
          >
            <span className="truncate">{name}</span>
          </span>
        ))}
        {applied.length > 3 ? (
          <span
            className={cn(chipClass, styles.desktopTagCount)}
            title={applied.slice(3).join(", ")}
          >
            +{applied.length - 3}
          </span>
        ) : null}
        {applied.length > 1 ? (
          <span
            className={cn(chipClass, styles.tabletTagCount)}
            title={applied.slice(1).join(", ")}
          >
            +{applied.length - 1}
          </span>
        ) : null}
        <button
          aria-expanded={open}
          aria-haspopup="menu"
          aria-label="Manage tags"
          className={cn(
            chipClass,
            "gap-1 transition hover:border-[var(--color-border-default)] hover:text-[var(--color-text-secondary)] disabled:opacity-50",
            FOCUS_RING_CLASS,
          )}
          disabled={pending || disabled}
          onClick={() => setOpen((value) => !value)}
          ref={buttonRef}
          type="button"
        >
          <TagPlusIcon />
          Tag
        </button>
        {popover}
      </div>
    );
  }

  // The dashboard row hides the dot cluster on phones.
  return (
    <div className="relative hidden shrink-0 items-center sm:inline-flex" ref={containerRef}>
      <button
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label="Manage tags"
        className="inline-flex items-center text-[var(--color-text-tertiary)] transition hover:text-[var(--color-text-secondary)]"
        disabled={pending || disabled}
        onClick={() => setOpen((value) => !value)}
        ref={buttonRef}
        type="button"
      >
        {applied.length === 0 ? (
          <span className="inline-flex h-4 w-4 items-center justify-center border border-[var(--color-border-subtle)]">
            <TagPlusIcon />
          </span>
        ) : (
          <span className="inline-flex items-center">
            {visibleDots.map((name, index) => (
              <span
                className={`inline-block h-2.5 w-2.5 rounded-dot border border-[var(--color-border-default)] ${
                  index === 0 ? "" : "-ml-1"
                }`}
                key={name}
                style={{ background: colorFor(name) }}
                title={name}
              />
            ))}
            {overflow > 0 ? (
              <span
                className="-ml-1 inline-flex h-2.5 items-center justify-center rounded-dot border border-[var(--color-border-default)] bg-[var(--color-bg-elevated)] px-1 text-label leading-none text-[var(--color-text-tertiary)]"
                title={applied.slice(MAX_DOTS).join(", ")}
              >
                +{overflow}
              </span>
            ) : null}
          </span>
        )}
      </button>
      {popover}
    </div>
  );
}
