// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startRealtimeTranscription } from "./realtime-voice-client";

class MockDataChannel {
  listeners = new Map<string, Array<(ev: unknown) => void>>();
  sent: string[] = [];
  closed = false;

  addEventListener(type: string, handler: (ev: unknown) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), handler]);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.closed = true;
  }

  fire(type: string, ev: unknown) {
    for (const handler of this.listeners.get(type) ?? []) handler(ev);
  }
}

class MockPeerConnection {
  static last: MockPeerConnection;
  channel = new MockDataChannel();
  closed = false;
  connectionState = "connecting";
  added: Array<{ track: unknown; stream: unknown }> = [];
  remote: unknown;
  pcListeners = new Map<string, Array<() => void>>();

  constructor() {
    MockPeerConnection.last = this;
  }

  addTrack(track: unknown, stream: unknown) {
    this.added.push({ track, stream });
  }

  createDataChannel() {
    return this.channel;
  }

  async createOffer() {
    return { type: "offer", sdp: "OFFER_SDP" };
  }

  async setLocalDescription() {
    return undefined;
  }

  async setRemoteDescription(desc: unknown) {
    this.remote = desc;
  }

  addEventListener(type: string, handler: () => void) {
    this.pcListeners.set(type, [...(this.pcListeners.get(type) ?? []), handler]);
  }

  close() {
    this.closed = true;
  }
}

const stopSpy = vi.fn();

function makeStream() {
  const track = { stop: stopSpy, kind: "audio" };
  return {
    getAudioTracks: () => [track],
    getTracks: () => [track],
  };
}

