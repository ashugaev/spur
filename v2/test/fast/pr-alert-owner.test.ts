import { rm } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertPrAlertRoutes,
  allowsPrAlertBatch,
  allowsPrAlertIdentity,
  isOwnerGatedBatch,
  isPrAlertEvent,
  mayProvePrHeadByLiveBranch,
  PrAlertOwnerRequestError,
} from "../../src/pr-alert-owner.js";
import { writeSession } from "../../src/metadata.js";
import { writeWorkspaceState } from "../../src/workspace-store.js";
import type {
  PersistedSendBatch,
  ProjectConfig,
  ReviewSignal,
  SessionRecord,
} from "../../src/types.js";
import { createTempDir } from "../helpers/common.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

function project(): ProjectConfig {
  return {
    path: ".",
    defaultBranch: "main",
    sessionPrefix: "api",
    worktree: true,
    restoreAfterReboot: false,
    symlinks: [],
    sidecars: {},
    backlog: {},
    sources: {
      checks: { type: "github", runOnStart: false, intervalMs: 1000, emitExisting: false },
      merges: { type: "github", runOnStart: false, intervalMs: 1000, emitExisting: false },
    },
    triggers: {
      "custom-checks": { source: "checks", event: "github:ci_failed", send: { interrupt: false } },
      "denied-checks": { source: "checks", event: "github:ci_failed", send: { interrupt: false } },
      "custom-merges": {
        source: "merges",
        event: "github:merge_conflict",
        send: { interrupt: false },
      },
    },
  };
}

