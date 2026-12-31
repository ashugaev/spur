import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createProgram, formatBytes, renderSessionGcResult } from "../../src/cli.js";
import { listSessions, writeSession } from "../../src/metadata.js";
import type { GcGroupReport, GcReport } from "../../src/session-gc.js";
import type { SessionRecord } from "../../src/types.js";
import { createTempDir } from "../helpers/common.js";

function group(overrides: Partial<GcGroupReport> = {}): GcGroupReport {
  return {
    key: "api-1",
    project: "api",
    sessionIds: ["api-1"],
    workspaceIds: ["api-1"],
    worktreePath: "/data/worktrees/api/api-1",
    ageDays: 84,
    newestUpdatedAt: "2026-05-09T00:00:00.000Z",
    sizeBytes: 2_147_483_648,
    action: "reclaim",
    blockReasons: [],
    archiveSessionIds: ["api-1"],
    restoreLossSessionIds: [],
    removed: false,
    archived: false,
    ...overrides,
  };
}

function report(overrides: Partial<GcReport> = {}): GcReport {
  return {
    dryRun: true,
    olderThanDays: 30,
    statuses: ["completed", "killed", "stopped"],
    limit: 100,
    scanned: { sessions: 2131, groups: 938 },
    groups: [group()],
    totals: {
      groups: 1,
      records: 1,
      worktreesRemoved: 0,
      recordsArchived: 0,
      freedBytes: 2_147_483_648,
      errors: 0,
    },
    ...overrides,
  };
}

describe("formatBytes", () => {
  it("renders a dash for an unmeasured size", () => {
    expect(formatBytes(null)).toBe("-");
  });

  it("renders exact bytes below 1 KB and scaled units above it", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1024)).toBe("1.0 KB");
    expect(formatBytes(2_147_483_648)).toBe("2.0 GB");
  });
});

describe("renderSessionGcResult", () => {
  it("shows scan counts, per-group age and size, and the dry-run notice", () => {
    const rendered = renderSessionGcResult(report());

    expect(rendered).toContain("Scanned 2131 record(s) in 938 group(s)");
    expect(rendered).toContain("older than 30d");
    expect(rendered).toContain("completed,killed,stopped");
    expect(rendered).toContain("reclaim");
    expect(rendered).toContain("84d");
    expect(rendered).toContain("2.0 GB");
    expect(rendered).toContain("/data/worktrees/api/api-1");
    expect(rendered).toContain("Dry run — nothing removed. Re-run with --execute to apply.");
  });

  it("shows the block reason instead of the path for a blocked group", () => {
    const rendered = renderSessionGcResult(
      report({
        groups: [
          group({ action: "blocked", blockReasons: ["uncommitted_changes"], sizeBytes: null }),
        ],
      }),
    );

    expect(rendered).toContain("blocked");
    expect(rendered).toContain("uncommitted_changes");
    expect(rendered).not.toContain("/data/worktrees/api/api-1");
  });

  it("reports the freed total and drops the dry-run notice after an execute run", () => {
    const rendered = renderSessionGcResult(
      report({
        dryRun: false,
        groups: [group({ removed: true, archived: true })],
        totals: {
          groups: 1,
          records: 1,
          worktreesRemoved: 1,
          recordsArchived: 1,
          freedBytes: 2_147_483_648,
          errors: 0,
        },
      }),
    );

    expect(rendered).toContain(
      "1 worktree(s) removed, 1 record(s) archived, 2.0 GB freed, 0 error(s).",
    );
    expect(rendered).not.toContain("Dry run");
  });

  it("warns that collected stopped sessions lose their restore path", () => {
    const rendered = renderSessionGcResult(
      report({ groups: [group({ restoreLossSessionIds: ["api-1"] })] }),
    );

    expect(rendered).toContain("1 stopped session(s) lose `spur restore` once collected: api-1");
  });

  it("renders a partial group with archive and keep counts, reasons, and only collected restore loss", () => {
    const rendered = renderSessionGcResult(
      report({
        groups: [
          group({
            action: "partial",
            sessionIds: ["api-1", "api-2", "api-3"],
            archiveSessionIds: ["api-1", "api-2"],
            blockReasons: ["live_session", "not_eligible_status"],
            restoreLossSessionIds: ["api-2"],
            sizeBytes: null,
          }),
        ],
      }),
    );

    expect(rendered).toContain("partial");
    expect(rendered).toContain("archive 2, keep 1: live_session,not_eligible_status");
    expect(rendered).not.toContain("/data/worktrees/api/api-1");
    expect(rendered).toContain("1 stopped session(s) lose `spur restore` once collected: api-2");
  });

  it("says nothing to collect when no group is planned", () => {
    const rendered = renderSessionGcResult(report({ groups: [] }));

    expect(rendered).toContain("Nothing to collect.");
  });

  it("surfaces a group error in place of its path", () => {
    const rendered = renderSessionGcResult(
      report({ groups: [group({ error: "git worktree remove failed" })] }),
    );

    expect(rendered).toContain("error: git worktree remove failed");
  });

  it("shows actual worktree removal even if the surviving record has conflicting shards", () => {
    const rendered = renderSessionGcResult(
      report({
        dryRun: false,
        groups: [
          group({
            action: "partial",
            archiveSessionIds: [],
            removed: true,
            blockReasons: ["archive_shard_collision"],
            error: "Conflicting live and archived session shards. Retained records: api-1.",
          }),
        ],
      }),
    );
    expect(rendered).toContain("archive 0, keep 1: archive_shard_collision");
    expect(rendered).toContain("worktree removed");
    expect(rendered).toContain("Retained records: api-1.");
  });
});

