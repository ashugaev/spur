"use client";

import { useEffect, useRef, type ReactNode, type RefObject } from "react";
import { ActivityDot, getActivityConfig } from "@/components/ActivityDot";
import { IconCloseButton } from "@/components/IconCloseButton";
import { ArtifactFileIcon } from "@/components/icons/ArtifactFileIcon";
import { ChatIcon } from "@/components/icons/ChatIcon";
import { SessionHeaderIcon, WidgetsIcon } from "@/components/icons/SessionHeaderIcons";
import { TerminalIcon } from "@/components/icons/TerminalIcon";
import { FOCUS_RING_CLASS, ICON_BUTTON_CLASS } from "@/design/classes";
import { toneColor } from "@/design/tone";
import { focusableElements } from "@/hooks/useDialogFocus";
import { cn } from "@/lib/cn";
import { truncateMiddle } from "@/lib/format";
import { isTerminalSession, type DashboardSession } from "@/lib/types";
import styles from "./SessionContext.module.css";
import headerStyles from "./SessionHeader.module.css";

const nestedOverlay = '[role="menu"], [role="dialog"], [role="tooltip"]';

function paneStops(pane: HTMLElement) {
  return focusableElements(pane, { includeFrames: true }).filter(
    (element) =>
      element.tabIndex >= 0 &&
      !element.closest("[hidden], [inert], details:not([open]) > :not(summary)"),
  );
}

/** The terminal owns Escape. Other phone panes dismiss after nested overlays. */
export function useSessionPaneFocus(
  ref: RefObject<HTMLDivElement | null>,
  open: boolean,
  covered: boolean,
  opener: HTMLElement | "terminal" | null,
  onClose?: () => void,
) {
  const lastFocus = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const pane = ref.current;
    if (!open || !pane) return;
    const page = pane.closest<HTMLElement>("[data-session-page]");
    // Rotation replaces the terminal launcher while the live pane stays mounted.
    const focusTarget =
      opener === "terminal"
        ? page?.querySelector<HTMLElement>('[data-session-pane="terminal"]')
        : (opener ??
          (document.activeElement instanceof HTMLElement ? document.activeElement : null));
    const overflow = page?.style.overflowY;
    if (page) page.style.overflowY = "hidden";
    const rememberFocus = (event: FocusEvent) => {
      if (event.target instanceof HTMLElement) lastFocus.current = event.target;
    };
    pane.addEventListener("focusin", rememberFocus);
    return () => {
      pane.removeEventListener("focusin", rememberFocus);
      if (page) page.style.overflowY = overflow ?? "";
      lastFocus.current = null;
      if (focusTarget?.isConnected) focusTarget.focus({ preventScroll: true });
      else if (focusTarget?.dataset.sessionPane && pane.isConnected) {
        // The last file vanished with its trigger. Chat remains on the same page.
        page
          ?.querySelector<HTMLButtonElement>('[data-session-pane="chat"]')
          ?.focus({ preventScroll: true });
      }
    };
  }, [ref, open, opener]);

  useEffect(() => {
    if (!open || covered) return;
    // Transfer the lock to the covering dialog, which may outlive this pane on resize.
    const root = document.documentElement;
    const overflow = root.style.overflow;
    root.style.overflow = "hidden";
    return () => {
      root.style.overflow = overflow;
    };
  }, [open, covered]);

  useEffect(() => {
    const pane = ref.current;
    if (!open || covered || !pane) return;
    // A portal can already own focus when a terminal question hands off to a voice draft.
    const modal = document.activeElement?.closest('[aria-modal="true"]');
    if (!pane.contains(document.activeElement) && (!modal || modal.contains(pane))) {
      const previous = lastFocus.current;
      const stops = paneStops(pane);
      (previous && stops.includes(previous) ? previous : stops[0])?.focus({ preventScroll: true });
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || (event.key !== "Tab" && event.key !== "Escape")) return;
      const target = document.activeElement;
      if (
        (target && target !== document.body && !pane.contains(target)) ||
        pane.querySelector('dialog:modal, [aria-modal="true"]')
      )
        return;
      if (event.key === "Escape") {
        if (!onClose || pane.querySelector(nestedOverlay)) return;
        event.preventDefault();
        onClose();
        return;
      }
      const stops = paneStops(pane);
      const first = stops[0];
      const last = stops.at(-1);
      if (target === document.body || target === (event.shiftKey ? first : last)) {
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
      }
    };
    // Inspect popovers before their document listeners dismiss them.
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [ref, open, covered, onClose]);
}

const PHONE_ICON_TARGET = `size-8 ${headerStyles.phoneTarget}`;

