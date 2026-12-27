"use client";

import {
  createContext,
  useContext,
  useEffect,
  useId,
  useRef,
  type HTMLAttributes,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { IconCloseButton } from "@/components/IconCloseButton";
import { Segmented, segmentedPanelId, segmentedTabId } from "@/components/Segmented";
import { FOCUS_RING_CLASS } from "@/design/classes";
import { focusableElements } from "@/hooks/useDialogFocus";
import styles from "./SessionHeader.module.css";

const tabs = ["Task", "PR", "Outputs", "Runtime"] as const;
const nestedOverlay = '[role="menu"], [role="dialog"], [role="tooltip"]';
export type SessionTab = (typeof tabs)[number];

export const SessionContext = createContext<{
  tab: SessionTab | null;
  panel: HTMLDivElement | null;
} | null>(null);

/** Preserve each section's desktop position and mount it once in the selected phone panel. */
export function SessionSection({
  tab,
  as: Element = "div",
  ...props
}: HTMLAttributes<HTMLElement> & { tab: SessionTab; as?: "div" | "section" | "details" }) {
  const context = useContext(SessionContext);
  if (!context) return <Element {...props} />;
  if (context.tab !== tab || !context.panel) return null;
  return createPortal(
    Element === "details" ? <details open {...props} /> : <Element {...props} />,
    context.panel,
  );
}

export function SessionChips({
  chips,
  onOpen,
}: {
  chips: Record<SessionTab, { label: string; content: ReactNode }>;
  onOpen: (tab: SessionTab, button: HTMLButtonElement) => void;
}) {
  return (
    <nav
      aria-label="Session context"
      className="flex shrink-0 gap-1.5 overflow-x-auto border-b border-[var(--color-border-default)] px-3 py-2"
    >
      {tabs.map((tab) => (
        <button
          aria-haspopup="dialog"
          aria-label={chips[tab].label}
          className={`${FOCUS_RING_CLASS} relative inline-flex h-9 min-w-11 shrink-0 items-center justify-center gap-1.5 border border-[var(--color-border-default)] bg-[var(--color-bg-surface)] px-2.5 text-meta text-[var(--color-text-secondary)] hover:bg-[var(--color-hover-overlay)] after:absolute after:inset-x-0 after:-inset-y-1.25 [&_b]:text-[var(--color-text-primary)]`}
          key={tab}
          onClick={(event) => onOpen(tab, event.currentTarget)}
          type="button"
        >
          {chips[tab].content}
        </button>
      ))}
    </nav>
  );
}

/** Keep widgets in one DOM location. On desktop the sheet wrappers generate no boxes. */
export function SessionSheet({
  children,
  onSelect,
  panelRef,
  opener,
  covered,
}: {
  children: ReactNode;
  onSelect: (tab: SessionTab | null) => void;
  panelRef: (panel: HTMLDivElement | null) => void;
  opener: HTMLElement | null;
  covered: boolean;
}) {
  const id = useId();
  const sheetRef = useRef<HTMLDivElement>(null);
  const lastFocus = useRef<HTMLElement | null>(null);
  const pointerDismissedChild = useRef(false);
  const context = useContext(SessionContext);
  const tab = context?.tab ?? null;
  const open = tab !== null;
  const inactive = context && (!open || covered);
  useEffect(() => {
    if (!open) return;
    // Child dialogs own body overflow and can outlive the sheet on resize.
    const root = document.documentElement;
    const overflow = root.style.overflow;
    root.style.overflow = "hidden";
    const sheet = sheetRef.current;
    const rememberFocus = (event: FocusEvent) => {
      if (event.target instanceof HTMLElement) lastFocus.current = event.target;
    };
    sheet?.addEventListener("focusin", rememberFocus);
    sheet?.querySelector<HTMLElement>('[aria-selected="true"]')?.focus();
    return () => {
      sheet?.removeEventListener("focusin", rememberFocus);
      root.style.overflow = overflow;
      if (opener?.isConnected) opener.focus();
    };
  }, [open, opener]);

  useEffect(() => {
    if (!tab) return;
    const panel = sheetRef.current?.querySelector('[role="tabpanel"]');
    if (panel) panel.scrollTop = 0;
  }, [tab]);

  useEffect(() => {
    if (!open || covered) return;
    if (document.activeElement === document.body && lastFocus.current?.isConnected)
      lastFocus.current.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      const sheet = sheetRef.current;
      if (!sheet || event.defaultPrevented || (event.key !== "Tab" && event.key !== "Escape"))
        return;
      const target = document.activeElement;
      if (
        (target && target !== document.body && !sheet.contains(target)) ||
        sheet.querySelector('dialog:modal, [aria-modal="true"]')
      )
        return;
      if (event.key === "Escape") {
        if (sheet.querySelector(nestedOverlay)) return;
        event.preventDefault();
        onSelect(null);
        return;
      }
      const stops = focusableElements(sheet, { includeFrames: true }).filter(
        (element) =>
          element.tabIndex >= 0 && !element.closest("[inert], details:not([open]) > :not(summary)"),
      );
      const first = stops[0];
      const last = stops.at(-1);
      if (target === document.body || target === (event.shiftKey ? first : last)) {
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
      }
    };
    // Inspect nested popovers before their document handlers dismiss them.
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, covered, onSelect]);

  return (
    <div
      className={
        open
          ? "fixed inset-0 z-50 flex items-end bg-[var(--color-modal-backdrop)] pt-[max(2.75rem,var(--safe-top))]"
          : context
            ? "hidden"
            : "contents"
      }
      hidden={Boolean(context && !open)}
      inert={inactive || undefined}
      aria-hidden={inactive || undefined}
      onPointerDownCapture={() => {
        if (!open) return;
        pointerDismissedChild.current = Boolean(sheetRef.current?.querySelector(nestedOverlay));
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget && !covered && !pointerDismissedChild.current)
          onSelect(null);
        pointerDismissedChild.current = false;
      }}
    >
      <div
        aria-label={open ? "Session context" : undefined}
        aria-modal={open || undefined}
        className={
          open
            ? "flex h-[640px] max-h-full w-full flex-col border-t border-[var(--color-border-strong)] bg-[var(--color-bg-base)] pb-[var(--safe-bottom)] shadow-modal"
            : "contents"
        }
        ref={sheetRef}
        role={open ? "dialog" : undefined}
      >
        {tab ? (
          <>
            <div className="mx-auto mb-1 mt-2 h-1 w-9 shrink-0 bg-[var(--color-input-border)]" />
            <div className="flex shrink-0 border-b border-[var(--color-border-default)]">
              <Segmented<SessionTab>
                className={styles.contextTabs}
                idPrefix={id}
                label="Session context"
                onChange={onSelect}
                options={tabs.map((value) => ({ value, label: value }))}
                role="tab"
                size="session"
                value={tab}
              />
              <IconCloseButton
                label="Close session context"
                onClick={() => onSelect(null)}
                sizeClass="size-11 focus-visible:-outline-offset-2"
              />
            </div>
          </>
        ) : null}
        <div
          aria-labelledby={tab ? segmentedTabId(id, tab) : undefined}
          className={
            open
              ? `${styles.contextPanel} ${FOCUS_RING_CLASS} min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain px-4 py-3.5 [overflow-wrap:anywhere] focus-visible:-outline-offset-1`
              : "contents"
          }
          id={open ? segmentedPanelId(id) : undefined}
          ref={context ? panelRef : undefined}
          role={open ? "tabpanel" : undefined}
          tabIndex={open ? 0 : undefined}
        >
          {children}
        </div>
      </div>
    </div>
  );
}