describe("gc command", () => {
  const collisionCases = [
    { format: "text", shared: true },
    { format: "json", shared: true },
    { format: "json", shared: false },
  ] as const;
  it.each(collisionCases)("reports $format shard collisions, shared=$shared", async (fixture) => {
    const { format, shared } = fixture;
    const root = await createTempDir("spur-cli-gc-");
    const config = join(root, "spur.yaml");
    const dataDir = join(root, "data");
    const exitCode = process.exitCode;
    const chunks: string[] = [];
    const output = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      chunks.push(String(chunk));
      return true;
    });
    try {
      await writeFile(config, `dataDir: ${dataDir}\nprojects:\n  api:\n    path: ${root}\n`);
      const record: SessionRecord = {
        id: "api-old",
        project: "api",
        agent: "claude",
        prompt: "old",
        branch: "old",
        worktree: false,
        worktreePath: "",
        tmuxSession: "api-old",
        launchCommand: "claude",
        status: "stopped",
        createdAt: "2020-01-01T00:00:00.000Z",
        updatedAt: "2020-01-01T00:00:00.000Z",
      };
      writeSession(dataDir, record);
      writeSession(dataDir, {
        ...record,
        id: "api-sibling",
        tmuxSession: "api-sibling",
        updatedAt: "2020-01-02T00:00:00.000Z",
        ...(shared ? { workspaceId: record.id } : {}),
      });
      const shards = [
        join(dataDir, "sessions", record.id),
        join(dataDir, "sessions-archive", record.project, record.id),
      ];
      for (const shard of shards) {
        await mkdir(shard, { recursive: true });
        await writeFile(join(shard, "events.jsonl"), "retained\n");
      }
      const args = [
        "node",
        "spur",
        "--config",
        config,
        "gc",
        "--limit",
        "1",
        "--no-sizes",
        ...(format === "json" ? ["--json"] : []),
      ];
      const retainedError = "Retained records: api-old.";
      const archiveGroup = {
        action: shared ? "partial" : "archive",
        removed: false,
        archiveSessionIds: ["api-sibling"],
        restoreLossSessionIds: ["api-sibling"],
      };
      const blockedGroup = {
        action: "blocked",
        blockReasons: ["archive_shard_collision"],
        removed: false,
        archived: false,
        archiveSessionIds: [],
        restoreLossSessionIds: [],
        error: expect.stringContaining(retainedError),
      };
      const expectedGroups = (archived: boolean) =>
        shared
          ? [
              {
                ...archiveGroup,
                archived,
                blockReasons: ["archive_shard_collision"],
                error: expect.stringContaining(retainedError),
              },
            ]
          : [blockedGroup, { ...archiveGroup, archived }];
      const archivedRecord = join(dataDir, "sessions-archive", record.project, "api-sibling.json");

      process.exitCode = undefined;
      await createProgram("spur").parseAsync(args);
      expect(process.exitCode).toBe(1);
      const preview = chunks.splice(0).join("");
      const liveIds = listSessions(dataDir).map((session) => session.id);
      expect(liveIds.sort()).toEqual(["api-old", "api-sibling"]);
      expect(existsSync(archivedRecord)).toBe(false);
      for (const shard of shards)
        expect(await readFile(join(shard, "events.jsonl"), "utf8")).toBe("retained\n");
      if (format === "text") {
        expect(preview).toContain("archive 1, keep 1: archive_shard_collision");
        expect(preview).toContain(retainedError);
        expect(preview).toContain("once collected: api-sibling");
      } else {
        const parsed: unknown = JSON.parse(preview);
        expect(parsed).toMatchObject({
          dryRun: true,
          limit: 1,
          groups: expectedGroups(false),
          totals: { worktreesRemoved: 0, recordsArchived: 0, errors: 1 },
        });
      }

      process.exitCode = undefined;
      await createProgram("spur").parseAsync([...args, "--execute"]);
      const result = chunks.join("");
      expect(process.exitCode).toBe(1);
      expect(listSessions(dataDir).map((session) => session.id)).toEqual(["api-old"]);
      expect(existsSync(archivedRecord)).toBe(true);
      if (format === "text") {
        expect(result).toContain("archive 1, keep 1: archive_shard_collision");
        expect(result).toContain(retainedError);
        expect(result).toContain("1 record(s) archived, - freed, 1 error(s).");
      } else {
        const parsed: unknown = JSON.parse(result);
        expect(parsed).toMatchObject({
          dryRun: false,
          limit: 1,
          groups: expectedGroups(true),
          totals: { worktreesRemoved: 0, recordsArchived: 1, errors: 1 },
        });
      }
    } finally {
      output.mockRestore();
      process.exitCode = exitCode;
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("renderSessionGcResult task holds", () => {
  it("prints the holding task under a held group only", () => {
    const rendered = renderSessionGcResult(
      report({
        groups: [
          group({
            action: "blocked",
            blockReasons: ["task_worktree"],
            heldByTask: { project: "api", taskId: "7" },
          }),
          group({ key: "api-2", sessionIds: ["api-2"] }),
        ],
      }),
    );
    expect(rendered).toContain("held by task api/7");
    expect(rendered.match(/held by task/g)).toHaveLength(1);
  });
});
