"use client";

import { useEffect, useState } from "react";
import { useAnchoredMenu } from "@/hooks/useAnchoredMenu";
import { TerminalIcon } from "@/components/icons/TerminalIcon";
import { ArtifactOpenExternalIcon } from "@/components/icons/ArtifactOpenExternalIcon";
import { StopSquareIcon } from "@/components/VoiceInput";
import { Spinner } from "@/components/icons/Spinner";
import { FOCUS_RING_CLASS, ICON_BUTTON_CLASS, SECONDARY_BUTTON_CLASS } from "@/design/classes";
import { formatSidecarAge } from "@/lib/format";
import type { DashboardSession } from "@/lib/types";
import styles from "./SessionHeader.module.css";

interface SidecarProps {
  session: DashboardSession;
  canAttach: boolean;
  busyAction: string | null;
  pendingSidecars?: ReadonlySet<string>;
  onTerminal: (target: string) => void;
  onAction: (name: string, action: "start" | "stop") => Promise<void>;
}

// URL readiness is projected by the daemon independently of tmux liveness.
export function PhoneSidecarLinks({
  session,
  pendingSidecars,
}: Pick<SidecarProps, "session" | "pendingSidecars">) {
  const ready = session.sidecars.filter((sc) => sc.url && !pendingSidecars?.has(sc.name));
  return ready.map((sc) => (
    <a
      key={sc.name}
      aria-label={`Open sidecar ${sc.name}`}
      title={`Open sidecar ${sc.name}`}
      className={`${FOCUS_RING_CLASS} inline-flex min-h-11 min-w-11 items-center justify-center`}
      href={sc.url}
      target="_blank"
      rel="noreferrer"
    >
      <span className="inline-flex h-6 items-center gap-1 border border-[var(--color-border-strong)] bg-[var(--color-bg-base)] px-1.5 text-label font-bold uppercase text-[var(--color-accent)] hover:bg-[var(--color-bg-elevated)]">
        <ArtifactOpenExternalIcon />
        <span className="max-w-20 truncate">{ready.length > 1 ? sc.name : "Open"}</span>
      </span>
    </a>
  ));
}

function PlayIcon() {
  return (
    <svg aria-hidden="true" className="h-3.5 w-3.5" fill="currentColor" viewBox="0 0 16 16">
      <path d="M4 3.25v9.5L12 8 4 3.25Z" />
    </svg>
  );
}

