"use client";

import Link from "next/link";
import { useId, useState, type ReactNode } from "react";
import { BusyContent } from "@/components/BusyContent";
import { TerminalIcon } from "@/components/icons/TerminalIcon";
import { ChatIcon } from "@/components/icons/ChatIcon";
import { AccountsIcon } from "@/components/icons/AccountsIcon";
import { SessionSidecarShortcuts } from "@/components/SessionSidecars";
import { useMediaQuery, PHONE_QUERY } from "@/hooks/useMediaQuery";
import { requestAnswers } from "@/lib/request-answers";
import { AlertIcon } from "@/components/icons/AlertIcon";
import {
  CloseSessionIcon,
  EditIcon,
  PauseIcon,
  RestoreIcon,
} from "@/components/icons/SessionActionIcons";
import { BranchIcon, SessionHeaderIcon } from "@/components/icons/SessionHeaderIcons";
import {
  SessionDesk,
  AddDeskAgentIcon,
  deskAgentTitle,
  deskAgentUnavailable,
} from "@/components/SessionDesk";
import {
  SessionHeaderMenu,
  SessionHeaderMenuItem,
  SESSION_MENU_ITEM_CLASS,
  restoreHeaderFocus,
} from "@/components/SessionHeaderMenu";
import { SessionLinkBadge } from "@/components/SessionLinkBadge";
import { SessionMutes } from "@/components/SessionMutes";
import { Skeleton } from "@/components/Skeleton";
import { TagEditor } from "@/components/TagEditor";
import {
  FOCUS_RING_CLASS,
  ICON_BUTTON_CLASS,
  PRIMARY_BUTTON_CLASS,
  SECONDARY_BUTTON_CLASS,
} from "@/design/classes";
import { cn } from "@/lib/cn";
import { truncateMiddle } from "@/lib/format";
import { buildDashboardPath } from "@/lib/project-routes";
import { CLOSE_SESSION_TOOLTIP } from "@/lib/session-lifecycle";
import {
  canComplete,
  canHandoff,
  canPause,
  canRespawn,
  canRecover,
  canReopen,
  isRestorable,
  isTokenBudgetBlocked,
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
  onRename: (returnFocus?: () => void) => void;
  onAddAgent: (returnFocus?: () => void) => void;
  onHandoff: (returnFocus?: () => void) => void;
  onSwitchAccount: () => void;
  onPause: () => Promise<unknown>;
  onRestart: () => Promise<unknown>;
  onRespawn: () => void;
  onLogs: () => void;
  onCopyId: () => void;
  onCopyBranch: (branch: string) => void;
  onComplete: () => Promise<unknown>;
  onKill: () => Promise<unknown>;
  terminalEligible?: boolean;
  onTerminal?: () => void;
  onRestore?: () => Promise<unknown>;
  onReopen?: () => Promise<unknown>;
  onRecover?: () => void;
  onAnswer?: () => void;
  onServices?: () => void;
  onSidecarTerminal?: (target: string) => void;
  onSidecarAction?: (name: string, action: "start" | "stop") => Promise<void>;
  pendingSidecars?: ReadonlySet<string>;
}

type StripAction = {
  id:
    | "restore"
    | "recover"
    | "reopen"
    | "respawn"
    | "answer"
    | "switch-auth"
    | "complete"
    | "pause";
  label: string;
  run: () => void;
  primary?: boolean;
};

const STRIP_BUSY_LABELS: Record<StripAction["id"], string> = {
  restore: "Restoring session",
  recover: "Recovering session",
  reopen: "Reopening session",
  respawn: "Respawning session",
  answer: "Answering request",
  "switch-auth": "Switching account",
  complete: "Closing session",
  pause: "Pausing session",
};
const ENABLED_STRIP_FOREGROUND = "enabled:text-[var(--color-text-primary)]";

function stripActions(props: SessionHeaderProps): StripAction[] {
  const { session, activity, busyAction } = props;
  if (props.onRestore && (isRestorable(session) || busyAction === "restore")) {
    return [
      {
        id: "restore",
        label: isTokenBudgetBlocked(session) ? "Continue anyway" : "Restore",
        run: () => void props.onRestore?.(),
        primary: true,
      },
    ];
  }
  if (props.onRecover && canRecover(session)) {
    return [{ id: "recover", label: "Recover", run: props.onRecover, primary: true }];
  }
  if (props.onReopen && (canReopen(session) || busyAction === "reopen")) {
    return [
      ...(canRespawn(session)
        ? [{ id: "respawn" as const, label: "Edit and respawn", run: props.onRespawn }]
        : []),
      { id: "reopen", label: "Reopen", run: () => void props.onReopen?.(), primary: true },
    ];
  }
  if (canRespawn(session)) {
    return [{ id: "respawn", label: "Edit and respawn", run: props.onRespawn, primary: true }];
  }
  if (
    activity === "needs_input" &&
    session.request &&
    !requestAnswers.consumed(session) &&
    props.onAnswer
  ) {
    return [{ id: "answer", label: "Answer", run: props.onAnswer, primary: true }];
  }
  if (activity === "rate_limited" && canSwitchAuth(session)) {
    return [
      { id: "switch-auth", label: "Switch account", run: props.onSwitchAccount, primary: true },
    ];
  }
  if ((activity === "completed" && canComplete(session)) || busyAction === "complete") {
    return [{ id: "complete", label: "Close Session", run: () => void props.onComplete() }];
  }
  if (canPause(session) || busyAction === "pause") {
    return [{ id: "pause", label: "Pause", run: () => void props.onPause() }];
  }
  return [];
}

