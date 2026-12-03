import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockVoiceState = {
  canUseVoice: true,
  recording: false,
  hasRetainedTake: false,
  retainedTakePlaying: false,
  voiceBusy: null as "starting" | "transcribing" | null,
  voiceModalOpen: true,
  voiceDraft: "hello session",
  setVoiceDraft: vi.fn(),
  toggleRecording: vi.fn(),
  playRetainedTake: vi.fn(),
  discardRetainedTake: vi.fn(),
  retryRetainedTake: vi.fn(),
  stopAndSend: vi.fn(),
  cancelRecording: vi.fn(),
  confirmDraft: vi.fn(async (onSubmit: (text: string) => void | Promise<void>) => {
    try {
      await onSubmit(mockVoiceState.voiceDraft);
    } catch {
      // Mirrors the real hook's confirmDraft, which swallows send failures
      // into voiceError instead of letting them reject.
    }
  }),
  dismissModal: vi.fn(),
  voiceError: null,
  clearVoiceError: vi.fn(),
};

const mockTerminal = {
  loadAddon: vi.fn(),
  open: vi.fn(),
  focus: vi.fn(),
  write: vi.fn(),
  dispose: vi.fn(),
  onData: vi.fn(() => ({ dispose: vi.fn() })),
  onBinary: vi.fn(() => ({ dispose: vi.fn() })),
  onWriteParsed: vi.fn(() => ({ dispose: vi.fn() })),
  onResize: vi.fn(() => ({ dispose: vi.fn() })),
  cols: 80,
  rows: 24,
  buffer: {
    active: {
      length: 0,
      getLine: vi.fn(() => undefined),
    },
    onBufferChange: vi.fn(() => ({ dispose: vi.fn() })),
  },
  parser: {
    registerCsiHandler: vi.fn(() => ({ dispose: vi.fn() })),
    registerOscHandler: vi.fn(() => ({ dispose: vi.fn() })),
  },
  options: {},
};

const mockFit = { fit: vi.fn(), dispose: vi.fn() };

vi.mock("xterm", () => ({
  Terminal: vi.fn(function Terminal() {
    return mockTerminal;
  }),
}));

vi.mock("@xterm/addon-fit", () => ({
  FitAddon: vi.fn(function FitAddon() {
    return mockFit;
  }),
}));

vi.mock("@/hooks/useVoiceInput", () => ({
  useVoiceInput: () => mockVoiceState,
}));

vi.mock("@/components/VoiceInput", () => ({
  StopSquareIcon: ({ className = "h-4 w-4" }: { className?: string }) => (
    <svg aria-hidden="true" className={className} viewBox="0 0 16 16" />
  ),
  VoiceControls: ({ voice }: { voice: typeof mockVoiceState }) => (
    <button type="button">{voice.recording ? "Stop voice recording" : "Voice"}</button>
  ),
  VoiceConfirmModal: ({
    onQueue,
    voice,
  }: {
    onQueue: (text: string) => void | Promise<void>;
    voice: typeof mockVoiceState;
  }) =>
    voice.voiceModalOpen ? (
      <button onClick={() => void voice.confirmDraft(onQueue)} type="button">
        Queue voice input
      </button>
    ) : null,
}));

const MockWebSocket = vi.fn(function MockWebSocket() {
  const ws: Record<string, unknown> = {
    readyState: 0,
    binaryType: "arraybuffer",
    send: vi.fn(),
    close: vi.fn(),
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
  };
  queueMicrotask(() => {
    ws.readyState = 1;
    (ws.onopen as (event: unknown) => void)?.({});
  });
  return ws;
});

(MockWebSocket as unknown as Record<string, number>).CONNECTING = 0;
(MockWebSocket as unknown as Record<string, number>).OPEN = 1;
(MockWebSocket as unknown as Record<string, number>).CLOSING = 2;
(MockWebSocket as unknown as Record<string, number>).CLOSED = 3;

vi.stubGlobal("WebSocket", MockWebSocket);

const RATE_LIMITED_TOAST_TEXT = "Message not sent — this session is currently rate limited";

describe("DirectTerminal send failures", () => {
  beforeEach(() => {
    window.localStorage.clear();
    mockVoiceState.confirmDraft.mockClear();
    mockVoiceState.recording = false;
    mockVoiceState.voiceModalOpen = true;
    MockWebSocket.mockClear();
    vi.stubGlobal("fetch", vi.fn());
  });

  it("shows a rate-limited toast when the send endpoint returns 409", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: "Session api-a1 is rate limited" }), {
          status: 409,
          headers: { "content-type": "application/json" },
        }),
      ),
    );

    const { DirectTerminal } = await import("@/components/DirectTerminal");

    await act(async () => {
      render(<DirectTerminal agent="claude" sessionId="rate-limited-session" />);
    });

    await waitFor(() => {
      expect(MockWebSocket).toHaveBeenCalledTimes(1);
    });

    fireEvent.click(screen.getByRole("button", { name: "Queue voice input" }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(RATE_LIMITED_TOAST_TEXT);
    });
  });

  it("does not show the rate-limited toast for a non-409 failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: "boom" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        }),
      ),
    );

    const { DirectTerminal } = await import("@/components/DirectTerminal");

    await act(async () => {
      render(<DirectTerminal agent="claude" sessionId="server-error-session" />);
    });

    await waitFor(() => {
      expect(MockWebSocket).toHaveBeenCalledTimes(1);
    });

    fireEvent.click(screen.getByRole("button", { name: "Queue voice input" }));

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining("/send"),
        expect.objectContaining({ method: "POST" }),
      );
    });
    await waitFor(() => {
      expect(mockVoiceState.confirmDraft).toHaveResolved();
    });
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("DirectTerminal Codex question scope", () => {
  it.each([
    { agent: "claude" as const, agentInputEnabled: true },
    { agent: "codex" as const, agentInputEnabled: false },
  ])(
    "does not read Codex questions for $agent with agentInputEnabled=$agentInputEnabled",
    async (props) => {
      const fetchMock = vi.fn(async () => new Response("{}"));
      vi.stubGlobal("fetch", fetchMock);
      const { DirectTerminal } = await import("@/components/DirectTerminal");
      await act(async () => {
        render(<DirectTerminal {...props} sessionId="own-pane" />);
      });
      await waitFor(() =>
        expect(screen.getByTestId("direct-terminal-header-status-dot")).toHaveAttribute(
          "data-ws-status",
          "connected",
        ),
      );
      expect(
        fetchMock.mock.calls.flat().some((value) => String(value).includes("/conversation")),
      ).toBe(false);
      expect(screen.queryByRole("button", { name: /Codex question/ })).not.toBeInTheDocument();
    },
  );
});

