"use client";

import Link from "next/link";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { ActivityDot, getActivityConfig } from "@/components/ActivityDot";
import { requestAnswers } from "@/lib/request-answers";
import {
  SESSION_MENU_ITEM_CLASS,
  SessionHeaderMenu,
  SessionHeaderMenuItem,
} from "@/components/SessionHeaderMenu";
import {
  DeskAgentMark,
  DeskMoreIcon,
  SessionHeaderIcon,
} from "@/components/icons/SessionHeaderIcons";
import { FOCUS_RING_CLASS, ICON_BUTTON_CLASS } from "@/design/classes";
import { toneBg, toneBorder, toneColor } from "@/design/tone";
import { useMediaQuery, SESSION_PHONE_QUERY } from "@/hooks/useMediaQuery";
import { cn } from "@/lib/cn";
import { truncateMiddle } from "@/lib/format";
import { readResponsePayload } from "@/lib/json-payload";
import { buildSessionPath } from "@/lib/project-routes";
import {
  canUseDeskCheckout,
  isTerminalSession,
  type DashboardSession,
  type SessionDeskMember,
} from "@/lib/types";
import styles from "./SessionHeader.module.css";

const DESK_TAB_CLASS = cn(
  styles.deskTab,
  "flex shrink-0 items-center gap-1.5 border border-transparent px-2.5 text-label font-bold uppercase tracking-label whitespace-nowrap hover:bg-[var(--color-hover-overlay)]",
  FOCUS_RING_CLASS,
);

export function AddDeskAgentIcon() {
  return (
    <SessionHeaderIcon>
      <path d="M12 5v14M5 12h14" />
    </SessionHeaderIcon>
  );
}

export function deskAgentUnavailable(session: DashboardSession, busy: boolean): boolean {
  return busy || Boolean(session.lifecyclePending) || !canUseDeskCheckout(session);
}

export function deskAgentTitle(session: DashboardSession): string {
  return canUseDeskCheckout(session)
    ? "Opens a second agent in this checkout directory with the same branch"
    : "No reusable checkout is available";
}

function describeDeskMember(member: SessionDeskMember): string {
  const closed = isTerminalSession(member);
  const { label } = getActivityConfig(closed ? "closed" : member.state);
  return `${member.agent} · ${member.id} · ${label}${!closed && !member.runtimeAlive ? " · offline" : ""}`;
}

