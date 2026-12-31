"use client";

import { useEffect, useState } from "react";
import { FOCUS_RING_CLASS } from "@/design/classes";
import { useAnchoredMenu } from "@/hooks/useAnchoredMenu";
import type { InputHistoryEntry } from "@/hooks/useInputHistory";
import { cn } from "@/lib/cn";

export function HistoryIcon() {
  return (
    <svg
      aria-hidden="true"
      className="h-4 w-4"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      viewBox="0 0 24 24"
    >
      <circle cx="12" cy="12" r="10" />
      <path d="M12 7v5l3 2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function formatInputHistoryTimestamp(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value;
  }
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  const hours = String(date.getUTCHours()).padStart(2, "0");
  const minutes = String(date.getUTCMinutes()).padStart(2, "0");
  return `${year}-${month}-${day} ${hours}:${minutes} UTC`;
}

export function InputHistoryEntries({
  entries,
  onSelect,
  compact = false,
}: {
  entries: InputHistoryEntry[];
  onSelect: (value: string) => void;
  compact?: boolean;
}) {
  if (entries.length === 0) {
    return <div className="px-3 py-3 text-[var(--color-text-secondary)]">No history.</div>;
  }

  return (
    <div className={cn("overflow-y-auto", compact ? "max-h-[260px]" : "max-h-80")}>
      {entries.map((entry) => (
        <button
          className={cn(
            FOCUS_RING_CLASS,
            "block w-full border-b border-[var(--color-border-subtle)] px-3 py-2 text-left transition hover:bg-[var(--color-hover-overlay)] last:border-b-0",
            compact && "max-sm:min-h-11",
          )}
          key={`${entry.savedAt}:${entry.value}`}
          onClick={() => onSelect(entry.value)}
          type="button"
        >
          <div className="text-label uppercase tracking-label text-[var(--color-text-tertiary)]">
            {formatInputHistoryTimestamp(entry.savedAt)}
          </div>
          <div
            className={cn(
              "break-words text-[var(--color-text-primary)]",
              compact ? "mt-0.5 line-clamp-2" : "mt-1 whitespace-pre-wrap",
            )}
          >
            {entry.value}
          </div>
        </button>
      ))}
    </div>
  );
}

interface InputHistoryButtonProps {
  entries: InputHistoryEntry[];
  onSelect: (value: string) => void;
  className?: string;
  anchorToViewport?: boolean;
}

const DEFAULT_BUTTON_CLASS =
  "inline-flex h-8 w-8 items-center justify-center border border-[var(--color-border-strong)] text-[var(--color-text-primary)] transition hover:bg-[var(--color-hover-overlay)]";

export function InputHistoryButton({
  entries,
  onSelect,
  className,
  anchorToViewport = false,
}: InputHistoryButtonProps) {
  const [open, setOpen] = useState(false);
  const { containerRef, buttonRef, menuRef, menuStyle } = useAnchoredMenu({
    open: anchorToViewport && open,
    onClose: () => setOpen(false),
    contentDeps: [entries],
    align: "end",
  });

  useEffect(() => {
    if (!open || anchorToViewport) return;

    const handlePointerDown = (event: PointerEvent) => {
      if (containerRef.current?.contains(event.target as Node)) return;
      setOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
      }
    };

    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [anchorToViewport, containerRef, open]);

  return (
    <div className="relative" ref={containerRef}>
      <button
        aria-label="History"
        aria-expanded={open}
        aria-haspopup="dialog"
        className={className ?? DEFAULT_BUTTON_CLASS}
        onClick={() => setOpen((current) => !current)}
        ref={buttonRef}
        title="History"
        type="button"
      >
        <HistoryIcon />
      </button>
      {open ? (
        <div
          aria-label="Input history"
          className={cn(
            "z-20 w-80 max-w-[calc(100vw-2rem)] border border-[var(--color-border-default)] bg-[var(--color-bg-base)] shadow-overlay",
            anchorToViewport ? "fixed" : "absolute bottom-full right-0 mb-2",
          )}
          ref={menuRef}
          role="dialog"
          style={anchorToViewport ? menuStyle : undefined}
        >
          <div className="border-b border-[var(--color-border-default)] px-3 py-2 font-bold uppercase text-[var(--color-text-primary)]">
            History
          </div>
          <InputHistoryEntries
            entries={entries}
            onSelect={(value) => {
              onSelect(value);
              setOpen(false);
            }}
          />
        </div>
      ) : null}
    </div>
  );
}
