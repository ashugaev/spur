import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  classifyClaudeJsonlState,
  hasTrailingClaudeServerError,
  hasTrailingClaudeAuthenticationFailure,
  hasClaudeRecoveryAfter,
  MAX_RETAINED_CONVERSATION_ENTRIES,
  parseConversationBatch,
  parseJsonlRecord,
  pendingClaudeMenu,
  readClaudeConversationTail,
  readClaudeJsonlState,
  readClaudeTranscriptEntries,
  type ClaudeConversationReaderState,
  type ClaudeJsonlReaderState,
  type ParsedRecord,
} from "../../src/claude-jsonl-state.js";
import type { TranscriptEntry } from "../../src/types.js";

// Path resolution is mocked so the tail reader tests can point at temp files.
// The readClaudeJsonlState tests below pass a concrete `reader.filePath`, so
// they bypass resolution entirely and are unaffected by these mocks.
const { findLatestSessionFileMock, sessionFileForIdMock } = vi.hoisted(() => ({
  findLatestSessionFileMock: vi.fn(),
  sessionFileForIdMock: vi.fn(),
}));
vi.mock("../../src/agents/claude.js", () => ({
  findLatestSessionFile: findLatestSessionFileMock,
  sessionFileForId: sessionFileForIdMock,
}));

const __dirname = dirname(fileURLToPath(import.meta.url));
const NOW = 1_700_000_000_000;

function rec(overrides: Partial<ParsedRecord> & { type: string }): ParsedRecord {
  return { timestampMs: NOW - 10_000, ...overrides };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Claude background agents", () => {
  const launch = (agentId = "child") =>
    JSON.stringify({
      type: "user",
      timestamp: NOW - 360_000,
      message: { role: "user", content: [{ type: "tool_result" }] },
      toolUseResult: { isAsync: true, status: "async_launched", agentId },
    });
  const turn = (count: unknown, timestamp: number | undefined = NOW - 350_000) =>
    JSON.stringify({
      type: "system",
      subtype: "turn_duration",
      timestamp,
      pendingBackgroundAgentCount: count,
    });
  async function withReaders(
    check: (fixture: {
      filePath: string;
      childPath: string;
      poll: (cold?: boolean, sessionId?: string) => Promise<string>;
    }) => Promise<void>,
  ): Promise<void> {
    const tempDir = await mkdtemp(join(tmpdir(), "claude-background-readers-"));
    const filePath = join(tempDir, "parent.jsonl");
    const childPath = join(tempDir, "parent", "subagents", "agent-child.jsonl");
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    findLatestSessionFileMock.mockResolvedValue(filePath);
    sessionFileForIdMock.mockResolvedValue(filePath);
    let stateReader: ClaudeJsonlReaderState | undefined;
    let conversationReader: ClaudeConversationReaderState | undefined;
    try {
      await mkdir(dirname(childPath), { recursive: true });
      await writeFile(childPath, "{}\n");
      await utimes(childPath, new Date(NOW - 1_000), new Date(NOW - 1_000));
      await writeFile(filePath, `${launch()}\n${turn(1)}\n`);
      await check({
        filePath,
        childPath,
        poll: async (cold = false, sessionId) => {
          const state = await readClaudeJsonlState(
            tempDir,
            cold ? undefined : stateReader,
            sessionId,
          );
          const conversation = await readClaudeConversationTail(
            tempDir,
            cold ? undefined : conversationReader,
            sessionId,
          );
          expect(state).not.toBeNull();
          expect(conversation).not.toBeNull();
          expect(conversation?.state).toBe(state?.state);
          stateReader = state?.reader;
          conversationReader = conversation?.reader;
          return state?.state ?? "missing";
        },
      });
    } finally {
      findLatestSessionFileMock.mockReset();
      sessionFileForIdMock.mockReset();
      await rm(tempDir, { recursive: true, force: true });
    }
  }

  it("keeps a quiet parent working while its owned child writes", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "claude-background-"));
    const filePath = join(tempDir, "parent.jsonl");
    const childDir = join(tempDir, "parent", "subagents");
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      await mkdir(childDir, { recursive: true });
      const childPath = join(childDir, "agent-child.jsonl");
      await writeFile(childPath, "{}\n");
      await utimes(childPath, new Date(NOW - 1_000), new Date(NOW - 1_000));
      await writeFile(
        filePath,
        [
          JSON.stringify({
            type: "user",
            timestamp: NOW - 360_000,
            message: { role: "user", content: [{ type: "tool_result" }] },
            toolUseResult: { isAsync: true, status: "async_launched", agentId: "child" },
          }),
          JSON.stringify({
            type: "system",
            subtype: "turn_duration",
            timestamp: NOW - 350_000,
            pendingBackgroundAgentCount: 1,
          }),
          "",
        ].join("\n"),
      );
      const result = await readClaudeJsonlState(tempDir, {
        filePath,
        lastOffset: 0,
        lastMtimeMs: 0,
        tailRecords: [],
      });
      expect(result?.state).toBe("working");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("observes child expiry and refreshed writes while the parent is unchanged", async () => {
    await withReaders(async ({ childPath, poll }) => {
      expect(await poll()).toBe("working");
      vi.setSystemTime(NOW + 61_000);
      expect(await poll()).toBe("waiting");
      await utimes(childPath, new Date(NOW + 61_000), new Date(NOW + 61_000));
      expect(await poll()).toBe("working");
    });
  });

  it.each([0, undefined, -1, 1.5, "1", null, Number.MAX_VALUE])(
    "clears pending on a new zero, omitted or invalid snapshot: %s",
    async (count) => {
      await withReaders(async ({ filePath, poll }) => {
        expect(await poll()).toBe("working");
        await appendFile(filePath, `${turn(count)}\n`);
        expect(await poll()).toBe("waiting");
        expect(await poll(true)).toBe("waiting");
      });
    },
  );

  it("handles completion snapshots and later reuse of an owned child", async () => {
    await withReaders(async ({ filePath, poll }) => {
      await appendFile(filePath, `${turn(2)}\n`);
      expect(await poll()).toBe("working");
      await appendFile(filePath, `${turn(1)}\n`);
      expect(await poll()).toBe("working");
      await appendFile(filePath, `${turn(undefined)}\n`);
      expect(await poll()).toBe("waiting");
      await appendFile(filePath, `${turn(1)}\n`);
      expect(await poll()).toBe("working");
      expect(await poll(true)).toBe("working");
    });
  });

  it.each(["stale", "missing", "directory", "foreign", "future"])(
    "does not infer activity from a %s child",
    async (evidence) => {
      await withReaders(async ({ childPath, poll }) => {
        if (evidence === "stale" || evidence === "future") {
          const time = new Date(evidence === "stale" ? NOW - 61_000 : NOW + 1_000);
          await utimes(childPath, time, time);
        } else {
          await rm(childPath);
          if (evidence === "directory") await mkdir(childPath);
          if (evidence === "foreign") {
            await writeFile(join(dirname(childPath), "agent-foreign.jsonl"), "{}\n");
          }
        }
        expect(await poll()).toBe("waiting");
      });
    },
  );

  it("does not renew stale pending from parent metadata or unrelated bookkeeping", async () => {
    await withReaders(async ({ filePath, childPath, poll }) => {
      await rm(childPath);
      expect(await poll()).toBe("waiting");
      await appendFile(filePath, JSON.stringify({ type: "system", timestamp: NOW }) + "\n");
      await utimes(filePath, new Date(NOW), new Date(NOW));
      expect(await poll()).toBe("waiting");
    });
  });

  it.each(["undated", "future"])("rejects an %s pending snapshot", async (timestamp) => {
    await withReaders(async ({ filePath, poll }) => {
      const snapshot = {
        type: "system",
        subtype: "turn_duration",
        pendingBackgroundAgentCount: 1,
        ...(timestamp === "future" ? { timestamp: NOW + 1_000 } : {}),
      };
      await writeFile(filePath, `${launch()}\n${JSON.stringify(snapshot)}\n`);
      expect(await poll()).toBe("waiting");
    });
  });

  it("grants only the existing activity window to a fresh pending snapshot", async () => {
    await withReaders(async ({ filePath, childPath, poll }) => {
      await rm(childPath);
      await appendFile(filePath, `${turn(1, NOW - 1_000)}\n`);
      expect(await poll()).toBe("working");
      vi.setSystemTime(NOW + 60_000);
      expect(await poll()).toBe("waiting");
    });
  });

  it.each(["", "../child", "child/name", "child.jsonl"])(
    "rejects an unsafe ownership id: %s",
    (id) => {
      expect(parseJsonlRecord(launch(id), NOW)?.ownedBackgroundAgentId).toBeUndefined();
    },
  );

  it("accepts ownership only from a structured async user launch", () => {
    const record: Record<string, unknown> = {
      type: "user",
      message: { role: "user", content: [] },
      toolUseResult: { agentId: "child", status: "async_launched", isAsync: true },
    };
    expect(parseJsonlRecord(JSON.stringify(record), NOW)?.ownedBackgroundAgentId).toBe("child");
    record.type = "api-request-blob";
    expect(parseJsonlRecord(JSON.stringify(record), NOW)?.ownedBackgroundAgentId).toBeUndefined();
    record.type = "user";
    record.toolUseResult = { agentId: "child", status: "async_launched", isAsync: false };
    expect(parseJsonlRecord(JSON.stringify(record), NOW)?.ownedBackgroundAgentId).toBeUndefined();
  });

  it("retains pending and ownership beyond the record tail in cold and incremental reads", async () => {
    await withReaders(async ({ filePath, poll }) => {
      expect(await poll()).toBe("working");
      await appendFile(
        filePath,
        Array.from({ length: 60 }, () => JSON.stringify({ type: "system", timestamp: NOW })).join(
          "\n",
        ) + "\n",
      );
      expect(await poll()).toBe("working");
      expect(await poll(true)).toBe("working");
    });
  });

  it.each(["shrink", "equal-size", "growing", "replacement", "backwards"])(
    "clears ownership on a %s source reset",
    async (reset) => {
      await withReaders(async ({ filePath, poll }) => {
        await utimes(filePath, new Date(NOW - 2_000), new Date(NOW - 2_000));
        expect(await poll()).toBe("working");
        const originalSize = (await stat(filePath)).size;
        let replacement = `${turn(1)}\n`;
        if (reset === "equal-size")
          replacement = replacement.trimEnd().padEnd(originalSize - 1) + "\n";
        if (reset === "growing") {
          replacement +=
            JSON.stringify({ type: "system", padding: "x".repeat(originalSize) }) + "\n";
        }
        if (reset === "replacement") {
          await writeFile(`${filePath}.next`, replacement);
          await rename(`${filePath}.next`, filePath);
        } else {
          await writeFile(filePath, replacement);
        }
        const time = new Date(reset === "backwards" ? NOW - 3_000 : NOW - 1_000);
        await utimes(filePath, time, time);
        expect(await poll()).toBe("waiting");
        expect(await poll(true)).toBe("waiting");
      });
    },
  );

  it("re-resolves a changed pinned session before retaining owned children", async () => {
    await withReaders(async ({ filePath, poll }) => {
      expect(await poll(false, "first")).toBe("working");
      const nextFile = join(dirname(filePath), "next.jsonl");
      await writeFile(nextFile, `${turn(1)}\n`);
      sessionFileForIdMock.mockResolvedValue(nextFile);
      expect(await poll(false, "second")).toBe("waiting");
    });
  });

  it.each([
    { error: "authentication_failed", content: [], expected: "needs_input" },
    { error: "server_error", content: [], expected: "error" },
    {
      error: undefined,
      content: [
        {
          type: "tool_use",
          name: "AskUserQuestion",
          input: { questions: [{ question: "Continue?" }] },
        },
      ],
      expected: "needs_input",
    },
  ])("preserves parent priority: $expected", async ({ error, content, expected }) => {
    await withReaders(async ({ filePath, poll }) => {
      await appendFile(
        filePath,
        JSON.stringify({
          type: "assistant",
          timestamp: NOW,
          error,
          message: { role: "assistant", content },
        }) + "\n",
      );
      expect(await poll()).toBe(expected);
    });
  });
});

