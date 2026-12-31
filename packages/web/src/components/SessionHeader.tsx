"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { BusyContent } from "@/components/BusyContent";
import { ChatIcon } from "@/components/icons/ChatIcon";
import { CheckIcon } from "@/components/icons/CheckIcon";
import { TrashIcon } from "@/components/icons/TrashIcon";
import { AccountsIcon } from "@/components/icons/AccountsIcon";
import { PhoneSidecarLinks, SessionSidecarShortcuts } from "@/components/SessionSidecars";
import { useMediaQuery, SESSION_PHONE_QUERY } from "@/hooks/useMediaQuery";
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
  restoreHeaderFocus,
} from "@/components/SessionHeaderMenu";
import { SessionLinkBadge } from "@/components/SessionLinkBadge";
import { SessionMutes } from "@/components/SessionMutes";
import { TagEditor, TagPlusIcon } from "@/components/TagEditor";
import { useTags } from "@/components/TagsContext";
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
  onCloseTask?: () => Promise<boolean>;
  onKill: () => Promise<unknown>;
  terminalEligible?: boolean;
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

function stripActions(props: SessionHeaderProps, phone: boolean): StripAction[] {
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
    return [
      {
        id: "complete",
        label: phone ? "Close session" : "Close Session",
        run: () => void props.onComplete(),
      },
    ];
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
  const inspectTitle = (button: HTMLButtonElement) => {
    const label = button.firstElementChild ?? button;
    setTooltip(label.scrollWidth > label.clientWidth || label.scrollHeight > label.clientHeight);
  };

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
          onRename(() => restoreHeaderFocus(button));
        }}
        onFocus={(event) => inspectTitle(event.currentTarget)}
        onKeyDown={(event) => {
          if (event.key === "Escape") setTooltip(false);
        }}
        onMouseEnter={(event) => inspectTitle(event.currentTarget)}
        title={tooltip ? undefined : title}
        type="button"
      >
        {phone ? <span className="line-clamp-2">{title}</span> : title}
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

function ServiceIssue({ session, onReveal }: { session: DashboardSession; onReveal?: () => void }) {
  if (!hasServiceProblems(session)) return null;
  return session.services.length ? (
    <a
      className={cn(
        styles.stripControl,
        "whitespace-nowrap text-[var(--color-status-attention)] hover:bg-[var(--color-hover-overlay)]",
        FOCUS_RING_CLASS,
      )}
      href="#session-services"
      onClick={onReveal}
    >
      <span className="sm:hidden">
        <AlertIcon className="size-3.5" />
      </span>
      <span className="max-sm:sr-only">Service issue</span>
    </a>
  ) : (
    <span className="whitespace-nowrap text-[var(--color-status-attention)]">Service issue</span>
  );
}

