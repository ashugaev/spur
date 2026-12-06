"use client";

import Link from "next/link";
import { useId, useState, type ReactNode } from "react";
import { AlertIcon } from "@/components/icons/AlertIcon";
import {
  CloseSessionIcon,
  EditIcon,
  PauseIcon,
  RestoreIcon,
} from "@/components/icons/SessionActionIcons";
import { BranchIcon, SessionHeaderIcon } from "@/components/icons/SessionHeaderIcons";
import {
  AddDeskAgentIcon,
  SessionDesk,
  deskAgentTitle,
  deskAgentUnavailable,
} from "@/components/SessionDesk";
import {
  SessionHeaderMenu,
  SessionHeaderMenuItem,
  SESSION_MENU_ITEM_CLASS,
} from "@/components/SessionHeaderMenu";
import { SessionLinkBadge } from "@/components/SessionLinkBadge";
import { SessionMutes } from "@/components/SessionMutes";
import { Skeleton } from "@/components/Skeleton";
import { TagEditor } from "@/components/TagEditor";
import { FOCUS_RING_CLASS, ICON_BUTTON_CLASS } from "@/design/classes";
import { cn } from "@/lib/cn";
import { truncateMiddle } from "@/lib/format";
import { buildDashboardPath } from "@/lib/project-routes";
import { CLOSE_SESSION_TOOLTIP } from "@/lib/session-lifecycle";
import {
  canComplete,
  canHandoff,
  canPause,
  canRespawn,
  canSwitchAuth,
  hasServiceProblems,
  isTerminalSession,
  type DashboardSession,
} from "@/lib/types";
import styles from "./SessionHeader.module.css";

interface SessionHeaderProps {
  session: DashboardSession;
  projectId?: string;
  title: string;
  activity: string | null;
  busyAction: string | null;
  requestBusy?: boolean;
  deskSpawning: boolean;
  links: DashboardSession["links"];
  wake: ReactNode;
  copyIcon: ReactNode;
  moreIcon: ReactNode;
  onRename: () => void;
  onAddAgent: () => void;
  onHandoff: () => void;
  onSwitchAccount: () => void;
  onPause: () => Promise<unknown>;
  onRestart: () => Promise<unknown>;
  onRespawn: () => void;
  onLogs: () => void;
  onCopyId: () => void;
  onCopyBranch: (branch: string) => void;
  onComplete: () => Promise<unknown>;
  onKill: () => Promise<unknown>;
}

function SessionTitle({
  title,
  disabled,
  onRename,
}: {
  title: string;
  disabled: boolean;
  onRename: () => void;
}) {
  const tooltipId = useId();
  const [tooltip, setTooltip] = useState(false);
  const inspectTitle = (button: HTMLButtonElement) =>
    setTooltip(
      button.scrollWidth > button.clientWidth || button.scrollHeight > button.clientHeight,
    );

  return (
    <h1
      className="relative min-w-0"
      aria-label={title}
      onMouseLeave={(event) => {
        if (!event.currentTarget.contains(document.activeElement)) setTooltip(false);
      }}
    >
      <button
        aria-describedby={tooltip ? tooltipId : undefined}
        aria-disabled={disabled || undefined}
        aria-label={`Rename: ${title}`}
        className={cn(styles.title, FOCUS_RING_CLASS, disabled && "cursor-not-allowed opacity-50")}
        onBlur={() => setTooltip(false)}
        onClick={() => {
          if (disabled) return;
          setTooltip(false);
          onRename();
        }}
        onFocus={(event) => inspectTitle(event.currentTarget)}
        onKeyDown={(event) => {
          if (event.key === "Escape") setTooltip(false);
        }}
        onMouseEnter={(event) => inspectTitle(event.currentTarget)}
        title={tooltip ? undefined : title}
        type="button"
      >
        {title}
      </button>
      {tooltip ? (
        <span
          className={cn(
            styles.titleTip,
            "absolute z-30 whitespace-normal border border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] p-2 font-normal shadow-overlay",
          )}
          id={tooltipId}
          role="tooltip"
        >
          {title}
        </span>
      ) : null}
    </h1>
  );
}

function ServiceIssue({
  session,
  closeMenu,
}: {
  session: DashboardSession;
  closeMenu?: () => void;
}) {
  if (!hasServiceProblems(session)) return null;
  return session.services.length ? (
    <a
      className={cn(
        closeMenu && SESSION_MENU_ITEM_CLASS,
        "whitespace-nowrap text-[var(--color-status-attention)] hover:bg-[var(--color-hover-overlay)]",
        FOCUS_RING_CLASS,
      )}
      href="#session-services"
      onClick={closeMenu}
      role={closeMenu ? "menuitem" : undefined}
    >
      Service issue
    </a>
  ) : (
    <span className="whitespace-nowrap text-[var(--color-status-attention)]">Service issue</span>
  );
}

