"use client";

import { useMemo, useRef, useState, type KeyboardEvent } from "react";
import { SessionSheet } from "@/components/SessionContext";
import { useTags } from "@/components/TagsContext";
import { CheckIcon } from "@/components/icons/CheckIcon";
import { SessionHeaderIcon } from "@/components/icons/SessionHeaderIcons";
import { useAnchoredMenu } from "@/hooks/useAnchoredMenu";
import { CHECKBOX_CLASS, FOCUS_RING_CLASS } from "@/design/classes";
import { CHIP_CLASS, tagChipStyle } from "@/design/tag";
import type { DashboardSession } from "@/lib/types";
import { cn } from "@/lib/cn";
import styles from "./SessionHeader.module.css";

export type TagEditorVariant = "dots" | "header" | "sheet";

interface TagEditorProps {
  session: Pick<DashboardSession, "id" | "tags">;
  variant: TagEditorVariant;
  disabled?: boolean;
}

// Show at most this many dots before collapsing the rest into a "+N" indicator
// so a heavily tagged session never widens the dashboard row.
const MAX_DOTS = 4;
const MAX_PHONE_TAGS = 3;

function PlusIcon() {
  return (
    <svg
      aria-hidden="true"
      className="h-2.5 w-2.5"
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

function MobileTagEditor({ session, disabled }: Pick<TagEditorProps, "session" | "disabled">) {
  const { catalog, catalogStatus, reloadCatalog, applyTags } = useTags();
  const [opener, setOpener] = useState<HTMLButtonElement | null>(null);
  const [filter, setFilter] = useState("");
  const [pending, setPending] = useState(false);
  const inFlight = useRef(false);
  const listRef = useRef<HTMLDivElement>(null);
  const applied = session.tags ?? [];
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
      void toggle(lastTag);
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

  async function toggle(name: string) {
    if (inFlight.current || disabled) return;
    inFlight.current = true;
    setPending(true);
    try {
      await applyTags(session.id, applied.includes(name) ? { remove: [name] } : { add: [name] });
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }

  return (
    <>
      <button
        aria-expanded={Boolean(opener)}
        aria-haspopup="dialog"
        aria-label={`Tags · ${applied.length}`}
        className={cn(styles.tagTrigger, "uppercase tracking-label", FOCUS_RING_CLASS)}
        disabled={disabled}
        onClick={(event) => {
          setOpener(event.currentTarget);
          setFilter("");
        }}
        type="button"
      >
        {applied.length === 0 ? "Tags" : null}
        {applied.slice(0, MAX_PHONE_TAGS).map((name) => (
          <span
            aria-hidden="true"
            className="size-2"
            key={name}
            style={{ background: swatchColor(name) }}
          />
        ))}
        {applied.length > 0 ? <span>{applied.length}</span> : null}
      </button>
      {opener ? (
        <SessionSheet title="Tags" onClose={() => setOpener(null)} opener={opener}>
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
                  <span className="relative flex shrink-0 items-center justify-center">
                    <input
                      aria-label={tag.name}
                      checked={selected}
                      className={cn(CHECKBOX_CLASS, styles.tagCheck)}
                      disabled={pending || disabled}
                      onChange={() => void toggle(tag.name)}
                      onKeyDown={(event) => {
                        if (event.key !== "Enter") return;
                        event.preventDefault();
                        void toggle(tag.name);
                      }}
                      type="checkbox"
                    />
                    {selected ? (
                      <span className="pointer-events-none absolute inline-flex text-[var(--color-bg-base)]">
                        <CheckIcon className="size-2.5" />
                      </span>
                    ) : null}
                  </span>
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

export function TagEditor(props: TagEditorProps) {
  return props.variant === "sheet" ? (
    <MobileTagEditor {...props} />
  ) : (
    <PopoverTagEditor {...props} />
  );
}

function PopoverTagEditor({ session, variant, disabled }: TagEditorProps) {
  const { catalog, applyTags } = useTags();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const colorByName = useMemo(
    () => new Map(catalog.map((tag) => [tag.name, tag.color] as const)),
    [catalog],
  );
  const applied = session.tags ?? [];
  const available = useMemo(
    () => catalog.filter((tag) => !applied.includes(tag.name)),
    [catalog, applied],
  );

  const { containerRef, buttonRef, menuRef, menuStyle } = useAnchoredMenu({
    open,
    onClose: () => setOpen(false),
    contentDeps: [applied.length, available.length],
  });

  async function change(add: string[], remove: string[]) {
    if (busy) return;
    setBusy(true);
    setOpen(false);
    try {
      await applyTags(session.id, { add, remove });
    } finally {
      setBusy(false);
    }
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
                  disabled={busy}
                  onClick={() => change([], [name])}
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
            disabled={busy}
            key={tag.name}
            onClick={() => change([tag.name], [])}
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
          disabled={busy || disabled}
          onClick={() => setOpen((value) => !value)}
          ref={buttonRef}
          type="button"
        >
          <PlusIcon />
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
        disabled={busy}
        onClick={() => setOpen((value) => !value)}
        ref={buttonRef}
        type="button"
      >
        {applied.length === 0 ? (
          <span className="inline-flex h-4 w-4 items-center justify-center border border-[var(--color-border-subtle)]">
            <PlusIcon />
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
