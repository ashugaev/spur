"use client";

import { useState, type ReactNode } from "react";
import { FOCUS_RING_CLASS, HARD_WRAP_TEXT_CLASS, ICON_BUTTON_CLASS } from "@/design/classes";
import { formatRelativeTime } from "@/lib/format";
import { extractLinkId, isTrackerLinkLabel } from "@/lib/link-icons";
import { parseSessionPromptView, type SessionPromptView } from "@/lib/session-prompt";
import type { DashboardSession } from "@/lib/types";
import { CopyIcon } from "./icons/CopyIcon";
import { SessionHeaderIcon } from "./icons/SessionHeaderIcons";
import { TodoIcon } from "./icons/TodoIcon";
import { artifactUrl } from "./SessionActionDialogs";
import { activeTodoItems, SessionTodo, type useSessionTodo } from "./SessionTodo";

type PromptProps = {
  session: DashboardSession;
  onCopy: (label: string, value: string) => Promise<void>;
};

type TaskProps = PromptProps & {
  todo: ReturnType<typeof useSessionTodo>;
  onOpen?: (button: HTMLButtonElement) => void;
};

function PromptSection({
  label,
  value,
  onCopy,
  phone,
  children,
  count,
}: {
  label: string;
  value: string;
  onCopy: PromptProps["onCopy"];
  phone: boolean;
  children?: ReactNode;
  count?: number;
}) {
  const copyLabel = `Copy ${label.toLowerCase()}`;
  return (
    <div className={phone ? "px-3.5 py-2.5" : undefined}>
      <div className="flex items-center justify-between gap-2 text-[var(--color-text-secondary)]">
        <span className="text-label font-bold uppercase tracking-label">
          {label}
          {count !== undefined ? ` · ${count}` : null}
        </span>
        {value ? (
          <button
            type="button"
            aria-label={copyLabel}
            title={copyLabel}
            className={
              phone
                ? `${FOCUS_RING_CLASS} -my-3 -mr-3 grid size-11 shrink-0 place-items-center`
                : `${ICON_BUTTON_CLASS} size-6 active:scale-[0.97]`
            }
            onClick={() => void onCopy(label, value)}
          >
            <CopyIcon className="size-3" />
          </button>
        ) : null}
      </div>
      <div
        className={`mt-1 space-y-1 ${HARD_WRAP_TEXT_CLASS} ${phone ? "text-meta text-[var(--color-text-primary)]" : "text-[var(--color-text-secondary)]"}`}
      >
        {children ?? <p>{value}</p>}
      </div>
    </div>
  );
}

function PromptSections({
  view: { task, handoff, selfDestructLabel },
  onCopy,
  phone = false,
  attachments,
}: {
  view: SessionPromptView;
  onCopy: PromptProps["onCopy"];
  phone?: boolean;
  attachments?: ReactNode;
}) {
  const source = handoff ? `From ${handoff.sourceAgent} · ${handoff.sourceSessionId}` : "";
  return (
    <>
      {task || attachments ? (
        <PromptSection label="Task" value={task} onCopy={onCopy} phone={phone}>
          {task ? <p className={HARD_WRAP_TEXT_CLASS}>{task}</p> : null}
          {attachments}
        </PromptSection>
      ) : null}
      {handoff ? (
        <PromptSection
          label="Handoff"
          value={[source, handoff.notes].filter(Boolean).join("\n\n")}
          onCopy={onCopy}
          phone={phone}
        >
          <p>{source}</p>
          {handoff.notes ? <p>{handoff.notes}</p> : null}
        </PromptSection>
      ) : null}
      {selfDestructLabel ? (
        <PromptSection
          label="Auto-close conditions"
          value={`Close this session when ${selfDestructLabel}.`}
          onCopy={onCopy}
          phone={phone}
        />
      ) : null}
    </>
  );
}