describe("classifyClaudeJsonlState", () => {
  it("returns working for empty records", () => {
    expect(classifyClaudeJsonlState([], NOW)).toBe("working");
  });

  // ── assistant stop reasons → waiting ───────────────────────────────

  it("returns waiting for assistant end_turn", () => {
    const records = [rec({ type: "assistant", stopReason: "end_turn" })];
    expect(classifyClaudeJsonlState(records, NOW)).toBe("waiting");
  });

  it("returns waiting for assistant stop_sequence", () => {
    const records = [rec({ type: "assistant", stopReason: "stop_sequence" })];
    expect(classifyClaudeJsonlState(records, NOW)).toBe("waiting");
  });

  it("returns waiting for assistant refusal", () => {
    const records = [rec({ type: "assistant", stopReason: "refusal" })];
    expect(classifyClaudeJsonlState(records, NOW)).toBe("waiting");
  });

  it("returns waiting for assistant max_tokens", () => {
    const records = [rec({ type: "assistant", stopReason: "max_tokens" })];
    expect(classifyClaudeJsonlState(records, NOW)).toBe("waiting");
  });

  // ── assistant tool_use ─────────────────────────────────────────────

  it("returns working for tool_use with recent progress", () => {
    const toolTime = NOW - 2_000;
    const records = [
      rec({ type: "assistant", hasToolUse: true, timestampMs: toolTime }),
      rec({ type: "progress", timestampMs: toolTime + 1_000 }),
    ];
    expect(classifyClaudeJsonlState(records, NOW)).toBe("working");
  });

  it("returns working for tool_use within activity window", () => {
    const records = [rec({ type: "assistant", hasToolUse: true, timestampMs: NOW - 30_000 })];
    expect(classifyClaudeJsonlState(records, NOW)).toBe("working");
  });

  it("returns needs_input immediately for AskUserQuestion metadata", () => {
    const records = [
      rec({
        type: "assistant",
        hasToolUse: true,
        requestsUserInput: true,
        timestampMs: NOW - 500,
      }),
    ];
    expect(classifyClaudeJsonlState(records, NOW)).toBe("needs_input");
  });

  it("returns waiting for tool_use past activity window with no progress", () => {
    const records = [rec({ type: "assistant", hasToolUse: true, timestampMs: NOW - 70_000 })];
    expect(classifyClaudeJsonlState(records, NOW)).toBe("waiting");
  });

  it("returns needs_input for assistant AskUserQuestion tool_use regardless of timing", () => {
    const records = [
      rec({
        type: "assistant",
        hasToolUse: true,
        requestsUserInput: true,
        timestampMs: NOW - 10 * 60_000,
      }),
    ];
    expect(classifyClaudeJsonlState(records, NOW)).toBe("needs_input");
  });

  // ── assistant without stop reason or tool_use → working ────────────

  it("returns working for assistant without stop reason", () => {
    const records = [rec({ type: "assistant" })];
    expect(classifyClaudeJsonlState(records, NOW)).toBe("working");
  });

  // ── system / stop_hook_summary / file-history-snapshot → waiting ───

  it("returns waiting for system record", () => {
    const records = [rec({ type: "system" })];
    expect(classifyClaudeJsonlState(records, NOW)).toBe("waiting");
  });

  it("returns waiting for stop_hook_summary", () => {
    const records = [rec({ type: "stop_hook_summary" })];
    expect(classifyClaudeJsonlState(records, NOW)).toBe("waiting");
  });

  it("returns waiting for file-history-snapshot", () => {
    const records = [rec({ type: "file-history-snapshot" })];
    expect(classifyClaudeJsonlState(records, NOW)).toBe("waiting");
  });

  // ── user records → working ─────────────────────────────────────────

  it("returns working for user message", () => {
    const records = [rec({ type: "user", role: "user" })];
    expect(classifyClaudeJsonlState(records, NOW)).toBe("working");
  });

  it("returns working for user tool_result", () => {
    const records = [rec({ type: "user", role: "tool_result" })];
    expect(classifyClaudeJsonlState(records, NOW)).toBe("working");
  });

  it("returns working for user tool_result within activity window", () => {
    const records = [rec({ type: "user", role: "tool_result", timestampMs: NOW - 5_000 })];
    expect(classifyClaudeJsonlState(records, NOW)).toBe("working");
  });

  it("returns needs_input for user tool_result past activity window (agent stalled)", () => {
    const records = [rec({ type: "user", role: "tool_result", timestampMs: NOW - 120_000 })];
    expect(classifyClaudeJsonlState(records, NOW, NOW - 120_000)).toBe("needs_input");
  });

  it("returns waiting for plain user message past activity window", () => {
    const records = [rec({ type: "user", role: "user", timestampMs: NOW - 120_000 })];
    expect(classifyClaudeJsonlState(records, NOW, NOW - 120_000)).toBe("waiting");
  });

  // ── interrupted turn → waiting (idle prompt) ───────────────────────

  it("returns working for an interrupted record still inside the activity window", () => {
    const records = [
      rec({ type: "user", role: "tool_result", interrupted: true, timestampMs: NOW - 5_000 }),
    ];
    expect(classifyClaudeJsonlState(records, NOW)).toBe("working");
  });

  it("returns waiting for an interrupted tool_result past the activity window", () => {
    const records = [
      rec({ type: "user", role: "tool_result", interrupted: true, timestampMs: NOW - 120_000 }),
    ];
    expect(classifyClaudeJsonlState(records, NOW, NOW - 120_000)).toBe("waiting");
  });

  it("returns waiting for a bare interrupted user record past the activity window", () => {
    const records = [
      rec({ type: "user", role: "user", interrupted: true, timestampMs: NOW - 120_000 }),
    ];
    expect(classifyClaudeJsonlState(records, NOW, NOW - 120_000)).toBe("waiting");
  });

  it("returns working again once a real user message follows the interrupt", () => {
    const records = [
      rec({ type: "user", role: "tool_result", interrupted: true, timestampMs: NOW - 20_000 }),
      rec({ type: "user", role: "user", timestampMs: NOW - 1_000 }),
    ];
    expect(classifyClaudeJsonlState(records, NOW)).toBe("working");
  });

  // ── progress → working ─────────────────────────────────────────────

  it("returns working for progress record", () => {
    const records = [rec({ type: "progress" })];
    expect(classifyClaudeJsonlState(records, NOW)).toBe("working");
  });

  // ── mixed sequences ────────────────────────────────────────────────

  it("uses the last meaningful record in a sequence", () => {
    const records = [
      rec({ type: "user", role: "user" }),
      rec({ type: "assistant", stopReason: "end_turn" }),
    ];
    expect(classifyClaudeJsonlState(records, NOW)).toBe("waiting");
  });

  it("progress after assistant end_turn means working", () => {
    const records = [
      rec({ type: "assistant", stopReason: "end_turn" }),
      rec({ type: "progress", timestampMs: NOW }),
    ];
    expect(classifyClaudeJsonlState(records, NOW)).toBe("working");
  });

  it("user message after waiting means working", () => {
    const records = [
      rec({ type: "assistant", stopReason: "end_turn" }),
      rec({ type: "user", role: "user" }),
    ];
    expect(classifyClaudeJsonlState(records, NOW)).toBe("working");
  });

  // ── fallback type → working ────────────────────────────────────────

  it("returns working for unknown record types (fallback)", () => {
    const records = [rec({ type: "unknown_type" })];
    expect(classifyClaudeJsonlState(records, NOW)).toBe("working");
  });

  // ── trailing server_error → error ───────────────────────────────────

  it("returns error for a trailing server_error record", () => {
    const records = [rec({ type: "assistant", stopReason: "stop_sequence", serverError: true })];
    expect(classifyClaudeJsonlState(records, NOW)).toBe("error");
  });

  it("keeps error when a progress record follows the server_error record", () => {
    const records = [
      rec({ type: "assistant", stopReason: "stop_sequence", serverError: true }),
      rec({ type: "progress" }),
    ];
    expect(classifyClaudeJsonlState(records, NOW)).toBe("error");
  });

  it("keeps error when a system record follows the server_error record", () => {
    const records = [
      rec({ type: "assistant", stopReason: "stop_sequence", serverError: true }),
      rec({ type: "system" }),
    ];
    expect(classifyClaudeJsonlState(records, NOW)).toBe("error");
  });

  it("keeps error when system, last-prompt and cost-state records follow the server_error line", () => {
    const ts = Date.parse("2026-09-20T11:51:02.493Z");
    const lines = [
      JSON.stringify({
        type: "assistant",
        isApiErrorMessage: true,
        error: "server_error",
        timestamp: "2026-09-20T11:51:02.493Z",
        message: {
          model: "<synthetic>",
          role: "assistant",
          stop_reason: "stop_sequence",
          content: [{ type: "text", text: "API Error: 500" }],
        },
      }),
      JSON.stringify({ type: "system" }),
      JSON.stringify({ type: "last-prompt", lastPrompt: "x", sessionId: "s" }),
      JSON.stringify({ type: "cost-state", sessionId: "s", totalCostUSD: 1 }),
    ];
    const records = lines.map((line) => parseJsonlRecord(line, ts)).filter((r) => r !== null);
    expect(classifyClaudeJsonlState(records, ts + 3_600_000)).toBe("error");
  });
});

// ── parseJsonlRecord: interrupt marker ───────────────────────────────