function session(id: string): SessionRecord {
  return {
    id,
    workspaceId: "api-1",
    project: "api",
    agent: "claude",
    prompt: "task",
    branch: "feature/test",
    worktree: true,
    worktreePath: ".",
    tmuxSession: id,
    launchCommand: "claude",
    status: "running",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
}

describe("explicit PR alert policy", () => {
  it("accepts custom split-source routes while denied siblings remain unnecessary", () => {
    expect(() => assertPrAlertRoutes(project(), ["custom-checks", "custom-merges"])).not.toThrow();
    expect(() => assertPrAlertRoutes(project())).not.toThrow();
  });

  it("treats out_of_date as an alert event without requiring its route", () => {
    expect(isPrAlertEvent("github:out_of_date")).toBe(true);
    expect(isPrAlertEvent("github:comment")).toBe(false);
    expect(() => assertPrAlertRoutes(project(), ["custom-checks", "custom-merges"])).not.toThrow();
  });

  it.each([{ allowed: [] }, { allowed: ["custom-checks"] }, { allowed: ["custom-merges"] }])(
    "rejects missing permitted classes: $allowed",
    ({ allowed }) => {
      expect(() => assertPrAlertRoutes(project(), allowed)).toThrow(PrAlertOwnerRequestError);
    },
  );

  it("rejects absent routes and non-GitHub send impostors", () => {
    const config = project();
    config.triggers = {};
    expect(() => assertPrAlertRoutes(config)).toThrow("github:ci_failed");
    config.triggers = project().triggers;
    config.sources = {};
    expect(() => assertPrAlertRoutes(config)).toThrow("github:ci_failed");
  });

  it("carries code and error in native invalid/conflict responses", () => {
    expect(new PrAlertOwnerRequestError("invalid", "missing route")).toMatchObject({
      statusCode: 400,
      payload: { code: "pr_alert_owner_invalid", error: "missing route" },
    });
    expect(new PrAlertOwnerRequestError("conflict", "claimed")).toMatchObject({
      statusCode: 409,
      payload: { code: "pr_alert_owner_conflict", error: "claimed" },
    });
  });

  it("selects only explicit owner and rejects stale host/repo/PR bindings", async () => {
    const dataDir = await createTempDir("spur-pr-alert-owner-");
    directories.push(dataDir);
    const owner = session("api-1");
    const helper = session("api-2");
    writeSession(dataDir, owner);
    writeSession(dataDir, helper);
    expect(allowsPrAlertIdentity(dataDir, helper, { prNumber: 42 })).toBe(true);
    const pr = { number: 42, repo: "example/repo", url: "https://github.com/example/repo/pull/42" };
    writeWorkspaceState(dataDir, "api-1", {
      pr,
      prAlertOwner: { state: "owned", sessionId: owner.id },
    });
    const batch: PersistedSendBatch = {
      kind: "review",
      providerId: "github",
      projectId: "api",
      sourceId: "checks",
      sessionId: owner.id,
      prNumber: 42,
      repo: "EXAMPLE/REPO",
      prUrl: pr.url,
      prTitle: "PR",
      signals: [],
    };
    expect(allowsPrAlertIdentity(dataDir, helper, batch)).toBe(false);
    expect(allowsPrAlertBatch(dataDir, helper, { ...batch, sessionId: helper.id })).toBe(false);
    expect(allowsPrAlertBatch(dataDir, owner, batch)).toBe(true);
    expect(
      allowsPrAlertBatch(dataDir, owner, {
        ...batch,
        prUrl: "https://elsewhere.example/example/repo/pull/42",
      }),
    ).toBe(false);
    expect(allowsPrAlertBatch(dataDir, owner, { ...batch, prNumber: 43 })).toBe(false);
    expect(
      allowsPrAlertBatch(dataDir, owner, {
        ...batch,
        repo: "example/other",
        prUrl: "https://github.com/example/other/pull/42",
      }),
    ).toBe(false);
    writeWorkspaceState(dataDir, "api-1", {
      pr,
      prAlertOwner: {
        state: "retired",
        successorSessionId: "api-3",
        successorWorkspaceId: "api-3",
      },
    });
    expect(allowsPrAlertIdentity(dataDir, owner, batch)).toBe(false);
    expect(allowsPrAlertBatch(dataDir, owner, batch)).toBe(false);
  });

  it("gates lane verdict batches on the owner at delivery, ordinary comments not at all", async () => {
    const dataDir = await createTempDir("spur-lane-verdict-owner-");
    directories.push(dataDir);
    const founder = session("api-1");
    const sibling = session("api-2");
    const successor = { ...session("api-3"), handoffSourceId: founder.id };
    writeSession(dataDir, founder);
    writeSession(dataDir, sibling);
    writeSession(dataDir, successor);
    const pr = { number: 42, repo: "example/repo", url: "https://github.com/example/repo/pull/42" };
    const comment = { key: "comment:7", kind: "comment" as const, text: "human" };
    const verdict = { key: "lane-verdict:8", kind: "comment" as const, text: "blocked" };
    const batch = (signals: ReviewSignal[]): PersistedSendBatch => ({
      kind: "review",
      providerId: "github",
      projectId: "api",
      sourceId: "checks",
      sessionId: founder.id,
      prNumber: 42,
      repo: pr.repo,
      prUrl: pr.url,
      prTitle: "PR",
      signals,
    });
    expect(isOwnerGatedBatch("github:comment", batch([comment]))).toBe(false);
    expect(isOwnerGatedBatch("github:comment", batch([comment, verdict]))).toBe(true);
    // Unclaimed: the founder line only, while the workspace is still bound to that PR.
    writeWorkspaceState(dataDir, "api-1", { pr });
    expect(allowsPrAlertBatch(dataDir, founder, batch([verdict]))).toBe(true);
    expect(allowsPrAlertBatch(dataDir, successor, batch([verdict]))).toBe(true);
    expect(allowsPrAlertBatch(dataDir, sibling, batch([verdict]))).toBe(false);
    writeWorkspaceState(dataDir, "api-1", {
      pr: { ...pr, number: 43, url: "https://github.com/example/repo/pull/43" },
    });
    expect(allowsPrAlertBatch(dataDir, founder, batch([verdict]))).toBe(false);
    // Claim moved to the sibling between queueing and delivery.
    writeWorkspaceState(dataDir, "api-1", {
      pr,
      prAlertOwner: { state: "owned", sessionId: sibling.id },
    });
    expect(allowsPrAlertBatch(dataDir, founder, batch([verdict]))).toBe(false);
    expect(allowsPrAlertBatch(dataDir, sibling, batch([verdict]))).toBe(true);
  });

  describe("mayProvePrHeadByLiveBranch", () => {
    const pr = { number: 42, repo: "example/repo", url: "https://github.com/example/repo/pull/42" };
    const bound = (id: string, overrides: Partial<SessionRecord> = {}): SessionRecord => ({
      ...session(id),
      pr,
      ...overrides,
    });

    const OLD = "2026-01-01T00:00:00Z";
    const NEW = "2026-01-02T00:00:00Z";
    const successor = (id: string, overrides: Partial<SessionRecord> = {}): SessionRecord =>
      bound(id, { handoffSourceId: "api-1", createdAt: NEW, ...overrides });

    // `pollable` is the cycle's candidate list; expected maps each member to its result.
    it.each([
      ["founder alone", [bound("api-1")], undefined, { "api-1": "owner" }],
      [
        "reuse non-founder-line member",
        [bound("api-1"), bound("api-2", { createdAt: NEW })],
        undefined,
        { "api-1": "owner", "api-2": "ineligible" },
      ],
      [
        "stale-parked founder and newer running successor",
        [bound("api-1", { status: "stopped", stopReason: "stale_timeout" }), successor("api-3")],
        undefined,
        { "api-1": "superseded", "api-3": "owner" },
      ],
      [
        "successor absent from the list (spawning)",
        [bound("api-1")],
        undefined,
        { "api-1": "owner", "api-3": "ineligible" },
      ],
      [
        "two successors of one source: newest only",
        [
          bound("api-1"),
          successor("api-3", { createdAt: "2026-01-02T00:00:00Z" }),
          successor("api-4", { createdAt: "2026-01-03T00:00:00Z" }),
        ],
        undefined,
        { "api-1": "superseded", "api-3": "superseded", "api-4": "owner" },
      ],
      [
        "createdAt outranks id",
        [bound("api-1", { createdAt: NEW }), successor("api-3", { createdAt: OLD })],
        undefined,
        { "api-1": "owner", "api-3": "superseded" },
      ],
      [
        "equal createdAt: higher id wins",
        [bound("api-1"), successor("api-3"), successor("api-4")],
        undefined,
        { "api-1": "superseded", "api-3": "superseded", "api-4": "owner" },
      ],
      [
        "claimed workspace: owner only regardless of age",
        [bound("api-1"), successor("api-3")],
        "api-1",
        { "api-1": "owner", "api-3": "ineligible" },
      ],
      [
        "claimed by a non-founder-line member",
        [bound("api-1"), bound("api-2", { createdAt: OLD })],
        "api-2",
        { "api-1": "ineligible", "api-2": "owner" },
      ],
      [
        "read-only newest successor: predecessor keeps it",
        [bound("api-1"), successor("api-3", { restrictWrites: true })],
        undefined,
        { "api-1": "owner", "api-3": "ineligible" },
      ],
      [
        "newest successor without a worktree: predecessor keeps it",
        [bound("api-1"), successor("api-3", { worktree: false })],
        undefined,
        { "api-1": "owner", "api-3": "ineligible" },
      ],
      [
        "read-only founder alone",
        [bound("api-1", { restrictWrites: true })],
        undefined,
        { "api-1": "ineligible" },
      ],
    ] as const)("%s", async (_name, pollable, claimedBy, expected) => {
      const dataDir = await createTempDir("spur-live-branch-owner-");
      directories.push(dataDir);
      for (const member of pollable) writeSession(dataDir, member);
      writeWorkspaceState(dataDir, "api-1", {
        pr,
        ...(claimedBy ? { prAlertOwner: { state: "owned", sessionId: claimedBy } } : {}),
      });
      const winners = new Map<string, string | null>();
      for (const [id, result] of Object.entries(expected)) {
        const member = pollable.find((candidate) => candidate.id === id) ?? bound(id);
        expect(mayProvePrHeadByLiveBranch(dataDir, member, pollable, winners), id).toBe(result);
      }
    });

    it("rejects a session with no bound PR", async () => {
      const dataDir = await createTempDir("spur-live-branch-owner-");
      directories.push(dataDir);
      writeWorkspaceState(dataDir, "api-1", { pr });
      const founder = session("api-1");
      expect(mayProvePrHeadByLiveBranch(dataDir, founder, [founder], new Map())).toBe("ineligible");
    });

    it("rejects a founder whose workspace is bound to another PR", async () => {
      const dataDir = await createTempDir("spur-live-branch-owner-");
      directories.push(dataDir);
      writeWorkspaceState(dataDir, "api-1", {
        pr: { ...pr, number: 43, url: "https://github.com/example/repo/pull/43" },
      });
      const founder = bound("api-1");
      expect(mayProvePrHeadByLiveBranch(dataDir, founder, [founder], new Map())).toBe("ineligible");
    });
  });
});