export function PromptDetails({ session, onCopy }: PromptProps) {
  const view = parseSessionPromptView(session);
  if (!view.task && !view.handoff && !view.selfDestructLabel) return null;
  return (
    <details className="order-3 min-w-0 border-t border-[var(--color-border-default)]">
      <summary
        tabIndex={0}
        className={`${FOCUS_RING_CLASS} cursor-pointer py-3 font-bold uppercase tracking-label text-[var(--color-text-secondary)]`}
      >
        Task &amp; Handoff
      </summary>
      <div className="space-y-3 pb-3">
        <PromptSections view={view} onCopy={onCopy} />
      </div>
    </details>
  );
}

function TaskHeading({ session }: { session?: DashboardSession }) {
  const tracker = session?.links.find((link) => isTrackerLinkLabel(link.label));
  const time =
    session && Number.isFinite(Date.parse(session.createdAt))
      ? formatRelativeTime(session.createdAt)
      : null;
  return (
    <div
      className={`flex min-w-0 flex-wrap items-center gap-x-2 text-[var(--color-text-secondary)] ${session ? "text-meta" : "text-label"}`}
    >
      <h2 className="font-bold uppercase tracking-label text-[var(--color-text-primary)]">Task</h2>
      {tracker ? (
        <a
          href={tracker.url}
          target="_blank"
          rel="noreferrer"
          className={`${FOCUS_RING_CLASS} ${HARD_WRAP_TEXT_CLASS} inline-flex min-h-11 items-center hover:underline`}
        >
          {tracker.label === "jira" ? "Jira" : "Tracker"} {extractLinkId(tracker)}
        </a>
      ) : null}
      {session && time ? (
        <time dateTime={session.createdAt}>
          {tracker ? "· " : ""}
          {time}
        </time>
      ) : null}
    </div>
  );
}

function Chevron() {
  return (
    <SessionHeaderIcon>
      <path d="m9 5 7 7-7 7" />
    </SessionHeaderIcon>
  );
}

function TaskSummary({
  todo,
  onOpen,
  view,
  stepCount,
  attachmentCount,
}: {
  todo: TaskProps["todo"];
  onOpen: NonNullable<TaskProps["onOpen"]>;
  view: SessionPromptView;
  stepCount: number;
  attachmentCount: number;
}) {
  const { projection, resolved, error } = todo;
  const current = projection && activeTodoItems(projection)[0];
  const total = projection?.counts.total ?? 0;
  const rows = [
    {
      label: "Handoff",
      text: view.handoff && `from ${view.handoff.sourceAgent} · ${view.handoff.sourceSessionId}`,
    },
    { label: "Auto-close", text: view.selfDestructLabel && `when ${view.selfDestructLabel}` },
    { label: "Steps", text: stepCount ? `${stepCount} queued after this turn` : null },
    { label: "Attachments", text: !view.task && attachmentCount ? String(attachmentCount) : null },
  ];
  const hasTask = !!view.task || rows.some((row) => row.text);
  if (!hasTask && !total && !error) return null;
  return (
    <div className="text-meta tracking-normal text-[var(--color-text-secondary)]">
      {total || error ? (
        <button
          type="button"
          className={`${FOCUS_RING_CLASS} relative flex min-h-11 w-full items-center gap-2 px-4 text-left`}
          data-session-pane="task"
          onClick={(event) => onOpen(event.currentTarget)}
        >
          <TodoIcon />
          <span className="sr-only">ToDo</span>
          {total ? (
            <>
              <b className="shrink-0 font-bold tabular-nums text-[var(--color-text-primary)]">
                {resolved}/{total}
              </b>
              <span
                aria-hidden="true"
                className="absolute bottom-0 left-0 h-0.5 bg-[var(--color-status-ready)]"
                style={{ width: `${(resolved / total) * 100}%` }}
              />
            </>
          ) : null}
          {current?.status === "held" ? (
            <span className="size-1.5 shrink-0 rounded-dot bg-[var(--color-status-attention)]">
              <span className="sr-only">Held</span>
            </span>
          ) : null}
          <span className="min-w-0 flex-1 truncate">
            {error ? "ToDo unavailable" : (current?.text ?? "Resolved")}
          </span>
          <Chevron />
        </button>
      ) : null}
      {hasTask ? (
        <section
          aria-label="Task"
          className="border-t border-[var(--color-border-default)] px-4 py-3"
        >
          <TaskHeading />
          {view.task ? (
            <button
              type="button"
              data-session-pane="task"
              className={`${FOCUS_RING_CLASS} min-h-11 w-full pb-3 pt-1 text-left`}
              onClick={(event) => onOpen(event.currentTarget)}
            >
              <span className={`block ${HARD_WRAP_TEXT_CLASS}`}>{view.task}</span>
            </button>
          ) : null}
          {rows.map(({ label, text }) =>
            text ? (
              <button
                key={label}
                data-session-pane="task"
                type="button"
                className={`${FOCUS_RING_CLASS} flex min-h-11 w-full items-center gap-2 text-left`}
                onClick={(event) => onOpen(event.currentTarget)}
              >
                <span className="w-19 shrink-0">{label}</span>
                <span className="min-w-0 flex-1 truncate">{text}</span>
                <Chevron />
              </button>
            ) : null,
          )}
        </section>
      ) : null}
    </div>
  );
}