function SessionActions({
  session,
  busyAction,
  requestBusy = false,
  deskSpawning,
  moreIcon,
  copyIcon,
  onRename,
  onAddAgent,
  onHandoff,
  onSwitchAccount,
  onPause,
  onRestart,
  onRespawn,
  onLogs,
  onCopyId,
  onComplete,
  onKill,
}: SessionHeaderProps) {
  const busy = busyAction !== null;
  const disabled = busy || Boolean(session.lifecyclePending);
  const canStop = canPause(session);
  const terminal = isTerminalSession(session);
  const showComplete = canComplete(session) || busyAction === "complete";
  return (
    <SessionHeaderMenu
      className={cn(styles.actionMenu, "shrink-0")}
      disabled={requestBusy}
      label="More session actions"
      trigger={moreIcon}
      triggerClassName={cn(
        ICON_BUTTON_CLASS,
        "size-8 text-[var(--color-text-secondary)] aria-expanded:border-[var(--color-accent)] aria-expanded:text-[var(--color-accent)] max-sm:size-11",
      )}
    >
      {(close) => {
        const launch = (action: () => void) => () => {
          close();
          action();
        };
        const run = (action: () => Promise<unknown>) => () => {
          void action().finally(close);
        };
        return (
          <>
            <SessionHeaderMenuItem
              disabled={disabled}
              icon={<EditIcon />}
              onClick={launch(onRename)}
              shortcut="r"
            >
              Rename
            </SessionHeaderMenuItem>
            {canHandoff(session) ? (
              <SessionHeaderMenuItem
                busyLabel={busyAction === "handoff" ? "Handing off session" : undefined}
                disabled={disabled}
                icon={
                  <SessionHeaderIcon>
                    <path d="M4 7h13M13 3l4 4-4 4M20 17H7M11 13l-4 4 4 4" />
                  </SessionHeaderIcon>
                }
                onClick={launch(onHandoff)}
                title="Pass this task to another agent in the same workspace"
              >
                Handoff to another agent
              </SessionHeaderMenuItem>
            ) : null}
            <SessionHeaderMenuItem
              disabled={deskAgentUnavailable(session, busy || deskSpawning)}
              icon={<AddDeskAgentIcon />}
              onClick={launch(onAddAgent)}
              title={deskAgentTitle(session)}
            >
              Add agent to desk
            </SessionHeaderMenuItem>
            {canSwitchAuth(session) ? (
              <SessionHeaderMenuItem
                disabled={disabled}
                icon={
                  <SessionHeaderIcon>
                    <path d="M3 7h14m-4-4 4 4-4 4m8 6H7m4-4-4 4 4 4" />
                  </SessionHeaderIcon>
                }
                onClick={launch(onSwitchAccount)}
                title="Switch credentials in place — the live process rereads the new account on its next request"
              >
                Switch account
              </SessionHeaderMenuItem>
            ) : null}
            {canStop || busyAction === "pause" ? (
              <SessionHeaderMenuItem
                busyLabel={busyAction === "pause" ? "Pausing session" : undefined}
                className="text-[var(--color-status-attention)]"
                disabled={disabled}
                icon={<PauseIcon />}
                onClick={run(onPause)}
                shortcut="p"
              >
                Pause
              </SessionHeaderMenuItem>
            ) : null}
            {canStop || busyAction === "restart" ? (
              <SessionHeaderMenuItem
                busyLabel={busyAction === "restart" ? "Restarting session" : undefined}
                disabled={disabled}
                icon={<RestoreIcon />}
                onClick={run(onRestart)}
                title="Kill and start the agent again with the same prompt and history"
              >
                Restart session
              </SessionHeaderMenuItem>
            ) : null}
            {canRespawn(session) ? (
              <SessionHeaderMenuItem
                busyLabel={busyAction === "respawn" ? "Respawning session" : undefined}
                disabled={disabled}
                icon={<EditIcon />}
                onClick={launch(onRespawn)}
              >
                Edit &amp; Respawn
              </SessionHeaderMenuItem>
            ) : null}
            <SessionMutes sessionId={session.id} disabled={disabled} />
            <SessionHeaderMenuItem
              disabled={requestBusy}
              icon={
                <SessionHeaderIcon>
                  <path d="M4 5h16M4 10h16M4 15h10M4 20h7" />
                </SessionHeaderIcon>
              }
              onClick={launch(onLogs)}
            >
              Logs
            </SessionHeaderMenuItem>
            <SessionHeaderMenuItem
              disabled={requestBusy}
              icon={copyIcon}
              onClick={launch(onCopyId)}
            >
              Copy session id
            </SessionHeaderMenuItem>
            <div className="sm:hidden">
              <TagEditor
                disabled={disabled}
                session={session}
                variant="menu"
                menuItemClassName={SESSION_MENU_ITEM_CLASS}
              />
              {!disabled ? <ServiceIssue closeMenu={close} session={session} /> : null}
            </div>
            {showComplete || !terminal || busyAction === "kill" ? (
              <hr className="my-1 border-[var(--color-border-default)]" />
            ) : null}
            {showComplete ? (
              <SessionHeaderMenuItem
                busyLabel={busyAction === "complete" ? "Closing session" : undefined}
                disabled={disabled}
                className="text-[var(--color-status-ready)]"
                icon={<CloseSessionIcon />}
                onClick={run(onComplete)}
                title={CLOSE_SESSION_TOOLTIP}
              >
                Close Session
              </SessionHeaderMenuItem>
            ) : null}
            {!terminal || busyAction === "kill" ? (
              <SessionHeaderMenuItem
                busyLabel={busyAction === "kill" ? "Killing session" : undefined}
                disabled={disabled}
                className="text-[var(--color-status-error)]"
                icon={<AlertIcon className="size-3.5 shrink-0" />}
                onClick={run(onKill)}
                shortcut="Shift+K"
              >
                Kill
              </SessionHeaderMenuItem>
            ) : null}
          </>
        );
      }}
    </SessionHeaderMenu>
  );
}