describe("Claude authentication", () => {
  const authLine = JSON.stringify({
    type: "assistant",
    timestamp: "2026-03-18T10:05:00.000Z",
    error: "authentication_failed",
    isApiErrorMessage: true,
    message: {
      role: "assistant",
      model: "<synthetic>",
      stop_reason: "stop_sequence",
      content: [{ type: "text", text: "Login expired · Please run /login" }],
    },
  });

  function authenticationRecord(): ParsedRecord {
    const record = parseJsonlRecord(authLine, NOW);
    if (!record) throw new Error("expected authentication record");
    return record;
  }

  const reminders =
    Array.from({ length: 75 }, (_, index) =>
      JSON.stringify(
        index % 3 === 0
          ? { type: "user", message: { role: "user", content: `Reminder ${index}` } }
          : { type: index % 3 === 1 ? "system" : "progress" },
      ),
    ).join("\n") + "\n";

  async function withReaders(
    run: (
      filePath: string,
      readBoth: (
        cold?: boolean,
      ) => Promise<
        [
          NonNullable<Awaited<ReturnType<typeof readClaudeJsonlState>>>,
          NonNullable<Awaited<ReturnType<typeof readClaudeConversationTail>>>,
        ]
      >,
    ) => Promise<void>,
  ): Promise<void> {
    const tempDir = await mkdtemp(join(tmpdir(), "claude-auth-tail-"));
    const filePath = join(tempDir, "transcript.jsonl");
    findLatestSessionFileMock.mockResolvedValue(filePath);
    let stateReader: ClaudeJsonlReaderState | undefined;
    let conversationReader: ClaudeConversationReaderState | undefined;
    try {
      await writeFile(filePath, `${authLine}\n`);
      await run(filePath, async (cold = false) => {
        const state = await readClaudeJsonlState(tempDir, cold ? undefined : stateReader);
        const conversation = await readClaudeConversationTail(
          tempDir,
          cold ? undefined : conversationReader,
        );
        if (!state || !conversation) throw new Error("expected both readers");
        stateReader = state.reader;
        conversationReader = conversation.reader;
        return [state, conversation];
      });
    } finally {
      findLatestSessionFileMock.mockReset();
      await rm(tempDir, { recursive: true, force: true });
    }
  }

  it("retains auth through incremental, cached and cold reminder tails in both readers", async () => {
    await withReaders(async (filePath, readBoth) => {
      const initial = await readBoth();
      await appendFile(filePath, reminders);
      const incremental = await readBoth();
      const cached = await readBoth();
      const cold = await readBoth(true);
      for (const pair of [incremental, cached, cold]) {
        for (const result of pair) {
          expect(result.state).toBe("needs_input");
          expect(result.reader.tailRecords).toHaveLength(50);
          expect(result.reader.tailRecords[0]?.authenticationFailed).toBe(true);
          expect(result.reader.tailRecords.slice(1).map((record) => record.type)).toEqual(
            Array.from(
              { length: 49 },
              (_, index) => ["user", "system", "progress"][(index + 26) % 3],
            ),
          );
        }
        expect(pair[1].totalEntries).toBe(26);
        expect(pair[1].entries).toHaveLength(26);
        expect(pair[1].startIndex).toBe(0);
        expect(pair[1].hasMore).toBe(false);
      }
      for (const index of [0, 1] as const) {
        expect(incremental[index].reader.tailRecords[0]).toBe(initial[index].reader.tailRecords[0]);
      }
      await appendFile(filePath, reminders);
      for (const result of await readBoth()) {
        expect(result.state).toBe("needs_input");
        expect(result.reader.tailRecords).toHaveLength(50);
      }
    });
  });

  it.each([
    { error: undefined, stop_reason: "end_turn" },
    {
      error: undefined,
      stop_reason: "tool_use",
      content: [{ type: "tool_use", name: "Read", input: {} }],
    },
    { error: "server_error", stop_reason: "stop_sequence" },
    { error: "rate_limit", stop_reason: "stop_sequence" },
  ])(
    "clears old auth before slicing a large assistant append batch: %j",
    async ({ error, ...message }) => {
      await withReaders(async (filePath, readBoth) => {
        await readBoth();
        const response = JSON.stringify({
          type: "assistant",
          error,
          message: { role: "assistant", ...message },
        });
        await appendFile(filePath, `${response}\n${reminders}`);
        for (const pair of [await readBoth(), await readBoth(true)]) {
          for (const result of pair) {
            expect(hasTrailingClaudeAuthenticationFailure(result.reader.tailRecords)).toBe(false);
            expect(result.state).not.toBe("needs_input");
            expect(result.reader.tailRecords).toHaveLength(50);
          }
        }
      });
    },
  );

  it("retains the newest repeated authentication record once, in original order", async () => {
    await withReaders(async (filePath, readBoth) => {
      await readBoth();
      const newerAuth = authLine.replace("10:05:00", "10:06:00");
      await appendFile(filePath, `${newerAuth}\n${reminders}`);
      for (const result of await readBoth()) {
        expect(result.state).toBe("needs_input");
        expect(result.reader.tailRecords).toHaveLength(50);
        expect(
          result.reader.tailRecords.filter((record) => record.authenticationFailed),
        ).toHaveLength(1);
        expect(result.reader.tailRecords[0]?.ownTimestampMs).toBe(
          Date.parse("2026-03-18T10:06:00.000Z"),
        );
      }
    });
  });

  it.each(["truncate", "replace", "backwards-mtime"])(
    "clears retained auth after transcript %s in both readers",
    async (reset) => {
      await withReaders(async (filePath, readBoth) => {
        await appendFile(filePath, reminders);
        await readBoth();
        const successful =
          JSON.stringify({
            type: "assistant",
            message: { role: "assistant", stop_reason: "end_turn", content: "Done".repeat(200) },
          }) + "\n";
        if (reset === "replace") {
          await writeFile(`${filePath}.new`, successful + reminders);
          await rename(`${filePath}.new`, filePath);
        } else {
          await writeFile(filePath, successful + (reset === "backwards-mtime" ? reminders : ""));
          if (reset === "backwards-mtime") {
            const earlier = new Date(Date.now() - 60_000);
            await utimes(filePath, earlier, earlier);
          }
        }
        for (const result of await readBoth()) {
          expect(result.state).not.toBe("needs_input");
          expect(hasTrailingClaudeAuthenticationFailure(result.reader.tailRecords)).toBe(false);
        }
      });
    },
  );

  it("recognizes the structured synthetic error despite trailing turn duration", () => {
    const record = authenticationRecord();
    expect(record).toMatchObject({ authenticationFailed: true, stopReason: "stop_sequence" });
    expect(record.serverError).toBeUndefined();
    expect(classifyClaudeJsonlState([record, rec({ type: "system" })], NOW)).toBe("needs_input");
  });

  it.each([
    { role: "user", error: "authentication_failed" },
    { role: "tool", error: "authentication_failed" },
    { role: "assistant", error: "server_error" },
    { role: "assistant", error: "rate_limit" },
    { role: "assistant" },
  ])("ignores prose and errors outside the assistant auth shape: %j", ({ role, ...fields }) => {
    const record = parseJsonlRecord(
      JSON.stringify({
        type: role,
        ...fields,
        message: { role, content: "Login expired · Please run /login" },
      }),
      NOW,
    );
    expect(record?.authenticationFailed).toBeUndefined();
  });

  it.each(["user", "system", "progress", "stop_hook_summary", "file-history-snapshot"])(
    "keeps the block after a %s record",
    (type) => {
      const records = [
        authenticationRecord(),
        rec({ type, ...(type === "user" ? { role: "user" } : {}) }),
      ];
      expect(hasTrailingClaudeAuthenticationFailure(records)).toBe(true);
      expect(classifyClaudeJsonlState(records, NOW)).toBe("needs_input");
    },
  );

  it.each([
    { stopReason: "end_turn", expected: "waiting" },
    { hasToolUse: true, expected: "working" },
    { serverError: true, expected: "error" },
    { rateLimited: true, stopReason: "stop_sequence", expected: "waiting" },
  ])("clears on a later assistant record: %j", ({ expected, ...fields }) => {
    const records = [
      authenticationRecord(),
      rec({ type: "assistant", role: "assistant", ...fields }),
    ];
    expect(hasTrailingClaudeAuthenticationFailure(records)).toBe(false);
    expect(classifyClaudeJsonlState(records, NOW)).toBe(expected);
  });

  it("replays failure, user retry, cached read and assistant recovery incrementally", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "claude-auth-"));
    const filePath = join(tempDir, "transcript.jsonl");
    try {
      await writeFile(
        filePath,
        `${authLine}\n${JSON.stringify({ type: "system", subtype: "turn_duration" })}\n`,
      );
      const failed = await readClaudeJsonlState(tempDir, {
        filePath,
        lastOffset: 0,
        lastMtimeMs: 0,
        tailRecords: [],
      });
      expect(failed?.state).toBe("needs_input");
      expect(failed?.serverError).toBe(false);
      const retryLine = JSON.stringify({
        type: "user",
        message: { role: "user", content: "Continue" },
      });
      await appendFile(filePath, `${retryLine}\n`);
      const later = new Date(Date.now() + 5000);
      await utimes(filePath, later, later);
      const retry = await readClaudeJsonlState(tempDir, failed?.reader);
      expect(retry?.state).toBe("needs_input");
      expect((await readClaudeJsonlState(tempDir, retry?.reader))?.state).toBe("needs_input");
      const success = JSON.stringify({
        type: "assistant",
        message: { role: "assistant", stop_reason: "end_turn", content: "Done" },
      });
      await appendFile(filePath, `${success}\n`);
      const recoveredAt = new Date(Date.now() + 10_000);
      await utimes(filePath, recoveredAt, recoveredAt);
      const recovered = await readClaudeJsonlState(tempDir, retry?.reader);
      expect(recovered?.state).toBe("waiting");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe("pendingClaudeMenu", () => {
  const TS = 1_700_000_000_000;
  const ask = (question: Record<string, unknown>, questions = [question]) =>
    parseJsonlRecord(
      JSON.stringify({
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            { type: "tool_use", id: "toolu_menu", name: "AskUserQuestion", input: { questions } },
          ],
        },
      }),
      TS,
    ) as ParsedRecord;
  const single = {
    header: "Deploy",
    question: "Deploy now?",
    options: [{ label: "Yes" }, { label: "Later" }],
  };

  it("returns the single-select menu the trailing record waits on", () => {
    expect(pendingClaudeMenu([ask(single)])).toEqual({
      id: "toolu_menu",
      question: "Deploy now?",
      options: [
        { text: "Yes", index: 0 },
        { text: "Later", index: 1 },
      ],
    });
  });

  it("carries trimmed option descriptions capped at 120 characters", () => {
    const menu = pendingClaudeMenu([
      ask({
        ...single,
        options: [
          { label: "Yes", description: "  ship it  " },
          { label: "Later", description: "x".repeat(130) },
          { label: "No", description: "   " },
        ],
      }),
    ]);
    expect(menu?.options).toEqual([
      { text: "Yes", index: 0, description: "ship it" },
      { text: "Later", index: 1, description: "x".repeat(120) },
      { text: "No", index: 2 },
    ]);
  });

  it("offers no menu for multi-select, two questions, or nine options", () => {
    expect(pendingClaudeMenu([ask({ ...single, multiSelect: true })])).toBeUndefined();
    expect(pendingClaudeMenu([ask(single, [single, single])])).toBeUndefined();
    const nine = Array.from({ length: 9 }, (_, index) => ({ label: `o${index}` }));
    expect(pendingClaudeMenu([ask({ ...single, options: nine })])).toBeUndefined();
  });

  it("offers no menu once a later record follows", () => {
    const answered = parseJsonlRecord(
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_menu", content: "Yes" }],
        },
      }),
      TS,
    ) as ParsedRecord;
    expect(pendingClaudeMenu([ask(single), answered])).toBeUndefined();
  });
});

describe("parseJsonlRecord interrupt detection", () => {
  const TS = 1_700_000_000_000;
  const marker = "[Request interrupted by user]";
  const toolMarker = "[Request interrupted by user for tool use]";

  it("flags a tool_result interrupt record", () => {
    const line = JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_1", content: toolMarker }],
      },
    });
    expect(parseJsonlRecord(line, TS)).toMatchObject({
      type: "user",
      role: "tool_result",
      interrupted: true,
    });
  });

  it("flags a bare text-block interrupt record", () => {
    const line = JSON.stringify({
      type: "user",
      message: { role: "user", content: [{ type: "text", text: marker }] },
    });
    expect(parseJsonlRecord(line, TS)).toMatchObject({
      type: "user",
      role: "user",
      interrupted: true,
    });
  });

  it("flags a string-content interrupt record", () => {
    const line = JSON.stringify({ type: "user", message: { role: "user", content: marker } });
    expect(parseJsonlRecord(line, TS)).toMatchObject({ type: "user", interrupted: true });
  });

  it("leaves a tool_result whose stdout merely starts with the marker unflagged", () => {
    // A genuine stalled Bash call whose output quotes the marker: flagging it
    // would suppress the needs_input alert it must raise.
    const line = JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_2",
            content: `${toolMarker}\n${marker}\nmatches in 3 files`,
          },
        ],
      },
    });
    const record = parseJsonlRecord(line, TS);
    expect(record?.interrupted).toBeUndefined();
  });

  it("leaves an ordinary user message unflagged", () => {
    const line = JSON.stringify({
      type: "user",
      message: { role: "user", content: [{ type: "text", text: "keep going" }] },
    });
    const record = parseJsonlRecord(line, TS);
    expect(record?.interrupted).toBeUndefined();
  });

  it("leaves a message that merely quotes the marker mid-text unflagged", () => {
    const line = JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: [{ type: "text", text: `the transcript shows ${marker} after an esc` }],
      },
    });
    const record = parseJsonlRecord(line, TS);
    expect(record?.interrupted).toBeUndefined();
  });
});

// ── parseJsonlRecord: server_error detector ──────────────────────────

describe("server-error recovery evidence", () => {
  it.each([
    undefined,
    "invalid",
    "2026-03-18T09:00:00Z",
    "2026-03-18T10:00:00Z",
    "2026-03-18T11:00:00Z",
  ])("uses the assistant's own timestamp: %s", (timestamp) => {
    const fallback = Date.parse("2026-03-19T00:00:00Z");
    const record = parseJsonlRecord(
      JSON.stringify({
        type: "assistant",
        sessionId: "session-1",
        timestamp,
        message: {
          role: "assistant",
          model: "test-model",
          content: [{ type: "text", text: "Recovered" }],
        },
      }),
      fallback,
    );
    expect(record).not.toBeNull();
    if (!record) throw new Error("Expected assistant record");
    const parsedTime = timestamp === undefined ? NaN : Date.parse(timestamp);
    const valid = Number.isFinite(parsedTime);
    expect(record.ownTimestampMs).toBe(valid ? parsedTime : undefined);
    expect(record.timestampMs).toBe(valid ? parsedTime : fallback);
    expect(hasClaudeRecoveryAfter([record], "2026-03-18T10:00:00Z")).toBe(
      timestamp === "2026-03-18T11:00:00Z",
    );
  });

  it.each(["user", "tool_result", "serverError", "rateLimited", "interrupted", "synthetic"])(
    "rejects %s as recovery evidence",
    (kind) => {
      const record: ParsedRecord = {
        type: "assistant",
        role: "assistant",
        model: "test-model",
        timestampMs: 10,
        ownTimestampMs: 10,
      };
      if (kind === "user" || kind === "tool_result") record.role = kind;
      else if (kind === "synthetic") delete record.model;
      else if (kind === "serverError") record.serverError = true;
      else if (kind === "rateLimited") record.rateLimited = true;
      else record.interrupted = true;
      expect(hasClaudeRecoveryAfter([record], new Date(0).toISOString())).toBe(false);
    },
  );
});

