"use client";

import { type ReactNode, type RefObject, useEffect, useLayoutEffect, useRef } from "react";
import { Sheet } from "@/components/Sheet";
import { PHONE_QUERY, useMediaQuery } from "@/hooks/useMediaQuery";
import styles from "./SpawnModal.module.css";

const FOCUSABLE = "button, [href], input, select, textarea, [tabindex]";

function focusableElements(container: HTMLElement) {
  const focusable = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (element) =>
      element.tabIndex >= 0 &&
      !element.matches(":disabled, [hidden]") &&
      !element.closest("[inert], [hidden]"),
  );
  return focusable.filter((element) => {
    if (!(element instanceof HTMLInputElement) || element.type !== "radio" || !element.name) {
      return true;
    }
    const group = focusable.filter(
      (candidate): candidate is HTMLInputElement =>
        candidate instanceof HTMLInputElement &&
        candidate.type === "radio" &&
        candidate.name === element.name,
    );
    return element === (group.find((radio) => radio.checked) ?? group[0]);
  });
}

export function trapSpawnTab(event: KeyboardEvent, container: HTMLElement) {
  if (event.defaultPrevented || event.key !== "Tab") return;
  const focusable = focusableElements(container);
  const first = focusable[0];
  const last = focusable.at(-1);
  const active = document.activeElement;
  if (!first || !last) {
    event.preventDefault();
    if (active !== container) container.focus({ preventScroll: true });
    return;
  }
  const boundary = event.shiftKey ? first : last;
  if (active === boundary || !container.contains(active)) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  }
}

export function SpawnPanel({
  open,
  onClose,
  triggerRef,
  title,
  children,
  widthClass = "w-72",
  side = "below",
  horizontalAnchorRef,
}: {
  open: boolean;
  onClose: () => void;
  triggerRef: RefObject<HTMLElement | null>;
  title: string;
  children: ReactNode;
  widthClass?: string;
  side?: "above" | "below";
  horizontalAnchorRef?: RefObject<HTMLElement | null>;
}) {
  const phone = useMediaQuery(PHONE_QUERY);
  const panelRef = useRef<HTMLDivElement>(null);
  const sheetContentRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!open || phone) return;
    const panel = panelRef.current;
    const trigger = triggerRef.current;
    if (!panel || !trigger) return;
    const place = () => {
      const viewport = window.visualViewport;
      const inset = 8;
      const gap = 4;
      const top = (viewport?.offsetTop ?? 0) + inset;
      const left = (viewport?.offsetLeft ?? 0) + inset;
      const bottom = top + (viewport?.height ?? window.innerHeight) - inset * 2;
      const right = left + (viewport?.width ?? window.innerWidth) - inset * 2;
      const anchor = trigger.getBoundingClientRect();
      const anchorLeft = horizontalAnchorRef?.current?.getBoundingClientRect().left ?? anchor.left;
      const above = Math.max(0, anchor.top - top - gap);
      const below = Math.max(0, bottom - anchor.bottom - gap);
      const preferred = side === "above" ? above : below;
      const other = side === "above" ? below : above;
      const flip = preferred < panel.scrollHeight && preferred < other;
      const placeAbove = flip ? side === "below" : side === "above";
      const maxHeight = placeAbove ? above : below;
      panel.style.maxHeight = `${maxHeight}px`;
      panel.style.left = `${Math.max(left, Math.min(anchorLeft, right - panel.offsetWidth))}px`;
      panel.style.top = `${placeAbove ? Math.max(top, anchor.top - panel.offsetHeight - gap) : anchor.bottom + gap}px`;
    };
    place();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    observer?.observe(panel);
    observer?.observe(trigger);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    window.visualViewport?.addEventListener("resize", place);
    window.visualViewport?.addEventListener("scroll", place);
    const initial =
      panel.querySelector<HTMLElement>("[data-spawn-autofocus]") ?? focusableElements(panel)[0];
    (initial ?? panel).focus();
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
      window.visualViewport?.removeEventListener("resize", place);
      window.visualViewport?.removeEventListener("scroll", place);
      const focused = document.activeElement;
      if (focused === document.body || panel.contains(focused))
        trigger.focus({ preventScroll: true });
    };
  }, [open, phone, side, triggerRef, horizontalAnchorRef]);

  useEffect(() => {
    if (!open) return;
    const panel = phone
      ? sheetContentRef.current?.closest<HTMLElement>("[role=dialog]")
      : panelRef.current;
    if (!panel) return;
    const onKeyDown = (event: KeyboardEvent) => trapSpawnTab(event, panel);
    const onPointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return;
      if (event.target === panel.closest("[aria-modal=true]")) return;
      if (!panel.contains(event.target) && !triggerRef.current?.contains(event.target)) onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    if (!phone) document.addEventListener("pointerdown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [open, phone, onClose, triggerRef]);

  if (!open) return null;
  if (phone) {
    return (
      <Sheet
        className={styles.sheet}
        closeOnEscape={false}
        label={title}
        onClose={onClose}
        title={title}
        triggerRef={triggerRef}
      >
        <div ref={sheetContentRef}>{children}</div>
      </Sheet>
    );
  }
  return (
    <div
      aria-label={title}
      className={`${styles.panel} ${widthClass} fixed z-50 flex flex-col overflow-y-auto overscroll-contain border border-[var(--color-border-strong)] bg-[var(--color-bg-base)] shadow-overlay`}
      ref={panelRef}
      role="dialog"
      tabIndex={-1}
    >
      {children}
    </div>
  );
}
