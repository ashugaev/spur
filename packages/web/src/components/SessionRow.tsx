"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useAnchoredMenu } from "@/hooks/useAnchoredMenu";
import { PHONE_QUERY, useMediaQuery } from "@/hooks/useMediaQuery";
import { AccountsIcon } from "@/components/icons/AccountsIcon";
import { AlertIcon } from "@/components/icons/AlertIcon";
import { ChatIcon } from "@/components/icons/ChatIcon";
import { NeedsInputPanel, needsInputLabel } from "@/components/NeedsInputPanel";
import { Sheet } from "@/components/Sheet";
import { FOCUS_RING_CLASS } from "@/design/classes";
import { SendIcon } from "@/components/icons/SendIcon";
import {
  CloseSessionIcon,
  EditIcon,
  PauseIcon,
  PlayIcon,
  RestoreIcon,
} from "@/components/icons/SessionActionIcons";
import { StopSquareIcon } from "@/components/VoiceInput";
import { DataRow, RowIconButton } from "@/components/DataRow";
import { SessionLinkBadge, useSessionLinkPrInfo } from "@/components/SessionLinkBadge";
import { TagEditor } from "@/components/TagEditor";
import { TokenCount } from "@/components/TokenCount";
import { formatRelativeTime, formatSidecarAge, getSessionTitle } from "@/lib/format";
import { CLOSE_SESSION_TOOLTIP } from "@/lib/session-lifecycle";
import {
  isReviewLinkLabel,
  isTrackerLinkLabel,
  primePrInfo,
  reviewProviderFromUrl,
} from "@/lib/link-icons";
import { buildSessionPath } from "@/lib/project-routes";
import {
  canComplete,
  canHandoff,
  canPause,
  canRecover,
  canReopen,
  canRespawn,
  canUseDeskCheckout,
  getAttentionLevel,
  isRestorable,
  isTerminalSession,
  isTokenBudgetBlocked,
  type DashboardRunningSidecar,
  type DashboardSession,
} from "@/lib/types";
import { formatIntervalDuration, formatWakeCountdown, getWakeSummary } from "@/lib/wake-format";

type ActiveRowPopover = "wake" | "sidecars" | "request" | null;

/**
 * Needs-input button: opens the request in a popover from sm, a Sheet below sm.
 * Below sm an invisible ::after grows the tap area to 44px, on touch from sm to 40px.
 */
function NeedsInputIndicator({
  open,
  session,
  sessionHref,
  onToggle,
  onClose,
}: {
  open: boolean;
  session: DashboardSession;
  sessionHref: string;
  onToggle: () => void;
  onClose: () => void;
}) {
  const phone = useMediaQuery(PHONE_QUERY);
  const containerRef = useRef<HTMLSpanElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const label = needsInputLabel(session.request);
  const panelId = `needs-input-${session.id}`;
  const popover = open && !phone;
  const popoverRef = useRef<HTMLDivElement>(null);

  // Non-modal popover: focus lands on its first control; Esc and answer return it to the button.
  useEffect(() => {
    if (!popover) return;
    popoverRef.current
      ?.querySelector<HTMLElement>("button:not([disabled]), [href], textarea")
      ?.focus();
  }, [popover]);

  useEffect(() => {
    if (!popover) return undefined;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node) || containerRef.current?.contains(target)) return;
      // The image lightbox renders in a body portal above the popover.
      if (target instanceof Element && target.closest("[data-needs-input-lightbox]")) return;
      onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      onClose();
      buttonRef.current?.focus();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [popover, onClose]);

  const panel = (surface: "popover" | "sheet") => (
    <NeedsInputPanel
      openSessionHref={sessionHref}
      session={session}
      surface={surface}
      onAnswered={() => {
        onClose();
        buttonRef.current?.focus();
      }}
    />
  );

  return (
    <span className="relative inline-flex shrink-0" ref={containerRef}>
      <button
        aria-controls={popover ? panelId : undefined}
        aria-expanded={open}
        aria-label={label}
        className={`relative inline-flex h-5 w-5 shrink-0 items-center justify-center border border-[var(--color-border-subtle)] text-[var(--color-status-error)] transition hover:border-[var(--color-status-error)] hover:bg-[var(--color-hover-overlay)] aria-expanded:border-[var(--color-status-error)] aria-expanded:bg-[var(--color-hover-overlay)] ${FOCUS_RING_CLASS} after:absolute after:left-1/2 after:top-1/2 after:-translate-x-1/2 after:-translate-y-1/2 max-sm:after:h-11 max-sm:after:w-11 sm:touch:after:h-10 sm:touch:after:w-10`}
        onClick={onToggle}
        ref={buttonRef}
        title={label}
        type="button"
      >
        <ChatIcon className="h-3 w-3" />
      </button>
      {popover ? (
        <div
          aria-label={label}
          className="absolute left-0 top-6 z-30 max-h-[70vh] w-[26rem] overflow-y-auto border border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] p-3 shadow-overlay"
          id={panelId}
          ref={popoverRef}
          role="group"
        >
          {panel("popover")}
        </div>
      ) : null}
      {open && phone ? (
        <Sheet
          className="text-body normal-case tracking-normal"
          label={label}
          title="Needs input"
          triggerRef={buttonRef}
          onClose={onClose}
        >
          <div className="px-4 py-3">{panel("sheet")}</div>
        </Sheet>
      ) : null}
    </span>
  );
}