export function SessionSheet({
  title,
  children,
  onClose,
  opener,
  covered = false,
  bodyRef,
}: {
  title: "Runtime" | "Tags" | "Sidecars";
  children: ReactNode;
  onClose: () => void;
  opener: HTMLElement | null;
  covered?: boolean;
  bodyRef?: RefObject<HTMLDivElement | null>;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const pointerDismissedChild = useRef(false);
  useSessionPaneFocus(ref, true, covered, opener, onClose);
  return (
    <div
      className="fixed inset-0 z-50 flex items-end bg-[var(--color-modal-backdrop)]"
      inert={covered || undefined}
      aria-hidden={covered || undefined}
      onPointerDownCapture={() => {
        pointerDismissedChild.current = Boolean(ref.current?.querySelector(nestedOverlay));
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget && !covered && !pointerDismissedChild.current)
          onClose();
        pointerDismissedChild.current = false;
      }}
    >
      <div
        aria-label={title}
        aria-modal="true"
        className={cn(
          "flex max-h-[78%] w-full flex-col border-t border-[var(--color-border-strong)] bg-[var(--color-bg-base)] pb-[max(1.5rem,var(--safe-bottom))] shadow-modal",
          title === "Sidecars"
            ? "min-h-[min(180px,78%)]"
            : title === "Runtime"
              ? "h-[640px]"
              : "h-[78dvh]",
        )}
        ref={ref}
        role="dialog"
      >
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--color-border-default)] px-4 py-2.5">
          <h2 className="text-meta font-bold uppercase tracking-label text-[var(--color-text-primary)]">
            {title}
          </h2>
          <IconCloseButton label={`Close ${title.toLowerCase()}`} onClick={onClose} />
        </div>
        <div
          className={cn(
            "min-h-0 overflow-y-auto overscroll-contain px-4 py-3.5 [overflow-wrap:anywhere]",
            title === "Tags" && "flex-1 [overflow-anchor:none]",
          )}
          ref={bodyRef}
        >
          {children}
        </div>
      </div>
    </div>
  );
}

export type SessionPane = "terminal" | "chat" | "widgets" | "artifacts";

export const PHONE_PANE_CLASS =
  "fixed inset-x-0 top-0 z-[90] flex h-[min(100dvh,var(--session-height,100dvh))] flex-col overflow-hidden bg-[var(--color-bg-base)] pt-[var(--safe-top)] pr-[var(--safe-right)] pb-[var(--safe-bottom)] pl-[var(--safe-left)]";

export const PHONE_PANE_BAR_CLASS =
  "flex h-13 shrink-0 items-center gap-2 border-b border-[var(--color-border-default)] pl-2 pr-3";

export function SessionPaneBack({ onBack }: { onBack: () => void }) {
  return (
    <button
      aria-label="Back"
      className={`${ICON_BUTTON_CLASS} ${PHONE_ICON_TARGET} mr-1.5 [&_svg]:size-4`}
      onClick={onBack}
      type="button"
    >
      <SessionHeaderIcon>
        <path d="m15 5-7 7 7 7" strokeWidth="2" />
      </SessionHeaderIcon>
    </button>
  );
}

export function SessionPaneBar({
  session,
  title,
  onBack,
}: {
  session: Pick<DashboardSession, "id" | "state" | "status">;
  title: "Task" | Capitalize<Exclude<SessionPane, "terminal">>;
  onBack: () => void;
}) {
  const activity = isTerminalSession(session) ? "closed" : session.state;
  const config = getActivityConfig(activity);
  return (
    <>
      <div
        className={`${PHONE_PANE_BAR_CLASS} text-label font-bold uppercase tracking-label text-[var(--color-text-primary)]`}
      >
        <SessionPaneBack onBack={onBack} />
        <ActivityDot activity={activity} dotOnly />
        <span className="truncate" title={session.id}>
          {truncateMiddle(session.id, 18)}
        </span>
        {title === "Chat" ? (
          <span className="ml-auto shrink-0" style={{ color: toneColor(config.tone) }}>
            {config.label}
          </span>
        ) : null}
      </div>
      {title === "Widgets" || title === "Artifacts" ? (
        <h2 className="shrink-0 border-b border-[var(--color-border-default)] px-4 py-2 text-label font-bold uppercase tracking-label text-[var(--color-text-secondary)]">
          {title}
        </h2>
      ) : null}
    </>
  );
}

export function SessionPaneButtons({
  canAttach,
  needsInput,
  widgets,
  artifacts,
  artifactsTruncated,
  onOpen,
}: {
  canAttach: boolean;
  needsInput: boolean;
  widgets: number;
  artifacts: number;
  artifactsTruncated?: boolean;
  onOpen: (pane: SessionPane, button: HTMLButtonElement) => void;
}) {
  function button(pane: SessionPane, label: string, icon: ReactNode, count?: number) {
    return (
      <button
        data-session-pane={pane}
        aria-haspopup="dialog"
        className={cn(
          FOCUS_RING_CLASS,
          styles.paneButton,
          pane === "chat" && needsInput
            ? "text-[var(--color-status-error)]"
            : "text-[var(--color-text-secondary)]",
        )}
        onClick={(event) => onOpen(pane, event.currentTarget)}
        type="button"
      >
        {icon}
        <span className="flex max-w-full flex-wrap items-baseline justify-center gap-x-1 text-label">
          <span className="uppercase tracking-label">{label}</span>
          {count !== undefined ? (
            <span className="text-[var(--color-text-tertiary)]">{count}</span>
          ) : null}
        </span>
      </button>
    );
  }

  return (
    <nav
      aria-label="Agent views"
      className="grid auto-cols-fr grid-flow-col border-b border-[var(--color-border-default)]"
    >
      {canAttach ? button("terminal", "Terminal", <TerminalIcon strokeWidth={1.5} />) : null}
      {button("chat", "Chat", <ChatIcon />)}
      {widgets > 0 ? button("widgets", "Widgets", <WidgetsIcon />, widgets) : null}
      {artifacts > 0 || artifactsTruncated
        ? button("artifacts", "Artifacts", <ArtifactFileIcon />, artifacts || undefined)
        : null}
    </nav>
  );
}
