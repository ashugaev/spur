import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { findLatestSessionFileMock, sessionFileForIdMock, sessionFilePathForIdMock } = vi.hoisted(
  () => ({
    findLatestSessionFileMock:
      vi.fn<(worktreePath: string, configDir?: string) => Promise<string | null>>(),
    sessionFileForIdMock:
      vi.fn<(worktreePath: string, id: string, configDir?: string) => Promise<string | null>>(),
    sessionFilePathForIdMock:
      vi.fn<(worktreePath: string, id: string, configDir?: string) => string>(),
  }),
);

vi.mock("../../src/agents/claude.js", () => ({
  findLatestSessionFile: findLatestSessionFileMock,
  sessionFileForId: sessionFileForIdMock,
  sessionFilePathForId: sessionFilePathForIdMock,
}));

import {
  captureClaudeSubmitBaseline,
  scanClaudeJsonlForMessage as scanClaudeJsonlForResult,
} from "../../src/agents/claude-submit-ack.js";

const scanClaudeJsonlForMessage = async (
  ...args: Parameters<typeof scanClaudeJsonlForResult>
): Promise<boolean> => (await scanClaudeJsonlForResult(...args)).found;

const tempDirs: string[] = [];

beforeEach(() => {
  findLatestSessionFileMock.mockReset();
  sessionFileForIdMock.mockReset().mockResolvedValue(null);
  sessionFilePathForIdMock
    .mockReset()
    .mockImplementation((worktreePath, id) => join(worktreePath, `${id}.jsonl`));
});

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

async function makeJsonl(filename: string, lines: Array<Record<string, unknown>>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "claude-submit-ack-"));
  tempDirs.push(root);
  const filePath = join(root, filename);
  const body = lines.map((line) => JSON.stringify(line)).join("\n") + "\n";
  await writeFile(filePath, body, { encoding: "utf8", flag: "w" });
  return filePath;
}

async function appendJsonl(filePath: string, lines: Array<Record<string, unknown>>): Promise<void> {
  const body = lines.map((line) => JSON.stringify(line)).join("\n") + "\n";
  await writeFile(filePath, body, { encoding: "utf8", flag: "a" });
}

describe("captureClaudeSubmitBaseline", () => {
  it("returns null when no JSONL file exists", async () => {
    findLatestSessionFileMock.mockResolvedValue(null);
    const result = await captureClaudeSubmitBaseline("/tmp/whatever");
    expect(result).toBeNull();
  });

  it("returns the file path and current size when a JSONL exists", async () => {
    const filePath = await makeJsonl("a.jsonl", [
      { type: "user", message: { role: "user", content: "hi" } },
    ]);
    findLatestSessionFileMock.mockResolvedValue(filePath);
    const result = await captureClaudeSubmitBaseline("/tmp/worktree");
    expect(result?.file).toBe(filePath);
    expect(result?.size).toBeGreaterThan(0);
  });

  it("returns null when stat fails (file missing)", async () => {
    findLatestSessionFileMock.mockResolvedValue("/no/such/file.jsonl");
    const result = await captureClaudeSubmitBaseline("/tmp/worktree");
    expect(result).toBeNull();
  });

  it("returns null for a pinned id without a transcript when the launch is not fresh", async () => {
    const result = await captureClaudeSubmitBaseline("/tmp/worktree", "pinned-id");
    expect(result).toBeNull();
    expect(sessionFilePathForIdMock).not.toHaveBeenCalled();
  });

  it("builds a zero-size baseline at the pinned id path on a fresh launch", async () => {
    // A freshly launched claude creates `<uuid>.jsonl` only when it persists the
    // first submitted message, so the launch send must arm against the path the
    // pinned id will create instead of skipping the ack.
    const result = await captureClaudeSubmitBaseline("/tmp/worktree", "pinned-id", {
      freshLaunch: true,
    });
    expect(result).toEqual({ file: "/tmp/worktree/pinned-id.jsonl", size: 0 });
  });

  it("prefers an existing transcript over the constructed path on a fresh launch", async () => {
    const filePath = await makeJsonl("existing.jsonl", [
      { type: "user", message: { role: "user", content: "hi" } },
    ]);
    sessionFileForIdMock.mockResolvedValue(filePath);
    const result = await captureClaudeSubmitBaseline("/tmp/worktree", "pinned-id", {
      freshLaunch: true,
    });
    expect(result?.file).toBe(filePath);
    expect(result?.size).toBeGreaterThan(0);
  });
});

