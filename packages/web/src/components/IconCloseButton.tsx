"use client";

import type { Ref } from "react";
import { CloseIcon } from "@/components/icons/CloseIcon";
import { ICON_BUTTON_CLASS } from "@/design/classes";

export function IconCloseButton({
  label,
  onClick,
  disabled = false,
  idleTextClass = "text-[var(--color-text-tertiary)]",
  sizeClass = "h-8 w-8",
  ref,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  idleTextClass?: string;
  /** Square size; touch panels pass `h-10 w-10`. */
  sizeClass?: string;
  ref?: Ref<HTMLButtonElement>;
}) {
  return (
    <button
      ref={ref}
      aria-label={label}
      className={`${ICON_BUTTON_CLASS} ${sizeClass} ${idleTextClass}`}
      disabled={disabled}
      onClick={onClick}
      type="button"
    >
      <CloseIcon className="h-3.5 w-3.5" strokeWidth={2} />
    </button>
  );
}
