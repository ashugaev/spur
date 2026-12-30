"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  createRealtimeReplay,
  startRealtimeTranscription,
  type RealtimeSession,
} from "@/lib/realtime-voice-client";
import { readApiErrorMessage } from "@/lib/json-payload";
import { useScreenWakeLock } from "@/hooks/useScreenWakeLock";

interface RealtimeTokenResponse {
  value: string;
  model: string;
  language: string;
}

interface VoiceStatus {
  available: boolean;
  modelPath?: string;
  language: string;
  reason?: string;
  realtime?: boolean;
}

type VoiceInputContextKey =
  | "spawn"
  | `spawn-option:${string}`
  | "dashboard-search"
  | `session:${string}`
  | `needs-input:${string}`
  | `terminal:${string}`
  | `desk-spawn:${string}`
  | `respawn:${string}`
  | `handoff:${string}`
  | `page-chat:${string}`
  | `snippet-chat:${string}`
  | `task-agent:${"name" | "prompt"}:${string}`;
type RetainedVoiceTakeMode = "insert" | "modal" | "send";

interface RetainedVoiceTake {
  blob: Blob;
  mode: RetainedVoiceTakeMode;
  realtime?: boolean;
}

interface InlineTake {
  controller: AbortController;
  stream?: MediaStream;
  capture?: ReturnType<typeof captureInlineAudio>;
  session?: RealtimeSession;
  completion?: Promise<boolean>;
  startupTimer?: number;
  realtime: boolean;
}

interface PersistedRetainedVoiceTake extends RetainedVoiceTake {
  contextKey: VoiceInputContextKey;
  updatedAt: number;
}

const EMPTY_AUDIO_ERROR =
  "Voice recording captured no audio. Check your microphone input and try again.";
const TRANSCRIBE_ERROR = "Failed to transcribe audio";
const TRANSCRIBE_TIMEOUT_ERROR = "Voice transcription timed out. Try again.";
const INSERT_ERROR = "Failed to insert transcription";
const MICROPHONE_HTTPS_ERROR =
  "Microphone access requires HTTPS. Connect via Tailscale HTTPS or localhost.";
const MICROPHONE_PERMISSION_ERROR =
  "Microphone access is blocked. Allow microphone permission in your browser and try again.";
const MICROPHONE_NOT_FOUND_ERROR = "No microphone was found. Connect a microphone and try again.";
const MICROPHONE_UNSUPPORTED_ERROR = "Voice recording is not supported in this browser";
const RETAINED_TAKE_ERROR = "Voice recording needs attention. Retry or discard the recording.";
const NO_SPEECH_ERROR = "No speech detected. Retry or discard the recording.";
const REALTIME_STARTUP_TIMEOUT_MS = 15_000;
const TRANSCRIBE_MAX_ATTEMPTS = 3;
const TRANSCRIBE_REQUEST_TIMEOUT_MS = 45_000;
const TRANSCRIBE_RETRYABLE_STATUS_CODES = new Set([408, 425, 429, 500, 502, 503, 504]);
const VOICE_RETENTION_DB_NAME = "spur-voice-input";
const VOICE_RETENTION_STORE_NAME = "retained-takes";

class RetryableTranscriptionError extends Error {}

function hasIndexedDbSupport(): boolean {
  return typeof window !== "undefined" && typeof window.indexedDB !== "undefined";
}

function isRetainedVoiceTakeMode(value: unknown): value is RetainedVoiceTakeMode {
  return value === "insert" || value === "modal" || value === "send";
}

function isPersistedRetainedVoiceTake(value: unknown): value is PersistedRetainedVoiceTake {
  if (typeof value !== "object" || value === null) return false;

  const candidate = value as Partial<PersistedRetainedVoiceTake>;
  return (
    typeof candidate.contextKey === "string" &&
    candidate.blob instanceof Blob &&
    isRetainedVoiceTakeMode(candidate.mode) &&
    typeof candidate.updatedAt === "number"
  );
}

function waitForRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

function waitForTransaction(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () =>
      reject(transaction.error ?? new Error("IndexedDB transaction failed"));
    transaction.onabort = () =>
      reject(transaction.error ?? new Error("IndexedDB transaction aborted"));
  });
}