export function SessionHeader(props: SessionHeaderProps) {
  const {
    activity,
    busyAction,
    deskSpawning,
    links,
    onAddAgent,
    onCopyBranch,
    onRename,
    projectId,
    session,
    title,
    wake,
  } = props;
  const branch = session.branch;
  return (
    <header role="banner">
      <div className={styles.row}>
        <nav aria-label="Breadcrumb" className={styles.crumb}>
          <Link
            className={cn(
              styles.project,
              "shrink-0 text-meta font-bold uppercase tracking-label text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)]",
              FOCUS_RING_CLASS,
            )}
            href={buildDashboardPath(projectId)}
          >
            {session.projectName}
          </Link>
          <span
            aria-hidden="true"
            className={cn(styles.project, "text-[var(--color-text-tertiary)]")}
          >
            /
          </span>
          <Link
            aria-label="Back to project"
            className={cn(
              styles.back,
              "text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)]",
              FOCUS_RING_CLASS,
            )}
            href={buildDashboardPath(projectId)}
          >
            <SessionHeaderIcon>
              <path d="m15 18-6-6 6-6" />
            </SessionHeaderIcon>
          </Link>
          <SessionTitle
            disabled={Boolean(session.lifecyclePending) || busyAction !== null}
            title={title}
            onRename={onRename}
          />
        </nav>
        <div className={cn(styles.tags, "shrink-0")}>
          <TagEditor session={session} variant="header" />
        </div>
        <div className={cn(styles.access, links.length === 0 && !wake && styles.emptyPhoneAccess)}>
          {links.map((link) => (
            <SessionLinkBadge key={link.url} link={link} />
          ))}
          {branch ? (
            <button
              aria-label={`Copy branch ${branch}`}
              className={cn(
                styles.branch,
                "inline-flex items-center gap-1 whitespace-nowrap text-meta text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)]",
                FOCUS_RING_CLASS,
              )}
              onClick={() => onCopyBranch(branch)}
              title={branch}
              type="button"
            >
              <BranchIcon />
              {truncateMiddle(branch, 34)}
            </button>
          ) : null}
          {hasServiceProblems(session) ? (
            <div className={styles.service}>
              <ServiceIssue session={session} />
            </div>
          ) : null}
          {wake}
        </div>
        <SessionActions {...props} />
      </div>
      <SessionDesk
        activity={activity}
        busy={busyAction !== null || deskSpawning}
        key={session.id}
        onAdd={onAddAgent}
        projectId={projectId}
        session={session}
      />
    </header>
  );
}

export function SessionHeaderSkeleton({ projectId }: { projectId?: string }) {
  return (
    <header aria-busy="true" role="banner">
      <div className={styles.row}>
        <Link
          aria-label="Back to project"
          className={cn("shrink-0", FOCUS_RING_CLASS)}
          href={buildDashboardPath(projectId)}
        >
          <Skeleton className="h-2.5 w-20" label="Loading project" />
        </Link>
        <Skeleton className="h-2.5 w-64 max-w-1/2" label="Loading session title" />
      </div>
      <div className={cn(styles.desk, "items-center")}>
        <Skeleton className="h-5 w-20" label="Loading desk" />
      </div>
    </header>
  );
}