function WakeIndicator({
  open,
  session,
  onToggle,
}: {
  open: boolean;
  session: DashboardSession;
  onToggle: () => void;
}) {
  const summary = getWakeSummary(session);
  const wakeDueAt = summary?.dueAt;
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!wakeDueAt) return undefined;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [wakeDueAt]);

  if (!summary) return null;

  const recurring = summary.kind === "interval" || summary.kind === "daily";
  const label =
    summary.kind === "interval"
      ? "Interval wake scheduled"
      : summary.kind === "daily"
        ? "Daily wake scheduled"
        : "Wake scheduled";
  const panelId = `wake-${session.id}`;

  return (
    <span className="relative inline-flex shrink-0">
      <button
        aria-controls={open ? panelId : undefined}
        aria-expanded={open}
        aria-label={label}
        className="inline-flex h-5 w-5 shrink-0 items-center justify-center border border-[var(--color-border-subtle)] text-[var(--color-status-attention)] transition hover:border-[var(--color-status-attention)] hover:bg-[var(--color-hover-overlay)]"
        onClick={onToggle}
        title={label}
        type="button"
      >
        <svg
          aria-hidden="true"
          className="h-3 w-3"
          fill="none"
          stroke="currentColor"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth="1.5"
          viewBox="0 0 24 24"
        >
          <circle cx="12" cy="12" r="8" />
          <path d="M12 8v5l3 2" />
          {recurring ? <path d="M4 12a8 8 0 0 1 13.5-5.8M20 12a8 8 0 0 1-13.5 5.8" /> : null}
        </svg>
      </button>
      {open ? (
        <span
          className="absolute left-0 top-6 z-30 w-[17rem] border border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] px-2.5 py-2 text-[var(--color-text-secondary)] shadow-overlay"
          id={panelId}
          role="status"
        >
          <span className="flex items-center justify-between gap-3">
            <span className="text-label font-bold uppercase tracking-label text-[var(--color-status-attention)]">
              {summary.label}
            </span>
            <span className="font-mono text-[var(--color-text-primary)]">
              {formatWakeCountdown(summary.dueAt, nowMs)}
            </span>
          </span>
          {summary.intervalMs ? (
            <span className="mt-1 block font-mono text-label uppercase tracking-meta text-[var(--color-text-tertiary)]">
              every {formatIntervalDuration(summary.intervalMs)}
            </span>
          ) : null}
          {summary.dailyAt ? (
            <span className="mt-1 block font-mono text-label uppercase tracking-meta text-[var(--color-text-tertiary)]">
              daily {summary.dailyAt.join(", ")}
            </span>
          ) : null}
          {summary.stopCondition ? (
            <span className="mt-1 block min-w-0 truncate text-[var(--color-text-secondary)]">
              until {summary.stopCondition}
            </span>
          ) : null}
          <span className="mt-1 block min-w-0 truncate text-[var(--color-text-tertiary)]">
            {summary.message}
          </span>
        </span>
      ) : null}
    </span>
  );
}

