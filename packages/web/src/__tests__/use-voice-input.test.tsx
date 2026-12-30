import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { useVoiceInput } from "@/hooks/useVoiceInput";
import { createRealtimeReplay, startRealtimeTranscription } from "@/lib/realtime-voice-client";
import { holdScreenWakeLock } from "@/lib/screen-wake-lock";

vi.mock("@/lib/realtime-voice-client", () => ({
  createRealtimeReplay: vi.fn(),
  startRealtimeTranscription: vi.fn(),
}));

vi.mock("@/lib/screen-wake-lock", () => ({
  holdScreenWakeLock: vi.fn(),
}));

const mockStartRealtime = vi.mocked(startRealtimeTranscription);
const mockHoldWakeLock = vi.mocked(holdScreenWakeLock);

interface RealtimeHandlers {
  onPartial: (text: string) => void;
  onFinal: (text: string) => void;
  onError: (err: Error) => void;
}

const RETAINED_STORE_NAME = "retained-takes";

class MockMediaRecorder {
  mimeType = "audio/webm";
  state: "inactive" | "recording" = "inactive";
  private listeners = new Map<string, Array<(event?: unknown) => void>>();

  addEventListener(type: string, listener: (event?: unknown) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  start() {
    this.state = "recording";
  }

  stop() {
    this.state = "inactive";
    this.emit(
      "dataavailable",
      new Blob(["voice-audio"], {
        type: this.mimeType,
      }),
    );
    this.emit("stop");
  }

  emit(type: string, data?: Blob) {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(data ? { data } : undefined);
    }
  }
}

type MutableRequest<T> = IDBRequest<T> & {
  error: DOMException | null;
  onerror: ((this: IDBRequest<T>, ev: Event) => unknown) | null;
  onsuccess: ((this: IDBRequest<T>, ev: Event) => unknown) | null;
  result: T;
};

type MutableOpenRequest = IDBOpenDBRequest & {
  error: DOMException | null;
  onerror: ((this: IDBOpenDBRequest, ev: Event) => unknown) | null;
  onsuccess: ((this: IDBOpenDBRequest, ev: Event) => unknown) | null;
  onupgradeneeded: ((this: IDBOpenDBRequest, ev: IDBVersionChangeEvent) => unknown) | null;
  result: IDBDatabase;
};

interface RetainedRecordShape {
  blob: Blob;
  contextKey: string;
  mode: string;
  updatedAt: number;
}

function isRetainedRecordShape(value: unknown): value is RetainedRecordShape {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Partial<RetainedRecordShape>;
  return (
    record.blob instanceof Blob &&
    typeof record.contextKey === "string" &&
    typeof record.mode === "string" &&
    typeof record.updatedAt === "number"
  );
}

function createRequest<T>(result: T): MutableRequest<T> {
  return {
    error: null,
    onerror: null,
    onsuccess: null,
    result,
  } as MutableRequest<T>;
}

class FakeObjectStore {
  constructor(
    private readonly records: Map<string, unknown>,
    private readonly complete: () => void,
  ) {}

  get(key: string): IDBRequest<unknown> {
    const request = createRequest(this.records.get(key));
    queueMicrotask(() => {
      request.onsuccess?.call(request, new Event("success"));
      this.complete();
    });
    return request;
  }

  put(value: unknown): IDBRequest<unknown> {
    const request = createRequest(value);
    queueMicrotask(() => {
      if (isRetainedRecordShape(value)) {
        this.records.set(value.contextKey, value);
      }
      request.onsuccess?.call(request, new Event("success"));
      this.complete();
    });
    return request;
  }

  delete(key: string): IDBRequest<undefined> {
    const request = createRequest(undefined);
    queueMicrotask(() => {
      this.records.delete(key);
      request.onsuccess?.call(request, new Event("success"));
      this.complete();
    });
    return request;
  }
}

class FakeTransaction {
  onabort: ((this: IDBTransaction, ev: Event) => unknown) | null = null;
  oncomplete: ((this: IDBTransaction, ev: Event) => unknown) | null = null;
  onerror: ((this: IDBTransaction, ev: Event) => unknown) | null = null;
  error: DOMException | null = null;

  constructor(private readonly records: Map<string, unknown>) {}

  objectStore(): IDBObjectStore {
    return new FakeObjectStore(this.records, () => {
      queueMicrotask(() => {
        this.oncomplete?.call(this as unknown as IDBTransaction, new Event("complete"));
      });
    }) as unknown as IDBObjectStore;
  }
}

class FakeDatabase {
  constructor(private readonly stores: Map<string, Map<string, unknown>>) {}

  get objectStoreNames(): DOMStringList {
    return {
      contains: (name: string) => this.stores.has(name),
    } as DOMStringList;
  }

  createObjectStore(name: string): IDBObjectStore {
    if (!this.stores.has(name)) {
      this.stores.set(name, new Map());
    }
    return {} as IDBObjectStore;
  }

  transaction(name: string): IDBTransaction {
    const records = this.stores.get(name);
    if (!records) {
      throw new Error(`Unknown store: ${name}`);
    }
    return new FakeTransaction(records) as unknown as IDBTransaction;
  }

  close() {}
}

class FakeIndexedDb {
  private readonly stores = new Map<string, Map<string, unknown>>();

  open(): IDBOpenDBRequest {
    const request = {
      error: null,
      onerror: null,
      onsuccess: null,
      onupgradeneeded: null,
      result: new FakeDatabase(this.stores) as unknown as IDBDatabase,
    } as MutableOpenRequest;

    queueMicrotask(() => {
      if (!this.stores.has(RETAINED_STORE_NAME)) {
        request.onupgradeneeded?.call(
          request,
          new Event("upgradeneeded") as unknown as IDBVersionChangeEvent,
        );
      }
      request.onsuccess?.call(request, new Event("success"));
    });

    return request;
  }

  seed(contextKey: string, mode: "insert" | "modal" | "send") {
    if (!this.stores.has(RETAINED_STORE_NAME)) {
      this.stores.set(RETAINED_STORE_NAME, new Map());
    }
    this.stores.get(RETAINED_STORE_NAME)?.set(contextKey, {
      blob: new Blob(["persisted-audio"], { type: "audio/webm" }),
      contextKey,
      mode,
      updatedAt: Date.now(),
    } satisfies RetainedRecordShape);
  }
}

type TranscribeResponse =
  | {
      text: string;
    }
  | {
      error: string;
      status?: number;
    };

let fakeIndexedDb: FakeIndexedDb;

function stubMediaEnvironment() {
  vi.stubGlobal("MediaRecorder", MockMediaRecorder as unknown as typeof MediaRecorder);
  Object.defineProperty(global.navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: vi.fn().mockResolvedValue({
        getTracks: () => [{ stop: vi.fn() }],
      }),
    },
  });
}

