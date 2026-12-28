"use client";

import { type ReactNode, type RefObject, useEffect } from "react";
import { IconCloseButton } from "@/components/IconCloseButton";
import { Sheet } from "@/components/Sheet";
import { useShowShortcutHints } from "@/components/ShortcutHints";
import { FOCUS_RING_CLASS, SECONDARY_BUTTON_CLASS } from "@/design/classes";
import { PHONE_QUERY, useMediaQuery } from "@/hooks/useMediaQuery";
import { TOUCH_POINTER_QUERY } from "@/lib/footer-popover";

/**
 * Footer slot button: 24px tall, label row inside. Callers add `px-1.5` or a
 * fixed width. Below sm an invisible ::after grows the tap area to 44px upward,
 * on touch from sm to 40px; the bar height never changes.
 */
export const FOOTER_SLOT_CLASS = `relative inline-flex h-6 items-center justify-center gap-1.5 uppercase text-[var(--color-text-secondary)] transition-colors hover:bg-[var(--color-hover-overlay)] hover:text-[var(--color-text-primary)] aria-expanded:bg-[var(--color-hover-overlay)] aria-expanded:text-[var(--color-text-primary)] ${FOCUS_RING_CLASS} focus-visible:-outline-offset-1 after:absolute after:bottom-0 after:left-1/2 after:-translate-x-1/2 max-sm:after:h-11 max-sm:after:w-[max(100%,44px)] sm:touch:after:h-10 sm:touch:after:w-[max(100%,40px)]`;

// Buttons inside the Usage and Accounts panels read at weight 400, as boards 04/05
// draw them (supersedes gaps.md D15 "bold per rule text"; design has priority).
// Exception drawn bold: the Usage load-failure Retry. Version popover Switch stays bold.
export const PANEL_BUTTON_WEIGHT_CLASS = "font-normal!";

// Footer buttons grow to 32px on touch tablets only; phone buttons keep their drawn height.
export const TOUCH_BUTTON_CLASS = "sm:touch:min-h-8";

// PENDING A6: Retry inside footer alerts is the secondary button.
export const ALERT_RETRY_CLASS = SECONDARY_BUTTON_CLASS;

/** Error box: line 1 bold in the error tone, optional detail, optional action right. */
export const ALERT_BOX_CLASS =
  "border border-[var(--color-status-error-border)] bg-[var(--color-status-error-bg)] text-meta normal-case tracking-normal text-[var(--color-status-error)]";

// Popovers anchor to the footer's inner relative row; 7px (touch 23px) above it
// lands them 6px (touch 22px) above the bar's top edge.
const POPOVER_EDGE_CLASS =
  "absolute bottom-full z-50 [--footer-popover-margin:7px] mb-[var(--footer-popover-margin)] max-w-full touch:[--footer-popover-margin:23px]";

const COMPACT_EDGE_CLASS =
  "flex flex-col border border-[var(--color-border-default)] bg-[var(--color-bg-base)] shadow-raised before:pointer-events-none before:absolute before:inset-0 before:-z-10 before:bg-[var(--color-bg-elevated)]";

// Keep the panel above the viewport edge using the footer height and owning popup margin.
const PANEL_CLASS =
  "flex max-h-[min(640px,calc(100dvh_-_1.5rem_-_var(--footer-popover-margin)))] flex-col overflow-y-auto border border-[var(--color-border-strong)] bg-[var(--color-bg-base)] text-body normal-case tracking-normal shadow-raised";

type FooterPanelVariant = "compact" | "menu" | "panel";

const SHEET_TYPE_CLASS: Record<FooterPanelVariant, string> = {
  compact: "text-meta tracking-meta",
  menu: "text-meta tracking-meta",
  panel: "text-body normal-case tracking-normal",
};