export function SessionTask({ session, todo, onCopy, onOpen }: TaskProps) {
  const [showRaw, setShowRaw] = useState(false);
  const view = parseSessionPromptView(session);
  const steps = session.queuedMessages.pipelineMessages?.filter((step) => step.trim()) ?? [];
  const attachments = session.artifacts.filter((file) =>
    session.startupAttachmentIds.includes(file.id),
  );
  const hasRawPrompt = session.prompt.trim().length > 0;
  if (onOpen)
    return (
      <TaskSummary
        todo={todo}
        onOpen={onOpen}
        view={view}
        stepCount={steps.length}
        attachmentCount={attachments.length}
      />
    );
  return (
    <div className="space-y-4 px-4 pb-4 text-meta">
      <div className="flex min-h-11 flex-wrap items-center justify-between gap-x-2">
        <TaskHeading session={session} />
        {hasRawPrompt ? (
          <button
            className={`${FOCUS_RING_CLASS} min-h-11 text-[var(--color-accent)]`}
            type="button"
            aria-expanded={showRaw}
            onClick={() => setShowRaw((shown) => !shown)}
          >
            Raw prompt
          </button>
        ) : null}
      </div>
      <div className="divide-y divide-[var(--color-border-subtle)]">
        {showRaw && hasRawPrompt ? (
          <PromptSection label="Raw prompt" value={session.prompt} onCopy={onCopy} phone />
        ) : null}
        <PromptSections
          view={view}
          onCopy={onCopy}
          phone
          attachments={
            attachments.length ? (
              <div className="flex flex-wrap gap-x-1.5">
                {attachments.map((file) => (
                  <a
                    key={file.id}
                    className={`${FOCUS_RING_CLASS} flex min-h-11 min-w-0 items-center`}
                    href={artifactUrl(session.id, file.id)}
                    target="_blank"
                    rel="noreferrer"
                  >
                    <span
                      className={`${HARD_WRAP_TEXT_CLASS} border border-[var(--color-border-default)] px-1.5 py-0.5 text-[var(--color-text-secondary)]`}
                    >
                      {file.name}
                    </span>
                  </a>
                ))}
              </div>
            ) : null
          }
        />
        {steps.length ? (
          <PromptSection
            label="Steps"
            count={steps.length}
            value={steps.join("\n")}
            onCopy={onCopy}
            phone
          >
            <ol className="list-decimal pl-4">
              {steps.map((step, index) => (
                <li key={index}>{step}</li>
              ))}
            </ol>
          </PromptSection>
        ) : null}
      </div>
      <SessionTodo sessionId={session.id} todo={todo} phone />
    </div>
  );
}