function SessionTitle({
  title,
  disabled,
  onRename,
  phone,
}: {
  title: string;
  disabled: boolean;
  onRename: (returnFocus?: () => void) => void;
  phone: boolean;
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
        onClick={(event) => {
          if (disabled) return;
          setTooltip(false);
          const button = event.currentTarget;
          onRename(phone ? undefined : () => restoreHeaderFocus(button));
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
  onReveal,
}: {
  session: DashboardSession;
  closeMenu?: () => void;
  onReveal?: () => void;
}) {
  if (!hasServiceProblems(session)) return null;
  return session.services.length ? (
    <a
      className={cn(
        closeMenu && SESSION_MENU_ITEM_CLASS,
        !closeMenu && styles.stripControl,
        "whitespace-nowrap text-[var(--color-status-attention)] hover:bg-[var(--color-hover-overlay)]",
        FOCUS_RING_CLASS,
      )}
      href="#session-services"
      onClick={() => {
        closeMenu?.();
        onReveal?.();
      }}
      role={closeMenu ? "menuitem" : undefined}
    >
      {!closeMenu ? (
        <span className="sm:hidden">
          <AlertIcon className="size-3.5" />
        </span>
      ) : null}
      <span className={!closeMenu ? "max-sm:sr-only" : undefined}>Service issue</span>
    </a>
  ) : (
    <span className="whitespace-nowrap text-[var(--color-status-attention)]">Service issue</span>
  );
}

function SessionActions({
  session,
  busyAction,
  requestBusy = false,
  moreIcon,
  copyIcon,
  onRename,
  onAddAgent,
  deskSpawning,
  onServices,
  onHandoff,
  onSwitchAccount,
  onPause,
  onRestart,
  onRespawn,
  onLogs,
  onCopyId,
  onComplete,
  onKill,
  hiddenActions,
  phone,
}: SessionHeaderProps & { hiddenActions: ReadonlySet<string>; phone: boolean }) {
  const busy = busyAction !== null;
  const disabled = busy || Boolean(session.lifecyclePending);
  const canStop = canPause(session);
  const terminal = isTerminalSession(session);
  const showComplete = canComplete(session) || busyAction === "complete";
  return (
    <SessionHeaderMenu
      className={phone ? cn(styles.actionMenu, "shrink-0") : "relative shrink-0"}
      disabled={requestBusy}
      anchorToSelectedTab={!phone}
      label={phone ? "More session actions" : "Agent actions"}
      trigger={
        phone ? (
          moreIcon
        ) : (
          <SessionHeaderIcon>
            <path d="m6 9 6 6 6-6" />
          </SessionHeaderIcon>
        )
      }
      triggerClassName={cn(
        ICON_BUTTON_CLASS,
        phone
          ? "size-11 text-[var(--color-text-secondary)] aria-expanded:border-[var(--color-accent)] aria-expanded:text-[var(--color-accent)]"
          : cn(styles.desktopMenuTarget, styles.agentMenuTrigger, "size-5 border-transparent"),
      )}
    >
      {(close, restoreFocus) => {
        const launch = (action: () => void) => () => {
          close();
          action();
        };
        const run = (action: () => Promise<unknown>) => () => {
          void action().finally(close);
        };
        return (
          <>
            {phone ? (
              <SessionHeaderMenuItem
                disabled={disabled}
                icon={<EditIcon />}
                onClick={launch(onRename)}
                shortcut="r"
              >
                Rename
              </SessionHeaderMenuItem>
            ) : null}
            {canHandoff(session) ? (
              <SessionHeaderMenuItem
                busyLabel={busyAction === "handoff" ? "Handing off session" : undefined}
                disabled={disabled}
                icon={
                  <SessionHeaderIcon>
                    <path d="M4 7h13M13 3l4 4-4 4M20 17H7M11 13l-4 4 4 4" />
                  </SessionHeaderIcon>
                }
                onClick={launch(() => onHandoff(phone ? undefined : restoreFocus))}
                title="Pass this task to another agent in the same workspace"
              >
                Handoff to another agent
              </SessionHeaderMenuItem>
            ) : null}
            {phone ? (
              <SessionHeaderMenuItem
                disabled={deskAgentUnavailable(session, busy || deskSpawning)}
                icon={<AddDeskAgentIcon />}
                onClick={launch(onAddAgent)}
                title={deskAgentTitle(session)}
              >
                Add agent to desk
              </SessionHeaderMenuItem>
            ) : null}
            {canSwitchAuth(session) && !hiddenActions.has("switch-auth") ? (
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
            {(canStop || busyAction === "pause") && !hiddenActions.has("pause") ? (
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
                disabled={disabled || session.queuedMessages.coldInputPending}
                icon={<RestoreIcon />}
                onClick={run(onRestart)}
                title="Kill and start the agent again with the same prompt and history"
              >
                Restart session
              </SessionHeaderMenuItem>
            ) : null}
            {canRespawn(session) && !hiddenActions.has("respawn") ? (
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
              {phone && !disabled ? (
                <ServiceIssue closeMenu={close} onReveal={onServices} session={session} />
              ) : null}
            </div>
            {showComplete || !terminal || busyAction === "kill" ? (
              <hr className="my-1 border-[var(--color-border-default)]" />
            ) : null}
            {showComplete && !hiddenActions.has("complete") ? (
              <SessionHeaderMenuItem
                busyLabel={busyAction === "complete" ? "Closing session" : undefined}
                disabled={disabled}
                className={phone ? "text-[var(--color-status-ready)]" : styles.closeMenuAction}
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
                icon={
                  <AlertIcon className={cn("size-3.5 shrink-0", !phone && styles.killMenuIcon)} />
                }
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
  const phone = useMediaQuery(PHONE_QUERY);
  const actions = stripActions(props);
  const hiddenActions = new Set(phone ? [] : actions.map((action) => action.id));
  const mutationDisabled = busyAction !== null || Boolean(session.lifecyclePending);
  const agentMenu = <SessionActions {...props} hiddenActions={hiddenActions} phone={phone} />;
  const stripControls = (
    <>
      {props.terminalEligible ? (
        <button
          aria-label="Terminal"
          className={cn(SECONDARY_BUTTON_CLASS, ENABLED_STRIP_FOREGROUND, styles.stripControl)}
          onClick={props.onTerminal}
          type="button"
        >
          <TerminalIcon />
          <span className="max-sm:hidden">Terminal</span>
        </button>
      ) : null}
      {wake}
      <ServiceIssue session={session} onReveal={props.onServices} />
      {props.onSidecarTerminal && props.onSidecarAction ? (
        <SessionSidecarShortcuts
          session={session}
          canAttach={Boolean(props.terminalEligible)}
          busyAction={busyAction}
          pendingSidecars={props.pendingSidecars}
          onTerminal={props.onSidecarTerminal}
          onAction={props.onSidecarAction}
        />
      ) : null}
      {actions.map((action) => (
        <button
          key={action.id}
          aria-label={busyAction === action.id ? STRIP_BUSY_LABELS[action.id] : action.label}
          aria-busy={busyAction === action.id || undefined}
          className={cn(
            action.primary ? PRIMARY_BUTTON_CLASS : SECONDARY_BUTTON_CLASS,
            action.id === "pause" && !action.primary && ENABLED_STRIP_FOREGROUND,
            styles.stripControl,
          )}
          disabled={mutationDisabled}
          onClick={action.run}
          title={action.id === "complete" ? CLOSE_SESSION_TOOLTIP : undefined}
          type="button"
        >
          <BusyContent busy={busyAction === action.id}>
            {action.id === "pause" ? (
              <PauseIcon />
            ) : action.id === "complete" ? (
              <CloseSessionIcon />
            ) : action.id === "respawn" ? (
              <EditIcon />
            ) : action.id === "answer" ? (
              <ChatIcon />
            ) : action.id === "switch-auth" ? (
              <AccountsIcon />
            ) : (
              <RestoreIcon />
            )}
            <span className="max-sm:sr-only">{action.label}</span>
          </BusyContent>
        </button>
      ))}
    </>
  );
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
            phone={phone}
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
          {phone ? wake : null}
        </div>
        {phone ? agentMenu : null}
      </div>
      <SessionDesk
        activity={activity}
        busy={busyAction !== null || deskSpawning}
        key={session.id}
        onAdd={onAddAgent}
        projectId={projectId}
        session={session}
        agentMenu={phone ? null : agentMenu}
        stripControls={stripControls}
        detail={title}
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