// Phone sheet body: compact content stacks 12px apart under 12px/16px insets.
const SHEET_BODY_CLASS: Record<FooterPanelVariant, string | undefined> = {
  compact: "flex flex-col gap-3 px-4 pt-3",
  menu: "pt-1",
  panel: undefined,
};

/**
 * One footer surface: an anchored popover from sm, a bottom Sheet below sm.
 * compact: small popover (status, version). menu: the ⋮ shell, children bring
 * their own role="menu". panel: Usage and Accounts shell.
 */
export function FooterPanel({
  open,
  onClose,
  triggerRef,
  title,
  label = title,
  variant,
  align,
  widthClass = "",
  wide = false,
  tabs,
  closeOnEscape = true,
  testId,
  children,
}: {
  open: boolean;
  onClose: () => void;
  triggerRef: RefObject<HTMLElement | null>;
  /** Sheet and panel header title. */
  title: string;
  /** Accessible name of the popover; defaults to the title. */
  label?: string;
  variant: FooterPanelVariant;
  align: "left" | "right";
  /** Compact popover width. */
  widthClass?: string;
  /** Panel at 640px in place of 400px. */
  wide?: boolean;
  tabs?: ReactNode;
  /** Off while a dialog opened from the panel owns Escape. */
  closeOnEscape?: boolean;
  testId?: string;
  children: ReactNode;
}) {
  const phone = useMediaQuery(PHONE_QUERY);
  const touch = useMediaQuery(TOUCH_POINTER_QUERY);
  const showShortcutHints = useShowShortcutHints();
  const popover = open && !phone;

  useEffect(() => {
    if (!popover || !closeOnEscape) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      onClose();
      triggerRef.current?.focus();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [popover, closeOnEscape, onClose, triggerRef]);

  if (!open) return null;

  if (phone) {
    return (
      <Sheet
        className={SHEET_TYPE_CLASS[variant]}
        closeOnEscape={closeOnEscape}
        label={label}
        tabs={tabs}
        title={title}
        triggerRef={triggerRef}
        onClose={onClose}
      >
        <div className={SHEET_BODY_CLASS[variant]} data-testid={testId}>
          {children}
        </div>
      </Sheet>
    );
  }

  const alignClass = align === "left" ? "left-0" : "right-0";
  if (variant !== "panel") {
    return (
      <div
        aria-label={label}
        className={`${POPOVER_EDGE_CLASS} ${alignClass} ${widthClass} ${COMPACT_EDGE_CLASS} ${
          variant === "menu" ? "py-1" : "gap-2 p-2"
        }`}
        data-testid={testId}
        role="dialog"
      >
        {children}
      </div>
    );
  }

  return (
    <div
      aria-label={label}
      className={`${POPOVER_EDGE_CLASS} ${alignClass} ${wide ? "w-[640px]" : "w-[400px]"} ${PANEL_CLASS}`}
      data-testid={testId}
      role="dialog"
    >
      <div className="flex shrink-0 items-center gap-3 border-b border-[var(--color-border-default)] px-[13px] py-2">
        <h2 className="font-bold uppercase tracking-label text-[var(--color-text-primary)]">
          {title}
        </h2>
        {tabs ? <span className="ml-1 flex">{tabs}</span> : null}
        <span className="ml-auto flex">
          {touch || !showShortcutHints ? (
            <IconCloseButton
              label={`Close ${title.toLowerCase()}`}
              sizeClass={showShortcutHints ? "h-10 w-10" : "size-11"}
              onClick={() => {
                onClose();
                triggerRef.current?.focus();
              }}
            />
          ) : (
            <button
              aria-label={`Close ${title.toLowerCase()}`}
              className={`uppercase text-[var(--color-text-secondary)] transition-colors hover:text-[var(--color-text-primary)] ${FOCUS_RING_CLASS}`}
              type="button"
              onClick={() => {
                onClose();
                triggerRef.current?.focus();
              }}
            >
              esc
            </button>
          )}
        </span>
      </div>
      {children}
    </div>
  );
}
