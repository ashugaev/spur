"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AGENT_OPTIONS, type AgentName } from "@/lib/agents";
import { AgentSelect } from "@/components/AgentSelect";
import { BusyContent } from "@/components/BusyContent";
import { PaperclipIcon } from "@/components/FileAttachmentControls";
import { FileAttachmentTextarea } from "@/components/FileAttachmentTextarea";
import { IconCloseButton } from "@/components/IconCloseButton";
import { ModelReasoningField } from "@/components/ModelReasoningField";
import { RecoverActionDialog } from "@/components/RecoverActionDialog";
import { SpawnModal, type SpawnModalProps } from "@/components/SpawnModal";
import { SwitchAuthDialog } from "@/components/SwitchAuthDialog";
import { VoiceStatusHint, voicePlaceholder } from "@/components/VoiceInput";
import { FOCUS_RING_CLASS, ICON_BUTTON_CLASS } from "@/design/classes";
import { useInputHistory } from "@/hooks/useInputHistory";
import { useMediaQuery, SESSION_PHONE_QUERY } from "@/hooks/useMediaQuery";
import { useSpawnAttachments } from "@/hooks/useSpawnAttachments";
import { useVoiceInput } from "@/hooks/useVoiceInput";
import { formatClockTime } from "@/lib/format";
import { isGitHubPrLinkLabel } from "@/lib/link-icons";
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
import {
  buildDeskSpawnPayload,
  buildRespawnSessionPayload,
  type SpawnAuthChoice,
} from "@/lib/spawn-payload";
import {
  isPrimarySubmitHotkey,
  isVoiceToggleHotkey,
  PRIMARY_SUBMIT_HINT,
} from "@/lib/submit-hotkeys";
import {
  isQuotaBlockedPayload,
  isTerminalSession,
  quotaBlockedUntil,
  toDashboardSession,
  type DashboardSession,
  type QuotaBlockedPayload,
  type SessionNotRestorablePayload,
  type SpurSessionView,
} from "@/lib/types";

const DESK_SPAWN_PROMPT_HISTORY_STORAGE_KEY = "spur:input-history:desk-spawn-prompt";
const RESPAWN_PROMPT_HISTORY_STORAGE_KEY = "spur:input-history:respawn-prompt";

interface LaunchOverrides {
  forceQuota?: true;
  forceKillSource?: true;
}

interface LaunchFailure {
  message: string;
  detail?: string;
  retry?: { label: string; overrides: LaunchOverrides };
}

function quotaFailure(
  payload: QuotaBlockedPayload,
  label: string,
  overrides: LaunchOverrides,
): LaunchFailure {
  const until = quotaBlockedUntil(payload);
  return {
    message: payload.error,
    detail: until ? `until ${formatClockTime(until)}` : undefined,
    retry: overrides.forceQuota
      ? undefined
      : { label, overrides: { ...overrides, forceQuota: true } },
  };
}

function launchAlert(
  failure: LaunchFailure | null,
  onDismiss: () => void,
  submit: (overrides: LaunchOverrides) => Promise<void>,
  overridePending: boolean,
  submitDisabled: boolean,
  dismissInk?: "primary",
): SpawnModalProps["error"] {
  if (!failure) return undefined;
  const { message, detail, retry } = failure;
  return {
    message,
    detail,
    dismissInk,
    onDismiss,
    action: retry
      ? {
          label: retry.label,
          onClick: () => void submit(retry.overrides),
          busy: overridePending,
          disabled: submitDisabled,
        }
      : undefined,
  };
}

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

interface RecoveryRequest {
  sessionId: string;
  restriction?: SessionNotRestorablePayload;
}

function rowRecoveryRestriction(session: DashboardSession) {
  const restriction = session.recoveryRestriction;
  return restriction?.sessionId === session.id ? restriction : undefined;
}

