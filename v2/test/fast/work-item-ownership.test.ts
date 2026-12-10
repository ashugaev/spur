import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeSession } from "../../src/metadata.js";
import type { SessionRecord } from "../../src/types.js";
import {
  nextWorkItemRetryAt,
  parseTriggerBirth,
  sessionsBoundToPr,
} from "../../src/work-item-ownership.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function session(id: string, extra: Partial<SessionRecord> = {}): SessionRecord {
  const now = new Date().toISOString();
  return {
    id,
    project: "test",
    agent: "claude",
    prompt: "review",
    branch: "main",
    worktree: false,
    worktreePath: "/tmp",
    tmuxSession: id,
    launchCommand: "claude",
    status: "running",
    createdAt: now,
    updatedAt: now,
    ...extra,
  };
}

const item = {
  externalId: "acme/api#7",
  url: "https://github.com/acme/api/pull/7",
  number: 7,
  title: "PR",
  repo: "acme/api",
};

describe("sessionsBoundToPr", () => {
  it("matches PR via workspace pr or slots link", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "spur-ownership-"));
    dirs.push(dataDir);
    writeSession(
      dataDir,
      session("test-anchor", {
        slots: { links: [{ label: "pr", url: "https://github.com/acme/api/pull/7" }] },
      }),
    );
    writeSession(dataDir, session("test-member", { workspaceId: "test-anchor" }));
    writeSession(
      dataDir,
      session("test-link", {
        slots: { links: [{ label: "review", url: item.url }] },
      }),
    );
    writeSession(
      dataDir,
      session("test-other-pr", {
        pr: { repo: "acme/api", number: 8, url: "https://github.com/acme/api/pull/8" },
      }),
    );
    writeSession(dataDir, session("test-unbound"));
    expect(
      sessionsBoundToPr(dataDir, "test", item)
        .map((record) => record.id)
        .sort(),
    ).toEqual(["test-anchor", "test-link", "test-member"]);
  });

  it("ignores other projects", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "spur-ownership-"));
    dirs.push(dataDir);
    writeSession(
      dataDir,
      session("other-1", {
        project: "other",
        pr: { repo: "acme/api", number: 7, url: item.url },
      }),
    );
    expect(sessionsBoundToPr(dataDir, "test", item)).toEqual([]);
  });
});

describe("parseTriggerBirth", () => {
  it("parses trigger birth keys and rejects api or malformed keys", () => {
    const workId = JSON.stringify(["sp-review", "gh-pr-review", "gh-pr-review-spawn", "u-1"]);
    expect(parseTriggerBirth(`${workId}:1`)).toEqual({
      workId,
      projectId: "sp-review",
      sourceId: "gh-pr-review",
      triggerId: "gh-pr-review-spawn",
      blockIndex: 1,
    });
    expect(parseTriggerBirth("api:pr1623-desk-block0-opus-1")).toBeUndefined();
    expect(parseTriggerBirth(undefined)).toBeUndefined();
    expect(parseTriggerBirth(`${workId}:x`)).toBeUndefined();
    expect(parseTriggerBirth(`${workId}:-1`)).toBeUndefined();
    expect(parseTriggerBirth('["a","b"]:0')).toBeUndefined();
    expect(parseTriggerBirth("{not json:0")).toBeUndefined();
  });

  it("doubles the retry delay per attempt", () => {
    const now = Date.parse("2026-12-10T08:00:00.000Z");
    expect(nextWorkItemRetryAt(0, now)).toBe("2026-12-10T08:02:00.000Z");
    expect(nextWorkItemRetryAt(2, now)).toBe("2026-12-10T08:08:00.000Z");
  });
});
