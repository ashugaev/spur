import { buildTranscriptionConfig } from "./realtime-transcription";

const CALLS_URL = "https://api.openai.com/v1/realtime/calls";
const DATA_CHANNEL = "oai-events";
const AUDIO_DRAIN_MS = 350;
const FINAL_TRANSCRIPT_TIMEOUT_MS = 15_000;

interface StartRealtimeOptions {
  token: string;
  model: string;
  language: string;
  onPartial: (text: string) => void;
  onFinal: (text: string) => void;
  onError: (err: Error) => void;
  drainOnStop?: boolean;
  stream?: MediaStream;
  signal?: AbortSignal;
}

export interface RealtimeSession {
  stop: () => Promise<void>;
  finish?: () => Promise<void>;
  ready?: Promise<void>;
}

export function createRealtimeReplay(audio: Blob) {
  const context = new AudioContext();
  const destination = context.createMediaStreamDestination();
  const input = context.createBufferSource();
  input.connect(destination);
  const ready = Promise.all([
    context.resume(),
    audio.arrayBuffer().then((bytes) => context.decodeAudioData(bytes)),
  ]);
  void ready.catch(() => undefined);
  return {
    stream: destination.stream,
    async play(signal: AbortSignal) {
      const [, decoded] = await ready;
      signal.throwIfAborted();
      input.buffer = decoded;
      await new Promise<void>((resolve, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        input.onended = () => {
          signal.removeEventListener("abort", abort);
          resolve();
        };
        input.start();
      });
    },
    close() {
      destination.stream.getTracks().forEach((track) => track.stop());
      void context.close().catch(() => undefined);
    },
  };
}

