"use client";

import { createContext, useContext, type ReactNode } from "react";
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