function RunningSidecarIndicator({
  sidecars,
  open,
  sessionId,
  onToggle,
}: {
  sidecars: DashboardRunningSidecar[];
  open: boolean;
  sessionId: string;
  onToggle: () => void;
}) {
  if (sidecars.length === 0) return null;

  const panelId = `sidecars-${sessionId}`;
  const label = `Running sidecars for ${sessionId}`;

  return (
    <span className="relative inline-flex shrink-0">
      <button
        aria-controls={open ? panelId : undefined}
        aria-expanded={open}
        aria-label={label}
        className="inline-flex h-5 w-5 shrink-0 items-center justify-center border border-[var(--color-border-subtle)] text-[var(--color-status-ready)] transition hover:border-[var(--color-status-ready)] hover:bg-[var(--color-hover-overlay)]"
        onClick={onToggle}
        title={label}
        type="button"
      >
        <svg
          aria-hidden="true"
          className="h-3 w-3"
          fill="none"
          stroke="currentColor"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth="1.5"
          viewBox="0 0 24 24"
        >
          <path d="M9.5 7.5h-1.5a4.5 4.5 0 0 0 0 9h1.5" />
          <path d="M14.5 7.5h1.5a4.5 4.5 0 0 1 0 9h-1.5" />
          <path d="M8.5 12h7" />
        </svg>
      </button>
      {open ? (
        <span
          className="absolute left-0 top-6 z-30 w-[14rem] border border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] px-2.5 py-2 text-[var(--color-text-secondary)]"
          id={panelId}
          role="status"
        >
          <span className="block text-label font-bold uppercase tracking-label text-[var(--color-status-ready)]">
            Running Sidecars
          </span>
          <span className="mt-1 flex min-w-0 flex-col gap-1 font-mono text-[var(--color-text-primary)]">
            {sidecars.map((sidecar) => (
              <span className="flex min-w-0 items-baseline gap-1.5" key={sidecar.name}>
                {sidecar.url ? (
                  <a
                    className="min-w-0 break-all text-[var(--color-status-ready)] underline-offset-2 hover:underline"
                    href={sidecar.url}
                    rel="noreferrer"
                    target="_blank"
                    title={sidecar.url}
                  >
                    {sidecar.name}
                  </a>
                ) : (
                  <span className="min-w-0 break-all">{sidecar.name}</span>
                )}
                {sidecar.ageSeconds !== undefined ? (
                  <span
                    className={`shrink-0 ${sidecar.ageWarn ? "text-[var(--color-status-attention)]" : "text-[var(--color-text-tertiary)]"}`}
                    data-testid={`dashboard-sidecar-age-${sidecar.name}`}
                  >
                    {formatSidecarAge(sidecar.ageSeconds)}
                  </span>
                ) : null}
              </span>
            ))}
          </span>
        </span>
      ) : null}
    </span>
  );
}

/** 14px menu glyph; inherits the item's text color. */
const ICON = "h-3.5 w-3.5 shrink-0";

export type SessionRowAction =
  | "desk"
  | "handoff"
  | "pause"
  | "restart"
  | "restore"
  | "continue"
  | "reopen"
  | "recover"
  | "complete"
  | "respawn"
  | "kill";

