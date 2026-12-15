"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AGENT_OPTIONS, type AgentName } from "@/lib/agents";
import { AgentSelect } from "@/components/AgentSelect";
import { BusyContent } from "@/components/BusyContent";
import { FileAttachmentTextarea } from "@/components/FileAttachmentTextarea";
import { ModelReasoningField } from "@/components/ModelReasoningField";
import { QuotaOverrideDialog } from "@/components/QuotaOverrideDialog";
import { RecoverActionDialog } from "@/components/RecoverActionDialog";
import { SpawnModal } from "@/components/SpawnModal";
import { SwitchAuthDialog } from "@/components/SwitchAuthDialog";
import { VoiceStatusHint, voicePlaceholder } from "@/components/VoiceInput";
import { useInputHistory } from "@/hooks/useInputHistory";
import { useVoiceInput } from "@/hooks/useVoiceInput";
import {
  fileAttachmentsFromFiles,
  mergeAttachmentsWithinLimit,
  type FileAttachment,
} from "@/lib/file-attachments";
import {
  errorMessage,
  readApiErrorMessage,
  readResponsePayload,
  responseErrorMessage,
} from "@/lib/json-payload";
import {
  initialReasoningIntent,
  serializeReasoningIntent,
  type ReasoningIntent,
} from "@/lib/reasoning-effort";
import { useResolvedSpawnDefaults } from "@/lib/spawn-defaults";
import { buildDeskSpawnPayload, buildRespawnSessionPayload } from "@/lib/spawn-payload";
import {
  isPrimarySubmitHotkey,
  isVoiceToggleHotkey,
  PRIMARY_SUBMIT_HINT,
} from "@/lib/submit-hotkeys";
import {
  isQuotaBlockedPayload,
  isTerminalSession,
  toDashboardSession,
  type DashboardSession,
  type QuotaBlockedPayload,
  type SessionNotRestorablePayload,
  type SpurSessionView,
} from "@/lib/types";

const DESK_SPAWN_PROMPT_HISTORY_STORAGE_KEY = "spur:input-history:desk-spawn-prompt";
const RESPAWN_PROMPT_HISTORY_STORAGE_KEY = "spur:input-history:respawn-prompt";
const HANDOFF_PENDING = "Handoff is still in progress.";
const HANDOFF_UNCONFIRMED =
  "Handoff could not be confirmed. Check the session list before retrying.";

export function artifactUrl(sessionId: string, artifactId: string): string {
  const encodedPath = artifactId
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `/api/sessions/${encodeURIComponent(sessionId)}/artifacts/${encodedPath}`;
}

export function buildLocalRecoverPayload(session: DashboardSession): SessionNotRestorablePayload {
  const availableActions: SessionNotRestorablePayload["availableActions"] = ["force_kill"];
  if (!isTerminalSession(session)) {
    availableActions.push("respawn");
  }
  return {
    code: "session_not_restorable",
    sessionId: session.id,
    reason: `Session ${session.id} is not restorable`,
    availableActions,
  };
}

export type SessionDialogBusy = "handoff" | "respawn" | null;

interface SessionActionDialogsOptions {
  /** Live row for the open dialog's session, so polls refresh it. */
  resolve: (sessionId: string) => DashboardSession | null;
  showErrorToast: (message: string) => void;
  /** A handoff, respawn, or desk spawn created this session. */
  onCreated: (created: { id: string }, action?: "handoff") => void;
  /** Switch auth returned the updated row. */
  onUpdated: (row: SpurSessionView) => void;
  /** Recover's force kill; resolves true once the session is killed. */
  onForceKill: (session: DashboardSession) => Promise<boolean>;
  /** Busy state owned by the page, such as a pending lifecycle action. */
  pageBusy: boolean;
  /** Rows come from the list endpoint, which omits artifacts and Claude accounts. */
  loadFull?: boolean;
  /** Mirrors handoff/respawn busy into the page's own busy state. */
  onBusyChange?: (busy: SessionDialogBusy) => void;
  /** Identifies the detail route that owns an open handoff. */
  routeKey?: string;
}