function stubIndexedDb() {
  fakeIndexedDb = new FakeIndexedDb();
  vi.stubGlobal("indexedDB", {
    open: () => fakeIndexedDb.open(),
  } satisfies Pick<IDBFactory, "open">);
}

function buildFetch(responses: TranscribeResponse[]) {
  let index = 0;
  return vi.spyOn(global, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : (input as Request).url;
    if (url === "/api/runtime/voice") {
      return new Response(JSON.stringify({ available: true, language: "auto" }), {
        status: 200,
      });
    }
    if (url === "/api/runtime/voice/transcribe" && init?.method === "POST") {
      const response = responses[Math.min(index, responses.length - 1)];
      index += 1;
      if (!response) {
        throw new Error("Missing transcribe response");
      }
      if ("text" in response) {
        return new Response(JSON.stringify({ text: response.text }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: response.error }), {
        status: response.status ?? 400,
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });
}

function buildRealtimeFetch() {
  return vi.spyOn(global, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : (input as Request).url;
    if (url === "/api/runtime/voice") {
      return new Response(JSON.stringify({ available: true, language: "en", realtime: true }), {
        status: 200,
      });
    }
    if (url === "/api/runtime/voice/realtime-token" && init?.method === "POST") {
      return new Response(
        JSON.stringify({
          value: "ek_token",
          expiresAt: 1,
          model: "gpt-realtime-whisper",
          language: "en",
        }),
        { status: 200 },
      );
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });
}

function installRealtimeSession(): {
  handlers: () => RealtimeHandlers;
  stop: Mock<() => Promise<void>>;
  finish: Mock<() => Promise<void>>;
} {
  let captured: RealtimeHandlers | null = null;
  const stop = vi.fn().mockResolvedValue(undefined);
  const finish = vi.fn().mockResolvedValue(undefined);
  mockStartRealtime.mockImplementation(async (opts) => {
    captured = {
      onPartial: opts.onPartial,
      onFinal: opts.onFinal,
      onError: opts.onError,
    };
    return { stop, finish };
  });
  return {
    handlers: () => {
      if (!captured) throw new Error("realtime session not started");
      return captured;
    },
    stop,
    finish,
  };
}

function RTCPeerConnectionStub() {
  /* realtime client is mocked; only the typeof guard matters */
}

describe("useVoiceInput", () => {
  beforeEach(() => {
    stubMediaEnvironment();
    stubIndexedDb();
    mockStartRealtime.mockReset();
    mockHoldWakeLock.mockReset();
  });

  describe("inline Spawn dictation", () => {
    async function startVoice(toggle: () => void) {
      await act(async () => toggle());
    }

    it("retains the take when realtime token issuance stalls and retries it only once", async () => {
      const requests = buildRealtimeFetch();
      vi.stubGlobal("RTCPeerConnection", RTCPeerConnectionStub);
      const tracks = [{ stop: vi.fn() }, { stop: vi.fn() }];
      vi.mocked(navigator.mediaDevices.getUserMedia).mockResolvedValueOnce({
        getTracks: () => tracks,
      } as unknown as MediaStream);
      const defaultResponse = requests.getMockImplementation()!;
      let tokenRequest!: RequestInit;
      let resolveToken!: (response: Response) => void;
      const pendingToken = new Promise<Response>((resolve) => {
        resolveToken = resolve;
      });
      requests.mockImplementation((input, init) => {
        if (input !== "/api/runtime/voice/realtime-token") return defaultResponse(input, init);
        tokenRequest = init!;
        return pendingToken;
      });
      const onTranscribed = vi.fn();
      const { result } = renderHook(() =>
        useVoiceInput({ contextKey: "spawn", inline: true, onTranscribed }),
      );
      await waitFor(() => expect(result.current.canUseVoice).toBe(true));

      vi.useFakeTimers();
      await startVoice(result.current.toggleRecording);
      expect(result.current.voiceBusy).toBe("starting");
      expect(tokenRequest.signal?.aborted).toBe(false);
      await act(async () => vi.advanceTimersByTimeAsync(15_000));

      expect(tokenRequest.signal?.aborted).toBe(true);
      for (const track of tracks) expect(track.stop).toHaveBeenCalledOnce();
      expect(result.current.voiceBusy).toBeNull();
      expect(result.current.voiceError).toContain("took too long to start");
      expect(result.current.hasRetainedTake).toBe(true);
      await expect(result.current.finishRecording?.()).resolves.toBe(false);

      await act(async () => {
        resolveToken(await defaultResponse("/api/runtime/voice/realtime-token", tokenRequest));
      });
      expect(mockStartRealtime).not.toHaveBeenCalled();
      expect(result.current.recording).toBe(false);
      expect(onTranscribed).not.toHaveBeenCalled();

      const createObjectURL = vi.fn<(audio: Blob) => string>(() => "blob:retained-take");
      vi.stubGlobal(
        "URL",
        class extends URL {
          static createObjectURL = createObjectURL;
          static revokeObjectURL = vi.fn();
        },
      );
      const play = vi.fn(async () => {});
      vi.stubGlobal(
        "Audio",
        class extends EventTarget {
          play = play;
          pause = vi.fn();
        },
      );
      act(() => result.current.playRetainedTake());
      const playedAudio = createObjectURL.mock.calls[0]?.[0];
      expect(playedAudio?.size).toBeGreaterThan(0);
      expect(play).toHaveBeenCalledOnce();

      requests.mockImplementation(defaultResponse);
      const session = installRealtimeSession();
      const replay = {
        stream: { getTracks: () => [] } as unknown as MediaStream,
        play: vi.fn(async () => session.handlers().onFinal("recovered startup recording")),
        close: vi.fn(),
      };
      const makeReplay = vi.mocked(createRealtimeReplay).mockReturnValueOnce(replay);
      await act(async () => {
        await Promise.all([result.current.retryRetainedTake(), result.current.retryRetainedTake()]);
      });
      expect(makeReplay).toHaveBeenCalledExactlyOnceWith(playedAudio);
      expect(replay.play).toHaveBeenCalledOnce();
      expect(onTranscribed).toHaveBeenCalledExactlyOnceWith("recovered startup recording");
      expect(result.current.hasRetainedTake).toBe(false);
      expect(result.current.voiceError).toBeNull();
    });

    it("releases the microphone during stalled realtime setup and closes a late peer", async () => {
      buildRealtimeFetch();
      vi.stubGlobal("RTCPeerConnection", RTCPeerConnectionStub);
      const track = { stop: vi.fn() };
      vi.mocked(navigator.mediaDevices.getUserMedia).mockResolvedValueOnce({
        getTracks: () => [track],
      } as unknown as MediaStream);
      let resolvePeer!: (peer: Awaited<ReturnType<typeof startRealtimeTranscription>>) => void;
      mockStartRealtime.mockImplementation(
        () =>
          new Promise((resolve) => {
            resolvePeer = resolve;
          }),
      );
      const onTranscribed = vi.fn();
      const { result } = renderHook(() =>
        useVoiceInput({ contextKey: "spawn", inline: true, onTranscribed }),
      );
      await waitFor(() => expect(result.current.canUseVoice).toBe(true));

      vi.useFakeTimers();
      await startVoice(result.current.toggleRecording);
      const peerOptions = mockStartRealtime.mock.calls[0][0];
      expect(peerOptions.signal?.aborted).toBe(false);
      await act(async () => vi.advanceTimersByTimeAsync(15_000));

      expect(track.stop).toHaveBeenCalledOnce();
      expect(peerOptions.signal?.aborted).toBe(true);
      expect(result.current.voiceBusy).toBeNull();
      const stop = vi.fn(async () => {});
      await act(async () => {
        peerOptions.onPartial("late preview");
        peerOptions.onFinal("late transcript");
        resolvePeer({ stop });
      });
      expect(stop).toHaveBeenCalledOnce();
      expect(result.current.recording).toBe(false);
      expect(result.current.liveText).toBe("");
      expect(result.current.partialText).toBe("");
      expect(onTranscribed).not.toHaveBeenCalled();
      expect(result.current.hasRetainedTake).toBe(true);
      await act(async () => result.current.discardRetainedTake());
      expect(result.current.hasRetainedTake).toBe(false);
      expect(result.current.voiceError).toBeNull();
    });

    it("allows a fresh recording when startup times out with no audio", async () => {
      buildRealtimeFetch();
      vi.stubGlobal("RTCPeerConnection", RTCPeerConnectionStub);
      vi.stubGlobal(
        "MediaRecorder",
        class extends MockMediaRecorder {
          override stop() {
            this.state = "inactive";
            this.emit("stop");
          }
        },
      );
      mockStartRealtime.mockResolvedValueOnce({
        stop: vi.fn(async () => {}),
        ready: new Promise(() => {}),
      });
      const { result } = renderHook(() => useVoiceInput({ contextKey: "spawn", inline: true }));
      await waitFor(() => expect(result.current.canUseVoice).toBe(true));

      vi.useFakeTimers();
      await startVoice(result.current.toggleRecording);
      await act(async () => vi.advanceTimersByTimeAsync(15_000));
      expect(result.current.hasRetainedTake).toBe(false);
      expect(result.current.voiceError).toContain("took too long to start");

      installRealtimeSession();
      await startVoice(result.current.toggleRecording);
      await act(async () => vi.advanceTimersByTimeAsync(15_000));
      expect(result.current.recording).toBe(true);
      expect(result.current.voiceError).toBeNull();
    });

    it("does not retain audio if the user cancels while the timed-out recording is flushing", async () => {
      buildRealtimeFetch();
      vi.stubGlobal("RTCPeerConnection", RTCPeerConnectionStub);
      let flushAudio!: () => void;
      vi.stubGlobal(
        "MediaRecorder",
        class extends MockMediaRecorder {
          override stop() {
            this.state = "inactive";
            flushAudio = () => {
              this.emit("dataavailable", new Blob(["late audio"]));
              this.emit("stop");
            };
          }
        },
      );
      mockStartRealtime.mockResolvedValueOnce({
        stop: vi.fn(async () => {}),
        ready: new Promise(() => {}),
      });
      const onTranscribed = vi.fn();
      const { result } = renderHook(() =>
        useVoiceInput({ contextKey: "spawn", inline: true, onTranscribed }),
      );
      await waitFor(() => expect(result.current.canUseVoice).toBe(true));

      vi.useFakeTimers();
      await startVoice(result.current.toggleRecording);
      await act(async () => vi.advanceTimersByTimeAsync(15_000));
      expect(result.current.voiceBusy).toBe("transcribing");

      await act(async () => {
        result.current.cancelRecording();
        flushAudio();
      });
      expect(result.current.hasRetainedTake).toBe(false);
      expect(result.current.voiceError).toBeNull();
      expect(result.current.voiceBusy).toBeNull();
      expect(onTranscribed).not.toHaveBeenCalled();
    });

    it("joins Stop and submit until the ordinary take is inserted once", async () => {
      let resolveTranscription!: (response: Response) => void;
      const fetchRecording = buildFetch([]);
      const defaultResponse = fetchRecording.getMockImplementation()!;
      fetchRecording.mockImplementation((input, init) =>
        input === "/api/runtime/voice/transcribe"
          ? new Promise((resolve) => {
              resolveTranscription = resolve;
            })
          : defaultResponse(input, init),
      );
      const onTranscribed = vi.fn();
      const { result } = renderHook(() =>
        useVoiceInput({ contextKey: "spawn", inline: true, onTranscribed }),
      );
      await waitFor(() => expect(result.current.canUseVoice).toBe(true));
      await startVoice(result.current.toggleRecording);
      let submit: Promise<boolean> | undefined;
      await act(async () => {
        result.current.toggleRecording();
        submit = result.current.finishRecording?.();
      });
      expect(result.current.voiceBusy).toBe("transcribing");
      expect(onTranscribed).not.toHaveBeenCalled();
      await act(async () => {
        resolveTranscription(new Response(JSON.stringify({ text: "full prompt" })));
        await expect(submit).resolves.toBe(true);
      });
      expect(onTranscribed).toHaveBeenCalledExactlyOnceWith("full prompt");
      expect(
        fetchRecording.mock.calls.filter(([url]) => url === "/api/runtime/voice/transcribe"),
      ).toHaveLength(1);
    });

    it("retains a failed ordinary take and retries without submitting", async () => {
      buildFetch([{ error: "Transcription unavailable" }, { text: "retried dictation" }]);
      const onTranscribed = vi.fn();
      const { result } = renderHook(() =>
        useVoiceInput({ contextKey: "spawn", inline: true, onTranscribed }),
      );
      await waitFor(() => expect(result.current.canUseVoice).toBe(true));
      await startVoice(result.current.toggleRecording);
      await act(async () => {
        await expect(result.current.finishRecording?.()).resolves.toBe(false);
      });
      expect(onTranscribed).not.toHaveBeenCalled();
      expect(result.current.voiceError).toBe("Transcription unavailable");
      expect(result.current.hasRetainedTake).toBe(true);
      await expect(result.current.finishRecording?.()).resolves.toBe(false);

      await act(async () => result.current.retryRetainedTake());

      expect(onTranscribed).toHaveBeenCalledExactlyOnceWith("retried dictation");
      expect(result.current.hasRetainedTake).toBe(false);
      expect(result.current.voiceError).toBeNull();
    });

    it("discards the current realtime take and ignores its late final", async () => {
      buildRealtimeFetch();
      vi.stubGlobal("RTCPeerConnection", RTCPeerConnectionStub);
      const session = installRealtimeSession();
      const onTranscribed = vi.fn();
      const { result } = renderHook(() =>
        useVoiceInput({ contextKey: "spawn-option:free-text", inline: true, onTranscribed }),
      );
      await waitFor(() => expect(result.current.canUseVoice).toBe(true));
      await startVoice(result.current.toggleRecording);
      act(() => session.handlers().onFinal("preview only"));
      expect(result.current.liveText).toBe("preview only");

      act(() => {
        result.current.cancelRecording();
        session.handlers().onFinal("too late");
      });

      expect(result.current.liveText).toBe("");
      expect(result.current.partialText).toBe("");
      expect(onTranscribed).not.toHaveBeenCalled();
      expect(session.stop).toHaveBeenCalledOnce();
    });

    it("inserts the full realtime transcript only after the delayed final", async () => {
      buildRealtimeFetch();
      vi.stubGlobal("RTCPeerConnection", RTCPeerConnectionStub);
      const session = installRealtimeSession();
      let finish!: () => void;
      session.finish.mockImplementation(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      const onTranscribed = vi.fn();
      const { result } = renderHook(() =>
        useVoiceInput({ contextKey: "respawn:one", inline: true, onTranscribed }),
      );
      await waitFor(() => expect(result.current.canUseVoice).toBe(true));
      await startVoice(result.current.toggleRecording);
      act(() => {
        session.handlers().onFinal("Profile first paint");
        session.handlers().onPartial("then open");
      });
      expect(result.current.liveText).toBe("Profile first paint");
      expect(result.current.partialText).toBe("then open");
      let submit: Promise<boolean> | undefined;
      await act(async () => {
        submit = result.current.finishRecording?.();
        expect(result.current.finishRecording?.()).toBe(submit);
      });
      expect(onTranscribed).not.toHaveBeenCalled();
      expect(result.current.partialText).toBe("then open");
      await act(async () => {
        session.handlers().onFinal("then open a draft PR");
        finish();
        await expect(submit).resolves.toBe(true);
      });
      expect(onTranscribed).toHaveBeenCalledExactlyOnceWith(
        "Profile first paint then open a draft PR",
      );
      expect(session.stop).toHaveBeenCalledOnce();
      expect(result.current.liveText).toBe("");
    });

    it("replays a failed realtime take through a fresh realtime session", async () => {
      const requests = buildRealtimeFetch();
      vi.stubGlobal("RTCPeerConnection", RTCPeerConnectionStub);
      const first = installRealtimeSession();
      first.finish.mockRejectedValue(new Error("Final transcript timed out"));
      const onTranscribed = vi.fn();
      const { result } = renderHook(() =>
        useVoiceInput({ contextKey: "spawn", inline: true, onTranscribed }),
      );
      await waitFor(() => expect(result.current.canUseVoice).toBe(true));
      await startVoice(result.current.toggleRecording);
      await act(async () => {
        await expect(result.current.finishRecording?.()).resolves.toBe(false);
      });
      expect(result.current.hasRetainedTake).toBe(true);
      expect(result.current.voiceError).toBe("Final transcript timed out");
      expect(onTranscribed).not.toHaveBeenCalled();

      const retry = installRealtimeSession();
      const replay = {
        stream: { getTracks: () => [] } as unknown as MediaStream,
        play: vi.fn(async () => retry.handlers().onFinal("retried through realtime")),
        close: vi.fn(),
      };
      vi.mocked(createRealtimeReplay).mockReturnValueOnce(replay);
      await act(async () => result.current.retryRetainedTake());

      expect(
        requests.mock.calls.filter(([url]) => url === "/api/runtime/voice/realtime-token"),
      ).toHaveLength(2);
      expect(requests.mock.calls.some(([url]) => url === "/api/runtime/voice/transcribe")).toBe(
        false,
      );
      expect(retry.finish).toHaveBeenCalledOnce();
      expect(replay.play).toHaveBeenCalledOnce();
      expect(replay.close).toHaveBeenCalledOnce();
      expect(onTranscribed).toHaveBeenCalledExactlyOnceWith("retried through realtime");
      expect(result.current.hasRetainedTake).toBe(false);
    });

    it("rejects a late transcript after switching to another Spawn context", async () => {
      buildRealtimeFetch();
      vi.stubGlobal("RTCPeerConnection", RTCPeerConnectionStub);
      const session = installRealtimeSession();
      let finish!: () => void;
      session.finish.mockImplementation(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      const onTranscribed = vi.fn();
      const { result, rerender } = renderHook(
        ({ id }) => useVoiceInput({ contextKey: `desk-spawn:${id}`, inline: true, onTranscribed }),
        { initialProps: { id: "one" } },
      );
      await waitFor(() => expect(result.current.canUseVoice).toBe(true));
      await startVoice(result.current.toggleRecording);
      let submit: Promise<boolean> | undefined;
      await act(async () => {
        submit = result.current.finishRecording?.();
      });

      rerender({ id: "two" });
      await act(async () => {
        session.handlers().onFinal("words from the first Desk");
        finish();
        await expect(submit).resolves.toBe(false);
      });

      expect(onTranscribed).not.toHaveBeenCalled();
      expect(result.current.liveText).toBe("");
      expect(result.current.hasRetainedTake).toBe(false);
    });

    it("disables recording and explains an insecure browser context", async () => {
      buildFetch([]);
      vi.stubGlobal("isSecureContext", false);
      const { result } = renderHook(() => useVoiceInput({ contextKey: "spawn", inline: true }));
      await waitFor(() => expect(result.current.voiceBlocked).toBe(true));
      expect(result.current.canUseVoice).toBe(true);
      expect(result.current.voiceError).toContain("requires HTTPS");

      act(() => result.current.toggleRecording());

      expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("stops a pending microphone grant after chat teardown without inserting", async () => {
    buildFetch([{ text: "late" }]);
    let grant!: (stream: MediaStream) => void;
    const stop = vi.fn();
    vi.mocked(navigator.mediaDevices.getUserMedia).mockReturnValueOnce(
      new Promise((resolve) => {
        grant = resolve;
      }),
    );
    const onTranscribed = vi.fn();
    const { result, unmount } = renderHook(() =>
      useVoiceInput({ contextKey: "page-chat:one", onTranscribed }),
    );
    await waitFor(() => expect(result.current.canUseVoice).toBe(true));
    act(() => result.current.toggleRecording());
    unmount();
    await act(async () => grant({ getTracks: () => [{ stop }] } as unknown as MediaStream));
    expect(stop).toHaveBeenCalledOnce();
    expect(onTranscribed).not.toHaveBeenCalled();
  });

  it("suspends recording on pagehide and allows explicit recording after retained-document pageshow", async () => {
    buildFetch([{ text: "new draft" }]);
    const stop = vi.fn();
    vi.mocked(navigator.mediaDevices.getUserMedia).mockResolvedValueOnce({
      getTracks: () => [{ stop }],
    } as unknown as MediaStream);
    const onTranscribed = vi.fn();
    const { result } = renderHook(() =>
      useVoiceInput({ contextKey: "snippet-chat:retained", onTranscribed }),
    );
    await waitFor(() => expect(result.current.canUseVoice).toBe(true));
    act(() => result.current.setVoiceDraft("keep this draft"));
    await act(async () => result.current.toggleRecording());
    expect(result.current.recording).toBe(true);
    act(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
    expect(stop).toHaveBeenCalledOnce();
    expect(result.current.recording).toBe(false);
    expect(result.current.voiceBusy).toBeNull();
    act(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledOnce();
    expect(result.current.voiceDraft).toBe("keep this draft");
    expect(onTranscribed).not.toHaveBeenCalled();
    await act(async () => result.current.toggleRecording());
    expect(result.current.recording).toBe(true);
    await act(async () => result.current.toggleRecording());
    await waitFor(() => expect(onTranscribed).toHaveBeenCalledExactlyOnceWith("new draft"));
  });

  it("invalidates pending permission on pagehide and stops its late grant after retained restore", async () => {
    buildFetch([{ text: "late" }]);
    let grant!: (stream: MediaStream) => void;
    const stop = vi.fn();
    vi.mocked(navigator.mediaDevices.getUserMedia).mockReturnValueOnce(
      new Promise((resolve) => {
        grant = resolve;
      }),
    );
    const onTranscribed = vi.fn();
    const { result } = renderHook(() =>
      useVoiceInput({ contextKey: "snippet-chat:pending-retained", onTranscribed }),
    );
    await waitFor(() => expect(result.current.canUseVoice).toBe(true));
    act(() => result.current.toggleRecording());
    expect(result.current.voiceBusy).toBe("starting");
    act(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
    expect(result.current.voiceBusy).toBeNull();
    act(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
    await act(async () => grant({ getTracks: () => [{ stop }] } as unknown as MediaStream));
    expect(stop).toHaveBeenCalledOnce();
    expect(result.current.recording).toBe(false);
    expect(onTranscribed).not.toHaveBeenCalled();
    await act(async () => result.current.toggleRecording());
    expect(result.current.recording).toBe(true);
  });

  it("keeps pending voice availability usable after retained-document suspension", async () => {
    let finish!: (response: Response) => void;
    vi.spyOn(global, "fetch").mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const { result } = renderHook(() =>
      useVoiceInput({ contextKey: "snippet-chat:pending-status" }),
    );
    act(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
    act(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
    await act(async () =>
      finish(new Response(JSON.stringify({ available: true, language: "auto" }))),
    );
    await waitFor(() => expect(result.current.canUseVoice).toBe(true));
    expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();
  });

  it("resets transcription on suspension and ignores its late result after retained restore", async () => {
    let finish!: (response: Response) => void;
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      if (String(input) === "/api/runtime/voice")
        return new Response(JSON.stringify({ available: true, language: "auto" }));
      return new Promise<Response>((resolve) => {
        finish = resolve;
      });
    });
    const onTranscribed = vi.fn();
    const { result } = renderHook(() =>
      useVoiceInput({ contextKey: "snippet-chat:transcribing-retained", onTranscribed }),
    );
    await waitFor(() => expect(result.current.canUseVoice).toBe(true));
    await act(async () => result.current.toggleRecording());
    act(() => result.current.toggleRecording());
    expect(result.current.voiceBusy).toBe("transcribing");
    act(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
    expect(result.current.voiceBusy).toBeNull();
    act(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
    await act(async () => finish(new Response(JSON.stringify({ text: "old draft" }))));
    expect(onTranscribed).not.toHaveBeenCalled();
    expect(result.current.recording).toBe(false);
    expect(result.current.voiceBusy).toBeNull();
  });

  it("resets local recording on context change and can dictate in the new context", async () => {
    buildFetch([{ text: "new draft" }]);
    const stop = vi.fn();
    vi.mocked(navigator.mediaDevices.getUserMedia).mockResolvedValueOnce({
      getTracks: () => [{ stop }],
    } as unknown as MediaStream);
    const onTranscribed = vi.fn();
    const { result, rerender } = renderHook(
      ({ id }) => useVoiceInput({ contextKey: `page-chat:${id}`, onTranscribed }),
      { initialProps: { id: "one" } },
    );
    await waitFor(() => expect(result.current.canUseVoice).toBe(true));
    await act(async () => result.current.toggleRecording());
    expect(result.current.recording).toBe(true);
    rerender({ id: "two" });
    expect(stop).toHaveBeenCalledOnce();
    expect(result.current.recording).toBe(false);
    expect(result.current.voiceBusy).toBeNull();
    expect(onTranscribed).not.toHaveBeenCalled();
    await act(async () => result.current.toggleRecording());
    expect(result.current.recording).toBe(true);
    await act(async () => result.current.toggleRecording());
    await waitFor(() => expect(onTranscribed).toHaveBeenCalledWith("new draft"));
  });

  it("resets pending permission on context change and stops a late grant without changing the new recording", async () => {
    buildFetch([{ text: "new draft" }]);
    let grant!: (stream: MediaStream) => void;
    const stop = vi.fn();
    vi.mocked(navigator.mediaDevices.getUserMedia).mockReturnValueOnce(
      new Promise((resolve) => {
        grant = resolve;
      }),
    );
    const onTranscribed = vi.fn();
    const { result, rerender } = renderHook(
      ({ id }) => useVoiceInput({ contextKey: `page-chat:${id}`, onTranscribed }),
      { initialProps: { id: "one" } },
    );
    await waitFor(() => expect(result.current.canUseVoice).toBe(true));
    act(() => result.current.toggleRecording());
    expect(result.current.voiceBusy).toBe("starting");
    rerender({ id: "two" });
    expect(result.current.voiceBusy).toBeNull();
    expect(result.current.recording).toBe(false);
    await act(async () => result.current.toggleRecording());
    expect(result.current.recording).toBe(true);
    await act(async () => grant({ getTracks: () => [{ stop }] } as unknown as MediaStream));
    expect(stop).toHaveBeenCalledOnce();
    expect(result.current.recording).toBe(true);
    expect(onTranscribed).not.toHaveBeenCalled();
  });

  it("resets transcription on context change and ignores its late result", async () => {
    let finish!: (response: Response) => void;
    let transcriptions = 0;
    vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      if (String(input) === "/api/runtime/voice")
        return new Response(JSON.stringify({ available: true, language: "auto" }));
      transcriptions += 1;
      if (transcriptions === 1)
        return new Promise<Response>((resolve) => {
          finish = resolve;
        });
      return new Response(JSON.stringify({ text: "new draft" }));
    });
    const onTranscribed = vi.fn();
    const { result, rerender } = renderHook(
      ({ id }) => useVoiceInput({ contextKey: `page-chat:${id}`, onTranscribed }),
      { initialProps: { id: "one" } },
    );
    await waitFor(() => expect(result.current.canUseVoice).toBe(true));
    await act(async () => result.current.toggleRecording());
    act(() => result.current.toggleRecording());
    expect(result.current.voiceBusy).toBe("transcribing");
    rerender({ id: "two" });
    expect(result.current.voiceBusy).toBeNull();
    expect(result.current.recording).toBe(false);
    await act(async () => finish(new Response(JSON.stringify({ text: "old draft" }))));
    expect(onTranscribed).not.toHaveBeenCalled();
    expect(result.current.voiceBusy).toBeNull();
    await act(async () => result.current.toggleRecording());
    await act(async () => result.current.toggleRecording());
    await waitFor(() => expect(onTranscribed).toHaveBeenCalledExactlyOnceWith("new draft"));
  });

  it("isolates agent takes and late transcripts by field, project and draft", async () => {
    const original = 'task-agent:name:["one",1]' as const;
    const prompt = 'task-agent:prompt:["one",1]' as const;
    fakeIndexedDb.seed(prompt, "insert");
    let finish!: (response: Response) => void;
    const fetch = vi.spyOn(global, "fetch").mockImplementation(async (input) => {
      if (String(input) === "/api/runtime/voice") {
        return Response.json({ available: true, language: "auto" });
      }
      return new Promise<Response>((resolve) => {
        finish = resolve;
      });
    });
    const onTranscribed = vi.fn();
    const { result, rerender } = renderHook(
      ({ contextKey }: { contextKey: Parameters<typeof useVoiceInput>[0]["contextKey"] }) =>
        useVoiceInput({ contextKey, onTranscribed }),
      { initialProps: { contextKey: original } },
    );
    await waitFor(() => expect(result.current.canUseVoice).toBe(true));
    expect(result.current.hasRetainedTake).toBe(false);
    await act(async () => result.current.toggleRecording());
    act(() => result.current.toggleRecording());
    expect(fetch.mock.calls.some(([input]) => String(input).endsWith("/transcribe"))).toBe(true);

    rerender({ contextKey: prompt });
    await waitFor(() => expect(result.current.hasRetainedTake).toBe(true));
    await act(async () => finish(Response.json({ text: "Old name transcript" })));
    expect(onTranscribed).not.toHaveBeenCalled();
    for (const contextKey of [
      'task-agent:prompt:["two",1]',
      'task-agent:prompt:["one",2]',
    ] as const) {
      await act(async () => rerender({ contextKey }));
      expect(result.current.hasRetainedTake).toBe(false);
    }
    rerender({ contextKey: prompt });
    await waitFor(() => expect(result.current.hasRetainedTake).toBe(true));
  });

  it("drops a delayed local send callback when switching chat context", async () => {
    const stopped: Array<() => void> = [];
    class DelayedStopRecorder extends MockMediaRecorder {
      override stop() {
        this.state = "inactive";
        stopped.push(() => {
          this.emit("dataavailable", new Blob(["voice-audio"], { type: this.mimeType }));
          this.emit("stop");
        });
      }
    }
    vi.stubGlobal("MediaRecorder", DelayedStopRecorder as unknown as typeof MediaRecorder);
    buildFetch([{ text: "new draft" }]);
    const oldSend = vi.fn();
    const onTranscribed = vi.fn();
    const { result, rerender } = renderHook(
      ({ id }) => useVoiceInput({ contextKey: `page-chat:${id}`, onTranscribed }),
      { initialProps: { id: "one" } },
    );
    await waitFor(() => expect(result.current.canUseVoice).toBe(true));
    await act(async () => result.current.toggleRecording());
    act(() => result.current.stopAndSend(oldSend));
    rerender({ id: "two" });
    await act(async () => result.current.toggleRecording());
    act(() => stopped[0]?.());
    act(() => result.current.toggleRecording());
    await act(async () => stopped[1]?.());
    await waitFor(() => expect(onTranscribed).toHaveBeenCalledExactlyOnceWith("new draft"));
    expect(oldSend).not.toHaveBeenCalled();
  });

  it("stopAndSend invokes callback with transcript and skips modal", async () => {
    buildFetch([{ text: "hello world" }]);
    const send = vi.fn();
    const { result } = renderHook(() => useVoiceInput({ contextKey: "terminal:voice-session" }));

    await waitFor(() => expect(result.current.canUseVoice).toBe(true));

    await act(async () => {
      result.current.toggleRecording();
    });
    await waitFor(() => expect(result.current.recording).toBe(true));

    await act(async () => {
      result.current.stopAndSend(send);
    });

    await waitFor(() => expect(send).toHaveBeenCalledWith("hello world"));
    expect(result.current.voiceModalOpen).toBe(false);
    expect(result.current.voiceDraft).toBe("");
    expect(result.current.hasRetainedTake).toBe(false);
  });

  it("failed transcription persists the take across remount and retries the same send path", async () => {
    buildFetch([{ error: "boom", status: 400 }, { text: "recovered take" }]);
    const send = vi.fn();
    const firstRender = renderHook(() => useVoiceInput({ contextKey: "terminal:voice-session" }));

    await waitFor(() => expect(firstRender.result.current.canUseVoice).toBe(true));

    await act(async () => {
      firstRender.result.current.toggleRecording();
    });
    await waitFor(() => expect(firstRender.result.current.recording).toBe(true));

    await act(async () => {
      firstRender.result.current.stopAndSend(send);
    });

    await waitFor(() => expect(firstRender.result.current.voiceError).toBe("boom"));
    expect(send).not.toHaveBeenCalled();
    expect(firstRender.result.current.hasRetainedTake).toBe(true);

    firstRender.unmount();

    const secondRender = renderHook(() => useVoiceInput({ contextKey: "terminal:voice-session" }));

    await waitFor(() => expect(secondRender.result.current.hasRetainedTake).toBe(true));

    await act(async () => {
      await secondRender.result.current.retryRetainedTake(send);
    });

    await waitFor(() => expect(send).toHaveBeenCalledWith("recovered take"));
    expect(secondRender.result.current.hasRetainedTake).toBe(false);
    expect(secondRender.result.current.voiceError).toBe(null);
  });

  it("retains a fresh recording when send fails after transcription", async () => {
    buildFetch([{ text: "transcribed but unsent" }]);
    const { result } = renderHook(() => useVoiceInput({ contextKey: "terminal:send-error" }));

    await waitFor(() => expect(result.current.canUseVoice).toBe(true));

    await act(async () => {
      result.current.toggleRecording();
    });
    await waitFor(() => expect(result.current.recording).toBe(true));

    await act(async () => {
      result.current.stopAndSend(async () => {
        throw new Error("terminal unavailable");
      });
    });

    await waitFor(() => expect(result.current.voiceError).toBe("terminal unavailable"));
    expect(result.current.hasRetainedTake).toBe(true);
  });

  it("keeps the retained take when send fails after successful transcription", async () => {
    buildFetch([{ text: "recovered take" }]);
    fakeIndexedDb.seed("terminal:send-failure", "send");
    const { result } = renderHook(() => useVoiceInput({ contextKey: "terminal:send-failure" }));

    await waitFor(() => expect(result.current.hasRetainedTake).toBe(true));

    await act(async () => {
      await result.current.retryRetainedTake(async () => {
        throw new Error("send failed");
      });
    });

    await waitFor(() => expect(result.current.voiceError).toBe("send failed"));
    expect(result.current.hasRetainedTake).toBe(true);
  });

  it("retrying a retained modal take opens the confirm modal", async () => {
    buildFetch([{ text: "modal path" }]);
    fakeIndexedDb.seed("terminal:modal-path", "modal");
    const { result } = renderHook(() => useVoiceInput({ contextKey: "terminal:modal-path" }));

    await waitFor(() => expect(result.current.hasRetainedTake).toBe(true));

    await act(async () => {
      await result.current.retryRetainedTake();
    });

    await waitFor(() => expect(result.current.voiceModalOpen).toBe(true));
    expect(result.current.voiceDraft).toBe("modal path");
    expect(result.current.hasRetainedTake).toBe(false);
  });

  it("confirmDraft marks voiceBusy as sending while the send callback is in flight", async () => {
    buildFetch([{ text: "unused" }]);
    const { result } = renderHook(() => useVoiceInput({ contextKey: "terminal:confirm-busy" }));

    await waitFor(() => expect(result.current.canUseVoice).toBe(true));

    act(() => {
      result.current.openDraft("queued message");
    });

    let resolveSend!: () => void;
    const send = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSend = resolve;
        }),
    );

    let confirmPromise!: Promise<void>;
    act(() => {
      confirmPromise = result.current.confirmDraft(send);
    });

    await waitFor(() => expect(result.current.voiceBusy).toBe("sending"));
    expect(result.current.voiceModalOpen).toBe(true);

    await act(async () => {
      resolveSend();
      await confirmPromise;
    });

    expect(result.current.voiceBusy).toBe(null);
    expect(result.current.voiceModalOpen).toBe(false);
    expect(send).toHaveBeenCalledWith("queued message");
  });

  it("confirmDraft clears voiceBusy after the send callback rejects", async () => {
    buildFetch([{ text: "unused" }]);
    const { result } = renderHook(() => useVoiceInput({ contextKey: "terminal:confirm-fail" }));

    await waitFor(() => expect(result.current.canUseVoice).toBe(true));

    act(() => {
      result.current.openDraft("queued message");
    });

    await act(async () => {
      await result.current.confirmDraft(async () => {
        throw new Error("send failed");
      });
    });

    expect(result.current.voiceBusy).toBe(null);
    expect(result.current.voiceError).toBe("send failed");
    expect(result.current.voiceModalOpen).toBe(true);
  });

  it("holds the screen wake lock while recording and releases on stop", async () => {
    buildFetch([{ text: "hi" }]);
    const releaseLock = vi.fn();
    mockHoldWakeLock.mockReturnValue(releaseLock);
    const { result } = renderHook(() => useVoiceInput({ contextKey: "terminal:wake-stop" }));
    await waitFor(() => expect(result.current.canUseVoice).toBe(true));
    expect(mockHoldWakeLock).not.toHaveBeenCalled();

    await act(async () => {
      result.current.toggleRecording();
    });
    await waitFor(() => expect(result.current.recording).toBe(true));
    expect(mockHoldWakeLock).toHaveBeenCalledTimes(1);
    expect(releaseLock).not.toHaveBeenCalled();

    await act(async () => {
      result.current.stopAndSend(vi.fn());
    });
    await waitFor(() => expect(result.current.recording).toBe(false));
    expect(releaseLock).toHaveBeenCalledTimes(1);
  });

  it("releases the screen wake lock when recording is cancelled", async () => {
    buildFetch([{ text: "hi" }]);
    const releaseLock = vi.fn();
    mockHoldWakeLock.mockReturnValue(releaseLock);
    const { result } = renderHook(() => useVoiceInput({ contextKey: "terminal:wake-cancel" }));
    await waitFor(() => expect(result.current.canUseVoice).toBe(true));

    await act(async () => {
      result.current.toggleRecording();
    });
    await waitFor(() => expect(result.current.recording).toBe(true));
    expect(mockHoldWakeLock).toHaveBeenCalledTimes(1);

    await act(async () => {
      result.current.cancelRecording();
    });
    await waitFor(() => expect(result.current.recording).toBe(false));
    expect(releaseLock).toHaveBeenCalledTimes(1);
  });

  it("cancelRecording preserves modal draft and skips transcription", async () => {
    const fetchMock = buildFetch([{ text: "cancelled text" }]);
    const { result } = renderHook(() => useVoiceInput({ contextKey: "terminal:cancel-modal" }));

    await waitFor(() => expect(result.current.canUseVoice).toBe(true));

    act(() => {
      result.current.openDraft("existing draft");
    });

    await act(async () => {
      result.current.toggleRecording();
    });
    await waitFor(() => expect(result.current.recording).toBe(true));

    await act(async () => {
      result.current.cancelRecording();
    });

    await waitFor(() => expect(result.current.recording).toBe(false));
    expect(result.current.voiceModalOpen).toBe(true);
    expect(result.current.voiceDraft).toBe("existing draft");
    expect(result.current.voiceError).toBe(null);

    const transcribeCalls = fetchMock.mock.calls.filter(([input]) => {
      const url = typeof input === "string" ? input : (input as Request).url;
      return url === "/api/runtime/voice/transcribe";
    });
    expect(transcribeCalls).toHaveLength(0);
  });

  describe("realtime provider", () => {
    beforeEach(() => {
      vi.stubGlobal("RTCPeerConnection", RTCPeerConnectionStub);
      buildRealtimeFetch();
    });

    it("streams partials into the modal draft and never sets a retained take", async () => {
      const session = installRealtimeSession();
      const { result } = renderHook(() => useVoiceInput({ contextKey: "terminal:realtime-modal" }));

      await waitFor(() => expect(result.current.canUseVoice).toBe(true));

      await act(async () => {
        result.current.toggleRecording();
      });
      await waitFor(() => expect(result.current.recording).toBe(true));

      act(() => {
        session.handlers().onPartial("hel");
      });
      act(() => {
        session.handlers().onPartial("hello");
      });

      expect(result.current.voiceModalOpen).toBe(true);
      expect(result.current.voiceDraft).toBe("hello");
      expect(result.current.hasRetainedTake).toBe(false);
    });

    it("modal onFinal replaces the draft with the finalized text (no duplication)", async () => {
      const session = installRealtimeSession();
      const { result } = renderHook(() =>
        useVoiceInput({ contextKey: "terminal:realtime-modal-final" }),
      );

      await waitFor(() => expect(result.current.canUseVoice).toBe(true));

      await act(async () => {
        result.current.toggleRecording();
      });
      await waitFor(() => expect(result.current.recording).toBe(true));

      act(() => {
        session.handlers().onPartial("hel");
      });
      act(() => {
        session.handlers().onPartial("hello");
      });
      act(() => {
        session.handlers().onFinal("hello");
      });

      expect(result.current.voiceModalOpen).toBe(true);
      expect(result.current.voiceDraft).toBe("hello");
      expect(result.current.hasRetainedTake).toBe(false);
    });

    it("modal multi-segment dictation accumulates finalized segments without dupes", async () => {
      const session = installRealtimeSession();
      const { result } = renderHook(() =>
        useVoiceInput({ contextKey: "terminal:realtime-modal-multi" }),
      );

      await waitFor(() => expect(result.current.canUseVoice).toBe(true));

      await act(async () => {
        result.current.toggleRecording();
      });
      await waitFor(() => expect(result.current.recording).toBe(true));

      // Segment 1: partials stream, then completes.
      act(() => {
        session.handlers().onPartial("hello");
      });
      act(() => {
        session.handlers().onFinal("hello");
      });
      expect(result.current.voiceDraft).toBe("hello");

      // Segment 2: partials render as accumulated + in-progress, then completes.
      act(() => {
        session.handlers().onPartial("there");
      });
      expect(result.current.voiceDraft).toBe("hello there");
      act(() => {
        session.handlers().onFinal("there");
      });

      expect(result.current.voiceDraft).toBe("hello there");
      expect(result.current.hasRetainedTake).toBe(false);
    });

    it("changing contextKey mid-recording tears down the active session", async () => {
      const session = installRealtimeSession();
      const { result, rerender } = renderHook(
        ({ contextKey }: { contextKey: `terminal:${string}` }) => useVoiceInput({ contextKey }),
        { initialProps: { contextKey: "terminal:realtime-ctx-a" as const } },
      );

      await waitFor(() => expect(result.current.canUseVoice).toBe(true));

      await act(async () => {
        result.current.toggleRecording();
      });
      await waitFor(() => expect(result.current.recording).toBe(true));

      await act(async () => {
        rerender({ contextKey: "terminal:realtime-ctx-b" });
      });

      await waitFor(() => expect(session.stop).toHaveBeenCalled());
      expect(result.current.recording).toBe(false);
    });

    it("completed in insert mode applies via onTranscribed", async () => {
      const session = installRealtimeSession();
      const onTranscribed = vi.fn();
      const { result } = renderHook(() =>
        useVoiceInput({ contextKey: "terminal:realtime-insert", onTranscribed }),
      );

      await waitFor(() => expect(result.current.canUseVoice).toBe(true));

      await act(async () => {
        result.current.toggleRecording();
      });
      await waitFor(() => expect(result.current.recording).toBe(true));

      act(() => {
        session.handlers().onFinal("final insert");
      });

      await waitFor(() => expect(onTranscribed).toHaveBeenCalledWith("final insert"));
      expect(result.current.hasRetainedTake).toBe(false);
    });

    it("insert-mode partials do not open the modal or write a draft", async () => {
      const session = installRealtimeSession();
      const onTranscribed = vi.fn();
      const { result } = renderHook(() =>
        useVoiceInput({ contextKey: "terminal:realtime-insert-partial", onTranscribed }),
      );

      await waitFor(() => expect(result.current.canUseVoice).toBe(true));

      await act(async () => {
        result.current.toggleRecording();
      });
      await waitFor(() => expect(result.current.recording).toBe(true));

      act(() => {
        session.handlers().onPartial("strea");
        session.handlers().onPartial("streaming");
      });

      expect(result.current.voiceModalOpen).toBe(false);
      expect(result.current.voiceDraft).toBe("");
      expect(onTranscribed).not.toHaveBeenCalled();

      act(() => {
        session.handlers().onFinal("streaming done");
      });

      await waitFor(() => expect(onTranscribed).toHaveBeenCalledWith("streaming done"));
      expect(result.current.voiceModalOpen).toBe(false);
    });

    it("stopAndSend sends the accumulated draft and stops the session", async () => {
      const session = installRealtimeSession();
      const send = vi.fn();
      const { result } = renderHook(() => useVoiceInput({ contextKey: "terminal:realtime-send" }));

      await waitFor(() => expect(result.current.canUseVoice).toBe(true));

      await act(async () => {
        result.current.toggleRecording();
      });
      await waitFor(() => expect(result.current.recording).toBe(true));

      act(() => {
        session.handlers().onPartial("send this");
      });

      await act(async () => {
        result.current.stopAndSend(send);
      });

      await waitFor(() => expect(send).toHaveBeenCalledWith("send this"));
      expect(session.stop).toHaveBeenCalled();
      expect(result.current.recording).toBe(false);
      expect(result.current.hasRetainedTake).toBe(false);
    });

    it("toggling off stops the active session", async () => {
      const session = installRealtimeSession();
      const { result } = renderHook(() =>
        useVoiceInput({ contextKey: "terminal:realtime-toggle" }),
      );

      await waitFor(() => expect(result.current.canUseVoice).toBe(true));

      await act(async () => {
        result.current.toggleRecording();
      });
      await waitFor(() => expect(result.current.recording).toBe(true));

      await act(async () => {
        result.current.toggleRecording();
      });

      await waitFor(() => expect(result.current.recording).toBe(false));
      expect(session.stop).toHaveBeenCalled();
    });

    it("stops the session on unmount", async () => {
      const session = installRealtimeSession();
      const { result, unmount } = renderHook(() =>
        useVoiceInput({ contextKey: "terminal:realtime-unmount" }),
      );

      await waitFor(() => expect(result.current.canUseVoice).toBe(true));

      await act(async () => {
        result.current.toggleRecording();
      });
      await waitFor(() => expect(result.current.recording).toBe(true));

      unmount();
      expect(session.stop).toHaveBeenCalled();
    });
  });
});