describe("DirectTerminal header agent and model", () => {
  beforeEach(() => {
    window.localStorage.clear();
    MockWebSocket.mockClear();
    vi.stubGlobal("fetch", vi.fn());
  });

  it("shows the agent display name and model when both are provided", async () => {
    const { DirectTerminal } = await import("@/components/DirectTerminal");

    await act(async () => {
      render(<DirectTerminal agent="codex" model="gpt-5-codex" sessionId="labeled-session" />);
    });

    const header = screen.getByTestId("direct-terminal-header");
    expect(within(header).getByText(/codex/)).toBeInTheDocument();
    expect(within(header).getByText(/gpt-5-codex/)).toBeInTheDocument();
    expect(header.textContent).not.toContain("undefined");
  });

  it("shows only the agent label when model is omitted", async () => {
    const { DirectTerminal } = await import("@/components/DirectTerminal");

    await act(async () => {
      render(<DirectTerminal agent="claude" sessionId="unlabeled-session" />);
    });

    const header = screen.getByTestId("direct-terminal-header");
    expect(within(header).getByText(/claude/)).toBeInTheDocument();
    expect(header.textContent).not.toContain("undefined");
  });

  it("omits its own header when embedded with hideHeader", async () => {
    const { DirectTerminal } = await import("@/components/DirectTerminal");

    await act(async () => {
      render(<DirectTerminal hideHeader agent="claude" sessionId="embedded-session" />);
    });

    expect(screen.queryByTestId("direct-terminal-header")).toBeNull();
    expect(screen.getByTestId("direct-terminal-surface")).toBeInTheDocument();
  });
});

describe("DirectTerminal controls safe-area", () => {
  beforeEach(() => {
    window.localStorage.clear();
    MockWebSocket.mockClear();
    vi.stubGlobal("fetch", vi.fn());
  });

  it("insets the bottom controls sideways from bottom/side safe-area without adding vertical height", async () => {
    const { DirectTerminal } = await import("@/components/DirectTerminal");

    await act(async () => {
      render(<DirectTerminal agent="claude" sessionId="safe-area-session" />);
    });

    const controls = screen.getByTestId("direct-terminal-controls");
    // Vertical padding stays fixed — no extra top/bottom height from the inset.
    expect(controls.className).toContain("py-1.5");
    expect(controls.className).not.toContain("pt-[");
    expect(controls.className).not.toContain("pb-[");
    // Side padding grows to clear rounded bottom corners (portrait) or a side
    // notch (landscape); resolves to the 0.5rem base on flat screens.
    expect(controls.className).toContain(
      "pl-[max(0.5rem,env(safe-area-inset-left),env(safe-area-inset-bottom))]",
    );
    expect(controls.className).toContain(
      "pr-[max(0.5rem,env(safe-area-inset-right),env(safe-area-inset-bottom))]",
    );
  });
});

describe("DirectTerminal key bar", () => {
  beforeEach(() => {
    window.localStorage.clear();
    MockWebSocket.mockClear();
    vi.stubGlobal("fetch", vi.fn());
  });

  it("is absent unless asked for", async () => {
    const { DirectTerminal } = await import("@/components/DirectTerminal");
    await act(async () => {
      render(<DirectTerminal agent="claude" sessionId="no-key-bar" />);
    });

    expect(screen.queryByTestId("terminal-key-bar")).toBeNull();
  });

  it("sends Esc, up and down to the terminal, has no second Enter, and is hidden from sm up", async () => {
    const { DirectTerminal } = await import("@/components/DirectTerminal");
    await act(async () => {
      render(<DirectTerminal agent="claude" keyBar sessionId="key-bar" />);
    });
    await waitFor(() => expect(MockWebSocket).toHaveBeenCalledTimes(1));
    const socket = MockWebSocket.mock.results[0]?.value as { send: ReturnType<typeof vi.fn> };
    await waitFor(() => expect((socket as unknown as { readyState: number }).readyState).toBe(1));
    const bar = within(screen.getByTestId("terminal-key-bar"));
    expect(screen.getByTestId("terminal-key-bar").className).toContain("sm:hidden");
    socket.send.mockClear();

    expect(bar.queryByRole("button", { name: "Enter" })).toBeNull();
    for (const name of ["Escape", "Arrow Up", "Arrow Down"]) {
      fireEvent.click(bar.getByRole("button", { name }));
    }

    expect(socket.send.mock.calls.map((call) => call[0])).toEqual(["\x1b", "\x1b[A", "\x1b[B"]);
  });
});
