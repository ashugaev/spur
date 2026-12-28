"use client";

import { createContext, useContext, type ReactNode } from "react";
import { CloseIcon } from "@/components/icons/CloseIcon";
import { ICON_BUTTON_CLASS } from "@/design/classes";
import { PHONE_QUERY, useMediaQuery } from "@/hooks/useMediaQuery";

const ShortcutHintsContext = createContext<boolean | undefined>(undefined);

export function ShortcutHints({ phone, children }: { phone: boolean; children: ReactNode }) {
  return <ShortcutHintsContext.Provider value={!phone}>{children}</ShortcutHintsContext.Provider>;
}

export function useShowShortcutHints() {
  const inherited = useContext(ShortcutHintsContext);
  const phone = useMediaQuery(PHONE_QUERY);
  return inherited ?? !phone;
}

export function ShortcutCloseButton({
  label,
  onClick,
  className,
}: {
  label: string;
  onClick: () => void;
  className: string;
}) {
  const showHints = useShowShortcutHints();
  // Keep the focused button mounted when the host layout changes.
  return (
    <button
      aria-label={label}
      className={showHints ? className : `${ICON_BUTTON_CLASS} size-11`}
      onClick={onClick}
      type="button"
    >
      {showHints ? "esc" : <CloseIcon className="size-3.5" strokeWidth={2} />}
    </button>
  );
}