/** Handoff, Edit & Respawn, Desk agent, Switch auth, and Recover: shared by detail and dashboard. */
export function useSessionActionDialogs({
  resolve,
  showErrorToast,
  onCreated,
  onUpdated,
  onForceKill,
  pageBusy,
  loadFull = false,
  onBusyChange,
  routeKey,
}: SessionActionDialogsOptions) {
  // Snapshot from open time; the live row wins while the page still lists it,
  // unless the snapshot is a pinned full read.
  const [target, setTargetState] = useState<DashboardSession | null>(null);
  const [pinned, setPinned] = useState(false);
  const loadRequestRef = useRef(0);
  const handoffAttemptRef = useRef<{ sourceId: string; pending: boolean } | null>(null);
  const setTarget = (next: DashboardSession, full = false) => {
    if (handoffAttemptRef.current?.pending) {
      showErrorToast(HANDOFF_PENDING);
      return false;
    }
    handoffAttemptRef.current = null;
    loadRequestRef.current += 1;
    setTargetState(next);
    setPinned(full);
    return true;
  };
  const session = target ? (pinned ? target : (resolve(target.id) ?? target)) : null;
  const sessionKey = session?.id ?? "";
  const [busy, setBusyState] = useState<SessionDialogBusy>(null);
  const setBusy = (next: SessionDialogBusy) => {
    setBusyState(next);
    onBusyChange?.(next);
  };

  const [recoverPayload, setRecoverPayload] = useState<SessionNotRestorablePayload | null>(null);

  const [switchAuthOpen, setSwitchAuthOpen] = useState(false);
  const [switchAuthPending, setSwitchAuthPending] = useState(false);
  const [switchAuthError, setSwitchAuthError] = useState<string | null>(null);

  const [respawnOpen, setRespawnOpen] = useState(false);
  const [respawnPrompt, setRespawnPrompt] = useState("");
  const [respawnAgent, setRespawnAgent] = useState<AgentName | null>(null);
  const [respawnModel, setRespawnModel] = useState<string | null>(null);
  const [respawnReasoningIntent, setRespawnReasoningIntent] = useState<ReasoningIntent>(
    initialReasoningIntent(false),
  );
  // Settled/unsettled model resolution, reported by ModelSelect itself.
  // Submit gates on this, not on `respawnModel === null` — a settled-empty
  // catalog also has a null model but is a valid, submittable state.
  const [respawnModelResolved, setRespawnModelResolved] = useState(false);
  const [respawnAttachments, setRespawnAttachments] = useState<FileAttachment[]>([]);
  const [respawnStartupAttachmentIds, setRespawnStartupAttachmentIds] = useState<string[]>([]);

  const [handoffOpen, setHandoffOpen] = useState(false);
  const [handoffNotes, setHandoffNotes] = useState("");
  const [handoffAgent, setHandoffAgent] = useState<AgentName | null>(null);
  const [handoffModel, setHandoffModel] = useState<string | null>(null);
  const [handoffReasoningIntent, setHandoffReasoningIntent] = useState<ReasoningIntent>(
    initialReasoningIntent(false),
  );
  const [handoffModelResolved, setHandoffModelResolved] = useState(false);
  const handoffReady = handoffModelResolved && busy === null && !pageBusy;
  useLayoutEffect(() => {
    setHandoffOpen(false);
    setBusyState((current) => (current === "handoff" ? null : current));
    return () => {
      handoffAttemptRef.current = null;
    };
  }, [routeKey]);
  const dismissHandoff = () => {
    if (!handoffAttemptRef.current?.pending) handoffAttemptRef.current = null;
    setHandoffOpen(false);
  };
  // projectId is empty while the owning modal is closed, so no request fires
  // until it is actually open.
  const respawnSpawnDefaults = useResolvedSpawnDefaults(
    respawnOpen && session ? session.projectId : "",
    respawnAgent ?? "claude",
  );
  const handoffSpawnDefaults = useResolvedSpawnDefaults(
    handoffOpen && session ? session.projectId : "",
    handoffAgent ?? "claude",
  );

  const [deskSpawnOpen, setDeskSpawnOpen] = useState(false);
  const [deskSpawnPrompt, setDeskSpawnPrompt] = useState("");
  const [deskSpawnAgent, setDeskSpawnAgent] = useState<AgentName>("claude");
  const [deskSpawnModel, setDeskSpawnModel] = useState<string | null>(null);
  const [deskSpawnReasoningIntent, setDeskSpawnReasoningIntent] = useState<ReasoningIntent>(
    initialReasoningIntent(false),
  );
  const [deskSpawnModelResolved, setDeskSpawnModelResolved] = useState(false);
  const deskSpawnDefaults = useResolvedSpawnDefaults(
    deskSpawnOpen && session ? session.projectId : "",
    deskSpawnAgent,
  );
  const [deskSpawnBranch, setDeskSpawnBranch] = useState("");
  const [deskSpawnPlanMode, setDeskSpawnPlanMode] = useState(false);
  const [deskSpawnSteps, setDeskSpawnSteps] = useState<{ id: number; value: string }[]>([]);
  const [deskSpawnAttachments, setDeskSpawnAttachments] = useState<FileAttachment[]>([]);
  const [deskSpawning, setDeskSpawning] = useState(false);
  /** account_cooldown refusal text shown in the desk modal with Create anyway. */
  const [deskSpawnQuotaError, setDeskSpawnQuotaError] = useState<string | null>(null);
  const [deskSpawnForcing, setDeskSpawnForcing] = useState(false);
  const [respawnQuotaPayload, setRespawnQuotaPayload] = useState<QuotaBlockedPayload | null>(null);
  const deskSpawningRef = useRef(false);
  const deskSpawnPromptRef = useRef<HTMLTextAreaElement>(null);
  const deskSpawnStepIdRef = useRef(0);
  const deskSpawnHistory = useInputHistory(DESK_SPAWN_PROMPT_HISTORY_STORAGE_KEY);
  const deskSpawnVoice = useVoiceInput({
    contextKey: `desk-spawn:${sessionKey}`,
    onTranscribed: (text) =>
      setDeskSpawnPrompt((current) => (current.trim() ? `${current}\n${text}` : text)),
  });
  const respawningRef = useRef(false);
  const respawnPromptRef = useRef<HTMLTextAreaElement>(null);
  const respawnHistory = useInputHistory(RESPAWN_PROMPT_HISTORY_STORAGE_KEY);
  const respawnVoice = useVoiceInput({
    contextKey: `respawn:${sessionKey}`,
    onTranscribed: (text) =>
      setRespawnPrompt((current) => (current.trim() ? `${current}\n${text}` : text)),
  });
  const handoffNotesRef = useRef<HTMLTextAreaElement>(null);
  const handoffVoice = useVoiceInput({
    contextKey: `handoff:${sessionKey}`,
    onTranscribed: (text) =>
      setHandoffNotes((current) => (current.trim() ? `${current}\n${text}` : text)),
  });

  const respawnVoiceDismiss = respawnVoice.dismissModal;
  useEffect(() => {
    if (respawnOpen) return;
    respawnVoiceDismiss();
  }, [respawnOpen, respawnVoiceDismiss]);

  const handoffVoiceDismiss = handoffVoice.dismissModal;
  useEffect(() => {
    if (handoffOpen) return;
    handoffVoiceDismiss();
  }, [handoffOpen, handoffVoiceDismiss]);

  const startupArtifacts = useMemo(() => {
    const startupAttachmentIds = session?.startupAttachmentIds ?? [];
    return (
      session?.artifacts.filter((artifact) => startupAttachmentIds.includes(artifact.id)) ?? []
    );
  }, [session]);
  const prLink = session?.links.find((link) => link.label === "pr");

  const addFiles = (setter: typeof setRespawnAttachments) => (files: FileList | File[] | null) => {
    void fileAttachmentsFromFiles(files)
      .then((entries) => {
        if (entries.length === 0) return;
        let rejectedMessage: string | null = null;
        setter((prev) => {
          const result = mergeAttachmentsWithinLimit(prev, entries);
          rejectedMessage = result.rejectedMessage;
          return result.attachments;
        });
        if (rejectedMessage) showErrorToast(rejectedMessage);
      })
      .catch(() => {});
  };

  /**
   * List rows omit artifacts. With `loadFull`, Respawn reads the full session
   * first and pins that snapshot.
   */
  const loadTarget = async (target: DashboardSession): Promise<DashboardSession | null> => {
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(target.id)}`, {
        cache: "no-store",
      });
      if (!response.ok)
        throw new Error(await readApiErrorMessage(response, "Failed to load Spur session"));
      const full = toDashboardSession(
        (await response.json()) as SpurSessionView,
        target.projectName,
      );
      return full;
    } catch (loadError) {
      showErrorToast(errorMessage(loadError, "Failed to load Spur session"));
      return null;
    }
  };

  // Synchronous for an already-full row, so the detail page opens in the same tick.
  const withFullTarget = async (
    listed: DashboardSession,
    apply: (target: DashboardSession) => void,
  ) => {
    if (handoffAttemptRef.current?.pending) {
      showErrorToast(HANDOFF_PENDING);
      return;
    }
    const request = ++loadRequestRef.current;
    if (!loadFull) return apply(listed);
    const target = await loadTarget(listed);
    // A newer open superseded this read; never open late or twice.
    if (target && request === loadRequestRef.current) apply(target);
  };

  const openRespawn = (listed: DashboardSession) => withFullTarget(listed, applyRespawn);
  const applyRespawn = (target: DashboardSession) => {
    if (!setTarget(target, loadFull)) return;
    setRespawnPrompt(target.prompt);
    setRespawnStartupAttachmentIds(target.startupAttachmentIds ?? []);
    setRespawnAttachments([]);
    setRespawnAgent(target.agent);
    // Not target.model directly: that would seed an unfiltered value ahead
    // of ModelSelect's resolver, bypassing the isListed() check the `carry`
    // rung otherwise applies. Passing carry lets the resolver re-derive the
    // same value, filtered.
    setRespawnModel(null);
    setRespawnReasoningIntent(initialReasoningIntent(true, target.reasoningEffort));
    setRespawnOpen(true);
  };

  const openHandoff = (target: DashboardSession) => {
    if (handoffAttemptRef.current?.sourceId === target.id) {
      if (!handoffOpen) setHandoffModelResolved(false);
      setHandoffOpen(true);
      return;
    }
    if (!setTarget(target)) return;
    setHandoffNotes("");
    const defaultAgent =
      AGENT_OPTIONS.find((candidate) => candidate !== target.agent) ?? target.agent;
    setHandoffAgent(defaultAgent);
    setHandoffModel(null);
    setHandoffModelResolved(false);
    setHandoffReasoningIntent(
      initialReasoningIntent(defaultAgent === target.agent, target.reasoningEffort),
    );
    setHandoffOpen(true);
  };

  const openDeskSpawn = (target: DashboardSession) => {
    if (!setTarget(target)) return;
    setDeskSpawnAgent(target.agent);
    setDeskSpawnModel(null);
    setDeskSpawnReasoningIntent(initialReasoningIntent(false));
    setDeskSpawnModelResolved(false);
    setDeskSpawnPrompt("");
    setDeskSpawnBranch(target.branch ?? "");
    setDeskSpawnPlanMode(false);
    setDeskSpawnSteps([]);
    setDeskSpawnAttachments([]);
    setDeskSpawnQuotaError(null);
    setDeskSpawnOpen(true);
  };

  const openSwitchAuth = (target: DashboardSession) => {
    if (!setTarget(target)) return;
    setSwitchAuthError(null);
    setSwitchAuthOpen(true);
  };

  const openRecover = (target: DashboardSession, payload = buildLocalRecoverPayload(target)) => {
    if (!setTarget(target)) return;
    setRecoverPayload(payload);
  };

  // The page's kill handler already toasted a failure.
  const forceKill = (target: DashboardSession) => onForceKill(target).catch(() => false);

  const handleRecoverForceKill = async () => {
    if (!session) return;
    if (await forceKill(session)) setRecoverPayload(null);
  };

  const handleRecoverRespawn = async () => {
    if (!session) return;
    const target = session;
    if (!(await forceKill(target))) return;
    setRecoverPayload(null);
    await openRespawn(target);
  };

  const handleRespawn = async (forceQuota = false) => {
    if (respawningRef.current || !session || !respawnAgent) return;
    const target = session;
    const agent = respawnAgent;
    const submitRespawn = async (forceKillSource: boolean) => {
      const nextPrompt = respawnPrompt.trim();
      const payload = buildRespawnSessionPayload(
        {
          prompt: nextPrompt,
          agent,
          model: respawnModel,
          reasoningIntent: respawnReasoningIntent,
          attachments: respawnAttachments,
          startupAttachmentIds: respawnStartupAttachmentIds,
        },
        target.agent,
        forceKillSource,
      );
      const response = await fetch(`/api/sessions/${encodeURIComponent(target.id)}/respawn`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(forceQuota ? { ...payload, forceQuota: true } : payload),
      });
      if (!response.ok) {
        const failure = await readResponsePayload(response);
        if (isQuotaBlockedPayload(failure)) {
          setRespawnQuotaPayload(failure);
          return;
        }
        throw new Error(responseErrorMessage(failure, "Failed to respawn session"));
      }
      const data = (await response.json()) as SpurSessionView;
      respawnHistory.saveEntry(nextPrompt);
      setRespawnQuotaPayload(null);
      setRespawnOpen(false);
      onCreated(data);
    };

    respawningRef.current = true;
    setBusy("respawn");
    try {
      await submitRespawn(false);
    } catch (respawnFirstError) {
      const msg = errorMessage(respawnFirstError, "Failed to respawn session");
      const prefix = "Kill confirmation required";
      if (
        msg.startsWith(prefix) &&
        window.confirm(
          `${msg}\n\nRespawn anyway and discard the old session worktree (including uncommitted changes or unpushed commits)?`,
        )
      ) {
        try {
          await submitRespawn(true);
        } catch (respawnForceError) {
          showErrorToast(errorMessage(respawnForceError, "Failed to respawn session"));
        }
      } else {
        showErrorToast(msg);
      }
    } finally {
      respawningRef.current = false;
      setBusy(null);
    }
  };

  const handleSwitchAuth = async (accountId: string | null, force: boolean) => {
    if (!session) return;
    setSwitchAuthPending(true);
    setSwitchAuthError(null);
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(session.id)}/switch-auth`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(force ? { accountId, force: true } : { accountId }),
      });
      if (!response.ok) {
        throw new Error(await readApiErrorMessage(response, "Failed to switch account"));
      }
      onUpdated((await response.json()) as SpurSessionView);
      setSwitchAuthOpen(false);
    } catch (switchAuthErr) {
      setSwitchAuthError(errorMessage(switchAuthErr, "Failed to switch account"));
    } finally {
      setSwitchAuthPending(false);
    }
  };

  const handleHandoff = async () => {
    if (!session || !handoffAgent || !handoffReady || handoffAttemptRef.current?.pending) return;
    const attempt = { sourceId: session.id, pending: true };
    handoffAttemptRef.current = attempt;
    setBusy("handoff");
    let confirmed = false;
    try {
      const payload: Record<string, unknown> = { agent: handoffAgent };
      // Only the settled-empty-catalog case omits `model`; every other model
      // state (including a manual pick or a resolved default) sends it.
      if (handoffModel !== null) payload.model = handoffModel;
      const reasoningEffort = serializeReasoningIntent(handoffReasoningIntent);
      if (reasoningEffort !== undefined) payload.reasoningEffort = reasoningEffort;
      const notes = handoffNotes.trim();
      if (notes) payload.notes = notes;
      const response = await fetch(
        `/api/sessions/${encodeURIComponent(attempt.sourceId)}/handoff`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        },
      );
      const data = await readResponsePayload(response);
      if (handoffAttemptRef.current !== attempt) return;
      if (!response.ok) {
        const message = responseErrorMessage(data, "Failed to hand off session");
        showErrorToast(response.status === 400 ? message : `${message}\n${HANDOFF_UNCONFIRMED}`);
        return;
      }
      if (
        typeof data !== "object" ||
        data === null ||
        !("id" in data) ||
        typeof data.id !== "string" ||
        !data.id.trim() ||
        data.id === attempt.sourceId
      ) {
        showErrorToast(HANDOFF_UNCONFIRMED);
        return;
      }
      confirmed = true;
      setHandoffOpen(false);
      onCreated({ id: data.id }, "handoff");
    } catch {
      if (handoffAttemptRef.current === attempt) showErrorToast(HANDOFF_UNCONFIRMED);
    } finally {
      if (handoffAttemptRef.current === attempt) {
        attempt.pending = false;
        if (confirmed) handoffAttemptRef.current = null;
        setBusy(null);
      }
    }
  };

  const handleDeskSpawn = async (forceQuota = false) => {
    if (!session || deskSpawningRef.current) return;
    const nextPrompt = deskSpawnPrompt.trim();
    deskSpawningRef.current = true;
    setDeskSpawning(true);
    setDeskSpawnForcing(forceQuota);
    try {
      const payload = buildDeskSpawnPayload(
        {
          prompt: nextPrompt,
          agent: deskSpawnAgent,
          model: deskSpawnModel,
          reasoningIntent: deskSpawnReasoningIntent,
          attachments: deskSpawnAttachments,
          branch: deskSpawnBranch,
          planMode: deskSpawnPlanMode,
          steps: deskSpawnSteps,
        },
        session,
      );

      const response = await fetch("/api/spawn", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(forceQuota ? { ...payload, forceQuota: true } : payload),
      });
      if (!response.ok) {
        const failure = await readResponsePayload(response);
        const message = responseErrorMessage(failure, "Failed to spawn desk agent");
        // A cooldown refusal stays in the modal with Create anyway; other errors toast.
        if (isQuotaBlockedPayload(failure) && failure.code === "account_cooldown") {
          setDeskSpawnQuotaError(message);
          return;
        }
        throw new Error(message);
      }
      const created = (await response.json()) as SpurSessionView;
      deskSpawnHistory.saveEntry(nextPrompt);
      setDeskSpawnQuotaError(null);
      setDeskSpawnOpen(false);
      onCreated(created);
    } catch (deskError) {
      // A later non-cooldown failure must not keep offering Create anyway.
      setDeskSpawnQuotaError(null);
      showErrorToast(errorMessage(deskError, "Failed to spawn desk agent"));
    } finally {
      deskSpawningRef.current = false;
      setDeskSpawning(false);
      setDeskSpawnForcing(false);
    }
  };

  const addDeskSpawnStep = () => {
    deskSpawnStepIdRef.current += 1;
    setDeskSpawnSteps((current) => [...current, { id: deskSpawnStepIdRef.current, value: "" }]);
  };
  const removeDeskSpawnStep = (id: number) => {
    setDeskSpawnSteps((current) => current.filter((step) => step.id !== id));
  };
  const updateDeskSpawnStep = (id: number, value: string) => {
    setDeskSpawnSteps((current) =>
      current.map((step) => (step.id === id ? { ...step, value } : step)),
    );
  };

  const dialogs: ReactNode = session ? (
    <>
      {recoverPayload ? (
        <RecoverActionDialog
          busy={pageBusy || busy !== null || Boolean(session.lifecyclePending)}
          canForceKill={!isTerminalSession(session)}
          onCancel={() => setRecoverPayload(null)}
          onForceKill={() => void handleRecoverForceKill()}
          onRespawn={() => void handleRecoverRespawn()}
          payload={recoverPayload}
        />
      ) : null}
      {switchAuthOpen && session.auth ? (
        <SwitchAuthDialog
          auth={session.auth}
          status={switchAuthPending ? "pending" : switchAuthError ? "error" : "idle"}
          errorMessage={switchAuthError}
          onConfirm={(accountId, force) => void handleSwitchAuth(accountId, force)}
          onCancel={() => setSwitchAuthOpen(false)}
        />
      ) : null}
      {handoffOpen && handoffAgent ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="handoff-modal-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--color-modal-backdrop)]"
          onClick={(event) => {
            if (event.target === event.currentTarget) {
              dismissHandoff();
            }
          }}
        >
          <div
            className="flex w-full max-h-[calc(100vh-1rem)] flex-col overflow-hidden border border-[var(--color-border-default)] bg-[var(--color-bg-base)] p-4 shadow-modal sm:max-h-[calc(100vh-2rem)] sm:w-full sm:max-w-lg sm:p-5"
            onKeyDown={(event) => {
              if (isVoiceToggleHotkey(event)) {
                event.preventDefault();
                handoffVoice.toggleRecording();
                return;
              }
              if (isPrimarySubmitHotkey(event)) {
                event.preventDefault();
                if (!event.repeat) void handleHandoff();
              }
            }}
          >
            <div className="mb-4 flex items-center justify-between">
              <h2
                id="handoff-modal-title"
                className="font-bold uppercase tracking-label text-[var(--color-text-primary)]"
              >
                Handoff
              </h2>
              <button
                className="text-[var(--color-text-tertiary)] transition hover:text-[var(--color-text-primary)]"
                onClick={dismissHandoff}
                type="button"
              >
                ✕
              </button>
            </div>
            {prLink ? (
              <div
                className="mb-3 border border-[var(--color-border-default)] bg-[var(--color-bg-surface)] px-3 py-2 text-meta leading-snug text-[var(--color-text-secondary)]"
                role="note"
              >
                This session links a PR ({prLink.url}). The handoff prompt asks the new agent to
                re-check PR state and CI before closing out.
              </div>
            ) : null}
            <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto">
              <div className="border border-[var(--color-border-default)] bg-[var(--color-bg-surface)] px-3 py-2 text-meta leading-snug text-[var(--color-text-secondary)]">
                Spur builds the main handoff prompt from this session&apos;s task, links, branch,
                and workspace. Add optional notes below.
              </div>
              <div className="flex flex-wrap gap-2">
                <AgentSelect
                  ariaLabel="Handoff agent"
                  onChange={(next) => {
                    if (next === handoffAgent) return;
                    setHandoffAgent(next);
                    setHandoffModel(null);
                    setHandoffModelResolved(false);
                    setHandoffReasoningIntent(
                      next === session.agent ? { kind: "clear" } : initialReasoningIntent(false),
                    );
                  }}
                  value={handoffAgent}
                />
                <div className="contents">
                  <ModelReasoningField
                    submitting={busy === "handoff"}
                    agent={handoffAgent}
                    ariaLabel="Handoff model"
                    carry={{ agent: session.agent, model: session.model }}
                    onChange={setHandoffModel}
                    onValidityChange={setHandoffModelResolved}
                    lifecycle
                    reasoningLabel="Handoff reasoning"
                    reasoningIntent={handoffReasoningIntent}
                    onReasoningChange={setHandoffReasoningIntent}
                    projectReasoningEffort={handoffSpawnDefaults.reasoningEffort}
                    spawnDefaults={handoffSpawnDefaults}
                    value={handoffModel}
                  />
                </div>
              </div>
              <FileAttachmentTextarea
                ariaLabel="Handoff notes"
                attachments={[]}
                clearLabel="Clear handoff notes"
                minHeightClass="min-h-[8rem]"
                onAddFiles={() => {}}
                onChange={setHandoffNotes}
                onRemoveAttachment={() => {}}
                placeholder={voicePlaceholder("Optional notes for the next agent...", handoffVoice)}
                textareaRef={handoffNotesRef}
                value={handoffNotes}
                voice={handoffVoice}
              />
              {handoffVoice.voiceError ? (
                <div className="border border-[var(--color-status-error-border)] bg-[var(--color-status-error-bg)] px-2.5 py-1.5 text-[var(--color-status-error)]">
                  {handoffVoice.voiceError}
                </div>
              ) : null}
              <div className="flex flex-wrap items-start justify-between gap-2">
                <span className="min-w-0 flex-1 text-label text-[var(--color-text-tertiary)]">
                  {handoffVoice.voiceBusy && !handoffVoice.recording ? (
                    <VoiceStatusHint voice={handoffVoice} />
                  ) : null}
                </span>
                <div className="flex flex-wrap items-center justify-end gap-2">
                  <button
                    className="border border-[var(--color-border-default)] bg-[var(--color-bg-surface)] px-3 py-1.5 font-bold uppercase text-[var(--color-text-secondary)] transition hover:text-[var(--color-text-primary)] disabled:opacity-50"
                    disabled={busy === "handoff"}
                    onClick={dismissHandoff}
                    type="button"
                  >
                    Cancel
                  </button>
                  <button
                    aria-busy={busy === "handoff" || undefined}
                    aria-label={busy === "handoff" ? "Handing off session" : undefined}
                    className="inline-flex items-center gap-2 bg-[var(--color-accent)] px-3 py-1.5 font-bold uppercase text-[var(--color-text-inverse)] transition hover:bg-[var(--color-accent-hover)] disabled:opacity-50"
                    disabled={!handoffReady}
                    onClick={() => void handleHandoff()}
                    type="button"
                  >
                    <BusyContent busy={busy === "handoff"}>
                      <span>Handoff</span>
                      <span
                        aria-hidden="true"
                        className="ml-2 whitespace-nowrap font-mono text-label font-medium normal-case tracking-normal text-[var(--color-text-inverse)]/70"
                      >
                        {PRIMARY_SUBMIT_HINT}
                      </span>
                    </BusyContent>
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      ) : null}
      {respawnOpen && respawnAgent ? (
        <SpawnModal
          agent={respawnAgent}
          agentAriaLabel="Respawn agent"
          attachments={respawnAttachments}
          canClose={busy !== "respawn"}
          clearLabel="Clear respawn prompt"
          history={{ entries: respawnHistory.entries, onSelect: setRespawnPrompt }}
          mode={{
            kind: "respawn",
            model: {
              value: respawnModel,
              reasoningIntent: respawnReasoningIntent,
              onReasoningChange: setRespawnReasoningIntent,
              onChange: setRespawnModel,
              spawnDefaults: respawnSpawnDefaults,
              carry: { agent: session.agent, model: session.model },
              onResolvedChange: setRespawnModelResolved,
            },
            artifactSlot:
              startupArtifacts.length > 0 ? (
                <div className="space-y-2">
                  <div className="text-label font-bold uppercase tracking-label text-[var(--color-text-tertiary)]">
                    Keep existing images
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {startupArtifacts.map((artifact) => {
                      const selected = respawnStartupAttachmentIds.includes(artifact.id);
                      return (
                        <button
                          key={artifact.id}
                          className={`relative border ${selected ? "border-[var(--color-accent)]" : "border-[var(--color-border-default)]"}`}
                          onClick={() =>
                            setRespawnStartupAttachmentIds((current) =>
                              current.includes(artifact.id)
                                ? current.filter((id) => id !== artifact.id)
                                : [...current, artifact.id],
                            )
                          }
                          type="button"
                        >
                          <img
                            alt={artifact.name}
                            className="h-9 w-9 object-cover"
                            src={artifactUrl(session.id, artifact.id)}
                          />
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : null,
            noteSlot: prLink ? (
              <div
                className="border border-[var(--color-border-default)] bg-[var(--color-bg-surface)] px-3 py-2 text-meta leading-snug text-[var(--color-text-secondary)]"
                role="note"
              >
                <div>
                  This session links a PR ({prLink.url}). Respawn drops the replaced worktree after
                  success—confirm merges or updates first if needed.
                </div>
              </div>
            ) : null,
          }}
          onAddFiles={addFiles(setRespawnAttachments)}
          onAgentChange={(next) => {
            setRespawnAgent(next);
            setRespawnModel(null);
            setRespawnReasoningIntent(
              next === session.agent ? { kind: "clear" } : initialReasoningIntent(false),
            );
          }}
          onClose={() => setRespawnOpen(false)}
          onPromptChange={setRespawnPrompt}
          onRemoveAttachment={(index) =>
            setRespawnAttachments((current) =>
              current.filter((_, currentIndex) => currentIndex !== index),
            )
          }
          onSubmit={() => void handleRespawn()}
          prompt={respawnPrompt}
          promptPlaceholder="Initial message..."
          promptRef={respawnPromptRef}
          showCancel
          slashEndpoint={`/api/projects/${encodeURIComponent(session.projectId)}/slash-commands?agent=${encodeURIComponent(respawnAgent)}`}
          submitBusyAriaLabel="Respawning session"
          submitDisabled={
            busy === "respawn" ||
            !respawnModelResolved ||
            (!respawnPrompt.trim() &&
              respawnStartupAttachmentIds.length === 0 &&
              respawnAttachments.length === 0)
          }
          submitLabel="Respawn"
          submitting={busy === "respawn"}
          title="Edit & Respawn"
          voice={respawnVoice}
        />
      ) : null}
      {deskSpawnOpen ? (
        <SpawnModal
          agent={deskSpawnAgent}
          agentAriaLabel="Desk spawn agent"
          attachments={deskSpawnAttachments}
          canClose={!deskSpawning}
          clearLabel="Clear desk agent prompt"
          history={{ entries: deskSpawnHistory.entries, onSelect: setDeskSpawnPrompt }}
          mode={{
            kind: "desk",
            model: {
              value: deskSpawnModel,
              reasoningIntent: deskSpawnReasoningIntent,
              onReasoningChange: setDeskSpawnReasoningIntent,
              onChange: setDeskSpawnModel,
              spawnDefaults: deskSpawnDefaults,
              carry: { agent: session.agent, model: session.model },
              onResolvedChange: setDeskSpawnModelResolved,
            },
            branch: { value: deskSpawnBranch, onChange: setDeskSpawnBranch },
            planMode: { value: deskSpawnPlanMode, onChange: setDeskSpawnPlanMode },
            steps: {
              items: deskSpawnSteps,
              onUpdate: updateDeskSpawnStep,
              onAdd: addDeskSpawnStep,
              onRemove: removeDeskSpawnStep,
            },
          }}
          onAddFiles={addFiles(setDeskSpawnAttachments)}
          onAgentChange={(next) => {
            setDeskSpawnAgent(next);
            setDeskSpawnModel(null);
            setDeskSpawnReasoningIntent(initialReasoningIntent(false));
            setDeskSpawnModelResolved(false);
          }}
          onClose={() => setDeskSpawnOpen(false)}
          onPromptChange={setDeskSpawnPrompt}
          onRemoveAttachment={(index) =>
            setDeskSpawnAttachments((current) =>
              current.filter((_, currentIndex) => currentIndex !== index),
            )
          }
          error={
            deskSpawnQuotaError
              ? {
                  message: deskSpawnQuotaError,
                  onDismiss: () => setDeskSpawnQuotaError(null),
                  action: {
                    label: "Create anyway",
                    onClick: () => void handleDeskSpawn(true),
                    busy: deskSpawnForcing,
                  },
                }
              : undefined
          }
          onSubmit={() => void handleDeskSpawn()}
          prompt={deskSpawnPrompt}
          promptAriaLabel="Desk agent prompt"
          promptPlaceholder="First message"
          promptRef={deskSpawnPromptRef}
          showCancel
          slashEndpoint={`/api/projects/${encodeURIComponent(session.projectId)}/slash-commands?agent=${encodeURIComponent(deskSpawnAgent)}`}
          submitBusyAriaLabel="Spawning desk agent"
          submitDisabled={deskSpawning || !deskSpawnModelResolved}
          submitLabel="Spawn"
          submitting={deskSpawning}
          title="Desk agent"
          voice={deskSpawnVoice}
        />
      ) : null}
      {respawnQuotaPayload ? (
        <QuotaOverrideDialog
          busy={busy === "respawn"}
          onCancel={() => setRespawnQuotaPayload(null)}
          onConfirm={() => void handleRespawn(true)}
          payload={respawnQuotaPayload}
          verb="Respawn"
        />
      ) : null}
    </>
  ) : null;

  return {
    busy,
    deskSpawning,
    openHandoff,
    openRespawn,
    openDeskSpawn,
    openSwitchAuth,
    openRecover,
    closeRecover: () => setRecoverPayload(null),
    dialogs,
  };
}