describe("parseJsonlRecord server_error detection", () => {
  const CLAUDE_SERVER_ERROR_WITH_STATUS_LINE = JSON.stringify({
    type: "assistant",
    isApiErrorMessage: true,
    apiErrorStatus: 529,
    error: "server_error",
    message: {
      model: "<synthetic>",
      role: "assistant",
      stop_reason: "stop_sequence",
      content: [{ type: "text", text: "API Error: 529 Overloaded." }],
    },
  });
  const CLAUDE_SERVER_ERROR_NO_STATUS_LINE = JSON.stringify({
    type: "assistant",
    isApiErrorMessage: true,
    error: "server_error",
    message: {
      model: "<synthetic>",
      role: "assistant",
      stop_reason: "stop_sequence",
      content: [{ type: "text", text: "API Error: Unable to connect to API (ConnectionRefused)" }],
    },
  });
  const CLAUDE_RATE_LIMIT_LINE = JSON.stringify({
    type: "assistant",
    isApiErrorMessage: true,
    apiErrorStatus: 429,
    error: "rate_limit",
    message: {
      model: "<synthetic>",
      role: "assistant",
      stop_reason: "stop_sequence",
      content: [{ type: "text", text: "You've hit your session limit · resets 1pm (UTC)" }],
    },
  });
  const CLAUDE_PROSE_MENTIONING_500_LINE = JSON.stringify({
    type: "assistant",
    message: {
      role: "assistant",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "The server returned API Error: 500 earlier, now fixed." }],
    },
  });

  it("flags a server_error record with apiErrorStatus", () => {
    const record = parseJsonlRecord(CLAUDE_SERVER_ERROR_WITH_STATUS_LINE, 0);
    expect(record?.serverError).toBe(true);
  });

  it("flags a server_error record with no apiErrorStatus (connection-refused class)", () => {
    const record = parseJsonlRecord(CLAUDE_SERVER_ERROR_NO_STATUS_LINE, 0);
    expect(record?.serverError).toBe(true);
  });

  it("does not flag a rate_limit record", () => {
    const record = parseJsonlRecord(CLAUDE_RATE_LIMIT_LINE, 0);
    expect(record?.serverError).toBeUndefined();
    expect(record?.rateLimited).toBe(true);
  });

  it("does not flag assistant prose that merely mentions API Error: 500", () => {
    const record = parseJsonlRecord(CLAUDE_PROSE_MENTIONING_500_LINE, 0);
    expect(record?.serverError).toBeUndefined();
  });
});

describe("parseJsonlRecord token usage", () => {
  it("extracts every structured component from a sanitized real-format fixture", async () => {
    const filePath = join(__dirname, "../fixtures/agent-history/claude/token-components.jsonl");
    const result = await readClaudeJsonlState("/unused", {
      filePath,
      lastOffset: 0,
      lastMtimeMs: 0,
      tailRecords: [],
    });

    expect(result?.tokenUsage).toEqual({
      provider: "claude",
      generationId: "claude:session-sanitized:msg-first",
      inputTokens: 69,
      outputTokens: 50,
      totalTokens: 119,
      cacheReadInputTokens: 34,
      cacheWriteInputTokens: 23,
      reasoningOutputTokens: 16,
      cacheWrite5mInputTokens: 5,
      cacheWrite1hInputTokens: 18,
    });
  });

  it("counts advisor calls once and gives nested cache TTL totals precedence", async () => {
    const filePath = join(
      __dirname,
      "../fixtures/agent-history/claude/advisor-token-components.jsonl",
    );
    const result = await readClaudeJsonlState("/unused", {
      filePath,
      lastOffset: 0,
      lastMtimeMs: 0,
      tailRecords: [],
    });

    expect(result?.tokenUsage).toEqual({
      provider: "claude",
      generationId: "claude:session-advisor-sanitized:msg-advisor",
      inputTokens: 77,
      outputTokens: 13,
      totalTokens: 90,
      cacheReadInputTokens: 37,
      cacheWriteInputTokens: 27,
    });
  });

  it("counts cache input and exposes a message id for deduplication", () => {
    const record = parseJsonlRecord(
      JSON.stringify({
        type: "assistant",
        sessionId: "session-1",
        message: {
          id: "msg-1",
          role: "assistant",
          usage: {
            input_tokens: 10,
            cache_creation_input_tokens: 20,
            cache_read_input_tokens: 30,
            output_tokens: 4,
          },
        },
      }),
      0,
    );
    expect(record).toMatchObject({
      messageId: "msg-1",
      tokenUsage: {
        inputTokens: 10,
        cacheCreationInputTokens: 20,
        cacheReadInputTokens: 30,
        outputTokens: 4,
      },
    });
  });

  it("rejects a present malformed token instead of coercing it to zero", () => {
    const parsed = parseJsonlRecord(
      JSON.stringify({
        type: "assistant",
        sessionId: "session-1",
        message: {
          id: "msg-bad",
          role: "assistant",
          usage: { input_tokens: "10", output_tokens: 2 },
        },
      }),
      0,
    );
    expect(parsed?.tokenUsage).toBeUndefined();
  });

  it("takes component-wise maxima for duplicate message records", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "claude-usage-components-"));
    const filePath = join(tempDir, "session.jsonl");
    const record = (usage: Record<string, number>) =>
      JSON.stringify({
        type: "assistant",
        sessionId: "session-1",
        message: { id: "msg-1", role: "assistant", usage },
      });
    try {
      await writeFile(
        filePath,
        `${record({ input_tokens: 10, output_tokens: 2 })}\n${record({ cache_creation_input_tokens: 20, cache_read_input_tokens: 30, output_tokens: 1 })}\n`,
        "utf8",
      );
      const result = await readClaudeJsonlState(tempDir, {
        filePath,
        lastOffset: 0,
        lastMtimeMs: 0,
        tailRecords: [],
      });

      expect(result?.tokenUsage).toMatchObject({
        inputTokens: 60,
        outputTokens: 2,
        totalTokens: 62,
      });

      await writeFile(filePath, `${record({ input_tokens: 1 })}\n`, "utf8");
      const afterTruncation = await readClaudeJsonlState(tempDir, result?.reader);
      expect(afterTruncation?.tokenUsage).toMatchObject({
        inputTokens: 1,
        outputTokens: 0,
        totalTokens: 1,
      });
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("keeps nested cache totals authoritative across progressive duplicates", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "claude-cache-precedence-"));
    const filePath = join(tempDir, "session.jsonl");
    const record = (usage: Record<string, unknown>) =>
      JSON.stringify({
        type: "assistant",
        sessionId: "session-1",
        message: { id: "msg-1", role: "assistant", usage },
      });
    try {
      await writeFile(
        filePath,
        `${record({ input_tokens: 1, cache_creation_input_tokens: 99, cache_creation: { ephemeral_5m_input_tokens: 3 }, output_tokens: 1 })}\n${record({ input_tokens: 1, cache_creation_input_tokens: 99, output_tokens: 1 })}\n`,
        "utf8",
      );

      const result = await readClaudeJsonlState(tempDir, {
        filePath,
        lastOffset: 0,
        lastMtimeMs: 0,
        tailRecords: [],
      });

      expect(result?.tokenUsage).toMatchObject({
        inputTokens: 4,
        cacheWriteInputTokens: 3,
        cacheWrite5mInputTokens: 3,
        cacheWrite1hInputTokens: 0,
        outputTokens: 1,
        totalTokens: 5,
      });
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

// ── parseJsonlRecord rate-limit reset detection ─────────────────────────

describe("parseJsonlRecord rate_limit reset detection", () => {
  const structuredLine = (fields: Record<string, unknown>) =>
    JSON.stringify({
      type: "assistant",
      isApiErrorMessage: true,
      error: "rate_limit",
      message: {
        model: "<synthetic>",
        role: "assistant",
        stop_reason: "stop_sequence",
        content: [{ type: "text", text: "You've hit your 5-hour limit · resets 2:40am (UTC)" }],
      },
      ...fields,
    });
  const resetAtMs = Date.parse("2026-11-13T02:20:00.000Z");
  const resetSeconds = resetAtMs / 1000;

  const RATE_LIMIT_LINE_NO_TIMESTAMP = JSON.stringify({
    type: "assistant",
    isApiErrorMessage: true,
    apiErrorStatus: 429,
    error: "rate_limit",
    message: {
      model: "<synthetic>",
      role: "assistant",
      stop_reason: "stop_sequence",
      content: [{ type: "text", text: "You've hit your session limit · resets 1pm (UTC)" }],
    },
  });
  const RATE_LIMIT_LINE_WITH_TIMESTAMP = JSON.stringify({
    type: "assistant",
    isApiErrorMessage: true,
    apiErrorStatus: 429,
    error: "rate_limit",
    timestamp: "2026-07-12T18:18:45.588Z",
    message: {
      model: "<synthetic>",
      role: "assistant",
      stop_reason: "stop_sequence",
      content: [{ type: "text", text: "You've hit your session limit · resets 7pm (UTC)" }],
    },
  });

  it("leaves rateLimitResetAtMs undefined when the record carries no own timestamp (gated on a literal anchor, DECISION 1)", () => {
    const record = parseJsonlRecord(RATE_LIMIT_LINE_NO_TIMESTAMP, 0);
    expect(record?.rateLimited).toBe(true);
    expect(record?.rateLimitResetAtMs).toBeUndefined();
  });

  it("anchors the parse to the record's own timestamp when present", () => {
    const record = parseJsonlRecord(RATE_LIMIT_LINE_WITH_TIMESTAMP, 0);
    expect(record?.rateLimited).toBe(true);
    expect(record?.rateLimitResetAtMs).toBe(Date.parse("2026-07-12T19:00:00.000Z"));
  });

  it("takes quotaLimits before apiErrorParams without an own timestamp", () => {
    const record = parseJsonlRecord(
      structuredLine({
        quotaLimits: { resetsAt: resetSeconds },
        apiErrorParams: { rate_limit_info: { resetsAt: resetSeconds + 60 } },
      }),
      0,
    );
    expect(record?.rateLimited).toBe(true);
    expect(record?.rateLimitResetAtMs).toBe(resetAtMs);
  });

  it("takes a valid structured reset before a different banner reset", () => {
    const record = parseJsonlRecord(
      structuredLine({
        timestamp: "2026-11-13T01:28:46.000Z",
        quotaLimits: { resetsAt: resetSeconds },
      }),
      0,
    );
    expect(record?.rateLimitResetAtMs).toBe(resetAtMs);
  });

  it.each(["invalid", 0, -1, 1e16, null])(
    "falls through malformed primary reset %s to apiErrorParams",
    (resetsAt) => {
      const record = parseJsonlRecord(
        structuredLine({
          quotaLimits: { resetsAt },
          apiErrorParams: { rate_limit_info: { resetsAt: resetSeconds } },
        }),
        0,
      );
      expect(record?.rateLimitResetAtMs).toBe(resetAtMs);
    },
  );

  it("falls through malformed structured resets to text anchored to the own timestamp", () => {
    const record = parseJsonlRecord(
      structuredLine({
        timestamp: "2026-11-13T01:28:46.000Z",
        quotaLimits: { resetsAt: 1e16 },
        apiErrorParams: { rate_limit_info: { resetsAt: "invalid" } },
      }),
      Date.parse("2026-11-14T12:00:00.000Z"),
    );
    expect(record?.rateLimitResetAtMs).toBe(Date.parse("2026-11-13T02:40:00.000Z"));
  });

  it("does not take structured resets from a non-rate-limit assistant record", () => {
    const record = parseJsonlRecord(
      structuredLine({ error: undefined, quotaLimits: { resetsAt: resetSeconds } }),
      0,
    );
    expect(record?.rateLimited).toBeUndefined();
    expect(record?.rateLimitResetAtMs).toBeUndefined();
  });

  it("leaves rateLimitResetAtMs undefined on a normal (non-rate-limit) assistant record", () => {
    const line = JSON.stringify({
      type: "assistant",
      timestamp: "2026-07-12T18:18:45.588Z",
      message: {
        role: "assistant",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "Done." }],
      },
    });
    const record = parseJsonlRecord(line, 0);
    expect(record?.rateLimited).toBeUndefined();
    expect(record?.rateLimitResetAtMs).toBeUndefined();
  });

  it("parses rateLimitResetAtMs from a dated weekly-limit banner", () => {
    const line = JSON.stringify({
      type: "assistant",
      isApiErrorMessage: true,
      apiErrorStatus: 429,
      error: "rate_limit",
      timestamp: "2026-07-12T18:18:45.588Z",
      message: {
        model: "<synthetic>",
        role: "assistant",
        stop_reason: "stop_sequence",
        content: [
          { type: "text", text: "You've hit your weekly limit · resets Jul 15, 8am (UTC)" },
        ],
      },
    });
    const record = parseJsonlRecord(line, 0);
    expect(record?.rateLimited).toBe(true);
    expect(record?.rateLimitResetAtMs).toBe(Date.parse("2026-07-15T08:00:00.000Z"));
  });
});

