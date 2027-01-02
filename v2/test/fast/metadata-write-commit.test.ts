import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as Fs from "node:fs";
import type { SessionRecord } from "../../src/types.js";

const fault = vi.hoisted(() => ({ rename: null as Error | null }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof Fs>();
  return {
    ...actual,
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      if (fault.rename) throw fault.rename;
      return actual.renameSync(...args);
    },
  };
});
import {
  consumeCommittedSessionWrite,
  observeSessionWrites,
  readSession,
  writeSession,
} from "../../src/metadata.js";

const roots: string[] = [];
afterEach(() => {
  fault.rename = null;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const dataDir = mkdtempSync(join(tmpdir(), "spur-write-proof-"));
  roots.push(dataDir);
  const record: SessionRecord = {
    id: "test-one",
    project: "test",
    agent: "claude",
    prompt: "fixture",
    branch: "fixture",
    worktree: false,
    worktreePath: dataDir,
    tmuxSession: "test-one",
    launchCommand: "claude",
    status: "running",
    createdAt: "2026-12-16T00:00:00Z",
    updatedAt: "2026-12-16T00:00:00Z",
    queuedMessages: { messages: ["one accepted entry"], awaitingPrompt: true },
  };
  return { dataDir, record };
}

describe("session write commit proof", () => {
  it("proves real renamed queue data after an observer throws, once for exact input", () => {
    const { dataDir, record } = fixture();
    const failure = new Error("observer failed");
    const unregister = observeSessionWrites(dataDir, () => {
      throw failure;
    });
    try {
      expect(() => writeSession(dataDir, record)).toThrow(failure);
      expect(readSession(dataDir, record.id)?.queuedMessages?.messages).toEqual([
        "one accepted entry",
      ]);
      expect(consumeCommittedSessionWrite(failure, dataDir, { ...record })).toBe(false);
      expect(() => writeSession(dataDir, record)).toThrow(failure);
      expect(consumeCommittedSessionWrite(failure, dataDir, record)).toBe(true);
      expect(consumeCommittedSessionWrite(failure, dataDir, record)).toBe(false);
    } finally {
      unregister();
    }
  });

  it("clears stale proof when the same error and input are reused before rename", () => {
    const { dataDir, record } = fixture();
    const failure = new Error("same error reused");
    const unregister = observeSessionWrites(dataDir, () => {
      throw failure;
    });
    expect(() => writeSession(dataDir, record)).toThrow(failure);
    unregister();
    fault.rename = failure;
    expect(() => writeSession(dataDir, record)).toThrow(failure);
    expect(consumeCommittedSessionWrite(failure, dataDir, record)).toBe(false);
    fault.rename = null;
    expect(readSession(dataDir, record.id)?.queuedMessages?.messages).toEqual([
      "one accepted entry",
    ]);
  });
});