function DeskTab({
  member,
  projectId,
  selected,
  hidden,
  actions,
  phone,
}: {
  member: SessionDeskMember;
  projectId?: string;
  selected: boolean;
  hidden: boolean;
  actions?: ReactNode;
  phone: boolean;
}) {
  const previewId = useId();
  const linkRef = useRef<HTMLAnchorElement>(null);
  const sourceRef = useRef<HTMLPreElement>(null);
  const keyboardDismissed = useRef(false);
  const [requested, setRequested] = useState(false);
  const [prompt, setPrompt] = useState("");
  const [full, setFull] = useState(false);
  const [previewLeft, setPreviewLeft] = useState(0);
  const { id, agent, state } = member;

  useEffect(() => {
    if (selected || hidden || !requested) return undefined;
    const controller = new AbortController();
    const timeout = window.setTimeout(async () => {
      try {
        const result = await fetch(`/api/sessions/${encodeURIComponent(id)}`, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!result.ok) return;
        const payload = await readResponsePayload(result);
        if (
          !controller.signal.aborted &&
          payload &&
          typeof payload === "object" &&
          "prompt" in payload &&
          typeof payload.prompt === "string"
        ) {
          setPrompt(payload.prompt);
        }
      } catch {
        // Navigation remains available when a neighbour has no readable prompt.
      }
    }, 400);
    return () => {
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [hidden, id, requested, selected]);

  useEffect(() => {
    if (full) sourceRef.current?.focus();
  }, [full]);

  function openPreview() {
    if (phone || selected || hidden || keyboardDismissed.current) return;
    const left = linkRef.current?.getBoundingClientRect().left ?? 0;
    const width = Math.min(288, window.innerWidth - 16);
    setPreviewLeft(Math.min(0, window.innerWidth - width - left - 8));
    setRequested(true);
  }

  function closePreview() {
    setRequested(false);
    setPrompt("");
    setFull(false);
  }

  const closed = isTerminalSession(member);
  const accessibleLabel = `${agent} ${id}`;
  const showPreview = requested && prompt && !hidden && !selected;
  const content = (
    <>
      {!selected ? <ActivityDot activity={closed ? "closed" : state} dotOnly size={8} /> : null}
      <DeskAgentMark agent={agent} />
      {phone && id.length > 12 ? `${id.slice(0, 7)}…${id.slice(-4)}` : truncateMiddle(id, 18)}
    </>
  );

  return (
    <div
      aria-hidden={hidden || undefined}
      className={cn("flex shrink-0", hidden ? "invisible absolute left-0" : "relative")}
      data-desk-tab={id}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          keyboardDismissed.current = false;
          closePreview();
        }
      }}
      onFocus={openPreview}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !requested) return;
        event.preventDefault();
        event.stopPropagation();
        keyboardDismissed.current = true;
        closePreview();
        linkRef.current?.focus();
      }}
      onMouseEnter={() => {
        keyboardDismissed.current = false;
        openPreview();
      }}
      onMouseLeave={(event) => {
        if (!event.currentTarget.contains(document.activeElement)) closePreview();
      }}
    >
      {selected ? (
        <div
          aria-current="page"
          className={cn(DESK_TAB_CLASS, styles.selectedDeskTab)}
          title={describeDeskMember(member)}
        >
          <span aria-label={accessibleLabel} className="inline-flex items-center gap-1.5">
            {content}
          </span>
          {actions}
        </div>
      ) : (
        <Link
          aria-current={selected ? "page" : undefined}
          aria-describedby={showPreview && !full ? previewId : undefined}
          aria-label={accessibleLabel}
          className={cn(DESK_TAB_CLASS, selected && styles.selectedDeskTab)}
          data-desk-closed={closed && !selected ? true : undefined}
          href={buildSessionPath(id, projectId)}
          prefetch={false}
          ref={linkRef}
          tabIndex={hidden ? -1 : undefined}
          title={describeDeskMember(member)}
        >
          {content}
        </Link>
      )}
      {showPreview ? (
        <div
          className="absolute top-full z-30 w-72 max-w-[calc(100vw-1rem)] border border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] p-2 shadow-overlay"
          style={{ left: previewLeft }}
        >
          {full ? (
            <pre
              aria-label={`Full prompt for ${accessibleLabel}`}
              className={cn(
                "max-h-60 overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere]",
                FOCUS_RING_CLASS,
              )}
              ref={sourceRef}
              tabIndex={0}
            >
              {prompt}
            </pre>
          ) : (
            <>
              <p
                className="line-clamp-3 whitespace-pre-wrap [overflow-wrap:anywhere]"
                id={previewId}
                role="tooltip"
              >
                {prompt.slice(0, 300)}
              </p>
              <button
                className={cn(
                  "mt-2 text-label font-bold uppercase tracking-meta text-[var(--color-accent)]",
                  FOCUS_RING_CLASS,
                )}
                onClick={() => setFull(true)}
                type="button"
              >
                Show full prompt
              </button>
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}

export function SessionDesk({
  activity,
  busy,
  onAdd,
  projectId,
  session,
  agentMenu,
  stripControls,
  phoneHeading,
}: {
  activity: string | null;
  busy: boolean;
  onAdd: (returnFocus?: () => void) => void;
  projectId?: string;
  session: DashboardSession;
  agentMenu?: ReactNode;
  stripControls?: ReactNode;
  phoneHeading: (controls: {
    closedCount: number;
    showClosed: boolean;
    onToggleClosed: () => void;
  }) => ReactNode;
}) {
  const [showClosed, setShowClosed] = useState(false);
  const [visibleIds, setVisibleIds] = useState<Set<string> | null>(null);
  const navRef = useRef<HTMLElement>(null);
  const phone = useMediaQuery(SESSION_PHONE_QUERY);
  const members = useMemo(() => {
    const current: SessionDeskMember = {
      id: session.id,
      agent: session.agent,
      state: session.state,
      status: session.status,
      runtimeAlive: session.runtimeAlive,
    };
    const projected = (session.deskGroupMembers ?? [])
      .filter((member) => member.status !== "killed" || member.id === current.id)
      .map((member) => (member.id === current.id ? current : member));
    return projected.some((member) => member.id === current.id)
      ? projected
      : [current, ...projected];
  }, [
    session.agent,
    session.deskGroupMembers,
    session.id,
    session.runtimeAlive,
    session.state,
    session.status,
  ]);
  const completedNeighbours = members.filter(
    (member) => member.id !== session.id && member.status === "completed",
  ).length;
  const tabs = useMemo(
    () =>
      showClosed
        ? members
        : members.filter((member) => member.id === session.id || member.status !== "completed"),
    [members, session.id, showClosed],
  );

  useLayoutEffect(() => {
    const nav = navRef.current;
    if (!nav || !phone) return undefined;
    const revealSelected = () => {
      const selected = nav.querySelector<HTMLElement>('[aria-current="page"]');
      if (selected) {
        const viewport = nav.getBoundingClientRect();
        const tab = selected.getBoundingClientRect();
        if (tab.left < viewport.left) nav.scrollLeft -= viewport.left - tab.left;
        else if (tab.right > viewport.right) nav.scrollLeft += tab.right - viewport.right;
      }
    };
    revealSelected();
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(revealSelected);
    observer.observe(nav);
    return () => observer.disconnect();
  }, [phone, session.id]);

  useLayoutEffect(() => {
    const nav = navRef.current;
    if (!nav || phone) return undefined;
    const tabNodes = Array.from(nav.querySelectorAll<HTMLElement>("[data-desk-tab]"));
    const desktopMenu = nav.querySelector<HTMLElement>("[data-desk-menu]");
    const update = () => {
      if (!nav.clientWidth || !desktopMenu) return;
      const current = tabNodes.find((tab) => tab.dataset.deskTab === session.id);
      if (!current) return;
      const { columnGap, paddingLeft, paddingRight } = getComputedStyle(nav);
      const gap = Number.parseFloat(columnGap) || 0;
      let available =
        nav.clientWidth -
        (Number.parseFloat(paddingLeft) || 0) -
        (Number.parseFloat(paddingRight) || 0) -
        desktopMenu.offsetWidth -
        current.offsetWidth -
        gap;
      const visible = new Set([session.id]);
      for (const tab of tabNodes) {
        const id = tab.dataset.deskTab;
        if (!id || id === session.id) continue;
        const width = tab.offsetWidth + gap;
        if (available >= width) {
          visible.add(id);
          available -= width;
        }
      }
      setVisibleIds((previous) =>
        previous && previous.size === visible.size && [...visible].every((id) => previous.has(id))
          ? previous
          : visible,
      );
    };
    update();
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(update);
    observer.observe(nav);
    tabNodes.forEach((node) => observer.observe(node));
    return () => observer.disconnect();
  }, [phone, session.id, tabs]);

  const overflow = tabs.filter((member) => visibleIds && !visibleIds.has(member.id));
  const onToggleClosed = () => setShowClosed((value) => !value);
  const request =
    phone && !requestAnswers.consumed(session)
      ? requestAnswers.authoritativeRequest(session)
      : undefined;
  const config = getActivityConfig(request ? "needs_input" : activity);
  const style = {
    "--desk-tone": toneColor(config.tone),
    "--desk-tint": toneBg(config.tone),
    "--desk-edge": toneBorder(config.tone),
  } as CSSProperties;

  function deskMenu() {
    return (
      <SessionHeaderMenu
        className="relative shrink-0"
        label="Desk actions"
        trigger={<DeskMoreIcon />}
        triggerClassName={cn(
          ICON_BUTTON_CLASS,
          styles.desktopMenuTarget,
          styles.deskMoreTarget,
          "ml-1 size-5 text-[var(--color-text-primary)]",
          "aria-expanded:border-[var(--color-accent)] aria-expanded:text-[var(--color-accent)]",
        )}
      >
        {(close, restoreFocus) => (
          <>
            {overflow.length ? (
              <>
                <div className="px-2 py-1 text-label uppercase tracking-meta text-[var(--color-text-tertiary)]">
                  More agents · {overflow.length}
                </div>
                {overflow.map((member) => (
                  <Link
                    aria-current={member.id === session.id ? "page" : undefined}
                    className={SESSION_MENU_ITEM_CLASS}
                    href={buildSessionPath(member.id, projectId)}
                    key={member.id}
                    onClick={close}
                    role="menuitem"
                    title={describeDeskMember(member)}
                  >
                    {member.id !== session.id ? (
                      <ActivityDot
                        activity={isTerminalSession(member) ? "closed" : member.state}
                        dotOnly
                        size={8}
                      />
                    ) : null}
                    <DeskAgentMark agent={member.agent} />
                    {member.agent} · {truncateMiddle(member.id, 18)}
                    {member.id === session.id ? (
                      <span className="ml-auto text-[var(--color-text-secondary)]">Current</span>
                    ) : null}
                  </Link>
                ))}
                <hr className="my-1 border-[var(--color-border-default)]" />
              </>
            ) : null}
            <SessionHeaderMenuItem
              disabled={deskAgentUnavailable(session, busy)}
              icon={<AddDeskAgentIcon />}
              onClick={() => {
                close();
                onAdd(restoreFocus);
              }}
              title={deskAgentTitle(session)}
            >
              Spawn agent
            </SessionHeaderMenuItem>
            {completedNeighbours > 0 ? (
              <SessionHeaderMenuItem
                icon={
                  <SessionHeaderIcon>
                    <path d="M3 12a9 9 0 1 1 3 6.7M3 5v7h7m2-5v5l3 2" />
                  </SessionHeaderIcon>
                }
                onClick={onToggleClosed}
              >
                {showClosed ? "Hide closed" : `Show closed · ${completedNeighbours}`}
              </SessionHeaderMenuItem>
            ) : null}
          </>
        )}
      </SessionHeaderMenu>
    );
  }

  return (
    <div style={style}>
      {phone
        ? phoneHeading({ closedCount: completedNeighbours, showClosed, onToggleClosed })
        : null}
      <nav className={styles.desk} aria-label={phone ? "Agents" : "Desk"} ref={navRef}>
        {tabs.map((member) => (
          <DeskTab
            hidden={
              !phone &&
              visibleIds !== null &&
              !visibleIds.has(member.id) &&
              member.id !== session.id
            }
            key={member.id}
            member={member}
            projectId={projectId}
            selected={member.id === session.id}
            actions={member.id === session.id ? agentMenu : null}
            phone={phone}
          />
        ))}
        {!phone ? (
          <div className="shrink-0 self-center" data-desk-menu>
            {deskMenu()}
          </div>
        ) : null}
      </nav>
      <div className={styles.strip} data-session-strip>
        {!phone ? (
          <span className="size-1.5 shrink-0 rounded-dot bg-current" aria-hidden="true" />
        ) : null}
        <span className="flex items-center gap-3" role="status">
          {config.label}
          {!session.runtimeAlive && !isTerminalSession(session) ? (
            <span className="text-[var(--color-status-error)]">offline</span>
          ) : null}
        </span>
        <div className={styles.stripActions}>{stripControls}</div>
        {phone && session.error ? (
          <span className="line-clamp-2 basis-full text-body font-normal normal-case tracking-normal text-[var(--color-text-primary)] [overflow-wrap:anywhere]">
            {session.error}
          </span>
        ) : null}
      </div>
    </div>
  );
}
