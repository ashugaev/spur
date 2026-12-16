import { describe, expect, it, vi } from "vitest";
import {
  parseSourceInfoDiagnostics,
  projectSourceInfoDiagnostics,
  sourceInfoBindingRejection,
} from "../../src/source-info-diagnostics.js";
import type {
  SourceInfoBindingRejection,
  TelegramReplyTarget,
  TelegramSourceConfig,
} from "../../src/types.js";

const target: TelegramReplyTarget = {
  sessionId: "private-session",
  projectId: "private-project",
  sourceId: "private-source",
  chatId: -1001,
  messageThreadId: 22,
  topicName: "private-topic",
  updatedAt: "2026-03-18T10:00:00.000Z",
};
const source: TelegramSourceConfig = {
  type: "telegram",
  token: "private-token",
  chatId: -1001,
  runOnStart: false,
};
const { chatId: _chatId, ...unconfiguredSource } = source;
const { messageThreadId: _threadId, ...withoutTopic } = target;

describe("source info diagnostics", () => {
  it.each([
    null,
    {},
    { sessionId: "private-session", source: null },
    {
      sessionId: "private-session",
      source: "telegram",
      projectId: "private-project",
      chatId: -1001,
    },
  ])("rejects legacy or malformed responses without echoing private fields", (value) => {
    expect(() => parseSourceInfoDiagnostics(value)).toThrow(/^Source diagnostics unavailable$/);
  });

  it("strips extra fields before text or JSON serialization", () => {
    const value = {
      ...projectSourceInfoDiagnostics({
        provenance: "retained",
        projectConfigured: true,
        source,
        bindingRejection: "none",
        runtime: { version: "1.0.0", buildId: "a".repeat(64) },
      }),
      sessionId: "private-session",
      chatId: -1001,
      runtime: { version: "1.0.0", buildId: "a".repeat(64), configPath: "private-config" },
    };
    const parsed = parseSourceInfoDiagnostics(value);
    expect(parsed).not.toHaveProperty("sessionId");
    expect(parsed).not.toHaveProperty("chatId");
    expect(parsed.runtime).toEqual({ version: "1.0.0", buildId: "a".repeat(64) });
    expect(JSON.stringify(parsed)).not.toMatch(/private|1001/);
    expect(JSON.stringify(parsed, null, 2)).not.toMatch(/private|1001/);
    for (const change of [
      { provenance: "private-source" },
      { bindingRejection: "private-reason" },
      { forum: 1 },
      { runtime: { version: "private/path", buildId: "a".repeat(64) } },
      { runtime: { version: "1.0.0", buildId: "private-build" } },
    ])
      expect(() => parseSourceInfoDiagnostics({ ...value, ...change })).toThrow(
        /^Source diagnostics unavailable$/,
      );
  });
  it.each<{
    reason: SourceInfoBindingRejection;
    change: Partial<Parameters<typeof sourceInfoBindingRejection>[0]>;
    reads: string[];
  }>([
    { reason: "no-retained-target", change: { target: null, terminal: true }, reads: [] },
    { reason: "session-terminal", change: { terminal: true, source: undefined }, reads: [] },
    { reason: "source-unavailable", change: { source: undefined }, reads: [] },
    {
      reason: "not-telegram",
      change: { source: { type: "cron", runOnStart: false, schedule: "unused", enabled: true } },
      reads: [],
    },
    { reason: "chat-unconfigured", change: { source: unconfiguredSource }, reads: [] },
    { reason: "not-forum", change: { source: { ...source, chatId: 42 } }, reads: [] },
    { reason: "chat-mismatch", change: { target: { ...target, chatId: -1002 } }, reads: [] },
    { reason: "topic-missing", change: { target: { ...target, messageThreadId: 1 } }, reads: [] },
    { reason: "topic-missing", change: { target: withoutTopic }, reads: [] },
    { reason: "topic-deleting", change: { topicDeleting: () => true }, reads: ["deleting"] },
    {
      reason: "binding-mismatch",
      change: { bindingMatches: () => false },
      reads: ["deleting", "binding"],
    },
    { reason: "none", change: {}, reads: ["deleting", "binding"] },
  ])("reports $reason without advancing rejected binding reads", ({ reason, change, reads }) => {
    const observed: string[] = [];
    const input = {
      terminal: false,
      target,
      source,
      ...change,
      topicDeleting: () => {
        observed.push("deleting");
        return change.topicDeleting?.(target) ?? false;
      },
      bindingMatches: () => {
        observed.push("binding");
        return change.bindingMatches?.(target) ?? true;
      },
    };
    expect(sourceInfoBindingRejection(input)).toBe(reason);
    expect(observed).toEqual(reads);
  });

  it.each([0, 1, 42])("rejects non-forum chatId %s", (chatId) => {
    const read = vi.fn(() => false);
    expect(
      sourceInfoBindingRejection({
        terminal: false,
        target,
        source: { ...source, chatId },
        topicDeleting: read,
        bindingMatches: read,
      }),
    ).toBe("not-forum");
    expect(read).not.toHaveBeenCalled();
  });

  it.each<{
    source: Parameters<typeof projectSourceInfoDiagnostics>[0]["source"];
    type: ReturnType<typeof projectSourceInfoDiagnostics>["sourceType"];
    present: boolean;
    configured: boolean;
    forum: boolean;
  }>([
    { source, type: "telegram", present: true, configured: true, forum: true },
    {
      source: { ...source, chatId: 42 },
      type: "telegram",
      present: true,
      configured: true,
      forum: false,
    },
    {
      source: unconfiguredSource,
      type: "telegram",
      present: true,
      configured: false,
      forum: false,
    },
    { source: undefined, type: "absent", present: false, configured: false, forum: false },
    {
      source: {
        type: "cron",
        runOnStart: false,
        schedule: "private-schedule",
        enabled: true,
      },
      type: "other",
      present: true,
      configured: false,
      forum: false,
    },
  ])("projects selected source as $type without configuration values", (row) => {
    const result = projectSourceInfoDiagnostics({
      provenance: "retained",
      projectConfigured: true,
      source: row.source,
      bindingRejection: "binding-mismatch",
      runtime: { version: "test-version", buildId: "test-build" },
    });
    expect(result).toEqual({
      provenance: "retained",
      projectConfigured: true,
      sourcePresent: row.present,
      sourceType: row.type,
      chatIdConfigured: row.configured,
      forum: row.forum,
      bindingValid: false,
      bindingRejection: "binding-mismatch",
      runtime: { version: "test-version", buildId: "test-build" },
    });
    expect(JSON.stringify(result)).not.toMatch(/private-|1001|42/);
  });

  it("returns only allowlisted fields without reading credentials or extra runtime fields", () => {
    const credentials = vi.fn((): never => {
      throw new Error("credential read");
    });
    const selected = {
      ...source,
      get token() {
        return credentials();
      },
    };
    const runtime = {
      version: "test-version",
      buildId: "test-build",
      get configPath() {
        throw new Error("private runtime field read");
      },
    };
    const result = projectSourceInfoDiagnostics({
      provenance: "retained",
      projectConfigured: true,
      source: selected,
      bindingRejection: "none",
      runtime,
    });
    expect(result.bindingValid).toBe(true);
    expect(Object.keys(result).sort()).toEqual([
      "bindingRejection",
      "bindingValid",
      "chatIdConfigured",
      "forum",
      "projectConfigured",
      "provenance",
      "runtime",
      "sourcePresent",
      "sourceType",
    ]);
    expect(Object.keys(result.runtime).sort()).toEqual(["buildId", "version"]);
    expect(credentials).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain("private");
  });

  it.each(["configured", "none"] as const)(
    "does not infer a valid binding from %s provenance",
    (provenance) => {
      const result = projectSourceInfoDiagnostics({
        provenance,
        projectConfigured: provenance === "configured",
        source: provenance === "configured" ? source : undefined,
        bindingRejection: "no-retained-target",
        runtime: { version: "test-version", buildId: "test-build" },
      });
      expect(result.provenance).toBe(provenance);
      expect(result.bindingValid).toBe(false);
      expect(result.bindingRejection).toBe("no-retained-target");
    },
  );
});
