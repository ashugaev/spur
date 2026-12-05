"use client";

import { type ReactNode, type RefObject, useEffect, useRef } from "react";
import { IconCloseButton } from "@/components/IconCloseButton";

/**
 * Phone bottom sheet. Renders in place, no portal: inside the footer it stays
 * in the footer stacking context, so dialogs opened from it (z-[60]) paint above.
 */
export function Sheet({
  title,
  label,
  onClose,
  triggerRef,
  tabs,
  closeOnEscape = true,
  className,
  children,
}: {
  title: string;
  /** Accessible name. */
  label: string;
  onClose: () => void;
  /** Focus returns here when the sheet closes with focus inside it. */
  triggerRef: RefObject<HTMLElement | null>;
  tabs?: ReactNode;
  /** Off while a dialog opened from the sheet owns keyboard focus. */
  closeOnEscape?: boolean;
  /** Type scale and case of the sheet body. */
  className: string;
  children: ReactNode;
}) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const panel = panelRef.current;
    closeRef.current?.focus();
    return () => {
      const active = document.activeElement;
      if (active === null || active === document.body || panel?.contains(active)) {
        triggerRef.current?.focus();
      }
    };
  }, [triggerRef]);

  useEffect(() => {
    if (!closeOnEscape) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== "Tab") return;
      const panel = panelRef.current;
      if (!panel) return;
      const focusables = Array.from(
        panel.querySelectorAll<HTMLElement>("button, [href], input, select, textarea, [tabindex]"),
      ).filter((element) => !element.hasAttribute("disabled") && element.tabIndex >= 0);
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (!first || !last) return;
      const active = document.activeElement;
      if (event.shiftKey) {
        if (active === first || !panel.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !panel.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [closeOnEscape, onClose]);

  return (
    <>
      <div
        aria-hidden="true"
        className="fixed inset-0 z-50 bg-[var(--color-modal-backdrop)]"
        data-testid="sheet-scrim"
        onClick={onClose}
      />
      <div
        ref={panelRef}
        aria-label={label}
        aria-modal="true"
        // PENDING A1: bottom padding as drawn, no home-indicator inset.
        className={`fixed inset-x-0 bottom-0 z-50 flex max-h-[78dvh] flex-col border-t border-[var(--color-border-strong)] bg-[var(--color-bg-base)] pb-6 shadow-modal ${className}`}
        role="dialog"
      >
        <div className="flex shrink-0 items-center gap-3 border-b border-[var(--color-border-default)] px-4 py-2.5">
          <h2 className="text-meta font-bold uppercase tracking-label text-[var(--color-text-primary)]">
            {title}
          </h2>
          {tabs}
          <span className="ml-auto flex">
            <IconCloseButton
              ref={closeRef}
              label={`Close ${title.toLowerCase()}`}
              onClick={onClose}
            />
          </span>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
      </div>
    </>
  );
}