export function SessionSidecarRows({
  session,
  canAttach,
  busyAction,
  pendingSidecars,
  onTerminal,
  onAction,
  phone = false,
}: SidecarProps & { phone?: boolean }) {
  return (
    <div className="space-y-2">
      {session.sidecars.map((sc) => {
        const pending =
          pendingSidecars?.has(sc.name) ||
          busyAction === `sidecar:start:${sc.name}` ||
          busyAction === `sidecar:stop:${sc.name}`;
        const linkClass = `${FOCUS_RING_CLASS} border border-[var(--color-border-strong)] px-2 py-0.5 font-bold uppercase text-[var(--color-text-primary)] transition hover:bg-[var(--color-hover-overlay)] ${phone ? "relative after:absolute after:inset-x-0 after:-inset-y-2.5" : ""}`;
        return (
          <div key={sc.name} className="border-b border-[var(--color-border-subtle)] py-1.5">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
                <span
                  className={`inline-block h-2 w-2 shrink-0 rounded-dot ${sc.alive ? "bg-[var(--color-status-ready)]" : "bg-[var(--color-text-tertiary)]"}`}
                  data-testid={`sidecar-status-${sc.name}`}
                />
                <span className="min-w-0 break-all text-[var(--color-text-secondary)]">
                  {sc.name}
                </span>
                {sc.ports?.map((port) => (
                  <span key={port.env} className="shrink-0 text-[var(--color-text-tertiary)]">
                    :{port.port}
                  </span>
                ))}
                {sc.ageSeconds !== undefined ? (
                  <span
                    className={`shrink-0 ${sc.ageWarn ? "text-[var(--color-status-attention)]" : "text-[var(--color-text-tertiary)]"}`}
                    data-testid={`sidecar-age-${sc.name}`}
                  >
                    {formatSidecarAge(sc.ageSeconds)}
                  </span>
                ) : null}
              </div>
              <div
                className={
                  phone
                    ? "flex min-h-11 shrink-0 items-center gap-3 pr-2"
                    : "flex shrink-0 items-center gap-2"
                }
              >
                {(sc.alive || sc.deadPane) && canAttach ? (
                  <button
                    type="button"
                    className={linkClass}
                    onClick={(event) => {
                      if (phone) event.currentTarget.focus({ preventScroll: true });
                      onTerminal(sc.tmuxSession);
                    }}
                  >
                    Terminal
                  </button>
                ) : null}
                {sc.url && !pending ? (
                  <a
                    className={`${linkClass} hover:no-underline`}
                    href={sc.url}
                    rel="noreferrer"
                    target="_blank"
                  >
                    Open
                  </a>
                ) : null}
                <button
                  aria-label={`${sc.alive ? "Stop" : "Start"} sidecar ${sc.name}`}
                  aria-busy={pending || undefined}
                  className={`${ICON_BUTTON_CLASS} h-6 w-6 ${phone ? "relative after:absolute after:-inset-2.5" : ""}`}
                  disabled={pending}
                  onClick={() => void onAction(sc.name, sc.alive ? "stop" : "start")}
                  type="button"
                >
                  {pending ? (
                    <Spinner className="size-3.5" />
                  ) : sc.alive ? (
                    <StopSquareIcon className="size-3.5" />
                  ) : (
                    <PlayIcon />
                  )}
                </button>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function SessionSidecarShortcuts(props: SidecarProps) {
  const { session } = props;
  const [open, setOpen] = useState(false);
  const { containerRef, buttonRef, menuRef, menuStyle } = useAnchoredMenu({
    open,
    onClose: () => setOpen(false),
    contentDeps: [session.sidecars],
    preferredSide: "below",
    align: "end",
    closeOnEscape: false,
  });
  useEffect(() => {
    if (open) menuRef.current?.querySelector<HTMLElement>("button, a")?.focus();
  }, [menuRef, open]);
  if (session.sidecars.length === 0) return null;
  const openable = session.sidecars.filter((sc) => sc.alive && sc.url);
  if (session.sidecars.length <= 2) {
    return (
      <>
        {openable.map((sc) => (
          <a
            key={sc.name}
            aria-label={`Open sidecar ${sc.name}`}
            className={`${SECONDARY_BUTTON_CLASS} ${styles.stripControl} text-[var(--color-accent)]`}
            href={sc.url!}
            target="_blank"
            rel="noreferrer"
          >
            <ArtifactOpenExternalIcon />
            <span className="max-[50rem]:hidden">{sc.name}</span>
          </a>
        ))}
      </>
    );
  }
  const rows = (
    <SessionSidecarRows
      {...props}
      onTerminal={(target) => {
        setOpen(false);
        props.onTerminal(target);
      }}
    />
  );
  return (
    <div
      className="relative"
      ref={containerRef}
      onBlur={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget))
          setOpen(false);
      }}
    >
      <button
        aria-label={`Sidecars · ${session.sidecars.length}`}
        aria-expanded={open}
        aria-haspopup="dialog"
        className={`${SECONDARY_BUTTON_CLASS} ${styles.stripControl}`}
        onClick={() => setOpen((current) => !current)}
        ref={buttonRef}
        type="button"
      >
        <TerminalIcon />
        <span className="max-sm:hidden">Sidecars · {session.sidecars.length}</span>
      </button>
      {open ? (
        <div
          aria-label="Sidecars"
          role="dialog"
          className={`${styles.sidecarPopover} border border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] p-3 shadow-overlay`}
          ref={menuRef}
          style={menuStyle}
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            setOpen(false);
            buttonRef.current?.focus();
          }}
        >
          {rows}
        </div>
      ) : null}
    </div>
  );
}
