"use client";

import { useEffect, useRef } from "react";
import { DirectTerminal } from "@/components/DirectTerminal";
import { useSessionPaneFocus } from "@/components/SessionContext";
import { SESSION_PHONE_QUERY, useMediaQuery } from "@/hooks/useMediaQuery";
import { getSessionTitle } from "@/lib/format";
import type { DashboardSession } from "@/lib/types";

const TERMINAL_MODAL_CLASS =
  "fixed inset-0 z-[90] overflow-hidden bg-[var(--color-modal-backdrop)] px-0 pb-2 pt-[max(0.5rem,var(--safe-top))] backdrop-blur-sm sm:px-3 sm:pb-3 sm:pt-3";

interface TerminalModalProps {
  session: DashboardSession;
  onClose: () => void;
  opener?: HTMLElement | null;
  /** Override the tmux session name (e.g. for sidecar terminals). */
  tmuxSessionOverride?: string;
  /** Override the modal title suffix (e.g. sidecar name). */
  titleSuffix?: string;
}

function normalizeTitleSuffix(titleSuffix?: string): string | undefined {
  const normalizedTitleSuffix = titleSuffix?.trim();
  return normalizedTitleSuffix ? normalizedTitleSuffix : undefined;
}

function buildTerminalTitle(session: DashboardSession, titleSuffix?: string): string | undefined {
  const normalizedTitleSuffix = normalizeTitleSuffix(titleSuffix);
  const sessionTitle = getSessionTitle(session);

  if (sessionTitle) {
    return normalizedTitleSuffix ? `${sessionTitle} • ${normalizedTitleSuffix}` : sessionTitle;
  }

  return `${session.projectName} • ${normalizedTitleSuffix ?? session.agent}`;
}

export function TerminalModal({
  session,
  onClose,
  opener = null,
  tmuxSessionOverride,
  titleSuffix,
}: TerminalModalProps) {
  const panel = useRef<HTMLDivElement>(null);
  const phone = useMediaQuery(SESSION_PHONE_QUERY) && !tmuxSessionOverride;
  const title = buildTerminalTitle(session, titleSuffix);
  // Keep Escape available to the terminal and its menus.
  useSessionPaneFocus(panel, phone, false, opener);
  useEffect(() => {
    if (phone) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previousOverflow;
    };
  }, [phone]);

  return (
    <div
      aria-label={`Terminal ${session.id}`}
      aria-modal="true"
      className={
        phone
          ? "fixed inset-0 z-[90] flex flex-col overflow-hidden bg-[var(--color-bg-base)] pt-[var(--safe-top)] pb-[var(--safe-bottom)]"
          : TERMINAL_MODAL_CLASS
      }
      ref={panel}
      role="dialog"
    >
      <DirectTerminal
        activity={session.state}
        agentInputEnabled={!tmuxSessionOverride}
        agent={session.agent}
        apiSessionId={session.id}
        model={session.model}
        onClose={onClose}
        phone={phone}
        sessionId={tmuxSessionOverride ?? session.tmuxSession ?? session.id}
        showConnectionStatusInToolbar={phone}
        title={phone && title === session.id ? session.projectName : title}
      />
    </div>
  );
}
