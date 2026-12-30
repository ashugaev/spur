"use client";

import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  AGENT_DEFINITION_TOUCH,
  AgentDefinitionEditor,
  validateAgentDraft,
  type AgentDraftValues,
  type DraftIssue,
} from "@/components/AgentDefinitionEditor";
import { BrandGlyph } from "@/components/BrandGlyph";
import { BusyContent } from "@/components/BusyContent";
import { DataRow, DATA_ROW_CLASS } from "@/components/DataRow";
import { IconCloseButton } from "@/components/IconCloseButton";
import { Zone } from "@/components/Zone";
import {
  DANGER_BUTTON_CLASS,
  FOCUS_RING_CLASS,
  INPUT_CLASS,
  PRIMARY_BUTTON_CLASS,
  SECONDARY_BUTTON_CLASS,
} from "@/design/classes";
import { useAgentDefinitionWrites } from "@/hooks/useAgentDefinitionWrites";
import { useDialogFocus } from "@/hooks/useDialogFocus";
import { getAgentDisplayName } from "@/lib/agents";
import {
  readTaskStatusChoices,
  type AgentDefinition,
  type AgentDefinitionInput,
  type AgentDefinitionWrite,
} from "@/lib/agent-definitions-client";
import { PROJECTS_QUERY_KEY, readDashboardResource } from "@/lib/dashboard-sessions";
import { buildDashboardPath } from "@/lib/project-routes";
import type { ProjectInfo } from "@/lib/types";

const FORM_BUTTON = `${SECONDARY_BUTTON_CLASS} ${AGENT_DEFINITION_TOUCH}`;

interface Draft {
  key: string;
  revision: number;
  initial: AgentDraftValues;
  values: AgentDraftValues;
}

function draftValues(agent?: AgentDefinition): AgentDraftValues {
  return {
    id: agent?.id ?? "",
    name: agent?.name ?? "",
    runtime: agent?.runtime ?? "codex",
    model: agent?.model ?? "",
    mode: agent?.mode ?? "",
    prompt: agent?.prompt ?? "",
    maxCopies: String(agent?.maxCopies ?? 1),
    readOnly: agent?.readOnly ?? false,
    onDone: agent?.onDone ?? [],
  };
}

interface Confirmation {
  title: string;
  message: string;
  accept: () => void;
}

function ConfirmDefinitionAction({
  confirmation,
  dismiss,
}: {
  confirmation: Confirmation;
  dismiss: () => void;
}) {
  const panel = useRef<HTMLElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  useDialogFocus({ panelRef: panel, initialRef: cancel, onEscape: dismiss });
  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-[var(--color-modal-backdrop)] p-3">
      <section
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-labelledby="agent-confirm-title"
        className="w-full max-w-[430px] border border-[var(--color-border-strong)] bg-[var(--color-bg-elevated)] shadow-modal"
      >
        <div className="flex items-center justify-between gap-3 border-b border-[var(--color-border-default)] px-4 py-2">
          <h2 id="agent-confirm-title" className="font-bold uppercase">
            {confirmation.title}
          </h2>
          <IconCloseButton label="Close confirmation" onClick={dismiss} />
        </div>
        <div className="space-y-4 p-4">
          <p className="[overflow-wrap:anywhere]">{confirmation.message}</p>
          <div className="flex flex-wrap justify-end gap-2">
            <button type="button" className={FORM_BUTTON} ref={cancel} onClick={dismiss}>
              Cancel
            </button>
            <button
              type="button"
              className={`${DANGER_BUTTON_CLASS} ${AGENT_DEFINITION_TOUCH}`}
              onClick={() => {
                dismiss();
                confirmation.accept();
              }}
            >
              {confirmation.title}
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}