function RowActionsMenu({
  session,
  onAction,
}: {
  session: DashboardSession;
  onAction: (session: DashboardSession, action: SessionRowAction) => Promise<unknown>;
}) {
  const [open, setOpen] = useState(false);
  const [running, setRunning] = useState(false);
  const busy = running || Boolean(session.lifecyclePending);
  const menuOpen = open && !busy;
  const { containerRef, buttonRef, menuRef, menuStyle } = useAnchoredMenu({
    open: menuOpen,
    onClose: () => setOpen(false),
    contentDeps: [session.status],
    preferredSide: "below",
    align: "end",
  });
  const budgetBlocked = isTokenBudgetBlocked(session);
  const restorable = isRestorable(session);
  // Same order as the detail page action bar; Kill renders last.
  const items: { label: string; action: SessionRowAction; icon: ReactNode }[] = [];
  const add = (label: string, action: SessionRowAction, icon: ReactNode) =>
    items.push({ label, action, icon });
  if (canUseDeskCheckout(session)) add("Desk agent", "desk", <AccountsIcon className={ICON} />);
  if (canHandoff(session)) add("Handoff", "handoff", <SendIcon className={ICON} />);
  if (canPause(session)) {
    add("Pause", "pause", <PauseIcon className={ICON} />);
    add("Restart session", "restart", <RestoreIcon className={ICON} />);
  }
  if (restorable && !budgetBlocked) add("Restore", "restore", <RestoreIcon className={ICON} />);
  if (restorable && budgetBlocked)
    add("Continue anyway", "continue", <PlayIcon className={ICON} />);
  if (canReopen(session)) add("Reopen", "reopen", <RestoreIcon className={ICON} />);
  if (canRecover(session)) add("Recover", "recover", <AlertIcon className={ICON} />);
  if (canComplete(session))
    add("Close Session", "complete", <CloseSessionIcon className="h-3 w-3 shrink-0" />);
  if (canRespawn(session)) add("Edit & Respawn", "respawn", <EditIcon className={ICON} />);
  const showKill = !isTerminalSession(session);
  if (items.length === 0 && !showKill)
    return <span aria-hidden="true" className="hidden h-6 w-6 shrink-0 lg:inline-flex" />;
  const itemClass =
    "flex w-full items-center gap-2 px-2 py-1.5 text-left outline-none transition hover:bg-[var(--color-hover-overlay)] focus-visible:bg-[var(--color-hover-overlay)] focus-visible:outline focus-visible:outline-1 focus-visible:outline-[var(--color-accent)]";
  const select = async (action: SessionRowAction) => {
    setOpen(false);
    if (busy) return;
    setRunning(true);
    try {
      await onAction(session, action);
    } catch (err) {
      console.error(`${action} failed`, err);
    } finally {
      setRunning(false);
    }
  };

  return (
    <span
      className={`relative hidden shrink-0 lg:inline-flex ${menuOpen ? "opacity-100" : "opacity-0 focus-within:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100"}`}
      ref={containerRef}
    >
      <RowIconButton
        activeClass="border-transparent text-[var(--color-text-tertiary)] outline-none hover:border-[var(--color-border-default)] hover:text-[var(--color-text-secondary)] focus-visible:border-[var(--color-accent)] focus-visible:text-[var(--color-text-primary)]"
        buttonRef={buttonRef}
        disabled={busy}
        label={`Actions for ${session.id}`}
        menuOpen={menuOpen}
        onClick={() => setOpen((value) => !value)}
      >
        <svg aria-hidden="true" className="h-3.5 w-3.5" fill="currentColor" viewBox="0 0 24 24">
          <circle cx="12" cy="5" r="1.6" />
          <circle cx="12" cy="12" r="1.6" />
          <circle cx="12" cy="19" r="1.6" />
        </svg>
      </RowIconButton>
      {menuOpen ? (
        <div
          aria-label="Session actions"
          className="fixed z-30 w-44 border border-[var(--color-border-default)] bg-[var(--color-bg-elevated)] py-1 shadow-overlay"
          ref={menuRef}
          role="menu"
          style={menuStyle}
        >
          {items.map((item) => (
            <button
              className={`${itemClass} text-[var(--color-text-secondary)]`}
              key={item.action}
              onClick={() => void select(item.action)}
              role="menuitem"
              title={item.action === "complete" ? CLOSE_SESSION_TOOLTIP : undefined}
              type="button"
            >
              {item.icon}
              {item.label}
            </button>
          ))}
          {showKill ? (
            <>
              {items.length > 0 ? (
                <div
                  className="my-1 border-t border-[var(--color-border-subtle)]"
                  role="separator"
                />
              ) : null}
              <button
                className={`${itemClass} text-[var(--color-status-error)]`}
                onClick={() => void select("kill")}
                role="menuitem"
                type="button"
              >
                <StopSquareIcon className={ICON} />
                Kill
              </button>
            </>
          ) : null}
        </div>
      ) : null}
    </span>
  );
}

interface SessionRowProps {
  projectFilterId?: string;
  deskMemberCount?: number;
  session: DashboardSession;
  onOpenTerminal?: (session: DashboardSession) => void;
  onCompleteSession: (session: DashboardSession) => Promise<unknown>;
  onRestoreSession: (session: DashboardSession) => Promise<void>;
  onSessionAction: (session: DashboardSession, action: SessionRowAction) => Promise<unknown>;
}