function recoveryActions(session: DashboardSession, request: RecoveryRequest) {
  const restriction = rowRecoveryRestriction(session) ?? request.restriction;
  const terminal = isTerminalSession(session);
  const canForceKill =
    !terminal && (!restriction || restriction.availableActions.includes("force_kill"));
  const canRespawn = !restriction || restriction.availableActions.includes("respawn");
  const needsKill =
    !restriction || (!terminal && (session.status !== "errored" || session.runtimeAlive));
  return {
    payload: restriction ?? buildLocalRecoverPayload(session),
    canForceKill,
    canRespawn,
    needsKill,
    respawnDisabled: Boolean(restriction && needsKill && !canForceKill),
  };
}

export type SessionDialogBusy = "handoff" | "respawn" | null;

interface SessionActionDialogsOptions {
  /** Live row for the open dialog's session, so polls refresh it. */
  resolve: (sessionId: string) => DashboardSession | null;
  showErrorToast: (message: string) => void;
  /** A handoff, respawn, or desk spawn created this session. */
  onCreated: (created: SpurSessionView) => void;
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
  deskTitle?: "Desk agent" | "Spawn agent";
  deskErrorDismissInk?: "primary";
  showShortcutHints?: boolean;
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
  deskTitle = "Desk agent",
  deskErrorDismissInk,
  showShortcutHints,
}: SessionActionDialogsOptions) {
  const phone = useMediaQuery(SESSION_PHONE_QUERY);
  const showHints = showShortcutHints ?? !phone;
  const phoneSpawn = phone && deskTitle === "Spawn agent";
  const spawnFailure = phoneSpawn ? "Failed to spawn agent" : "Failed to spawn desk agent";
  // Snapshot from open time; the live row wins while the page still lists it,
  // unless the snapshot is a pinned full read.
  const [target, setTargetState] = useState<DashboardSession | null>(null);
  const [pinned, setPinned] = useState(false);
  const loadRequestRef = useRef(0);
  useEffect(
    () => () => {
      loadRequestRef.current += 1;
    },
    [],
  );
  const setTarget = (next: DashboardSession, full = false) => {
    loadRequestRef.current += 1;
    setTargetState(next);
    setPinned(full);
  };
  const session = target ? (pinned ? target : (resolve(target.id) ?? target)) : null;
  const sessionKey = session?.id ?? "";
  const [busy, setBusyState] = useState<SessionDialogBusy>(null);
  const setBusy = (next: SessionDialogBusy) => {
    setBusyState(next);
    onBusyChange?.(next);
  };

  const [recovery, setRecoveryState] = useState<RecoveryRequest | null>(null);
  const recoveryRef = useRef<RecoveryRequest | null>(null);
  const recoveryInFlight = useRef(false);
  const setRecovery = (next: RecoveryRequest | null) => {
    recoveryRef.current = next;
    setRecoveryState(next);
  };
  const recoveryBusy = pageBusy || busy !== null || Boolean(session?.lifecyclePending);
  const committedRecoveryContext = useRef<{
    resolve: typeof resolve;
    onForceKill: typeof onForceKill;
    targetId: string;
    busy: boolean;
  } | null>(null);
  useLayoutEffect(() => {
    committedRecoveryContext.current = {
      resolve,
      onForceKill,
      targetId: sessionKey,
      busy: recoveryBusy,
    };
    return () => {
      committedRecoveryContext.current = null;
    };
  }, [resolve, onForceKill, sessionKey, recoveryBusy]);

  const [switchAuthOpen, setSwitchAuthOpen] = useState(false);
  const [switchAuthPending, setSwitchAuthPending] = useState(false);
  const [switchAuthError, setSwitchAuthError] = useState<string | null>(null);

  const [respawnOpen, setRespawnOpen] = useState(false);
  const [respawnPrompt, setRespawnPrompt] = useState("");
  const [respawnAgent, setRespawnAgent] = useState<AgentName | null>(null);
  const [respawnAuthChoice, setRespawnAuthChoice] = useState<SpawnAuthChoice>(undefined);
  const [respawnModel, setRespawnModel] = useState<string | null>(null);
  const [respawnReasoningIntent, setRespawnReasoningIntent] = useState<ReasoningIntent>(
    initialReasoningIntent(false),
  );
  // Settled/unsettled model resolution, reported by ModelSelect itself.
  // Submit gates on this, not on `respawnModel === null` — a settled-empty
  // catalog also has a null model but is a valid, submittable state.
  const [respawnModelResolved, setRespawnModelResolved] = useState(false);
  const [respawnAttachmentError, setRespawnAttachmentError] = useState<string | null>(null);
  const respawnUploads = useSpawnAttachments(setRespawnAttachmentError);
  const [respawnStartupAttachmentIds, setRespawnStartupAttachmentIds] = useState<string[]>([]);
  const [respawnFailure, setRespawnFailure] = useState<LaunchFailure | null>(null);
  const [respawnOverridePending, setRespawnOverridePending] = useState(false);

  const [handoffOpen, setHandoffOpen] = useState(false);
  const [handoffNotes, setHandoffNotes] = useState("");
  const [handoffAgent, setHandoffAgent] = useState<AgentName | null>(null);
  const [handoffModel, setHandoffModel] = useState<string | null>(null);
  const [handoffReasoningIntent, setHandoffReasoningIntent] = useState<ReasoningIntent>(
    initialReasoningIntent(false),
  );
  const [handoffModelResolved, setHandoffModelResolved] = useState(false);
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
  const [deskAuthChoice, setDeskAuthChoice] = useState<SpawnAuthChoice>(null);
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
  const [deskAttachmentError, setDeskAttachmentError] = useState<string | null>(null);
  const deskUploads = useSpawnAttachments(setDeskAttachmentError);
  const [deskSpawning, setDeskSpawning] = useState(false);
  const [deskFailure, setDeskFailure] = useState<LaunchFailure | null>(null);
  const [deskSpawnForcing, setDeskSpawnForcing] = useState(false);
  const deskSpawningRef = useRef(false);
  const deskSpawnPromptRef = useRef<HTMLTextAreaElement>(null);
  const deskSpawnReturnFocusRef = useRef<(() => void) | null>(null);
  const deskSpawnStepIdRef = useRef(0);
  const deskSpawnHistory = useInputHistory(DESK_SPAWN_PROMPT_HISTORY_STORAGE_KEY);
  const deskSpawnVoice = useVoiceInput({
    contextKey: `desk-spawn:${sessionKey}`,
    inline: true,
    onTranscribed: (text) =>
      setDeskSpawnPrompt((current) => (current.trim() ? `${current}\n${text}` : text)),
  });
  const respawningRef = useRef(false);
  const respawnPromptRef = useRef<HTMLTextAreaElement>(null);
  const respawnHistory = useInputHistory(RESPAWN_PROMPT_HISTORY_STORAGE_KEY);
  const respawnVoice = useVoiceInput({
    contextKey: `respawn:${sessionKey}`,
    inline: true,
    onTranscribed: (text) =>
      setRespawnPrompt((current) => (current.trim() ? `${current}\n${text}` : text)),
  });
  const handoffNotesRef = useRef<HTMLTextAreaElement>(null);
  const handoffReturnFocusRef = useRef<(() => void) | null>(null);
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

  const deskVoiceDismiss = deskSpawnVoice.dismissModal;
  useEffect(() => {
    if (deskSpawnOpen) return;
    deskVoiceDismiss();
  }, [deskSpawnOpen, deskVoiceDismiss]);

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
  const startupArtifactsLabel = startupArtifacts.every(({ kind }) => kind === "image")
    ? "image"
    : "attachment";
  const startupArtifactsKept = startupArtifacts.filter(({ id }) =>
    respawnStartupAttachmentIds.includes(id),
  ).length;
  const prLink = session?.links.find((link) => link.label === "pr");
  const respawnPrLink = session?.links.find((link) => isGitHubPrLinkLabel(link.label));
  const prNumber = respawnPrLink?.url.match(/\/pull\/(\d+)(?:[/?#]|$)/)?.[1];

  const openRespawn = async (listed: DashboardSession, fromRecovery?: RecoveryRequest) => {
    const request = ++loadRequestRef.current;
    const apply = (row: DashboardSession) => {
      if (fromRecovery) {
        const current = committedRecoveryContext.current;
        if (
          recoveryRef.current !== fromRecovery ||
          current?.targetId !== row.id ||
          row.id !== fromRecovery.sessionId
        )
          return;
        const latest = current.resolve(row.id);
        if (
          (latest && (latest.id !== row.id || !recoveryActions(latest, fromRecovery).canRespawn)) ||
          !recoveryActions(row, fromRecovery).canRespawn
        )
          return;
        setRecovery(null);
      }
      applyRespawn(row);
    };
    if (!loadFull) return apply(listed);
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(listed.id)}`, {
        cache: "no-store",
      });
      if (!response.ok)
        throw new Error(await readApiErrorMessage(response, "Failed to load Spur session"));
      const full = (await response.json()) as SpurSessionView;
      if (request === loadRequestRef.current) apply(toDashboardSession(full, listed.projectName));
    } catch (loadError) {
      if (request === loadRequestRef.current)
        showErrorToast(errorMessage(loadError, "Failed to load Spur session"));
    }
  };

  const applyRespawn = (target: DashboardSession) => {
    setTarget(target, loadFull);
    setRespawnPrompt(target.prompt);
    setRespawnStartupAttachmentIds(target.startupAttachmentIds ?? []);
    respawnUploads.reset();
    setRespawnFailure(null);
    setRespawnAgent(target.agent);
    setRespawnAuthChoice(undefined);
    // Not target.model directly: that would seed an unfiltered value ahead
    // of ModelSelect's resolver, bypassing the isListed() check the `carry`
    // rung otherwise applies. Passing carry lets the resolver re-derive the
    // same value, filtered.
    setRespawnModel(null);
    setRespawnModelResolved(false);
    setRespawnReasoningIntent(initialReasoningIntent(true, target.reasoningEffort));
    setRespawnOpen(true);
  };

  const closeRespawn = () => {
    loadRequestRef.current += 1;
    respawnUploads.reset();
    setRespawnOpen(false);
  };

  const openHandoff = (target: DashboardSession, returnFocus?: () => void) => {
    handoffReturnFocusRef.current = returnFocus ?? null;
    setTarget(target);
    setHandoffNotes("");
    const defaultAgent =
      AGENT_OPTIONS.find((candidate) => candidate !== target.agent) ?? target.agent;
    setHandoffAgent(defaultAgent);
    setHandoffModel(null);
    setHandoffReasoningIntent(
      initialReasoningIntent(defaultAgent === target.agent, target.reasoningEffort),
    );
    setHandoffOpen(true);
  };

  const closeHandoff = () => {
    const returnFocus = handoffReturnFocusRef.current;
    handoffReturnFocusRef.current = null;
    setHandoffOpen(false);
    returnFocus?.();
  };

  const openDeskSpawn = (target: DashboardSession, returnFocus?: () => void) => {
    deskSpawnReturnFocusRef.current = returnFocus ?? null;
    setTarget(target);
    setDeskSpawnAgent(target.agent);
    setDeskAuthChoice(null);
    setDeskSpawnModel(null);
    setDeskSpawnReasoningIntent(initialReasoningIntent(false));
    setDeskSpawnModelResolved(false);
    setDeskSpawnPrompt("");
    setDeskSpawnBranch(target.branch ?? "");
    setDeskSpawnPlanMode(false);
    setDeskSpawnSteps([]);
    deskUploads.reset();
    setDeskFailure(null);
    setDeskSpawnOpen(true);
  };

  const closeDeskSpawn = () => {
    const returnFocus = deskSpawnReturnFocusRef.current;
    deskSpawnReturnFocusRef.current = null;
    deskUploads.reset();
    setDeskSpawnOpen(false);
    returnFocus?.();
  };

  const openSwitchAuth = (target: DashboardSession) => {
    setTarget(target);
    setSwitchAuthError(null);
    setSwitchAuthOpen(true);
  };

  const openRecover = (target: DashboardSession, payload?: SessionNotRestorablePayload) => {
    if (payload && payload.sessionId !== target.id) return;
    setTarget(target);
    setRecovery({ sessionId: target.id, restriction: payload ?? rowRecoveryRestriction(target) });
  };

  const handleRecoveryAction = async (action: "force_kill" | "respawn") => {
    const context = committedRecoveryContext.current;
    if (
      !context ||
      !recovery ||
      recoveryRef.current !== recovery ||
      context.targetId !== recovery.sessionId ||
      context.busy ||
      recoveryInFlight.current
    )
      return;
    const target = context.resolve(recovery.sessionId);
    if (!target || target.id !== recovery.sessionId || target.lifecyclePending) return;
    const { canForceKill, canRespawn, needsKill, respawnDisabled } = recoveryActions(
      target,
      recovery,
    );
    if (action === "force_kill" ? !canForceKill : !canRespawn || respawnDisabled) return;
    recoveryInFlight.current = true;
    try {
      // The page's kill handler already toasted a failure.
      if (
        (action === "force_kill" || needsKill) &&
        !(await context.onForceKill(target).catch(() => false))
      )
        return;
      const current = committedRecoveryContext.current;
      if (recoveryRef.current !== recovery || current?.targetId !== recovery.sessionId) return;
      if (action === "respawn") {
        const latest = current.resolve(recovery.sessionId);
        // The dashboard can drop a killed row. The full read verifies it before opening.
        if (latest ? latest.id !== recovery.sessionId : !loadFull) return;
        await openRespawn(latest ?? target, recovery);
      } else {
        setRecovery(null);
      }
    } finally {
      recoveryInFlight.current = false;
    }
  };

  const respawnHasContent = Boolean(
    respawnPrompt.trim() || respawnStartupAttachmentIds.length || respawnUploads.attachments.length,
  );
  const respawnSubmitDisabled =
    busy === "respawn" ||
    !respawnModelResolved ||
    respawnUploads.reading ||
    (!respawnHasContent && !respawnVoice.recording && respawnVoice.voiceBusy !== "transcribing");
  const deskSubmitDisabled = deskSpawning || !deskSpawnModelResolved || deskUploads.reading;

  const handleRespawn = async (overrides: LaunchOverrides = {}) => {
    if (
      respawningRef.current ||
      !respawnOpen ||
      !session ||
      !respawnAgent ||
      !respawnModelResolved ||
      !respawnHasContent ||
      respawnUploads.isReading()
    ) {
      return;
    }
    const latest = committedRecoveryContext.current?.resolve(session.id);
    const restriction =
      (latest?.id === session.id ? rowRecoveryRestriction(latest) : undefined) ??
      rowRecoveryRestriction(session);
    if (restriction && !restriction.availableActions.includes("respawn")) {
      setRespawnFailure({ message: restriction.reason });
      return;
    }
    const nextPrompt = respawnPrompt.trim();
    respawningRef.current = true;
    setBusy("respawn");
    setRespawnOverridePending(Boolean(overrides.forceKillSource || overrides.forceQuota));
    try {
      const payload = buildRespawnSessionPayload(
        {
          prompt: nextPrompt,
          agent: respawnAgent,
          authChoice: respawnAuthChoice,
          model: respawnModel,
          reasoningIntent: respawnReasoningIntent,
          attachments: respawnUploads.getAttachments(),
          startupAttachmentIds: respawnStartupAttachmentIds,
        },
        session.agent,
        overrides.forceKillSource === true,
      );
      const response = await fetch(`/api/sessions/${encodeURIComponent(session.id)}/respawn`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...payload, ...overrides }),
      });
      if (!response.ok) {
        const failure = await readResponsePayload(response);
        if (isQuotaBlockedPayload(failure)) {
          setRespawnFailure(quotaFailure(failure, "Respawn anyway", overrides));
          return;
        }
        const message = responseErrorMessage(failure, "Failed to respawn session");
        if (message.startsWith("Kill confirmation required")) {
          setRespawnFailure(
            overrides.forceKillSource
              ? { message }
              : {
                  message: "Uncommitted or unpushed changes",
                  detail: "Respawn deletes the old worktree with them.",
                  retry: {
                    label: "Respawn anyway",
                    overrides: { ...overrides, forceKillSource: true },
                  },
                },
          );
          return;
        }
        throw new Error(message);
      }
      const data = (await response.json()) as SpurSessionView;
      respawnHistory.saveEntry(nextPrompt);
      closeRespawn();
      onCreated(data);
    } catch (respawnError) {
      setRespawnFailure(null);
      showErrorToast(errorMessage(respawnError, "Failed to respawn session"));
    } finally {
      respawningRef.current = false;
      setBusy(null);
      setRespawnOverridePending(false);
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
    if (!session || !handoffAgent) return;
    setBusy("handoff");
    try {
      const payload: Record<string, unknown> = { agent: handoffAgent };
      // Only the settled-empty-catalog case omits `model`; every other model
      // state (including a manual pick or a resolved default) sends it.
      if (handoffModel !== null) payload.model = handoffModel;
      const reasoningEffort = serializeReasoningIntent(handoffReasoningIntent);
      if (reasoningEffort !== undefined) payload.reasoningEffort = reasoningEffort;
      const notes = handoffNotes.trim();
      if (notes) payload.notes = notes;
      const response = await fetch(`/api/sessions/${encodeURIComponent(session.id)}/handoff`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!response.ok) {
        throw new Error(await readApiErrorMessage(response, "Failed to hand off session"));
      }
      const data = (await response.json()) as SpurSessionView;
      handoffReturnFocusRef.current = null;
      setHandoffOpen(false);
      onCreated(data);
    } catch (handoffError) {
      showErrorToast(errorMessage(handoffError, "Failed to hand off session"));
    } finally {
      setBusy(null);
    }
  };

  const handleDeskSpawn = async (overrides: LaunchOverrides = {}) => {
    if (
      !deskSpawnOpen ||
      !session ||
      deskSpawningRef.current ||
      !deskSpawnModelResolved ||
      deskUploads.isReading()
    ) {
      return;
    }
    const nextPrompt = deskSpawnPrompt.trim();
    deskSpawningRef.current = true;
    setDeskSpawning(true);
    setDeskSpawnForcing(overrides.forceQuota === true);
    try {
      const payload = buildDeskSpawnPayload(
        {
          prompt: nextPrompt,
          agent: deskSpawnAgent,
          authChoice: deskAuthChoice,
          model: deskSpawnModel,
          reasoningIntent: deskSpawnReasoningIntent,
          attachments: deskUploads.getAttachments(),
          branch: deskSpawnBranch,
          planMode: deskSpawnPlanMode,
          steps: deskSpawnSteps,
        },
        session,
      );

      const response = await fetch("/api/spawn", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(overrides.forceQuota ? { ...payload, forceQuota: true } : payload),
      });
      if (!response.ok) {
        const failure = await readResponsePayload(response);
        if (isQuotaBlockedPayload(failure) && failure.code === "account_cooldown") {
          setDeskFailure(quotaFailure(failure, "Spawn anyway", overrides));
          return;
        }
        throw new Error(responseErrorMessage(failure, spawnFailure));
      }
      const created = (await response.json()) as SpurSessionView;
      deskSpawnHistory.saveEntry(nextPrompt);
      deskSpawnReturnFocusRef.current = null;
      closeDeskSpawn();
      onCreated(created);
    } catch (deskError) {
      setDeskFailure(null);
      showErrorToast(errorMessage(deskError, spawnFailure));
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

  const recoveryEligibility =
    recovery && session?.id === recovery.sessionId ? recoveryActions(session, recovery) : null;
  const dialogs: ReactNode = session ? (
    <>
      {recovery && recoveryEligibility ? (
        <RecoverActionDialog
          busy={recoveryBusy}
          canForceKill={recoveryEligibility.canForceKill}
          canRespawn={recoveryEligibility.canRespawn}
          respawnDisabled={recoveryEligibility.respawnDisabled}
          onCancel={() => setRecovery(null)}
          onForceKill={() => void handleRecoveryAction("force_kill")}
          onRespawn={() => void handleRecoveryAction("respawn")}
          payload={recoveryEligibility.payload}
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
            if (event.target === event.currentTarget && busy !== "handoff") {
              closeHandoff();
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
                void handleHandoff();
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
              <IconCloseButton
                label="Close handoff"
                disabled={busy === "handoff"}
                onClick={closeHandoff}
              />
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
                    setHandoffAgent(next);
                    setHandoffModel(null);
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
                placeholder={voicePlaceholder(
                  "Optional notes for the next agent...",
                  handoffVoice,
                  showHints,
                )}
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
                    onClick={closeHandoff}
                    type="button"
                  >
                    Cancel
                  </button>
                  <button
                    aria-busy={busy === "handoff" || undefined}
                    aria-label={busy === "handoff" ? "Handing off session" : undefined}
                    className="inline-flex items-center gap-2 bg-[var(--color-accent)] px-3 py-1.5 font-bold uppercase text-[var(--color-text-inverse)] transition hover:bg-[var(--color-accent-hover)] disabled:opacity-50"
                    disabled={busy === "handoff" || !handoffModelResolved}
                    onClick={() => void handleHandoff()}
                    type="button"
                  >
                    <BusyContent busy={busy === "handoff"}>
                      <span>Handoff</span>
                      {showHints ? (
                        <span
                          aria-hidden="true"
                          className="ml-2 whitespace-nowrap font-mono text-label font-medium normal-case tracking-normal text-[var(--color-text-inverse)]/70"
                        >
                          {PRIMARY_SUBMIT_HINT}
                        </span>
                      ) : null}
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
          attachments={respawnUploads.attachments}
          canClose={busy !== "respawn"}
          clearLabel="Clear respawn prompt"
          error={
            respawnAttachmentError
              ? {
                  message: respawnAttachmentError,
                  onDismiss: () => setRespawnAttachmentError(null),
                }
              : launchAlert(
                  respawnFailure,
                  () => setRespawnFailure(null),
                  handleRespawn,
                  respawnOverridePending,
                  respawnSubmitDisabled,
                )
          }
          filesPending={respawnUploads.reading}
          history={{ entries: respawnHistory.entries, onSelect: setRespawnPrompt }}
          mode={{
            kind: "respawn",
            sourceLabel: session.branch || session.id,
            inheritedAuthAccountId: session.auth?.accountId ?? null,
            auth: {
              projectId: session.projectId,
              value: respawnAuthChoice,
              onChange: (next) => {
                setRespawnAuthChoice(next);
                setRespawnFailure(null);
              },
            },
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
                <div
                  aria-label={
                    startupArtifactsLabel === "image"
                      ? "Images from the last run"
                      : "Attachments from the last run"
                  }
                  className="flex flex-wrap items-center gap-1.5 px-3 pb-2"
                  data-spawn-inherited-attachments
                  role="group"
                >
                  {startupArtifacts.map((artifact) => (
                    <button
                      key={artifact.id}
                      aria-label={artifact.name}
                      aria-pressed={respawnStartupAttachmentIds.includes(artifact.id)}
                      className={`${ICON_BUTTON_CLASS} size-11 bg-[var(--color-bg-surface)] text-[var(--color-text-tertiary)] aria-pressed:border-[var(--color-accent)] aria-pressed:text-[var(--color-text-primary)] aria-[pressed=false]:border-[var(--color-border-default)] aria-[pressed=false]:opacity-50 sm:size-9 sm:pointer-coarse:size-10`}
                      disabled={busy === "respawn"}
                      onClick={() =>
                        setRespawnStartupAttachmentIds((current) =>
                          current.includes(artifact.id)
                            ? current.filter((id) => id !== artifact.id)
                            : [...current, artifact.id],
                        )
                      }
                      title={artifact.name}
                      type="button"
                    >
                      {artifact.kind === "image" ? (
                        <svg
                          aria-hidden="true"
                          className="size-4"
                          fill="none"
                          stroke="currentColor"
                          strokeLinejoin="round"
                          strokeWidth="1.5"
                          viewBox="0 0 24 24"
                        >
                          <rect x="3" y="5" width="18" height="14" />
                          <path d="m3 16 5-5 5 5 3-3 5 5" />
                        </svg>
                      ) : (
                        <PaperclipIcon />
                      )}
                    </button>
                  ))}
                  <span aria-live="polite" className="text-label text-[var(--color-text-tertiary)]">
                    {`${startupArtifactsKept} of ${startupArtifacts.length} ${startupArtifactsLabel}${startupArtifacts.length === 1 ? "" : "s"} kept`}
                  </span>
                </div>
              ) : null,
            noteSlot: respawnPrLink ? (
              <p className="text-label text-[var(--color-text-tertiary)]" role="note">
                <a
                  className={`${FOCUS_RING_CLASS} text-[var(--color-text-secondary)] underline`}
                  href={respawnPrLink.url}
                  rel="noopener noreferrer"
                  target="_blank"
                >
                  {prNumber ? `PR #${prNumber}` : "This PR"}
                </a>{" "}
                is linked. The old worktree goes away after respawn.
              </p>
            ) : null,
          }}
          onAddFiles={respawnUploads.addFiles}
          onAgentChange={(next) => {
            setRespawnAgent(next);
            setRespawnModel(null);
            setRespawnModelResolved(false);
            setRespawnFailure(null);
            setRespawnReasoningIntent(
              next === session.agent ? { kind: "clear" } : initialReasoningIntent(false),
            );
          }}
          onClose={closeRespawn}
          onPromptChange={setRespawnPrompt}
          onRemoveAttachment={respawnUploads.removeAttachment}
          onSubmit={() => void handleRespawn()}
          prompt={respawnPrompt}
          promptAriaLabel="Respawn prompt"
          promptPlaceholder="Initial message..."
          promptRef={respawnPromptRef}
          slashEndpoint={`/api/projects/${encodeURIComponent(session.projectId)}/slash-commands?agent=${encodeURIComponent(respawnAgent)}`}
          submitBusyAriaLabel="Respawning session"
          submitDisabled={respawnSubmitDisabled}
          submitLabel="Respawn"
          submitting={busy === "respawn"}
          title="Respawn"
          voice={respawnVoice}
        />
      ) : null}
      {deskSpawnOpen ? (
        <SpawnModal
          agent={deskSpawnAgent}
          agentAriaLabel={phoneSpawn ? "Agent" : "Desk spawn agent"}
          attachments={deskUploads.attachments}
          canClose={!deskSpawning}
          clearLabel={phoneSpawn ? "Clear agent prompt" : "Clear desk agent prompt"}
          filesPending={deskUploads.reading}
          history={{ entries: deskSpawnHistory.entries, onSelect: setDeskSpawnPrompt }}
          mode={{
            kind: "desk",
            phone: phoneSpawn,
            sourceLabel: session.branch || session.id,
            auth: {
              projectId: session.projectId,
              value: deskAuthChoice,
              onChange: (next) => {
                setDeskAuthChoice(next);
                setDeskFailure(null);
              },
            },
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
          onAddFiles={deskUploads.addFiles}
          onAgentChange={(next) => {
            setDeskSpawnAgent(next);
            setDeskSpawnModel(null);
            setDeskSpawnReasoningIntent(initialReasoningIntent(false));
            setDeskSpawnModelResolved(false);
            setDeskFailure(null);
          }}
          onClose={closeDeskSpawn}
          onPromptChange={setDeskSpawnPrompt}
          onRemoveAttachment={deskUploads.removeAttachment}
          error={
            deskAttachmentError
              ? { message: deskAttachmentError, onDismiss: () => setDeskAttachmentError(null) }
              : launchAlert(
                  deskFailure,
                  () => setDeskFailure(null),
                  handleDeskSpawn,
                  deskSpawnForcing,
                  deskSubmitDisabled,
                  deskErrorDismissInk,
                )
          }
          onSubmit={() => void handleDeskSpawn()}
          prompt={deskSpawnPrompt}
          promptAriaLabel={phoneSpawn ? "Agent prompt" : "Desk agent prompt"}
          promptPlaceholder="First message"
          promptRef={deskSpawnPromptRef}
          slashEndpoint={`/api/projects/${encodeURIComponent(session.projectId)}/slash-commands?agent=${encodeURIComponent(deskSpawnAgent)}`}
          submitBusyAriaLabel={phoneSpawn ? "Spawning agent" : "Spawning desk agent"}
          submitDisabled={deskSubmitDisabled}
          submitLabel="Spawn"
          submitting={deskSpawning}
          title={phoneSpawn ? "Spawn agent" : "Desk agent"}
          voice={deskSpawnVoice}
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
    closeRecover: () => setRecovery(null),
    dialogs,
  };
}