export async function startRealtimeTranscription(
  opts: StartRealtimeOptions,
): Promise<RealtimeSession> {
  const stream = opts.stream ?? (await navigator.mediaDevices.getUserMedia({ audio: true }));
  const pc = new RTCPeerConnection();
  let buffer = "";

  const micTrack = stream.getAudioTracks()[0];
  if (micTrack) {
    pc.addTrack(micTrack, stream);
  }

  const channel = pc.createDataChannel(DATA_CHANNEL);
  const drain = opts.drainOnStop ? createTranscriptDrain(channel, opts) : null;
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    drain?.close();
    opts.signal?.removeEventListener("abort", abort);
    await teardown(channel, pc, stream);
  };
  const abort = () => void stop();
  opts.signal?.addEventListener("abort", abort, { once: true });

  channel.addEventListener("open", () => {
    // Confirm the transcription config on the live session. session.type is
    // required by the Realtime API on every session.update. server_vad turn
    // detection segments utterances so a `completed` event (final transcript)
    // is emitted after each pause — gpt-4o-transcribe supports it.
    const transcription = buildTranscriptionConfig(opts.model, opts.language);
    channel.send(
      JSON.stringify({
        type: "session.update",
        session: {
          type: "transcription",
          audio: { input: { transcription, turn_detection: { type: "server_vad" } } },
        },
      }),
    );
    drain?.open();
  });

  channel.addEventListener("message", (event: MessageEvent) => {
    if (typeof event.data !== "string") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(event.data);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object" || !("type" in parsed)) return;
    if (drain) {
      drain.receive(parsed);
      return;
    }
    const type = (parsed as { type: unknown }).type;
    if (type === "conversation.item.input_audio_transcription.delta") {
      const delta = (parsed as { delta?: unknown }).delta;
      if (typeof delta === "string") {
        buffer += delta;
        opts.onPartial(buffer);
      }
      return;
    }
    if (type === "conversation.item.input_audio_transcription.completed") {
      const transcript = (parsed as { transcript?: unknown }).transcript;
      const finalText = typeof transcript === "string" ? transcript : buffer;
      buffer = "";
      opts.onFinal(finalText);
    }
  });

  try {
    opts.signal?.throwIfAborted();
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);

    const response = await fetch(CALLS_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${opts.token}`,
        "Content-Type": "application/sdp",
      },
      body: offer.sdp ?? "",
      signal: opts.signal,
    });
    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).slice(0, 300);
      const message = `OpenAI realtime calls returned ${response.status}${detail ? `: ${detail}` : ""}`;
      console.error(`[realtime-voice-client] ${message}`);
      throw new Error(message);
    }
    const answerSdp = await response.text();
    await pc.setRemoteDescription({ type: "answer", sdp: answerSdp });
  } catch (error) {
    await stop();
    throw error instanceof Error ? error : new Error("Failed to start realtime transcription");
  }

  pc.addEventListener("connectionstatechange", () => {
    if (pc.connectionState === "failed") {
      const error = new Error("Realtime connection failed");
      if (drain) drain.fail(error);
      else opts.onError(error);
    }
  });

  return {
    stop,
    ...(drain && {
      ready: drain.ready,
      finish: () => {
        if (micTrack) micTrack.enabled = false;
        return drain.finish();
      },
    }),
  };
}

function createTranscriptDrain(channel: RTCDataChannel, opts: StartRealtimeOptions) {
  const committed: string[] = [];
  const completed = new Map<string, string>();
  const partials = new Map<string, string>();
  let nextFinal = 0;
  let open!: () => void;
  let rejectReady!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    open = resolve;
    rejectReady = reject;
  });
  void ready.catch(() => undefined);

  let finishPromise: Promise<void> | undefined;
  let resolveFinish: (() => void) | undefined;
  let rejectFinish: ((error: Error) => void) | undefined;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let commitSent = false;
  let disablingVad = false;
  let commitAcknowledged = false;
  let closed = false;
  const readyTimeout = setTimeout(
    () => fail(new Error("Realtime connection timed out")),
    FINAL_TRANSCRIPT_TIMEOUT_MS,
  );
  const commitEventId = "spur-finish-dictation";

  const clearTimers = () => {
    clearTimeout(readyTimeout);
    clearTimeout(drainTimer);
    clearTimeout(timeout);
  };
  const fail = (error: Error, notify = true) => {
    if (closed) return;
    closed = true;
    clearTimers();
    rejectReady(error);
    rejectFinish?.(error);
    if (notify) opts.onError(error);
  };
  const close = () => fail(new Error("Voice recording canceled"), false);
  channel.addEventListener("close", () => fail(new Error("Realtime connection closed")));

  const finishIfComplete = () => {
    if (!commitAcknowledged || nextFinal < committed.length) return;
    clearTimers();
    closed = true;
    resolveFinish?.();
  };
  const emitText = () => {
    while (nextFinal < committed.length) {
      const transcript = completed.get(committed[nextFinal]);
      if (transcript === undefined) break;
      nextFinal += 1;
      opts.onFinal(transcript);
    }
    const pending = new Set([...committed.slice(nextFinal), ...partials.keys()]);
    opts.onPartial([...pending].map((id) => completed.get(id) ?? partials.get(id) ?? "").join(" "));
    finishIfComplete();
  };

  const send = (event: object) => {
    try {
      channel.send(JSON.stringify(event));
    } catch {
      fail(new Error("Realtime connection closed"));
    }
  };

  return {
    open() {
      clearTimeout(readyTimeout);
      open();
    },
    ready,
    close,
    fail,
    receive(event: { type: unknown }) {
      if (closed) return;
      const { type } = event;
      const {
        item_id: itemId,
        delta,
        transcript,
        error,
        session,
      } = event as {
        item_id?: unknown;
        delta?: unknown;
        transcript?: unknown;
        error?: { code?: string; event_id?: string };
        session?: { audio?: { input?: { turn_detection?: unknown } } };
      };
      if (
        type === "session.updated" &&
        disablingVad &&
        session?.audio?.input?.turn_detection === null
      ) {
        disablingVad = false;
        commitSent = true;
        send({ type: "input_audio_buffer.commit", event_id: commitEventId });
        return;
      }
      if (type === "error") {
        if (error?.event_id === commitEventId && error.code === "input_audio_buffer_commit_empty") {
          commitAcknowledged = true;
          finishIfComplete();
        } else {
          fail(new Error("Realtime transcription failed. Retry this recording."));
        }
        return;
      }
      if (typeof itemId !== "string") return;
      if (type === "input_audio_buffer.committed") {
        if (!committed.includes(itemId)) committed.push(itemId);
        if (commitSent) commitAcknowledged = true;
      } else if (type === "conversation.item.input_audio_transcription.delta") {
        if (typeof delta === "string" && !completed.has(itemId)) {
          partials.set(itemId, (partials.get(itemId) ?? "") + delta);
        }
      } else if (type === "conversation.item.input_audio_transcription.completed") {
        completed.set(itemId, typeof transcript === "string" ? transcript : "");
        partials.delete(itemId);
      } else if (type === "conversation.item.input_audio_transcription.failed") {
        fail(new Error("Realtime transcription failed. Retry this recording."));
        return;
      } else {
        return;
      }
      emitText();
    },
    finish() {
      if (finishPromise) return finishPromise;
      if (closed) return Promise.reject(new Error("Realtime connection closed"));
      finishPromise = new Promise<void>((resolve, reject) => {
        resolveFinish = resolve;
        rejectFinish = reject;
      });
      timeout = setTimeout(
        () => fail(new Error("Realtime transcription timed out. Retry this recording.")),
        FINAL_TRANSCRIPT_TIMEOUT_MS,
      );
      void ready.then(
        () => {
          if (closed) return;
          // WebRTC carries audio and control events on separate streams. Let buffered
          // audio reach the server before committing the last utterance.
          drainTimer = setTimeout(() => {
            disablingVad = true;
            send({
              type: "session.update",
              session: { type: "transcription", audio: { input: { turn_detection: null } } },
            });
          }, AUDIO_DRAIN_MS);
        },
        () => undefined,
      );
      return finishPromise;
    },
  };
}

async function teardown(
  channel: RTCDataChannel,
  pc: RTCPeerConnection,
  stream: MediaStream,
): Promise<void> {
  try {
    channel.close();
  } catch {
    // ignore: channel may already be closed
  }
  try {
    pc.close();
  } catch {
    // ignore: peer connection may already be closed
  }
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // ignore: track may already be stopped
    }
  }
}