function SessionActions({
  session,
  busyAction,
  requestBusy = false,
  copyIcon,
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
      className="relative shrink-0"
      disabled={requestBusy}
      anchorToSelectedTab
      label="Agent actions"
      phoneMenu={phone ? "agent" : undefined}
      trigger={
        <SessionHeaderIcon>
          <path d="m6 9 6 6 6-6" />
        </SessionHeaderIcon>
      }
      triggerClassName={cn(
        ICON_BUTTON_CLASS,
        phone
          ? cn(styles.phoneAgentTarget, styles.agentMenuTrigger, "border-transparent")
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
            {canHandoff(session) ? (
              <SessionHeaderMenuItem
                busyLabel={busyAction === "handoff" ? "Handing off session" : undefined}
                disabled={disabled}
                icon={
                  <SessionHeaderIcon>
                    <path d="M4 7h13M13 3l4 4-4 4M20 17H7M11 13l-4 4 4 4" />
                  </SessionHeaderIcon>
                }
                onClick={launch(() => onHandoff(restoreFocus))}
                title="Pass this task to another agent in the same workspace"
              >
                Handoff to another agent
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
            {showComplete || !terminal || busyAction === "kill" ? (
              <hr className="my-1 border-[var(--color-border-default)]" />
            ) : null}
            {showComplete && !hiddenActions.has("complete") ? (
              <SessionHeaderMenuItem
                busyLabel={busyAction === "complete" ? "Closing session" : undefined}
                disabled={disabled}
                className={phone ? "text-[var(--color-status-ready)]" : styles.closeMenuAction}
                icon={phone ? <CheckIcon className="size-3.5" /> : <CloseSessionIcon />}
                onClick={run(onComplete)}
                title={CLOSE_SESSION_TOOLTIP}
              >
                {phone ? "Close session" : "Close Session"}
              </SessionHeaderMenuItem>
            ) : null}
            {!terminal || busyAction === "kill" ? (
              <SessionHeaderMenuItem
                busyLabel={busyAction === "kill" ? "Killing session" : undefined}
                disabled={disabled}
                className="text-[var(--color-status-error)]"
                icon={
                  phone ? (
                    <TrashIcon className="size-3.5" />
                  ) : (
                    <AlertIcon className={cn("size-3.5 shrink-0", styles.killMenuIcon)} />
                  )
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

export function SessionBackLink({ projectId }: { projectId?: string }) {
  return (
    <Link
      aria-label="Back to dashboard"
      title="Back to dashboard"
      className={cn(ICON_BUTTON_CLASS, styles.back)}
      href={buildDashboardPath(projectId)}
    >
      <SessionHeaderIcon>
        <path d="m15 18-6-6 6-6" />
      </SessionHeaderIcon>
    </Link>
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
  const phone = useMediaQuery(SESSION_PHONE_QUERY);
  const { catalog, catalogStatus, isPending } = useTags();
  const taskButton = useRef<HTMLButtonElement>(null);
  const [tagOpener, setTagOpener] = useState<HTMLElement | null>(null);
  useEffect(() => setTagOpener(null), [phone, session.id, session.lifecycle?.instanceId]);
  const hasTags = session.tags.length > 0;
  const hasContext = links.length > 0 || hasTags;
  const actions = stripActions(props, phone);
  const hiddenActions = new Set(actions.map((action) => action.id));
  const mutationDisabled = busyAction !== null || Boolean(session.lifecyclePending);
  const canAddTag =
    phone &&
    !hasTags &&
    !mutationDisabled &&
    !isPending(session) &&
    (catalogStatus ?? "success") === "success" &&
    catalog.length > 0;
  const agentMenu = <SessionActions {...props} hiddenActions={hiddenActions} phone={phone} />;
  const stripControls = (
    <>
      {!phone ? wake : null}
      <ServiceIssue session={session} onReveal={props.onServices} />
      {phone ? (
        <PhoneSidecarLinks session={session} pendingSidecars={props.pendingSidecars} />
      ) : props.onSidecarTerminal && props.onSidecarAction ? (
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
            styles.stripControl,
            phone
              ? cn("disabled:opacity-50", FOCUS_RING_CLASS)
              : cn(
                  action.primary ? PRIMARY_BUTTON_CLASS : SECONDARY_BUTTON_CLASS,
                  !action.primary && styles.stripAction,
                ),
          )}
          disabled={mutationDisabled}
          onClick={action.run}
          title={action.id === "complete" ? CLOSE_SESSION_TOOLTIP : undefined}
          type="button"
        >
          <span
            className={
              phone
                ? cn(
                    styles.stripButtonInk,
                    action.primary ? PRIMARY_BUTTON_CLASS : SECONDARY_BUTTON_CLASS,
                  )
                : "contents"
            }
          >
            <BusyContent busy={busyAction === action.id}>
              {action.id === "pause" ? (
                <PauseIcon />
              ) : action.id === "complete" ? (
                phone ? (
                  <CheckIcon className="size-3.5" />
                ) : (
                  <CloseSessionIcon />
                )
              ) : action.id === "respawn" ? (
                <EditIcon />
              ) : action.id === "answer" ? (
                <ChatIcon />
              ) : action.id === "switch-auth" ? (
                <AccountsIcon />
              ) : (
                <RestoreIcon />
              )}
              <span>{action.label}</span>
            </BusyContent>
          </span>
        </button>
      ))}
    </>
  );
  const titleRow = (taskMenu?: ReactNode) => (
    <div className={styles.row}>
      <nav aria-label="Breadcrumb" className={styles.crumb}>
        <SessionBackLink projectId={projectId} />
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
        <SessionTitle
          disabled={Boolean(session.lifecyclePending) || busyAction !== null}
          title={title}
          onRename={onRename}
          phone={phone}
        />
      </nav>
      {!phone ? (
        <>
          <div className={cn(styles.tags, "shrink-0")}>
            <TagEditor session={session} variant="header" />
          </div>
          <div className={styles.access}>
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
          </div>
        </>
      ) : null}
      {taskMenu}
    </div>
  );
  return (
    <header role="banner">
      {!phone ? titleRow() : null}
      <SessionDesk
        activity={activity}
        busy={busyAction !== null || deskSpawning}
        key={session.id}
        onAdd={onAddAgent}
        projectId={projectId}
        session={session}
        agentMenu={agentMenu}
        stripControls={stripControls}
        phoneHeading={({ closedCount, showClosed, onToggleClosed }) => (
          <>
            {titleRow(
              <SessionHeaderMenu
                className={styles.actionMenu}
                label="Task actions"
                phoneMenu="task"
                triggerRef={taskButton}
                trigger={props.moreIcon}
                triggerClassName={cn(ICON_BUTTON_CLASS, styles.phoneHeaderTarget)}
              >
                {(close, restoreFocus) => (
                  <>
                    <SessionHeaderMenuItem
                      disabled={deskAgentUnavailable(session, mutationDisabled || deskSpawning)}
                      icon={<AddDeskAgentIcon />}
                      onClick={() => {
                        close();
                        onAddAgent(restoreFocus);
                      }}
                      title={deskAgentTitle(session)}
                    >
                      Add agent
                    </SessionHeaderMenuItem>
                    {canAddTag ? (
                      <SessionHeaderMenuItem
                        icon={<TagPlusIcon className="size-4" />}
                        onClick={() => {
                          close();
                          setTagOpener(taskButton.current);
                        }}
                      >
                        Add tag
                      </SessionHeaderMenuItem>
                    ) : null}
                    {closedCount > 0 ? (
                      <SessionHeaderMenuItem
                        icon={
                          <SessionHeaderIcon>
                            <circle cx="12" cy="12" r="10" />
                            <path d="M12 7v5l3 2" />
                          </SessionHeaderIcon>
                        }
                        onClick={() => {
                          onToggleClosed();
                          close();
                          restoreFocus();
                        }}
                      >
                        {showClosed ? "Hide closed" : `Show closed · ${closedCount}`}
                      </SessionHeaderMenuItem>
                    ) : null}
                    {props.onCloseTask && (canComplete(session) || busyAction === "complete") ? (
                      <>
                        <hr className="my-1 border-[var(--color-border-default)]" />
                        <SessionHeaderMenuItem
                          busyLabel={busyAction === "complete" ? "Closing task" : undefined}
                          disabled={mutationDisabled}
                          icon={<CloseSessionIcon />}
                          onClick={() => {
                            close();
                            void props.onCloseTask?.();
                          }}
                        >
                          Close task
                        </SessionHeaderMenuItem>
                      </>
                    ) : null}
                  </>
                )}
              </SessionHeaderMenu>,
            )}
            <div
              role={hasContext ? "navigation" : undefined}
              aria-label={hasContext ? "Task" : undefined}
              className={hasContext ? styles.phoneTaskContext : "contents"}
            >
              {links.map((link) => (
                <SessionLinkBadge key={link.url} link={link} phone />
              ))}
              <TagEditor
                key={`${session.id}:${session.lifecycle?.instanceId ?? ""}`}
                disabled={mutationDisabled}
                session={session}
                variant="sheet"
                sheet={{
                  opener: tagOpener,
                  onOpen: setTagOpener,
                  onClose: () => {
                    setTagOpener(null);
                    if (!tagOpener?.isConnected) taskButton.current?.focus({ preventScroll: true });
                  },
                }}
              />
            </div>
          </>
        )}
      />
    </header>
  );
}