export function SessionRow({
  projectFilterId,
  deskMemberCount,
  session,
  onOpenTerminal,
  onCompleteSession,
  onRestoreSession,
  onSessionAction,
}: SessionRowProps) {
  const title = getSessionTitle(session);
  const canAttach =
    session.runtimeAlive && !isTerminalSession(session) && Boolean(session.tmuxSession);
  const attentionLevel = getAttentionLevel(session);
  const showRestore =
    (attentionLevel === "stopped" || attentionLevel === "error") &&
    isRestorable(session) &&
    !isTokenBudgetBlocked(session);

  const prLink = session.links.find((l) => isReviewLinkLabel(l.label));
  const trackerLink = session.links.find((l) => isTrackerLinkLabel(l.label));
  const prInfo = useSessionLinkPrInfo(prLink);
  const reviewProvider = prLink ? reviewProviderFromUrl(prLink.url) : null;
  const [mergedAfterMerge, setMergedAfterMerge] = useState(false);
  // merged and closed are disjoint (github-pr-status.ts discriminates on
  // node.merged, not node.state), so both states can gate done alongside.
  const showDone =
    (prInfo.state === "merged" || prInfo.state === "closed" || mergedAfterMerge) &&
    canComplete(session);
  const showMerge =
    reviewProvider === "github" && Boolean(prLink) && prInfo.canMerge && !mergedAfterMerge;
  const hasWake = Boolean(session.scheduledWake || session.intervalWake || session.dailyWake);
  const [completing, setCompleting] = useState(false);
  const [merging, setMerging] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [activePopover, setActivePopover] = useState<ActiveRowPopover>(null);
  const isAttentionState = session.state === "needs_input";
  const hasSeenAttention = isAttentionState && session.hasUnseenAttention === false;
  // Seen attention steps text down one level; opacity would break AA.
  const projectColor = hasSeenAttention
    ? "text-[var(--color-text-secondary)]"
    : "text-[var(--color-text-primary)]";
  const branchColor = hasSeenAttention
    ? "text-[var(--color-text-tertiary)]"
    : "text-[var(--color-text-secondary)]";
  // Override the unlayered global anchor color for idle and hover states.
  const titleColor =
    isAttentionState && !hasSeenAttention
      ? "text-[var(--color-text-primary)]!"
      : "text-[var(--color-text-secondary)]!";

  const togglePopover = (popover: Exclude<ActiveRowPopover, null>) => {
    setActivePopover((current) => (current === popover ? null : popover));
  };
  const closePopover = useCallback(() => setActivePopover(null), []);

  return (
    <DataRow>
      <span
        className={`hidden w-[7rem] shrink-0 truncate font-bold uppercase ${projectColor} sm:inline`}
      >
        {session.projectName}
      </span>

      <TokenCount session={session} align="left" hideEmpty />
      <span className="hidden w-[3.5rem] shrink-0 text-[var(--color-text-tertiary)] md:inline">
        {session.agent}
      </span>

      {deskMemberCount !== undefined && deskMemberCount > 1 ? (
        <span
          className="hidden shrink-0 items-center gap-0.5 border border-[var(--color-border-subtle)] px-1 py-0.5 font-mono text-label tabular-nums leading-none text-[var(--color-text-tertiary)] sm:inline-flex"
          title={`${deskMemberCount} agents on this checkout`}
        >
          <svg
            aria-hidden="true"
            className="h-3 w-3 shrink-0 text-[var(--color-text-tertiary)]"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            viewBox="0 0 24 24"
          >
            <rect height="14" rx="1" width="14" x="8" y="8" />
            <rect height="14" opacity="0.55" rx="1" width="14" x="3" y="3" />
          </svg>
          {deskMemberCount}
        </span>
      ) : null}

      {hasWake ? (
        <WakeIndicator
          open={activePopover === "wake"}
          session={session}
          onToggle={() => togglePopover("wake")}
        />
      ) : null}

      <RunningSidecarIndicator
        open={activePopover === "sidecars"}
        sessionId={session.id}
        sidecars={session.runningSidecars}
        onToggle={() => togglePopover("sidecars")}
      />

      {isAttentionState ? (
        <NeedsInputIndicator
          open={activePopover === "request"}
          session={session}
          sessionHref={buildSessionPath(session.id, projectFilterId)}
          onClose={closePopover}
          onToggle={() => togglePopover("request")}
        />
      ) : null}

      <Link
        className={`min-w-0 flex-1 truncate ${titleColor} hover:text-[var(--color-text-primary)]! hover:no-underline`}
        href={buildSessionPath(session.id, projectFilterId)}
      >
        {title}
      </Link>

      {trackerLink ? (
        <span className="hidden sm:inline-flex">
          <SessionLinkBadge link={trackerLink} />
        </span>
      ) : null}

      {prLink ? (
        <span className="hidden sm:inline-flex">
          <SessionLinkBadge link={prLink} prInfo={prInfo} />
        </span>
      ) : null}

      <TagEditor session={session} variant="dots" />

      {session.status === "budget_limited" ? (
        <Link
          href={buildSessionPath(session.id, projectFilterId)}
          className="shrink-0 font-bold uppercase text-[var(--color-status-attention)]"
          title="Token budget stopped this session. Open it to approve and ignore the limit."
        >
          Budget limited
        </Link>
      ) : null}

      <span
        className={`hidden w-[8rem] shrink-0 truncate text-right font-mono ${branchColor} lg:inline`}
      >
        {session.branch}
      </span>

      <span className="w-[4rem] shrink-0 text-right text-[var(--color-text-tertiary)]">
        {formatRelativeTime(session.lastActivityAt)}
      </span>

      {showDone ? (
        <RowIconButton
          label={`Close session ${session.id}`}
          disabled={completing}
          activeClass="border-[var(--color-border-default)] text-[var(--color-text-secondary)] hover:border-[var(--color-status-ready)] hover:text-[var(--color-status-ready)]"
          onClick={async () => {
            if (completing) return;
            setCompleting(true);
            try {
              await onCompleteSession(session);
            } catch (err) {
              console.error("complete failed", err);
            } finally {
              // Complete can end on a PR dialog instead of removing the row, and
              // cancelling it leaves the row in place. Always release the button.
              setCompleting(false);
            }
          }}
        >
          <svg
            aria-hidden="true"
            className="h-3.5 w-3.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            viewBox="0 0 24 24"
          >
            <path d="M20 6 9 17l-5-5" />
          </svg>
        </RowIconButton>
      ) : showMerge ? (
        <RowIconButton
          label={`Merge PR for ${session.id}`}
          disabled={merging}
          activeClass="border-[var(--color-border-default)] text-[var(--color-text-secondary)] hover:border-[var(--color-status-ready)] hover:text-[var(--color-status-ready)]"
          onClick={async () => {
            if (!prLink) return;
            setMerging(true);
            try {
              const res = await fetch("/api/pr-status/merge", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ url: prLink.url }),
              });
              if (!res.ok) throw new Error(`merge: ${res.status}`);
              primePrInfo(prLink.url, {
                ...prInfo,
                state: "merged",
                canMerge: false,
                fetchedAt: Date.now(),
                stale: false,
              });
              setMergedAfterMerge(true);
            } catch (err) {
              console.error("merge failed", err);
              setMerging(false);
            }
          }}
        >
          <svg
            aria-hidden="true"
            className="h-3.5 w-3.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
            viewBox="0 0 24 24"
          >
            <path d="M7 6a2.5 2.5 0 1 0-2.5 2.5A2.5 2.5 0 0 0 7 6Z" />
            <path d="M19.5 15.5A2.5 2.5 0 1 0 17 18a2.5 2.5 0 0 0 2.5-2.5Z" />
            <path d="M19.5 6A2.5 2.5 0 1 0 17 8.5 2.5 2.5 0 0 0 19.5 6Z" />
            <path d="M7 6h5a5 5 0 0 1 5 5v2.5" />
          </svg>
        </RowIconButton>
      ) : showRestore ? (
        <RowIconButton
          label={`Restore session ${session.id}`}
          disabled={restoring}
          activeClass="border-[var(--color-border-default)] text-[var(--color-text-secondary)] hover:border-[var(--color-status-ready)] hover:text-[var(--color-status-ready)]"
          onClick={async () => {
            if (restoring) return;
            setRestoring(true);
            try {
              await onRestoreSession(session);
            } catch (err) {
              console.error("restore failed", err);
              setRestoring(false);
            }
          }}
        >
          <svg
            aria-hidden="true"
            className="h-3.5 w-3.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
            viewBox="0 0 24 24"
          >
            <path d="M3 12a9 9 0 1 0 3-6.7" />
            <path d="M3 4v6h6" />
            <path d="M10 12h4" />
            <path d="m14 12-2-2" />
            <path d="m14 12-2 2" />
          </svg>
        </RowIconButton>
      ) : (
        <RowIconButton
          label={`Open web terminal for ${session.id}`}
          disabled={!canAttach}
          activeClass="border-[var(--color-border-default)] text-[var(--color-text-secondary)] hover:border-[var(--color-accent)] hover:text-[var(--color-accent)]"
          onClick={() => canAttach && onOpenTerminal?.(session)}
        >
          <svg
            aria-hidden="true"
            className="h-3.5 w-3.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            viewBox="0 0 24 24"
          >
            <path d="M4 6.75A1.75 1.75 0 0 1 5.75 5h12.5A1.75 1.75 0 0 1 20 6.75v10.5A1.75 1.75 0 0 1 18.25 19H5.75A1.75 1.75 0 0 1 4 17.25Z" />
            <path d="m8 10 2.5 2L8 14.5" />
            <path d="M13 15h3" />
          </svg>
        </RowIconButton>
      )}

      <RowActionsMenu onAction={onSessionAction} session={session} />
    </DataRow>
  );
}