export function AgentDefinitions({ projectId }: { projectId?: string }) {
  const router = useRouter();
  const [project, setProject] = useState(projectId ?? "");
  const [draft, setDraft] = useState<Draft | null>(null);
  const activeDraft = useRef<string | null>(null);
  const [issue, setIssue] = useState<DraftIssue>();
  const [writeError, setWriteError] = useState<string>();
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const [reviewToken, setReviewToken] = useState<symbol>();
  const projects = useQuery({
    queryKey: PROJECTS_QUERY_KEY,
    queryFn: ({ signal }) => readDashboardResource<ProjectInfo>("/api/projects", signal),
    retry: false,
  });
  const writes = useAgentDefinitionWrites(project);
  const { definitions, write } = writes;
  const statuses = useQuery({
    queryKey: ["agent-definition-statuses", project],
    queryFn: ({ signal }) => readTaskStatusChoices(project, signal),
    enabled: Boolean(project),
    retry: false,
  });
  const pending = write?.phase === "writing" || (write?.phase === "recovery" && write.checking);
  const recovery = write?.phase === "recovery" ? write : undefined;
  const recoveryFresh = Boolean(recovery?.fresh && definitions.data);
  const reviewing = recoveryFresh && reviewToken === recovery?.token;
  const latest = reviewing
    ? definitions.data?.find((definition) => definition.id === recovery?.id)
    : undefined;
  const dirty = draft !== null && JSON.stringify(draft.initial) !== JSON.stringify(draft.values);
  const dashboardPath = buildDashboardPath(projectId);
  const projectName = projects.data?.find(({ id }) => id === project)?.name ?? project;

  useEffect(
    () => () => {
      activeDraft.current = null;
    },
    [],
  );
  useEffect(() => {
    if (!dirty) return;
    const protectDraft = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", protectDraft);
    return () => window.removeEventListener("beforeunload", protectDraft);
  }, [dirty]);

  function openDraft(agent?: AgentDefinition) {
    const key = JSON.stringify([project, ...crypto.getRandomValues(new Uint32Array(4))]);
    const initial = draftValues(agent);
    activeDraft.current = key;
    setDraft({ key, revision: agent?.revision ?? 0, initial, values: initial });
    setIssue(undefined);
    setWriteError(undefined);
  }

  function closeDraft() {
    activeDraft.current = null;
    setDraft(null);
    setIssue(undefined);
    setWriteError(undefined);
    setReviewToken(undefined);
  }

  function leaveDraft(accept: () => void) {
    if (!dirty) {
      accept();
      return;
    }
    setConfirmation({
      title: "Discard changes",
      message: draft.values.name
        ? `You have unsaved changes to ${draft.values.name}.`
        : "You have unsaved changes to this definition.",
      accept,
    });
  }

  async function submit(current: Draft, write: AgentDefinitionWrite) {
    setWriteError(undefined);
    const result = await writes.submit(write);
    if (current.key !== activeDraft.current) return;
    if (result.kind === "saved") {
      if (result.agent) openDraft(result.agent);
      else closeDraft();
    } else if (result.kind === "rejected") {
      const verb = write.kind === "save" ? "save" : "delete";
      setWriteError(`Could not ${verb} the definition. ${result.message}`);
      if (write.kind === "save") void statuses.refetch();
    }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft || writes.isLocked()) return;
    const values = draft.values;
    const error = validateAgentDraft(values, statuses.isError ? [] : (statuses.data ?? []));
    setIssue(error);
    if (error) return;
    const input: AgentDefinitionInput = {
      name: values.name,
      runtime: values.runtime,
      ...(values.model ? { model: values.model } : {}),
      ...(values.mode ? { mode: values.mode } : {}),
      prompt: values.prompt,
      maxCopies: Number(values.maxCopies),
      readOnly: values.readOnly,
      onDone: values.onDone,
    };
    void submit(draft, { kind: "save", id: values.id, revision: draft.revision, input });
  }

  function confirmDelete() {
    if (!draft?.revision || writes.isLocked()) return;
    setConfirmation({
      title: "Delete definition",
      message: `Delete ${draft.initial.name} from ${projectName}?`,
      accept: () =>
        void submit(draft, { kind: "delete", id: draft.initial.id, revision: draft.revision }),
    });
  }

  function insertVoice(key: string, field: "name" | "prompt", text: string) {
    if (key !== activeDraft.current || writes.isLocked()) return;
    setIssue(undefined);
    setDraft((current) => {
      if (current?.key !== key) return current;
      const before = current.values[field].trimEnd();
      const separator = field === "prompt" ? "\n" : " ";
      const value = before ? `${before}${separator}${text}` : text;
      return { ...current, values: { ...current.values, [field]: value } };
    });
  }

  const recoveryNotice = recovery ? (
    <div
      role={recovery.reason === "conflict" ? "alert" : "status"}
      className="space-y-2 border-b border-[var(--color-border-subtle)] px-2.5 py-2.5 sm:px-4"
    >
      <p className="text-[var(--color-status-attention)]">
        {recovery.reason === "conflict"
          ? "This definition changed. Review the latest version before saving."
          : `${recovery.kind === "save" ? "Save" : "Delete"} outcome unconfirmed.`}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        {reviewing ? (
          <>
            {!latest ? <p>The definition is absent from the latest project list.</p> : null}
            <button
              type="button"
              className={FORM_BUTTON}
              onClick={() => {
                if (!writes.finishReview(recovery.token)) return;
                const keepCreation = !latest && draft?.revision === 0;
                if (latest) openDraft(latest);
                else if (!keepCreation) closeDraft();
                setReviewToken(undefined);
              }}
            >
              {latest
                ? "Use latest"
                : draft?.revision === 0
                  ? "Return to draft"
                  : "Return to definitions"}
            </button>
            {latest && draft?.revision === 0 ? (
              <button
                type="button"
                className={FORM_BUTTON}
                onClick={() => {
                  if (!writes.finishReview(recovery.token)) return;
                  setDraft({ ...draft, values: { ...draft.values, id: "" } });
                  setReviewToken(undefined);
                }}
              >
                Choose a different ID
              </button>
            ) : null}
          </>
        ) : (
          <button
            type="button"
            className={FORM_BUTTON}
            aria-label={recovery.checking ? "Checking definition status" : undefined}
            disabled={recovery.checking}
            onClick={async () => {
              if (recoveryFresh || (await writes.refresh())) setReviewToken(recovery.token);
            }}
          >
            <BusyContent busy={recovery.checking}>
              {recoveryFresh || recovery.reason === "conflict" ? "Review latest" : "Refresh status"}
            </BusyContent>
          </button>
        )}
        {recovery.readFailed ? <p>Could not refresh definitions. Try again.</p> : null}
      </div>
    </div>
  ) : null;

  const values = reviewing ? (latest ? draftValues(latest) : undefined) : draft?.values;
  const editorKey = reviewing && latest ? `review:${project}:${latest.id}` : draft?.key;
  const showEditor = values !== undefined && editorKey !== undefined;

  return (
    <>
      <div className="flex min-h-dvh flex-col" inert={confirmation ? true : undefined}>
        <header className="border-b border-[var(--color-border-default)] bg-[var(--color-bg-base)]">
          <div className="mx-auto flex min-h-[42px] max-w-[1500px] items-center gap-2.5 px-2 sm:px-6">
            <BrandGlyph />
            <Link
              href={dashboardPath}
              className={`${FORM_BUTTON} inline-flex items-center gap-1.5 text-[var(--color-text-secondary)]! hover:text-[var(--color-text-primary)]! hover:no-underline!`}
              onClick={(event) => {
                if (!dirty) return;
                event.preventDefault();
                leaveDraft(() => router.push(dashboardPath));
              }}
            >
              <span aria-hidden="true">←</span>Dashboard
            </Link>
          </div>
        </header>
        <main className="mx-auto w-full max-w-[1500px] px-2 pb-8 pt-3 sm:px-6 sm:pt-5">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2 sm:mb-4 sm:gap-3">
            <h1 className="text-title font-bold uppercase">Agent definitions</h1>
            <label className="grid min-w-0 gap-0.5 sm:flex sm:items-center sm:gap-2">
              <span className="text-label font-bold uppercase tracking-caps text-[var(--color-text-secondary)]">
                Project
              </span>
              <select
                className={`${INPUT_CLASS} ${AGENT_DEFINITION_TOUCH} max-w-52 py-1.5 sm:min-w-40`}
                value={project}
                onChange={(event) => {
                  const next = event.target.value;
                  leaveDraft(() => {
                    closeDraft();
                    setProject(next);
                  });
                }}
              >
                <option value="">Choose project</option>
                {project && !projects.data?.some(({ id }) => id === project) ? (
                  <option value={project}>{project}</option>
                ) : null}
                {projects.data?.map(({ id, name }) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {projects.isError ? (
            <div
              role="alert"
              className="mb-2 flex flex-wrap items-center gap-2 text-[var(--color-status-error)]"
            >
              <p>Could not load projects.</p>
              <button type="button" className={FORM_BUTTON} onClick={() => void projects.refetch()}>
                Retry projects
              </button>
            </div>
          ) : null}
          <div
            className={
              showEditor
                ? "items-start gap-6 min-[1200px]:grid min-[1200px]:grid-cols-[minmax(0,340px)_minmax(0,1fr)]"
                : "max-w-[760px]"
            }
          >
            <section
              aria-label="Agent definitions list"
              className={showEditor ? "hidden min-w-0 min-[1200px]:block" : "min-w-0"}
            >
              {!project ? (
                <p className="border-b border-[var(--color-border-subtle)] px-2 py-2 text-[var(--color-text-secondary)]">
                  Choose a project to see its agent definitions.
                </p>
              ) : (
                <>
                  <button
                    type="button"
                    className={`${PRIMARY_BUTTON_CLASS} ${AGENT_DEFINITION_TOUCH} mb-2`}
                    disabled={!definitions.data || Boolean(write)}
                    onClick={() => leaveDraft(() => openDraft())}
                  >
                    <span aria-hidden="true">+ </span>New definition
                  </button>
                  {!showEditor && recoveryNotice}
                  {!showEditor && write?.phase === "writing" ? (
                    <p role="status" className="py-2">
                      Definition write in progress…
                    </p>
                  ) : null}
                  <Zone label="Definitions" tone="accent" count={definitions.data?.length ?? 0}>
                    {definitions.isPending && !definitions.data ? (
                      <div role="status" aria-label="Loading agent definitions" aria-busy="true">
                        {[0, 1, 2].map((index) => (
                          <DataRow key={index}>
                            <span className="h-3.5 w-36 animate-pulse bg-[var(--color-bg-elevated)]" />
                          </DataRow>
                        ))}
                      </div>
                    ) : null}
                    {definitions.isError && !recovery ? (
                      <div
                        role="alert"
                        className="flex flex-wrap items-center gap-2 px-2 py-2 text-[var(--color-status-error)]"
                      >
                        <p>Could not load agent definitions.</p>
                        <button
                          type="button"
                          className={FORM_BUTTON}
                          onClick={() => !writes.isLocked() && void definitions.refetch()}
                        >
                          Retry
                        </button>
                      </div>
                    ) : null}
                    {definitions.data?.length === 0 ? (
                      <p className="px-2 py-2 text-[var(--color-text-secondary)]">
                        No agent definitions yet.
                      </p>
                    ) : null}
                    {definitions.data?.map((agent) => (
                      <button
                        key={agent.id}
                        type="button"
                        aria-current={
                          agent.id === draft?.values.id || agent.id === latest?.id
                            ? "true"
                            : undefined
                        }
                        className={`${DATA_ROW_CLASS} ${FOCUS_RING_CLASS} min-h-12 w-full justify-between border-l-2 border-l-transparent text-left hover:bg-[var(--color-hover-overlay)] aria-[current=true]:border-l-[var(--color-accent)] aria-[current=true]:bg-[var(--color-bg-surface)] disabled:cursor-not-allowed disabled:opacity-50`}
                        disabled={Boolean(write)}
                        onClick={() => {
                          if (draft?.revision && draft.initial.id === agent.id) return;
                          leaveDraft(() => openDraft(agent));
                        }}
                      >
                        <span className="min-w-0 [overflow-wrap:anywhere]">
                          <span className="block font-bold">{agent.name}</span>
                          <span className="text-meta text-[var(--color-text-secondary)]">
                            {agent.id}
                          </span>
                        </span>
                        <span className="shrink-0 text-meta capitalize text-[var(--color-text-secondary)]">
                          {getAgentDisplayName(agent.runtime)}
                        </span>
                      </button>
                    ))}
                  </Zone>
                </>
              )}
            </section>
            {showEditor ? (
              <AgentDefinitionEditor
                key={editorKey}
                draftKey={editorKey}
                values={values}
                existing={Boolean(draft?.revision) || reviewing}
                issue={reviewing ? undefined : issue}
                locked={Boolean(write)}
                reviewing={reviewing}
                pending={pending}
                deleting={write?.kind === "delete" && pending}
                statuses={statuses.data ?? []}
                statusState={statuses.isError ? "error" : statuses.isPending ? "loading" : "ready"}
                notice={
                  recoveryNotice ??
                  (writeError ? (
                    <p
                      role="alert"
                      className="border-b border-[var(--color-border-subtle)] px-2.5 py-2 text-[var(--color-status-error)] sm:px-4"
                    >
                      {writeError}
                    </p>
                  ) : null)
                }
                onChange={(next) => {
                  if (writes.isLocked() || editorKey !== activeDraft.current) return;
                  setIssue(undefined);
                  setDraft((current) => (current ? { ...current, values: next } : current));
                }}
                onVoice={(field, text) => insertVoice(editorKey, field, text)}
                onRetryStatuses={() => void statuses.refetch()}
                onBack={() => leaveDraft(closeDraft)}
                onDelete={confirmDelete}
                onSave={save}
              />
            ) : null}
          </div>
        </main>
      </div>
      {confirmation ? (
        <ConfirmDefinitionAction
          confirmation={confirmation}
          dismiss={() => setConfirmation(undefined)}
        />
      ) : null}
    </>
  );
}