describe("startRealtimeTranscription", () => {
  beforeEach(() => {
    stopSpy.mockClear();
    vi.stubGlobal("RTCPeerConnection", MockPeerConnection);
    Object.defineProperty(globalThis.navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: vi.fn(async () => makeStream()) },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        status: 200,
        text: async () => "ANSWER_SDP",
      })),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("posts the SDP offer with bearer + application/sdp and sets remote answer", async () => {
    await startRealtimeTranscription({
      token: "ek_token",
      model: "gpt-realtime-whisper",
      language: "en",
      onPartial: vi.fn(),
      onFinal: vi.fn(),
      onError: vi.fn(),
    });

    const fetchMock = vi.mocked(fetch);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.openai.com/v1/realtime/calls");
    expect((init as RequestInit).headers).toMatchObject({
      Authorization: "Bearer ek_token",
      "Content-Type": "application/sdp",
    });
    expect((init as RequestInit).body).toBe("OFFER_SDP");
    expect(MockPeerConnection.last.remote).toEqual({ type: "answer", sdp: "ANSWER_SDP" });
  });

  it("sends session.update on channel open with model + language", async () => {
    await startRealtimeTranscription({
      token: "ek_token",
      model: "gpt-realtime-whisper",
      language: "en",
      onPartial: vi.fn(),
      onFinal: vi.fn(),
      onError: vi.fn(),
    });

    MockPeerConnection.last.channel.fire("open", {});
    const payload = JSON.parse(MockPeerConnection.last.channel.sent[0]);
    expect(payload.type).toBe("session.update");
    expect(payload.session.type).toBe("transcription");
    expect(payload.session.audio.input.transcription).toEqual({
      model: "gpt-realtime-whisper",
      language: "en",
    });
    // server_vad drives utterance segmentation so a final transcript is emitted.
    expect(payload.session.audio.input.turn_detection).toEqual({ type: "server_vad" });
  });

  it("accumulates delta into onPartial and emits onFinal on completed", async () => {
    const onPartial = vi.fn();
    const onFinal = vi.fn();
    await startRealtimeTranscription({
      token: "ek_token",
      model: "gpt-realtime-whisper",
      language: "en",
      onPartial,
      onFinal,
      onError: vi.fn(),
    });

    const ch = MockPeerConnection.last.channel;
    ch.fire("message", {
      data: JSON.stringify({
        type: "conversation.item.input_audio_transcription.delta",
        delta: "hel",
      }),
    });
    ch.fire("message", {
      data: JSON.stringify({
        type: "conversation.item.input_audio_transcription.delta",
        delta: "lo",
      }),
    });
    expect(onPartial).toHaveBeenLastCalledWith("hello");

    ch.fire("message", {
      data: JSON.stringify({
        type: "conversation.item.input_audio_transcription.completed",
        transcript: "hello world",
      }),
    });
    expect(onFinal).toHaveBeenCalledWith("hello world");
  });

  it("stop() closes the channel, peer connection, and stops mic tracks", async () => {
    const session = await startRealtimeTranscription({
      token: "ek_token",
      model: "gpt-realtime-whisper",
      language: "en",
      onPartial: vi.fn(),
      onFinal: vi.fn(),
      onError: vi.fn(),
    });

    await session.stop();
    expect(MockPeerConnection.last.channel.closed).toBe(true);
    expect(MockPeerConnection.last.closed).toBe(true);
    expect(stopSpy).toHaveBeenCalled();
  });

  function emit(channel: MockDataChannel, event: object) {
    channel.fire("message", { data: JSON.stringify(event) });
  }

  async function requestFinalBufferCommit(channel: MockDataChannel) {
    await vi.advanceTimersByTimeAsync(500);
    expect(JSON.parse(channel.sent.at(-1)!)).toEqual({
      type: "session.update",
      session: { type: "transcription", audio: { input: { turn_detection: null } } },
    });
    emit(channel, {
      type: "session.updated",
      session: { audio: { input: { turn_detection: null } } },
    });
    expect(JSON.parse(channel.sent.at(-1)!)).toMatchObject({ type: "input_audio_buffer.commit" });
  }

  it("drains the final buffer and preserves committed audio order when completions arrive out of order", async () => {
    vi.useFakeTimers();
    const onFinal = vi.fn();
    const session = await startRealtimeTranscription({
      token: "ek_token",
      model: "gpt-realtime-whisper",
      language: "en",
      drainOnStop: true,
      onPartial: vi.fn(),
      onFinal,
      onError: vi.fn(),
    });
    const { channel } = MockPeerConnection.last;
    channel.fire("open", {});
    emit(channel, { type: "input_audio_buffer.committed", item_id: "early" });
    const settled = vi.fn();
    const finish = session.finish?.().then(settled);
    await requestFinalBufferCommit(channel);
    emit(channel, { type: "input_audio_buffer.committed", item_id: "last" });
    emit(channel, {
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "last",
      transcript: "last words",
    });
    expect(onFinal).not.toHaveBeenCalled();
    expect(settled).not.toHaveBeenCalled();
    expect(channel.closed).toBe(false);

    emit(channel, {
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "early",
      transcript: "first words",
    });
    await finish;
    await session.stop();

    expect(onFinal.mock.calls).toEqual([["first words"], ["last words"]]);
    expect(settled).toHaveBeenCalledOnce();
    expect(channel.closed).toBe(true);
  });

  it("waits for an outstanding VAD segment when the final buffer is empty", async () => {
    vi.useFakeTimers();
    const onFinal = vi.fn();
    const onError = vi.fn();
    const session = await startRealtimeTranscription({
      token: "ek_token",
      model: "gpt-realtime-whisper",
      language: "en",
      drainOnStop: true,
      onPartial: vi.fn(),
      onFinal,
      onError,
    });
    const { channel } = MockPeerConnection.last;
    channel.fire("open", {});
    emit(channel, { type: "input_audio_buffer.committed", item_id: "vad" });
    const finish = session.finish?.();
    await requestFinalBufferCommit(channel);
    const { event_id } = JSON.parse(channel.sent.at(-1)!);
    emit(channel, { type: "error", error: { event_id, code: "input_audio_buffer_commit_empty" } });
    emit(channel, {
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "vad",
      transcript: "last",
    });
    await finish;

    expect(onFinal).toHaveBeenCalledExactlyOnceWith("last");
    expect(onError).not.toHaveBeenCalled();
    await session.stop();
  });

  it("fails finalization when the provider never returns the committed transcript", async () => {
    vi.useFakeTimers();
    const onError = vi.fn();
    const session = await startRealtimeTranscription({
      token: "ek_token",
      model: "gpt-realtime-whisper",
      language: "en",
      drainOnStop: true,
      onPartial: vi.fn(),
      onFinal: vi.fn(),
      onError,
    });
    const { channel } = MockPeerConnection.last;
    channel.fire("open", {});
    const finished = expect(session.finish?.()).rejects.toThrow("Realtime transcription timed out");
    await requestFinalBufferCommit(channel);
    emit(channel, { type: "input_audio_buffer.committed", item_id: "last" });
    await vi.advanceTimersByTimeAsync(15_000);
    await finished;

    expect(onError).toHaveBeenCalledOnce();
    await session.stop();
  });
});