describe("scanClaudeJsonlForMessage", () => {
  it("uses the selected native root to baseline and re-resolve a fresh pinned transcript", async () => {
    const worktreePath = "/fixture/worktree";
    const configDir = "/checked/claude";
    const expected = { file: "/checked/claude/projects/-fixture-worktree/pinned.jsonl", size: 0 };
    sessionFilePathForIdMock.mockReturnValue(expected.file);

    const baseline = await captureClaudeSubmitBaseline(worktreePath, "pinned", {
      configDir,
      freshLaunch: true,
    });
    expect(baseline).toEqual(expected);
    expect(sessionFileForIdMock).toHaveBeenCalledWith(worktreePath, "pinned", configDir);
    expect(sessionFilePathForIdMock).toHaveBeenCalledWith(worktreePath, "pinned", configDir);

    const transcript = await makeJsonl("pinned.jsonl", [
      { type: "user", message: { role: "user", content: "hello" } },
    ]);
    sessionFileForIdMock.mockImplementation(async (_worktree, _id, root) =>
      root === configDir ? transcript : null,
    );
    expect(
      await scanClaudeJsonlForResult(expected, "hello", worktreePath, "pinned", { configDir }),
    ).toEqual({ found: true, scannedFile: transcript });
  });

  // Shapes copied from live claude transcripts (content redacted): a skill
  // writes message/name/args, a built-in command name/message/args indented.
  it.each([
    {
      typed: "/pr-comments-fix 986 check every thread",
      content:
        "<command-message>pr-comments-fix</command-message>\n<command-name>/pr-comments-fix</command-name>\n<command-args>986 check every thread</command-args>",
    },
    {
      typed: "/compact",
      content:
        "<command-name>/compact</command-name>\n            <command-message>compact</command-message>\n            <command-args></command-args>",
    },
  ])("matches a slash command recorded as command tags: $typed", async ({ typed, content }) => {
    const filePath = await makeJsonl("slash.jsonl", []);
    findLatestSessionFileMock.mockResolvedValue(filePath);
    await appendJsonl(filePath, [{ type: "user", message: { role: "user", content } }]);
    expect(await scanClaudeJsonlForMessage({ file: filePath, size: 0 }, typed, "/tmp/w")).toBe(
      true,
    );
    // Another command, or other args, is not this send's ack.
    expect(
      await scanClaudeJsonlForMessage({ file: filePath, size: 0 }, `${typed} extra`, "/tmp/w"),
    ).toBe(false);
  });

  it("matches user message with content as string", async () => {
    const filePath = await makeJsonl("string-content.jsonl", []);
    findLatestSessionFileMock.mockResolvedValue(filePath);
    await appendJsonl(filePath, [
      { type: "user", message: { role: "user", content: "hello world" } },
    ]);
    const found = await scanClaudeJsonlForMessage(
      { file: filePath, size: 0 },
      "hello world",
      "/tmp/worktree",
    );
    expect(found).toBe(true);
  });

  it("matches user message with content as text-block array", async () => {
    const filePath = await makeJsonl("array-content.jsonl", []);
    findLatestSessionFileMock.mockResolvedValue(filePath);
    await appendJsonl(filePath, [
      {
        type: "user",
        message: {
          role: "user",
          content: [{ type: "text", text: "ship the task" }],
        },
      },
    ]);
    const found = await scanClaudeJsonlForMessage(
      { file: filePath, size: 0 },
      "ship the task",
      "/tmp/worktree",
    );
    expect(found).toBe(true);
  });

  it("ignores tool_result blocks even when their inner text matches", async () => {
    const filePath = await makeJsonl("tool-result.jsonl", []);
    findLatestSessionFileMock.mockResolvedValue(filePath);
    await appendJsonl(filePath, [
      {
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu_1",
              content: [{ type: "text", text: "ship the task" }],
            },
          ],
        },
      },
    ]);
    const found = await scanClaudeJsonlForMessage(
      { file: filePath, size: 0 },
      "ship the task",
      "/tmp/worktree",
    );
    expect(found).toBe(false);
  });

  it("returns false when no matching user message exists", async () => {
    const filePath = await makeJsonl("mismatch.jsonl", [
      { type: "user", message: { role: "user", content: "different" } },
    ]);
    findLatestSessionFileMock.mockResolvedValue(filePath);
    const found = await scanClaudeJsonlForMessage(
      { file: filePath, size: 0 },
      "expected",
      "/tmp/worktree",
    );
    expect(found).toBe(false);
  });

  it("ignores prior identical messages before the byte-offset baseline", async () => {
    const filePath = await makeJsonl("offset.jsonl", [
      { type: "user", message: { role: "user", content: "hi there" } },
    ]);
    findLatestSessionFileMock.mockResolvedValue(filePath);
    const fs = await import("node:fs/promises");
    const stat = await fs.stat(filePath);
    const baseline = { file: filePath, size: stat.size };

    const found = await scanClaudeJsonlForMessage(baseline, "hi there", "/tmp/worktree");
    expect(found).toBe(false);
  });

  it("finds a new identical message appended after the baseline", async () => {
    const filePath = await makeJsonl("append.jsonl", [
      { type: "user", message: { role: "user", content: "hi there" } },
    ]);
    findLatestSessionFileMock.mockResolvedValue(filePath);
    const fs = await import("node:fs/promises");
    const stat = await fs.stat(filePath);
    const baseline = { file: filePath, size: stat.size };

    await appendJsonl(filePath, [{ type: "user", message: { role: "user", content: "hi there" } }]);

    const found = await scanClaudeJsonlForMessage(baseline, "hi there", "/tmp/worktree");
    expect(found).toBe(true);
  });

  it("scans a freshly rotated JSONL file from offset 0 when latest differs", async () => {
    const baselineFile = await makeJsonl("baseline.jsonl", [
      { type: "user", message: { role: "user", content: "old" } },
    ]);
    const fs = await import("node:fs/promises");
    const baselineStat = await fs.stat(baselineFile);
    const baseline = { file: baselineFile, size: baselineStat.size };

    const rotatedFile = await makeJsonl("rotated.jsonl", [
      { type: "user", message: { role: "user", content: "new" } },
    ]);
    findLatestSessionFileMock.mockResolvedValue(rotatedFile);

    const found = await scanClaudeJsonlForMessage(baseline, "new", "/tmp/worktree");
    expect(found).toBe(true);
  });

  it("reports the re-resolved file, not the baseline file, as scannedFile", async () => {
    const baselineFile = await makeJsonl("baseline.jsonl", [
      { type: "user", message: { role: "user", content: "old" } },
    ]);
    const rotatedFile = await makeJsonl("rotated.jsonl", [
      { type: "user", message: { role: "user", content: "new" } },
    ]);
    findLatestSessionFileMock.mockResolvedValue(rotatedFile);

    const hit = await scanClaudeJsonlForResult(
      { file: baselineFile, size: 0 },
      "new",
      "/tmp/worktree",
    );
    expect(hit).toEqual({ found: true, scannedFile: rotatedFile });
    const miss = await scanClaudeJsonlForResult(
      { file: baselineFile, size: 0 },
      "absent",
      "/tmp/worktree",
    );
    expect(miss).toEqual({ found: false, scannedFile: rotatedFile });
  });

  describe("ackNotBeforeMs floor on a re-resolved file", () => {
    const notBeforeMs = Date.parse("2026-03-18T10:04:00.000Z");
    const at = (offsetMs: number) => new Date(notBeforeMs + offsetMs).toISOString();

    async function rotatedFixture(entries: Array<Record<string, unknown>>) {
      const baselineFile = await makeJsonl("baseline.jsonl", [
        { type: "user", message: { role: "user", content: "old" } },
      ]);
      const rotatedFile = await makeJsonl("rotated.jsonl", entries);
      findLatestSessionFileMock.mockResolvedValue(rotatedFile);
      return { baseline: { file: baselineFile, size: 0 }, rotatedFile };
    }
    const user = (content: string, timestamp?: string) => ({
      type: "user",
      message: { role: "user", content },
      ...(timestamp ? { timestamp } : {}),
    });

    it("ignores an identical earlier prompt", async () => {
      const { baseline, rotatedFile } = await rotatedFixture([user("same", at(-60_000))]);
      const result = await scanClaudeJsonlForResult(baseline, "same", "/tmp/worktree", undefined, {
        notBeforeMs,
      });
      expect(result).toEqual({ found: false, scannedFile: rotatedFile });
    });

    it("accepts the prompt recorded just after the send", async () => {
      const { baseline, rotatedFile } = await rotatedFixture([
        user("same", at(-60_000)),
        user("same", at(400)),
      ]);
      const result = await scanClaudeJsonlForResult(baseline, "same", "/tmp/worktree", undefined, {
        notBeforeMs,
      });
      expect(result).toEqual({ found: true, scannedFile: rotatedFile });
    });

    it("fails closed on an entry with no timestamp", async () => {
      const { baseline } = await rotatedFixture([user("same")]);
      const result = await scanClaudeJsonlForResult(baseline, "same", "/tmp/worktree", undefined, {
        notBeforeMs,
      });
      expect(result.found).toBe(false);
    });

    it("does not apply the floor to the baseline file", async () => {
      const baselineFile = await makeJsonl("baseline.jsonl", [user("old")]);
      const size = (await stat(baselineFile)).size;
      await appendJsonl(baselineFile, [user("same")]);
      const result = await scanClaudeJsonlForResult(
        { file: baselineFile, size },
        "same",
        "/tmp/worktree",
        undefined,
        { notBeforeMs },
      );
      expect(result).toEqual({ found: true, scannedFile: baselineFile });
    });

    it("accepts a queue-operation enqueue after the floor", async () => {
      const { baseline } = await rotatedFixture([
        { type: "queue-operation", operation: "enqueue", content: "same", timestamp: at(400) },
      ]);
      const result = await scanClaudeJsonlForResult(baseline, "same", "/tmp/worktree", undefined, {
        notBeforeMs,
      });
      expect(result.found).toBe(true);
    });
  });

  it("reports the baseline file on a baseline hit and when no other file resolves", async () => {
    const baselineFile = await makeJsonl("baseline.jsonl", [
      { type: "user", message: { role: "user", content: "here" } },
    ]);
    const baseline = { file: baselineFile, size: 0 };

    findLatestSessionFileMock.mockResolvedValue(null);
    expect(await scanClaudeJsonlForResult(baseline, "here", "/tmp/worktree")).toEqual({
      found: true,
      scannedFile: baselineFile,
    });
    expect(await scanClaudeJsonlForResult(baseline, "absent", "/tmp/worktree")).toEqual({
      found: false,
      scannedFile: baselineFile,
    });

    findLatestSessionFileMock.mockResolvedValue(baselineFile);
    expect(await scanClaudeJsonlForResult(baseline, "absent", "/tmp/worktree")).toEqual({
      found: false,
      scannedFile: baselineFile,
    });
  });

  it("resolves the pinned id when the constructed baseline file never appears", async () => {
    const realFile = await makeJsonl("pinned.jsonl", [
      { type: "user", message: { role: "user", content: "step one" } },
    ]);
    sessionFileForIdMock.mockResolvedValue(realFile);

    const found = await scanClaudeJsonlForMessage(
      { file: "/no/such/dir/pinned-id.jsonl", size: 0 },
      "step one",
      "/tmp/worktree",
      "pinned-id",
    );
    expect(found).toBe(true);
  });

  it("trims whitespace before comparing", async () => {
    const filePath = await makeJsonl("trim.jsonl", [
      { type: "user", message: { role: "user", content: "trim me" } },
    ]);
    findLatestSessionFileMock.mockResolvedValue(filePath);
    const found = await scanClaudeJsonlForMessage(
      { file: filePath, size: 0 },
      "  trim me  ",
      "/tmp/worktree",
    );
    expect(found).toBe(true);
  });

  it("ignores a leading Ctrl-U recorded by Claude after tmux line clearing", async () => {
    const filePath = await makeJsonl("ctrl-u.jsonl", []);
    findLatestSessionFileMock.mockResolvedValue(filePath);
    await appendJsonl(filePath, [
      { type: "user", message: { role: "user", content: "\u0015restored prompt" } },
    ]);
    const found = await scanClaudeJsonlForMessage(
      { file: filePath, size: 0 },
      "restored prompt",
      "/tmp/worktree",
    );
    expect(found).toBe(true);
  });

  it("matches when JSONL stores \\r separators and target uses \\n", async () => {
    const filePath = await makeJsonl("cr-separators.jsonl", []);
    findLatestSessionFileMock.mockResolvedValue(filePath);
    await appendJsonl(filePath, [
      { type: "user", message: { role: "user", content: "line one\rline two\rline three" } },
    ]);
    const found = await scanClaudeJsonlForMessage(
      { file: filePath, size: 0 },
      "line one\nline two\nline three",
      "/tmp/worktree",
    );
    expect(found).toBe(true);
  });

  it("matches when JSONL stores \\r\\n separators and target uses \\n", async () => {
    const filePath = await makeJsonl("crlf-separators.jsonl", []);
    findLatestSessionFileMock.mockResolvedValue(filePath);
    await appendJsonl(filePath, [
      { type: "user", message: { role: "user", content: "first\r\nsecond" } },
    ]);
    const found = await scanClaudeJsonlForMessage(
      { file: filePath, size: 0 },
      "first\nsecond",
      "/tmp/worktree",
    );
    expect(found).toBe(true);
  });

  // Trimmed real claude queue records: a send typed into a busy pane writes
  // `enqueue` when Enter lands, then a content-less `dequeue` or a `remove` and a
  // `queued_command` attachment carrying the same text once the turn absorbs it.
  const QUEUE_SESSION = "5f59054b-5b77-4966-8287-943a327f9c5d";
  const enqueueRecord = (content: string) => ({
    type: "queue-operation",
    operation: "enqueue",
    timestamp: "2026-09-03T14:53:43.360Z",
    sessionId: QUEUE_SESSION,
    content,
  });
  const absorbedRecords = (content: string) => [
    {
      type: "queue-operation",
      operation: "remove",
      timestamp: "2026-09-03T14:53:48.616Z",
      sessionId: QUEUE_SESSION,
      content,
      reason: "absorbed_mid_turn",
    },
    {
      type: "attachment",
      attachment: { type: "queued_command", prompt: content, commandMode: "prompt" },
    },
  ];

  it("matches a send queued into a busy pane by its enqueue record", async () => {
    const filePath = await makeJsonl("a.jsonl", [
      { type: "user", message: { role: "user", content: "launch prompt" } },
    ]);
    findLatestSessionFileMock.mockResolvedValue(filePath);
    const fs = await import("node:fs/promises");
    const baseline = { file: filePath, size: (await fs.stat(filePath)).size };

    await appendJsonl(filePath, [enqueueRecord("Automatic ping controls")]);

    expect(
      await scanClaudeJsonlForMessage(baseline, "Automatic ping controls", "/tmp/worktree"),
    ).toBe(true);
  });

  it("does not ack a send whose only enqueue precedes the baseline", async () => {
    const filePath = await makeJsonl("a.jsonl", [enqueueRecord("Automatic ping controls")]);
    findLatestSessionFileMock.mockResolvedValue(filePath);
    const fs = await import("node:fs/promises");
    const baseline = { file: filePath, size: (await fs.stat(filePath)).size };

    await appendJsonl(filePath, [
      {
        type: "queue-operation",
        operation: "dequeue",
        timestamp: "2026-09-03T14:53:48.600Z",
        sessionId: QUEUE_SESSION,
      },
      ...absorbedRecords("Automatic ping controls"),
    ]);

    expect(
      await scanClaudeJsonlForMessage(baseline, "Automatic ping controls", "/tmp/worktree"),
    ).toBe(false);
  });

  it("matches an enqueue whose content uses the \\r separators claude records", async () => {
    const filePath = await makeJsonl("a.jsonl", [
      enqueueRecord("Automatic ping controls:\r- event: unsubscribe\r- subscription: unsubscribe"),
    ]);
    findLatestSessionFileMock.mockResolvedValue(filePath);
    expect(
      await scanClaudeJsonlForMessage(
        { file: filePath, size: 0 },
        "Automatic ping controls:\n- event: unsubscribe\n- subscription: unsubscribe",
        "/tmp/worktree",
      ),
    ).toBe(true);
  });

  it("returns false for an enqueue whose text does not match the target", async () => {
    const filePath = await makeJsonl("a.jsonl", [enqueueRecord("some other message")]);
    findLatestSessionFileMock.mockResolvedValue(filePath);
    expect(
      await scanClaudeJsonlForMessage(
        { file: filePath, size: 0 },
        "Automatic ping controls",
        "/tmp/worktree",
      ),
    ).toBe(false);
  });

  // Claude >=2.1.277 wraps typed pastes over ~800 chars in both record types.
  const wrapPaste = (text: string, openId = "a1b2", closeId = openId) =>
    `\n\n<pasted_content id="${openId}">\n${text}\n</pasted_content id="${closeId}">\n`;
  const longText = `${"long paste line\n".repeat(60)}end`;
  const pasteRecords: Array<{
    name: string;
    record: (content: string) => Record<string, unknown>;
  }> = [
    {
      name: "user record",
      record: (content) => ({ type: "user", message: { role: "user", content } }),
    },
    { name: "enqueue record", record: enqueueRecord },
  ];

  describe.each(pasteRecords)("pasted_content wrapper in $name", ({ record }) => {
    it("acks wrapped and unwrapped text", async () => {
      for (const content of [wrapPaste(longText), longText]) {
        const filePath = await makeJsonl("paste.jsonl", [record(content)]);
        findLatestSessionFileMock.mockResolvedValue(filePath);
        expect(
          await scanClaudeJsonlForMessage({ file: filePath, size: 0 }, longText, "/tmp/worktree"),
        ).toBe(true);
      }
    });

    it("does not ack a wrapped block holding different text", async () => {
      const filePath = await makeJsonl("paste.jsonl", [record(wrapPaste("other text"))]);
      findLatestSessionFileMock.mockResolvedValue(filePath);
      expect(
        await scanClaudeJsonlForMessage({ file: filePath, size: 0 }, longText, "/tmp/worktree"),
      ).toBe(false);
    });

    it("does not unwrap mismatched ids or text around the block", async () => {
      for (const content of [
        wrapPaste(longText, "a1b2", "c3d4"),
        `prefix ${wrapPaste(longText)}`,
        `${wrapPaste(longText)}suffix`,
      ]) {
        const filePath = await makeJsonl("paste.jsonl", [record(content)]);
        findLatestSessionFileMock.mockResolvedValue(filePath);
        expect(
          await scanClaudeJsonlForMessage({ file: filePath, size: 0 }, longText, "/tmp/worktree"),
        ).toBe(false);
      }
    });

    // Issue #1015: a resumed claude appends the wrapped restore prompt to the
    // pinned transcript that already holds the wrapped launch prompt.
    it("acks a wrapped restore prompt appended after a resumed transcript baseline", async () => {
      const filePath = await makeJsonl("resume.jsonl", [record(wrapPaste(longText, "0a1b"))]);
      sessionFileForIdMock.mockResolvedValue(filePath);
      const baseline = { file: filePath, size: (await stat(filePath)).size };
      expect(await scanClaudeJsonlForMessage(baseline, longText, "/tmp/worktree", "pinned")).toBe(
        false,
      );

      await appendJsonl(filePath, [record(wrapPaste(longText, "2c3d"))]);

      expect(await scanClaudeJsonlForMessage(baseline, longText, "/tmp/worktree", "pinned")).toBe(
        true,
      );
    });

    it("acks a send that is itself a pasted_content block, recorded raw", async () => {
      const sent = wrapPaste("short text").trim();
      const filePath = await makeJsonl("paste.jsonl", [record(sent)]);
      findLatestSessionFileMock.mockResolvedValue(filePath);
      expect(
        await scanClaudeJsonlForMessage({ file: filePath, size: 0 }, sent, "/tmp/worktree"),
      ).toBe(true);
    });

    it("acks a closed block with a large inner whitespace run", async () => {
      const text = `head${" ".repeat(2_000)}tail`;
      const filePath = await makeJsonl("paste.jsonl", [record(wrapPaste(text))]);
      findLatestSessionFileMock.mockResolvedValue(filePath);
      expect(
        await scanClaudeJsonlForMessage({ file: filePath, size: 0 }, text, "/tmp/worktree"),
      ).toBe(true);
    });

    it("rejects an unclosed block with a large whitespace run quickly", async () => {
      const content = `<pasted_content id="a">${" ".repeat(2_000)}x`;
      const filePath = await makeJsonl("paste.jsonl", [record(content)]);
      findLatestSessionFileMock.mockResolvedValue(filePath);
      expect(
        await scanClaudeJsonlForMessage({ file: filePath, size: 0 }, longText, "/tmp/worktree"),
      ).toBe(false);
    }, 2000);
  });
});
