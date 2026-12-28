"use client";

import {
  useCallback,
  useEffect,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { useAnchoredMenu } from "@/hooks/useAnchoredMenu";
import { FOCUS_RING_CLASS } from "@/design/classes";
import { BusyContent } from "@/components/BusyContent";
import { useShowShortcutHints } from "@/components/ShortcutHints";
import { cn } from "@/lib/cn";
import styles from "./SessionHeader.module.css";

export const SESSION_MENU_ITEM_CLASS = cn(
  "flex min-h-7 w-full items-center gap-2 px-2 py-1 text-left text-label font-bold uppercase tracking-meta hover:bg-[var(--color-hover-overlay)] disabled:opacity-50 max-sm:min-h-11",
  FOCUS_RING_CLASS,
);

export function restoreHeaderFocus(button: HTMLButtonElement | null): void {
  if (
    !button?.isConnected ||
    button.disabled ||
    button.getAttribute("aria-disabled") === "true" ||
    button.getClientRects().length === 0 ||
    button.closest("[inert]")
  )
    return;
  const { visibility } = getComputedStyle(button);
  if (visibility !== "hidden" && visibility !== "collapse") button.focus();
}

interface HeaderMenuProps {
  label: string;
  trigger: ReactNode;
  className: string;
  triggerClassName: string;
  triggerRef?: RefObject<HTMLButtonElement | null>;
  disabled?: boolean;
  anchorToSelectedTab?: boolean;
  phoneMenu?: "task" | "agent";
  children: (close: () => void, restoreFocus: () => void) => ReactNode;
}

function selectedTabRect(button: HTMLButtonElement): DOMRect {
  const tab = button.closest<HTMLElement>('[aria-current="page"]');
  if (!tab) throw new Error("Selected agent tab anchor missing");
  return tab.getBoundingClientRect();
}

export function SessionHeaderMenu({
  label,
  trigger,
  className,
  triggerClassName,
  triggerRef,
  disabled,
  anchorToSelectedTab = false,
  phoneMenu,
  children,
}: HeaderMenuProps) {
  const [open, setOpen] = useState(false);
  const { buttonRef, containerRef, menuRef, menuStyle } = useAnchoredMenu({
    open,
    onClose: () => setOpen(false),
    contentDeps: [],
    preferredSide: "below",
    align: anchorToSelectedTab ? "start" : "end",
    getAnchorRect: anchorToSelectedTab ? selectedTabRect : undefined,
    closeOnEscape: false,
  });

  const items = useCallback(() => {
    const menu = menuRef.current;
    return Array.from(menu?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []).filter(
      (item) =>
        !item.hasAttribute("disabled") &&
        item.closest('[role="menu"]') === menu &&
        item.getClientRects().length > 0,
    );
  }, [menuRef]);

  useEffect(() => {
    if (open) items()[0]?.focus();
  }, [items, open]);

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const target = event.target as HTMLElement;
    if (target.closest('[role="menu"], [role="dialog"]') !== menuRef.current) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      buttonRef.current?.focus();
      return;
    }

    const options = items();
    const current = options.indexOf(target);
    if (current < 0) return;
    let next: HTMLElement | undefined;
    switch (event.key) {
      case "Home":
        next = options[0];
        break;
      case "End":
        next = options.at(-1);
        break;
      case "ArrowDown":
        next = options[(current + 1) % options.length];
        break;
      case "ArrowUp":
        next = options[(current - 1 + options.length) % options.length];
        break;
      default:
        if (!event.ctrlKey && !event.metaKey && !event.altKey) {
          const shortcut = event.shiftKey
            ? `Shift+${event.key.toUpperCase()}`
            : event.key.toLowerCase();
          const action = options.find((item) => item.dataset.shortcut === shortcut);
          if (action) {
            event.preventDefault();
            action.click();
          }
        }
        return;
    }
    event.preventDefault();
    next?.focus();
  }

  return (
    <div
      className={className}
      onBlur={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget))
          setOpen(false);
      }}
      ref={containerRef}
    >
      <button
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={label}
        className={triggerClassName}
        disabled={disabled}
        onClick={() => setOpen((value) => !value)}
        onKeyDown={(event) => {
          if (event.key === "Escape" && open) {
            event.preventDefault();
            event.stopPropagation();
            setOpen(false);
          }
          if (event.key === "ArrowDown") {
            event.preventDefault();
            if (open) items()[0]?.focus();
            else setOpen(true);
          }
        }}
        ref={(button) => {
          buttonRef.current = button;
          if (triggerRef) triggerRef.current = button;
        }}
        type="button"
      >
        {trigger}
      </button>
      {open ? (
        <div
          aria-label={label}
          className={cn(
            styles.menu,
            "fixed z-40 max-h-[calc(100dvh-1rem)] w-max min-w-48 max-w-[calc(100vw-1rem)] overflow-y-auto border border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] p-1 shadow-overlay",
            phoneMenu && styles.phoneMenu,
            phoneMenu === "task" && styles.phoneTaskMenu,
            phoneMenu === "agent" && styles.phoneAgentMenu,
          )}
          onKeyDown={onKeyDown}
          ref={menuRef}
          role="menu"
          style={phoneMenu ? { top: menuStyle?.top } : menuStyle}
        >
          {children(
            () => setOpen(false),
            () => restoreHeaderFocus(buttonRef.current),
          )}
        </div>
      ) : null}
    </div>
  );
}

interface MenuItemProps {
  children: ReactNode;
  className?: string;
  onClick: () => void;
  disabled?: boolean;
  busyLabel?: string;
  icon?: ReactNode;
  title?: string;
  shortcut?: "r" | "p" | "Shift+K";
}

export function SessionHeaderMenuItem({
  children,
  className,
  onClick,
  disabled,
  busyLabel,
  icon,
  title,
  shortcut,
}: MenuItemProps) {
  const showShortcutHints = useShowShortcutHints();
  return (
    <button
      aria-busy={busyLabel ? true : undefined}
      aria-label={busyLabel}
      className={cn(SESSION_MENU_ITEM_CLASS, className)}
      data-shortcut={shortcut}
      disabled={disabled}
      onClick={onClick}
      role="menuitem"
      title={title}
      type="button"
    >
      {icon}
      <BusyContent busy={Boolean(busyLabel)}>{children}</BusyContent>
      {showShortcutHints && shortcut ? (
        <kbd aria-hidden="true" className="ml-auto text-[var(--color-text-tertiary)]">
          {shortcut === "Shift+K" ? "⇧K" : shortcut.toUpperCase()}
        </kbd>
      ) : null}
    </button>
  );
}