// ── hasTrailingClaudeServerError ──────────────────────────────────────

describe("individual spend native record reset", () => {
  it.each([
    ["2026-11-08T19:32:49.242Z", "rate_limit", Date.parse("2026-11-11T08:00:00.000Z")],
    [undefined, "rate_limit", undefined],
    ["invalid", "rate_limit", undefined],
    ["2026-11-08T19:32:49.242Z", undefined, undefined],
  ])("requires the error record's own timestamp: %s / %s", (timestamp, error, reset) => {
    const record = parseJsonlRecord(
      JSON.stringify({
        type: "assistant",
        timestamp,
        error,
        message: {
          role: "assistant",
          model: "<synthetic>",
          stop_reason: "stop_sequence",
          content: [
            {
              type: "text",
              text: "You've hit your individual spend limit · run /usage-credits to ask your admin for a higher limit · your weekly limit resets Nov 11, 8am (UTC)",
            },
          ],
        },
      }),
      Date.parse("2026-11-12T00:00:00.000Z"),
    );
    expect(record?.rateLimited).toBe(error === "rate_limit" ? true : undefined);
    expect(record?.rateLimitResetAtMs).toBe(reset);
  });
});

describe("hasTrailingClaudeServerError", () => {
  it("returns true for a trailing server_error record", () => {
    const records = [rec({ type: "assistant", serverError: true })];
    expect(hasTrailingClaudeServerError(records)).toBe(true);
  });

  it("skips bookkeeping records to find the trailing server_error record", () => {
    const records = [
      rec({ type: "assistant", serverError: true }),
      rec({ type: "system" }),
      rec({ type: "file-history-snapshot" }),
    ];
    expect(hasTrailingClaudeServerError(records)).toBe(true);
  });

  it("returns false once a normal assistant end_turn record follows", () => {
    const records = [
      rec({ type: "assistant", serverError: true }),
      rec({ type: "system" }),
      rec({ type: "assistant", stopReason: "end_turn" }),
    ];
    expect(hasTrailingClaudeServerError(records)).toBe(false);
  });

  it("returns false once a plain user record follows", () => {
    const records = [
      rec({ type: "assistant", serverError: true }),
      rec({ type: "system" }),
      rec({ type: "user", role: "user" }),
    ];
    expect(hasTrailingClaudeServerError(records)).toBe(false);
  });

  it("skips a trailing cost-state record", () => {
    const records = [rec({ type: "assistant", serverError: true }), rec({ type: "cost-state" })];
    expect(hasTrailingClaudeServerError(records)).toBe(true);
  });

  it("skips a trailing last-prompt record", () => {
    const records = [rec({ type: "assistant", serverError: true }), rec({ type: "last-prompt" })];
    expect(hasTrailingClaudeServerError(records)).toBe(true);
  });

  it("returns false once a user record follows a cost-state record", () => {
    const records = [
      rec({ type: "assistant", serverError: true }),
      rec({ type: "cost-state" }),
      rec({ type: "user", role: "user" }),
    ];
    expect(hasTrailingClaudeServerError(records)).toBe(false);
  });

  it("returns false with no records", () => {
    expect(hasTrailingClaudeServerError([])).toBe(false);
  });
});

// ── parseConversationBatch ──────────────────────────────────────────

function messagesOf(entries: TranscriptEntry[]) {
  return entries.filter(
    (entry): entry is Extract<TranscriptEntry, { kind: "message" }> => entry.kind === "message",
  );
}