function openVoiceRetentionDatabase(): Promise<IDBDatabase> {
  if (!hasIndexedDbSupport()) {
    return Promise.reject(new Error("IndexedDB is unavailable"));
  }

  return new Promise((resolve, reject) => {
    const request = window.indexedDB.open(VOICE_RETENTION_DB_NAME, 1);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(VOICE_RETENTION_STORE_NAME)) {
        database.createObjectStore(VOICE_RETENTION_STORE_NAME, { keyPath: "contextKey" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Failed to open IndexedDB"));
  });
}

async function readPersistedRetainedTake(
  contextKey: VoiceInputContextKey,
): Promise<RetainedVoiceTake | null> {
  const database = await openVoiceRetentionDatabase();
  try {
    const transaction = database.transaction(VOICE_RETENTION_STORE_NAME, "readonly");
    const store = transaction.objectStore(VOICE_RETENTION_STORE_NAME);
    const result = await waitForRequest(store.get(contextKey));
    await waitForTransaction(transaction);
    if (!isPersistedRetainedVoiceTake(result)) {
      return null;
    }
    return {
      blob: result.blob,
      mode: result.mode,
      realtime: result.realtime === true,
    };
  } finally {
    database.close();
  }
}

async function persistRetainedTake(
  contextKey: VoiceInputContextKey,
  retainedTake: RetainedVoiceTake,
): Promise<void> {
  const database = await openVoiceRetentionDatabase();
  try {
    const transaction = database.transaction(VOICE_RETENTION_STORE_NAME, "readwrite");
    const store = transaction.objectStore(VOICE_RETENTION_STORE_NAME);
    store.put({
      ...retainedTake,
      contextKey,
      updatedAt: Date.now(),
    } satisfies PersistedRetainedVoiceTake);
    await waitForTransaction(transaction);
  } finally {
    database.close();
  }
}

async function clearPersistedRetainedTake(contextKey: VoiceInputContextKey): Promise<void> {
  const database = await openVoiceRetentionDatabase();
  try {
    const transaction = database.transaction(VOICE_RETENTION_STORE_NAME, "readwrite");
    transaction.objectStore(VOICE_RETENTION_STORE_NAME).delete(contextKey);
    await waitForTransaction(transaction);
  } finally {
    database.close();
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

function isRetryableTranscriptionError(error: unknown): boolean {
  if (error instanceof RetryableTranscriptionError) return true;
  if (error instanceof DOMException && error.name === "AbortError") return true;
  return error instanceof TypeError;
}

function formatTranscriptionFailure(message: string): string {
  return `Failed to transcribe audio after ${TRANSCRIBE_MAX_ATTEMPTS} attempts: ${message}`;
}

function resolveTakeMode(
  pendingSend: ((text: string) => void | Promise<void>) | null,
  hasOnTranscribed: boolean,
): RetainedVoiceTakeMode {
  if (pendingSend) return "send";
  return hasOnTranscribed ? "insert" : "modal";
}

async function transcribeRecording(audio: Blob, signal?: AbortSignal): Promise<string> {
  let lastError = TRANSCRIBE_ERROR;

  for (let attempt = 1; attempt <= TRANSCRIBE_MAX_ATTEMPTS; attempt += 1) {
    signal?.throwIfAborted();
    const controller = new AbortController();
    const abortRequest = () => controller.abort();
    signal?.addEventListener("abort", abortRequest, { once: true });
    const timeoutId = window.setTimeout(() => controller.abort(), TRANSCRIBE_REQUEST_TIMEOUT_MS);

    try {
      const formData = new FormData();
      formData.append("audio", audio, "voice-input.webm");
      const response = await fetch("/api/runtime/voice/transcribe", {
        method: "POST",
        body: formData,
        signal: controller.signal,
      });

      if (!response.ok) {
        const message = await readApiErrorMessage(response, TRANSCRIBE_ERROR);
        if (!TRANSCRIBE_RETRYABLE_STATUS_CODES.has(response.status)) {
          throw new Error(message);
        }
        lastError = message;
        if (attempt === TRANSCRIBE_MAX_ATTEMPTS) {
          throw new Error(formatTranscriptionFailure(message));
        }
        await sleep(400 * attempt);
        continue;
      }

      const payload = (await response.json()) as { text?: string };
      const text = payload.text?.trim() ?? "";
      if (!text) {
        throw new RetryableTranscriptionError("Transcription returned empty text");
      }
      return text;
    } catch (error) {
      signal?.throwIfAborted();
      const message =
        error instanceof DOMException && error.name === "AbortError"
          ? TRANSCRIBE_TIMEOUT_ERROR
          : error instanceof Error
            ? error.message
            : TRANSCRIBE_ERROR;

      if (!isRetryableTranscriptionError(error)) {
        throw new Error(message, error instanceof Error ? { cause: error } : undefined);
      }

      lastError = message;
      if (attempt === TRANSCRIBE_MAX_ATTEMPTS) {
        throw new Error(
          formatTranscriptionFailure(message),
          error instanceof Error ? { cause: error } : undefined,
        );
      }

      await sleep(400 * attempt);
    } finally {
      signal?.removeEventListener("abort", abortRequest);
      window.clearTimeout(timeoutId);
    }
  }

  throw new Error(formatTranscriptionFailure(lastError));
}

async function fetchRealtimeToken(signal?: AbortSignal): Promise<RealtimeTokenResponse> {
  const response = await fetch("/api/runtime/voice/realtime-token", { method: "POST", signal });
  if (!response.ok) throw new Error(await readApiErrorMessage(response, TRANSCRIBE_ERROR));
  return (await response.json()) as RealtimeTokenResponse;
}

function captureInlineAudio(stream: MediaStream, onError: (error: Error) => void) {
  const recorder = new MediaRecorder(stream);
  const chunks: Blob[] = [];
  let resolveAudio!: (audio: Blob) => void;
  const captured = new Promise<Blob>((resolve) => {
    resolveAudio = resolve;
  });
  const snapshot = () => new Blob(chunks, { type: recorder.mimeType || "audio/webm" });
  recorder.addEventListener("dataavailable", (event) => {
    if (event.data.size > 0) chunks.push(event.data);
  });
  recorder.addEventListener("stop", () => resolveAudio(snapshot()));
  recorder.addEventListener("error", () => {
    onError(new Error("Voice recording failed before transcription"));
    resolveAudio(snapshot());
  });
  recorder.start();
  return {
    stop() {
      if (recorder.state === "recording") recorder.stop();
      return captured;
    },
    close() {
      stream.getTracks().forEach((track) => track.stop());
    },
  };
}

function stopInlineTake(take: InlineTake | null) {
  if (!take || take.controller.signal.aborted) return;
  window.clearTimeout(take.startupTimer);
  void take.capture?.stop();
  take.controller.abort();
  if (take.capture) take.capture.close();
  else take.stream?.getTracks().forEach((track) => track.stop());
  void take.session?.stop().catch(() => undefined);
}

function readRecordingStartError(error: unknown): string {
  if (!(error instanceof Error)) return "Failed to start recording";
  const message = error.message.trim();
  const secureContext = typeof window === "undefined" ? true : window.isSecureContext;
  if (!secureContext) return MICROPHONE_HTTPS_ERROR;

  const normalizedName = error.name.toLowerCase();
  const normalizedMessage = message.toLowerCase();

  if (
    normalizedName === "notallowederror" ||
    normalizedName === "securityerror" ||
    normalizedMessage.includes("request is not allowed by the user agent") ||
    normalizedMessage.includes("permission denied") ||
    normalizedMessage.includes("user denied permission") ||
    normalizedMessage.includes("permission dismissed")
  ) {
    return MICROPHONE_PERMISSION_ERROR;
  }

  if (
    normalizedName === "notfounderror" ||
    normalizedName === "devicesnotfounderror" ||
    normalizedMessage.includes("requested device not found") ||
    normalizedMessage.includes("no microphone")
  ) {
    return MICROPHONE_NOT_FOUND_ERROR;
  }

  return message || "Failed to start recording";
}

function inlineMicrophoneError(realtime: boolean, denied: boolean): string | null {
  if (typeof window === "undefined") return null;
  if (window.isSecureContext === false) return MICROPHONE_HTTPS_ERROR;
  if (denied) return MICROPHONE_PERMISSION_ERROR;
  if (
    !navigator.mediaDevices?.getUserMedia ||
    typeof MediaRecorder === "undefined" ||
    (realtime && typeof RTCPeerConnection === "undefined")
  ) {
    return MICROPHONE_UNSUPPORTED_ERROR;
  }
  return null;
}

export interface UseVoiceInput {
  canUseVoice: boolean;
  voiceBlocked?: boolean;
  liveText?: string;
  partialText?: string;
  finishRecording?: () => Promise<boolean>;
  recording: boolean;
  hasRetainedTake: boolean;
  retainedTakePlaying: boolean;
  voiceBusy: "starting" | "transcribing" | "sending" | null;
  voiceModalOpen: boolean;
  voiceDraft: string;
  setVoiceDraft: (value: string) => void;
  openDraft: (value?: string) => void;
  toggleRecording: () => void;
  playRetainedTake: () => void;
  discardRetainedTake: () => void;
  retryRetainedTake: (onSend?: (text: string) => void | Promise<void>) => Promise<void>;
  stopAndSend: (onSend: (text: string) => void | Promise<void>) => void;
  cancelRecording: () => void;
  confirmDraft: (
    onInsert: (text: string) => unknown,
    options?: { allowEmpty?: boolean },
  ) => Promise<void>;
  dismissModal: () => void;
  voiceError: string | null;
  clearVoiceError: () => void;
}

export function useVoiceInput(options: {
  contextKey: VoiceInputContextKey;
  onTranscribed?: (text: string) => void;
  inline?: boolean;
}): UseVoiceInput {
  const inline = options.inline === true;
  const onTranscribedRef = useRef(options.onTranscribed);
  onTranscribedRef.current = options.onTranscribed;
  const contextKeyRef = useRef<VoiceInputContextKey>(options.contextKey);
  contextKeyRef.current = options.contextKey;
  const [voiceStatus, setVoiceStatus] = useState<VoiceStatus | null>(null);
  const [microphoneDenied, setMicrophoneDenied] = useState(false);
  const [recording, setRecording] = useState(false);
  useScreenWakeLock(recording);
  const [hasRetainedTake, setHasRetainedTake] = useState(false);
  const [retainedTakePlaying, setRetainedTakePlaying] = useState(false);
  const [voiceBusy, setVoiceBusy] = useState<"starting" | "transcribing" | "sending" | null>(null);
  const [voiceModalOpen, setVoiceModalOpen] = useState(false);
  const voiceModalOpenRef = useRef(false);
  const dismissedRef = useRef(false);
  const generationRef = useRef(0);
  const inlineTakeRef = useRef<InlineTake | null>(null);
  const inlineRetryRef = useRef<AbortController | null>(null);
  const inlineFinalizedRef = useRef("");
  const [liveText, setLiveText] = useState("");
  const [partialText, setPartialText] = useState("");

  const clearInlinePreview = useCallback(() => {
    inlineFinalizedRef.current = "";
    setLiveText("");
    setPartialText("");
  }, []);

  const disposeInline = useCallback(() => {
    const take = inlineTakeRef.current;
    inlineTakeRef.current = null;
    stopInlineTake(take);
    inlineRetryRef.current?.abort();
    inlineRetryRef.current = null;
    clearInlinePreview();
  }, [clearInlinePreview]);

  useEffect(() => {
    voiceModalOpenRef.current = voiceModalOpen;
  }, [voiceModalOpen]);

  useEffect(() => {
    if (!inline || !voiceStatus?.available || !navigator.permissions) return;
    let disposed = false;
    let permission: PermissionStatus | undefined;
    const update = () => setMicrophoneDenied(permission?.state === "denied");
    void navigator.permissions
      .query({ name: "microphone" })
      .then((status) => {
        if (disposed) return;
        permission = status;
        update();
        permission.addEventListener("change", update);
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      permission?.removeEventListener("change", update);
    };
  }, [inline, voiceStatus?.available]);
  const [voiceDraft, setVoiceDraft] = useState("");
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaChunksRef = useRef<Blob[]>([]);
  const realtimeSessionRef = useRef<RealtimeSession | null>(null);
  // Modal realtime accumulation: finalized segments are joined here. Partials
  // render live as `accumulated + in-progress segment`; each completed segment
  // is appended to this ref and the draft is replaced (never appended) so a
  // segment is not counted twice (streamed partial + appended final).
  const realtimeFinalizedRef = useRef("");
  const retainedTakeRef = useRef<RetainedVoiceTake | null>(null);
  const retainedAudioRef = useRef<HTMLAudioElement | null>(null);
  const retainedAudioUrlRef = useRef<string | null>(null);
  const pendingSendCallbackRef = useRef<((text: string) => void | Promise<void>) | null>(null);
  const stopRetainedPlayback = useCallback(() => {
    retainedAudioRef.current?.pause();
    retainedAudioRef.current = null;
    if (retainedAudioUrlRef.current) {
      URL.revokeObjectURL(retainedAudioUrlRef.current);
      retainedAudioUrlRef.current = null;
    }
    setRetainedTakePlaying(false);
  }, []);

  const discardRetainedTake = useCallback(async () => {
    retainedTakeRef.current = null;
    setHasRetainedTake(false);
    stopRetainedPlayback();
    if (inline) setVoiceError(null);
    if (!hasIndexedDbSupport() || contextKeyRef.current.startsWith("spawn-option:")) {
      return;
    }
    try {
      await clearPersistedRetainedTake(contextKeyRef.current);
    } catch {
      // Ignore persistence cleanup failures and keep the in-memory state cleared.
    }
  }, [inline, stopRetainedPlayback]);

  const setRetainedTake = useCallback(
    async (retainedTake: RetainedVoiceTake) => {
      retainedTakeRef.current = retainedTake;
      setHasRetainedTake(true);
      stopRetainedPlayback();
      if (!hasIndexedDbSupport() || contextKeyRef.current.startsWith("spawn-option:")) {
        return;
      }
      try {
        await persistRetainedTake(contextKeyRef.current, retainedTake);
      } catch {
        // Keep the in-memory take even if persistence fails.
      }
    },
    [stopRetainedPlayback],
  );

  const applyTranscription = useCallback(
    async (
      text: string,
      mode: RetainedVoiceTakeMode,
      onSend?: (value: string) => void | Promise<void>,
    ) => {
      if (mode === "send") {
        if (!onSend) {
          throw new Error(INSERT_ERROR);
        }
        await onSend(text);
        return;
      }

      if (mode === "insert" && onTranscribedRef.current) {
        onTranscribedRef.current(text);
        return;
      }

      if (voiceModalOpenRef.current) {
        setVoiceDraft((prev) => {
          const base = prev.trimEnd();
          return base ? `${base} ${text}` : text;
        });
      } else {
        setVoiceDraft(text);
        setVoiceModalOpen(true);
      }
    },
    [],
  );

  const transcribeAndApply = useCallback(
    async (
      audio: Blob,
      mode: RetainedVoiceTakeMode,
      onSend?: (value: string) => void | Promise<void>,
    ) => {
      const generation = generationRef.current;
      setVoiceError(null);
      setVoiceBusy("transcribing");
      try {
        const text = await transcribeRecording(audio);
        if (generation !== generationRef.current) return;
        await applyTranscription(text, mode, onSend);
        await discardRetainedTake();
      } catch (error) {
        if (generation !== generationRef.current) return;
        await setRetainedTake({
          blob: audio,
          mode,
        });
        setVoiceError(error instanceof Error ? error.message : TRANSCRIBE_ERROR);
      } finally {
        if (generation === generationRef.current) setVoiceBusy(null);
      }
    },
    [applyTranscription, discardRetainedTake, setRetainedTake],
  );

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const response = await fetch("/api/runtime/voice", { cache: "no-store" });
        if (!response.ok) return;
        const payload = (await response.json()) as VoiceStatus;
        if (!cancelled) setVoiceStatus(payload);
      } catch {
        if (!cancelled) setVoiceStatus({ available: false, language: "", reason: "unavailable" });
      }
    })();
    const disposeCapture = () => {
      generationRef.current += 1;
      disposeInline();
      if (mediaRecorderRef.current?.state === "recording") {
        mediaRecorderRef.current.stop();
      }
      mediaStreamRef.current?.getTracks().forEach((track) => track.stop());
      mediaRecorderRef.current = null;
      mediaStreamRef.current = null;
      mediaChunksRef.current = [];
      const session = realtimeSessionRef.current;
      realtimeSessionRef.current = null;
      if (session) {
        void Promise.resolve(session.stop()).catch(() => {
          // Ignore teardown failures during unmount.
        });
      }
      pendingSendCallbackRef.current = null;
      setRecording(false);
      setVoiceBusy(null);
      stopRetainedPlayback();
    };
    window.addEventListener("pagehide", disposeCapture);
    return () => {
      cancelled = true;
      window.removeEventListener("pagehide", disposeCapture);
      disposeCapture();
    };
  }, [disposeInline, stopRetainedPlayback]);

  useEffect(() => {
    let cancelled = false;
    generationRef.current += 1;
    stopRetainedPlayback();
    setRecording(false);
    setVoiceBusy(null);
    pendingSendCallbackRef.current = null;
    setHasRetainedTake(false);
    retainedTakeRef.current = null;

    // A contextKey switch mid-recording must not leak the active realtime
    // session (RTCPeerConnection + mic tracks). Tear it down like unmount/cancel.
    const activeSession = realtimeSessionRef.current;
    realtimeSessionRef.current = null;
    if (activeSession) {
      realtimeFinalizedRef.current = "";
      void Promise.resolve(activeSession.stop()).catch(() => {
        // Ignore teardown failures; the session is being discarded.
      });
    }

    if (inline) setVoiceError(null);
    if (hasIndexedDbSupport() && !options.contextKey.startsWith("spawn-option:")) {
      void (async () => {
        try {
          const retainedTake = await readPersistedRetainedTake(options.contextKey);
          if (!retainedTake || cancelled || inlineTakeRef.current || inlineRetryRef.current) {
            return;
          }
          retainedTakeRef.current = retainedTake;
          setHasRetainedTake(true);
          if (inline) setVoiceError(RETAINED_TAKE_ERROR);
        } catch {
          if (!cancelled) {
            retainedTakeRef.current = null;
            setHasRetainedTake(false);
          }
        }
      })();
    }

    return () => {
      cancelled = true;
      generationRef.current += 1;
      disposeInline();
      if (mediaRecorderRef.current?.state === "recording") mediaRecorderRef.current.stop();
      mediaStreamRef.current?.getTracks().forEach((track) => track.stop());
      mediaRecorderRef.current = null;
      mediaStreamRef.current = null;
    };
  }, [disposeInline, inline, options.contextKey, stopRetainedPlayback]);

  const stopRealtimeSession = useCallback(() => {
    const session = realtimeSessionRef.current;
    realtimeSessionRef.current = null;
    if (session) {
      void Promise.resolve(session.stop()).catch(() => {
        // Ignore teardown failures; the session is being discarded.
      });
    }
  }, []);

  const stopStream = useCallback(() => {
    mediaStreamRef.current?.getTracks().forEach((track) => track.stop());
    mediaStreamRef.current = null;
    mediaRecorderRef.current = null;
    mediaChunksRef.current = [];
    stopRealtimeSession();
    setRecording(false);
  }, [stopRealtimeSession]);

  const settleInlineTake = useCallback(
    (take: InlineTake, failure?: Error): Promise<boolean> => {
      if (inlineTakeRef.current !== take) return Promise.resolve(false);
      if (take.completion) return take.completion;
      const capture = take.capture;
      if (
        !capture ||
        (!failure && take.realtime && (take.startupTimer !== undefined || !take.session?.finish))
      ) {
        return Promise.resolve(false);
      }

      setRecording(false);
      setVoiceBusy("transcribing");
      const { signal } = take.controller;
      take.completion = Promise.resolve().then(async () => {
        if (inlineTakeRef.current !== take) return false;
        const captured = capture.stop();
        if (failure) stopInlineTake(take);
        try {
          if (failure) throw failure;
          signal.throwIfAborted();
          let text: string;
          if (take.session?.finish) {
            await take.session.finish();
            text = inlineFinalizedRef.current;
          } else {
            const audio = await captured;
            capture.close();
            if (!audio.size) throw new Error(EMPTY_AUDIO_ERROR);
            text = await transcribeRecording(audio, signal);
          }
          signal.throwIfAborted();
          if (!text) throw new Error(NO_SPEECH_ERROR);
          clearInlinePreview();
          await applyTranscription(text, "insert");
          return !signal.aborted;
        } catch (error) {
          const audio = await captured;
          if (inlineTakeRef.current !== take) return false;
          if (audio.size) {
            void setRetainedTake({ blob: audio, mode: "insert", realtime: take.realtime });
          }
          setVoiceError(error instanceof Error ? error.message : TRANSCRIBE_ERROR);
          return false;
        } finally {
          if (inlineTakeRef.current === take) {
            inlineTakeRef.current = null;
            stopInlineTake(take);
            clearInlinePreview();
            setVoiceBusy(null);
          }
        }
      });
      return take.completion;
    },
    [applyTranscription, clearInlinePreview, setRetainedTake],
  );

  const finishRecording = useCallback(() => {
    const take = inlineTakeRef.current;
    if (!take) return Promise.resolve(!retainedTakeRef.current && !inlineRetryRef.current);
    return settleInlineTake(take);
  }, [settleInlineTake]);

  const microphoneBlock =
    inline && voiceStatus?.available
      ? inlineMicrophoneError(Boolean(voiceStatus.realtime), microphoneDenied)
      : null;

  const startInlineRecording = useCallback(() => {
    if (
      !voiceStatus?.available ||
      microphoneBlock ||
      retainedTakeRef.current ||
      inlineRetryRef.current
    )
      return;
    const take: InlineTake = {
      controller: new AbortController(),
      realtime: Boolean(voiceStatus.realtime),
    };
    const { signal } = take.controller;
    inlineTakeRef.current = take;
    clearInlinePreview();
    setVoiceError(null);
    setVoiceBusy("starting");
    const failStartup = (message: string) => {
      if (inlineTakeRef.current !== take) return;
      inlineTakeRef.current = null;
      stopInlineTake(take);
      clearInlinePreview();
      setVoiceError(message);
      setVoiceBusy(null);
    };
    const handleError = (error: Error) => void settleInlineTake(take, error);
    void (async () => {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        if (signal.aborted) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        take.stream = stream;
        take.capture = captureInlineAudio(stream, handleError);
        if (take.realtime) {
          take.startupTimer = window.setTimeout(
            () => handleError(new Error("Realtime recording took too long to start. Try again.")),
            REALTIME_STARTUP_TIMEOUT_MS,
          );
          const token = await fetchRealtimeToken(signal);
          signal.throwIfAborted();
          const session = await startRealtimeTranscription({
            token: token.value,
            model: token.model,
            language: token.language,
            stream,
            signal,
            drainOnStop: true,
            onPartial: (text) => {
              if (!signal.aborted) setPartialText(text.trim());
            },
            onFinal: (text) => {
              if (signal.aborted) return;
              inlineFinalizedRef.current = [inlineFinalizedRef.current, text.trim()]
                .filter(Boolean)
                .join(" ");
              setLiveText(inlineFinalizedRef.current);
              setPartialText("");
            },
            onError: handleError,
          });
          if (signal.aborted) {
            await session.stop();
            return;
          }
          take.session = session;
          await session.ready;
          window.clearTimeout(take.startupTimer);
          take.startupTimer = undefined;
        }
        if (!signal.aborted && !take.completion) {
          setRecording(true);
          setVoiceBusy(null);
        }
      } catch (error) {
        if (signal.aborted) return;
        const message = readRecordingStartError(error);
        if (take.capture) {
          await settleInlineTake(take, new Error(message));
        } else {
          failStartup(message);
        }
      }
    })();
  }, [clearInlinePreview, microphoneBlock, settleInlineTake, voiceStatus]);

  const startRealtimeRecording = useCallback(() => {
    const generation = ++generationRef.current;
    setVoiceError(null);
    setVoiceBusy("starting");
    realtimeFinalizedRef.current = "";
    void (async () => {
      try {
        if (typeof window === "undefined" || typeof RTCPeerConnection === "undefined") {
          throw new Error("Voice recording is not supported in this browser");
        }
        if (!navigator.mediaDevices?.getUserMedia) {
          throw new Error(MICROPHONE_HTTPS_ERROR);
        }

        const token = await fetchRealtimeToken();
        if (generation !== generationRef.current) return;

        const session = await startRealtimeTranscription({
          token: token.value,
          model: token.model,
          language: token.language,
          onPartial: (text) => {
            if (generation !== generationRef.current) return;
            // Only the modal flow renders the live draft. In insert/send mode the
            // final transcript is applied directly via onFinal, so partials must not
            // pop the modal open or leave stale draft text behind.
            const mode = resolveTakeMode(
              pendingSendCallbackRef.current,
              Boolean(onTranscribedRef.current),
            );
            if (mode !== "modal") return;
            if (!voiceModalOpenRef.current) {
              setVoiceModalOpen(true);
            }
            const finalized = realtimeFinalizedRef.current;
            setVoiceDraft(finalized ? `${finalized} ${text}` : text);
          },
          onFinal: (text) => {
            if (generation !== generationRef.current) return;
            const pendingSend = pendingSendCallbackRef.current;
            const mode = resolveTakeMode(pendingSend, Boolean(onTranscribedRef.current));
            // Modal mode streams partials into the draft already, so replace
            // (not append) the draft with the accumulated finalized segments to
            // avoid double-counting the just-streamed partial.
            if (mode === "modal") {
              const finalized = realtimeFinalizedRef.current;
              const trimmed = text.trim();
              const next = finalized && trimmed ? `${finalized} ${trimmed}` : finalized || trimmed;
              realtimeFinalizedRef.current = next;
              if (!voiceModalOpenRef.current) {
                setVoiceModalOpen(true);
              }
              setVoiceDraft(next);
              return;
            }
            pendingSendCallbackRef.current = null;
            void applyTranscription(text, mode, pendingSend ?? undefined);
          },
          onError: (err) => {
            if (generation !== generationRef.current) return;
            pendingSendCallbackRef.current = null;
            stopRealtimeSession();
            setRecording(false);
            setVoiceBusy(null);
            setVoiceError(err.message);
          },
        });
        if (generation !== generationRef.current) {
          await session.stop();
          return;
        }
        realtimeSessionRef.current = session;
        setRecording(true);
      } catch (err) {
        if (generation !== generationRef.current) return;
        pendingSendCallbackRef.current = null;
        stopRealtimeSession();
        setRecording(false);
        setVoiceError(readRecordingStartError(err));
      } finally {
        if (generation === generationRef.current)
          setVoiceBusy((current) => (current === "starting" ? null : current));
      }
    })();
  }, [applyTranscription, stopRealtimeSession]);

  const toggleRecording = useCallback(() => {
    if (inline) {
      if (inlineTakeRef.current) {
        if (recording) void finishRecording();
      } else {
        startInlineRecording();
      }
      return;
    }
    if (voiceStatus?.realtime) {
      if (recording) {
        stopRealtimeSession();
        setRecording(false);
        return;
      }
      if (!voiceStatus.available) return;
      startRealtimeRecording();
      return;
    }

    if (recording) {
      mediaRecorderRef.current?.stop();
      return;
    }
    if (!voiceStatus?.available || hasRetainedTake) return;

    setVoiceError(null);
    setVoiceBusy("starting");
    const generation = ++generationRef.current;
    dismissedRef.current = false;

    void (async () => {
      try {
        if (typeof window === "undefined" || typeof MediaRecorder === "undefined") {
          throw new Error("Voice recording is not supported in this browser");
        }
        if (!navigator.mediaDevices?.getUserMedia) {
          throw new Error(MICROPHONE_HTTPS_ERROR);
        }
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        if (generation !== generationRef.current) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        const recorder = new MediaRecorder(stream);
        mediaStreamRef.current = stream;
        mediaRecorderRef.current = recorder;
        mediaChunksRef.current = [];

        recorder.addEventListener("dataavailable", (event) => {
          if (generation !== generationRef.current) return;
          if (event.data.size > 0) mediaChunksRef.current.push(event.data);
        });
        recorder.addEventListener("error", (event) => {
          if (generation !== generationRef.current) return;
          const recorderError =
            ("error" in (event ?? {}) && (event as { error?: DOMException }).error?.message) ||
            "Voice recording failed before transcription";
          dismissedRef.current = false;
          pendingSendCallbackRef.current = null;
          stopStream();
          setVoiceBusy(null);
          setVoiceError(recorderError);
        });

        recorder.addEventListener("stop", () => {
          if (generation !== generationRef.current) return;
          const chunks = [...mediaChunksRef.current];
          const wasDismissed = dismissedRef.current;
          const pendingSend = pendingSendCallbackRef.current;
          const mode = resolveTakeMode(pendingSend, Boolean(onTranscribedRef.current));
          dismissedRef.current = false;
          stopStream();
          if (wasDismissed) {
            pendingSendCallbackRef.current = null;
            return;
          }
          if (chunks.length === 0) {
            pendingSendCallbackRef.current = null;
            setVoiceError(EMPTY_AUDIO_ERROR);
            return;
          }
          pendingSendCallbackRef.current = null;
          void transcribeAndApply(
            new Blob(chunks, { type: recorder.mimeType || "audio/webm" }),
            mode,
            pendingSend ?? undefined,
          );
        });

        recorder.start();
        setRecording(true);
      } catch (err) {
        if (generation !== generationRef.current) return;
        pendingSendCallbackRef.current = null;
        stopStream();
        setVoiceError(readRecordingStartError(err));
      } finally {
        if (generation === generationRef.current)
          setVoiceBusy((current) => (current === "starting" ? null : current));
      }
    })();
  }, [
    finishRecording,
    hasRetainedTake,
    inline,
    recording,
    startInlineRecording,
    startRealtimeRecording,
    stopRealtimeSession,
    stopStream,
    transcribeAndApply,
    voiceStatus,
  ]);

  const playRetainedTake = useCallback(() => {
    const retainedTake = retainedTakeRef.current;
    if (!retainedTake || typeof window === "undefined") {
      return;
    }
    if (retainedTakePlaying) {
      stopRetainedPlayback();
      return;
    }

    stopRetainedPlayback();
    const audioUrl = URL.createObjectURL(retainedTake.blob);
    retainedAudioUrlRef.current = audioUrl;
    const audio = new Audio(audioUrl);
    retainedAudioRef.current = audio;
    const finishPlayback = () => {
      stopRetainedPlayback();
    };
    audio.addEventListener("ended", finishPlayback, { once: true });
    audio.addEventListener("error", finishPlayback, { once: true });
    setRetainedTakePlaying(true);
    void audio.play().catch(() => {
      finishPlayback();
    });
  }, [retainedTakePlaying, stopRetainedPlayback]);

  const retryRetainedTake = useCallback(
    async (onSend?: (text: string) => void | Promise<void>) => {
      const retainedTake = retainedTakeRef.current;
      if (!retainedTake || recording || voiceBusy) {
        return;
      }
      if (inline) {
        if (inlineRetryRef.current || inlineTakeRef.current) return;
        const controller = new AbortController();
        const { signal } = controller;
        inlineRetryRef.current = controller;
        setVoiceError(null);
        setVoiceBusy("transcribing");
        stopRetainedPlayback();
        let replay: ReturnType<typeof createRealtimeReplay> | undefined;
        let session: RealtimeSession | undefined;
        let replayError: Error | undefined;
        const disposeReplay = () => {
          replay?.close();
          replay = undefined;
          void session?.stop().catch(() => undefined);
          session = undefined;
        };
        signal.addEventListener("abort", disposeReplay, { once: true });
        try {
          let text: string;
          if (voiceStatus?.realtime ?? retainedTake.realtime) {
            replay = createRealtimeReplay(retainedTake.blob);
            const token = await fetchRealtimeToken(signal);
            signal.throwIfAborted();
            const segments: string[] = [];
            session = await startRealtimeTranscription({
              token: token.value,
              model: token.model,
              language: token.language,
              stream: replay.stream,
              signal,
              drainOnStop: true,
              onPartial: () => {},
              onFinal: (segment) => segments.push(segment.trim()),
              onError: (error) => {
                replayError = error;
                controller.abort();
              },
            });
            signal.throwIfAborted();
            await session.ready;
            signal.throwIfAborted();
            await replay.play(signal);
            await session.finish?.();
            text = segments.filter(Boolean).join(" ");
          } else {
            text = await transcribeRecording(retainedTake.blob, signal);
          }
          signal.throwIfAborted();
          if (!text) throw new Error(NO_SPEECH_ERROR);
          await applyTranscription(text, "insert");
          await discardRetainedTake();
        } catch (error) {
          if (inlineRetryRef.current === controller) {
            setVoiceError(
              replayError?.message ?? (error instanceof Error ? error.message : TRANSCRIBE_ERROR),
            );
          }
        } finally {
          disposeReplay();
          if (inlineRetryRef.current === controller) {
            inlineRetryRef.current = null;
            setVoiceBusy(null);
          }
        }
        return;
      }
      await transcribeAndApply(retainedTake.blob, retainedTake.mode, onSend);
    },
    [
      applyTranscription,
      discardRetainedTake,
      inline,
      recording,
      stopRetainedPlayback,
      transcribeAndApply,
      voiceBusy,
      voiceStatus?.realtime,
    ],
  );

  const confirmDraft = useCallback(
    async (onInsert: (text: string) => unknown, options?: { allowEmpty?: boolean }) => {
      const trimmed = voiceDraft.trim();
      if (!trimmed && !options?.allowEmpty) return;
      setVoiceBusy("sending");
      try {
        const inserted = await onInsert(trimmed);
        if (inserted === false) {
          throw new Error(INSERT_ERROR);
        }
        setVoiceError(null);
        setVoiceModalOpen(false);
        setVoiceDraft("");
      } catch (error) {
        setVoiceError(error instanceof Error ? error.message : INSERT_ERROR);
      } finally {
        setVoiceBusy(null);
      }
    },
    [voiceDraft],
  );

  const cancelRecording = useCallback(() => {
    generationRef.current += 1;
    disposeInline();
    if (mediaRecorderRef.current?.state === "recording") {
      dismissedRef.current = true;
      mediaRecorderRef.current.stop();
    }
    pendingSendCallbackRef.current = null;
    stopStream();
    setVoiceBusy(null);
  }, [disposeInline, stopStream]);

  const dismissModal = useCallback(() => {
    cancelRecording();
    setVoiceModalOpen(false);
    setVoiceDraft("");
  }, [cancelRecording]);

  const stopAndSend = useCallback(
    (onSend: (text: string) => void | Promise<void>) => {
      if (realtimeSessionRef.current) {
        const text = voiceDraft.trim();
        pendingSendCallbackRef.current = null;
        stopRealtimeSession();
        setRecording(false);
        if (text) {
          void applyTranscription(text, "send", onSend);
        }
        return;
      }
      const recorder = mediaRecorderRef.current;
      if (!recorder || recorder.state !== "recording") return;
      pendingSendCallbackRef.current = onSend;
      recorder.stop();
    },
    [applyTranscription, stopRealtimeSession, voiceDraft],
  );

  return {
    canUseVoice: Boolean(voiceStatus?.available),
    ...(inline && {
      voiceBlocked: Boolean(microphoneBlock),
      liveText,
      partialText,
      finishRecording,
    }),
    recording,
    hasRetainedTake,
    retainedTakePlaying,
    voiceBusy,
    voiceModalOpen,
    voiceDraft,
    setVoiceDraft,
    openDraft: useCallback((value = "") => {
      setVoiceError(null);
      setVoiceDraft(value);
      setVoiceModalOpen(true);
    }, []),
    toggleRecording,
    playRetainedTake,
    discardRetainedTake,
    retryRetainedTake,
    stopAndSend,
    cancelRecording,
    confirmDraft,
    dismissModal,
    voiceError: voiceError ?? microphoneBlock,
    clearVoiceError: useCallback(() => setVoiceError(null), []),
  };
}
