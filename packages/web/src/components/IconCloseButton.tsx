"use client";

import type { Ref } from "react";
import { CloseIcon } from "@/components/icons/CloseIcon";
import { useShowShortcutHints } from "@/components/ShortcutHints";
import { ICON_BUTTON_CLASS } from "@/design/classes";

export function IconCloseButton({
  label,
  onClick,
  disabled = false,
  escapeHint = false,
  idleTextClass = "text-[var(--color-text-secondary)]",
  sizeClass = "size-8",
  ref,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  escapeHint?: boolean;
  idleTextClass?: string;
  sizeClass?: string;
  ref?: Ref<HTMLButtonElement>;
}) {
  const showHints = useShowShortcutHints();
  const target = showHints ? "touch:after:size-10" : "after:size-11";
  return (
    <button
      ref={ref}
      aria-label={label}
      className={`${ICON_BUTTON_CLASS} ${sizeClass} ${idleTextClass} relative after:absolute after:left-1/2 after:top-1/2 after:-translate-x-1/2 after:-translate-y-1/2 ${target}`}
      disabled={disabled}
      onClick={onClick}
      title={escapeHint && showHints ? `${label} (Esc)` : label}
      type="button"
    >
      <CloseIcon className="h-3.5 w-3.5" strokeWidth={2} />
    </button>
  );
}