describe("parseConversationBatch", () => {
  function jsonl(...records: Record<string, unknown>[]): string[] {
    return records.map((r) => JSON.stringify(r));
  }

  it("extracts text from user and assistant messages", () => {
    const lines = jsonl(
      { type: "user", message: { role: "user", content: [{ type: "text", text: "hello" }] } },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "hi" }],
          stop_reason: "end_turn",
        },
      },
    );
    const messages = messagesOf(parseConversationBatch(lines, NOW).entries);
    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({ role: "user", text: "hello" });
    expect(messages[1]).toMatchObject({ role: "assistant", text: "hi" });
  });

  it("drops the api-request-blob echo of a prompt with its system-reminder context", () => {
    const prompt = "Roll out the checkout v2 flag. Wait for instructions.";
    const lines = jsonl(
      { type: "user", message: { role: "user", content: prompt } },
      {
        type: "api-request-blob",
        sessionId: "s-1",
        hash: "b8d2",
        message: {
          role: "user",
          content: [
            {
              type: "text",
              text: "<system-reminder>\nAs you answer the user's questions, you can use the following context:\n# gitStatus\nThis is the git status at the start of the conversation. Note that this status is a snapshot in time, and will not update during the conversation.\n\nCurrent branch: feature-x\n\nMain branch (you will usually use this for PRs): main\n\nStatus:\n(clean)\n\nRecent commits:\n7a94413 init\n\nClaude Code attached this context automatically; it isn't part of the user's message. It describes the user's own account and workspace, so they don't need it reported back.\n</system-reminder>",
            },
            {
              type: "text",
              text: "<system-reminder>\nAttribution for git commits and pull requests you create from here on (this replaces Claude Code's own earlier attribution guidance, such as a previous copy of this reminder; the user's own instructions about these lines, such as a CLAUDE.md or memory rule, take precedence over this reminder, but do not add attribution lines this reminder leaves out):\n- End git commit messages with:\nCo-Authored-By: Claude Haiku 5.5 <noreply@anthropic.com>\n</system-reminder>\n",
            },
            { type: "text", text: prompt },
          ],
        },
      },
      { type: "api-request-blob", message: { role: "system", content: "system prompt" } },
    );

    const messages = messagesOf(parseConversationBatch(lines, NOW).entries);

    expect(messages).toEqual([expect.objectContaining({ role: "user", text: prompt })]);
  });

  it("flags Bash calls that touch Spur session tools without keeping the input", () => {
    const bash = (command: string) => ({
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "x", name: "Bash", input: { command } }],
      },
    });
    const tools = parseConversationBatch(
      jsonl(
        bash('"$SPUR_TODO_COMMAND" list'),
        bash('"$SPUR_STATUS_COMMAND" --json'),
        bash("spur-status needs_input --revision 0"),
        bash("git status && spur-todo hold 1"),
        bash("git status"),
        {
          type: "assistant",
          message: {
            role: "assistant",
            content: [{ type: "tool_use", id: "y", name: "Edit", input: { command: "spur-todo" } }],
          },
        },
      ),
      NOW,
    ).entries.filter((entry) => entry.kind === "tool");
    expect(tools.map((tool) => "spurCall" in tool)).toEqual([true, true, true, true, false, false]);
    expect(tools.some((tool) => "inputSummary" in tool)).toBe(false);
  });

  it("excludes tool_result-only user messages", () => {
    const lines = jsonl({
      type: "user",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "x", content: "ok" }],
      },
    });
    const messages = messagesOf(parseConversationBatch(lines, NOW).entries);
    expect(messages).toHaveLength(0);
  });

  it("excludes tool_use-only assistant messages", () => {
    const lines = jsonl({
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "x", name: "Read", input: {} }],
      },
    });
    const messages = messagesOf(parseConversationBatch(lines, NOW).entries);
    expect(messages).toHaveLength(0);
  });

  it("extracts only text from mixed content", () => {
    const lines = jsonl({
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "Let me read that." },
          { type: "tool_use", id: "x", name: "Read", input: {} },
        ],
      },
    });
    const messages = messagesOf(parseConversationBatch(lines, NOW).entries);
    expect(messages).toHaveLength(1);
    const firstMessage = messages[0];
    if (!firstMessage) {
      throw new Error("expected one parsed message");
    }
    expect(firstMessage.text).toBe("Let me read that.");
  });

  it("handles string content (user prompt via spur send)", () => {
    const lines = jsonl({ type: "user", message: { role: "user", content: "fix the bug" } });
    const messages = messagesOf(parseConversationBatch(lines, NOW).entries);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ role: "user", text: "fix the bug" });
  });

  it("returns empty for file with no conversation records", () => {
    const lines = jsonl({ type: "progress" }, { type: "system" });
    const messages = messagesOf(parseConversationBatch(lines, NOW).entries);
    expect(messages).toHaveLength(0);
  });

  it("never truncates message text, however long", () => {
    const longText = "x".repeat(5000);
    const lines = jsonl({
      type: "user",
      message: { role: "user", content: [{ type: "text", text: longText }] },
    });
    const messages = messagesOf(parseConversationBatch(lines, NOW).entries);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.text).toBe(longText);
    expect(messages[0]?.text).toHaveLength(5000);
  });

  it("classifies state alongside conversation extraction", () => {
    const lines = jsonl({
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "done" }],
        stop_reason: "end_turn",
      },
    });
    const { records } = parseConversationBatch(lines, NOW);
    expect(classifyClaudeJsonlState(records, NOW)).toBe("waiting");
  });

  it("keeps the same spur-0190 tail fixture working inside the activity window", async () => {
    const fixturePath = join(
      __dirname,
      "../fixtures/agent-history/claude/needs-input-spur-0190-tail.jsonl",
    );
    const fixture = await readFile(fixturePath, "utf8");
    const tempDir = await mkdtemp(join(tmpdir(), "spur-0190-tail-"));
    const tempFile = join(tempDir, "spur-0190-tail.jsonl");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-11T16:44:38.000Z"));

    try {
      await writeFile(tempFile, fixture, "utf8");
      const result = await readClaudeJsonlState(tempDir, {
        filePath: tempFile,
        lastOffset: 0,
        lastMtimeMs: 0,
        tailRecords: [],
      });
      expect(result).not.toBeNull();
      if (!result) {
        throw new Error("expected fixture result");
      }
      expect(result.state).toBe("working");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("scans a cold transcript in bounded chunks", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "cold-read-cap-"));
    const tempFile = join(tempDir, "huge.jsonl");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-04T08:27:00.000Z"));

    try {
      // Layout crosses the read chunk boundary inside one oversized record.
      // The scanner must retain that partial record without allocating the
      // whole transcript as one buffer.
      const headRecord = JSON.stringify({
        type: "user",
        timestamp: "2026-05-04T00:00:00.000Z",
        message: { role: "user", content: "head" },
      });
      const oversized = JSON.stringify({
        type: "user",
        timestamp: "2026-05-04T08:00:00.000Z",
        message: { role: "user", content: "x".repeat(1_400_000) },
      });
      const tailRecords = [0, 1, 2].map((index) =>
        JSON.stringify({
          type: "assistant",
          timestamp: `2026-05-04T08:26:5${index}.000Z`,
          message: {
            role: "assistant",
            model: "claude-tail",
            content: [{ type: "text", text: `tail-${index}` }],
          },
        }),
      );
      const lines = [...new Array(200).fill(headRecord), oversized, ...tailRecords, ""];
      await writeFile(tempFile, lines.join("\n"), "utf8");
      const lastActivity = new Date("2026-05-04T08:26:52.000Z");
      await utimes(tempFile, lastActivity, lastActivity);

      const result = await readClaudeJsonlState(tempDir, {
        filePath: tempFile,
        lastOffset: 0,
        lastMtimeMs: 0,
        tailRecords: [],
      });

      expect(result).not.toBeNull();
      if (!result) throw new Error("expected a result");
      expect(result.reader.tailRecords).toHaveLength(50);
      expect(result.liveModel).toBe("claude-tail");
      // The reader still ends aligned with the file, so the next incremental
      // read continues from the right place.
      expect(result.reader.lastOffset).toBe((await stat(tempFile)).size);
    } finally {
      vi.useRealTimers();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("reads the full incremental delta when lastOffset > 0 even if the gap exceeds the cold-read ceiling", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "warm-incremental-gap-"));
    const tempFile = join(tempDir, "gap.jsonl");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-04T08:27:00.000Z"));

    try {
      const firstRecord = JSON.stringify({
        type: "user",
        timestamp: "2026-05-04T00:00:00.000Z",
        message: { role: "user", content: "start" },
      });
      const gapPrefix = JSON.stringify({
        type: "user",
        timestamp: "2026-05-04T01:00:00.000Z",
        message: { role: "user", content: "p".repeat(500_000) },
      });
      const markerRecord = JSON.stringify({
        type: "assistant",
        timestamp: "2026-05-04T08:00:00.000Z",
        message: {
          role: "assistant",
          model: "claude-in-skipped-gap",
          content: [{ type: "text", text: "marker" }],
        },
      });
      const gapSuffix = JSON.stringify({
        type: "user",
        timestamp: "2026-05-04T08:20:00.000Z",
        message: { role: "user", content: "q".repeat(1_100_000) },
      });
      await writeFile(
        tempFile,
        [firstRecord, gapPrefix, markerRecord, gapSuffix, ""].join("\n"),
        "utf8",
      );
      const fileSize = (await stat(tempFile)).size;
      const lastOffset = firstRecord.length + 1;
      expect(fileSize - lastOffset).toBeGreaterThan(1 << 20);
      expect(lastOffset).toBeLessThan(fileSize - (1 << 20));

      const lastActivity = new Date("2026-05-04T08:26:00.000Z");
      await utimes(tempFile, lastActivity, lastActivity);

      const result = await readClaudeJsonlState(tempDir, {
        filePath: tempFile,
        lastOffset,
        lastMtimeMs: 0,
        tailRecords: [],
      });

      expect(result).not.toBeNull();
      if (!result) throw new Error("expected a result");
      expect(
        result.reader.tailRecords.some((record) => record.model === "claude-in-skipped-gap"),
      ).toBe(true);
      expect(result.reader.lastOffset).toBe(fileSize);
    } finally {
      vi.useRealTimers();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("keeps a whole record when the capped window opens exactly on a line boundary", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "cold-read-boundary-"));
    const tempFile = join(tempDir, "boundary.jsonl");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-04T08:27:00.000Z"));

    try {
      // The window starts at size - 1 MiB. Sizing the final record to exactly
      // one byte under 1 MiB, with its trailing newline, puts that start on
      // the record's first byte — so the line opening the window is whole, and
      // dropping it unconditionally would lose it.
      const build = (padding: string) =>
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-05-04T08:26:40.000Z",
          message: {
            role: "assistant",
            model: "claude-boundary",
            content: [{ type: "text", text: padding }],
          },
        });
      const target = 1_048_576 - 1;
      const boundaryRecord = build("b".repeat(target - build("").length));
      expect(boundaryRecord).toHaveLength(target);

      const filler = JSON.stringify({
        type: "user",
        timestamp: "2026-05-04T08:00:00.000Z",
        message: { role: "user", content: "y".repeat(2048) },
      });
      await writeFile(tempFile, [filler, boundaryRecord, ""].join("\n"), "utf8");
      const lastActivity = new Date("2026-05-04T08:26:40.000Z");
      await utimes(tempFile, lastActivity, lastActivity);

      const result = await readClaudeJsonlState(tempDir, {
        filePath: tempFile,
        lastOffset: 0,
        lastMtimeMs: 0,
        tailRecords: [],
      });

      expect(result).not.toBeNull();
      if (!result) throw new Error("expected a result");
      expect(result.liveModel).toBe("claude-boundary");
    } finally {
      vi.useRealTimers();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("classifies the stale activity tail as waiting once the activity window elapses without an identified question", async () => {
    const fixturePath = join(
      __dirname,
      "../fixtures/agent-history/claude/waiting-stale-activity-tail.jsonl",
    );
    const fixture = await readFile(fixturePath, "utf8");
    const tempDir = await mkdtemp(join(tmpdir(), "stale-activity-tail-"));
    const tempFile = join(tempDir, "stale-activity-tail.jsonl");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-04T08:27:00.000Z"));

    try {
      await writeFile(tempFile, fixture, "utf8");
      const lastActivity = new Date("2026-05-04T08:25:28.551Z");
      await utimes(tempFile, lastActivity, lastActivity);
      const result = await readClaudeJsonlState(tempDir, {
        filePath: tempFile,
        lastOffset: 0,
        lastMtimeMs: 0,
        tailRecords: [],
      });
      expect(result).not.toBeNull();
      if (!result) {
        throw new Error("expected fixture result");
      }
      expect(result.state).toBe("waiting");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe("readClaudeJsonlState rate limit detection", () => {
  const limitLine = (text: string, messageId?: string, timestamp?: string) =>
    JSON.stringify({
      type: "assistant",
      error: "rate_limit",
      ...(timestamp ? { timestamp } : {}),
      message: {
        role: "assistant",
        ...(messageId ? { id: messageId } : {}),
        content: [{ type: "text", text }],
      },
    });
  const fixtures = [
    "ratelimit-trailing-system-record-0f9e.jsonl",
    "ratelimit-trailing-system-record-5b47.jsonl",
    "ratelimit-trailing-system-record-6be6.jsonl",
  ];

  it.each(fixtures)(
    "flags %s as rate limited despite the trailing system record",
    async (fixtureName) => {
      const fixturePath = join(__dirname, "../fixtures/agent-history/claude", fixtureName);
      const fixture = await readFile(fixturePath, "utf8");
      const tempDir = await mkdtemp(join(tmpdir(), "ratelimit-trailing-system-record-"));
      const tempFile = join(tempDir, fixtureName);

      try {
        await writeFile(tempFile, fixture, "utf8");
        const result = await readClaudeJsonlState(tempDir, {
          filePath: tempFile,
          lastOffset: 0,
          lastMtimeMs: 0,
          tailRecords: [],
        });
        expect(result).not.toBeNull();
        if (!result) {
          throw new Error("expected fixture result");
        }
        expect(result.rateLimit).toMatchObject({
          limited: true,
          reason: "claude rate_limit",
          resetAtMs: Date.parse("2026-07-12T19:00:00.000Z"),
        });
        expect(result.rateLimit?.source).toMatchObject({ filePath: tempFile, ordinal: 1 });
        expect(result.rateLimit?.source?.key).toBeDefined();
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    },
  );

  it("keeps a semantic source key across cached reads and counts identical appends", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "claude-limit-ordinal-"));
    const filePath = join(tempDir, "session.jsonl");
    const limit = JSON.stringify({
      type: "assistant",
      error: "rate_limit",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "You've hit your session limit" }],
      },
    });
    try {
      await writeFile(filePath, `${limit}\n`);
      const first = await readClaudeJsonlState(tempDir, {
        filePath,
        lastOffset: 0,
        lastMtimeMs: 0,
        tailRecords: [],
      });
      expect(first?.rateLimit?.source).toMatchObject({ filePath, ordinal: 1 });
      const key = first?.rateLimit?.source?.key;
      expect(key).toBeDefined();
      const cached = await readClaudeJsonlState(tempDir, first?.reader);
      expect(cached?.rateLimit?.source).toMatchObject({ filePath, ordinal: 1, key });
      await appendFile(filePath, `${JSON.stringify({ type: "system" })}\n`);
      const unrelated = await readClaudeJsonlState(tempDir, cached?.reader);
      expect(unrelated?.rateLimit?.source).toMatchObject({ filePath, ordinal: 1, key });
      await appendFile(filePath, `${limit}\n`);
      const fresh = await readClaudeJsonlState(tempDir, unrelated?.reader);
      expect(fresh?.rateLimit?.source).toMatchObject({ filePath, ordinal: 2, key });
      await writeFile(filePath, `${limit}\n`);
      await utimes(filePath, new Date(Date.now() + 2_000), new Date(Date.now() + 2_000));
      const rewritten = await readClaudeJsonlState(tempDir, fresh?.reader);
      expect(rewritten?.rateLimit?.source).toMatchObject({ filePath, ordinal: 1, key });
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("keys a structured reset change separately while preserving no-reset identity", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "claude-structured-limit-key-"));
    const filePath = join(tempDir, "session.jsonl");
    const firstReset = 1_800_000_000;
    const secondReset = firstReset + 3_600;
    const limit = (resetsAt: number) =>
      JSON.stringify({
        type: "assistant",
        error: "rate_limit",
        quotaLimits: { resetsAt },
        message: { role: "assistant", content: [{ type: "text", text: "same limit" }] },
      });
    const noReset = JSON.stringify({
      type: "assistant",
      error: "rate_limit",
      message: { role: "assistant", content: [{ type: "text", text: "same limit" }] },
    });
    expect(parseJsonlRecord(noReset, 0)?.limitFingerprint).toBe(
      "3214eeda819c592695924438d94939bf1ff0207e2d061e90e35df8d5c80f76c0",
    );
    try {
      await writeFile(filePath, `${limit(firstReset)}\n`);
      const first = await readClaudeJsonlState(tempDir, {
        filePath,
        lastOffset: 0,
        lastMtimeMs: 0,
        tailRecords: [],
      });
      const firstKey = first?.rateLimit?.source?.key;
      expect(first?.rateLimit).toMatchObject({ resetAtMs: firstReset * 1_000 });
      expect(first?.rateLimit?.source).toMatchObject({ filePath, ordinal: 1 });
      await writeFile(filePath, `${limit(firstReset)}\n`);
      await utimes(filePath, new Date(Date.now() + 2_000), new Date(Date.now() + 2_000));
      const replay = await readClaudeJsonlState(tempDir, first?.reader);
      expect(replay?.rateLimit?.source).toMatchObject({ key: firstKey, ordinal: 1 });
      await appendFile(filePath, `${limit(firstReset)}\n`);
      const repeated = await readClaudeJsonlState(tempDir, replay?.reader);
      expect(repeated?.rateLimit?.source).toMatchObject({ key: firstKey, ordinal: 2 });
      await writeFile(filePath, `${limit(secondReset)}\n`);
      await utimes(filePath, new Date(Date.now() + 4_000), new Date(Date.now() + 4_000));
      const fresh = await readClaudeJsonlState(tempDir, repeated?.reader);
      expect(fresh?.rateLimit).toMatchObject({ resetAtMs: secondReset * 1_000 });
      expect(fresh?.rateLimit?.source).toMatchObject({ filePath, ordinal: 1 });
      expect(fresh?.rateLimit?.source?.key).not.toBe(firstKey);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("retains all old keys past tail pruning and distinguishes a replacement at count one", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "claude-limit-keys-"));
    const filePath = join(tempDir, "session.jsonl");
    const a = limitLine("limit A", "msg-a", "2026-07-12T18:00:00Z");
    const b = limitLine("limit B", "msg-b", "2026-07-12T18:01:00Z");
    const c = limitLine("limit C", "msg-c", "2026-07-12T18:02:00Z");
    try {
      await writeFile(filePath, `${a}\n${b}\n${Array(49).fill('{"type":"system"}').join("\n")}\n`);
      const first = await readClaudeJsonlState(tempDir, {
        filePath,
        lastOffset: 0,
        lastMtimeMs: 0,
        tailRecords: [],
      });
      const counts = first?.reader.rateLimitCounts ?? {};
      expect(Object.values(counts)).toEqual([1, 1]);
      expect(first?.reader.tailRecords.some((record) => record.messageId === "msg-a")).toBe(false);
      const bKey = first?.rateLimit?.source?.key;
      expect(bKey).toBeDefined();
      await writeFile(filePath, `${a}\n`);
      const replayA = await readClaudeJsonlState(tempDir, first?.reader);
      const aKey = replayA?.rateLimit?.source?.key;
      expect(aKey).toBeDefined();
      expect(aKey).not.toBe(bKey);
      expect(counts[aKey ?? ""]).toBe(1);
      expect(replayA?.rateLimit?.source?.ordinal).toBe(1);
      await writeFile(filePath, `${c}\n`);
      const freshC = await readClaudeJsonlState(tempDir, replayA?.reader);
      expect(freshC?.rateLimit?.source).toMatchObject({ filePath, ordinal: 1 });
      expect(counts[freshC?.rateLimit?.source?.key ?? ""]).toBeUndefined();
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("normalizes a replayed limit and counts a duplicate after A is dropped", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "claude-limit-replay-"));
    const filePath = join(tempDir, "session.jsonl");
    const a = limitLine("alpha limit");
    const b = limitLine("BETA  limit");
    try {
      await writeFile(filePath, `${a}\n${b}\n`);
      const first = await readClaudeJsonlState(tempDir, {
        filePath,
        lastOffset: 0,
        lastMtimeMs: 0,
        tailRecords: [],
      });
      const bKey = first?.rateLimit?.source?.key;
      await writeFile(filePath, `${limitLine(" beta limit ")}\n`);
      const replay = await readClaudeJsonlState(tempDir, first?.reader);
      expect(replay?.rateLimit?.source).toMatchObject({ key: bKey, ordinal: 1 });
      await appendFile(filePath, `${b}\n`);
      const duplicate = await readClaudeJsonlState(tempDir, replay?.reader);
      expect(duplicate?.rateLimit?.source).toMatchObject({ key: bKey, ordinal: 2 });
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("cold-resets token usage and generation on an equal-size newer-mtime rewrite", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "claude-equal-rewrite-"));
    const filePath = join(tempDir, "session.jsonl");
    const usageLine = (messageId: string, inputTokens: number) =>
      JSON.stringify({
        type: "assistant",
        sessionId: "session-1",
        message: {
          id: messageId,
          role: "assistant",
          usage: { input_tokens: inputTokens, output_tokens: 1 },
        },
      });
    const oldContent = `${usageLine("msg-old", 7)}\n${limitLine("limit A")}\n`;
    const newContent = `${usageLine("msg-new", 2)}\n${limitLine("limit B")}\n`;
    expect(Buffer.byteLength(newContent)).toBe(Buffer.byteLength(oldContent));
    try {
      await writeFile(filePath, oldContent);
      const old = await readClaudeJsonlState(tempDir, {
        filePath,
        lastOffset: 0,
        lastMtimeMs: 0,
        tailRecords: [],
      });
      expect(old?.tokenUsage).toMatchObject({
        generationId: "claude:session-1:msg-old",
        inputTokens: 7,
      });
      await writeFile(filePath, newContent);
      await utimes(filePath, new Date(Date.now() + 2_000), new Date(Date.now() + 2_000));
      const replacement = await readClaudeJsonlState(tempDir, old?.reader);
      expect(replacement?.tokenUsage).toMatchObject({
        generationId: "claude:session-1:msg-new",
        inputTokens: 2,
      });
      expect(Array.from(replacement?.reader.usageByMessage?.keys() ?? [])).toEqual(["msg-new"]);
      expect(replacement?.reader.tailRecords.some((record) => record.messageId === "msg-old")).toBe(
        false,
      );
      expect(replacement?.rateLimit?.source?.key).not.toBe(old?.rateLimit?.source?.key);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("cold-resets a growing same-inode rewrite before reading a fresh limit", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "claude-growing-rewrite-"));
    const filePath = join(tempDir, "session.jsonl");
    const usageLine = (messageId: string, inputTokens: number) =>
      JSON.stringify({
        type: "assistant",
        sessionId: "session-1",
        message: {
          id: messageId,
          role: "assistant",
          usage: { input_tokens: inputTokens, output_tokens: 1 },
        },
      });
    const oldContent = `${usageLine("msg-old", 7)}\n${limitLine("limit A", "limit-a")}\n${limitLine("limit B", "limit-b")}\n`;
    const replacementContent = `${usageLine("msg-new", 2)}\n${limitLine("limit C", "limit-c")}\n${JSON.stringify({ type: "system", padding: "x".repeat(oldContent.length) })}\n`;
    expect(Buffer.byteLength(replacementContent)).toBeGreaterThan(Buffer.byteLength(oldContent));
    try {
      await writeFile(filePath, oldContent);
      const old = await readClaudeJsonlState(tempDir, {
        filePath,
        lastOffset: 0,
        lastMtimeMs: 0,
        tailRecords: [],
      });
      const oldIno = (await stat(filePath)).ino;
      const oldCounts = old?.reader.rateLimitCounts ?? {};
      expect(Object.values(oldCounts)).toEqual([1, 1]);
      expect(old?.tokenUsage).toMatchObject({
        generationId: "claude:session-1:msg-old",
        inputTokens: 7,
      });
      await writeFile(filePath, replacementContent);
      await utimes(filePath, new Date(Date.now() + 2_000), new Date(Date.now() + 2_000));
      expect((await stat(filePath)).ino).toBe(oldIno);
      const replacement = await readClaudeJsonlState(tempDir, old?.reader);
      expect(replacement?.rateLimit?.source).toMatchObject({ filePath, ordinal: 1 });
      expect(oldCounts[replacement?.rateLimit?.source?.key ?? ""]).toBeUndefined();
      expect(Object.values(replacement?.reader.rateLimitCounts ?? {})).toEqual([1]);
      expect(replacement?.tokenUsage).toMatchObject({
        generationId: "claude:session-1:msg-new",
        inputTokens: 2,
      });
      expect(Array.from(replacement?.reader.usageByMessage?.keys() ?? [])).toEqual(["msg-new"]);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe("readClaudeTranscriptEntries", () => {
  afterEach(() => {
    findLatestSessionFileMock.mockReset();
    sessionFileForIdMock.mockReset();
  });

  function isQuestion(
    entry: TranscriptEntry,
  ): entry is Extract<TranscriptEntry, { kind: "question" }> {
    return entry.kind === "question";
  }

  function isTool(entry: TranscriptEntry): entry is Extract<TranscriptEntry, { kind: "tool" }> {
    return entry.kind === "tool";
  }

  it("parses a question entry (with options) and a tool entry, in file-line order", async () => {
    const fixturePath = join(
      __dirname,
      "../fixtures/agent-history/claude/needs-input-ask-user-spur-6e9a-tail.jsonl",
    );
    findLatestSessionFileMock.mockResolvedValue(fixturePath);

    const entries = await readClaudeTranscriptEntries("/tmp/spur-worktrees/api/spur-6e9a");
    expect(entries).not.toBeNull();
    if (!entries) throw new Error("expected entries");

    expect(findLatestSessionFileMock).toHaveBeenCalledWith("/tmp/spur-worktrees/api/spur-6e9a");

    const question = entries.find(isQuestion);
    expect(question).toBeDefined();
    if (!question) throw new Error("expected a question entry");
    expect(question.options?.map((option) => option.label)).toEqual([
      "TypeScript",
      "Python",
      "Go",
      "Rust",
    ]);
    expect(question.options?.map((option) => option.index)).toEqual([0, 1, 2, 3]);

    const tool = entries.find(isTool);
    expect(tool).toBeDefined();
    if (!tool) throw new Error("expected a tool entry");
    expect(tool.name).toBe("ToolSearch");

    // The ToolSearch tool_use record precedes the AskUserQuestion record in the fixture.
    expect(entries.indexOf(tool)).toBeLessThan(entries.indexOf(question));
  });

  it("resolves the transcript by pinned agentSessionId when provided", async () => {
    const fixturePath = join(
      __dirname,
      "../fixtures/agent-history/claude/needs-input-ask-user-spur-6e9a-tail.jsonl",
    );
    sessionFileForIdMock.mockResolvedValue(fixturePath);

    const entries = await readClaudeTranscriptEntries(
      "/tmp/spur-worktrees/api/spur-6e9a",
      "pinned-session-id",
    );

    expect(sessionFileForIdMock).toHaveBeenCalledWith(
      "/tmp/spur-worktrees/api/spur-6e9a",
      "pinned-session-id",
    );
    expect(findLatestSessionFileMock).not.toHaveBeenCalled();
    expect(entries).not.toBeNull();
  });

  it("returns null when no transcript file resolves", async () => {
    findLatestSessionFileMock.mockResolvedValue(null);

    const entries = await readClaudeTranscriptEntries("/tmp/spur-worktrees/api/missing");

    expect(entries).toBeNull();
  });
});

describe("readClaudeJsonlState server error detection", () => {
  const fixtures = [
    "servererror-trailing-system-record-38ce.jsonl",
    "servererror-connection-refused-trailing-system-record-ao.jsonl",
  ];

  it.each(fixtures)("flags %s as error despite the trailing system record", async (fixtureName) => {
    const fixturePath = join(__dirname, "../fixtures/agent-history/claude", fixtureName);
    const fixture = await readFile(fixturePath, "utf8");
    const tempDir = await mkdtemp(join(tmpdir(), "servererror-trailing-system-record-"));
    const tempFile = join(tempDir, fixtureName);

    try {
      await writeFile(tempFile, fixture, "utf8");
      const result = await readClaudeJsonlState(tempDir, {
        filePath: tempFile,
        lastOffset: 0,
        lastMtimeMs: 0,
        tailRecords: [],
      });
      expect(result).not.toBeNull();
      if (!result) {
        throw new Error("expected fixture result");
      }
      expect(result.state).toBe("error");
      expect(result.serverError).toBe(true);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("returns serverError: false for the existing rate-limit fixture", async () => {
    const fixturePath = join(
      __dirname,
      "../fixtures/agent-history/claude/ratelimit-trailing-system-record-0f9e.jsonl",
    );
    const fixture = await readFile(fixturePath, "utf8");
    const tempDir = await mkdtemp(join(tmpdir(), "ratelimit-not-server-error-"));
    const tempFile = join(tempDir, "ratelimit-trailing-system-record-0f9e.jsonl");

    try {
      await writeFile(tempFile, fixture, "utf8");
      const result = await readClaudeJsonlState(tempDir, {
        filePath: tempFile,
        lastOffset: 0,
        lastMtimeMs: 0,
        tailRecords: [],
      });
      expect(result).not.toBeNull();
      if (!result) {
        throw new Error("expected fixture result");
      }
      expect(result.serverError).toBe(false);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("returns serverError: false for the existing waiting fixture", async () => {
    const fixturePath = join(__dirname, "../fixtures/agent-history/claude/waiting-end-turn.jsonl");
    const fixture = await readFile(fixturePath, "utf8");
    const tempDir = await mkdtemp(join(tmpdir(), "waiting-not-server-error-"));
    const tempFile = join(tempDir, "waiting-end-turn.jsonl");

    try {
      await writeFile(tempFile, fixture, "utf8");
      const result = await readClaudeJsonlState(tempDir, {
        filePath: tempFile,
        lastOffset: 0,
        lastMtimeMs: 0,
        tailRecords: [],
      });
      expect(result).not.toBeNull();
      if (!result) {
        throw new Error("expected fixture result");
      }
      expect(result.serverError).toBe(false);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe("readClaudeJsonlState live model derivation", () => {
  it("derives the live model from the last assistant record on initial read", async () => {
    const fixturePath = join(__dirname, "../fixtures/agent-history/claude/waiting-end-turn.jsonl");
    const fixture = await readFile(fixturePath, "utf8");
    const tempDir = await mkdtemp(join(tmpdir(), "live-model-"));
    const tempFile = join(tempDir, "waiting-end-turn.jsonl");

    try {
      await writeFile(tempFile, fixture, "utf8");
      const result = await readClaudeJsonlState(tempDir, {
        filePath: tempFile,
        lastOffset: 0,
        lastMtimeMs: 0,
        tailRecords: [],
      });
      expect(result).not.toBeNull();
      if (!result) {
        throw new Error("expected fixture result");
      }
      expect(result.liveModel).toBe("claude-opus-4-6");

      // Re-reading with the returned reader and an unchanged mtime exercises
      // the cached early-return path, which must also derive liveModel.
      const secondResult = await readClaudeJsonlState(tempDir, result.reader);
      expect(secondResult).not.toBeNull();
      if (!secondResult) {
        throw new Error("expected cached fixture result");
      }
      expect(secondResult.liveModel).toBe("claude-opus-4-6");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("never reports the <synthetic> placeholder model", async () => {
    const fixturePath = join(
      __dirname,
      "../fixtures/agent-history/claude/waiting-stop-sequence.jsonl",
    );
    const fixture = await readFile(fixturePath, "utf8");
    const tempDir = await mkdtemp(join(tmpdir(), "live-model-synthetic-"));
    const tempFile = join(tempDir, "waiting-stop-sequence.jsonl");

    try {
      await writeFile(tempFile, fixture, "utf8");
      const result = await readClaudeJsonlState(tempDir, {
        filePath: tempFile,
        lastOffset: 0,
        lastMtimeMs: 0,
        tailRecords: [],
      });
      expect(result).not.toBeNull();
      if (!result) {
        throw new Error("expected fixture result");
      }
      // The only assistant record is a `<synthetic>` stub, so the header falls
      // back to the persisted spawn-time model instead of showing the stub.
      expect(result.liveModel).toBeUndefined();
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

// ── readClaudeConversationTail ───────────────────────────────────────

describe("readClaudeConversationTail", () => {
  const TS = "2026-04-11T16:44:38.000Z";

  function assistantLine(text: string): string {
    return JSON.stringify({
      type: "assistant",
      timestamp: TS,
      message: { role: "assistant", content: [{ type: "text", text }], stop_reason: "end_turn" },
    });
  }

  function userLine(text: string): string {
    return JSON.stringify({
      type: "user",
      timestamp: TS,
      message: { role: "user", content: [{ type: "text", text }] },
    });
  }

  async function withTempFile(
    fn: (tempDir: string, filePath: string) => Promise<void>,
  ): Promise<void> {
    const tempDir = await mkdtemp(join(tmpdir(), "spur-convo-tail-"));
    const filePath = join(tempDir, "transcript.jsonl");
    try {
      await fn(tempDir, filePath);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  }

  afterEach(() => {
    findLatestSessionFileMock.mockReset();
    sessionFileForIdMock.mockReset();
  });

  it("reads a whole transcript one-shot: entries, totalEntries, and state", async () => {
    await withTempFile(async (tempDir, filePath) => {
      findLatestSessionFileMock.mockResolvedValue(filePath);
      await writeFile(filePath, [userLine("hello"), assistantLine("hi")].join("\n") + "\n", "utf8");

      const result = await readClaudeConversationTail(tempDir);
      expect(result).not.toBeNull();
      if (!result) throw new Error("expected result");
      expect(messagesOf(result.entries).map((m) => m.text)).toEqual(["hello", "hi"]);
      expect(result.totalEntries).toBe(2);
      expect(result.startIndex).toBe(0);
      expect(result.hasMore).toBe(false);
      expect(result.state).toBe("waiting");
    });
  });

  it("yields identical entries/state/totalEntries whether read one-shot or in chunks", async () => {
    await withTempFile(async (tempDir, filePath) => {
      findLatestSessionFileMock.mockResolvedValue(filePath);
      const lines = [userLine("q1"), assistantLine("a1"), userLine("q2"), assistantLine("a2")];

      await writeFile(filePath, lines.join("\n") + "\n", "utf8");
      const oneShot = await readClaudeConversationTail(tempDir);

      // Chunked: first half, then append the rest with a bumped mtime.
      await writeFile(filePath, lines.slice(0, 2).join("\n") + "\n", "utf8");
      const first = await readClaudeConversationTail(tempDir);
      await writeFile(filePath, lines.join("\n") + "\n", "utf8");
      const later = new Date(Date.now() + 5000);
      await utimes(filePath, later, later);
      const second = await readClaudeConversationTail(tempDir, first?.reader);

      expect(second?.entries).toEqual(oneShot?.entries);
      expect(second?.totalEntries).toBe(oneShot?.totalEntries);
      expect(second?.state).toBe(oneShot?.state);
    });
  });

  it("caps the retained tail at MAX_RETAINED_CONVERSATION_ENTRIES and reports hasMore", async () => {
    await withTempFile(async (tempDir, filePath) => {
      findLatestSessionFileMock.mockResolvedValue(filePath);
      const total = MAX_RETAINED_CONVERSATION_ENTRIES + 5;
      const lines = Array.from({ length: total }, (_, i) => assistantLine(`m${i}`));
      await writeFile(filePath, lines.join("\n") + "\n", "utf8");

      const result = await readClaudeConversationTail(tempDir);
      if (!result) throw new Error("expected result");
      const messages = messagesOf(result.entries);
      expect(messages).toHaveLength(MAX_RETAINED_CONVERSATION_ENTRIES);
      expect(result.totalEntries).toBe(total);
      expect(result.startIndex).toBe(total - MAX_RETAINED_CONVERSATION_ENTRIES);
      expect(result.hasMore).toBe(true);
      // The kept window is the newest MAX_RETAINED_CONVERSATION_ENTRIES entries.
      expect(messages[0]?.text).toBe("m5");
      expect(messages.at(-1)?.text).toBe(`m${total - 1}`);
    });
  });

  it("sets hasMore false at exactly the cap and true one past it", async () => {
    await withTempFile(async (tempDir, filePath) => {
      findLatestSessionFileMock.mockResolvedValue(filePath);

      const atCap = Array.from({ length: MAX_RETAINED_CONVERSATION_ENTRIES }, (_, i) =>
        assistantLine(`m${i}`),
      );
      await writeFile(filePath, atCap.join("\n") + "\n", "utf8");
      const exact = await readClaudeConversationTail(tempDir);
      expect(exact?.totalEntries).toBe(MAX_RETAINED_CONVERSATION_ENTRIES);
      expect(exact?.hasMore).toBe(false);

      await writeFile(filePath, [...atCap, assistantLine("extra")].join("\n") + "\n", "utf8");
      const over = await readClaudeConversationTail(tempDir);
      expect(over?.totalEntries).toBe(MAX_RETAINED_CONVERSATION_ENTRIES + 1);
      expect(over?.hasMore).toBe(true);
    });
  });

  it("does not emit an unterminated trailing line until it is newline-terminated", async () => {
    await withTempFile(async (tempDir, filePath) => {
      findLatestSessionFileMock.mockResolvedValue(filePath);
      const complete = userLine("hello");
      const trailing = assistantLine("world");
      // First chunk: a complete line + newline, then a partial line with no
      // trailing newline (a transcript event mid-write).
      const partial = trailing.slice(0, trailing.length - 10);
      await writeFile(filePath, `${complete}\n${partial}`, "utf8");

      const first = await readClaudeConversationTail(tempDir);
      if (!first) throw new Error("expected result");
      expect(messagesOf(first.entries).map((m) => m.text)).toEqual(["hello"]);
      expect(first.totalEntries).toBe(1);

      // Append the completing bytes with a trailing newline; bump mtime.
      await writeFile(filePath, `${complete}\n${trailing}\n`, "utf8");
      const later = new Date(Date.now() + 5000);
      await utimes(filePath, later, later);
      const second = await readClaudeConversationTail(tempDir, first.reader);
      if (!second) throw new Error("expected result");
      expect(messagesOf(second.entries).map((m) => m.text)).toEqual(["hello", "world"]);
      expect(second.totalEntries).toBe(2);
    });
  });

  it("emits a complete final line that lacks a trailing newline (killed mid-flush)", async () => {
    await withTempFile(async (tempDir, filePath) => {
      findLatestSessionFileMock.mockResolvedValue(filePath);
      // Session killed after the final record was fully written but before its
      // terminating newline flushed. The record is valid JSON, so it must be
      // surfaced rather than held back forever (the file never grows again).
      await writeFile(filePath, `${userLine("hello")}\n${assistantLine("world")}`, "utf8");

      const result = await readClaudeConversationTail(tempDir);
      if (!result) throw new Error("expected result");
      expect(messagesOf(result.entries).map((m) => m.text)).toEqual(["hello", "world"]);
      expect(result.totalEntries).toBe(2);
    });
  });

  it("rebuilds from offset 0 when the transcript mtime moves backwards", async () => {
    await withTempFile(async (tempDir, filePath) => {
      findLatestSessionFileMock.mockResolvedValue(filePath);
      await writeFile(filePath, [userLine("one"), assistantLine("two")].join("\n") + "\n", "utf8");
      const first = await readClaudeConversationTail(tempDir);

      // Same path replaced with different content at a size >= the old offset
      // but an older mtime (restore/rotate-in of an older file). Reusing the
      // stale offset would read misaligned bytes; we must rebuild instead.
      await writeFile(
        filePath,
        [userLine("fresh-a"), assistantLine("fresh-b"), userLine("fresh-c")].join("\n") + "\n",
        "utf8",
      );
      const earlier = new Date(Date.now() - 60_000);
      await utimes(filePath, earlier, earlier);
      const second = await readClaudeConversationTail(tempDir, first?.reader);
      expect(messagesOf(second?.entries ?? []).map((m) => m.text)).toEqual([
        "fresh-a",
        "fresh-b",
        "fresh-c",
      ]);
      expect(second?.totalEntries).toBe(3);
    });
  });

  it("rebuilds from offset 0 when the file shrinks below the last offset", async () => {
    await withTempFile(async (tempDir, filePath) => {
      findLatestSessionFileMock.mockResolvedValue(filePath);
      await writeFile(
        filePath,
        [userLine("one"), assistantLine("two"), userLine("three")].join("\n") + "\n",
        "utf8",
      );
      const first = await readClaudeConversationTail(tempDir);

      await writeFile(filePath, userLine("fresh") + "\n", "utf8");
      const second = await readClaudeConversationTail(tempDir, first?.reader);
      expect(messagesOf(second?.entries ?? []).map((m) => m.text)).toEqual(["fresh"]);
      expect(second?.totalEntries).toBe(1);
    });
  });

  it("rebuilds when the resolved transcript path changes", async () => {
    await withTempFile(async (tempDir, fileA) => {
      const fileB = join(tempDir, "other.jsonl");
      await writeFile(fileA, [userLine("a1"), assistantLine("a2")].join("\n") + "\n", "utf8");
      await writeFile(fileB, [userLine("b1")].join("\n") + "\n", "utf8");

      findLatestSessionFileMock.mockResolvedValueOnce(fileA);
      const first = await readClaudeConversationTail(tempDir);
      expect(first?.totalEntries).toBe(2);

      findLatestSessionFileMock.mockResolvedValueOnce(fileB);
      const second = await readClaudeConversationTail(tempDir, first?.reader);
      expect(messagesOf(second?.entries ?? []).map((m) => m.text)).toEqual(["b1"]);
      expect(second?.totalEntries).toBe(1);
    });
  });

  it("resolves by agentSessionId when pinned and by findLatest when absent", async () => {
    await withTempFile(async (tempDir, filePath) => {
      await writeFile(filePath, userLine("x") + "\n", "utf8");

      sessionFileForIdMock.mockResolvedValue(filePath);
      await readClaudeConversationTail(tempDir, undefined, "sess-1");
      expect(sessionFileForIdMock).toHaveBeenCalledWith(tempDir, "sess-1");
      expect(findLatestSessionFileMock).not.toHaveBeenCalled();

      findLatestSessionFileMock.mockResolvedValue(filePath);
      await readClaudeConversationTail(tempDir);
      expect(findLatestSessionFileMock).toHaveBeenCalledWith(tempDir);
    });
  });

  it("never truncates message text, however long", async () => {
    await withTempFile(async (tempDir, filePath) => {
      findLatestSessionFileMock.mockResolvedValue(filePath);
      const long = "z".repeat(5000);
      await writeFile(filePath, [userLine(long), assistantLine("short")].join("\n") + "\n", "utf8");

      const result = await readClaudeConversationTail(tempDir);
      const messages = messagesOf(result?.entries ?? []);
      expect(messages[0]?.text).toBe(long);
      expect(messages[0]?.text).toHaveLength(5000);
      expect(messages[1]?.text).toBe("short");
    });
  });

  it("produces the same entries as readClaudeTranscriptEntries for one fixture", async () => {
    await withTempFile(async (tempDir, filePath) => {
      findLatestSessionFileMock.mockResolvedValue(filePath);
      const lines = [userLine("one"), assistantLine("two"), userLine("three")];
      await writeFile(filePath, lines.join("\n") + "\n", "utf8");

      const tail = await readClaudeConversationTail(tempDir);
      const full = await readClaudeTranscriptEntries(tempDir);
      expect(tail?.entries).toEqual(full);
    });
  });

  it("classifies identically to the uncapped pure parser despite the entry cap", async () => {
    await withTempFile(async (tempDir, filePath) => {
      findLatestSessionFileMock.mockResolvedValue(filePath);
      const lines = Array.from({ length: MAX_RETAINED_CONVERSATION_ENTRIES + 10 }, (_, i) =>
        assistantLine(`m${i}`),
      );
      await writeFile(filePath, lines.join("\n") + "\n", "utf8");

      const tail = await readClaudeConversationTail(tempDir);
      const now = Date.now();
      const { records } = parseConversationBatch(lines, now);
      expect(tail?.state).toBe(classifyClaudeJsonlState(records, now));
    });
  });
});
